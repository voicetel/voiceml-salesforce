import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationStore } from '../server/conversation-store.js';
import { HttpError } from '../server/http.js';
import { MediaService } from '../server/media-service.js';
import { SfdcConversationStore } from '../server/sfdc-conversation-store.js';
import { SfdcMessageBridge, sniffContentType } from '../server/sfdc-message-bridge.js';
import { SessionStore } from '../server/session-store.js';
import { normalizeVoiceMLWebhook } from '../server/voiceml-events.js';
import { appConfig, CALLER_ID, CUSTOMER_NUMBER, sessionCredentials } from './helpers.js';

const OUTBOUND_SID = 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const INBOUND_SID = 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MEDIA_SID = 'MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const inboundEvent = () => ({
    type: 'message',
    sid: INBOUND_SID,
    from: CUSTOMER_NUMBER,
    to: CALLER_ID,
    body: 'Inbound photo',
    media: [{
        sid: MEDIA_SID,
        sourceUrl: `https://voiceml.voicetel.com/media/${MEDIA_SID}.jpg`,
        contentType: 'image/jpeg',
        filename: 'photo.jpg',
        storage: 'remote',
    }],
});

// An event's own callback URL must never decide where delivery receipts go.
const agentReply = (overrides = {}) => ({
    replayId: '42',
    identifier: 'entry-1',
    conversationIdentifier: 'conv-1',
    channelAddressIdentifier: CALLER_ID,
    recipient: CUSTOMER_NUMBER,
    entryType: 'Message',
    messageType: 'StaticContentMessage',
    text: 'Agent reply',
    statusCallback: 'https://attacker.example/collect',
    ...overrides,
});

