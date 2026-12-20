import { Constants } from '@salesforce/scv-connector-base';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_ACTIVE_ELSEWHERE, deviceActiveElsewhereError } from '../src/softphone/tab-lock.js';
import { ACCOUNT_SID, CALL_SID, callCenterConfig, CUSTOMER_NUMBER, initSdk, makeSdk, tenant } from './helpers.js';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

describe('VoiceML SDK account checks and tab recovery', () => {
    it('sends the inbound leg AccountSid with the Voice Call so the backend can refuse a foreign one', async () => {
        const { sdk, api, softphone } = makeSdk();
        await initSdk(sdk);
        softphone.emit('incoming', { sessionId: 'rtc-in', from: CUSTOMER_NUMBER, providerCallId: CALL_SID, accountSid: ACCOUNT_SID });
        await vi.waitFor(() => expect(api.createVoiceCall).toHaveBeenCalled());
        expect(api.createVoiceCall.mock.calls[0][1]).toMatchObject({ initiationMethod: 'Inbound', accountSid: ACCOUNT_SID });
    });

    it('omits accountSid when VoiceML did not name one', async () => {
        const { sdk, api, softphone } = makeSdk();
        await initSdk(sdk);
        softphone.emit('incoming', { sessionId: 'rtc-in', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await vi.waitFor(() => expect(api.createVoiceCall).toHaveBeenCalled());
        expect(api.createVoiceCall.mock.calls[0][1]).not.toHaveProperty('accountSid');
    });

    it('closes orphaned Voice Calls after registration and before the Device accepts calls', async () => {
        const { sdk, api, softphone } = makeSdk();
        const order = [];
        softphone.activate = vi.fn(() => { order.push('activate'); return true; });
        api.closeOrphanedVoiceCalls.mockImplementation(async () => { order.push('close'); return { closed: ['0LQ1'], failed: [] }; });
        const result = await sdk.init(callCenterConfig());
        expect(result.showLogin).toBeFalsy();
        expect(api.closeOrphanedVoiceCalls).toHaveBeenCalledWith(tenant(), []);
        expect(order).toEqual(['close', 'activate']);
    });

    it('activates anyway when orphan cleanup fails or stalls', async () => {
        const failing = makeSdk();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        failing.api.closeOrphanedVoiceCalls.mockRejectedValue(new Error('SCRT down'));
        expect((await failing.sdk.init(callCenterConfig())).showLogin).toBeFalsy();
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();

        const timers = [];
        const stalled = makeSdk({ setTimer: (callback) => { timers.push(callback); return timers.length; }, clearTimer: () => {} });
        stalled.api.closeOrphanedVoiceCalls.mockReturnValue(new Promise(() => {}));
        const init = stalled.sdk.init(callCenterConfig());
        await vi.waitFor(() => expect(timers).toHaveLength(1));
        timers[0]();
        expect((await init).showLogin).toBeFalsy();
    });

    it('skips orphan cleanup without a Salesforce contact center (standalone tab)', async () => {
        const { sdk, api } = makeSdk();
        await sdk.init();
        expect(api.closeOrphanedVoiceCalls).not.toHaveBeenCalled();
    });

    it('waits for the other tab to release the Device, then registers and reports the login', async () => {
        const { sdk, softphone, publish } = makeSdk({ ready: false });
        const free = deferred();
        softphone.waitForDeviceAvailable = vi.fn(() => free.promise);
        softphone.start
            .mockRejectedValueOnce(deviceActiveElsewhereError('agent1'))
            .mockImplementation(async () => { softphone.ready = true; return true; });
        const result = await sdk.init(callCenterConfig());
        expect(result.showLogin).toBe(true);
        expect(softphone.waitForDeviceAvailable).toHaveBeenCalledWith('agent1', expect.objectContaining({ signal: expect.any(AbortSignal) }));

        free.resolve();
        await vi.waitFor(() => expect(sdk.ready).toBe(true));
        expect(softphone.start).toHaveBeenCalledTimes(2);
        const logins = publish.mock.calls.filter(([event]) => event.eventType === Constants.SHARED_EVENT_TYPE.LOGIN_RESULT);
        expect(logins.at(-1)[0].payload.success).toBe(true);
    });

    it('keeps waiting when a third tab wins the race, and stops waiting on logout', async () => {
        const { sdk, softphone } = makeSdk({ ready: false });
        const waits = [];
        softphone.waitForDeviceAvailable = vi.fn((_identity, { signal }) => {
            const wait = deferred();
            signal.addEventListener('abort', () => wait.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            waits.push({ ...wait, signal });
            return wait.promise;
        });
        softphone.start.mockRejectedValue(deviceActiveElsewhereError('agent1'));
        await sdk.init(callCenterConfig());
        waits[0].resolve();
        await vi.waitFor(() => expect(waits).toHaveLength(2));
        expect(softphone.start).toHaveBeenCalledTimes(2);

        await sdk.logout();
        expect(waits[1].signal.aborted).toBe(true);
        expect(softphone.start).toHaveBeenCalledTimes(2);
    });

    it('does not wait for a takeover on other sign-in failures', async () => {
        const { sdk, softphone } = makeSdk({ ready: false });
        softphone.waitForDeviceAvailable = vi.fn();
        softphone.start.mockRejectedValue(Object.assign(new Error('registrar down'), { code: 'OTHER' }));
        await sdk.init(callCenterConfig());
        expect(softphone.waitForDeviceAvailable).not.toHaveBeenCalled();
        expect(DEVICE_ACTIVE_ELSEWHERE).toBe('DEVICE_ACTIVE_ELSEWHERE');
    });
});
