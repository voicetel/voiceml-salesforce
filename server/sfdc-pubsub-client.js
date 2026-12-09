import path from 'node:path';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import avro from 'avro-js';
import { normalizeSfdcEvent } from './sfdc-event-parser.js';

const PROTO_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pubsub_api.proto');
// ReplayPreset.CUSTOM: resume just after a stored replay id.
const REPLAY_CUSTOM = 2;
// gRPC status codes.
const INVALID_ARGUMENT = 3;
const UNAUTHENTICATED = 16;

// True when an error refuses the replay id the stream resumed from.
// Salesforce documents this as INVALID_ARGUMENT with a trailer error code
// such as sfdc.platform.eventbus.grpc.subscription.fetch.replayid.corrupted,
// for a corrupted id or one outside the retention window, and instructs
// clients to resubscribe with LATEST. Any INVALID_ARGUMENT raised on a
// resumed stream before it delivered anything is treated the same way.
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
    if (/replay/i.test(text)) {
        return true;
    }
    return error.code === INVALID_ARGUMENT;
}
// Events handed to the handler but not yet settled. Past this, the oldest is
// treated as settled so a stuck event cannot pin the committed position forever.
const MAX_UNSETTLED = 10000;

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
        // Replay ids handed to the handler, oldest first. The committed position
        // only moves past an event once it and everything before it settled.
        this.replayStore = replayStore;
        this.unsettled = [];
        this.committedReplayId = null;
    }

    // `onEvent(event, settle)` receives each event and calls `settle()` once the
    // event needs nothing more. Only settled events advance the stored position,
    // so a restart replays whatever was still in flight.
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
            this.streamResumed = Boolean(this.lastReplayId);
            this.streamReceived = false;
            if (this.lastReplayId) {
                request.replayPreset = REPLAY_CUSTOM;
                request.replayId = this.lastReplayId;
            }
        }
        return request;
    }

    async #subscribe() {
        if (this.stopped) {
            return;
        }
        try {
            if (!this.client) {
                this.client = await this.#createClient();
            }
            if (!this.schema) {
                this.schema = await this.#schema(this.client);
            }
            const subscription = this.client.Subscribe();
            this.subscription = subscription;
            // error, end and close can all fire for one stream; act only once.
            const ended = (message) => {
                if (this.subscription !== subscription) {
                    return;
                }
                this.subscription = null;
                this.streamFresh = true;
                this.#scheduleReconnect(message);
            };
            subscription.on('data', (data) => {
                this.#onData(subscription, data).catch((error) => ended(`Salesforce Pub/Sub stream failed: ${error.message}`));
            });
            subscription.on('error', (error) => {
                if (error?.code === UNAUTHENTICATED) {
                    this.oauth.invalidate?.();
                }
                // A stored position Salesforce no longer retains is refused before any
                // event arrives. Resubscribing with it would fail forever, so it is
                // forgotten on disk as well as in memory (Salesforce's documented
                // recovery: resubscribe at LATEST).
                if (this.subscription === subscription && isReplayRefusal(error, { resumed: this.streamResumed, received: this.streamReceived })) {
                    this.logger.error(`Salesforce Pub/Sub refused the stored replay position; events since it may be lost. Resuming at the latest event: ${error.message}`);
                    this.lastReplayId = null;
                    this.committedReplayId = null;
                    const store = this.replayStore;
                    if (store && typeof store.clear === 'function') {
                        store.clear().catch((clearError) => this.logger.error(`Salesforce Pub/Sub replay position could not be cleared: ${clearError.message}`));
                    }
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
        if (this.stopped || this.reconnectTimer) {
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
            // Retained so a reconnect in this process resumes after the last
            // received event; a restart resumes after the last settled one.
            this.lastReplayId = events[events.length - 1].replayId;
        }
        try {
            for (const event of events) {
                const settle = this.#track(event.replayId);
                try {
                    const replayId = event.replayId.readBigUInt64BE().toString();
                    // Decoding yields the CloudEvent envelope. The event itself is its
                    // Payload field: JSON held in bytes for JSON-schema events, or an
                    // already decoded record for Avro-schema events.
                    const envelope = this.schema.type.fromBuffer(event.event.payload);
                    const payload = envelope?.Payload ?? envelope?.payload ?? envelope;
                    await this.onEvent(normalizeSfdcEvent({ replayId, payload }), settle);
                } catch (error) {
                    // One bad event must not abandon the rest of its batch. It will
                    // not decode any better on a replay, so it counts as settled.
                    this.logger.error(`Salesforce Pub/Sub event failed: ${error.message}`);
                    settle();
                }
            }
        } finally {
            this.#topUp(subscription, data);
        }
    }

    // Registers an event as in flight and returns its idempotent settle callback.
    #track(replayId) {
        const entry = { replayId, settled: false };
        this.unsettled.push(entry);
        while (this.unsettled.length > MAX_UNSETTLED) {
            const oldest = this.unsettled[0];
            if (!oldest.settled) {
                this.logger.error('Salesforce Pub/Sub: too many events unsettled; advancing the replay position past the oldest');
                oldest.settled = true;
            }
            this.#commit();
        }
        return () => {
            if (!entry.settled) {
                entry.settled = true;
                this.#commit();
            }
        };
    }

    #commit() {
        let advanced = null;
        while (this.unsettled.length > 0 && this.unsettled[0].settled) {
            advanced = this.unsettled.shift().replayId;
        }
        if (!advanced) {
            return;
        }
        this.committedReplayId = advanced;
        this.replayStore?.save(advanced)?.catch?.((error) => {
            this.logger.error(`Salesforce Pub/Sub replay position could not be saved: ${error.message}`);
        });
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
            this.subscription = null;
            this.streamFresh = true;
            this.#scheduleReconnect(`Salesforce Pub/Sub flow control failed: ${error.message}`);
        }
    }

    async stop() {
        this.stopped = true;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.subscription?.end();
        this.subscription = null;
        this.client?.close();
        this.client = null;
        await this.replayStore?.flush?.();
    }
}
