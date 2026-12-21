import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CUSTOMER_NUMBER, CALLER_ID } from './helpers.js';
import { agentReply, bridgeHarness } from './sfdc-bridge-harness.js';

describe('RTC extension messaging bridge', () => {
    let h;
    let bridge;
    let router;
    beforeEach(async () => {
        h = await bridgeHarness();
        h.bridge.stop();
        router = { send: vi.fn(async () => ({ id: 'rtc-sent-1', to: 'sip:agent_1@example.test' })) };
        bridge = h.make({ rtcMessageRouter: router });
        await bridge.remember(h.session.sessionToken, h.session);
    });
    afterEach(async () => {
        await h.close();
    });

    const inbound = {
        type: 'message',
        sid: 'RTaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
        from: CUSTOMER_NUMBER,
        to: CALLER_ID,
        body: 'Hello extension',
        transport: 'rtc',
        replyAddress: 'sip:agent_1@example.test',
        media: [],
    };

    it('forwards an inbound RTC text and keeps its reply transport binding', async () => {
        await bridge.handleInbound(h.session, inbound);
        expect(h.client.sendText).toHaveBeenCalledWith(expect.objectContaining({
            text: 'Hello extension',
            endUserClientIdentifier: CUSTOMER_NUMBER,
        }));
        expect(await h.store.bySid(inbound.sid)).toMatchObject({ transport: 'rtc', replyAddress: 'sip:agent_1@example.test' });

        const reply = agentReply({ replayId: '43', identifier: 'entry-2', text: 'Reply via extension' });
        await bridge.handleSfdcEvent(reply);
        expect(router.send).toHaveBeenCalledWith(expect.anything(), {
            commandId: 'rtc:43',
            to: 'sip:agent_1@example.test',
            text: 'Reply via extension',
        });
        expect(h.voicemlClient.createMessage).not.toHaveBeenCalled();
        const thread = (await h.conversationStore.list(h.session.eventStreamKey))[0].messages;
        const outbound = thread.find((message) => message.direction === 'outbound-api');
        expect(outbound).toMatchObject({ body: 'Reply via extension', transport: 'rtc', replyAddress: 'sip:agent_1@example.test' });
        expect(await h.store.seen('43')).toBe(true);
        await bridge.handleDeliveryStatus({ sid: outbound.sid, status: 'delivered' });
        expect(h.client.sendDeliveryAcknowledgement).toHaveBeenCalledOnce();
    });

    it('does not use RTC transport for a carrier conversation', async () => {
        await bridge.handleInbound(h.session, { ...inbound, sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', transport: 'rest', replyAddress: null });
        await bridge.handleSfdcEvent(agentReply({ replayId: '44', identifier: 'entry-3', text: 'Carrier reply' }));
        expect(router.send).not.toHaveBeenCalled();
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
    });
});