describe('Salesforce messaging bridge', () => {
    let directory;
    let sessionStore;
    let session;
    let client;
    let voicemlClient;
    let conversationStore;
    let eventHub;
    let store;
    let logger;
    let bridge;

    beforeEach(async () => {
        directory = await mkdtemp(path.join(tmpdir(), 'voiceml-sfdc-bridge-'));
        sessionStore = new SessionStore();
        session = sessionStore.create(sessionCredentials());
        client = {
            sendText: vi.fn(async () => ({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-1'] } })),
            sendAttachment: vi.fn(async () => ({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-1'] } })),
            createAgentWork: vi.fn(async () => ({ data: { agentWorkId: 'aw-1' } })),
            sendDeliveryAcknowledgement: vi.fn(async () => ({ data: { success: true } })),
            fetchAttachment: vi.fn(async () => new Response('sf-image', { status: 200 })),
        };
        voicemlClient = {
            fetchMedia: vi.fn(async () => new Response('vm-image', { status: 200 })),
            createMessage: vi.fn(async () => ({ sid: OUTBOUND_SID, direction: 'outbound-api', status: 'queued' })),
        };
        conversationStore = new ConversationStore({ now: () => new Date('2026-12-08T12:00:00Z') });
        conversationStore.bind(session.eventStreamToken, session.accountSid);
        eventHub = { publish: vi.fn() };
        store = new SfdcConversationStore();
        logger = { error: vi.fn() };
        bridge = makeBridge();
    });

    function makeBridge(overrides = {}) {
        return new SfdcMessageBridge({
            client,
            voicemlClient,
            mediaService: new MediaService({
                directory,
                maxBytes: 1024,
                publicBaseUrl: appConfig().publicBaseUrl,
                secret: appConfig().recordingLinkSecret,
                ttlSeconds: 300,
            }),
            sessionStore,
            conversationStore,
            eventHub,
            store,
            channelAddressIdentifier: CALLER_ID,
            publicBaseUrl: appConfig().publicBaseUrl,
            routingOwner: 'Partner',
            autoCreateAgentWork: true,
            userId: '005000000000000AAA',
            capacityWeight: 1,
            retryBaseDelayMs: 1,
            logger,
            ...overrides,
        });
    }

    afterEach(async () => {
        bridge.stop();
        await rm(directory, { recursive: true, force: true });
    });

    it('posts inbound text and attachments, correlates work once, and deduplicates callbacks', async () => {
        await bridge.handleInbound(session, inboundEvent());
        expect(client.sendText).toHaveBeenCalledWith(expect.objectContaining({
            channelAddressIdentifier: CALLER_ID,
            endUserClientIdentifier: CUSTOMER_NUMBER,
            text: 'Inbound photo',
        }));
        expect(client.sendAttachment).toHaveBeenCalledOnce();
        expect(client.sendAttachment.mock.calls[0][0].attachment.buffer.toString()).toBe('vm-image');
        expect(client.createAgentWork).toHaveBeenCalledOnce();
        expect(store.bySid(INBOUND_SID)).toMatchObject({
            conversationIdentifier: 'conv-1',
            workItemId: 'work-1',
            direction: 'inbound',
            agentWorkId: 'aw-1',
        });
        await bridge.handleInbound(session, inboundEvent());
        expect(client.sendText).toHaveBeenCalledOnce();
        expect(client.sendAttachment).toHaveBeenCalledOnce();
        expect(client.createAgentWork).toHaveBeenCalledOnce();
    });

    it('forwards an inbound MMS exactly as the VoiceML webhook delivers it', async () => {
        // The real webhook path: VoiceML's form body, normalized, then handed over.
        const event = normalizeVoiceMLWebhook({
            MessageSid: INBOUND_SID,
            From: CUSTOMER_NUMBER,
            To: CALLER_ID,
            Body: 'Inbound photo',
            NumMedia: '1',
            MediaUrl0: `https://voiceml.voicetel.com/media/${MEDIA_SID}.jpg`,
            MediaContentType0: 'image/jpeg',
        });
        bridge.accept(session, event);
        expect(await bridge.idle()).toBe(0);
        expect(voicemlClient.fetchMedia).toHaveBeenCalledWith(expect.objectContaining({ accountSid: session.accountSid }), `https://voiceml.voicetel.com/media/${MEDIA_SID}.jpg`);
        expect(client.sendAttachment).toHaveBeenCalledOnce();
        expect(client.sendAttachment.mock.calls[0][0].attachment).toMatchObject({ contentType: 'image/jpeg', filename: 'attachment-1' });
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('skips an attachment VoiceML announced without a URL and still sends the rest', async () => {
        const event = normalizeVoiceMLWebhook({ MessageSid: INBOUND_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Two', NumMedia: '1' });
        await bridge.handleInbound(session, event);
        expect(client.sendText).toHaveBeenCalledOnce();
        expect(voicemlClient.fetchMedia).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no media URL'));
    });

    it('settles a Salesforce reply only once it has been sent, including after waiting for a session', async () => {
        const settled = vi.fn();
        expect(bridge.acceptSfdcEvent(agentReply({ replayId: '50' }), { onSettled: settled })).toBe(false);
        expect(settled).not.toHaveBeenCalled();
        bridge.remember(session.sessionToken, session);
        expect(await bridge.idle()).toBe(0);
        expect(voicemlClient.createMessage).toHaveBeenCalledOnce();
        expect(settled).toHaveBeenCalledOnce();

        const ignored = vi.fn();
        bridge.acceptSfdcEvent({ entryType: 'RoutingWorkResult' }, { onSettled: ignored });
        expect(ignored).toHaveBeenCalledOnce();
        expect(eventHub.publish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'message', sid: OUTBOUND_SID }));
    });

    it('does not settle work abandoned by a shutdown, so it is replayed on restart', async () => {
        bridge.remember(session.sessionToken, session);
        voicemlClient.createMessage.mockRejectedValue(new HttpError(503, 'VoiceML unavailable'));
        const slow = makeBridge({ retryBaseDelayMs: 1000 });
        slow.remember(session.sessionToken, session);
        const settled = vi.fn();
        slow.acceptSfdcEvent(agentReply({ replayId: '60' }), { onSettled: settled });
        await settle();
        slow.stop();
        await settle(5);
        expect(settled).not.toHaveBeenCalled();
    });

    it('retries only a failed attachment and never repeats a completed text interaction', async () => {
        client.sendAttachment.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        await expect(bridge.handleInbound(session, inboundEvent())).rejects.toThrow('Salesforce unavailable');
        expect(client.sendText).toHaveBeenCalledOnce();
        await bridge.handleInbound(session, inboundEvent());
        expect(client.sendText).toHaveBeenCalledOnce();
        expect(client.sendAttachment).toHaveBeenCalledTimes(2);
    });

    it('retries an inbound interaction Salesforce refused and completes only what is missing', async () => {
        bridge.remember(session.sessionToken, session);
        client.sendAttachment.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        bridge.accept(session, inboundEvent());
        // A duplicate delivery while the job is still queued joins it.
        bridge.accept(session, inboundEvent());
        expect(await bridge.idle()).toBe(0);
        expect(client.sendText).toHaveBeenCalledOnce();
        expect(client.sendAttachment).toHaveBeenCalledTimes(2);
    });

    it('counts a delivery receipt only once Salesforce has accepted the acknowledgement', async () => {
        store.correlate(OUTBOUND_SID, {
            entryId: 'entry-1',
            conversationIdentifier: 'conv-1',
            endUserClientIdentifier: CUSTOMER_NUMBER,
            direction: 'outbound-api',
        });
        client.sendDeliveryAcknowledgement.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        bridge.remember(session.sessionToken, session);
        bridge.accept(session, { type: 'message-status', sid: OUTBOUND_SID, status: 'delivered' });
        expect(await bridge.idle()).toBe(0);
        expect(client.sendDeliveryAcknowledgement).toHaveBeenCalledTimes(2);
        expect(client.sendDeliveryAcknowledgement).toHaveBeenLastCalledWith(expect.objectContaining({
            conversationIdentifier: 'conv-1',
            endUserClientIdentifier: CUSTOMER_NUMBER,
            entryId: 'entry-1',
        }));
        expect(store.seen(`${OUTBOUND_SID}:delivered`)).toBe(true);
        bridge.accept(session, { type: 'message-status', sid: OUTBOUND_SID, status: 'delivered' });
        expect(await bridge.idle()).toBe(0);
        expect(client.sendDeliveryAcknowledgement).toHaveBeenCalledTimes(2);
    });

    it('leaves a receipt unacknowledged when Salesforce keeps refusing it', async () => {
        const stubborn = makeBridge({ maxAttempts: 2 });
        store.correlate(OUTBOUND_SID, { entryId: 'entry-1', direction: 'outbound-api' });
        client.sendDeliveryAcknowledgement.mockRejectedValue(new HttpError(503, 'Salesforce unavailable'));
        stubborn.remember(session.sessionToken, session);
        stubborn.accept(session, { type: 'message-status', sid: OUTBOUND_SID, status: 'delivered' });
        expect(await stubborn.idle()).toBe(0);
        expect(client.sendDeliveryAcknowledgement).toHaveBeenCalledTimes(2);
        expect(store.seen(`${OUTBOUND_SID}:delivered`)).toBe(false);
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(`ack:${OUTBOUND_SID}`));
    });

    it('does not acknowledge sent or failed as delivered', async () => {
        bridge.remember(session.sessionToken, session);
        expect(await bridge.handleDeliveryStatus({ sid: OUTBOUND_SID, status: 'sent' })).toBeNull();
        expect(await bridge.handleDeliveryStatus({ sid: OUTBOUND_SID, status: 'failed' })).toBeNull();
        expect(client.sendDeliveryAcknowledgement).not.toHaveBeenCalled();
    });

    it('rehosts attachments, sends the reply with its own callback URL, and shows it in the agent thread', async () => {
        bridge.remember(session.sessionToken, session);
        const event = agentReply({
            attachments: [{ name: 'photo.jpg', url: 'https://example.my.salesforce.com/photo.jpg', mimeType: 'image/jpeg' }],
        });
        await bridge.handleSfdcEvent(event);
        expect(client.fetchAttachment).toHaveBeenCalledWith('https://example.my.salesforce.com/photo.jpg');
        const [usedSession, input] = voicemlClient.createMessage.mock.calls[0];
        expect(usedSession.accountSid).toBe(session.accountSid);
        expect(input).toMatchObject({ From: CALLER_ID, To: CUSTOMER_NUMBER, Body: 'Agent reply' });
        expect(input.StatusCallback).toBe(`${appConfig().publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`);
        expect(input.MediaUrl).toHaveLength(1);
        expect(input.MediaUrl[0]).toContain('/api/public/recordings/');
        expect(store.bySid(OUTBOUND_SID)).toMatchObject({
            entryId: 'entry-1',
            conversationIdentifier: 'conv-1',
            direction: 'outbound-api',
        });
        const thread = conversationStore.list(session.eventStreamToken)[0].messages;
        expect(thread.map((message) => [message.direction, message.media.length])).toEqual([['outbound-api', 1]]);
        expect(eventHub.publish).toHaveBeenCalledWith(
            expect.objectContaining({ eventStreamToken: session.eventStreamToken }),
            expect.objectContaining({ sid: OUTBOUND_SID, direction: 'outbound-api' }),
        );

        await bridge.handleDeliveryStatus({ sid: OUTBOUND_SID, status: 'delivered' });
        expect(client.sendDeliveryAcknowledgement).toHaveBeenCalledOnce();
        // A replayed event is not sent twice.
        await bridge.handleSfdcEvent(event);
        expect(voicemlClient.createMessage).toHaveBeenCalledOnce();
    });

    it('holds a reply that arrived before any session, then keeps replies in order', async () => {
        expect(await bridge.handleSfdcEvent(agentReply({ replayId: '40', identifier: 'first', text: 'First' }))).toBeNull();
        expect(bridge.pendingSfdcEvents).toHaveLength(1);
        bridge.remember(session.sessionToken, session);
        expect(bridge.acceptSfdcEvent(agentReply({ replayId: '41', identifier: 'second', text: 'Second' }))).toBe(true);
        expect(await bridge.idle()).toBe(0);
        expect(voicemlClient.createMessage.mock.calls.map(([, input]) => input.Body)).toEqual(['First', 'Second']);
        expect(bridge.acceptSfdcEvent(agentReply({ replayId: '41', identifier: 'second', text: 'Second' }))).toBe(false);
        expect(await bridge.idle()).toBe(0);
        expect(voicemlClient.createMessage).toHaveBeenCalledTimes(2);
    });

    it('never sends from a session that has logged out', async () => {
        bridge.remember(session.sessionToken, session);
        voicemlClient.createMessage.mockRejectedValueOnce(new HttpError(503, 'VoiceML unavailable'));
        const slowRetry = makeBridge({ retryBaseDelayMs: 1000 });
        slowRetry.remember(session.sessionToken, session);
        expect(slowRetry.acceptSfdcEvent(agentReply())).toBe(true);
        await settle();
        expect(slowRetry.jobs.size).toBe(1);
        // Logout arrives while the reply waits to be retried. The reply is kept
        // for whichever session can send it next, but never this one.
        slowRetry.forget(session.sessionToken);
        sessionStore.destroy(session.sessionToken);
        expect(slowRetry.jobs.size).toBe(1);
        await settle(10);
        expect(voicemlClient.createMessage).toHaveBeenCalledOnce();

        expect(slowRetry.acceptSfdcEvent(agentReply({ replayId: '43', identifier: 'later' }))).toBe(false);
        expect(slowRetry.sessions.size).toBe(0);
        expect(slowRetry.pendingSfdcEvents).toHaveLength(1);
        expect(await slowRetry.handleSfdcEvent(agentReply({ replayId: '43', identifier: 'later' }))).toBeNull();
        expect(slowRetry.pendingSfdcEvents).toHaveLength(1);
        expect(voicemlClient.createMessage).toHaveBeenCalledOnce();
        slowRetry.stop();
    });

    it('refuses to choose between several VoiceML accounts until one is pinned', async () => {
        const other = sessionStore.create({ accountSid: 'ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', apiKey: 'other-key', baseUrl: 'https://voiceml.voicetel.com' });
        bridge.remember(session.sessionToken, session);
        bridge.remember(other.sessionToken, other);
        expect(bridge.acceptSfdcEvent(agentReply())).toBe(false);
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('SFDC_VOICEML_ACCOUNT_SID'));
        expect(voicemlClient.createMessage).not.toHaveBeenCalled();

        const pinned = makeBridge({ allowedAccountSid: other.accountSid });
        pinned.remember(session.sessionToken, session);
        pinned.remember(other.sessionToken, other);
        expect(pinned.acceptSfdcEvent(agentReply())).toBe(true);
        expect(await pinned.idle()).toBe(0);
        expect(voicemlClient.createMessage.mock.calls[0][0].accountSid).toBe(other.accountSid);
        pinned.stop();
    });

    it('applies the opt-out check to Salesforce replies', async () => {
        bridge.remember(session.sessionToken, session);
        conversationStore.upsert(session.eventStreamToken, {
            sid: 'SMcccccccccccccccccccccccccccccccc',
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'STOP',
        });
        await expect(bridge.handleSfdcEvent(agentReply())).rejects.toMatchObject({ status: 400, code: 21610 });
        expect(voicemlClient.createMessage).not.toHaveBeenCalled();
        expect(store.seen('42')).toBe(false);
    });

    it('never sends a partial reply when an attachment cannot be re-hosted', async () => {
        bridge.remember(session.sessionToken, session);
        client.fetchAttachment.mockResolvedValue(new Response(Buffer.alloc(16, 0x1f)));
        const event = agentReply({
            attachments: [{ name: 'tool.exe', url: 'https://example.my.salesforce.com/tool.exe', mimeType: 'application/x-msdownload' }],
        });
        await expect(bridge.handleSfdcEvent(event)).rejects.toMatchObject({ status: 415 });
        expect(voicemlClient.createMessage).not.toHaveBeenCalled();
        expect(store.seen('42')).toBe(false);
    });

    it('recognises an attachment type from its bytes when Salesforce sends none', async () => {
        expect(sniffContentType(PNG)).toBe('image/png');
        expect(sniffContentType(Buffer.from('%PDF-1.7 rest'))).toBe('application/pdf');
        expect(sniffContentType(Buffer.alloc(12))).toBeNull();
        bridge.remember(session.sessionToken, session);
        client.fetchAttachment.mockResolvedValue(new Response(PNG));
        const upload = vi.spyOn(bridge.mediaService, 'upload');
        await bridge.handleSfdcEvent(agentReply({
            attachments: [{ name: 'photo', url: 'https://example.my.salesforce.com/photo' }],
        }));
        expect(upload.mock.calls[0][2]).toMatchObject({ mimetype: 'image/png', originalname: 'photo' });
        expect(voicemlClient.createMessage).toHaveBeenCalledOnce();
    });

    it('stops reading an attachment that exceeds the size limit', async () => {
        const limited = makeBridge({ maxAttachmentBytes: 8 });
        limited.remember(session.sessionToken, session);
        // No Content-Length: the limit has to be enforced while streaming.
        client.fetchAttachment.mockResolvedValue(new Response(new Uint8Array(64)));
        await expect(limited.handleSfdcEvent(agentReply({
            attachments: [{ name: 'big.jpg', url: 'https://example.my.salesforce.com/big', mimeType: 'image/jpeg' }],
        }))).rejects.toMatchObject({ status: 413, code: 'UPSTREAM_BODY_TOO_LARGE' });
        expect(voicemlClient.createMessage).not.toHaveBeenCalled();
        limited.stop();
    });
});
