import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceMLRtcSoftphone } from '../src/softphone/voiceml-rtc-softphone.js';
import { DEVICE_ACTIVE_ELSEWHERE, TabLock } from '../src/softphone/tab-lock.js';
import { CALL_SID, CALLER_ID, CUSTOMER_NUMBER } from './helpers.js';

const realLocks = globalThis.navigator?.locks;
afterEach(() => vi.unstubAllGlobals());

class FakeEmitter {
    #listeners = new Map();

    on(event, listener) {
        const listeners = this.#listeners.get(event) || new Set();
        listeners.add(listener);
        this.#listeners.set(event, listeners);
        return () => listeners.delete(listener);
    }

    emit(event, ...args) {
        for (const listener of this.#listeners.get(event) || []) {
            listener(...args);
        }
    }
}

class FakeCall extends FakeEmitter {
    constructor({ status = 'connecting', parameters = {} } = {}) {
        super();
        this.statusValue = status;
        this.parameters = { ...parameters };
        this.customParameters = new Map();
        this.accept = vi.fn(() => undefined);
        this.reject = vi.fn(() => {
            this.statusValue = 'closed';
            this.emit('reject');
        });
        this.disconnect = vi.fn(() => {
            if (this.statusValue === 'closed') return;
            this.statusValue = 'closed';
            this.emit('disconnect', this);
        });
        this.mute = vi.fn();
        this.hold = vi.fn(async held => { this.held = held; });
        this.isOnHold = () => this.held;
        this.sendDigits = vi.fn();
        this.getLocalStream = vi.fn(() => ({ getVideoTracks: () => [{ kind: 'video' }] }));
        this.getRemoteStream = vi.fn(() => ({ getVideoTracks: () => [{ kind: 'video' }] }));
    }

    status() {
        return this.statusValue;
    }

    open(parameters = {}) {
        Object.assign(this.parameters, parameters);
        this.statusValue = 'open';
        this.emit('accept', this);
    }

    fail(error, local = false) {
        if (local) {
            // Official SDK order for local media/accept failures.
            this.statusValue = 'closed';
            this.emit('disconnect', this);
            this.emit('error', error);
            return;
        }
        this.emit('error', error);
        this.statusValue = 'closed';
        this.emit('disconnect', this);
    }
}

class FakeDevice extends FakeEmitter {
    static instances = [];

    constructor(token, options) {
        super();
        this.token = token;
        this.options = options;
        this.state = 'unregistered';
        this.identity = null;
        this.calls = [];
        this.audio = {
            digits: vi.fn(),
            isOutputSelectionSupported: true,
            speakerDevices: { set: vi.fn(async () => {}) },
            ringtoneDevices: { set: vi.fn(async () => {}) },
            outputDevice: null,
            inputDevice: null,
            setInputDevice: vi.fn(async (id) => { this.audio.inputDevice = { deviceId: id }; }),
            unsetInputDevice: vi.fn(async () => { this.audio.inputDevice = null; }),
            capabilities: { mediaSession: 'supported', microphoneActivity: 'supported' },
            hardwareControls: {
                setHandlers: vi.fn(() => ({ status: 'supported', actions: ['togglemicrophone', 'hangup'], unsupported: [] })),
                clear: vi.fn(),
                capabilities: { mediaSession: 'supported', microphoneActivity: 'supported' },
            },
            runDiagnostics: vi.fn(async () => ({ capabilities: {}, permission: { state: 'prompt' }, devices: {}, muted: false })),
            testMicrophone: vi.fn(async () => ({ status: 'completed', detected: true })),
            testOutput: vi.fn(async () => ({ status: 'completed', device: 'default' })),
        };
        this.capabilities = {
            hold: { supported: true },
            multiCall: { supported: true },
            callWaiting: { supported: true },
            swap: { supported: true },
            consult: { supported: true },
            cancelConsult: { supported: true },
            deviceHandoff: { supported: true },
        };
        this.messages = {
            isSupported: true,
            setHandler: vi.fn(),
            on: vi.fn((event, listener) => { if (event === 'receipt') this.receiptListener = listener; return () => {}; }),
            send: vi.fn(async (to, _text, options) => ({ id: options?.id || 'out-1', to })),
            markRead: vi.fn(),
        };
        this.meeting = {
            capabilities: vi.fn(() => ({ video: { status: 'supported' } })),
            startVideo: vi.fn(async () => ({ status: 'supported' })),
            stopVideo: vi.fn(async () => ({ status: 'supported' })),
        };
        this.connectAdditional = vi.fn(async () => {
            const call = new FakeCall();
            this.calls.push(call);
            this.additional = call;
            return { status: 'ok', value: call };
        });
        this.swapCall = vi.fn(async () => ({ status: 'ok' }));
        this.consult = vi.fn(async () => {
            const call = new FakeCall();
            this.calls.push(call);
            this.consulted = call;
            return { status: 'ok', value: call };
        });
        this.cancelConsult = vi.fn(async () => ({ status: 'ok' }));
        this.register = vi.fn(async () => {
            this.state = 'registered';
            this.identity = 'agent1';
            this.emit('registered');
        });
        this.unregister = vi.fn(async () => {
            this.state = 'unregistered';
            this.emit('unregistered');
        });
        this.destroy = vi.fn(() => {
            if (this.state === 'destroyed') return;
            for (const call of this.calls) {
                if (call.status() === 'pending') call.reject();
                else call.disconnect();
            }
            this.state = 'destroyed';
            this.emit('destroyed');
        });
        this.connect = vi.fn(async () => {
            const call = new FakeCall();
            this.calls.push(call);
            this.outgoing = call;
            return call;
        });
        this.updateToken = vi.fn((token) => { this.token = token; });
        this.updateOptions = vi.fn((options) => { Object.assign(this.options, options); });
        FakeDevice.instances.push(this);
    }

    incoming(call) {
        this.calls.push(call);
        this.emit('incoming', call);
    }
}

const initialIce = [{ urls: 'stun:stun.l.google.com:19302' }];
const refreshedIce = [{ urls: 'turn:turn.example.com:3478', username: 'user', credential: 'secret' }];

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

