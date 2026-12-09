import { randomUUID } from 'node:crypto';
import { SfdcConversationStore } from './sfdc-conversation-store.js';
import { HttpError, readBytes } from './http.js';

// Failures worth retrying: the remote side refused temporarily or the network failed.
const RETRYABLE_STATUSES = new Set([401, 408, 429, 500, 502, 503, 504]);
const PENDING_EVENT_LIMIT = 100;
// Returned by a job that parked its event for later instead of finishing it.
const PARKED = Symbol('parked');

// Recognises the attachment types the media service accepts, for when
// Salesforce sends a file with no usable MIME type.
export function sniffContentType(buffer) {
    const head = buffer.subarray(0, 16);
    const ascii = head.toString('latin1');
    if (head[0] === 0x89 && ascii.slice(1, 8) === 'PNG\r\n\x1a\n') return 'image/png';
    if (/^GIF8[79]a/.test(ascii)) return 'image/gif';
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
    if (ascii.startsWith('%PDF-')) return 'application/pdf';
    if (ascii.startsWith('ID3') || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WAVE') return 'audio/x-wav';
    if (ascii.slice(4, 8) === 'ftyp') return 'video/mp4';
    return null;
}

// Webhook events carry VoiceML's snake_case media fields; stored or test
// events may already be camelCase. Both mean the same attachment.
function mediaSource(media) {
    return {
        sid: media?.sid || null,
        url: media?.source_url || media?.sourceUrl || null,
        contentType: media?.content_type || media?.contentType || 'application/octet-stream',
        filename: media?.filename || 'attachment',
    };
}

function isAgentMessage(event) {
    return event?.entryType === 'Message' && event.messageType === 'StaticContentMessage';
}

export class SfdcMessageBridge {
    constructor({
        client,
        voicemlClient,
        mediaService,
        sessionStore,
        conversationStore = null,
        eventHub = null,
        store = new SfdcConversationStore(),
        channelAddressIdentifier,
        publicBaseUrl,
        routingOwner = 'Salesforce',
        autoCreateAgentWork = false,
        userId,
        capacityWeight = 1,
        allowedAccountSid = null,
        maxAttachmentBytes = 5 * 1024 * 1024,
        maxAttempts = 6,
        maxQueue = 500,
        retryBaseDelayMs = 1000,
        retryMaxDelayMs = 60000,
        logger = console,
        now = () => Date.now(),
    }) {
        this.client = client;
        this.voicemlClient = voicemlClient;
        this.mediaService = mediaService;
        this.sessionStore = sessionStore;
        this.conversationStore = conversationStore;
        this.eventHub = eventHub;
        this.store = store;
        this.channelAddressIdentifier = channelAddressIdentifier;
        this.publicBaseUrl = publicBaseUrl;
        this.routingOwner = routingOwner;
        this.autoCreateAgentWork = autoCreateAgentWork;
        this.userId = userId;
        this.capacityWeight = capacityWeight;
        this.allowedAccountSid = allowedAccountSid;
        this.maxAttachmentBytes = maxAttachmentBytes;
        this.maxAttempts = maxAttempts;
        this.maxQueue = maxQueue;
        this.retryBaseDelayMs = retryBaseDelayMs;
        this.retryMaxDelayMs = retryMaxDelayMs;
        this.logger = logger;
        this.now = now;
        // session token -> { accountSid, baseUrl, lastActiveAt }. Credentials are
        // never held here: they are resolved from the session store at use time,
        // so a session that logged out or expired cannot be used.
        this.sessions = new Map();
        this.jobs = new Map();
        this.chains = new Map();
        this.acksInFlight = new Set();
        this.pendingSfdcEvents = [];
        this.stopped = false;
    }

    // Registers an agent session as a possible bridge user and releases any
    // Salesforce replies that arrived before one existed.
    remember(sessionToken, session) {
        if (!sessionToken || !session) {
            return [];
        }
        this.sessions.set(sessionToken, {
            accountSid: session.accountSid,
            baseUrl: session.baseUrl,
            lastActiveAt: this.now(),
        });
        if (this.pendingSfdcEvents.length === 0) {
            return [];
        }
        const pending = this.pendingSfdcEvents;
        this.pendingSfdcEvents = [];
        for (const { event, onSettled } of pending) {
            this.acceptSfdcEvent(event, { onSettled });
        }
        return pending.map(({ event }) => event);
    }

    // Called on logout: the session's own queued work is dropped and its token
    // is forgotten. A Salesforce reply queued behind it is kept: it chooses its
    // sending session when it runs, so another agent (or a later sign-in) sends it.
    forget(sessionToken) {
        this.sessions.delete(sessionToken);
        this.chains.delete(sessionToken);
        for (const [key, job] of this.jobs) {
            if (job.sessionToken === sessionToken && job.kind !== 'sfdc') {
                this.#cancel(job);
                this.jobs.delete(key);
            }
        }
    }

    // Webhook entry point, used after VoiceML has already been acknowledged so
    // that a Salesforce outage never delays or fails the agent's own delivery.
    accept(session, event) {
        const sessionToken = session.sessionToken;
        this.remember(sessionToken, session);
        if (event.type === 'message') {
            this.#enqueue(`inbound:${event.sid}`, { sessionToken }, async () => {
                const live = this.#resolve(sessionToken);
                if (live) {
                    await this.handleInbound(live, event);
                }
            });
        } else if (event.type === 'message-status') {
            this.#enqueue(`ack:${event.sid}`, {}, async () => {
                await this.handleDeliveryStatus(event);
            });
        }
    }

    // Pub/Sub entry point: an agent's reply from Salesforce. `onSettled` runs
    // once the event needs nothing more from this process: sent, refused for
    // good, or of no interest. It does not run while the event waits for an
    // agent session, so the subscriber does not record it as handled.
    acceptSfdcEvent(event, { onSettled = null } = {}) {
        const settle = () => {
            try {
                onSettled?.();
            } catch (error) {
                this.logger.error(`Salesforce bridge settle callback failed: ${error.message}`);
            }
        };
        if (!isAgentMessage(event)) {
            settle();
            return false;
        }
        const key = event.replayId || event.identifier;
        if (this.store.seen(key)) {
            settle();
            return false;
        }
        const selected = this.#selectSession();
        if (!selected) {
            this.#park(event, settle);
            return false;
        }
        // If the reply has to wait after all, it takes every settle callback
        // joined to its job with it.
        return this.#enqueue(`sfdc:${key}`, { sessionToken: selected.sessionToken, kind: 'sfdc', onSettled: settle }, async (job) => {
            return this.#sendSfdcEvent(event, () => this.#settle(job));
        });
    }

    #park(event, onSettled) {
        const key = event.replayId || event.identifier;
        const waiting = this.pendingSfdcEvents.find((pending) => (pending.event.replayId || pending.event.identifier) === key);
        if (waiting) {
            const first = waiting.onSettled;
            waiting.onSettled = () => {
                first?.();
                onSettled?.();
            };
            return;
        }
        this.pendingSfdcEvents.push({ event, onSettled });
        while (this.pendingSfdcEvents.length > PENDING_EVENT_LIMIT) {
            const dropped = this.pendingSfdcEvents.shift();
            this.logger.error(`Salesforce bridge dropped reply ${dropped.event.replayId || dropped.event.identifier}: no agent session signed in and ${PENDING_EVENT_LIMIT} replies already waiting`);
            dropped.onSettled?.();
        }
    }

    // Resolves once the queued work has drained, or the timeout passes.
    async idle({ timeoutMs = 5000, intervalMs = 5 } = {}) {
        const deadline = this.now() + timeoutMs;
        while (this.jobs.size > 0 && this.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
        return this.jobs.size;
    }

    stop() {
        this.stopped = true;
        for (const job of this.jobs.values()) {
            this.#cancel(job);
        }
        this.jobs.clear();
    }

    async #maybeCreateAgentWork(correlation) {
        if (!this.autoCreateAgentWork || this.routingOwner !== 'Partner' || !correlation.workItemId || this.store.byWorkItemId(correlation.workItemId)?.agentWorkId) {
            return null;
        }
        const result = await this.client.createAgentWork({
            userId: this.userId,
            workItemId: correlation.workItemId,
            conversationIdentifier: correlation.conversationIdentifier,
            capacityWeight: this.capacityWeight,
        });
        correlation.agentWorkId = result.data?.agentWorkId || null;
        this.store.correlate(correlation.messageSid, correlation);
        return result;
    }

    // Idempotent: every interaction is marked seen only once it has succeeded,
    // so a retry after a partial failure sends only what is missing.
    async handleInbound(session, event) {
        const channelAddressIdentifier = event.to || this.channelAddressIdentifier;
        const endUserClientIdentifier = event.from;
        const results = [];
        const textKey = `${event.sid}:text`;
        if (!this.store.seen(textKey) && (event.body?.trim() || (event.media || []).length === 0)) {
            const entryId = randomUUID();
            const result = await this.client.sendText({
                channelAddressIdentifier,
                endUserClientIdentifier,
                text: event.body || '',
                entryId,
            });
            const conversationIdentifier = result.data?.conversationIdentifier;
            const workItemId = result.data?.workItemIds?.[0];
            this.store.correlate(event.sid, {
                entryId,
                conversationIdentifier,
                workItemId,
                channelAddressIdentifier,
                endUserClientIdentifier,
                direction: 'inbound',
            });
            await this.#maybeCreateAgentWork(this.store.bySid(event.sid));
            this.store.markSeen(textKey);
            results.push(result);
        }
        for (const [index, item] of (event.media || []).entries()) {
            const media = mediaSource(item);
            const mediaKey = `${event.sid}:media:${media.sid || index}`;
            if (this.store.seen(mediaKey)) {
                continue;
            }
            if (!media.url) {
                this.logger.error(`Salesforce bridge skipped attachment ${index + 1} of ${event.sid}: VoiceML sent no media URL`);
                this.store.markSeen(mediaKey);
                continue;
            }
            let response;
            try {
                response = await this.voicemlClient.fetchMedia(session, media.url);
            } catch (error) {
                if (error instanceof HttpError) {
                    throw error;
                }
                throw new HttpError(400, `VoiceML media URL is unusable: ${error.message}`, { code: 'MEDIA_URL_INVALID' });
            }
            if (!response.ok) {
                throw new HttpError(502, `VoiceML media download failed (${response.status})`, { code: 'MEDIA_DOWNLOAD_FAILED' });
            }
            const entryId = randomUUID();
            const buffer = await readBytes(response, this.maxAttachmentBytes);
            const result = await this.client.sendAttachment({
                channelAddressIdentifier,
                endUserClientIdentifier,
                text: event.body || '',
                entryId,
                attachment: {
                    buffer,
                    filename: media.filename,
                    contentType: media.contentType,
                },
            });
            const previous = this.store.bySid(event.sid) || {};
            this.store.correlate(event.sid, {
                ...previous,
                entryId,
                conversationIdentifier: result.data?.conversationIdentifier || previous.conversationIdentifier,
                workItemId: result.data?.workItemIds?.[0] || previous.workItemId,
                channelAddressIdentifier,
                endUserClientIdentifier,
                direction: 'inbound',
            });
            await this.#maybeCreateAgentWork(this.store.bySid(event.sid));
            this.store.markSeen(mediaKey);
            results.push(result);
        }
        return results;
    }

    // A delivery receipt is acknowledged once, and only counted as handled
    // after Salesforce has accepted the acknowledgement.
    async handleDeliveryStatus(event) {
        if (event.status !== 'delivered') {
            return null;
        }
        const key = `${event.sid}:${event.status}`;
        if (this.store.seen(key) || this.acksInFlight.has(key)) {
            return null;
        }
        const correlation = this.store.bySid(event.sid);
        if (!correlation || correlation.direction !== 'outbound-api') {
            return null;
        }
        this.acksInFlight.add(key);
        try {
            const result = await this.client.sendDeliveryAcknowledgement({
                conversationIdentifier: correlation.conversationIdentifier,
                endUserClientIdentifier: correlation.endUserClientIdentifier,
                entryId: correlation.entryId,
            });
            this.store.markSeen(key);
            return result;
        } finally {
            this.acksInFlight.delete(key);
        }
    }

    // Sends an agent's reply through VoiceML. Every attachment is downloaded and
    // re-hosted before anything is sent, so a failure never sends a partial reply.
    // The callback URL is always this connector's own: an event cannot redirect
    // delivery receipts elsewhere.
    async handleSfdcEvent(event, { onSettled = null } = {}) {
        const result = await this.#sendSfdcEvent(event, onSettled);
        return result === PARKED ? null : result;
    }

    async #sendSfdcEvent(event, onSettled) {
        if (!isAgentMessage(event)) {
            return null;
        }
        const eventKey = event.replayId || event.identifier;
        if (this.store.seen(eventKey)) {
            return null;
        }
        const selected = this.#selectSession();
        if (!selected) {
            this.#park(event, onSettled);
            return PARKED;
        }
        const { sessionToken, session } = selected;
        // The conversation store is keyed by stream, exactly as the webhook routes do.
        const streamToken = session.eventStreamToken;
        const from = event.channelAddressIdentifier || this.channelAddressIdentifier;
        this.conversationStore?.assertCanSend(streamToken, from, event.recipient);
        const media = [];
        for (const attachment of event.attachments || []) {
            const response = await this.client.fetchAttachment(attachment.url);
            if (!response.ok) {
                throw new HttpError(502, `Salesforce attachment download failed (${response.status})`, { code: 'SFDC_ATTACHMENT_DOWNLOAD_FAILED' });
            }
            const buffer = await readBytes(response, this.maxAttachmentBytes);
            const uploaded = await this.mediaService.upload(sessionToken, session, {
                buffer,
                mimetype: attachment.mimeType || sniffContentType(buffer) || 'application/octet-stream',
                originalname: attachment.name || 'attachment',
            }, this.sessionStore);
            media.push(uploaded);
        }
        const created = await this.voicemlClient.createMessage(session, {
            From: from,
            To: event.recipient,
            Body: event.text || '',
            MediaUrl: media.map((item) => item.source_url),
            StatusCallback: `${this.publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`,
        });
        this.store.correlate(created.sid, {
            entryId: event.identifier,
            conversationIdentifier: event.conversationIdentifier,
            workItemId: event.workItemId,
            channelAddressIdentifier: from,
            endUserClientIdentifier: event.recipient,
            direction: 'outbound-api',
        });
        this.store.markSeen(eventKey);
        // Keep the agent's own thread in step with what Salesforce sent.
        if (this.conversationStore) {
            const stored = this.conversationStore.upsert(streamToken, { ...created, direction: 'outbound-api', media });
            this.eventHub?.publish(session, { ...stored, type: 'message' });
        }
        return created;
    }

    // Only a live session may drive the bridge, and only for the pinned account
    // when one is configured.
    #resolve(sessionToken) {
        const session = this.sessionStore.getByToken(sessionToken);
        if (!session || (this.allowedAccountSid && session.accountSid !== this.allowedAccountSid)) {
            return null;
        }
        return session;
    }

    // Chooses the agent session that sends a Salesforce reply: the most recently
    // active live one. Sessions from several VoiceML accounts at once are
    // ambiguous, so nothing is sent until SFDC_VOICEML_ACCOUNT_SID names one.
    #selectSession() {
        const live = [];
        for (const [sessionToken, entry] of this.sessions) {
            const session = this.#resolve(sessionToken);
            if (!session) {
                this.sessions.delete(sessionToken);
                continue;
            }
            live.push({ sessionToken, session, lastActiveAt: entry.lastActiveAt });
        }
        if (live.length === 0) {
            return null;
        }
        const accounts = new Set(live.map(({ session }) => `${session.baseUrl}|${session.accountSid}`));
        if (accounts.size > 1) {
            this.logger.error('Salesforce bridge: agents from several VoiceML accounts are signed in; set SFDC_VOICEML_ACCOUNT_SID to choose which one sends replies');
            return null;
        }
        return live.sort((left, right) => right.lastActiveAt - left.lastActiveAt)[0];
    }

    #enqueue(key, { sessionToken = null, kind = null, onSettled = null }, run) {
        if (this.stopped) {
            return false;
        }
        const existing = this.jobs.get(key);
        if (existing) {
            // A duplicate delivery joins the job already queued for it.
            if (onSettled) {
                existing.settlers.push(onSettled);
            }
            return false;
        }
        if (this.jobs.size >= this.maxQueue) {
            this.logger.error(`Salesforce bridge queue is full; dropping ${key}`);
            onSettled?.();
            return false;
        }
        const job = { key, sessionToken, kind, run, settlers: onSettled ? [onSettled] : [], attempts: 0, timer: null, cancelled: false };
        this.jobs.set(key, job);
        const start = () => this.#run(job);
        if (sessionToken) {
            // Work for one agent keeps its order.
            const next = (this.chains.get(sessionToken) || Promise.resolve()).then(start, start);
            this.chains.set(sessionToken, next);
            next.then(() => {
                if (this.chains.get(sessionToken) === next) {
                    this.chains.delete(sessionToken);
                }
            }, () => {});
        } else {
            queueMicrotask(start);
        }
        return true;
    }

    // Retries transient failures with backoff and gives up on the rest. A job
    // stays keyed while it waits, so duplicate deliveries join it instead of
    // starting a second one.
    async #run(job) {
        for (;;) {
            try {
                const outcome = await job.run(job);
                this.jobs.delete(job.key);
                // A parked event hands its settlement to the pending list.
                if (outcome !== PARKED) {
                    this.#settle(job);
                }
                return;
            } catch (error) {
                job.attempts += 1;
                if (job.cancelled || !this.#retryable(error) || job.attempts >= this.maxAttempts) {
                    this.jobs.delete(job.key);
                    this.logger.error(`Salesforce bridge dropped ${job.key} after ${job.attempts} attempt(s): ${error.message}`);
                    // Work abandoned by a shutdown is not settled, so it is replayed on restart.
                    if (!this.stopped) {
                        this.#settle(job);
                    }
                    return;
                }
                await new Promise((resolve) => {
                    job.timer = setTimeout(resolve, this.#delay(job.attempts));
                    job.timer.unref?.();
                });
                job.timer = null;
                if (job.cancelled) {
                    this.jobs.delete(job.key);
                    return;
                }
            }
        }
    }

    #settle(job) {
        const settlers = job.settlers;
        job.settlers = [];
        for (const settle of settlers) {
            settle();
        }
    }

    #cancel(job) {
        job.cancelled = true;
        clearTimeout(job.timer);
    }

    #delay(attempt) {
        return Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** (attempt - 1));
    }

    #retryable(error) {
        return error instanceof HttpError && (RETRYABLE_STATUSES.has(error.status) || error.code === 'UPSTREAM_UNAVAILABLE');
    }
}
