import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HttpError } from '../server/http.js';
import { normalizeVoiceMLWebhook } from '../server/voiceml-events.js';
import { CALLER_ID, CUSTOMER_NUMBER } from './helpers.js';
import { INBOUND_SID, MEDIA_SID, OUTBOUND_SID, bridgeHarness, inboundEvent, settle } from './sfdc-bridge-harness.js';

const text = (overrides = {}) => ({ type: 'message', sid: INBOUND_SID, from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'Hello', ...overrides });

describe('Salesforce messaging bridge: inbound forwarding and receipts', () => {
    let h;
    beforeEach(async () => {
        h = await bridgeHarness();
    });
    afterEach(async () => {
        await h.close();
    });

    it('posts inbound text and attachments, correlates work once, and deduplicates callbacks', async () => {
        await h.bridge.handleInbound(h.session, inboundEvent());
        expect(h.client.sendText).toHaveBeenCalledWith(expect.objectContaining({
            channelAddressIdentifier: CALLER_ID,
            endUserClientIdentifier: CUSTOMER_NUMBER,
            text: 'Inbound photo',
        }));
        expect(h.client.sendAttachment).toHaveBeenCalledOnce();
        expect(h.client.sendAttachment.mock.calls[0][0].attachment.buffer.toString()).toBe('vm-image');
        expect(h.client.createAgentWork).toHaveBeenCalledOnce();
        expect(await h.store.bySid(INBOUND_SID)).toMatchObject({
            conversationIdentifier: 'conv-1',
            workItemId: 'work-1',
            direction: 'inbound',
            agentWorkId: 'aw-1',
        });
        await h.bridge.handleInbound(h.session, inboundEvent());
        expect(h.client.sendText).toHaveBeenCalledOnce();
        expect(h.client.sendAttachment).toHaveBeenCalledOnce();
        expect(h.client.createAgentWork).toHaveBeenCalledOnce();
    });

    it('creates AgentWork once per work item, and again only after a failed attempt', async () => {
        h.client.sendText.mockResolvedValueOnce({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-1'] } });
        await h.bridge.handleInbound(h.session, text());
        await h.bridge.handleInbound(h.session, { ...text(), sid: 'SMcccccccccccccccccccccccccccccccc' });
        expect(h.client.createAgentWork).toHaveBeenCalledOnce();

        h.client.sendText.mockResolvedValueOnce({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-2'] } });
        h.client.createAgentWork.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        await expect(h.bridge.handleInbound(h.session, { ...text(), sid: 'SMdddddddddddddddddddddddddddddddd' })).rejects.toMatchObject({ status: 503 });
        // The claim on the new item was given up, so a later attempt can create its work.
        h.client.sendText.mockResolvedValueOnce({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-2'] } });
        await h.bridge.handleInbound(h.session, { ...text(), sid: 'SMeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' });
        // Once for the first item, the failed attempt, and the attempt that then succeeded.
        expect(h.client.createAgentWork).toHaveBeenCalledTimes(3);
        expect(h.client.createAgentWork.mock.calls[2][0]).toMatchObject({ workItemId: 'work-2' });
        expect(await h.store.byWorkItemId('work-2')).toMatchObject({ agentWorkId: 'aw-1' });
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
        await h.bridge.accept(h.session, event);
        expect(await h.bridge.idle()).toBe(0);
        expect(h.voicemlClient.fetchMedia).toHaveBeenCalledWith(expect.objectContaining({ accountSid: h.session.accountSid }), `https://voiceml.voicetel.com/media/${MEDIA_SID}.jpg`);
        expect(h.client.sendAttachment).toHaveBeenCalledOnce();
        expect(h.client.sendAttachment.mock.calls[0][0].attachment).toMatchObject({ contentType: 'image/jpeg', filename: 'attachment-1' });
        expect(h.logger.error).not.toHaveBeenCalled();
    });

    it('skips an attachment VoiceML announced without a URL and still sends the rest', async () => {
        const event = normalizeVoiceMLWebhook({ MessageSid: INBOUND_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Two', NumMedia: '1' });
        await h.bridge.handleInbound(h.session, event);
        expect(h.client.sendText).toHaveBeenCalledOnce();
        expect(h.voicemlClient.fetchMedia).not.toHaveBeenCalled();
        expect(h.logger.error).toHaveBeenCalledWith(expect.stringContaining('no media URL'));
    });

    it('retries only a failed attachment and never repeats a completed text interaction', async () => {
        h.client.sendAttachment.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        await expect(h.bridge.handleInbound(h.session, inboundEvent())).rejects.toThrow('Salesforce unavailable');
        expect(h.client.sendText).toHaveBeenCalledOnce();
        await h.bridge.handleInbound(h.session, inboundEvent());
        expect(h.client.sendText).toHaveBeenCalledOnce();
        expect(h.client.sendAttachment).toHaveBeenCalledTimes(2);
    });

    it('retries an inbound interaction Salesforce refused and completes only what is missing', async () => {
        h.client.sendAttachment.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        await h.bridge.accept(h.session, inboundEvent());
        // A duplicate delivery while the job is still queued joins it.
        await h.bridge.accept(h.session, inboundEvent());
        expect(await h.bridge.idle()).toBe(0);
        expect(h.client.sendText).toHaveBeenCalledOnce();
        expect(h.client.sendAttachment).toHaveBeenCalledTimes(2);
    });

    it('gives up after its last attempt, and says what it dropped', async () => {
        const stubborn = h.make({ maxAttempts: 2 });
        h.client.sendText.mockRejectedValue(new HttpError(503, 'Salesforce unavailable'));
        await stubborn.accept(h.session, text());
        expect(await stubborn.idle()).toBe(0);
        expect(h.client.sendText).toHaveBeenCalledTimes(2);
        expect(h.logger.error).toHaveBeenCalledWith(expect.stringContaining(`inbound:${INBOUND_SID}`));
        expect(await h.store.bySid(INBOUND_SID)).toBeNull();
        stubborn.stop();
    });

    it('lets work in flight finish when the connector stops, so it is not done twice', async () => {
        let release;
        h.client.sendText.mockImplementation(() => new Promise((resolve) => {
            release = resolve;
        }));
        await h.bridge.accept(h.session, text());
        await settle(5);
        expect(await h.bridge.jobs.count('running')).toBe(1);
        h.bridge.stop();
        const settled = h.bridge.settle({ timeoutMs: 1000 });
        release({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-1'] } });
        await settled;
        expect(await h.bridge.jobs.count('running')).toBe(0);
        expect(await h.bridge.pendingCount()).toBe(0);
        // A restart finds nothing half done.
        expect(await h.bridge.jobs.recover()).toBe(0);
    });

    it("keeps a customer's message queued for Salesforce after the agent's session ends", async () => {
        h.client.sendText.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        const slow = h.make({ retryBaseDelayMs: 60000 });
        // A webhook hands the bridge the agent's stored session.
        const live = await h.sessionStore.getByToken(h.session.sessionToken);
        await slow.accept(live, text());
        await settle();
        expect(await slow.pendingCount()).toBe(1);
        await slow.forget(h.session.sessionToken, live);
        await h.sessionStore.destroy(h.session.sessionToken);
        expect(await slow.pendingCount()).toBe(1);
        // Its retry comes due with nobody signed in, and still goes out.
        h.clock.offset += 61000;
        slow.kick();
        expect(await slow.idle()).toBe(0);
        expect(h.client.sendText).toHaveBeenCalledTimes(2);
        expect(await slow.failedCount()).toBe(0);
        expect(await h.store.bySid(INBOUND_SID)).toMatchObject({ conversationIdentifier: 'conv-1' });
        slow.stop();
    });

    it('replays a failed inbound message, attachment included, after the agent signed out', async () => {
        h.client.sendText.mockRejectedValueOnce(new HttpError(400, 'Rejected'));
        const live = await h.sessionStore.getByToken(h.session.sessionToken);
        await h.bridge.accept(live, inboundEvent());
        expect(await h.bridge.idle()).toBe(0);
        expect(await h.bridge.failedCount()).toBe(1);
        await h.bridge.forget(h.session.sessionToken, live);
        await h.sessionStore.destroy(h.session.sessionToken);
        const [job] = await h.bridge.failedJobs();
        expect(await h.bridge.replayFailed(job.id)).toBe('queued');
        expect(await h.bridge.idle()).toBe(0);
        expect(h.client.sendText).toHaveBeenCalledTimes(2);
        expect(h.client.sendAttachment).toHaveBeenCalledOnce();
        // The media is fetched with the agent's durable callback route.
        expect(h.voicemlClient.fetchMedia).toHaveBeenCalledWith(expect.objectContaining({ callbackRoute: true, accountSid: live.accountSid }), expect.any(String));
        expect(await h.bridge.failedCount()).toBe(0);
    });

    it('keeps a message whose agent has no route left with the failed jobs instead of discarding it', async () => {
        h.client.sendText.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        const slow = h.make({ retryBaseDelayMs: 60000 });
        // Recorded against the session itself, as work queued before inbound
        // jobs were keyed to the agent was.
        await slow.accept(h.session, text());
        await settle();
        const live = await h.sessionStore.getByToken(h.session.sessionToken);
        // Expire the durable route without revoking the agent's work. The job
        // must remain visible for operator replay, not be silently sent or
        // discarded while no credential can fetch its media.
        await h.sessionStore.destroy(live.sessionToken);
        await h.state.run('DELETE FROM callback_routes WHERE agent_key = ?', live.agentKey);
        h.clock.offset += 61000;
        slow.kick();
        expect(await slow.idle()).toBe(0);
        expect(h.client.sendText).toHaveBeenCalledOnce();
        const [failed] = await slow.failedJobs();
        expect(failed).toMatchObject({ id: `inbound:${INBOUND_SID}` });
        slow.stop();
    });

    it('moves work recorded against an ending session to its agent', async () => {
        h.client.sendText.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        const slow = h.make({ retryBaseDelayMs: 60000 });
        await slow.accept(h.session, text());
        await settle();
        const live = await h.sessionStore.getByToken(h.session.sessionToken);
        await slow.forget(h.session.sessionToken, live);
        await h.sessionStore.destroy(h.session.sessionToken);
        h.clock.offset += 61000;
        slow.kick();
        expect(await slow.idle()).toBe(0);
        expect(h.client.sendText).toHaveBeenCalledTimes(2);
        expect(await slow.failedCount()).toBe(0);
        slow.stop();
    });

    it('counts a delivery receipt only once Salesforce has accepted the acknowledgement', async () => {
        await h.store.correlate(OUTBOUND_SID, {
            entryId: 'entry-1',
            conversationIdentifier: 'conv-1',
            endUserClientIdentifier: CUSTOMER_NUMBER,
            direction: 'outbound-api',
        });
        h.client.sendDeliveryAcknowledgement.mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        await h.bridge.accept(h.session, { type: 'message-status', sid: OUTBOUND_SID, status: 'delivered' });
        expect(await h.bridge.idle()).toBe(0);
        expect(h.client.sendDeliveryAcknowledgement).toHaveBeenCalledTimes(2);
        expect(h.client.sendDeliveryAcknowledgement).toHaveBeenLastCalledWith(expect.objectContaining({
            conversationIdentifier: 'conv-1',
            endUserClientIdentifier: CUSTOMER_NUMBER,
            entryId: 'entry-1',
        }));
        expect(await h.store.seen(`${OUTBOUND_SID}:delivered`)).toBe(true);
        await h.bridge.accept(h.session, { type: 'message-status', sid: OUTBOUND_SID, status: 'delivered' });
        expect(await h.bridge.idle()).toBe(0);
        expect(h.client.sendDeliveryAcknowledgement).toHaveBeenCalledTimes(2);
    });

    it('leaves a receipt unacknowledged when Salesforce keeps refusing it', async () => {
        const stubborn = h.make({ maxAttempts: 2 });
        await h.store.correlate(OUTBOUND_SID, { entryId: 'entry-1', direction: 'outbound-api' });
        h.client.sendDeliveryAcknowledgement.mockRejectedValue(new HttpError(503, 'Salesforce unavailable'));
        await stubborn.accept(h.session, { type: 'message-status', sid: OUTBOUND_SID, status: 'delivered' });
        expect(await stubborn.idle()).toBe(0);
        expect(h.client.sendDeliveryAcknowledgement).toHaveBeenCalledTimes(2);
        expect(await h.store.seen(`${OUTBOUND_SID}:delivered`)).toBe(false);
        expect(h.logger.error).toHaveBeenCalledWith(expect.stringContaining(`ack:${OUTBOUND_SID}`));
        stubborn.stop();
    });

    it('does not acknowledge sent or failed as delivered', async () => {
        await h.store.correlate(OUTBOUND_SID, { entryId: 'entry-1', direction: 'outbound-api' });
        expect(await h.bridge.handleDeliveryStatus({ sid: OUTBOUND_SID, status: 'sent' })).toBeNull();
        expect(await h.bridge.handleDeliveryStatus({ sid: OUTBOUND_SID, status: 'failed' })).toBeNull();
        expect(h.client.sendDeliveryAcknowledgement).not.toHaveBeenCalled();
    });

    it('carries the forwarding a connector restart interrupted', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-bridge-state-'));
        const filePath = path.join(directory, 'state.sqlite');
        const before = await bridgeHarness({ filePath });
        try {
            before.client.sendText.mockRejectedValue(new HttpError(503, 'Salesforce unavailable'));
            const slow = before.make({ retryBaseDelayMs: 60000 });
            await slow.accept(before.session, text());
            // The first attempt fails, and the retry is a minute away.
            expect(await slow.idle({ timeoutMs: 200 })).toBe(1);
            expect(before.client.sendText).toHaveBeenCalledOnce();
            await before.close();

            // A new connector process, a minute later, finds the same session and
            // the same unfinished work.
            const after = await bridgeHarness({ filePath, client: before.client, voicemlClient: before.voicemlClient });
            try {
                after.clock.offset += 61000;
                after.client.sendText.mockResolvedValue({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-1'] } });
                await after.bridge.start();
                expect(await after.bridge.idle()).toBe(0);
                expect(after.client.sendText).toHaveBeenCalledTimes(2);
                expect(after.client.sendText.mock.calls[1][0]).toMatchObject({ endUserClientIdentifier: CUSTOMER_NUMBER, text: 'Hello' });
                expect(await after.store.bySid(INBOUND_SID)).toMatchObject({ conversationIdentifier: 'conv-1', direction: 'inbound' });
            } finally {
                await after.close();
            }
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});
