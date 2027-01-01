import { Constants } from '@salesforce/scv-connector-base';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_SID, CUSTOMER_NUMBER, initSdk, makeSdk } from './helpers.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('RTC SDK extended controls', () => {
    let context;
    beforeEach(async () => {
        context = makeSdk();
        context.softphone.capabilities = {
            multiCall: true, callWaiting: true, swap: true, consult: true, cancelConsult: true,
        };
        await initSdk(context.sdk);
    });

    it('allows a supported additional call while preserving the existing call', async () => {
        const { sdk, softphone, api } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1' });
        softphone.dial.mockResolvedValueOnce({ sessionId: 'rtc-outbound-2', providerCallId: null });
        const second = await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        expect(softphone.dial).toHaveBeenLastCalledWith(expect.objectContaining({ additional: true }));
        expect(api.createVoiceCall).toHaveBeenCalledTimes(2);
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(2);
        expect(second.call.phoneNumber).toBe(CUSTOMER_NUMBER);
    });

    it('keeps the busy rejection when the transport has no multi-call capability', async () => {
        const { sdk, softphone } = context;
        softphone.capabilities = { multiCall: false, callWaiting: false };
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1' });
        await expect(sdk.dial({ phoneNumber: CUSTOMER_NUMBER })).rejects.toMatchObject({ type: 'AGENT_AT_MAXIMUM_CAPACITY' });
    });

    it('accepts a waiting incoming call only when call waiting is supported', async () => {
        const { sdk, softphone } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1' });
        softphone.emit('incoming', { sessionId: 'rtc-inbound-1', from: '+18025550122', providerCallId: CALL_SID });
        await tick();
        expect(softphone.decline).not.toHaveBeenCalled();
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(2);
        const waiting = sdk.getActiveCalls().activeCalls.find((call) => call.callType === 'Inbound');
        await sdk.acceptCall(waiting);
        expect(softphone.accept).toHaveBeenCalledWith('rtc-inbound-1');

        softphone.capabilities.callWaiting = false;
        const busy = makeSdk();
        busy.softphone.capabilities = { multiCall: true, callWaiting: false };
        await initSdk(busy.sdk);
        await busy.sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await busy.sdk.handleConnected({ sessionId: 'rtc-outbound-1' });
        busy.softphone.emit('incoming', { sessionId: 'rtc-inbound-2', from: CUSTOMER_NUMBER, providerCallId: CALL_SID });
        await tick();
        expect(busy.softphone.decline).toHaveBeenCalledWith('rtc-inbound-2', 486);
    });

    it('swaps calls and applies confirmed hold states returned by the transport', async () => {
        const { sdk, softphone } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1' });
        softphone.dial.mockResolvedValueOnce({ sessionId: 'rtc-outbound-2', providerCallId: null });
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-2' });
        const [first, second] = sdk.getActiveCalls().activeCalls;
        softphone.swap.mockImplementationOnce(async () => {
            const states = [
                { sessionId: 'rtc-outbound-1', onHold: false, established: true },
                { sessionId: 'rtc-outbound-2', onHold: true, established: true },
            ];
            softphone.emit('call-state', { states });
            return states;
        });
        const result = await sdk.swap(second, first);
        expect(softphone.swap).toHaveBeenCalledWith('rtc-outbound-1');
        expect(first.callInfo.isOnHold).toBe(false);
        expect(second.callInfo.isOnHold).toBe(true);
        expect(result.calls).toHaveLength(2);
        expect(sdk.getVoiceCapabilities().hasSwap).toBe(true);
    });

    it('keeps one Salesforce call when an internal Device handoff changes provider identity', async () => {
        const { sdk, softphone, api, publish } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1', providerCallId: CALL_SID });
        const call = sdk.getActiveCalls().activeCalls[0];
        const nextSid = `CA${'c'.repeat(32)}`;
        const connectedEvents = () => publish.mock.calls.filter(([event]) => event.eventType === Constants.VOICE_EVENT_TYPE.CALL_CONNECTED).length;
        const connectedBefore = connectedEvents();
        softphone.capabilities.deviceHandoff = true;
        softphone.handoffDevice = vi.fn(async (sessionId) => {
            softphone.emit('reconnected', { sessionId, providerCallId: nextSid, from: CUSTOMER_NUMBER });
            return { sessionId, providerCallId: nextSid };
        });

        const result = await sdk.handoffDevice(call);
        expect(result.call).toBe(call);
        expect(softphone.handoffDevice).toHaveBeenCalledWith('rtc-outbound-1');
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(1);
        expect(api.createVoiceCall).toHaveBeenCalledTimes(1);
        expect(api.registerProviderCall).toHaveBeenCalledWith(nextSid, 'scv-test-1');
        expect(connectedEvents()).toBe(connectedBefore);
        expect(publish.mock.calls.filter(([event]) => event.eventType === Constants.VOICE_EVENT_TYPE.CALL_UPDATED)).toHaveLength(1);
    });

    it('gates internal Device handoff on the provider capability', async () => {
        const { sdk, softphone } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        const call = sdk.getActiveCalls().activeCalls[0];
        softphone.handoffDevice = vi.fn();
        softphone.capabilities.deviceHandoff = false;
        await expect(sdk.handoffDevice(call)).rejects.toMatchObject({ type: 'CAN_NOT_SWAP_PARTICIPANTS' });
        expect(softphone.handoffDevice).not.toHaveBeenCalled();
    });

    it('starts and cancels a consult through the transport', async () => {
        const { sdk, softphone, api } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1' });
        const original = sdk.getActiveCalls().activeCalls[0];
        const consulted = await sdk.consult(original, { phoneNumber: '+18025550123' });
        expect(softphone.consult).toHaveBeenCalledWith('rtc-outbound-1', expect.objectContaining({ destination: '+18025550123' }));
        expect(consulted.call.callType).toBe('Consult');
        expect(sdk.getVoiceCapabilities().canConsult).toBe(true);
        expect(softphone.capabilities.consult).toBe(true);
        await sdk.cancelConsult(consulted.call);
        expect(softphone.cancelConsult).toHaveBeenCalledWith('rtc-consult-1');
        expect(api.createVoiceCall).toHaveBeenCalledTimes(2);
    });

    it('gates and wires blind transfer, conference and participant controls', async () => {
        const { sdk, softphone, api } = context;
        expect(sdk.getVoiceCapabilities()).toMatchObject({ hasBlindTransfer: true, hasMerge: true });
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1', providerCallId: CALL_SID });
        const call = sdk.getActiveCalls().activeCalls[0];
        expect(api.registerProviderCall).toHaveBeenCalledWith(CALL_SID, 'scv-test-1');
        await sdk.transferCall(call, '+18025550100');
        expect(api.transferCall).toHaveBeenCalledWith(CALL_SID, {
            to: '+18025550100', callerId: expect.any(String), vendorCallKey: 'scv-test-1',
        });
        expect(sdk.getActiveCalls().activeCalls).toHaveLength(0);

        softphone.dial.mockResolvedValueOnce({ sessionId: 'rtc-outbound-2', providerCallId: null });
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        const second = sdk.getActiveCalls().activeCalls[0];
        sdk.calls.get('scv-test-2').providerCallId = CALL_SID;
        const conference = await sdk.startConference(second);
        expect(api.startConference).toHaveBeenCalledWith(CALL_SID, 'scv-test-2');
        expect(conference.conferenceSid).toBeTruthy();
        expect(second.callInfo.conferenceEnabled).toBe(true);
        await sdk.addConferenceParticipant(second, '+18025550101');
        expect(api.addConferenceParticipant).toHaveBeenCalledWith(conference.conferenceSid, expect.objectContaining({ to: '+18025550101' }));
        await sdk.updateConferenceParticipant(second, 'CA33333333333333333333333333333333', { hold: true });
        expect(api.updateConferenceParticipant).toHaveBeenCalledWith(conference.conferenceSid, 'CA33333333333333333333333333333333', { hold: true });
        await sdk.removeConferenceParticipant(second, 'CA33333333333333333333333333333333');
        expect(api.removeConferenceParticipant).toHaveBeenCalledOnce();
        await sdk.superviseCall(second, { mode: 'listen', supervisorIdentity: 'supervisor_1' });
        expect(api.superviseCall).toHaveBeenCalledWith(CALL_SID, expect.objectContaining({ conferenceId: conference.conferenceSid, mode: 'listen' }));
    });

    it('routes hardware controls, diagnostics, video and RTC text commands', async () => {
        const { sdk, softphone, api } = context;
        await sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
        await sdk.handleConnected({ sessionId: 'rtc-outbound-1' });
        const call = sdk.getActiveCalls().activeCalls[0];
        await sdk.mute(call);
        softphone.emit('hardware-mute', { muted: false });
        await tick();
        expect(softphone.mute).toHaveBeenLastCalledWith('rtc-outbound-1', false);
        await sdk.unmute(call);
        softphone.emit('hardware-mute', { muted: true });
        await tick();
        expect(softphone.mute).toHaveBeenLastCalledWith('rtc-outbound-1', true);
        softphone.emit('hardware-hangup');
        await tick();
        expect(softphone.end).toHaveBeenCalledWith('rtc-outbound-1');

        await expect(sdk.getAudioDiagnostics({ testOutput: true })).resolves.toMatchObject({ permission: { state: 'prompt' } });
        await expect(sdk.testMicrophone()).resolves.toMatchObject({ status: 'completed' });
        await expect(sdk.testOutput()).resolves.toMatchObject({ status: 'completed' });
        await expect(sdk.startVideo(call)).resolves.toEqual({ status: 'supported' });
        await expect(sdk.stopVideo(call)).resolves.toEqual({ status: 'supported' });

        softphone.emit('rtc-message-send', { commandId: 'cmd-1', id: 'cmd-1', to: '+18025550124', text: 'Reply' });
        await tick();
        expect(softphone.sendText).toHaveBeenCalledWith('+18025550124', 'Reply', { id: 'cmd-1' });
        expect(api.rtcMessageResult).toHaveBeenCalledWith('cmd-1', { ok: true, id: 'cmd-1', to: '+18025550124' });
        softphone.emit('text-receipt', { id: 'cmd-1', status: 'delivered' });
        await tick();
        expect(api.rtcInboundReceipt).toHaveBeenCalledWith({ id: 'cmd-1', status: 'delivered' });
    });
});
