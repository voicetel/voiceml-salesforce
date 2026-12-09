import { RegistererState, SessionState } from 'sip.js';
import { defaultSessionDescriptionHandlerFactory } from 'sip.js/lib/platform/web/session-description-handler/session-description-handler-factory-default.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SipSoftphone } from '../src/softphone/sip-softphone.js';
import { DEFAULT_ICE_SERVERS } from '../src/ice-servers.js';
import { deriveOpenSIPSCallSid } from '../src/voiceml-call-sid.js';

const configuration = {
    sipUsername: 'agent1',
    sipPassword: 'test-sip-secret',
    sipDomain: 'example.vml.voice.tel',
    wssServer: 'wss://example.vml.voice.tel:8443',
    callerId: '+18025550191',
};

class FakeSipEmitter {
    constructor() {
        this.listeners = new Set();
    }
    on(listener) { this.listeners.add(listener); }
    off(listener) { this.listeners.delete(listener); }
    emit(value) {
        for (const listener of this.listeners) {
            listener(value);
        }
    }
}

class FakeRegisterer {
    constructor(userAgent, options) {
        this.userAgent = userAgent;
        this.options = options;
        this.stateChange = new FakeSipEmitter();
        this.register = vi.fn(async () => {
            this.stateChange.emit(RegistererState.Registered);
        });
        this.unregister = vi.fn(async () => {
            this.stateChange.emit(RegistererState.Unregistered);
        });
    }
}

class FakeUserAgent {
    static instances = [];
    // Mirrors sip.js: `configuration` returns the live options object.
    get configuration() { return this.options; }
    constructor(options) {
        this.options = options;
        this.start = vi.fn(async () => {});
        this.stop = vi.fn(async () => {});
        FakeUserAgent.instances.push(this);
    }
}

function fakeSession(id, direction) {
    const audioTrack = { kind: 'audio', enabled: true };
    const session = {
        id,
        state: SessionState.Initial,
        stateChange: new FakeSipEmitter(),
        request: { callId: `${id}@192.0.2.1`, to: { uri: { user: 'agent1' } } },
        remoteIdentity: { uri: { user: '+16315550100' }, displayName: 'Customer' },
        localIdentity: { uri: { user: 'agent1' } },
        localHold: false,
        sessionDescriptionHandlerOptionsReInvite: {},
        sessionDescriptionHandler: {
            peerConnection: {
                getSenders: () => [{ track: audioTrack }],
                getReceivers: () => [{ track: audioTrack }],
            },
            sendDtmf: vi.fn(() => true),
        },
        invite: vi.fn(async (options) => {
            options.requestDelegate.onAccept({});
            return {};
        }),
        accept: vi.fn(async () => {}),
        reject: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        bye: vi.fn(async () => {}),
        info: vi.fn(async () => ({})),
        audioTrack,
        direction,
    };
    return session;
}

class FakeInviter {
    static instances = [];
    constructor(userAgent, target, options) {
        Object.assign(this, fakeSession(`outbound-${FakeInviter.instances.length + 1}`, 'outbound'));
        this.userAgent = userAgent;
        this.target = target;
        this.options = options;
        this.invite = vi.fn((inviteOptions) => {
            if (this.invite.mock.calls.length === 1) {
                return new Promise(() => {});
            }
            inviteOptions?.requestDelegate?.onAccept?.({});
            return Promise.resolve({});
        });
        FakeInviter.instances.push(this);
    }
}

class FakeMediaStream {
    constructor(tracks) {
        this.tracks = tracks;
    }
}

