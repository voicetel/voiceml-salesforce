import { AgentVendorStatusInfo, Constants } from '@salesforce/scv-connector-base';
import { describe, expect, it } from 'vitest';
import { callCenterConfig, makeSdk } from './helpers.js';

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
            hasMerge: false,
            hasSwap: false,
            hasBlindTransfer: false,
            hasSupervisorListenIn: false,
            hasSupervisorBargeIn: false,
            canConsult: false,
            supportsMos: false,
        });
        expect(sdk.getSharedCapabilities().hasTransferToOmniFlow).toBe(false);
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
        const { sdk, api, softphone } = makeSdk();
        const result = await sdk.logout();
        expect(result.success).toBe(true);
        expect(softphone.stop).toHaveBeenCalledOnce();
        expect(api.logout).toHaveBeenCalledOnce();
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