describe('official VoiceML RTC softphone adapter', () => {
    let tokenProvider;
    let softphone;
    let id;

    beforeEach(() => {
        // Node implements Web Locks; these tests construct many adapters for
        // one identity without stopping each, so the tab guard is disabled
        // here and covered separately below with the real implementation.
        vi.stubGlobal('navigator', { locks: undefined });
        FakeDevice.instances = [];
        id = 0;
        tokenProvider = vi.fn()
            .mockResolvedValueOnce({ token: 'token-1', identity: 'agent1', iceServers: initialIce })
            .mockResolvedValue({ token: 'token-2', identity: 'agent1', iceServers: refreshedIce });
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1', callerId: CALLER_ID },
            tokenProvider,
            deviceClass: FakeDevice,
            crypto: { randomUUID: () => `rtc-${++id}` },
        });
    });

    it('registers through the official Device with short-lived token and SDK audio controls', async () => {
        await softphone.start();
        const device = FakeDevice.instances[0];
        expect(tokenProvider).toHaveBeenCalledOnce();
        expect(device.token).toBe('token-1');
        expect(device.options).toMatchObject({
            appName: 'VoiceML Salesforce Connector',
            allowIncomingWhileBusy: true,
            codecPreferences: ['opus', 'pcmu'],
            sip: { iceServers: initialIce },
        });
        expect(device.options.appVersion).toBeTruthy();
        expect(device.register).toHaveBeenCalledOnce();
        expect(device.audio.digits).toHaveBeenCalledWith(false);
        expect(softphone.ready).toBe(true);
        expect(softphone.device).toBe(device);
    });

    it('requires an identity and destroys a device whose registration fails', async () => {
        await expect(new VoiceMLRtcSoftphone({ tokenProvider, deviceClass: FakeDevice }).start()).rejects.toThrow('identity');
        softphone.Device = class extends FakeDevice {
            register = vi.fn(async () => { throw new Error('registration refused'); });
        };
        await expect(softphone.start()).rejects.toThrow('registration refused');
        expect(FakeDevice.instances.at(-1).destroy).toHaveBeenCalledOnce();
        expect(softphone.ready).toBe(false);
        expect(softphone.device).toBeNull();
    });

    it('refuses a token issued for a different agent', async () => {
        tokenProvider.mockReset().mockResolvedValue({ token: 'token-2', identity: 'agent2' });
        await expect(softphone.start()).rejects.toThrow('different agent');
        expect(FakeDevice.instances).toHaveLength(0);
    });

    it('rejects and destroys a candidate that is unregistered when register resolves', async () => {
        class UnregisteredDevice extends FakeDevice {
            constructor(...args) {
                super(...args);
                this.register = vi.fn(async () => {
                    this.state = 'unregistered';
                    this.identity = 'agent1';
                    this.emit('unregistered');
                });
            }
        }
        softphone.Device = UnregisteredDevice;
        await expect(softphone.start()).rejects.toThrow('not registered');
        expect(FakeDevice.instances.at(-1).destroy).toHaveBeenCalled();
        expect(softphone.device).toBeNull();
        expect(softphone.ready).toBe(false);
    });

    it('uses the candidate token provider for expiry during registration', async () => {
        class ExpiringDevice extends FakeDevice {
            constructor(...args) {
                super(...args);
                this.register = vi.fn(async () => {
                    this.state = 'registered';
                    this.identity = 'agent1';
                    this.emit('tokenWillExpire', this);
                });
            }
        }
        const defaultProvider = vi.fn(async () => { throw new Error('wrong provider'); });
        const candidateProvider = vi.fn()
            .mockResolvedValueOnce({ token: 'candidate-1', identity: 'agent1' })
            .mockResolvedValueOnce({ token: 'candidate-2', identity: 'agent1' });
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider: defaultProvider,
            deviceClass: ExpiringDevice,
            crypto: { randomUUID: () => `rtc-${++id}` },
        });
        await expect(softphone.start({ identity: 'agent1' }, { tokenProvider: candidateProvider })).resolves.toBe(true);
        expect(candidateProvider).toHaveBeenCalledTimes(2);
        expect(defaultProvider).not.toHaveBeenCalled();
        expect(softphone.device.token).toBe('candidate-2');
        expect(softphone.device.updateToken).toHaveBeenCalledWith('candidate-2');
    });

    it('aborts candidate commit when its registration-time refresh fails', async () => {
        class ExpiringDevice extends FakeDevice {
            constructor(...args) {
                super(...args);
                this.register = vi.fn(async () => {
                    this.state = 'registered';
                    this.identity = 'agent1';
                    this.emit('tokenWillExpire', this);
                });
            }
        }
        const defaultProvider = vi.fn(async () => { throw new Error('wrong provider'); });
        const candidateProvider = vi.fn()
            .mockResolvedValueOnce({ token: 'candidate-1', identity: 'agent1' })
            .mockRejectedValueOnce(Object.assign(new Error('candidate expired'), { status: 401 }));
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider: defaultProvider,
            deviceClass: ExpiringDevice,
            crypto: { randomUUID: () => `rtc-${++id}` },
        });
        await expect(softphone.start({ identity: 'agent1' }, { tokenProvider: candidateProvider })).rejects.toThrow('candidate expired');
        expect(defaultProvider).not.toHaveBeenCalled();
        expect(FakeDevice.instances.at(-1).destroy).toHaveBeenCalled();
        expect(softphone.device).toBeNull();
        expect(softphone.ready).toBe(false);
    });

    it('rejects incoming calls until deferred activation completes', async () => {
        class ExpiringDevice extends FakeDevice {
            constructor(...args) {
                super(...args);
                this.register = vi.fn(async () => {
                    this.state = 'registered';
                    this.identity = 'agent1';
                    this.emit('tokenWillExpire', this);
                });
            }
        }
        const refresh = deferred();
        const candidateProvider = vi.fn()
            .mockResolvedValueOnce({ token: 'candidate-1', identity: 'agent1' })
            .mockReturnValueOnce(refresh.promise);
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider: candidateProvider,
            deviceClass: ExpiringDevice,
            crypto: { randomUUID: () => `rtc-${++id}` },
        });
        const starting = softphone.start({ identity: 'agent1' }, {
            tokenProvider: candidateProvider,
            deferActivation: true,
        });
        await vi.waitFor(() => expect(candidateProvider).toHaveBeenCalledTimes(2));
        const device = softphone.device;
        const early = new FakeCall({ status: 'pending', parameters: { CallSid: CALL_SID } });
        device.incoming(early);
        expect(early.reject).toHaveBeenCalledWith({ statusCode: 503 });
        expect(softphone.sessions.size).toBe(0);
        refresh.resolve({ token: 'candidate-2', identity: 'agent1' });
        await expect(starting).resolves.toBe(true);
        expect(softphone.ready).toBe(false);
        const beforeActivation = new FakeCall({ status: 'pending', parameters: { CallSid: CALL_SID } });
        device.incoming(beforeActivation);
        expect(beforeActivation.reject).toHaveBeenCalledWith({ statusCode: 503 });
        expect(softphone.sessions.size).toBe(0);

        expect(softphone.activate()).toBe(true);
        expect(softphone.ready).toBe(true);
        const incoming = vi.fn();
        softphone.on('incoming', incoming);
        device.incoming(new FakeCall({ status: 'pending', parameters: { CallSid: CALL_SID } }));
        expect(incoming).toHaveBeenCalledOnce();
        expect(softphone.sessions.size).toBe(1);
    });

    it('aborts registration-time refresh when updateToken queues an error', async () => {
        class ExpiringDevice extends FakeDevice {
            constructor(...args) {
                super(...args);
                this.register = vi.fn(async () => {
                    this.state = 'registered';
                    this.identity = 'agent1';
                    this.emit('tokenWillExpire', this);
                });
                this.updateToken = vi.fn(() => {
                    queueMicrotask(() => this.emit('error', Object.assign(new Error('token rejected'), { code: 20104 })));
                });
            }
        }
        const candidateProvider = vi.fn()
            .mockResolvedValueOnce({ token: 'candidate-1', identity: 'agent1' })
            .mockResolvedValueOnce({ token: 'candidate-2', identity: 'agent1' });
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider: candidateProvider,
            deviceClass: ExpiringDevice,
            crypto: { randomUUID: () => `rtc-${++id}` },
        });
        await expect(softphone.start({ identity: 'agent1' }, { tokenProvider: candidateProvider })).rejects.toThrow('token rejected');
        expect(FakeDevice.instances.at(-1).destroy).toHaveBeenCalled();
        expect(softphone.device).toBeNull();
        expect(softphone.ready).toBe(false);
    });

    it('does not resurrect a pending start after stop', async () => {
        const pending = deferred();
        tokenProvider.mockReset().mockReturnValue(pending.promise);
        const starting = softphone.start();
        await softphone.stop();
        pending.resolve({ token: 'late-token', identity: 'agent1' });
        await expect(starting).resolves.toBe(false);
        expect(FakeDevice.instances).toHaveLength(0);
        expect(softphone.device).toBeNull();
        expect(softphone.ready).toBe(false);
    });

    it('lets only the latest concurrent token acquisition create a Device', async () => {
        const first = deferred();
        const second = deferred();
        tokenProvider.mockReset()
            .mockReturnValueOnce(first.promise)
            .mockReturnValueOnce(second.promise);
        const firstStart = softphone.start();
        // Supersede while the first token is in flight.
        await vi.waitFor(() => expect(tokenProvider).toHaveBeenCalledOnce());
        const secondStart = softphone.start();
        second.resolve({ token: 'token-2', identity: 'agent1' });
        await expect(secondStart).resolves.toBe(true);
        first.resolve({ token: 'token-1', identity: 'agent1' });
        await expect(firstStart).resolves.toBe(false);
        expect(FakeDevice.instances).toHaveLength(1);
        expect(softphone.device.token).toBe('token-2');
    });

    it('destroys a superseded registration without destroying its replacement', async () => {
        class ControlledDevice extends FakeDevice {
            static pending = [];
            constructor(...args) {
                super(...args);
                this.registration = deferred();
                this.register = vi.fn(() => this.registration.promise);
                ControlledDevice.pending.push(this);
            }
        }
        softphone.Device = ControlledDevice;
        const firstStart = softphone.start();
        await vi.waitFor(() => expect(ControlledDevice.pending).toHaveLength(1));
        const first = ControlledDevice.pending[0];
        const secondStart = softphone.start();
        await vi.waitFor(() => expect(ControlledDevice.pending).toHaveLength(2));
        const second = ControlledDevice.pending[1];
        expect(first.destroy).toHaveBeenCalled();
        second.state = 'registered';
        second.identity = 'agent1';
        second.registration.resolve();
        await expect(secondStart).resolves.toBe(true);
        first.registration.resolve();
        await expect(firstStart).resolves.toBe(false);
        expect(softphone.device).toBe(second);
        expect(second.destroy).not.toHaveBeenCalled();
    });

    it('keeps the committed identity private when public configuration is overwritten', async () => {
        await softphone.start();
        const device = softphone.device;
        softphone.configuration = { identity: 'agent2' };
        await expect(softphone.start({ identity: 'agent2' })).rejects.toThrow('Log out');
        expect(softphone.identity).toBe('agent1');
        expect(softphone.device).toBe(device);
        expect(device.destroy).not.toHaveBeenCalled();
    });

    it('does not replace a registration for the same identity or over a live call', async () => {
        await softphone.start();
        await softphone.start({ identity: 'agent1', callerId: CALLER_ID, iceServers: refreshedIce });
        expect(FakeDevice.instances).toHaveLength(1);
        await softphone.dial({ destination: CUSTOMER_NUMBER, callerId: CALLER_ID, vendorCallKey: 'scv-1' });
        await expect(softphone.start({ identity: 'agent2' })).rejects.toThrow('Finish the active call');
        expect(FakeDevice.instances).toHaveLength(1);
    });

    it('does not destroy an active call when a duplicate login arrives during reconnection', async () => {
        await softphone.start();
        await softphone.dial({ destination: CUSTOMER_NUMBER });
        const device = softphone.device;
        device.state = 'unregistered';
        device.emit('unregistered');
        await softphone.start({ identity: 'agent1', callerId: CALLER_ID });
        expect(device.destroy).not.toHaveBeenCalled();
        expect(FakeDevice.instances).toHaveLength(1);
        expect(softphone.sessions.size).toBe(1);
        await expect(softphone.start({ identity: 'agent2' })).rejects.toThrow('Finish the active call');
    });

    it('dials with application params, real CallSid correlation and SDK call controls', async () => {
        await softphone.start();
        const identified = vi.fn();
        const connected = vi.fn();
        const ended = vi.fn();
        softphone.on('identified', identified);
        softphone.on('connected', connected);
        softphone.on('ended', ended);
        const result = await softphone.dial({
            destination: CUSTOMER_NUMBER,
            callerId: CALLER_ID,
            vendorCallKey: 'scv-1',
        });
        const device = softphone.device;
        const call = device.outgoing;
        expect(device.connect).toHaveBeenCalledWith({
            params: { To: CUSTOMER_NUMBER, From: CALLER_ID, VendorCallKey: 'scv-1' },
            rtcConfiguration: { iceServers: initialIce },
        });
        expect(result).toEqual({ sessionId: 'rtc-1', providerCallId: null });

        call.parameters.CallSid = CALL_SID;
        call.emit('ringing', false);
        expect(identified).toHaveBeenCalledWith({ sessionId: 'rtc-1', providerCallId: CALL_SID });
        call.open();
        call.open();
        expect(connected).toHaveBeenCalledOnce();
        expect(connected).toHaveBeenCalledWith({ sessionId: 'rtc-1', providerCallId: CALL_SID });

        await softphone.mute(result.sessionId, true);
        await softphone.sendDigits(result.sessionId, '42#w');
        expect(call.mute).toHaveBeenCalledWith(true);
        await expect(softphone.hold(result.sessionId, true)).resolves.toBe(true);
        await expect(softphone.hold(result.sessionId, false)).resolves.toBe(false);
        expect(call.hold.mock.calls).toEqual([[true], [false]]);
        expect(call.sendDigits).toHaveBeenCalledWith('42#w');
        await softphone.end(result.sessionId);
        expect(call.disconnect).toHaveBeenCalledOnce();
        expect(ended).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'rtc-1', reason: 'ended' }));
    });

    it('re-syncs provider CallSid and caller identity after a far-end transfer, including refusal and direct extension', async () => {
        await softphone.start();
        const reconnected = vi.fn();
        const connected = vi.fn();
        softphone.on('reconnected', reconnected);
        softphone.on('connected', connected);
        const call = new FakeCall({
            status: 'pending',
            parameters: { From: CUSTOMER_NUMBER, To: 'client:agent1', CallSid: CALL_SID },
        });
        softphone.device.incoming(call);
        const accepting = softphone.accept('rtc-1');
        call.open();
        await accepting;
        expect(connected).toHaveBeenCalledOnce();

        const nextSid = 'CA' + 'b'.repeat(32);
        call.emit('reconnecting', new Error('media interrupted'));
        call.parameters.CallSid = nextSid;
        call.parameters.From = 'client:carol';
        call.emit('reconnected');
        expect(reconnected).toHaveBeenLastCalledWith({
            sessionId: 'rtc-1',
            providerCallId: nextSid,
            from: 'client:carol',
        });

        // A refused target restores the previous dialog and its parameters.
        call.emit('reconnecting', new Error('target refused'));
        call.parameters.CallSid = CALL_SID;
        call.parameters.From = CUSTOMER_NUMBER;
        call.emit('reconnected');
        expect(reconnected).toHaveBeenLastCalledWith({
            sessionId: 'rtc-1',
            providerCallId: CALL_SID,
            from: CUSTOMER_NUMBER,
        });

        // A direct extension target carries no CallSid; the old one is gone.
        call.parameters.CallSid = undefined;
        call.parameters.From = '1002';
        call.emit('reconnected');
        expect(reconnected).toHaveBeenLastCalledWith({
            sessionId: 'rtc-1',
            providerCallId: null,
            from: '1002',
        });
        expect(connected).toHaveBeenCalledOnce();
        expect(call.status()).toBe('open');
    });

    it('marks an unanswered outbound failure as failed and preserves the SDK error', async () => {
        await softphone.start();
        const ended = vi.fn();
        const failure = vi.fn();
        softphone.on('ended', ended);
        softphone.on('error', failure);
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        const error = new Error('Busy Here');
        softphone.device.outgoing.fail(error);
        expect(failure).toHaveBeenCalledWith({ sessionId, error });
        await vi.waitFor(() => expect(ended).toHaveBeenCalledWith(expect.objectContaining({ sessionId, reason: 'failed', detail: 'Busy Here' })));
    });

    it('maps incoming Calls and resolves accept only when the SDK media is open', async () => {
        await softphone.start();
        const incoming = vi.fn();
        const connected = vi.fn();
        softphone.on('incoming', incoming);
        softphone.on('connected', connected);
        const call = new FakeCall({
            status: 'pending',
            parameters: { From: CUSTOMER_NUMBER, To: 'client:agent1', CallSid: CALL_SID },
        });
        softphone.device.incoming(call);
        expect(incoming).toHaveBeenCalledWith({
            sessionId: 'rtc-1',
            accountSid: null,
            from: CUSTOMER_NUMBER,
            to: 'client:agent1',
            providerCallId: CALL_SID,
            displayName: CUSTOMER_NUMBER,
        });

        let accepted = false;
        const accepting = softphone.accept('rtc-1').then(() => { accepted = true; });
        await Promise.resolve();
        expect(accepted).toBe(false);
        expect(call.accept).toHaveBeenCalledWith({ rtcConfiguration: { iceServers: initialIce } });
        call.open();
        await accepting;
        expect(accepted).toBe(true);
        expect(connected).toHaveBeenCalledOnce();
    });

    it('rejects a pending incoming call with the requested SDK status', async () => {
        await softphone.start();
        const call = new FakeCall({ status: 'pending', parameters: { From: CUSTOMER_NUMBER, CallSid: CALL_SID } });
        softphone.device.incoming(call);
        await softphone.decline('rtc-1', 486);
        expect(call.reject).toHaveBeenCalledWith({ statusCode: 486 });
        expect(softphone.sessions.size).toBe(0);
    });

    it('captures the SDK error emitted after disconnect when accept fails', async () => {
        await softphone.start();
        const call = new FakeCall({ status: 'pending', parameters: { CallSid: CALL_SID } });
        const ended = vi.fn();
        softphone.on('ended', ended);
        call.accept.mockImplementation(() => call.fail(new Error('microphone denied'), true));
        softphone.device.incoming(call);
        await expect(softphone.accept('rtc-1')).rejects.toThrow('microphone denied');
        expect(ended).toHaveBeenCalledWith(expect.objectContaining({ detail: 'microphone denied' }));
    });

    it('keeps the current token when a refresh returns another identity', async () => {
        await softphone.start();
        const device = softphone.device;
        const failure = vi.fn();
        softphone.on('error', failure);
        tokenProvider.mockResolvedValueOnce({ token: 'token-2', identity: 'agent2', iceServers: refreshedIce });
        device.emit('tokenWillExpire', device);
        await vi.waitFor(() => expect(failure).toHaveBeenCalledOnce());
        expect(failure.mock.calls[0][0].error.message).toContain('different agent');
        expect(device.updateToken).not.toHaveBeenCalled();
        expect(device.token).toBe('token-1');
        expect(softphone.iceServers).toBe(initialIce);
    });

    it('rejects a cross-account token refresh without replacing the current token', async () => {
        const accountSid = 'AC11111111111111111111111111111111';
        tokenProvider.mockReset().mockResolvedValue({ token: 'token-1', identity: 'agent1', accountSid });
        await softphone.start();
        const device = softphone.device;
        tokenProvider.mockResolvedValue({ token: 'token-2', identity: 'agent1', accountSid: 'AC22222222222222222222222222222222' });
        const errors = vi.fn();
        softphone.on('error', errors);
        device.emit('tokenWillExpire', device);
        await vi.waitFor(() => expect(errors).toHaveBeenCalled());
        expect(device.updateToken).not.toHaveBeenCalled();
        expect(device.token).toBe('token-1');
    });

    it('refreshes expiring tokens and uses new ICE servers on the next call', async () => {
        await softphone.start();
        const device = softphone.device;
        device.emit('tokenWillExpire', device);
        device.emit('tokenWillExpire', device);
        await vi.waitFor(() => expect(device.updateToken).toHaveBeenCalledWith('token-2'));
        expect(tokenProvider).toHaveBeenCalledTimes(2);
        expect(softphone.iceServers).toBe(refreshedIce);
        await softphone.dial({ destination: CUSTOMER_NUMBER });
        expect(device.connect).toHaveBeenLastCalledWith(expect.objectContaining({
            rtcConfiguration: { iceServers: refreshedIce },
        }));
        expect(FakeDevice.instances).toHaveLength(1);
    });

    it('derives token refresh lead from the actual expiry instead of looping inside the lead', async () => {
        let now = 1_000_000;
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider,
            deviceClass: FakeDevice,
            tokenRefreshMs: 120000,
            now: () => now,
        });
        tokenProvider.mockReset().mockResolvedValue({
            token: 'token-1',
            identity: 'agent1',
            expiresAt: new Date(now + 120000).toISOString(),
        });
        await softphone.start();
        const device = softphone.device;
        expect(device.options.tokenRefreshMs).toBe(60000);
        tokenProvider.mockResolvedValueOnce({
            token: 'token-2',
            identity: 'agent1',
            expiresAt: new Date(now + 60000).toISOString(),
        });
        device.emit('tokenWillExpire', device);
        await vi.waitFor(() => expect(device.updateToken).toHaveBeenCalledWith('token-2'));
        expect(device.options.tokenRefreshMs).toBe(30000);
        now += 1000;
    });

    it('retries transient token failures with bounded backoff', async () => {
        const timers = [];
        const setTimer = vi.fn((callback, milliseconds) => {
            const timer = { callback, milliseconds, unref: vi.fn() };
            timers.push(timer);
            return timer;
        });
        const clearTimer = vi.fn();
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider,
            deviceClass: FakeDevice,
            tokenRetryBaseMs: 100,
            tokenRetryMaxMs: 200,
            setTimer,
            clearTimer,
        });
        tokenProvider.mockReset()
            .mockResolvedValueOnce({ token: 'token-1', identity: 'agent1' })
            .mockRejectedValueOnce(new Error('temporary one'))
            .mockRejectedValueOnce(new Error('temporary two'))
            .mockResolvedValueOnce({ token: 'token-4', identity: 'agent1', iceServers: refreshedIce });
        await softphone.start();
        const device = softphone.device;
        const failure = vi.fn();
        softphone.on('error', failure);
        device.emit('tokenWillExpire', device);
        await vi.waitFor(() => expect(timers).toHaveLength(1));
        expect(timers[0].milliseconds).toBe(100);
        timers[0].callback();
        await vi.waitFor(() => expect(timers).toHaveLength(2));
        expect(timers[1].milliseconds).toBe(200);
        timers[1].callback();
        await vi.waitFor(() => expect(device.updateToken).toHaveBeenCalledWith('token-4'));
        expect(tokenProvider).toHaveBeenCalledTimes(4);
        expect(failure).toHaveBeenCalledTimes(2);
        expect(softphone.iceServers).toBe(refreshedIce);
    });

    it('does not retry a permanent token authentication failure', async () => {
        const setTimer = vi.fn();
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider,
            deviceClass: FakeDevice,
            setTimer,
        });
        tokenProvider.mockReset()
            .mockResolvedValueOnce({ token: 'token-1', identity: 'agent1' })
            .mockRejectedValueOnce(Object.assign(new Error('session expired'), { status: 401 }));
        await softphone.start();
        const failure = vi.fn();
        softphone.on('error', failure);
        softphone.device.emit('tokenWillExpire', softphone.device);
        await vi.waitFor(() => expect(failure).toHaveBeenCalledOnce());
        expect(setTimer).not.toHaveBeenCalled();
        expect(tokenProvider).toHaveBeenCalledTimes(2);
        softphone.device.emit('tokenWillExpire', softphone.device);
        await Promise.resolve();
        expect(tokenProvider).toHaveBeenCalledTimes(2);
    });

    it('cancels and latches retry after a permanent Device authentication error', async () => {
        const timers = [];
        const clearTimer = vi.fn();
        const setTimer = vi.fn((callback) => {
            const timer = { callback, unref: vi.fn() };
            timers.push(timer);
            return timer;
        });
        softphone = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1' },
            tokenProvider,
            deviceClass: FakeDevice,
            tokenRetryBaseMs: 100,
            setTimer,
            clearTimer,
        });
        tokenProvider.mockReset()
            .mockResolvedValueOnce({ token: 'token-1', identity: 'agent1' })
            .mockRejectedValueOnce(new Error('temporary'))
            .mockResolvedValueOnce({ token: 'retry-token', identity: 'agent1' });
        await softphone.start();
        const device = softphone.device;
        device.emit('tokenWillExpire', device);
        await vi.waitFor(() => expect(timers).toHaveLength(1));
        device.emit('error', Object.assign(new Error('invalid token'), { code: 20101 }));
        expect(clearTimer).toHaveBeenCalledWith(timers[0]);
        timers[0].callback();
        await Promise.resolve();
        device.emit('tokenWillExpire', device);
        await Promise.resolve();
        expect(tokenProvider).toHaveBeenCalledTimes(2);
        expect(device.updateToken).not.toHaveBeenCalled();
    });

    it('follows SDK registration loss and recovery without a connector health stack', async () => {
        await softphone.start();
        const unregistered = vi.fn();
        const registered = vi.fn();
        softphone.on('unregistered', unregistered);
        softphone.on('registered', registered);
        softphone.device.state = 'unregistered';
        softphone.device.emit('unregistered');
        expect(softphone.ready).toBe(false);
        expect(unregistered).toHaveBeenCalledOnce();
        softphone.device.state = 'registered';
        softphone.device.emit('registered');
        expect(softphone.ready).toBe(true);
        expect(registered).toHaveBeenCalledOnce();
    });

    it('uses SDK speaker selection and defers microphone acquisition until a call', async () => {
        await softphone.start();
        const { audio } = softphone.device;
        await softphone.setSpeakerDevice('speaker-1');
        expect(audio.speakerDevices.set).toHaveBeenCalledWith('speaker-1');
        expect(audio.ringtoneDevices.set).toHaveBeenCalledWith('speaker-1');
        await softphone.setMicrophoneDevice('mic-1');
        expect(audio.setInputDevice).not.toHaveBeenCalled();
        expect(await softphone.getMicrophoneDevice()).toBe('mic-1');
        await softphone.dial({ destination: CUSTOMER_NUMBER });
        expect(softphone.device.connect).toHaveBeenCalledWith(expect.objectContaining({
            rtcConstraints: { audio: { deviceId: { exact: 'mic-1' } }, video: false },
        }));
        await softphone.setMicrophoneDevice('');
        expect(await softphone.getMicrophoneDevice()).toBe('');
        expect(audio.unsetInputDevice).not.toHaveBeenCalled();
    });

    it('destroys the SDK device on stop and ends its calls once', async () => {
        await softphone.start();
        const ended = vi.fn();
        softphone.on('ended', ended);
        await softphone.dial({ destination: CUSTOMER_NUMBER });
        const device = softphone.device;
        await softphone.stop();
        expect(device.destroy).toHaveBeenCalledOnce();
        expect(ended).toHaveBeenCalledOnce();
        expect(softphone.ready).toBe(false);
        expect(softphone.device).toBeNull();
        expect(softphone.sessions.size).toBe(0);
    });

    it('passes the server-fixed SIP domain and edge to the Device and arms close protection', async () => {
        tokenProvider.mockReset().mockResolvedValue({
            token: 'token-1',
            identity: 'agent1',
            accountSid: 'AC11111111111111111111111111111111',
            sip: { domain: 'tenant.example.com', server: 'wss://edge.example.com:8443' },
            iceServers: initialIce,
        });
        await softphone.start();
        expect(softphone.device.options).toMatchObject({
            closeProtection: true,
            sip: { iceServers: initialIce, domain: 'tenant.example.com', server: 'wss://edge.example.com:8443' },
        });
        expect(softphone.accountSid).toBe('AC11111111111111111111111111111111');
    });

    it('ignores a SIP server that is not wss:// and leaves the domain to the SDK when none is fixed', async () => {
        tokenProvider.mockReset().mockResolvedValue({ token: 'token-1', identity: 'agent1', sip: { server: 'ws://edge.example.com' } });
        await softphone.start();
        expect(softphone.device.options.sip).toBeUndefined();
    });

    it('refuses an incoming call for another VoiceML account and passes its own account on', async () => {
        tokenProvider.mockReset().mockResolvedValue({ token: 'token-1', identity: 'agent1', accountSid: 'AC11111111111111111111111111111111' });
        await softphone.start();
        const incoming = vi.fn();
        const errors = vi.fn();
        softphone.on('incoming', incoming);
        softphone.on('error', errors);

        const foreign = new FakeCall({ status: 'pending', parameters: { From: CUSTOMER_NUMBER, CallSid: CALL_SID, AccountSid: 'AC22222222222222222222222222222222' } });
        softphone.device.incoming(foreign);
        expect(foreign.reject).toHaveBeenCalledWith({ statusCode: 603 });
        expect(incoming).not.toHaveBeenCalled();
        expect(errors.mock.calls[0][0].error.code).toBe('ACCOUNT_MISMATCH');
        expect(softphone.sessions.size).toBe(0);

        const own = new FakeCall({ status: 'pending', parameters: { From: CUSTOMER_NUMBER, CallSid: CALL_SID, AccountSid: 'ac11111111111111111111111111111111' } });
        softphone.device.incoming(own);
        expect(own.reject).not.toHaveBeenCalled();
        expect(incoming.mock.calls[0][0].accountSid).toBe('ac11111111111111111111111111111111');
    });

    it('adds a second call, swaps, consults and cancels through the SDK controls', async () => {
        await softphone.start();
        const first = await softphone.dial({ destination: CUSTOMER_NUMBER });
        softphone.device.outgoing.open();
        const second = await softphone.dial({ destination: CUSTOMER_NUMBER, additional: true });
        expect(softphone.device.connect).toHaveBeenCalledOnce();
        expect(softphone.device.connectAdditional).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ To: CUSTOMER_NUMBER }) }));
        const states = [];
        softphone.on('call-state', (event) => states.push(event.states));
        await softphone.swap(second.sessionId);
        expect(softphone.device.swapCall).toHaveBeenCalledWith(softphone.device.additional);
        expect(states.at(-1)).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: second.sessionId })]));
        const consult = await softphone.consult(first.sessionId, { destination: '+18025550199' });
        expect(softphone.device.consult).toHaveBeenCalledWith(softphone.device.outgoing, expect.objectContaining({ params: expect.objectContaining({ To: '+18025550199' }) }));
        expect(consult.sessionId).toBeTruthy();
        await softphone.cancelConsult(consult.sessionId);
        expect(softphone.device.cancelConsult).toHaveBeenCalledWith(softphone.device.consulted);
    });

    it('hands off to a registered same-agent Device and keeps one call identity', async () => {
        await softphone.start();
        const source = softphone.device;
        const connected = vi.fn();
        const reconnected = vi.fn();
        const ended = vi.fn();
        softphone.on('connected', connected);
        softphone.on('reconnected', reconnected);
        softphone.on('ended', ended);
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        const sourceCall = source.outgoing;
        sourceCall.parameters.CallSid = CALL_SID;
        sourceCall.parameters.From = CUSTOMER_NUMBER;
        sourceCall.open();
        const nextSid = `CA${'b'.repeat(32)}`;
        const textHandler = vi.fn();
        softphone.textMessageHandler = textHandler;
        let target;
        source.handoffCall = vi.fn(async (call, candidate) => {
            expect(call).toBe(sourceCall);
            target = candidate;
            const handed = new FakeCall({ status: 'open', parameters: { CallSid: nextSid, From: CUSTOMER_NUMBER } });
            candidate.calls.push(handed);
            candidate.handed = handed;
            return { status: 'ok', value: handed };
        });

        const result = await softphone.handoffDevice(sessionId);
        expect(result).toEqual({ sessionId, providerCallId: nextSid });
        expect(target).toBe(FakeDevice.instances[1]);
        expect(target.state).toBe('registered');
        expect(target.register).toHaveBeenCalledOnce();
        expect(source.unregister).toHaveBeenCalledOnce();
        expect(source.state).toBe('unregistered');
        expect(softphone.device).toBe(target);
        expect(target.messages.setHandler).toHaveBeenCalledOnce();
        const targetTextHandler = target.messages.setHandler.mock.calls[0][0];
        targetTextHandler({ id: 'in-1' });
        expect(textHandler).toHaveBeenCalledWith({ id: 'in-1' });
        const receipt = vi.fn();
        softphone.on('text-receipt', receipt);
        target.receiptListener({ id: 'out-1', status: 'delivered' });
        expect(receipt).toHaveBeenCalledWith({ id: 'out-1', status: 'delivered' });
        expect(reconnected).toHaveBeenCalledWith({ sessionId, providerCallId: nextSid, from: CUSTOMER_NUMBER });
        expect(connected).toHaveBeenCalledOnce();
        expect(JSON.stringify(result)).not.toMatch(/token|connectToken/i);

        // The old isolated dialog can close without ending the Salesforce call.
        sourceCall.disconnect();
        await Promise.resolve();
        expect(ended).not.toHaveBeenCalled();
        expect(source.destroy).toHaveBeenCalled();
        await softphone.hold(sessionId, true);
        expect(target.handed.hold).toHaveBeenCalledWith(true);

        // The committed target refreshes its token without another registration.
        tokenProvider.mockResolvedValueOnce({ token: 'token-3', identity: 'agent1' });
        target.emit('tokenWillExpire', target);
        await vi.waitFor(() => expect(target.updateToken).toHaveBeenCalledWith('token-3'));
        expect(target.register).toHaveBeenCalledOnce();

        target.handed.disconnect();
        await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
        expect(target.destroy).not.toHaveBeenCalled();
        await softphone.stop();
        expect(target.destroy).toHaveBeenCalled();
    });

    it('uses the new registered Device for a repeated handoff', async () => {
        await softphone.start();
        const first = softphone.device;
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        first.outgoing.parameters.CallSid = CALL_SID;
        first.outgoing.open();
        const secondSid = `CA${'b'.repeat(32)}`;
        first.handoffCall = vi.fn(async (call, target) => {
            const handed = new FakeCall({ status: 'open', parameters: { CallSid: secondSid, From: CUSTOMER_NUMBER } });
            target.calls.push(handed);
            target.handed = handed;
            return { status: 'ok', value: handed };
        });
        await softphone.handoffDevice(sessionId);
        const second = softphone.device;
        expect(second).not.toBe(first);
        expect(second.state).toBe('registered');
        const secondCall = second.handed;
        const thirdSid = `CA${'c'.repeat(32)}`;
        second.handoffCall = vi.fn(async (call, target) => {
            expect(call).toBe(secondCall);
            const handed = new FakeCall({ status: 'open', parameters: { CallSid: thirdSid, From: CUSTOMER_NUMBER } });
            target.calls.push(handed);
            target.handed = handed;
            return { status: 'ok', value: handed };
        });

        const result = await softphone.handoffDevice(sessionId);
        const third = softphone.device;
        expect(third).not.toBe(second);
        expect(third.state).toBe('registered');
        expect(second.state).toBe('unregistered');
        expect(result).toEqual({ sessionId, providerCallId: thirdSid });
        await softphone.hold(sessionId, true);
        expect(third.handed.hold).toHaveBeenCalledWith(true);
        await softphone.stop();
    });

    it('refuses handoff while the source Device owns another call', async () => {
        await softphone.start();
        const source = softphone.device;
        const first = await softphone.dial({ destination: CUSTOMER_NUMBER });
        source.outgoing.open();
        await softphone.dial({ destination: CUSTOMER_NUMBER, additional: true });
        source.additional.open();
        source.handoffCall = vi.fn();
        const deviceCount = FakeDevice.instances.length;
        await expect(softphone.handoffDevice(first.sessionId)).rejects.toMatchObject({ code: 'CONTROL_UNSUPPORTED' });
        expect(source.unregister).not.toHaveBeenCalled();
        expect(FakeDevice.instances).toHaveLength(deviceCount);
        expect(source.outgoing.status()).toBe('open');
        expect(source.additional.status()).toBe('open');
        await softphone.stop();
    });

    it('rejects incoming calls while a handoff is pending', async () => {
        await softphone.start();
        const source = softphone.device;
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        source.outgoing.open();
        const targetCredential = deferred();
        tokenProvider.mockReturnValueOnce(targetCredential.promise);
        source.handoffCall = vi.fn(async () => { throw new Error('stop handoff'); });
        const handoff = softphone.handoffDevice(sessionId);
        await vi.waitFor(() => expect(tokenProvider).toHaveBeenCalledTimes(2));
        const incoming = new FakeCall({ status: 'pending', parameters: { CallSid: CALL_SID } });
        source.incoming(incoming);
        expect(incoming.reject).toHaveBeenCalledWith({ statusCode: 503 });
        expect(softphone.sessions.size).toBe(1);
        targetCredential.resolve({ token: 'token-2', identity: 'agent1' });
        await expect(handoff).rejects.toThrow('stop handoff');
        await softphone.stop();
    });

    it('gates handoff instead of dropping a selected microphone', async () => {
        await softphone.start();
        const source = softphone.device;
        softphone.microphoneDeviceId = 'mic-1';
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        source.outgoing.open();
        source.handoffCall = vi.fn();
        const deviceCount = FakeDevice.instances.length;
        const tokenCount = tokenProvider.mock.calls.length;
        await expect(softphone.handoffDevice(sessionId)).rejects.toMatchObject({ code: 'CONTROL_UNSUPPORTED' });
        expect(FakeDevice.instances).toHaveLength(deviceCount);
        expect(tokenProvider).toHaveBeenCalledTimes(tokenCount);
        expect(source.unregister).not.toHaveBeenCalled();
        await softphone.stop();
    });

    it('finishes an in-flight target token refresh before committing handoff', async () => {
        await softphone.start();
        const source = softphone.device;
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        source.outgoing.parameters.CallSid = CALL_SID;
        source.outgoing.open();
        const refresh = deferred();
        const handoffIce = [{ urls: 'stun:stun.example.com:3478' }];
        let target;
        tokenProvider.mockResolvedValueOnce({ token: 'token-2', identity: 'agent1' });
        tokenProvider.mockReturnValueOnce(refresh.promise);
        source.handoffCall = vi.fn(async (call, candidate) => {
            target = candidate;
            candidate.emit('tokenWillExpire', candidate);
            const handed = new FakeCall({ status: 'open', parameters: { CallSid: CALL_SID } });
            candidate.calls.push(handed);
            candidate.handed = handed;
            return { status: 'ok', value: handed };
        });

        const handoff = softphone.handoffDevice(sessionId);
        await vi.waitFor(() => expect(tokenProvider).toHaveBeenCalledTimes(3));
        expect(target.updateToken).not.toHaveBeenCalled();
        refresh.resolve({ token: 'token-3', identity: 'agent1', iceServers: handoffIce });
        await handoff;
        expect(target.updateToken).toHaveBeenCalledWith('token-3');
        expect(target.options.sip.iceServers).toEqual(initialIce);
        expect(softphone.iceServers).toEqual(handoffIce);
        expect(softphone.device).toBe(target);
        await softphone.stop();
    });

    it('keeps the handed-off call when target registration drops during takeover', async () => {
        await softphone.start();
        const source = softphone.device;
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        source.outgoing.open();
        const unregistered = vi.fn();
        softphone.on('unregistered', unregistered);
        let target;
        source.handoffCall = vi.fn(async (call, candidate) => {
            target = candidate;
            candidate.state = 'unregistered';
            const handed = new FakeCall({ status: 'open', parameters: { CallSid: CALL_SID } });
            candidate.calls.push(handed);
            candidate.handed = handed;
            return { status: 'ok', value: handed };
        });

        await expect(softphone.handoffDevice(sessionId)).resolves.toMatchObject({ sessionId });
        expect(softphone.device).toBe(target);
        expect(softphone.ready).toBe(false);
        expect(target.destroy).not.toHaveBeenCalled();
        expect(unregistered).toHaveBeenCalledWith({ reason: 'registration-lost' });
        target.state = 'registered';
        target.emit('registered');
        expect(softphone.ready).toBe(true);
        await softphone.stop();
    });

    it('refuses an unsupported handoff without minting a target credential', async () => {
        await softphone.start();
        const source = softphone.device;
        source.capabilities.deviceHandoff = { supported: false, reason: 'not available' };
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        source.outgoing.open();
        const deviceCount = FakeDevice.instances.length;
        const tokenCount = tokenProvider.mock.calls.length;
        await expect(softphone.handoffDevice(sessionId)).rejects.toMatchObject({ code: 'CONTROL_UNSUPPORTED' });
        expect(FakeDevice.instances).toHaveLength(deviceCount);
        expect(tokenProvider).toHaveBeenCalledTimes(tokenCount);
    });

    it('restores the source call when the target handoff fails', async () => {
        await softphone.start();
        const source = softphone.device;
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        const sourceCall = source.outgoing;
        sourceCall.open();
        const registered = vi.fn();
        softphone.on('registered', registered);
        source.handoffCall = vi.fn(async () => { throw new Error('target refused'); });
        await expect(softphone.handoffDevice(sessionId)).rejects.toThrow('target refused');
        expect(registered).toHaveBeenCalledOnce();
        expect(FakeDevice.instances[1].destroy).toHaveBeenCalled();
        await softphone.hold(sessionId, false);
        expect(sourceCall.hold).toHaveBeenCalledWith(false);
        expect(source.state).toBe('registered');
    });

    it('rejects a handoff token for another account without creating a Device', async () => {
        const accountSid = 'AC11111111111111111111111111111111';
        tokenProvider.mockReset().mockResolvedValue({ token: 'token-1', identity: 'agent1', accountSid });
        await softphone.start();
        const source = softphone.device;
        source.handoffCall = vi.fn();
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        source.outgoing.open();
        tokenProvider.mockResolvedValue({ token: 'token-2', identity: 'agent1', accountSid: 'AC22222222222222222222222222222222' });
        const deviceCount = FakeDevice.instances.length;
        await expect(softphone.handoffDevice(sessionId)).rejects.toThrow('different VoiceML account');
        expect(FakeDevice.instances).toHaveLength(deviceCount);
        expect(source.state).toBe('registered');
    });

    it('answers a waiting call through answerWaiting when another call is active', async () => {
        await softphone.start();
        await softphone.dial({ destination: CUSTOMER_NUMBER });
        softphone.device.outgoing.open();
        const waiting = new FakeCall({ status: 'pending', parameters: { From: '+18025550122', CallSid: CALL_SID } });
        softphone.device.incoming(waiting); // device incoming returns call, track as session via adapter event
        // The adapter tracks the pending call; find its session ID from the incoming event.
        const incoming = [];
        softphone.on('incoming', (event) => incoming.push(event));
        // Emit again through a fresh call and capture its ID.
        const second = new FakeCall({ status: 'pending', parameters: { From: '+18025550122', CallSid: CALL_SID } });
        softphone.device.incoming(second);
        const pendingEvent = incoming.at(-1);
        softphone.device.answerWaiting = vi.fn(async () => {
            second.open();
            return { status: 'ok', value: second };
        });
        await softphone.accept(pendingEvent.sessionId);
        expect(softphone.device.answerWaiting).toHaveBeenCalledWith(second, expect.any(Object));
    });

    it('keeps Device handoff disabled in public RTC capabilities', async () => {
        await softphone.start();
        expect(softphone.capabilities.deviceHandoff).toBe(true);
        const capabilities = await softphone.getRtcCapabilities();
        expect(capabilities.deviceHandoff).toBe(false);
        expect(capabilities.reasons.deviceHandoff).toContain('Live Salesforce/VoiceML verification');
    });

    it('exposes diagnostics, video/media and hardware control lifecycle', async () => {
        await softphone.start();
        const hardware = softphone.device.audio.hardwareControls;
        expect(hardware.setHandlers).toHaveBeenCalledOnce();
        const handlers = hardware.setHandlers.mock.calls[0][0];
        const muted = vi.fn();
        const hungUp = vi.fn();
        softphone.on('hardware-mute', muted);
        softphone.on('hardware-hangup', hungUp);
        handlers.onToggleMute(true);
        handlers.onHangUp();
        expect(muted).toHaveBeenCalledWith({ muted: true });
        expect(hungUp).toHaveBeenCalledOnce();
        await expect(softphone.getAudioDiagnostics({ testOutput: true })).resolves.toMatchObject({ permission: { state: 'prompt' } });
        await expect(softphone.testMicrophone()).resolves.toMatchObject({ status: 'completed' });
        await expect(softphone.testOutput()).resolves.toMatchObject({ status: 'completed' });
        const { sessionId } = await softphone.dial({ destination: CUSTOMER_NUMBER });
        await expect(softphone.startVideo(sessionId)).resolves.toEqual({ status: 'supported' });
        await expect(softphone.stopVideo(sessionId)).resolves.toEqual({ status: 'supported' });
        expect(softphone.getMedia(sessionId).videoTracks).toBe(1);
        await softphone.stop();
        expect(hardware.clear).toHaveBeenCalled();
    });

    it('registers the RTC text handler before registration, sends texts and emits receipts', async () => {
        const textMessageHandler = vi.fn(async () => {});
        const extended = new VoiceMLRtcSoftphone({
            configuration: { identity: 'agent1', callerId: CALLER_ID },
            tokenProvider,
            deviceClass: FakeDevice,
            crypto: { randomUUID: () => `rtc-${++id}` },
            textMessageHandler,
        });
        const receipt = vi.fn();
        extended.on('text-receipt', receipt);
        await extended.start();
        expect(extended.device.messages.setHandler).toHaveBeenCalledOnce();
        const registeredHandler = extended.device.messages.setHandler.mock.calls[0][0];
        await registeredHandler({ id: 'in-1', from: 'sip:agent', text: 'Hello' });
        expect(textMessageHandler).toHaveBeenCalledWith({ id: 'in-1', from: 'sip:agent', text: 'Hello' });
        extended.device.receiptListener({ id: 'out-1', status: 'delivered' });
        expect(receipt).toHaveBeenCalledWith({ id: 'out-1', status: 'delivered' });
        await expect(extended.sendText('+18025550191', 'Reply', { id: 'out-1' })).resolves.toEqual({ id: 'out-1', to: '+18025550191' });
        await extended.markTextRead({ id: 'in-1', from: 'sip:agent', wantsReadReceipt: true });
        expect(extended.device.messages.markRead).toHaveBeenCalled();
        await extended.stop();
    });

    describe('one Device per identity across tabs', () => {
        // Node implements the Web Locks API; each test uses its own identity.
        const locks = realLocks;
        let identity;
        const make = () => new VoiceMLRtcSoftphone({
            configuration: { identity },
            tokenProvider: vi.fn(async () => ({ token: 'token', identity })),
            deviceClass: FakeDevice,
            crypto: { randomUUID: () => `rtc-${++id}` },
            tabLock: new TabLock({ locks }),
        });

        beforeEach(() => {
            identity = `agent_lock_${Math.random().toString(36).slice(2)}`;
        });

        it.skipIf(!locks)('blocks a second tab without minting a token, then lets it take over', async () => {
            const first = make();
            const second = make();
            await first.start();
            const blocked = vi.fn();
            second.on('blocked', blocked);
            await expect(second.start()).rejects.toMatchObject({ code: DEVICE_ACTIVE_ELSEWHERE });
            expect(second.tokenProvider).not.toHaveBeenCalled();
            expect(second.blockedElsewhere).toBe(true);
            expect(blocked).toHaveBeenCalledWith({ identity });

            let free = false;
            const waiting = second.waitForDeviceAvailable(identity).then(() => { free = true; });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(free).toBe(false);
            await first.stop();
            await waiting;
            await expect(second.start()).resolves.toBe(true);
            expect(second.blockedElsewhere).toBe(false);
            await second.stop();
        });

        it.skipIf(!locks)('keeps the lock across a superseded start in the same tab and frees it on a failed start', async () => {
            const tab = make();
            const token = deferred();
            tab.tokenProvider.mockReturnValueOnce(token.promise);
            const superseded = tab.start();
            await vi.waitFor(() => expect(tab.tokenProvider).toHaveBeenCalledOnce());
            const latest = tab.start();
            token.resolve({ token: 'stale', identity });
            await expect(superseded).resolves.toBe(false);
            await expect(latest).resolves.toBe(true);
            await tab.stop();

            const failing = make();
            failing.tokenProvider.mockRejectedValueOnce(new Error('connector down'));
            await expect(failing.start()).rejects.toThrow('connector down');
            const other = make();
            await expect(other.start()).resolves.toBe(true);
            await other.stop();
        });

        it.skipIf(!locks)('releases the lock when the SDK destroys the Device', async () => {
            const first = make();
            await first.start();
            first.device.destroy();
            const second = make();
            await expect(second.start()).resolves.toBe(true);
            await second.stop();
        });
    });
});
