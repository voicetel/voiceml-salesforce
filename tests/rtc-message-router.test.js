import { describe, expect, it, vi } from 'vitest';
import { RtcMessageRouter } from '../server/rtc-message-router.js';

describe('RTC message router', () => {
    it('delivers an outbound command on the agent stream and accepts one authenticated result', async () => {
        const eventHub = { deliverToSession: vi.fn() };
        const router = new RtcMessageRouter({ eventHub, timeoutMs: 50 });
        const session = { key: 'session-key' };
        const pending = router.send(session, { commandId: 'rtc:1', to: 'sip:agent@example', text: 'Hi' });
        expect(eventHub.deliverToSession).toHaveBeenCalledWith(session, {
            type: 'rtc-message-send', commandId: 'rtc:1', id: 'rtc:1', to: 'sip:agent@example', text: 'Hi',
        });
        expect(() => router.complete({ key: 'other' }, 'rtc:1', { ok: true })).toThrow(expect.objectContaining({ status: 404 }));
        expect(router.complete(session, 'rtc:1', { ok: true, id: 'provider-1', to: 'sip:agent@example' })).toEqual({ success: true });
        await expect(pending).resolves.toEqual({ id: 'provider-1', to: 'sip:agent@example' });
    });

    it('rejects a failed or timed-out browser result for job replay', async () => {
        const eventHub = { deliverToSession: vi.fn() };
        const router = new RtcMessageRouter({ eventHub, timeoutMs: 30 });
        const session = { key: 'session-key' };
        const pending = router.send(session, { commandId: 'rtc:2', to: 'sip:agent@example', text: 'Hi' });
        const observed = pending.catch((error) => error);
        router.complete(session, 'rtc:2', { ok: false, error: 'no device', code: 'RTC_SEND_FAILED' });
        await expect(observed).resolves.toMatchObject({ status: 502, code: 'RTC_SEND_FAILED' });
        const timedOut = router.send(session, { commandId: 'rtc:3', to: 'sip:agent@example', text: 'Bye' }).catch((error) => error);
        await expect(timedOut).resolves.toMatchObject({ status: 503, code: 'RTC_DEVICE_UNAVAILABLE' });
    });
});
