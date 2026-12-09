import { AgentVendorStatusInfo, Constants } from '@salesforce/scv-connector-base';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ConnectorError, VOICE_ERROR_TYPE } from '../src/errors.js';
import { CONNECTOR_VERSION } from '../src/version.js';
import { VoiceMLSdk } from '../src/voiceml-sdk.js';
import { CALL_SID, callCenterConfig, CUSTOMER_NUMBER, FakeSoftphone, fakeApi } from './helpers.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// These build the adapter exactly as src/main.js does: no injected idGenerator
// and no injected publishers, so the real defaults are what runs.
function defaultSdk() {
    const api = fakeApi();
    const softphone = new FakeSoftphone();
    return { sdk: new VoiceMLSdk({ api, softphone }), api, softphone };
}

function hangupReasons(sdk) {
    return sdk.publish.mock.calls
        .filter(([event]) => event.eventType === Constants.VOICE_EVENT_TYPE.HANGUP)
        .map(([event]) => event.payload.calls[0].reason);
}

describe('default adapter wiring', () => {
    it('dials with the real default idGenerator', async () => {
        const { sdk, api } = defaultSdk();
        await sdk.init(callCenterConfig());
        const dialled = await sdk.dial({ phoneNumber: CUSTOMER_NUMBER, type: 'PhoneNumber' });
        expect(dialled.call.callId).toMatch(/^scv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(api.createVoiceCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vendorCallKey: dialled.call.callId }));
        expect(dialled.call.callAttributes.voiceCallId).toBeTruthy();
    });

    it('accepts an inbound call with the real default idGenerator', async () => {
        const { sdk, api, softphone } = defaultSdk();
        await sdk.init(callCenterConfig());
        softphone.emit('incoming', { sessionId: 'sip-inbound-1', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await tick();
        const call = sdk.getActiveCalls().activeCalls[0];
        expect(call.callId).toMatch(/^scv-[0-9a-f]{8}-/);
        expect(call.callType).toBe(Constants.CALL_TYPE.INBOUND);
        expect(api.createVoiceCall).toHaveBeenCalledOnce();
    });

    it('is ready in a standalone tab and skips every SCRT call there', async () => {
        const { sdk, api, softphone } = defaultSdk();
        api.hasSession = false;
        expect((await sdk.init()).showLogin).toBe(true);
        api.hasSession = true;
        await expect(sdk.completeLogin()).resolves.toBe(true);
        expect(sdk.ready).toBe(true);
        const dialled = await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        expect(dialled.call.callAttributes.voiceCallId).toBeUndefined();
        await sdk.endCall(dialled.call);
        expect(api.createVoiceCall).not.toHaveBeenCalled();
        expect(api.updateVoiceCall).not.toHaveBeenCalled();
        expect(softphone.dial).toHaveBeenCalledOnce();
        expect(softphone.end).toHaveBeenCalledOnce();
    });

    it('returns the DTO the SDK validates for GET_AGENT_STATUS', async () => {
        const { sdk } = defaultSdk();
        expect(sdk.getAgentStatus()).toBeInstanceOf(AgentVendorStatusInfo);
        await sdk.setAgentStatus(Constants.AGENT_STATUS.ONLINE, {});
        expect(sdk.getAgentStatus()).toMatchObject({ statusId: 'Online', statusType: 'routable', statusName: 'Online' });
    });

    it('reports an agent whose SIP registration was lost', async () => {
        const { sdk, softphone } = defaultSdk();
        await sdk.init(callCenterConfig());
        sdk.publishFailure = vi.fn();
        softphone.emit('unregistered', { reason: 'registration-lost' });
        expect(sdk.publishFailure).toHaveBeenCalledWith(expect.objectContaining({
            eventType: Constants.VOICE_EVENT_TYPE.SOFTPHONE_ERROR,
            error: expect.objectContaining({ type: 'GENERIC_ERROR', message: expect.stringContaining('registration was lost') }),
        }));
    });

    it('publishes only the SDK hangup reasons, never the SIP text', async () => {
        const failed = defaultSdk();
        await failed.sdk.init(callCenterConfig());
        failed.sdk.publish = vi.fn();
        await failed.sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        failed.softphone.emit('ended', { sessionId: 'sip-outbound-1', reason: 'failed', detail: 'Busy Here' });
        await tick();
        expect(hangupReasons(failed.sdk)).toEqual([Constants.HANGUP_REASON.PHONE_CALL_ERROR]);
        expect(JSON.stringify(failed.sdk.publish.mock.calls)).not.toContain('Busy Here');

        const answered = defaultSdk();
        await answered.sdk.init(callCenterConfig());
        answered.sdk.publish = vi.fn();
        answered.softphone.emit('incoming', { sessionId: 'sip-inbound-1', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await tick();
        await answered.sdk.acceptCall(answered.sdk.getActiveCalls().activeCalls[0]);
        answered.softphone.emit('ended', { sessionId: 'sip-inbound-1', reason: 'ended', detail: 'remote bye' });
        await tick();
        expect(hangupReasons(answered.sdk)).toEqual([Constants.HANGUP_REASON.PHONE_CALL_ENDED]);

        // An agent cancelling their own ringing call is not a failure.
        const cancelled = defaultSdk();
        await cancelled.sdk.init(callCenterConfig());
        cancelled.sdk.publish = vi.fn();
        const ringing = await cancelled.sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        cancelled.softphone.end.mockImplementation(async () => {
            cancelled.softphone.emit('ended', { sessionId: 'sip-outbound-1', reason: 'failed', detail: 'Request cancelled' });
        });
        await cancelled.sdk.endCall(ringing.call);
        expect(hangupReasons(cancelled.sdk)).toEqual([]);
        expect(ringing.call.reason).toBe(Constants.HANGUP_REASON.PHONE_CALL_ENDED);
    });

    it('keeps working when Salesforce cannot accept an event', async () => {
        const { sdk, softphone } = defaultSdk();
        await sdk.init(callCenterConfig());
        sdk.publish = () => {
            throw new TypeError('Cannot read properties of undefined (reading postMessage)');
        };
        sdk.publishFailure = () => {
            throw new TypeError('Cannot read properties of undefined (reading postMessage)');
        };
        expect(() => sdk.reportError(new Error('softphone failure'))).not.toThrow();
        softphone.emit('incoming', { sessionId: 'sip-inbound-1', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await tick();
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(1);
        sdk.publish = () => Promise.reject(new Error('channel closed'));
        await sdk.endCall(sdk.getActiveCalls().activeCalls[0]);
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(0);
    });
});

describe('connector constants', () => {
    it('keeps a type on every error the adapter raises', async () => {
        expect(new ConnectorError('generic').type).toBe('GENERIC_ERROR');
        for (const name of Object.keys(VOICE_ERROR_TYPE)) {
            expect(VOICE_ERROR_TYPE[name]).toBe(name);
        }
        const { sdk } = defaultSdk();
        await sdk.init(callCenterConfig());
        await expect(sdk.setAgentConfig({ selectedPhone: { type: Constants.PHONE_TYPE.DESK_PHONE } }))
            .rejects.toMatchObject({ type: 'CAN_NOT_SET_AGENT_CONFIG' });
    });

    it('matches the package version', () => {
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        expect(CONNECTOR_VERSION).toBe(pkg.version);
    });
});
