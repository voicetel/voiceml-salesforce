import { createHash } from 'node:crypto';
import { agentKeyFrom } from './agent-key.js';
import { JobStore } from './job-store.js';
import { SfdcConversationStore } from './sfdc-conversation-store.js';
import { HttpError, readBytes } from './http.js';

// Failures worth retrying: the remote side refused temporarily or the network failed.
const RETRYABLE_STATUSES = new Set([401, 408, 429, 500, 502, 503, 504]);
// Returned by a job that parked its event for later instead of finishing it.
const PARKED = Symbol('parked');
// Agent replies are sent one at a time, in the order Salesforce issued them.
const REPLY_ORDER = 'salesforce-replies';
// The worker looks again about this often while a job waits for its next attempt.
const POLL_MS = 1000;
function key(value) {
    return createHash('sha256').update(value || '').digest('hex');
}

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

// Maps VoiceML messages to Salesforce interactions and Salesforce replies back
// to VoiceML. The work is kept in the state database: a job survives a
// connector restart, and a duplicate delivery joins the job already recorded.
// The agent an inbound message belongs to; a session from before durable
// callback routes falls back to its own key.
function durableAgentKey(session) {
    return session?.agentKey || (session?.accountSid && session?.identity ? agentKeyFrom(session.accountSid, session.identity) : null);
}

function inboundOrderKey(session) {
    return durableAgentKey(session) || session.key || key(session.sessionToken);
}

export class SfdcMessageBridge {
    // Ordering keys with a job running.
    #active = new Set();
    // Acknowledgements being sent, so one receipt is never acknowledged twice at once.
    #acksInFlight = new Set();
    // True until the first check: a reply may be waiting from before a restart.
    #parked = true;
    #pumping = false;
    #wanted = false;
    #timer = null;

    constructor({
        client,
        voicemlClient,
        mediaService,
        sessionStore,
        state = null,
        conversationStore = null,
        eventHub = null,
        rtcMessageRouter = null,
        store = null,
        jobs = null,
        channelAddressIdentifier,
        publicBaseUrl,
        routingOwner = 'Salesforce',
        autoCreateAgentWork = false,
        userId,
        capacityWeight = 1,
        allowedAccountSid = null,
        sessionValidator = null,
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
        this.state = state || sessionStore?.state;
        if (!this.state) {
            throw new Error('SfdcMessageBridge needs the state database');
        }
        this.conversationStore = conversationStore;
        this.eventHub = eventHub;
        this.rtcMessageRouter = rtcMessageRouter;
        this.store = store || new SfdcConversationStore({ state: this.state, now });
        this.jobs = jobs || new JobStore({ state: this.state, now, maxJobs: maxQueue });
        this.channelAddressIdentifier = channelAddressIdentifier;
        this.publicBaseUrl = publicBaseUrl;
        this.routingOwner = routingOwner;
        this.autoCreateAgentWork = autoCreateAgentWork;
        this.userId = userId;
        this.capacityWeight = capacityWeight;
        this.allowedAccountSid = allowedAccountSid;
        this.sessionValidator = sessionValidator;
        this.maxAttachmentBytes = maxAttachmentBytes;
        this.maxAttempts = maxAttempts;
        this.retryBaseDelayMs = retryBaseDelayMs;
        this.retryMaxDelayMs = retryMaxDelayMs;
        this.logger = logger;
        this.now = now;
        // Credentials are never held here: they are read from the session store
        // at use time, so a session that logged out or expired cannot be used.
        this.stopped = false;
    }

    // Runs what is already recorded: work a stopped process left unfinished,
    // and replies that were waiting for an agent.
    async start() {
        await this.jobs.recover();
        // A restart must not leave replies parked merely because the process
        // lost its in-memory "have I checked?" flag. Release them only when a
        // live, unambiguous sender exists; otherwise they remain durable.
        const selected = await this.#selectSession();
        if (selected) {
            await this.jobs.releaseParked();
            this.#parked = false;
        }
        this.#schedule(await this.jobs.nextRunAt());
        this.kick();
    }

    // Starts whatever is due, now and as it falls due.
    kick() {
        this.#wanted = true;
        if (this.#pumping || this.stopped) {
            return;
        }
        // Started outside any transaction the caller is in: the work is its own.
        this.state.detached(() => this.#drain()).catch((error) => {
            if (this.stopped) {
                return;
            }
            this.logger.error(`Salesforce bridge could not run queued work: ${error.message}`);
            this.#schedule(this.now() + POLL_MS);
        });
    }

