import path from 'node:path';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import avro from 'avro-js';
import { normalizeSfdcEvent } from './sfdc-event-parser.js';

const PROTO_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pubsub_api.proto');
// ReplayPreset.EARLIEST: retry safely when there is no earlier cursor to resume from.
const REPLAY_EARLIEST = 1;
// ReplayPreset.CUSTOM: resume just after a stored replay id.
const REPLAY_CUSTOM = 2;
// gRPC status codes.
const INVALID_ARGUMENT = 3;
const UNAUTHENTICATED = 16;

function compareReplay(left, right) {
    return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

// True when an error refuses the replay id the stream resumed from.
// Salesforce documents this as INVALID_ARGUMENT with a trailer error code
// such as sfdc.platform.eventbus.grpc.subscription.fetch.replayid.corrupted,
// for a corrupted id or one outside the retention window. Require replay-specific
// evidence so an unrelated INVALID_ARGUMENT cannot erase a valid cursor.
export function isReplayRefusal(error, { resumed = false, received = false } = {}) {
    if (!resumed || received || !error) {
        return false;
    }
    const metadata = [];
    try {
        for (const values of Object.values(error.metadata?.getMap?.() || {})) {
            metadata.push(String(values));
        }
    } catch {
        // Metadata is best-effort evidence only.
    }
    const text = `${error.details || ''} ${error.message || ''} ${metadata.join(' ')}`;
    const replayRefusal = /replay(?:[-_ ]?id|[-_ ]+(?:position|cursor))(?:\b|\.)/i.test(text);
    if (!replayRefusal) {
        return false;
    }
    // Accept replay-specific errors without a numeric code for lightweight clients,
    // but never treat an arbitrary INVALID_ARGUMENT as a replay refusal.
    return error.code === INVALID_ARGUMENT || error.code == null;
}
// gRPC calls this for every RPC attempt, so a long-lived client always presents
// a current token instead of the one captured when it was created.
export function createMetadataGenerator(oauth, instanceUrl, orgId) {
    return (_params, callback) => {
        oauth.accessToken().then((accessToken) => {
            const metadata = new grpc.Metadata();
            metadata.add('accesstoken', accessToken);
            metadata.add('instanceurl', instanceUrl);
            metadata.add('tenantid', orgId);
            callback(null, metadata);
        }, callback);
    };
}

export class SfdcPubSubClient {
    constructor({
        oauth,
        endpoint = 'api.pubsub.salesforce.com:7443',
        topicName,
        instanceUrl,
        orgId,
        receiveLimit = 100,
        clientFactory = null,
        logger = console,
        reconnectDelayMs = 1000,
        maxReconnectDelayMs = 30000,
        replayStore = null,
    }) {
        this.oauth = oauth;
        this.endpoint = endpoint;
        this.topicName = topicName;
        this.instanceUrl = instanceUrl;
        this.orgId = orgId;
        this.receiveLimit = receiveLimit;
        this.clientFactory = clientFactory;
        this.logger = logger;
        this.reconnectDelayMs = reconnectDelayMs;
        this.maxReconnectDelayMs = maxReconnectDelayMs;
        this.client = null;
        this.subscription = null;
        this.schema = null;
        this.onEvent = null;
        this.stopped = false;
        this.reconnectTimer = null;
        this.reconnectAttempt = 0;
        this.lastReplayId = null;
        this.streamFresh = true;
        this.streamResumed = false;
        this.streamReceived = false;
        this.replayFromEarliest = false;
        // Replay ids handed to the handler, oldest first. The committed position
        // only moves past an event once it and everything before it settled.
        this.replayStore = replayStore;
        this.unsettled = [];
        this.committedReplayId = null;
        this.commitInFlight = null;
        this.replayClearing = null;
        this.cursorRevision = 0;
    }

    // `onEvent(event, settle)` receives each event and calls `settle()` once the
    // event needs nothing more. Only settled events advance the stored position,
    // so a restart replays whatever was still in flight. Zero-argument handlers
    // are legacy fire-and-forget handlers and settle after a successful return.
    async start(onEvent) {
        if (!this.topicName) {
            throw new Error('Salesforce Pub/Sub topic is required');
        }
        this.onEvent = onEvent;
        this.stopped = false;
        if (this.replayStore && typeof this.replayStore.prepare === 'function') {
            try {
                await this.replayStore.prepare();
            } catch (error) {
                // Replay persistence is a recovery aid, not a reason to drop
                // messaging: continue without it, but say so once, clearly.
                this.logger.error(`Salesforce Pub/Sub replay position will not persist (${error.message}); check that the directory of SFDC_PUB_SUB_REPLAY_FILE is writable. Continuing without restart recovery for agent replies.`);
                this.replayStore = null;
            }
        }
        if (this.replayStore && !this.lastReplayId) {
            try {
                const stored = await this.replayStore.load();
                if (stored) {
                    this.lastReplayId = stored;
                    this.committedReplayId = stored;
                    this.replayFromEarliest = false;
                }
            } catch (error) {
                this.logger.error(`Salesforce Pub/Sub replay position could not be read; starting at the latest event: ${error.message}`);
            }
        }
        await this.#subscribe();
    }

    async #createClient() {
        if (this.clientFactory) {
            return this.clientFactory();
        }
        const packageDefinition = protoLoader.loadSync(PROTO_PATH, {});
        const { eventbus } = grpc.loadPackageDefinition(packageDefinition);
        const credentials = grpc.credentials.combineChannelCredentials(
            grpc.credentials.createSsl(),
            grpc.credentials.createFromMetadataGenerator(createMetadataGenerator(this.oauth, this.instanceUrl, this.orgId)),
        );
        return new eventbus.v1.PubSub(this.endpoint, credentials);
    }

    async #schema(client) {
        const topic = await new Promise((resolve, reject) => {
            client.GetTopic({ topicName: this.topicName }, (error, response) => {
                if (error) reject(error);
                else resolve(response);
            });
        });
        const schemaResponse = await new Promise((resolve, reject) => {
            client.GetSchema({ schemaId: topic.schemaId }, (error, response) => {
                if (error) reject(error);
                else resolve(response);
            });
        });
        const longType = avro.types.LongType.using({
            fromBuffer: (buffer) => buffer.readBigInt64LE(),
            toBuffer: (value) => {
                const buffer = Buffer.alloc(8);
                buffer.writeBigInt64LE(value);
                return buffer;
            },
            fromJSON: BigInt,
            toJSON: Number,
            isValid: (value) => typeof value === 'bigint',
            compare: (left, right) => left === right ? 0 : left < right ? -1 : 1,
        });
        return {
            id: topic.schemaId,
            type: avro.parse(schemaResponse.schemaJson, { registry: { long: longType } }),
        };
    }

    // Flow control in the Pub/Sub API is driven by the subscriber: the server
    // delivers only what has been requested. Each request therefore carries the
    // capacity being granted; the first one on a stream also names the topic and,
    // after a reconnect, where to resume.
    #requestEvent(numRequested) {
        const request = { numRequested };
        if (this.streamFresh) {
            this.streamFresh = false;
            request.topicName = this.topicName;
            this.streamResumed = Boolean(this.lastReplayId) && !this.replayFromEarliest;
            this.streamReceived = false;
            if (this.replayFromEarliest) {
                request.replayPreset = REPLAY_EARLIEST;
            } else if (this.lastReplayId) {
                request.replayPreset = REPLAY_CUSTOM;
                request.replayId = this.lastReplayId;
            }
        }
        return request;
    }

    async #subscribe() {
        if (this.stopped || this.replayClearing) {
            return;
        }
        try {
            if (!this.client) {
                this.client = await this.#createClient();
            }
            if (this.stopped || this.replayClearing) {
                return;
            }
            if (!this.schema) {
                this.schema = await this.#schema(this.client);
            }
            if (this.stopped || this.replayClearing) {
                return;
            }
            const subscription = this.client.Subscribe();
            if (this.stopped || this.replayClearing) {
                subscription.end?.();
                return;
            }
            this.subscription = subscription;
            // error, end and close can all fire for one stream; act only once.
            const ended = (message) => this.#endSubscription(subscription, message);
            // A stream can deliver another batch while the previous handler is
            // still pending. Serialize batches so their replay ids and settlement
            // callbacks retain their wire order.
            let dataQueue = Promise.resolve();
            subscription.on('data', (data) => {
                // Record receipt at the gRPC boundary, not after queued handlers run,
                // so a data/error pair cannot be misclassified as a pre-delivery error.
                if (this.subscription === subscription && data.events?.length > 0) {
                    this.streamReceived = true;
                }
                dataQueue = dataQueue
                    .then(() => this.#onData(subscription, data))
                    .catch((error) => ended(`Salesforce Pub/Sub stream failed: ${error?.message || error}`));
            });
            subscription.on('error', (error) => {
                if (error?.code === UNAUTHENTICATED) {
                    this.oauth.invalidate?.();
                }
                // A stored position Salesforce no longer retains is refused before any
                // event arrives. Clear it only after the old commit has finished, and
                // do not reconnect until the clear has completed.
                if (this.subscription === subscription && isReplayRefusal(error, { resumed: this.streamResumed, received: this.streamReceived })) {
                    this.#handleReplayRefusal(subscription, error);
                    return;
                }
                ended(`Salesforce Pub/Sub error: ${error.message}`);
            });
            subscription.on('end', () => ended('Salesforce Pub/Sub stream ended'));
            subscription.on('close', () => ended('Salesforce Pub/Sub stream closed'));
            subscription.write(this.#requestEvent(this.receiveLimit));
            this.reconnectAttempt = 0;
        } catch (error) {
            this.subscription = null;
            this.streamFresh = true;
            this.#scheduleReconnect(`Salesforce Pub/Sub subscription failed: ${error.message}`);
        }
    }

    #scheduleReconnect(message) {
        if (this.stopped || this.replayClearing || this.reconnectTimer) {
            return;
        }
        const delay = Math.min(this.maxReconnectDelayMs, this.reconnectDelayMs * 2 ** this.reconnectAttempt);
        this.reconnectAttempt += 1;
        this.logger.error(`${message}; resubscribing in ${delay}ms`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.#subscribe().catch((error) => this.logger.error(`Salesforce Pub/Sub resubscribe failed: ${error.message}`));
        }, delay);
        this.reconnectTimer.unref?.();
    }

    async #onData(subscription, data) {
        if (this.stopped || this.subscription !== subscription) {
            return;
        }
        const events = data.events || [];
        if (events.length > 0) {
            this.streamReceived = true;
        }
        const autoSettle = typeof this.onEvent === 'function' && this.onEvent.length === 0;
        let failure = null;
        try {
            for (const event of events) {
                if (this.stopped || this.subscription !== subscription) {
                    return;
                }
                const { entry, settle } = this.#track(event.replayId, subscription);
                try {
                    const replayId = event.replayId.readBigUInt64BE().toString();
                    // Decoding yields the CloudEvent envelope. The event itself is its
                    // Payload field: JSON held in bytes for JSON-schema events, or an
                    // already decoded record for Avro-schema events.
                    const envelope = this.schema.type.fromBuffer(event.event.payload);
                    const payload = envelope?.Payload ?? envelope?.payload ?? envelope;
                    await this.onEvent(normalizeSfdcEvent({ replayId, payload }), settle);
                    entry.handling = false;
                    if (entry.failed) {
                        failure ??= entry.error;
                    } else {
                        // The receive cursor moves only after successful handler
                        // processing. The durable cursor still waits for settle and
                        // a successful replay-store commit.
                        if (!failure && entry.active && this.subscription === subscription
                            && (!this.lastReplayId || compareReplay(event.replayId, this.lastReplayId) > 0)) {
                            this.lastReplayId = event.replayId;
                        }
                        if (entry.settleRequested && entry.active) {
                            // A handler can acknowledge just before it returns. Do not
                            // commit that acknowledgement until the handler has also
                            // completed successfully; otherwise a throw would be acked.
                            entry.settleRequested = false;
                            this.#ack(entry);
                        } else if (autoSettle && entry.active) {
                            this.#ack(entry);
                        }
                    }
                } catch (error) {
                    entry.handling = false;
                    this.logger.error(`Salesforce Pub/Sub event failed: ${error?.message || error}`);
                    this.#fail(entry, error);
                    failure ??= entry.error;
                }
                if (this.stopped || this.subscription !== subscription) {
                    return;
                }
            }
            if (failure) {
                // Keep processing the rest of this batch for compatibility, but do
                // not acknowledge the failed event. Ending the stream makes Salesforce
                // replay it from the last committed position.
                throw failure;
            }
        } finally {
            this.#topUp(subscription, data);
        }
    }

    // Registers an event as in flight and returns its idempotent settle callback.
    // The first callback outcome wins. An acknowledgement made while the handler is
    // running is held until that handler returns successfully; a later error can
    // therefore roll it back instead of committing a failed event.
    #track(replayId, subscription) {
        const entry = {
            replayId,
            subscription,
            settled: false,
            failed: false,
            active: true,
            handling: true,
            settleRequested: false,
            error: null,
        };
        this.unsettled.push(entry);
        let outcome = null;
        const settle = (error = null) => {
            if (outcome || !entry.active || entry.settled || entry.failed) {
                return;
            }
            if (error) {
                outcome = 'nack';
                this.#fail(entry, error);
                this.#endSubscription(entry.subscription, `Salesforce Pub/Sub event failed: ${entry.error.message}`);
                return;
            }
            outcome = 'ack';
            if (entry.handling) {
                entry.settleRequested = true;
            } else {
                this.#ack(entry);
            }
        };
        // Also accept an explicit nack without changing the existing callback API.
        settle.nack = (error = new Error('Salesforce Pub/Sub event was nacked')) => settle(error);
        return { entry, settle };
    }

    #ack(entry) {
        if (!entry.active || entry.failed || entry.settled) {
            return;
        }
        entry.settled = true;
        entry.active = false;
        entry.settleRequested = false;
        this.#commit();
    }

    #fail(entry, error) {
        if (entry.settled || entry.failed) {
            return;
        }
        entry.failed = true;
        entry.active = false;
        entry.settleRequested = false;
        entry.error = error instanceof Error ? error : new Error(String(error));
        // A failed event must be retried rather than skipped by a reconnect.
        if (this.subscription === entry.subscription) {
            this.#rollbackCursor();
        }
    }

    #rollbackCursor() {
        this.lastReplayId = this.committedReplayId;
        // LATEST would skip an event received before any cursor was committed.
        // EARLIEST is the safe retry when there is no earlier position to resume from.
        this.replayFromEarliest = this.committedReplayId == null;
    }

    #endSubscription(subscription, message) {
        if (this.subscription !== subscription) {
            return;
        }
        this.subscription = null;
        this.streamFresh = true;
        this.#invalidateUnsettled();
        this.#scheduleReconnect(message);
    }

    // A stream error invalidates every callback in the uncommitted tail. Settled
    // prefixes may finish their replay-store write, but late callbacks can never
    // move the cursor after a reconnect has started another attempt.
    #invalidateUnsettled() {
        const first = this.unsettled.findIndex((entry) => !entry.settled);
        if (first === -1) {
            // A durable write may still be in flight. Also roll back when data was
            // received but its queued handler had not tracked an entry yet; otherwise
            // a no-cursor reconnect could incorrectly select LATEST and skip it.
            if ((this.replayStore && this.commitInFlight) || this.streamReceived) {
                this.#rollbackCursor();
            }
            return;
        }
        const discarded = this.unsettled.splice(first);
        for (const entry of discarded) {
            entry.active = false;
            entry.settleRequested = false;
        }
        // Returning from a handler is not settlement: its callback may still be
        // pending. Retry every such entry from the committed position (or EARLIEST
        // when none exists).
        this.#rollbackCursor();
        if (!this.commitInFlight) {
            this.#commit();
        }
    }

    #clearReplayPosition({ fromEarliest = false } = {}) {
        // Invalidate callbacks and any write that may complete afterwards.
        this.cursorRevision += 1;
        this.lastReplayId = null;
        this.committedReplayId = null;
        this.replayFromEarliest = fromEarliest;
        for (const entry of this.unsettled) {
            entry.active = false;
            entry.settleRequested = false;
        }
        this.unsettled = [];
    }

    #handleReplayRefusal(subscription, error) {
        if (this.subscription !== subscription) {
            return;
        }
        const store = this.replayStore;
        const hasBacklog = this.unsettled.length > 0 || Boolean(this.commitInFlight);
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.subscription = null;
        this.streamFresh = true;
        this.logger.error(`Salesforce Pub/Sub refused the stored replay position; recovering from a safe replay position: ${error.message}`);
        // With no backlog, retain Salesforce's documented LATEST recovery (and the
        // existing client contract). Backlog and clear failures use EARLIEST instead
        // of risking a skip of events that have already been received.
        this.#clearReplayPosition({ fromEarliest: hasBacklog });

        // The revision invalidates the old save's cursor update. Wait for that save
        // and the clear before allowing another save or subscription, so clear cannot
        // remove a newer cursor's file or temporary file.
        let clearing;
        clearing = Promise.resolve()
            .then(async () => {
                if (this.commitInFlight) {
                    await this.commitInFlight;
                }
                if (store && typeof store.clear === 'function') {
                    await store.clear();
                }
            })
            .catch((clearError) => {
                this.logger.error(`Salesforce Pub/Sub replay position could not be cleared: ${clearError?.message || clearError}`);
                // The refused on-disk position may still exist. EARLIEST is safe for
                // this process; a later restart can reconcile the persisted state.
                this.#rollbackCursor();
            })
            .finally(() => {
                if (this.replayClearing === clearing) {
                    this.replayClearing = null;
                }
                if (!this.stopped) {
                    this.#scheduleReconnect('Salesforce Pub/Sub replay position recovery finished; resubscribing');
                }
            });
        this.replayClearing = clearing;
    }

    #commit() {
        if (this.replayClearing) {
            return this.replayClearing;
        }
        if (this.commitInFlight) {
            return this.commitInFlight;
        }
        try {
            return this.#commitInner();
        } catch (error) {
            this.#commitFailed(error, this.cursorRevision);
            return Promise.resolve();
        }
    }

    #commitInner() {
        let count = 0;
        let advanced = null;
        while (this.unsettled[count]?.settled) {
            const replayId = this.unsettled[count].replayId;
            // Replay ids are ordered on the wire. Taking the newest id also
            // prevents a duplicate older delivery from moving the cursor back.
            if (!advanced || compareReplay(replayId, advanced) > 0) {
                advanced = replayId;
            }
            count += 1;
        }
        if (!advanced) {
            return Promise.resolve();
        }
        if (this.committedReplayId && compareReplay(advanced, this.committedReplayId) <= 0) {
            // The whole contiguous prefix is already covered by the committed
            // cursor. It needs no write and must not overwrite a newer position.
            this.unsettled.splice(0, count);
            return Promise.resolve();
        }
        const entries = this.unsettled.slice(0, count);
        if (!this.replayStore) {
            this.unsettled.splice(0, count);
            this.committedReplayId = advanced;
            if (this.lastReplayId == null) {
                this.lastReplayId = advanced;
            }
            this.replayFromEarliest = false;
            return Promise.resolve();
        }

        const revision = this.cursorRevision;
        let saved;
        try {
            saved = this.replayStore.save(advanced);
        } catch (error) {
            this.#commitFailed(error, revision);
            return Promise.resolve();
        }
        if (!saved || typeof saved.then !== 'function') {
            this.#commitSucceeded(entries, advanced, revision);
            return Promise.resolve();
        }
        let operation;
        operation = Promise.resolve(saved)
            .then(() => this.#commitSucceeded(entries, advanced, revision))
            .catch((error) => this.#commitFailed(error, revision))
            .finally(() => {
                if (this.commitInFlight === operation) {
                    this.commitInFlight = null;
                }
                if (!this.stopped) {
                    this.#commit();
                }
            });
        this.commitInFlight = operation;
        return operation;
    }

    #commitSucceeded(entries, advanced, revision) {
        if (revision !== this.cursorRevision) {
            return;
        }
        const shouldAdvance = !this.committedReplayId || compareReplay(advanced, this.committedReplayId) > 0;
        if (entries.every((entry, index) => this.unsettled[index] === entry)) {
            this.unsettled.splice(0, entries.length);
        } else {
            // The entries may have been invalidated by a stream ending. Never
            // remove a newer entry that happens to occupy one of their slots.
            this.unsettled = this.unsettled.filter((entry) => !entries.includes(entry));
        }
        if (shouldAdvance) {
            this.committedReplayId = advanced;
            // A stream error may have rolled the receive cursor back while this save
            // was in flight. Restore a usable cursor so the next request cannot fall
            // back to LATEST and skip the event that just committed.
            if (this.lastReplayId == null
                || (this.replayStore && compareReplay(this.lastReplayId, advanced) < 0)) {
                // Also advance a rolled-back durable receive cursor; otherwise a
                // reconnect can unnecessarily replay an already committed prefix.
                this.lastReplayId = advanced;
            }
            this.replayFromEarliest = false;
        } else if (this.lastReplayId == null && this.committedReplayId) {
            // A stale completion must not leave an empty receive cursor that would
            // accidentally select LATEST on the next subscription.
            this.lastReplayId = this.committedReplayId;
        }
    }

    #commitFailed(error, revision) {
        if (revision !== this.cursorRevision) {
            return;
        }
        const message = `Salesforce Pub/Sub replay position could not be saved: ${error?.message || error}`;
        this.logger.error(message);
        this.cursorRevision += 1;
        // The processing may have succeeded, but the durable cursor did not. Drop
        // the uncommitted tail so reconnect replays it instead of skipping ahead.
        for (const entry of this.unsettled) {
            entry.active = false;
            entry.settleRequested = false;
        }
        this.unsettled = [];
        this.#rollbackCursor();
        const messageWithReconnect = `${message}; resubscribing from the retry position`;
        if (this.subscription) {
            this.#endSubscription(this.subscription, messageWithReconnect);
        } else {
            this.#scheduleReconnect(messageWithReconnect);
        }
    }

    // Asks for enough events to restore the full window once a batch is handled.
    // Without this the stream goes quiet after the first window.
    #topUp(subscription, data) {
        if (this.stopped || this.subscription !== subscription) {
            return;
        }
        // proto3 leaves a zero count out of the message entirely.
        const pending = Number.isInteger(data.pendingNumRequested) ? data.pendingNumRequested : 0;
        const topUp = this.receiveLimit - pending;
        if (topUp <= 0) {
            return;
        }
        try {
            subscription.write(this.#requestEvent(topUp));
        } catch (error) {
            this.#endSubscription(subscription, `Salesforce Pub/Sub flow control failed: ${error.message}`);
        }
    }

    async stop() {
        this.stopped = true;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        const subscription = this.subscription;
        this.subscription = null;
        this.streamFresh = true;
        subscription?.end();
        this.#invalidateUnsettled();
        this.client?.close();
        this.client = null;
        if (this.replayClearing) {
            await this.replayClearing;
        }
        if (this.commitInFlight) {
            await this.commitInFlight;
        }
        await this.replayStore?.flush?.();
    }
}
