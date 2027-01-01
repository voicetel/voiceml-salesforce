import { Constants } from '@salesforce/scv-connector-base';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CALLER_ID, CALL_SID, CUSTOMER_NUMBER, initSdk, makeSdk, RECORDING_SID, VOICE_CALL_ID } from './helpers.js';

function events(publish, eventType) {
    return publish.mock.calls.filter(([event]) => event.eventType === eventType);
}

describe('VoiceML SDK call lifecycle', () => {
    let context;
    beforeEach(async () => {
        context = makeSdk();
        await initSdk(context.sdk);
    });

    it('creates the SCRT VoiceCall before starting an outbound SIP leg', async () => {
        const { sdk, api, softphone } = context;
        const result = await sdk.dial({ phoneNumber: CUSTOMER_NUMBER, type: 'PhoneNumber' });
        expect(api.createVoiceCall).toHaveBeenCalledBefore(softphone.dial);
        expect(api.createVoiceCall.mock.calls[0][1]).toMatchObject({
            vendorCallKey: 'scv-test-1',
            initiationMethod: 'Outbound',
            to: CUSTOMER_NUMBER,
        });
        expect(result.call).toMatchObject({
            callId: 'scv-test-1',
            state: Constants.CALL_STATE.RINGING,
            phoneNumber: CUSTOMER_NUMBER,
        });
        expect(result.call.callAttributes.voiceCallId).toBe(VOICE_CALL_ID);
        expect(result.call.callSubtype).toBe(Constants.CALL_SUBTYPE.WEB_RTC);
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(1);
        expect(events(context.publish, Constants.VOICE_EVENT_TYPE.CALL_STARTED)).toHaveLength(0);
    });

    it('refreshes ICE servers before dialing and answering, and keeps the old ones when a refresh fails', async () => {
        const { sdk, api, softphone } = context;
        api.config.mockClear();
        softphone.updateIceServers.mockClear();
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        expect(api.config).toHaveBeenCalledBefore(softphone.dial);
        expect(softphone.updateIceServers).toHaveBeenCalledWith([
            { urls: 'stun:stun.cloudflare.com:3478' },
            { urls: 'turn:turn.cloudflare.com:3478?transport=udp', username: 'cf-user', credential: 'cf-pass' },
        ]);
        softphone.emit('ended', { sessionId: 'rtc-outbound-1', reason: 'ended' });
        await viWait();

        softphone.emit('incoming', { sessionId: 'rtc-inbound-9', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await viWait();
        api.config.mockRejectedValueOnce(new Error('connector down'));
        softphone.updateIceServers.mockClear();
        const call = sdk.getActiveCalls().activeCalls[0];
        await sdk.acceptCall(call);
        expect(softphone.accept).toHaveBeenCalled();
        expect(softphone.updateIceServers).not.toHaveBeenCalled();
    });

    it('publishes a network-originated outbound connection once', async () => {
        const { sdk, softphone, publish } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        softphone.emit('connected', { sessionId: 'rtc-outbound-1', providerCallId: CALL_SID });
        await viWait();
        expect(events(publish, Constants.VOICE_EVENT_TYPE.CALL_CONNECTED)).toHaveLength(1);
        expect(sdk.calls.get('scv-test-1').providerCallId).toBe(CALL_SID);
    });

    it('creates and accepts an inbound call without duplicate connected or hangup events', async () => {
        const { sdk, api, softphone, publish } = context;
        softphone.emit('incoming', {
            sessionId: 'rtc-inbound-1',
            from: CUSTOMER_NUMBER,
            to: '+12165550192',
            providerCallId: CALL_SID,
        });
        await viWait();
        expect(api.createVoiceCall.mock.calls[0][1]).toMatchObject({
            initiationMethod: 'Inbound',
            from: CUSTOMER_NUMBER,
        });
        expect(events(publish, Constants.VOICE_EVENT_TYPE.CALL_STARTED)).toHaveLength(1);
        const call = sdk.getActiveCalls().activeCalls[0];
        await sdk.acceptCall(call);
        expect(call.state).toBe(Constants.CALL_STATE.CONNECTED);
        softphone.emit('connected', { sessionId: 'rtc-inbound-1', providerCallId: CALL_SID });
        await viWait();
        expect(events(publish, Constants.VOICE_EVENT_TYPE.CALL_CONNECTED)).toHaveLength(0);
        await sdk.endCall(call);
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(0);
        expect(events(publish, Constants.VOICE_EVENT_TYPE.HANGUP)).toHaveLength(0);
        expect(events(publish, Constants.VOICE_EVENT_TYPE.AFTER_CALL_WORK_STARTED)).toHaveLength(1);
        expect(api.updateVoiceCall).toHaveBeenCalledWith(
            expect.anything(),
            VOICE_CALL_ID,
            expect.objectContaining({ isActiveCall: false, agentInteractionDuration: 0 }),
        );
    });

    it('publishes one hangup when the far end ends an answered call', async () => {
        const { sdk, softphone, publish } = context;
        softphone.emit('incoming', { sessionId: 'rtc-inbound-1', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await viWait();
        await sdk.acceptCall(sdk.getActiveCalls().activeCalls[0]);
        softphone.emit('ended', { sessionId: 'rtc-inbound-1', reason: 'ended', detail: 'remote bye' });
        await viWait();
        expect(events(publish, Constants.VOICE_EVENT_TYPE.HANGUP)).toHaveLength(1);
        expect(sdk.calls.get('scv-test-1').phoneCall.reason).toBe(Constants.HANGUP_REASON.PHONE_CALL_ENDED);
        softphone.emit('ended', { sessionId: 'rtc-inbound-1', reason: 'remote bye' });
        await viWait();
        expect(events(publish, Constants.VOICE_EVENT_TYPE.HANGUP)).toHaveLength(1);
    });

    it('declines an inbound call without publishing a duplicate hangup', async () => {
        const { sdk, softphone, publish } = context;
        softphone.emit('incoming', { sessionId: 'rtc-inbound-1', from: CUSTOMER_NUMBER });
        await viWait();
        const call = sdk.getActiveCalls().activeCalls[0];
        await sdk.declineCall(call);
        expect(softphone.decline).toHaveBeenCalledWith('rtc-inbound-1', 603);
        expect(events(publish, Constants.VOICE_EVENT_TYPE.HANGUP)).toHaveLength(0);
        expect(call.state).toBe(Constants.CALL_STATE.ENDED);
    });

    it('rejects a second initial INVITE with busy and no new VoiceCall', async () => {
        const { sdk, api, softphone } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        softphone.emit('incoming', { sessionId: 'rtc-inbound-2', from: '+12165550192' });
        await viWait();
        expect(softphone.decline).toHaveBeenCalledWith('rtc-inbound-2', 486);
        expect(api.createVoiceCall).toHaveBeenCalledTimes(1);
    });

    it('finalizes SCRT and rethrows when the outbound SIP leg cannot start', async () => {
        const { sdk, api, softphone, publish } = context;
        softphone.dial.mockRejectedValue(new Error('WSS unavailable'));
        await expect(sdk.dial({ phoneNumber: CUSTOMER_NUMBER })).rejects.toThrow('WSS unavailable');
        expect(api.updateVoiceCall).toHaveBeenCalledWith(
            expect.anything(),
            VOICE_CALL_ID,
            expect.objectContaining({ isActiveCall: false }),
        );
        expect(events(publish, Constants.VOICE_EVENT_TYPE.HANGUP)).toHaveLength(0);
    });

    it('finishes an inbound VoiceCall that is created after the caller already cancelled', async () => {
        const { sdk, api, softphone, publish } = context;
        let completeCreate;
        api.createVoiceCall.mockImplementationOnce(() => new Promise((resolve) => { completeCreate = resolve; }));
        softphone.emit('incoming', { sessionId: 'rtc-inbound-1', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await viWait();
        softphone.emit('ended', { sessionId: 'rtc-inbound-1', reason: 'ended' });
        await viWait();
        completeCreate({ voiceCallId: VOICE_CALL_ID });
        await vi.waitFor(() => expect(api.updateVoiceCall).toHaveBeenCalledWith(
            expect.anything(),
            VOICE_CALL_ID,
            expect.objectContaining({ isActiveCall: false }),
        ));
        expect(events(publish, Constants.VOICE_EVENT_TYPE.CALL_STARTED)).toHaveLength(0);
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(0);
    });

    it('binds a CallSid that arrives after connect and falls back to it for provider callbacks', async () => {
        const { sdk, api, softphone } = context;
        softphone.dial.mockResolvedValueOnce({ sessionId: 'rtc-outbound-1', providerCallId: null });
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        const record = sdk.calls.get('scv-test-1');
        expect(record.providerCallId).toBeNull();
        softphone.emit('identified', { sessionId: 'rtc-outbound-1', providerCallId: CALL_SID });
        expect(record.providerCallId).toBe(CALL_SID);
        softphone.emit('recording', {
            sessionId: 'stale-local-id',
            providerCallId: CALL_SID,
            recordingSid: RECORDING_SID,
            duration: 4,
        });
        await viWait();
        expect(api.updateVoiceCall).toHaveBeenCalledWith(
            expect.anything(),
            VOICE_CALL_ID,
            expect.objectContaining({ recordingLocation: expect.stringContaining(RECORDING_SID) }),
        );
    });

    it('re-syncs provider CallSid and caller on an inbound far-end transfer without a second Voice Call or hangup', async () => {
        const { sdk, api, softphone, publish } = context;
        softphone.emit('incoming', { sessionId: 'rtc-inbound-1', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await viWait();
        const call = sdk.getActiveCalls().activeCalls[0];
        await sdk.acceptCall(call);
        const record = sdk.calls.get('scv-test-1');
        expect(call.phoneNumber).toBe(CUSTOMER_NUMBER);
        expect(call.fromContact.phoneNumber).toBe(CUSTOMER_NUMBER);
        publish.mockClear();
        api.createVoiceCall.mockClear();
        api.registerProviderCall.mockClear();

        const nextSid = 'CA' + 'c'.repeat(32);
        softphone.emit('reconnected', { sessionId: 'rtc-inbound-1', providerCallId: nextSid, from: 'client:carol' });
        await viWait();

        expect(record.providerCallId).toBe(nextSid);
        expect(record.providerRegistered).toBe(nextSid);
        expect(call.phoneNumber).toBe('client:carol');
        expect(call.contact).toMatchObject({ id: nextSid, phoneNumber: 'client:carol', name: 'client:carol' });
        expect(call.fromContact).toMatchObject({ id: nextSid, phoneNumber: 'client:carol', name: 'client:carol' });
        expect(api.registerProviderCall).toHaveBeenCalledTimes(1);
        expect(api.registerProviderCall).toHaveBeenCalledWith(nextSid, 'scv-test-1', expect.any(Number));
        expect(api.createVoiceCall).not.toHaveBeenCalled();
        expect(api.updateVoiceCall).not.toHaveBeenCalled();
        expect(publish).toHaveBeenCalledTimes(1);
        expect(events(publish, Constants.VOICE_EVENT_TYPE.CALL_UPDATED)).toHaveLength(1);
        expect(events(publish, Constants.VOICE_EVENT_TYPE.CALL_UPDATED)[0][0].payload.call).toBe(call);
        expect(events(publish, Constants.VOICE_EVENT_TYPE.HANGUP)).toHaveLength(0);
        expect(call.state).toBe(Constants.CALL_STATE.CONNECTED);

        // Provider events after the transfer resolve by the new Call SID.
        softphone.emit('recording', { providerCallId: nextSid, recordingSid: RECORDING_SID, duration: 3 });
        await viWait();
        expect(api.updateVoiceCall).toHaveBeenCalledWith(
            expect.anything(),
            VOICE_CALL_ID,
            expect.objectContaining({ recordingLocation: expect.stringContaining(RECORDING_SID) }),
        );
    });

    it('re-syncs the outbound destination on a far-end transfer and treats a refused transfer as a no-op', async () => {
        const { sdk, api, softphone, publish } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1', providerCallId: CALL_SID });
        const call = sdk.getActiveCalls().activeCalls[0];
        const record = sdk.calls.get('scv-test-1');
        publish.mockClear();
        api.registerProviderCall.mockClear();

        const nextSid = 'CA' + 'd'.repeat(32);
        softphone.emit('reconnected', { sessionId: 'rtc-outbound-1', providerCallId: nextSid, from: '+18025550177' });
        await viWait();
        expect(record.providerCallId).toBe(nextSid);
        expect(call.phoneNumber).toBe('+18025550177');
        expect(call.toContact).toMatchObject({ id: nextSid, phoneNumber: '+18025550177' });
        expect(call.fromContact.phoneNumber).toBe(CALLER_ID);
        expect(api.registerProviderCall).toHaveBeenCalledWith(nextSid, 'scv-test-1', expect.any(Number));
        expect(events(publish, Constants.VOICE_EVENT_TYPE.CALL_UPDATED)).toHaveLength(1);

    });

    it('leaves the call and attributes unchanged when a refused transfer reconnects with the old parameters', async () => {
        const { sdk, api, softphone, publish } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1', providerCallId: CALL_SID });
        const call = sdk.getActiveCalls().activeCalls[0];
        const record = sdk.calls.get('scv-test-1');
        publish.mockClear();
        api.registerProviderCall.mockClear();

        softphone.emit('reconnected', { sessionId: 'rtc-outbound-1', providerCallId: CALL_SID, from: CUSTOMER_NUMBER });
        await viWait();
        expect(record.providerCallId).toBe(CALL_SID);
        expect(call.phoneNumber).toBe(CUSTOMER_NUMBER);
        expect(call.toContact.phoneNumber).toBe(CUSTOMER_NUMBER);
        expect(api.registerProviderCall).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        expect(call.state).toBe(Constants.CALL_STATE.CONNECTED);
    });

    it('confirms provider registration only after success and retries later identification', async () => {
        const { sdk, softphone, api } = context;
        api.registerProviderCall.mockRejectedValueOnce(new Error('temporary registration failure'));
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await viWait();
        const record = sdk.calls.get('scv-test-1');
        expect(record.providerRegistered).not.toBe(CALL_SID);
        softphone.emit('identified', { sessionId: 'rtc-outbound-1', providerCallId: CALL_SID });
        await viWait();
        expect(api.registerProviderCall).toHaveBeenCalledTimes(2);
        expect(record.providerRegistered).toBe(CALL_SID);
    });

    it('suppresses a stale reconnect update when a newer SID arrives', async () => {
        const { sdk, softphone, api, publish } = context;
        const first = Promise.withResolvers();
        api.registerProviderCall.mockImplementation((sid) => sid === CALL_SID ? first.promise : Promise.resolve());
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        const nextSid = `CA${'b'.repeat(32)}`;
        const newestSid = `CA${'c'.repeat(32)}`;
        softphone.emit('reconnected', { sessionId: 'rtc-outbound-1', providerCallId: nextSid, from: CUSTOMER_NUMBER });
        softphone.emit('reconnected', { sessionId: 'rtc-outbound-1', providerCallId: newestSid, from: CUSTOMER_NUMBER });
        first.resolve();
        await viWait();
        const updates = events(publish, Constants.VOICE_EVENT_TYPE.CALL_UPDATED);
        expect(updates).toHaveLength(1);
        expect(updates[0][0].payload.call.contact.id).toBe(newestSid);
    });

    it('registers an inbound SID only after Voice Call creation', async () => {
        const { api, softphone } = context;
        const created = Promise.withResolvers();
        api.createVoiceCall.mockReturnValueOnce(created.promise);
        softphone.emit('incoming', { sessionId: 'rtc-inbound-1', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await viWait();
        expect(api.registerProviderCall).not.toHaveBeenCalled();
        created.resolve({ voiceCallId: VOICE_CALL_ID });
        await viWait();
        expect(api.registerProviderCall).toHaveBeenCalledWith(CALL_SID, 'scv-test-1', expect.any(Number));
    });

    it('restores active calls for Salesforce replay and finishes wrap-up', async () => {
        const { sdk } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        const call = sdk.getActiveCalls().activeCalls[0];
        expect(call.connectionId).toBe(call.callId);
        await sdk.endCall(call);
        await sdk.endWrapup(call);
        expect(sdk.calls.size).toBe(0);
    });
});

async function viWait() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}