    // Records the work an event owes Salesforce without starting it, so that a
    // caller can commit it together with the event it belongs to.
    async record(session, event) {
        if (event.type === 'message') {
            // Keyed to the agent, not to the browser session that happened to be
            // live: the message still reaches Salesforce after that session ends.
            return this.#record({ id: `inbound:${event.sid}`, kind: 'inbound', orderKey: inboundOrderKey(session), value: event });
        }
        if (event.type === 'message-status') {
            return this.#record({ id: `ack:${event.sid}`, kind: 'ack', value: event });
        }
        return { created: false, full: false };
    }

    // Webhook entry point: records the work and lets it run. Used after VoiceML
    // has already been acknowledged, so a Salesforce outage never delays or
    // fails the agent's own delivery.
    async accept(session, event) {
        await this.record(session, event);
        await this.resume(session);
    }

    // Takes up work already recorded for a session's event, once the sender
    // has been answered: the session counts as active, replies that were
    // waiting for it are released, and due work is started.
    async resume(session) {
        await this.remember(session.sessionToken, session);
        this.kick();
    }

    // Pub/Sub entry point: an agent's reply from Salesforce. `onSettled` runs
    // once the event needs nothing more from Pub/Sub, which is as soon as the
    // reply is recorded: the record outlives a restart, so the event is not
    // delivered again.
    async acceptSfdcEvent(event, { onSettled = null } = {}) {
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
        const eventKey = String(event.replayId || event.identifier || key(JSON.stringify(event)));
        if (await this.store.seen(eventKey)) {
            settle();
            return false;
        }
        // With several VoiceML accounts signed in, nothing is sent until one is named.
        const selected = await this.#selectSession();
        const recorded = await this.state.transaction(async () => {
            const result = await this.#record({ id: `sfdc:${eventKey}`, kind: 'sfdc', orderKey: REPLY_ORDER, state: selected ? 'queued' : 'parked', value: event });
            if (selected?.session) {
                await this.#saveOutbound(eventKey, `sfdc:${eventKey}`, durableAgentKey(selected.session), { event });
            }
            return result;
        });
        settle();
        if (!selected) {
            this.#parked = true;
        } else {
            this.kick();
        }
        return recorded.created && Boolean(selected);
    }

    // Registers an agent session as a possible sender and releases any replies
    // that were waiting for one.
    async remember(sessionToken, session) {
        if (!sessionToken || !session) {
            return [];
        }
        await this.sessionStore.touch(session.key || key(sessionToken));
        if (!this.#parked) {
            return [];
        }
        const released = await this.jobs.releaseParked();
        this.#parked = false;
        if (released.length > 0) {
            this.kick();
        }
        return released;
    }

    // Called on logout. Nothing queued is dropped: a customer's message still
    // goes to Salesforce, and a Salesforce reply chooses its sender when it
    // runs. Work recorded before inbound jobs were keyed to the agent is moved
    // to the agent, so it does not depend on the session that is ending.
    async forget(sessionToken, session = null) {
        if (session?.agentKey) {
            await this.jobs.rekey(key(sessionToken), session.agentKey);
        }
    }

