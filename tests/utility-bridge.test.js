import { describe, expect, it, vi } from 'vitest';
import { createUtilityBridge } from '../src/utility-bridge.js';
import { createUtilityClient } from '../src/utility-client.js';

class FakeChannel {
    constructor() {
        this.listeners = new Set();
        this.closed = false;
    }
    addEventListener(_type, listener) { this.listeners.add(listener); }
    removeEventListener(_type, listener) { this.listeners.delete(listener); }
    postMessage(data) {
        for (const listener of [...this.listeners]) {
            queueMicrotask(() => listener({ data }));
        }
    }
    close() { this.closed = true; }
}

function fakeSdk() {
    const call = {
        callId: 'scv-1', callType: 'Outbound', phoneNumber: '+18025550191',
        state: 'connected', callInfo: { isMuted: false, isOnHold: false, holdEnabled: true },
    };
    return {
        ready: true,
        getActiveCalls: () => ({ activeCalls: [call] }),
        getRtcCapabilities: vi.fn(async () => ({
            multiCall: true, callWaiting: true, swap: true, consult: true,
            meeting: { video: { status: 'supported' } },
            reasons: {}, phoneBook: false,
        })),
        getAudioDiagnostics: vi.fn(async () => ({ capabilities: {}, permission: { state: 'prompt' }, devices: {} })),
        testMicrophone: vi.fn(async () => ({ status: 'completed' })),
        testOutput: vi.fn(async () => ({ status: 'completed' })),
        hold: vi.fn(async () => ({})),
        resume: vi.fn(async () => ({})),
        swap: vi.fn(async () => ({})),
        dial: vi.fn(async () => ({})),
        consult: vi.fn(async () => ({})),
        cancelConsult: vi.fn(async () => ({})),
        startVideo: vi.fn(async () => ({ status: 'supported' })),
        stopVideo: vi.fn(async () => ({ status: 'supported' })),
        getMedia: vi.fn(() => ({ localVideo: null, remoteVideo: null, videoTracks: 1 })),
        transferCall: vi.fn(async () => ({ transferred: true })),
        startConference: vi.fn(async () => ({ conferenceName: 'vml-test', conferenceSid: 'CF000000000000000000000000000001' })),
        addConferenceParticipant: vi.fn(async () => ({})),
        updateConferenceParticipant: vi.fn(async () => ({})),
        removeConferenceParticipant: vi.fn(async () => ({})),
        superviseCall: vi.fn(async () => ({ mode: 'listen' })),
        call,
    };
}

describe('Salesforce console utility bridge', () => {
    it('reports state and runs controls without exposing browser credentials', async () => {
        const channel = new FakeChannel();
        const sdk = fakeSdk();
        const softphone = {
            sendText: vi.fn(async (to) => ({ id: 'm-1', to })),
            markTextRead: vi.fn(),
        };
        const bridge = createUtilityBridge({ sdk, softphone, channel });
        const client = createUtilityClient({ channel });
        const state = await client.request('state');
        expect(state).toEqual(expect.objectContaining({
            ready: true,
            capabilities: expect.objectContaining({ consult: true }),
            calls: [expect.objectContaining({ callId: 'scv-1', isOnHold: false })],
        }));
        expect(JSON.stringify(state)).not.toMatch(/token|secret|apiKey|csrf/i);

        await expect(client.request('diagnostics')).resolves.toMatchObject({ permission: { state: 'prompt' } });
        await expect(client.request('test-microphone')).resolves.toEqual({ status: 'completed' });
        await expect(client.request('test-output')).resolves.toEqual({ status: 'completed' });
        await expect(client.request('hold-call', { callId: 'scv-1' })).resolves.toEqual({});
        expect(sdk.hold).toHaveBeenCalledWith(sdk.call);
        await expect(client.request('start-video', { callId: 'scv-1' })).resolves.toEqual({ status: 'supported' });
        expect(sdk.startVideo).toHaveBeenCalledWith(sdk.call);
        await expect(client.request('stop-video', { callId: 'scv-1' })).resolves.toEqual({ status: 'supported' });
        await expect(client.request('send-text', { to: '+18025550191', text: 'Hi', id: 'm-1' })).resolves.toEqual({ id: 'm-1', to: '+18025550191' });
        await expect(client.request('mark-read', { id: 'm-1', from: 'sip:a', wantsReadReceipt: true })).resolves.toBeUndefined();

        await expect(client.request('transfer', { destination: '+18025550192', blind: true })).resolves.toEqual({ transferred: true });
        expect(sdk.transferCall).toHaveBeenCalledWith(sdk.call, '+18025550192', { blind: true });
        await expect(client.request('conference')).resolves.toEqual({ conferenceName: 'vml-test', conferenceSid: 'CF000000000000000000000000000001' });
        expect(sdk.startConference).toHaveBeenCalledWith(sdk.call);
        await expect(client.request('add-participant', { destination: '+18025550193' })).resolves.toEqual({});
        expect(sdk.addConferenceParticipant).toHaveBeenCalledWith(sdk.call, '+18025550193', { muted: false });
        await expect(client.request('update-participant', { participantCallSid: 'CA33333333333333333333333333333333', hold: true })).resolves.toEqual({});
        expect(sdk.updateConferenceParticipant).toHaveBeenCalledWith(sdk.call, 'CA33333333333333333333333333333333', { hold: true, muted: undefined });
        await expect(client.request('remove-participant', { participantCallSid: 'CA33333333333333333333333333333333' })).resolves.toEqual({});
        expect(sdk.removeConferenceParticipant).toHaveBeenCalledWith(sdk.call, 'CA33333333333333333333333333333333');
        await expect(client.request('supervise', { mode: 'listen', supervisorIdentity: 'supervisor_1' })).resolves.toEqual({ mode: 'listen' });
        expect(sdk.superviseCall).toHaveBeenCalledWith(sdk.call, { mode: 'listen', supervisorIdentity: 'supervisor_1' });
        await expect(client.request('consult', { destination: '+18025550192' })).resolves.toEqual({});
        expect(sdk.consult).toHaveBeenCalledWith(sdk.call, { phoneNumber: '+18025550192' });
        await expect(client.request('cancel-consult', { callId: 'scv-1' })).resolves.toEqual({});
        expect(sdk.cancelConsult).toHaveBeenCalledWith(sdk.call);

        await expect(client.request('missing-action')).rejects.toThrow('Unknown utility action');
        bridge.close();
        client.close();
    });

    it('does not construct a bridge when BroadcastChannel is unavailable', () => {
        const bridge = createUtilityBridge({ sdk: fakeSdk(), softphone: {}, channel: null });
        expect(() => bridge.close()).not.toThrow();
    });
});