describe('SIP.js softphone adapter', () => {
    let softphone;
    let audio;
    beforeEach(async () => {
        FakeUserAgent.instances = [];
        FakeInviter.instances = [];
        audio = { play: vi.fn(async () => {}), setSinkId: vi.fn(async () => {}) };
        softphone = new SipSoftphone({
            configuration,
            audioElement: audio,
            userAgentClass: FakeUserAgent,
            inviterClass: FakeInviter,
            registererClass: FakeRegisterer,
            mediaStreamClass: FakeMediaStream,
        });
        await softphone.start();
    });

    it('registers without acquiring the microphone', () => {
        expect(softphone.ready).toBe(true);
        const options = FakeUserAgent.instances[0].options;
        expect(options.delegate).toBeTruthy();
        expect(options.sessionDescriptionHandlerFactoryOptions.peerConnectionConfiguration.iceServers).toBe(DEFAULT_ICE_SERVERS);
        expect(options.transportOptions.keepAliveInterval).toBe(30);
        expect(options.reconnectionAttempts).toBe(15);
        expect(options.reconnectionDelay).toBe(4);
    });

    it('requires secure WebSocket transport', async () => {
        const insecure = new SipSoftphone({ configuration: { ...configuration, wssServer: 'ws://example.com' } });
        await expect(insecure.start()).rejects.toThrow('wss://');
    });

    it('returns an outbound session before the INVITE answer and derives the VoiceML Call SID', async () => {
        const result = await softphone.dial({ destination: '+16315550100', vendorCallKey: 'scv-1' });
        const inviter = FakeInviter.instances[0];
        expect(inviter.target.toString()).toBe('sip:+16315550100@example.vml.voice.tel');
        expect(inviter.options.extraHeaders).toContain('X-VoiceML-SCV-Key: scv-1');
        expect(result.sessionId).toBe(inviter.id);
        expect(result.providerCallId).toBe(await deriveOpenSIPSCallSid(inviter.request.callId));
        expect(softphone.sessions.has(inviter.id)).toBe(true);
    });

    it('emits inbound and connected events and attaches remote audio', async () => {
        const incoming = vi.fn();
        const connected = vi.fn();
        softphone.on('incoming', incoming);
        softphone.on('connected', connected);
        const invitation = fakeSession('inbound-1', 'inbound');
        FakeUserAgent.instances[0].options.delegate.onInvite(invitation);
        // Deriving the Call SID awaits a crypto digest; wait for the event
        // itself instead of a fixed tick, which is too short under load.
        await vi.waitFor(() => expect(incoming).toHaveBeenCalled());
        expect(incoming).toHaveBeenCalledWith(expect.objectContaining({
            sessionId: 'inbound-1',
            from: '+16315550100',
            to: 'agent1',
        }));
        await softphone.accept('inbound-1');
        expect(invitation.accept).toHaveBeenCalledOnce();
        invitation.state = SessionState.Established;
        invitation.stateChange.emit(SessionState.Established);
        await vi.waitFor(() => expect(connected).toHaveBeenCalled());
        expect(connected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'inbound-1' }));
        expect(audio.srcObject).toBeInstanceOf(FakeMediaStream);
        expect(audio.play).toHaveBeenCalledOnce();
    });

    it('keeps audio muted while held and restores it on resume', async () => {
        const result = await softphone.dial({ destination: '+16315550100', vendorCallKey: 'scv-1' });
        const session = softphone.sessions.get(result.sessionId);
        await softphone.mute(result.sessionId, true);
        expect(session.audioTrack.enabled).toBe(false);
        await softphone.mute(result.sessionId, false);
        expect(session.audioTrack.enabled).toBe(true);
        await softphone.hold(result.sessionId, true);
        expect(session.sessionDescriptionHandlerOptionsReInvite.hold).toBe(true);
        expect(session.audioTrack.enabled).toBe(false);
        const reinvites = session.invite.mock.calls.length;
        await softphone.hold(result.sessionId, true);
        expect(session.invite.mock.calls.length).toBe(reinvites);
        await softphone.mute(result.sessionId, false);
        expect(session.audioTrack.enabled).toBe(false);
        session.localHold = true;
        await softphone.hold(result.sessionId, false);
        expect(session.audioTrack.enabled).toBe(true);
    });

    it('sends DTMF through RTP and fails when the sender rejects it', async () => {
        const { sessionId } = await softphone.dial({ destination: '+16315550100', vendorCallKey: 'scv-1' });
        const session = softphone.sessions.get(sessionId);
        await softphone.sendDigits(sessionId, '42');
        expect(session.sessionDescriptionHandler.sendDtmf).toHaveBeenCalledWith('42', { duration: 100, interToneGap: 70 });
        session.sessionDescriptionHandler.sendDtmf.mockReturnValue(false);
        await expect(softphone.sendDigits(sessionId, '9')).rejects.toThrow('could not send DTMF');
    });

    it('uses SIP INFO DTMF when RTP DTMF is unavailable', async () => {
        const { sessionId } = await softphone.dial({ destination: '+16315550100', vendorCallKey: 'scv-1' });
        const session = softphone.sessions.get(sessionId);
        delete session.sessionDescriptionHandler.sendDtmf;
        await softphone.sendDigits(sessionId, '42');
        expect(session.info).toHaveBeenCalledTimes(2);
        expect(session.info.mock.calls[0][0].requestOptions.body.content).toContain('Signal=4');
    });

    it('uses the correct termination method for early and established calls', async () => {
        const { sessionId } = await softphone.dial({ destination: '+16315550100', vendorCallKey: 'scv-1' });
        const session = softphone.sessions.get(sessionId);
        await softphone.end(sessionId);
        expect(session.cancel).toHaveBeenCalledOnce();
        session.state = SessionState.Established;
        softphone.sessions.set(sessionId, session);
        await softphone.end(sessionId);
        expect(session.bye).toHaveBeenCalledOnce();
    });

    it('takes the softphone offline only when registration stays lost, and back when it returns', async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const unregistered = vi.fn();
        const registered = vi.fn();
        softphone.on('unregistered', unregistered);
        softphone.on('registered', registered);
        softphone.unregisteredDelayMs = 5;
        const { registerer } = softphone;

        // A routine re-REGISTER must not take the agent offline.
        registerer.stateChange.emit(RegistererState.Unregistered);
        registerer.stateChange.emit(RegistererState.Registered);
        await wait(20);
        expect(unregistered).not.toHaveBeenCalled();
        expect(softphone.ready).toBe(true);

        registerer.stateChange.emit(RegistererState.Unregistered);
        await wait(20);
        expect(unregistered).toHaveBeenCalledOnce();
        expect(unregistered.mock.calls[0][0]).toEqual({ reason: 'registration-lost' });
        expect(softphone.ready).toBe(false);

        registerer.stateChange.emit(RegistererState.Registered);
        expect(registered).toHaveBeenCalledOnce();
        expect(softphone.ready).toBe(true);
    });

    it('reports a lost transport after the grace period and recovers', async () => {
        const userAgent = FakeUserAgent.instances[0];
        const unregistered = vi.fn();
        softphone.on('unregistered', unregistered);
        softphone.unregisteredDelayMs = 5;
        userAgent.isConnected = () => false;
        softphone.checkRegistration();
        expect(softphone.ready).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unregistered).toHaveBeenCalledWith({ reason: 'transport-disconnected' });
        expect(softphone.ready).toBe(false);
        userAgent.isConnected = () => true;
        softphone.checkRegistration();
        expect(softphone.ready).toBe(true);
    });

    it('uses Google and Cloudflare STUN servers by default, shared with the backend default', async () => {
        const options = FakeUserAgent.instances[0].options;
        const iceServers = options.sessionDescriptionHandlerFactoryOptions.peerConnectionConfiguration.iceServers;
        expect(iceServers.map((entry) => entry.urls)).toEqual([
            'stun:stun.l.google.com:19302',
            'stun:stun1.l.google.com:19302',
            'stun:stun2.l.google.com:19302',
            'stun:stun3.l.google.com:19302',
            'stun:stun4.l.google.com:19302',
            'stun:stun.cloudflare.com:3478',
        ]);
        expect(iceServers).toBe(DEFAULT_ICE_SERVERS);
    });

    it('hands the configured ICE servers to a peer connection through sip.js itself', () => {
        // The real sip.js factory, not the fake UserAgent: this is the shape
        // that silently dropped every configured ICE server before.
        const factoryOptions = FakeUserAgent.instances[0].options.sessionDescriptionHandlerFactoryOptions;
        const previousMediaStream = globalThis.MediaStream;
        const previousPeerConnection = globalThis.RTCPeerConnection;
        const created = [];
        globalThis.MediaStream = class {};
        globalThis.RTCPeerConnection = class {
            constructor(configuration) {
                this.configuration = configuration;
                created.push(configuration);
            }
        };
        try {
            const factory = defaultSessionDescriptionHandlerFactory();
            const session = { userAgent: { getLogger: () => ({ debug: () => {} }) } };
            factory(session, factoryOptions);
        } finally {
            globalThis.MediaStream = previousMediaStream;
            globalThis.RTCPeerConnection = previousPeerConnection;
        }
        expect(created).toHaveLength(1);
        expect(created[0].iceServers).toBe(DEFAULT_ICE_SERVERS);
    });

    it('applies refreshed ICE servers to the UserAgent factory options for the next session', async () => {
        const refreshed = [{ urls: 'turn:turn.cloudflare.com:3478?transport=udp', username: 'cf-user', credential: 'cf-pass' }];
        expect(softphone.updateIceServers(refreshed)).toBe(true);
        const factoryOptions = FakeUserAgent.instances[0].options.sessionDescriptionHandlerFactoryOptions;
        expect(factoryOptions.peerConnectionConfiguration.iceServers).toBe(refreshed);
        expect(softphone.configuration.iceServers).toBe(refreshed);
        expect(softphone.updateIceServers(refreshed)).toBe(false);
        expect(softphone.updateIceServers([])).toBe(false);
        expect(softphone.updateIceServers('nope')).toBe(false);
    });

    it('uses the ICE servers supplied by the configuration', async () => {
        const iceServers = [{ urls: 'turn:turn.example.com:3478', username: 'agent', credential: 'secret' }];
        const configured = new SipSoftphone({
            configuration: { ...configuration, iceServers },
            userAgentClass: FakeUserAgent,
            registererClass: FakeRegisterer,
        });
        await configured.start();
        const options = FakeUserAgent.instances.at(-1).options;
        expect(options.sessionDescriptionHandlerFactoryOptions.peerConnectionConfiguration.iceServers).toBe(iceServers);
        await configured.stop();
    });

    it('stops the UserAgent when registration times out', async () => {
        class HangingUserAgent extends FakeUserAgent {
            start = vi.fn(() => new Promise(() => {}));
        }
        const stuck = new SipSoftphone({ configuration, userAgentClass: HangingUserAgent, registererClass: FakeRegisterer, registrationTimeoutMs: 10 });
        await expect(stuck.start()).rejects.toThrow('timed out');
        expect(FakeUserAgent.instances.at(-1).stop).toHaveBeenCalledOnce();
        expect(stuck.userAgent).toBeNull();
        expect(stuck.registerer).toBeNull();
        expect(stuck.ready).toBe(false);
    });

    it('emits one ended event with reason failed when the outbound INVITE is rejected', async () => {
        class RejectingInviter extends FakeInviter {
            invite = vi.fn(() => Promise.reject(new Error('Busy Here')));
        }
        const rejecting = new SipSoftphone({ configuration, userAgentClass: FakeUserAgent, inviterClass: RejectingInviter, registererClass: FakeRegisterer });
        await rejecting.start();
        const ended = vi.fn();
        rejecting.on('ended', ended);
        rejecting.on('error', vi.fn());
        await rejecting.dial({ destination: '+16315550100', vendorCallKey: 'scv-1' });
        const inviter = RejectingInviter.instances[0];
        inviter.state = SessionState.Terminated;
        inviter.stateChange.emit(SessionState.Terminated);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(ended).toHaveBeenCalledOnce();
        expect(ended.mock.calls[0][0]).toMatchObject({ reason: 'failed', detail: 'Busy Here' });
        expect(rejecting.sessions.size).toBe(0);
    });

    it('stops registration and the user agent cleanly', async () => {
        const registerer = softphone.registerer;
        const userAgent = softphone.userAgent;
        await softphone.stop();
        expect(softphone.ready).toBe(false);
        expect(registerer.unregister).toHaveBeenCalledOnce();
        expect(userAgent.stop).toHaveBeenCalledOnce();
    });

    it('re-registers when a new sign-in brings different SIP details, but not over a live call', async () => {
        await softphone.start(configuration);
        expect(FakeUserAgent.instances).toHaveLength(1);
        const changed = { ...configuration, sipUsername: 'agent2' };
        await softphone.start(changed);
        expect(FakeUserAgent.instances).toHaveLength(2);
        expect(FakeUserAgent.instances[0].stop).toHaveBeenCalled();
        expect(softphone.ready).toBe(true);

        softphone.sessions.set('live', {});
        await expect(softphone.start({ ...changed, sipUsername: 'agent3' })).rejects.toThrow('Finish the active call');
        softphone.sessions.clear();
    });
});