    // Resolves with the number of jobs still in flight once the queued work has
    // drained, or the timeout passes. The deadline is the wall clock, so it
    // holds whatever clock the bridge itself is keeping.
    async idle({ timeoutMs = 5000, intervalMs = 5 } = {}) {
        const deadline = Date.now() + timeoutMs;
        while ((await this.jobs.pendingCount()) > 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
        return this.jobs.pendingCount();
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.#timer?.handle);
        this.#timer = null;
        // Work in flight is left to finish; see settle(). A job that does not
        // is recorded as unfinished, so it runs again after the restart.
    }

    // Resolves once no job is running, or the timeout passes. Shutdown calls
    // it so that work in flight is recorded as done before the state closes.
    async settle({ timeoutMs = 2000, intervalMs = 5 } = {}) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const running = await this.jobs.count('running').catch(() => 0);
            if (running === 0) {
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
    }

    // Queued and running jobs.
    pendingCount() {
        return this.jobs.pendingCount();
    }

    // Replies waiting for an agent to sign in.
    parkedCount() {
        return this.jobs.count('parked');
    }

    failedCount() {
        return this.jobs.failedCount();
    }

    failedJobs(options = {}) {
        return this.jobs.listFailed(options);
    }

    async replayFailed(id) {
        const result = await this.jobs.replay(id);
        if (result === 'queued') {
            this.#schedule(await this.jobs.nextRunAt());
            this.kick();
        }
        return result;
    }

    async counts() {
        const counts = await this.jobs.counts();
        return {
            queued: counts.queued || 0,
            running: counts.running || 0,
            parked: counts.parked || 0,
            failed: counts.failed || 0,
        };
    }

    // Live sessions this bridge may send from.
    async sessionCount() {
        let count = 0;
        for (const session of await this.sessionStore.liveSessions()) {
            if (await this.#sessionAllowed(session)) {
                count += 1;
            }
        }
        return count;
    }

    // Idempotent: every interaction is marked seen only once it has succeeded,
    // so a retry after a partial failure sends only what is missing.
    async handleInbound(session, event) {
        const channelAddressIdentifier = event.to || this.channelAddressIdentifier;
        const endUserClientIdentifier = event.from;
        const results = [];
        const textKey = `${event.sid}:text`;
        if (!(await this.store.seen(textKey)) && (event.body?.trim() || (event.media || []).length === 0)) {
            const entryId = key(`${event.sid}:text`);
            const result = await this.client.sendText({
                channelAddressIdentifier,
                endUserClientIdentifier,
                text: event.body || '',
                entryId,
            });
            const conversationIdentifier = result.data?.conversationIdentifier;
            const workItemId = result.data?.workItemIds?.[0];
            await this.store.correlate(event.sid, {
                entryId,
                conversationIdentifier,
                workItemId,
                channelAddressIdentifier,
                endUserClientIdentifier,
                direction: 'inbound',
                transport: event.transport || 'rest',
                replyAddress: event.replyAddress || null,
            });
            await this.#maybeCreateAgentWork(await this.store.bySid(event.sid));
            await this.store.markSeen(textKey);
            results.push(result);
        }
        for (const [index, item] of (event.media || []).entries()) {
            const media = mediaSource(item);
            const mediaKey = `${event.sid}:media:${media.sid || index}`;
            if (await this.store.seen(mediaKey)) {
                continue;
            }
            if (!media.url) {
                this.logger.error(`Salesforce bridge skipped attachment ${index + 1} of ${event.sid}: VoiceML sent no media URL`);
                await this.store.markSeen(mediaKey);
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
            const entryId = key(`${event.sid}:media:${media.sid || index}`);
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
            const previous = await this.store.bySid(event.sid) || {};
            await this.store.correlate(event.sid, {
                ...previous,
                entryId,
                conversationIdentifier: result.data?.conversationIdentifier || previous.conversationIdentifier,
                workItemId: result.data?.workItemIds?.[0] || previous.workItemId,
                channelAddressIdentifier,
                endUserClientIdentifier,
                direction: 'inbound',
                transport: event.transport || 'rest',
                replyAddress: event.replyAddress || null,
            });
            await this.#maybeCreateAgentWork(await this.store.bySid(event.sid));
            await this.store.markSeen(mediaKey);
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
        const marker = `${event.sid}:${event.status}`;
        if ((await this.store.seen(marker)) || this.#acksInFlight.has(marker)) {
            return null;
        }
        const correlation = await this.store.bySid(event.sid);
        if (!correlation || correlation.direction !== 'outbound-api') {
            return null;
        }
        this.#acksInFlight.add(marker);
        try {
            const result = await this.client.sendDeliveryAcknowledgement({
                conversationIdentifier: correlation.conversationIdentifier,
                endUserClientIdentifier: correlation.endUserClientIdentifier,
                entryId: correlation.entryId,
                acknowledgementId: key(`ack:${event.sid}:${event.status}`),
            });
            await this.store.markSeen(marker);
            return result;
        } finally {
            this.#acksInFlight.delete(marker);
        }
    }

    // Sends an agent's reply now, when a session can send it. With nobody
    // signed in it is recorded, and goes out when an agent signs in.
    async handleSfdcEvent(event) {
        if (!isAgentMessage(event)) {
            return null;
        }
        const eventKey = String(event.replayId || event.identifier || key(JSON.stringify(event)));
        if (await this.store.seen(eventKey)) {
            return null;
        }
        if (!(await this.#selectSession())) {
            this.#parked = true;
            await this.#record({ id: `sfdc:${eventKey}`, kind: 'sfdc', orderKey: REPLY_ORDER, state: 'parked', value: event });
            return null;
        }
        try {
            return await this.#sendSfdcEvent(event);
        } catch (error) {
            // The direct compatibility entry point also leaves durable work
            // behind after a failed attempt. The normal Pub/Sub path records
            // before sending; this covers callers that use the older method.
            await this.#record({ id: `sfdc:${eventKey}`, kind: 'sfdc', orderKey: REPLY_ORDER, state: 'queued', value: event });
            this.kick();
            throw error;
        }
    }

    // Sends an agent's reply through VoiceML. Every attachment is downloaded and
    // re-hosted before anything is sent, so a failure never sends a partial reply.
    // The callback URL is always this connector's own: an event cannot redirect
    // delivery receipts elsewhere.
    async #sendSfdcEvent(event) {
        if (!isAgentMessage(event)) {
            return null;
        }
        const eventKey = String(event.replayId || event.identifier || key(JSON.stringify(event)));
        if (await this.store.seen(eventKey)) {
            return null;
        }
        const selected = await this.#selectSession();
        if (!selected) {
            // Nobody can send it now. It waits until an agent signs in.
            this.#parked = true;
            return PARKED;
        }
        const { session } = selected;
        const outbound = await this.#outbound(eventKey);
        // A replay id identifies one Salesforce interaction. If a previous
        // attempt saved its event, never let a changed payload send another.
        event = outbound?.event || event;
        // The conversation store is keyed by the durable agent stream, not the
        // ephemeral session token.
        const streamToken = outbound?.streamKey || session.eventStreamKey || session.eventStreamToken;
        const from = outbound?.from || event.channelAddressIdentifier || this.channelAddressIdentifier;
        const prior = event.conversationIdentifier ? await this.store.byConversationId(event.conversationIdentifier) : null;
        if (prior?.transport === 'rtc') {
            return this.#sendRtcSfdcEvent(event, prior, session, streamToken, from, eventKey);
        }
        await this.conversationStore?.assertCanSend(streamToken, from, event.recipient);
        let created;
        let media;
        if (outbound?.created) {
            // VoiceML accepted the message but a later database step failed.
            // Finish the local bookkeeping without sending it a second time.
            created = outbound.created;
            media = outbound.media || [];
        } else {
            media = [];
            for (const attachment of event.attachments || []) {
                const response = await this.client.fetchAttachment(attachment.url);
                if (!response.ok) {
                    throw new HttpError(502, `Salesforce attachment download failed (${response.status})`, { code: 'SFDC_ATTACHMENT_DOWNLOAD_FAILED' });
                }
                const buffer = await readBytes(response, this.maxAttachmentBytes);
                const uploaded = await this.mediaService.upload(session.sessionToken, session, {
                    buffer,
                    mimetype: attachment.mimeType || sniffContentType(buffer) || 'application/octet-stream',
                    originalname: attachment.name || 'attachment',
                }, this.sessionStore);
                media.push(uploaded);
            }
            created = await this.voicemlClient.createMessage(session, {
                From: from,
                To: event.recipient,
                Body: event.text || '',
                MediaUrl: media.map((item) => item.source_url),
                StatusCallback: `${this.publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`,
                // VoiceML uses this stable key to coalesce retries after an
                // unknown upstream outcome. It is not a form field.
                IdempotencyKey: `sfdc:${eventKey}`,
            });
            // Save the accepted resource immediately, before correlation or
            // thread writes. A crash here is recoverable without a duplicate.
            await this.#saveOutbound(eventKey, `sfdc:${eventKey}`, durableAgentKey(session) || session.key, {
                event,
                created,
                media,
                streamKey: streamToken,
                from,
            });
        }
        await this.store.correlate(created.sid, {
            entryId: event.identifier || eventKey,
            conversationIdentifier: event.conversationIdentifier,
            workItemId: event.workItemId,
            channelAddressIdentifier: from,
            endUserClientIdentifier: event.recipient,
            direction: 'outbound-api',
        });
        await this.store.markSeen(eventKey);
        // Keep the agent's own thread in step with what Salesforce sent.
        if (this.conversationStore) {
            const stored = await this.conversationStore.upsert(streamToken, { ...created, direction: 'outbound-api', media });
            await this.eventHub?.publish(session, { ...stored, type: 'message' });
        }
        return created;
    }

    async #sendRtcSfdcEvent(event, prior, session, streamToken, from, eventKey) {
        if ((event.attachments || []).length > 0) {
            throw new HttpError(400, 'Attachments are not supported for RTC extension messages', { code: 'RTC_ATTACHMENTS_UNSUPPORTED' });
        }
        if (!this.rtcMessageRouter || !this.conversationStore) {
            throw new HttpError(503, 'RTC message routing is not available', { code: 'RTC_MESSAGE_ROUTER_UNAVAILABLE' });
        }
        const outbound = await this.#outbound(eventKey);
        const to = outbound?.to || prior.replyAddress || event.recipient;
        // RTC has its own transport, but it is still an SMS send and must obey
        // the same account-scoped STOP/START state as REST messages.
        await this.conversationStore.assertCanSend(streamToken, from, event.recipient || to);
        let sent;
        let sid;
        if (outbound?.transport === 'rtc' && outbound.created) {
            sent = { id: outbound.created.rtcRef, to };
            sid = outbound.created.sid;
        } else {
            sent = await this.rtcMessageRouter.send(session, {
                commandId: `rtc:${eventKey}`,
                to,
                text: event.text || '',
            });
            sid = `RT${key(`${session.accountSid}:${sent.id}:${to}`).slice(0, 32)}`;
            await this.#saveOutbound(eventKey, `sfdc:${eventKey}`, durableAgentKey(session) || session.key, {
                event,
                transport: 'rtc',
                to,
                created: { sid, rtcRef: sent.id, direction: 'outbound-api', status: 'sent' },
                media: [],
                streamKey: streamToken,
                from,
            });
        }
        await this.conversationStore.linkRtcMessage(streamToken, sent.id, sid, 'outbound-api');
        await this.store.correlate(sid, {
            entryId: event.identifier || eventKey,
            conversationIdentifier: event.conversationIdentifier,
            workItemId: event.workItemId,
            channelAddressIdentifier: from,
            endUserClientIdentifier: event.recipient,
            direction: 'outbound-api',
            transport: 'rtc',
            replyAddress: to,
        });
        await this.store.markSeen(eventKey);
        const now = new Date().toISOString();
        const stored = await this.conversationStore.upsert(streamToken, {
            sid,
            direction: 'outbound-api',
            status: 'sent',
            from,
            to: event.recipient,
            body: event.text || '',
            transport: 'rtc',
            replyAddress: to,
            rtcRef: sent.id,
            date_created: now,
            date_updated: now,
        });
        await this.eventHub?.publish(session, { ...stored, type: 'message' });
        return { sid: sent.id, direction: 'outbound-api', status: 'sent' };
    }

    async #maybeCreateAgentWork(correlation) {
        if (!this.autoCreateAgentWork || this.routingOwner !== 'Partner' || !correlation.workItemId) {
            return null;
        }
        // AgentWork is created once per work item, whoever gets there first.
        if (!(await this.store.claimWorkItem(correlation.workItemId))) {
            return null;
        }
        try {
            const result = await this.client.createAgentWork({
                userId: this.userId,
                workItemId: correlation.workItemId,
                conversationIdentifier: correlation.conversationIdentifier,
                capacityWeight: this.capacityWeight,
                routingCorrelationId: `agent-work:${correlation.workItemId}`,
            });
            correlation.agentWorkId = result.data?.agentWorkId || null;
            await this.store.correlate(correlation.messageSid, correlation);
            await this.store.setAgentWorkId(correlation.workItemId, correlation.agentWorkId);
            return result;
        } catch (error) {
            // The attempt failed, so the next one may create the work item.
            await this.store.releaseWorkItem(correlation.workItemId).catch(() => {});
            throw error;
        }
    }

    // Only a live session may drive the bridge, and only for the pinned
    // account when one is configured.
    #allowed(session) {
        return !this.allowedAccountSid || session.accountSid === this.allowedAccountSid;
    }

    async #sessionAllowed(session) {
        if (!this.#allowed(session)) {
            return false;
        }
        if (!this.sessionValidator) {
            return true;
        }
        try {
            this.sessionValidator(session);
            return true;
        } catch {
            return false;
        }
    }

    // Chooses the agent session that sends a Salesforce reply: the most recently
    // active live one. Sessions from several VoiceML accounts at once are
    // ambiguous, so nothing is sent until SFDC_VOICEML_ACCOUNT_SID names one.
    async #selectSession() {
        const live = [];
        for (const session of await this.sessionStore.liveSessions()) {
            if (await this.#sessionAllowed(session)) {
                live.push(session);
            }
        }
        if (live.length === 0) {
            return null;
        }
        const accounts = new Set(live.map((session) => `${session.baseUrl}|${session.accountSid}`));
        if (accounts.size > 1) {
            this.logger.error('Salesforce bridge: agents from several VoiceML accounts are signed in; set SFDC_VOICEML_ACCOUNT_SID to choose which one sends replies');
            return null;
        }
        return { session: live[0] };
    }

    async #outbound(eventKey) {
        const row = await this.state.get('SELECT value FROM outbound_replies WHERE event_key = ? AND expires_at > ?', key(String(eventKey)), this.now());
        return row ? this.state.open(row.value) : null;
    }

    async #saveOutbound(eventKey, jobId, agentKey, value) {
        const previous = await this.#outbound(eventKey);
        // A duplicate Pub/Sub delivery may arrive after VoiceML accepted the
        // reply but before its correlation was saved. Never erase that accepted
        // resource with the preliminary { event } record.
        if (previous?.created && !value.created) {
            return;
        }
        const time = this.now();
        await this.state.run(
            `INSERT INTO outbound_replies (event_key, job_id, agent_key, value, created, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (event_key) DO UPDATE SET
                job_id = excluded.job_id,
                agent_key = excluded.agent_key,
                value = excluded.value,
                created = excluded.created,
                created_at = excluded.created_at,
                expires_at = excluded.expires_at`,
            key(String(eventKey)),
            jobId,
            agentKey || key(String(eventKey)),
            this.state.seal(value),
            value.created?.sid || null,
            time,
            time + 7 * 24 * 60 * 60 * 1000,
        );
    }

    async #record(job) {
        const recorded = await this.jobs.enqueue(job);
        if (recorded.full) {
            this.logger.error(`Salesforce bridge queue is full; stored ${job.id} as failed for operator replay`);
        }
        return recorded;
    }

    // Runs due jobs until none is left. Jobs that share an ordering key run one
    // at a time, oldest first; everything else runs in parallel.
    async #drain() {
        this.#pumping = true;
        try {
            while (this.#wanted && !this.stopped) {
                this.#wanted = false;
                for (;;) {
                    const job = await this.jobs.next(this.#active);
                    if (!job) {
                        break;
                    }
                    if (job.orderKey !== null) {
                        this.#active.add(job.orderKey);
                    }
                    await this.jobs.running(job.id);
                    this.#run(job)
                        .catch((error) => this.logger.error(`Salesforce bridge lost ${job.id}: ${error.message}`))
                        .finally(() => {
                            if (job.orderKey !== null) {
                                this.#active.delete(job.orderKey);
                            }
                            this.kick();
                        });
                }
            }
        } finally {
            this.#pumping = false;
        }
        if (this.stopped) {
            return;
        }
        // A job waiting for a later attempt is looked at again when it is due,
        // even if the timer that was set for it has already fired.
        const due = await this.jobs.nextRunAt();
        if (due !== null) {
            this.#schedule(Math.max(due, this.now() + POLL_MS));
        }
    }

    // Retries transient failures with backoff and gives up on the rest. A job
    // that waits for a retry keeps its place, so duplicate deliveries join it
    // instead of starting a second one.
    async #run(job) {
        let outcome;
        try {
            outcome = await this.#execute(job);
        } catch (error) {
            const attempts = job.attempts + 1;
            if (this.#retryable(error) && attempts < this.maxAttempts) {
                const runAt = this.now() + this.#delay(attempts);
                await this.jobs.retry(job.id, attempts, runAt);
                this.#schedule(runAt);
                return;
            }
            await this.jobs.fail(job.id, attempts, error);
            this.logger.error(`Salesforce bridge stored failed job ${job.id} after ${attempts} attempt(s): ${error.code || error.status || 'error'}`);
            return;
        }
        if (outcome === PARKED) {
            await this.jobs.park(job.id);
            return;
        }
        await this.jobs.done(job.id);
    }

    async #execute(job) {
        const { event } = job;
        if (job.kind === 'inbound') {
            // The agent's live session if there is one, otherwise its durable
            // callback route; never the credentials of a session that has ended.
            const session = await this.sessionStore.getByKey(job.orderKey);
            if (!session) {
                // Kept with the failed jobs, where an operator can see and replay it.
                throw new HttpError(410, 'The agent this message arrived for has no live session or callback route', { code: 'AGENT_ROUTE_EXPIRED' });
            }
            if (!await this.#sessionAllowed(session)) {
                throw new HttpError(403, 'The agent binding is no longer valid', { code: 'AGENT_CONFIGURATION_CHANGED' });
            }
            return this.handleInbound(session, event);
        }
        if (job.kind === 'ack') {
            return this.handleDeliveryStatus(event);
        }
        return this.#sendSfdcEvent(event);
    }

    // One timer for the earliest moment any job is due.
    #schedule(runAt) {
        if (runAt === null || runAt === undefined || this.stopped) {
            return;
        }
        if (this.#timer && this.#timer.at <= runAt) {
            return;
        }
        clearTimeout(this.#timer?.handle);
        const handle = setTimeout(() => {
            this.#timer = null;
            this.kick();
        }, Math.max(0, runAt - this.now()));
        handle.unref?.();
        this.#timer = { handle, at: runAt };
    }

    #delay(attempt) {
        return Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** (attempt - 1));
    }

    #retryable(error) {
        return error instanceof HttpError && (RETRYABLE_STATUSES.has(error.status) || error.code === 'UPSTREAM_UNAVAILABLE');
    }
}
