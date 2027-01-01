import { AgentVendorStatusInfo, Constants } from '@salesforce/scv-connector-base';
import { describe, expect, it, vi } from 'vitest';
import { callCenterConfig, makeSdk } from './helpers.js';

function deferred() {
    let resolve;
    const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
    return { promise, resolve };
}

describe('VoiceML SDK initialization and capabilities', () => {
    it('starts a saved softphone session without showing login', async () => {
        const { sdk, softphone } = makeSdk();
        const result = await sdk.init(callCenterConfig());
        expect(softphone.start).toHaveBeenCalledOnce();
        expect(result.showLogin).toBe(false);
        expect(result.isSilentLogin).toBe(false);
    });

    it('shows the custom login page when no REST session exists', async () => {
        const { sdk, api, softphone } = makeSdk();
        api.hasSession = false;
        const result = await sdk.init(callCenterConfig());
        expect(result.showLogin).toBe(true);
        expect(softphone.start).not.toHaveBeenCalled();
    });

    it('reports login success and failure through Salesforce', async () => {
        const { sdk, publish, softphone } = makeSdk();
        await sdk.init(callCenterConfig());
        await expect(sdk.completeLogin()).resolves.toBe(true);
        expect(publish).toHaveBeenCalledWith(expect.objectContaining({
            eventType: Constants.SHARED_EVENT_TYPE.LOGIN_RESULT,
            payload: expect.objectContaining({ success: true }),
        }));
        softphone.start.mockRejectedValue(new Error('registration refused'));
        await expect(sdk.completeLogin()).resolves.toBe(false);
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            payload: expect.objectContaining({ success: false }),
        }));
    });

    it('advertises only implemented capabilities', () => {
        const { sdk } = makeSdk();
        const capabilities = sdk.getVoiceCapabilities();
        expect(capabilities).toMatchObject({
            hasMute: true,
            hasRecord: true,
            hasSignedRecordingUrl: true,
            hasMerge: true,
            hasSwap: false,
            hasBlindTransfer: true,
            hasSupervisorListenIn: false,
            hasSupervisorBargeIn: false,
            canConsult: false,
            supportsMos: false,
        });
        expect(sdk.getSharedCapabilities().hasTransferToOmniFlow).toBe(false);
    });

    it('does not advertise Device handoff through RTC capabilities', async () => {
        const { sdk, softphone } = makeSdk();
        softphone.capabilities.deviceHandoff = true;
        const capabilities = await sdk.getRtcCapabilities();
        expect(capabilities.deviceHandoff).toBe(false);
        expect(capabilities.reasons.deviceHandoff).toContain('disabled');
    });

    it('returns valid agent status and configuration DTOs', async () => {
        const { sdk } = makeSdk();
        expect(sdk.getAgentConfig().selectedPhone.type).toBe(Constants.PHONE_TYPE.SOFT_PHONE);
        expect(sdk.getAgentStatus()).toBeInstanceOf(AgentVendorStatusInfo);
        await sdk.setAgentStatus(Constants.AGENT_STATUS.ONLINE, {});
        expect(sdk.getAgentStatus().statusId).toBe(Constants.AGENT_STATUS.ONLINE);
        await expect(sdk.setAgentConfig({ selectedPhone: { type: Constants.PHONE_TYPE.DESK_PHONE } })).rejects.toThrow('softphone only');
    });

    it('destroys the softphone and backend session on logout', async () => {
        const clearSession = vi.fn();
        const { sdk, api, softphone } = makeSdk({ clearSession });
        const result = await sdk.logout();
        expect(result.success).toBe(true);
        expect(softphone.stop).toHaveBeenCalledOnce();
        expect(api.logout).toHaveBeenCalledOnce();
        expect(clearSession).toHaveBeenCalledOnce();
        expect(api.hasSession).toBe(false);
        expect(sdk.initialized).toBe(false);
        expect(sdk.agent).toBeNull();
    });

    it('does not let an older init overwrite a newer completed login', async () => {
        const { sdk, softphone } = makeSdk();
        const pending = deferred();
        softphone.start.mockReturnValueOnce(pending.promise);
        const initializing = sdk.init({});
        await Promise.resolve();
        softphone.configuration = { identity: 'new-agent' };
        await expect(sdk.completeLogin({ skipStart: true })).resolves.toBe(true);
        pending.resolve(true);
        const result = await initializing;
        expect(result.showLogin).toBe(false);
        expect(sdk.agent.id).toBe('new-agent');
        expect(sdk.agentStatus).toBe(Constants.AGENT_STATUS.ONLINE);
    });

    it('makes newer login operations wait for logout and requires a fresh session', async () => {
        const clearSession = vi.fn();
        const { sdk, api, softphone } = makeSdk({ clearSession });
        const pending = deferred();
        softphone.stop.mockReturnValueOnce(pending.promise);
        const loggingOut = sdk.logout();
        await Promise.resolve();
        let loginSettled = false;
        const login = sdk.completeLogin({ skipStart: true }).then((result) => {
            loginSettled = true;
            return result;
        });
        await Promise.resolve();
        expect(loginSettled).toBe(false);
        pending.resolve();
        await expect(loggingOut).resolves.toMatchObject({ success: true });
        await expect(login).resolves.toBe(false);
        expect(api.logout).toHaveBeenCalledOnce();
        expect(api.hasSession).toBe(false);
        expect(clearSession).toHaveBeenCalledOnce();
        expect(sdk.agentStatus).toBe(Constants.AGENT_STATUS.OFFLINE);
    });

    it('clears local authority and unblocks init when server logout stalls', async () => {
        const timers = [];
        const setTimer = vi.fn((callback) => {
            const timer = { callback, unref: vi.fn() };
            timers.push(timer);
            return timer;
        });
        const clearSession = vi.fn();
        const { sdk, api, softphone } = makeSdk({ clearSession, logoutTimeoutMs: 1000, setTimer, clearTimer: vi.fn() });
        api.logout.mockReturnValue(new Promise(() => {}));
        const loggingOut = sdk.logout();
        await vi.waitFor(() => expect(timers).toHaveLength(1));
        expect(api.hasSession).toBe(false);
        expect(clearSession).toHaveBeenCalledOnce();
        expect(sdk.agentStatus).toBe(Constants.AGENT_STATUS.OFFLINE);
        let initSettled = false;
        const initializing = sdk.init({}).then((result) => {
            initSettled = true;
            return result;
        });
        await Promise.resolve();
        expect(initSettled).toBe(false);
        timers[0].callback();
        await expect(loggingOut).resolves.toMatchObject({ success: false });
        await expect(initializing).resolves.toMatchObject({ showLogin: true });
        expect(initSettled).toBe(true);
        expect(softphone.start).not.toHaveBeenCalled();
    });

    it('bounds a stalled Device stop while revocation and local cleanup proceed', async () => {
        const timers = [];
        const setTimer = vi.fn((callback) => {
            const timer = { callback, unref: vi.fn() };
            timers.push(timer);
            return timer;
        });
        const clearSession = vi.fn();
        const { sdk, api, softphone } = makeSdk({ clearSession, logoutTimeoutMs: 1000, setTimer, clearTimer: vi.fn() });
        await sdk.completeLogin({ skipStart: true });
        expect(sdk.initialized).toBe(true);
        softphone.stop.mockReturnValue(new Promise(() => {}));
        const loggingOut = sdk.logout();
        await vi.waitFor(() => expect(timers).toHaveLength(1));
        expect(api.logout).toHaveBeenCalledOnce();
        expect(api.hasSession).toBe(false);
        expect(clearSession).toHaveBeenCalledOnce();
        expect(sdk.agent).toBeNull();
        expect(sdk.initialized).toBe(false);
        const initializing = sdk.init({});
        timers[0].callback();
        await expect(loggingOut).resolves.toMatchObject({ success: false });
        await expect(initializing).resolves.toMatchObject({ showLogin: true });
        expect(softphone.start).not.toHaveBeenCalled();
    });

    it('requires login when logout wins over an older init', async () => {
        const { sdk, api, softphone } = makeSdk();
        const pending = deferred();
        softphone.start.mockReturnValueOnce(pending.promise);
        softphone.stop.mockImplementation(async () => { softphone.ready = false; });
        const initializing = sdk.init({});
        await Promise.resolve();
        await sdk.logout();
        pending.resolve(false);
        await expect(initializing).resolves.toMatchObject({ showLogin: true });
        expect(api.hasSession).toBe(false);
    });

    it('enumerates browser audio devices when available', async () => {
        const { sdk } = makeSdk();
        const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: {
                mediaDevices: {
                    enumerateDevices: async () => [{ deviceId: 'mic-1', kind: 'audioinput', label: 'Desk microphone', groupId: 'group-1' }],
                },
            },
        });
        try {
            const result = await sdk.getAudioDevices();
            expect(result.audioDevices[0]).toMatchObject({ deviceId: 'mic-1', kind: 'audioinput' });
        } finally {
            if (original) {
                Object.defineProperty(globalThis, 'navigator', original);
            } else {
                delete globalThis.navigator;
            }
        }
    });
});
