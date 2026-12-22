import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../server/http.js';
import { CALLER_ID, CUSTOMER_NUMBER, sessionCredentials } from './helpers.js';
import { agentReply, bridgeHarness, INBOUND_SID } from './sfdc-bridge-harness.js';

const text = (overrides = {}) => ({
    type: 'message',
    sid: INBOUND_SID,
    from: CUSTOMER_NUMBER,
    to: CALLER_ID,
    body: 'Hello',
    media: [],
    ...overrides,
});

describe('production review recovery regressions', () => {
    let h;
    beforeEach(async () => {
        h = await bridgeHarness();
    });
    afterEach(async () => {
        await h.close();
    });

    it('uses the same Salesforce entry id when an inbound interaction is retried', async () => {
        h.client.sendText.mockRejectedValueOnce(new HttpError(503, 'try again'));
        await expect(h.bridge.handleInbound(h.session, text())).rejects.toMatchObject({ status: 503 });
        await h.bridge.handleInbound(h.session, text());
        expect(h.client.sendText).toHaveBeenCalledTimes(2);
        const [first, second] = h.client.sendText.mock.calls.map(([input]) => input.entryId);
        expect(first).toMatch(/^[0-9a-f]{64}$/);
        expect(second).toBe(first);
    });

    it('finishes local recovery without sending an accepted Salesforce reply twice', async () => {
        const bridge = h.make({ retryBaseDelayMs: 1 });
        vi.spyOn(h.store, 'correlate').mockRejectedValueOnce(new HttpError(503, 'database unavailable'));
        expect(await bridge.acceptSfdcEvent(agentReply({ replayId: '900' }))).toBe(true);
        expect(await bridge.idle({ timeoutMs: 2000 })).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
        expect(await h.store.seen('900')).toBe(true);
        expect(h.voicemlClient.createMessage.mock.calls[0][1].IdempotencyKey).toBe('sfdc:900');
    });

    it('does not erase an accepted reply when a duplicate arrives during retry', async () => {
        const bridge = h.make({ retryBaseDelayMs: 60000 });
        vi.spyOn(h.store, 'correlate').mockRejectedValueOnce(new HttpError(503, 'database unavailable'));
        await bridge.acceptSfdcEvent(agentReply({ replayId: '903' }));
        await vi.waitFor(() => expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce());
        await vi.waitFor(async () => expect((await bridge.counts()).queued).toBe(1));
        await bridge.acceptSfdcEvent(agentReply({ replayId: '903' }));
        const row = await h.state.get('SELECT value FROM outbound_replies');
        expect(h.state.open(row.value).created.sid).toBeDefined();
        h.clock.offset += 61000;
        bridge.kick();
        expect(await bridge.idle({ timeoutMs: 2000 })).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
    });

    it('reuses one VoiceML idempotency key when the upstream reply attempt fails', async () => {
        const bridge = h.make({ retryBaseDelayMs: 1 });
        h.voicemlClient.createMessage.mockRejectedValueOnce(new HttpError(503, 'try again'));
        await bridge.acceptSfdcEvent(agentReply({ replayId: '901' }));
        expect(await bridge.idle({ timeoutMs: 2000 })).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledTimes(2);
        const keys = h.voicemlClient.createMessage.mock.calls.map(([, input]) => input.IdempotencyKey);
        expect(keys).toEqual(['sfdc:901', 'sfdc:901']);
    });

    it('releases a parked reply at startup when a sender is already signed in', async () => {
        await h.sessionStore.destroy(h.session.sessionToken);
        await h.bridge.acceptSfdcEvent(agentReply({ replayId: '902' }));
        expect(await h.bridge.parkedCount()).toBe(1);
        h.session = await h.sessionStore.create(sessionCredentials());
        await h.bridge.start();
        expect(await h.bridge.idle({ timeoutMs: 2000 })).toBe(0);
        expect(h.voicemlClient.createMessage).toHaveBeenCalledOnce();
        expect(await h.bridge.parkedCount()).toBe(0);
    });
});
