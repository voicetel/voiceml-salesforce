import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceMLRtcSoftphone } from '../src/softphone/voiceml-rtc-softphone.js';
import { CALL_SID, CALLER_ID, CUSTOMER_NUMBER } from './helpers.js';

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
        this.sendDigits = vi.fn();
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
        };
        this.register = vi.fn(async () => {
            this.state = 'registered';
            this.identity = 'agent1';
            this.emit('registered');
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
        expect(call.sendDigits).toHaveBeenCalledWith('42#w');
        await softphone.end(result.sessionId);
        expect(call.disconnect).toHaveBeenCalledOnce();
        expect(ended).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'rtc-1', reason: 'ended' }));
        expect(softphone.hold).toBeUndefined();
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
});
