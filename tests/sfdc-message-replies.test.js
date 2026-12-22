import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../server/http.js';
import { sniffContentType } from '../server/sfdc-message-bridge.js';
import { appConfig, CALLER_ID, CUSTOMER_NUMBER, sessionCredentials } from './helpers.js';
import { OUTBOUND_SID, agentReply, bridgeHarness, settle } from './sfdc-bridge-harness.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('Salesforce messaging bridge: agent replies', () => {
    let h;
    beforeEach(async () => {
        h = await bridgeHarness();
    });
    afterEach(async () => {
        await h.close();
    });

    it('rehosts attachments, sends the reply with its own callback URL, and shows it in the agent thread', async () => {
        await h.bridge.remember(h.session.sessionToken, h.session);
        const event = agentReply({
            attachments: [{ name: 'photo.jpg', url: 'https://example.my.salesforce.com/photo.jpg', mimeType: 'image/jpeg' }],
        });
        await h.bridge.handleSfdcEvent(event);
        expect(h.client.fetchAttachment).toHaveBeenCalledWith('https://example.my.salesforce.com/photo.jpg');
        const [usedSession, input] = h.voicemlClient.createMessage.mock.calls[0];
        expect(usedSession.accountSid).toBe(h.session.accountSid);
        expect(input).toMatchObject({ From: CALLER_ID, To: CUSTOMER_NUMBER, Body: 'Agent reply' });
        expect(input.StatusCallback).toBe(`${appConfig().publicBaseUrl}/api/public/voiceml/events/${h.session.webhookId}`);
        expect(input.MediaUrl).toHaveLength(1);
        expect(input.MediaUrl[0]).toContain('/api/public/recordings/');
        expect(await h.store.bySid(OUTBOUND_SID)).toMatchObject({
            entryId: 'entry-1',
            conversationIdentifier: 'conv-1',
            direction: 'outbound-api',
        });
        const thread = (await h.conversationStore.list(h.session.eventStreamKey))[0].messages;
        expect(thread.map((message) => [message.direction, message.media.length])).toEqual([['outbound-api', 1]]);
        expect(h.eventHub.publish).toHaveBeenCalledWith(
            expect.objectContaining({ eventStreamToken: h.session.eventStreamToken }),
            expect.objectContaining({ sid: OUTBOUND_SID, direction: 'outbound-api' }),
        );

        await h.bridge.handleDeliveryStatus({ sid: OUTBOUND_SID, status: 'delivered' });
        expect(h.client.sendDeliveryAcknowledgement).toHaveBeenCalledOnce();
        // A replayed event is not sent twice.
        await h.bridge.handleSfdcEvent(event);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
    });

    it('holds a reply that arrived before any session, then keeps replies in order', async () => {
        // Nobody is signed in.
        await h.sessionStore.destroy(h.session.sessionToken);
        expect(await h.bridge.handleSfdcEvent(agentReply({ replayId: '40', identifier: 'first', text: 'First' }))).toBeNull();
        expect(await h.bridge.parkedCount()).toBe(1);
        // An agent signs in.
        h.session = await h.sessionStore.create(sessionCredentials());
        await h.bridge.remember(h.session.sessionToken, h.session);
        expect(await h.bridge.acceptSfdcEvent(agentReply({ replayId: '41', identifier: 'second', text: 'Second' }))).toBe(true);
        expect(await h.bridge.idle()).toBe(0);
        expect(h.voicemlClient.createMessage.mock.calls.map(([, input]) => input.Body)).toEqual(['First', 'Second']);
        expect(await h.bridge.acceptSfdcEvent(agentReply({ replayId: '41', identifier: 'second', text: 'Second' }))).toBe(false);
        expect(await h.bridge.idle()).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledTimes(2);
    });

    it('settles a Salesforce reply once it is recorded, and sends it once an agent is signed in', async () => {
        await h.sessionStore.destroy(h.session.sessionToken);
        const settled = vi.fn();
        expect(await h.bridge.acceptSfdcEvent(agentReply({ replayId: '50' }), { onSettled: settled })).toBe(false);
        expect(settled).toHaveBeenCalledOnce();
        expect(await h.bridge.parkedCount()).toBe(1);
        expect(h.voicemlClient.createMessage).not.toHaveBeenCalled();

        h.session = await h.sessionStore.create(sessionCredentials());
        await h.bridge.remember(h.session.sessionToken, h.session);
        expect(await h.bridge.idle()).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
        expect(await h.bridge.parkedCount()).toBe(0);
        // Pub/Sub delivering the same event again settles it again and sends nothing.
        const replayed = vi.fn();
        expect(await h.bridge.acceptSfdcEvent(agentReply({ replayId: '50' }), { onSettled: replayed })).toBe(false);
        expect(replayed).toHaveBeenCalledOnce();
        expect(await h.bridge.idle()).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();

        // An event that is not an agent's message is of no interest, and is settled for it.
        const ignored = vi.fn();
        await h.bridge.acceptSfdcEvent({ entryType: 'RoutingWorkResult' }, { onSettled: ignored });
        expect(ignored).toHaveBeenCalledOnce();
    });

    it('carries a reply a restart left unfinished and sends it exactly once', async () => {
        h.voicemlClient.createMessage.mockRejectedValueOnce(new HttpError(503, 'VoiceML unavailable'));
        const slow = h.make({ retryBaseDelayMs: 60000 });
        await slow.remember(h.session.sessionToken, h.session);
        const settled = vi.fn();
        expect(await slow.acceptSfdcEvent(agentReply({ replayId: '60' }), { onSettled: settled })).toBe(true);
        expect(settled).toHaveBeenCalledOnce();
        await settle(5);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
        expect(await slow.pendingCount()).toBe(1);
        slow.stop();

        // A new connector process, a minute later.
        const restarted = h.make({ retryBaseDelayMs: 1 });
        h.clock.offset += 61000;
        await restarted.start();
        expect(await restarted.idle()).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledTimes(2);
        const replayed = vi.fn();
        expect(await restarted.acceptSfdcEvent(agentReply({ replayId: '60' }), { onSettled: replayed })).toBe(false);
        expect(replayed).toHaveBeenCalledOnce();
        expect(await restarted.idle()).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledTimes(2);
        restarted.stop();
    });

    it('keeps a reply that is waiting for a retry ahead of the replies behind it', async () => {
        h.voicemlClient.createMessage.mockRejectedValueOnce(new HttpError(503, 'VoiceML unavailable'));
        const slow = h.make({ retryBaseDelayMs: 50 });
        await slow.remember(h.session.sessionToken, h.session);
        await slow.acceptSfdcEvent(agentReply({ replayId: '70', identifier: 'first', text: 'First' }));
        await settle(5);
        await slow.acceptSfdcEvent(agentReply({ replayId: '71', identifier: 'second', text: 'Second' }));
        expect(await slow.idle()).toBe(0);
        expect(h.voicemlClient.createMessage.mock.calls.map(([, input]) => input.Body)).toEqual(['First', 'First', 'Second']);
        slow.stop();
    });

    it('never sends from a session that has logged out', async () => {
        h.voicemlClient.createMessage.mockRejectedValueOnce(new HttpError(503, 'VoiceML unavailable'));
        const slowRetry = h.make({ retryBaseDelayMs: 60000 });
        await slowRetry.remember(h.session.sessionToken, h.session);
        expect(await slowRetry.acceptSfdcEvent(agentReply())).toBe(true);
        await settle(5);
        expect(await slowRetry.pendingCount()).toBe(1);
        // Logout arrives while the reply waits to be retried. The reply is kept
        // for whichever session can send it next, but never this one.
        await slowRetry.forget(h.session.sessionToken);
        await h.sessionStore.destroy(h.session.sessionToken);
        expect(await slowRetry.pendingCount()).toBe(1);
        // Its retry comes due: with nobody to send from, it waits.
        h.clock.offset += 61000;
        slowRetry.kick();
        await settle(20);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
        expect(await slowRetry.parkedCount()).toBe(1);

        expect(await slowRetry.acceptSfdcEvent(agentReply({ replayId: '43', identifier: 'later' }))).toBe(false);
        expect(await slowRetry.sessionCount()).toBe(0);
        expect(await slowRetry.parkedCount()).toBe(2);
        expect(await slowRetry.handleSfdcEvent(agentReply({ replayId: '43', identifier: 'later' }))).toBeNull();
        expect(await slowRetry.parkedCount()).toBe(2);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
        slowRetry.stop();
    });

    it('forgets a reply that nobody could send within a day', async () => {
        await h.sessionStore.destroy(h.session.sessionToken);
        expect(await h.bridge.acceptSfdcEvent(agentReply({ replayId: '80' }))).toBe(false);
        expect(await h.bridge.parkedCount()).toBe(1);
        h.clock.offset += 25 * 60 * 60 * 1000;
        expect((await h.state.sweep(h.now())).jobs).toBe(1);
        expect(await h.bridge.parkedCount()).toBe(0);
        h.session = await h.sessionStore.create(sessionCredentials());
        await h.bridge.remember(h.session.sessionToken, h.session);
        expect(h.voicemlClient.createMessage).not.toHaveBeenCalled();
    });

    it('refuses to choose between several VoiceML accounts until one is pinned', async () => {
        const other = await h.sessionStore.create({ accountSid: 'ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', apiKey: 'other-key', baseUrl: 'https://voiceml.voicetel.com' });
        await h.bridge.remember(h.session.sessionToken, h.session);
        await h.bridge.remember(other.sessionToken, other);
        expect(await h.bridge.acceptSfdcEvent(agentReply())).toBe(false);
        expect(h.logger.error).toHaveBeenCalledWith(expect.stringContaining('SFDC_VOICEML_ACCOUNT_SID'));
        expect(h.voicemlClient.createMessage).not.toHaveBeenCalled();
        expect(await h.bridge.parkedCount()).toBe(1);
        h.bridge.stop();

        const pinned = h.make({ allowedAccountSid: other.accountSid });
        await pinned.remember(h.session.sessionToken, h.session);
        await pinned.remember(other.sessionToken, other);
        expect(await pinned.acceptSfdcEvent(agentReply({ replayId: '44' }))).toBe(true);
        expect(await pinned.idle()).toBe(0);
        // The reply that waited, and the new one, both go out from the pinned account.
        expect(h.voicemlClient.createMessage.mock.calls.map(([used]) => used.accountSid)).toEqual([other.accountSid, other.accountSid]);
        pinned.stop();
    });

    it('applies the opt-out check to Salesforce replies', async () => {
        await h.bridge.remember(h.session.sessionToken, h.session);
        await h.conversationStore.upsert(h.session.eventStreamKey, {
            sid: 'SMcccccccccccccccccccccccccccccccc',
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'STOP',
        });
        await expect(h.bridge.handleSfdcEvent(agentReply())).rejects.toMatchObject({ status: 400, code: 21610 });
        expect(h.voicemlClient.createMessage).not.toHaveBeenCalled();
        expect(await h.store.seen('42')).toBe(false);
    });

    it('applies the opt-out check to RTC replies as well as REST replies', async () => {
        const send = vi.fn();
        const bridge = h.make({ rtcMessageRouter: { send } });
        await bridge.remember(h.session.sessionToken, h.session);
        await h.conversationStore.upsert(h.session.eventStreamKey, {
            sid: 'SMcccccccccccccccccccccccccccccccc',
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'STOP',
            transport: 'rtc',
            replyAddress: 'sip:customer@example.com',
        });
        await h.store.correlate(OUTBOUND_SID, {
            entryId: 'entry-1',
            conversationIdentifier: 'conv-1',
            direction: 'outbound-api',
            transport: 'rtc',
            replyAddress: 'sip:customer@example.com',
        });
        await expect(bridge.handleSfdcEvent(agentReply())).rejects.toMatchObject({ status: 400, code: 21610 });
        expect(send).not.toHaveBeenCalled();
        bridge.stop();
    });

    it('never sends a partial reply when an attachment cannot be re-hosted', async () => {
        await h.bridge.remember(h.session.sessionToken, h.session);
        h.client.fetchAttachment.mockResolvedValue(new Response(Buffer.alloc(16, 0x1f)));
        const event = agentReply({
            attachments: [{ name: 'tool.exe', url: 'https://example.my.salesforce.com/tool.exe', mimeType: 'application/x-msdownload' }],
        });
        await expect(h.bridge.handleSfdcEvent(event)).rejects.toMatchObject({ status: 415 });
        expect(h.voicemlClient.createMessage).not.toHaveBeenCalled();
        expect(await h.store.seen('42')).toBe(false);
    });

    it('recognises an attachment type from its bytes when Salesforce sends none', async () => {
        expect(sniffContentType(PNG)).toBe('image/png');
        expect(sniffContentType(Buffer.from('%PDF-1.7 rest'))).toBe('application/pdf');
        expect(sniffContentType(Buffer.alloc(12))).toBeNull();
        await h.bridge.remember(h.session.sessionToken, h.session);
        h.client.fetchAttachment.mockResolvedValue(new Response(PNG));
        const upload = vi.spyOn(h.bridge.mediaService, 'upload');
        await h.bridge.handleSfdcEvent(agentReply({
            attachments: [{ name: 'photo', url: 'https://example.my.salesforce.com/photo' }],
        }));
        expect(upload.mock.calls[0][2]).toMatchObject({ mimetype: 'image/png', originalname: 'photo' });
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
    });

    it('stops reading an attachment that exceeds the size limit', async () => {
        const limited = h.make({ maxAttachmentBytes: 8 });
        await limited.remember(h.session.sessionToken, h.session);
        // No Content-Length: the limit has to be enforced while streaming.
        h.client.fetchAttachment.mockResolvedValue(new Response(new Uint8Array(64)));
        await expect(limited.handleSfdcEvent(agentReply({
            attachments: [{ name: 'big.jpg', url: 'https://example.my.salesforce.com/big', mimeType: 'image/jpeg' }],
        }))).rejects.toMatchObject({ status: 413, code: 'UPSTREAM_BODY_TOO_LARGE' });
        expect(h.voicemlClient.createMessage).not.toHaveBeenCalled();
        limited.stop();
    });
});
