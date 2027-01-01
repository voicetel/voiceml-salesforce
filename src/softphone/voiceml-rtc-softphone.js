import { Device, ErrorCode } from '@voicetel.com/voiceml-rtc';
import { EventEmitter } from '../events.js';
import { CONNECTOR_VERSION } from '../version.js';
import { deviceActiveElsewhereError, lockNameFor, TabLock } from './tab-lock.js';

const PERMANENT_TOKEN_ERROR_CODES = new Set([
    ErrorCode.AccessTokenInvalidVoice,
    ErrorCode.AccessTokenExpiredVoice,
    ErrorCode.AuthenticationFailed,
    ErrorCode.AuthorizationTokenMissing,
    ErrorCode.Authorization,
    ErrorCode.AccessTokenSignatureValidationFailed,
    ErrorCode.NoValidAccount,
    ErrorCode.AccessTokenInvalid,
    ErrorCode.AccessTokenExpired,
    ErrorCode.AccessTokenExpirationTooLong,
]);

function refreshLead(credential, maximumLead, now) {
    const expiresAt = Date.parse(credential?.expiresAt || '');
    if (!Number.isFinite(expiresAt)) {
        return maximumLead;
    }
    const remaining = expiresAt - now;
    return remaining > 0 ? Math.max(0, Math.min(maximumLead, remaining / 2)) : 0;
}

function permanentTokenError(message) {
    const error = new Error(message);
    error.permanent = true;
    return error;
}

function validateCredential(credential, identity, refreshing = false) {
    if (!credential?.token) {
        throw permanentTokenError(`The connector did not return ${refreshing ? 'a refreshed ' : 'a '}VoiceML access token`);
    }
    if (credential.identity && credential.identity !== identity) {
        throw permanentTokenError(`The ${refreshing ? 'refreshed ' : ''}VoiceML access token belongs to a different agent`);
    }
}

function validateHandoffCredential(credential, identity, accountSid) {
    validateCredential(credential, identity, true);
    if (credential.identity !== identity) {
        throw permanentTokenError('The refreshed VoiceML access token belongs to a different agent');
    }
    if (accountSid && (!credential.accountSid || !sameAccount(credential.accountSid, accountSid))) {
        throw permanentTokenError('The refreshed VoiceML access token belongs to a different VoiceML account');
    }
}

function canRetryTokenError(error) {
    if (error?.permanent || PERMANENT_TOKEN_ERROR_CODES.has(error?.code)) {
        return false;
    }
    // Authentication/authorization and malformed-request failures need a new
    // login or configuration change. Timeouts, rate limits and network failures
    // are transient and get bounded exponential backoff.
    return !(Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status));
}

// The SIP registration target the backend fixed for this agent, if any. The
// SDK otherwise derives <account>.vml.voice.tel and its edge from the token.
function sipOptions(credential, iceServers) {
    const sip = {};
    if (iceServers?.length) sip.iceServers = iceServers;
    if (typeof credential?.sip?.domain === 'string' && credential.sip.domain) sip.domain = credential.sip.domain;
    if (typeof credential?.sip?.server === 'string' && /^wss:\/\//i.test(credential.sip.server)) sip.server = credential.sip.server;
    return Object.keys(sip).length > 0 ? { sip } : {};
}

function rtcDeviceOptions(credential, iceServers, { tokenRefreshMs, now, allowIncomingWhileBusy = true }) {
    return {
        appName: 'VoiceML Salesforce Connector',
        appVersion: CONNECTOR_VERSION,
        allowIncomingWhileBusy,
        codecPreferences: ['opus', 'pcmu'],
        logLevel: 'warn',
        tokenRefreshMs: refreshLead(credential, tokenRefreshMs, now()),
        // Warn before a reload or close drops a call in progress: the SDK cannot
        // carry browser media across a page load.
        closeProtection: true,
        ...sipOptions(credential, iceServers),
    };
}

function sameAccount(left, right) {
    return typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase();
}

function temporaryListener(device, event, listener) {
    const result = device.on(event, listener);
    return () => {
        if (typeof result === 'function') {
            result();
        } else {
            device.off?.(event, listener);
        }
    };
}

// This class only adapts the official VoiceML Device/Call API to the event and
// control contract used by the Salesforce connector. Registration, signalling,
// WebRTC, media recovery, DTMF transport and audio playback belong to the SDK.
export class VoiceMLRtcSoftphone extends EventEmitter {
    #device = null;
    #committedDevice = null;
    #activeDevice = null;
    #identity = null;
    #generation = 0;
    #pendingStarts = new Set();
    #iceServers = null;
    #tokenRefreshes = new WeakMap();
    #tokenRetries = new WeakMap();
    #deviceTokenProviders = new WeakMap();
    #tokenFailures = new WeakMap();
    #lock = null;
    #lockPending = null;
    #accountSid = null;
    #handoffDevices = new Map();
    #retiredDevices = new Set();
    #handoffTokenRefreshes = new WeakMap();
    #handoffIceServers = new WeakMap();

    constructor({
        configuration = null,
        tokenProvider,
        deviceClass = Device,
        crypto = globalThis.crypto,
        tokenRefreshMs = 60000,
        tokenRetryBaseMs = 1000,
        tokenRetryMaxMs = 30000,
        now = () => Date.now(),
        setTimer = (callback, milliseconds) => setTimeout(callback, milliseconds),
        clearTimer = (timer) => clearTimeout(timer),
        tabLock = new TabLock(),
        textMessageHandler = null,
    } = {}) {
        super();
        if (typeof tokenProvider !== 'function') {
            throw new Error('A VoiceML access-token provider is required');
        }
        this.configuration = configuration;
        this.tokenProvider = tokenProvider;
        this.textMessageHandler = textMessageHandler;
        this.Device = deviceClass;
        this.crypto = crypto;
        this.tokenRefreshMs = tokenRefreshMs;
        this.tokenRetryBaseMs = tokenRetryBaseMs;
        this.tokenRetryMaxMs = tokenRetryMaxMs;
        this.now = now;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.tabLock = tabLock;
        // True while another tab of this browser holds the agent's Device.
        this.blockedElsewhere = false;
        this.sessions = new Map();
        this.ready = false;
        this.microphoneDeviceId = configuration?.microphoneDeviceId || '';
        this.#iceServers = configuration?.iceServers?.length ? configuration.iceServers : null;
    }

    get device() {
        return this.#device;
    }

    get identity() {
        return this.#identity;
    }

    get registered() {
        return Boolean(this.#committedDevice && this.#committedDevice.state === 'registered');
    }

    activate() {
        const device = this.#committedDevice;
        if (!device || device.state !== 'registered') {
            return false;
        }
        if (this.#activeDevice === device && this.ready) {
            return true;
        }
        this.#activeDevice = device;
        this.ready = true;
        this.emit('registered', { identity: device.identity || this.#identity });
        return true;
    }

    get startPending() {
        return this.#pendingStarts.has(this.#generation);
    }

    get iceServers() {
        return this.#iceServers;
    }

    get capabilities() {
        const raw = this.#committedDevice?.capabilities || {};
        const supported = (name) => Boolean(raw[name]?.supported);
        return {
            hold: supported('hold'),
            multiCall: supported('multiCall'),
            callWaiting: supported('callWaiting'),
            swap: supported('swap'),
            consult: supported('consult'),
            cancelConsult: supported('cancelConsult'),
            deviceHandoff: supported('deviceHandoff'),
            mediaHandoff: supported('mediaHandoff'),
            completeTransfer: supported('completeTransfer'),
            threeWay: supported('threeWay'),
            reasons: Object.fromEntries(Object.entries(raw).map(([name, value]) => [name, value?.reason || null])),
        };
    }

    get meetingCapabilities() {
        const meeting = this.#committedDevice?.meeting;
        if (!meeting?.capabilities) {
            return { video: { status: 'unsupported', reason: 'Meeting media is not available' } };
        }
        return meeting.capabilities();
    }

    // The account the committed Device's token was minted for.
    get accountSid() {
        return this.#accountSid;
    }

    // Resolves when no other tab holds this identity's Device any more.
    waitForDeviceAvailable(identity, options) {
        return this.tabLock.waitUntilFree(lockNameFor(identity), options);
    }

    // The tab lock belongs to the adapter, not to one start(): a start that a
    // newer one supersedes for the same identity hands the lock on instead of
    // releasing it under the newer start's feet.
    #holdLock(name) {
        if (this.#lock?.name === name) {
            return Promise.resolve(true);
        }
        if (this.#lockPending?.name === name) {
            return this.#lockPending.promise;
        }
        this.#releaseLock();
        const promise = this.tabLock.acquire(name).then((release) => {
            if (this.#lockPending?.promise !== promise) {
                // Released or replaced while it was being acquired.
                release?.();
                return false;
            }
            this.#lockPending = null;
            if (!release) {
                return false;
            }
            this.#lock = { name, release };
            return true;
        });
        this.#lockPending = { name, promise };
        return promise;
    }

    #releaseLock() {
        const lock = this.#lock;
        this.#lock = null;
        this.#lockPending = null;
        lock?.release();
    }

    async start(configuration = this.configuration, { tokenProvider = this.tokenProvider, deferActivation = false } = {}) {
        if (!configuration?.identity) {
            throw new Error('A VoiceML identity is required');
        }
        if (this.#handoffInProgress()) {
            throw new Error('Wait for Device handoff to finish before restarting the softphone');
        }

        // A committed identity is kept privately so overwriting the public
        // configuration cannot bypass the active-call/account-switch guard.
        if (this.#committedDevice) {
            if (this.#identity !== configuration.identity) {
                if (this.sessions.size > 0) {
                    throw new Error('Finish the active call before signing in with a different VoiceML identity');
                }
                throw new Error('Log out before signing in with a different VoiceML identity');
            }
            if (this.ready || this.sessions.size > 0) {
                // Duplicate initialization for the same session must not replace
                // the Device or cut off a call that is surviving reconnection.
                this.configuration = { ...configuration };
                this.updateIceServers(configuration.iceServers);
                return true;
            }
            throw new Error('VoiceML softphone is reconnecting; log out before restarting it');
        }

        const generation = ++this.#generation;
        this.#pendingStarts.add(generation);
        const pending = this.#device;
        this.#device = null;
        this.#activeDevice = null;
        this.#identity = null;
        this.ready = false;
        if (pending) {
            this.#clearTokenRetry(pending);
            this.#tokenRefreshes.delete(pending);
            this.#deviceTokenProviders.delete(pending);
            this.#tokenFailures.delete(pending);
            pending.destroy();
        }

        let committed = false;
        try {
            // Taken before a token is minted: a tab that cannot hold the
            // Device must not register a second one for the same identity.
            const held = await this.#holdLock(lockNameFor(configuration.identity));
            if (generation !== this.#generation) {
                return false;
            }
            if (!held) {
                this.blockedElsewhere = true;
                this.emit('blocked', { identity: configuration.identity });
                throw deviceActiveElsewhereError(configuration.identity);
            }
            this.blockedElsewhere = false;
            let iceServers = configuration.iceServers?.length ? configuration.iceServers : this.#iceServers;
            const credential = await tokenProvider();
            if (generation !== this.#generation) {
                return false;
            }
            validateCredential(credential, configuration.identity);
            if (credential.iceServers?.length) {
                iceServers = credential.iceServers;
            }

            const device = new this.Device(credential.token, rtcDeviceOptions(credential, iceServers, {
                tokenRefreshMs: this.tokenRefreshMs,
                now: this.now,
            }));
            if (generation !== this.#generation) {
                device.destroy();
                return false;
            }
            this.#deviceTokenProviders.set(device, tokenProvider);
            this.#device = device;
            // Register text and audio handlers before register() so queued work
            // and receipts continue through the same adapter after handoff.
            this.#configureDevice(device);

            const abandon = () => {
                const current = this.#device === device;
                const committed = this.#committedDevice === device;
                const active = this.#activeDevice === device;
                device.destroy();
                if (current) {
                    this.#device = null;
                }
                if (committed) {
                    this.#committedDevice = null;
                    this.#identity = null;
                }
                if (active) {
                    this.#activeDevice = null;
                }
                if (current || committed || active) {
                    this.ready = false;
                }
                this.#clearTokenRetry(device);
                this.#tokenRefreshes.delete(device);
                this.#deviceTokenProviders.delete(device);
                this.#tokenFailures.delete(device);
            };

            // Registration can fail through its promise and Device error event.
            // Temporary listeners prevent an unhandled error and reject calls or
            // expiry notices until this operation commits atomically.
            let expiryPending = false;
            const removeError = temporaryListener(device, 'error', () => {});
            const removeIncoming = temporaryListener(device, 'incoming', (call) => call.reject({ statusCode: 503 }));
            const removeExpiry = temporaryListener(device, 'tokenWillExpire', () => { expiryPending = true; });
            try {
                await device.register();
            } catch (error) {
                abandon();
                if (generation !== this.#generation) {
                    return false;
                }
                throw error;
            } finally {
                removeError();
                removeIncoming();
                removeExpiry();
            }

            if (generation !== this.#generation || this.#device !== device || device.state === 'destroyed') {
                abandon();
                return false;
            }
            if (device.state !== 'registered') {
                abandon();
                if (generation !== this.#generation) {
                    return false;
                }
                throw new Error('VoiceML Device is not registered after sign-in');
            }

            this.#committedDevice = device;
            this.#identity = configuration.identity;
            this.#accountSid = typeof credential.accountSid === 'string' ? credential.accountSid : null;
            this.configuration = {
                ...configuration,
                ...(iceServers?.length ? { iceServers } : {}),
            };
            this.#iceServers = iceServers?.length ? iceServers : null;
            this.ready = false;
            this.#bindDevice(device);

            if (expiryPending) {
                try {
                    const refreshed = await this.#refreshToken(device, { throwOnError: true });
                    if (!refreshed) {
                        abandon();
                        return false;
                    }
                } catch (error) {
                    abandon();
                    if (generation !== this.#generation) {
                        return false;
                    }
                    throw error;
                }
            }
            if (generation !== this.#generation || this.#committedDevice !== device) {
                abandon();
                return false;
            }
            if (!deferActivation && !this.activate()) {
                abandon();
                if (generation !== this.#generation) {
                    return false;
                }
                throw new Error('VoiceML Device lost registration during sign-in');
            }
            // Opt-in system/headset controls route through the adapter's call
            // state instead of reaching into the SDK's private Call fields.
            this.#setHardwareControls(device);
            committed = true;
            return true;
        } finally {
            this.#pendingStarts.delete(generation);
            // Only the newest start gives the lock back when it fails; a
            // superseded one leaves it to its successor (stop() releases it).
            if (!committed && generation === this.#generation) {
                this.#releaseLock();
            }
        }
    }

    #configureDevice(device) {
        if (device.messages?.isSupported) {
            if (this.textMessageHandler) {
                device.messages.setHandler((message) => this.textMessageHandler(message));
            }
            device.messages.on?.('receipt', (receipt) => this.emit('text-receipt', receipt));
        }
        device.audio?.digits(false);
    }

    #setHardwareControls(device) {
        try {
            device?.audio?.hardwareControls?.setHandlers?.({
                onToggleMute: (muted) => this.emit('hardware-mute', { muted }),
                onHangUp: () => this.emit('hardware-hangup'),
            });
        } catch {
            // Hardware controls are optional; audio calls still work.
        }
    }

    #bindDevice(device) {
        device.on('registered', () => {
            if (this.#committedDevice !== device || this.#handoffInProgress()) return;
            if (this.#activeDevice === device) {
                this.ready = true;
                this.emit('registered', { identity: device.identity || this.#identity });
            }
        });
        device.on('unregistered', () => {
            if (this.#committedDevice !== device || this.#handoffInProgress()) return;
            this.ready = false;
            if (this.#activeDevice === device) {
                this.emit('unregistered', { reason: 'registration-lost' });
            }
        });
        device.on('error', (error, call) => {
            if (this.#committedDevice !== device) return;
            const record = call ? [...this.sessions.values()].find((item) => item.call === call) : null;
            if (record?.handoffPending) {
                record.handoffSourceError ||= error;
                return;
            }
            if (!canRetryTokenError(error)) {
                this.#tokenFailures.set(device, error);
                this.#clearTokenRetry(device);
                this.#tokenRefreshes.delete(device);
            }
            // A handed-off source dialog is no longer a Salesforce call. Its
            // later errors must not be reported against the replacement Call.
            if (call && !record) return;
            this.emit('error', { sessionId: record?.sessionId, error });
        });
        device.on('incoming', (call) => {
            if (this.#handoffInProgress() || this.#activeDevice !== device || !this.ready) {
                call.reject({ statusCode: 503 });
                return;
            }
            const parameters = call.parameters || {};
            // VoiceML names the account of every leg it offers a client. A leg
            // for another account is refused before it reaches Salesforce.
            if (parameters.AccountSid && this.#accountSid && !sameAccount(parameters.AccountSid, this.#accountSid)) {
                call.reject({ statusCode: 603 });
                const error = new Error('Refused an incoming call for a different VoiceML account');
                error.code = 'ACCOUNT_MISMATCH';
                this.emit('error', { error });
                return;
            }
            const record = this.#trackCall(call, 'inbound', device);
            this.emit('incoming', {
                sessionId: record.sessionId,
                accountSid: parameters.AccountSid || null,
                from: parameters.From || 'Unknown caller',
                to: parameters.To || this.#identity,
                providerCallId: record.providerCallId,
                displayName: parameters.From || 'Unknown caller',
            });
        });
        device.on('tokenWillExpire', () => {
            if (this.#committedDevice === device && !this.#handoffInProgress()) {
                this.#refreshToken(device);
            }
        });
        device.on('destroyed', () => {
            if (this.#committedDevice !== device) return;
            this.#destroyHandoffTargets();
            try { device.audio?.hardwareControls?.clear?.(); } catch { /* ignore teardown */ }
            this.ready = false;
            this.#committedDevice = null;
            if (this.#device === device) {
                this.#device = null;
            }
            if (this.#activeDevice === device) {
                this.#activeDevice = null;
            }
            this.#identity = null;
            this.#accountSid = null;
            this.#releaseLock();
            this.#clearTokenRetry(device);
            this.#tokenRefreshes.delete(device);
            this.#deviceTokenProviders.delete(device);
            this.#tokenFailures.delete(device);
        });
    }

    #refreshToken(device, { throwOnError = false } = {}) {
        if (this.#committedDevice !== device || this.#tokenFailures.has(device) || this.#tokenRefreshes.has(device) || this.#tokenRetries.get(device)?.timer) {
            return Promise.resolve(false);
        }
        const generation = this.#generation;
        const tokenProvider = this.#deviceTokenProviders.get(device) || this.tokenProvider;
        let deviceError = null;
        const refresh = (async () => {
            const credential = await tokenProvider();
            if (generation !== this.#generation || this.#committedDevice !== device) {
                return false;
            }
            const failure = this.#tokenFailures.get(device);
            if (failure) {
                if (throwOnError) {
                    throw failure;
                }
                return false;
            }
            validateCredential(credential, this.#identity, true);
            if (this.#accountSid && (!credential.accountSid || !sameAccount(credential.accountSid, this.#accountSid))) {
                throw permanentTokenError('The refreshed VoiceML access token belongs to a different VoiceML account');
            }
            device.updateOptions?.({ tokenRefreshMs: refreshLead(credential, this.tokenRefreshMs, this.now()) });
            const removeErrorListener = throwOnError
                ? temporaryListener(device, 'error', (error) => { deviceError ||= error; })
                : null;
            try {
                device.updateToken(credential.token);
                if (throwOnError) {
                    // Device.updateToken reports local token failures by queueing
                    // an error event and returning normally. Flush that notification
                    // before a registration-time refresh can be called successful.
                    await new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
                    if (deviceError) {
                        throw deviceError;
                    }
                }
            } finally {
                removeErrorListener?.();
            }
            if (generation !== this.#generation || this.#committedDevice !== device) {
                return false;
            }
            const failureAfterUpdate = this.#tokenFailures.get(device);
            if (failureAfterUpdate) {
                if (throwOnError) {
                    throw failureAfterUpdate;
                }
                return false;
            }
            this.updateIceServers(credential.iceServers);
            this.#clearTokenRetry(device);
            return true;
        })();
        this.#tokenRefreshes.set(device, refresh);
        return refresh.catch((error) => {
            if (generation !== this.#generation || this.#committedDevice !== device) {
                return false;
            }
            const latched = this.#tokenFailures.get(device);
            if (latched) {
                this.#clearTokenRetry(device);
                if (throwOnError) {
                    throw latched;
                }
                return false;
            }
            if (deviceError !== error) {
                this.emit('error', { error });
            }
            if (throwOnError) {
                if (!canRetryTokenError(error)) {
                    this.#tokenFailures.set(device, error);
                }
                this.#clearTokenRetry(device);
                throw error;
            }
            if (!canRetryTokenError(error)) {
                this.#tokenFailures.set(device, error);
                this.#clearTokenRetry(device);
                return false;
            }
            this.#scheduleTokenRetry(device, generation);
            return false;
        }).finally(() => {
            if (this.#tokenRefreshes.get(device) === refresh) {
                this.#tokenRefreshes.delete(device);
            }
        });
    }

    #scheduleTokenRetry(device, generation) {
        if (generation !== this.#generation || this.#committedDevice !== device || this.#tokenFailures.has(device)) {
            return;
        }
        const state = this.#tokenRetries.get(device) || { failures: 0, timer: null };
        if (state.timer) {
            return;
        }
        state.failures += 1;
        const delay = Math.min(this.tokenRetryMaxMs, this.tokenRetryBaseMs * (2 ** (state.failures - 1)));
        state.timer = this.setTimer(() => {
            state.timer = null;
            if (generation === this.#generation && this.#committedDevice === device) {
                this.#refreshToken(device);
            }
        }, delay);
        state.timer?.unref?.();
        this.#tokenRetries.set(device, state);
    }

    #clearTokenRetry(device) {
        const state = this.#tokenRetries.get(device);
        if (state?.timer) {
            this.clearTimer(state.timer);
        }
        this.#tokenRetries.delete(device);
    }

    async stop() {
        // Invalidate pending token fetches/registrations before destroying the
        // current Device. Their continuations become no-ops and cannot resurrect
        // a registration after logout, even when they settle later.
        this.#generation += 1;
        this.ready = false;
        this.#destroyHandoffTargets();
        const device = this.#device;
        this.#device = null;
        this.#committedDevice = null;
        this.#activeDevice = null;
        this.#identity = null;
        this.#accountSid = null;
        if (device) {
            try { device.audio?.hardwareControls?.clear?.(); } catch { /* ignore teardown */ }
            this.#clearTokenRetry(device);
            this.#tokenRefreshes.delete(device);
            this.#deviceTokenProviders.delete(device);
            this.#tokenFailures.delete(device);
            device.destroy();
        }
        for (const record of this.sessions.values()) {
            record.localEnd = true;
            this.#settleAccept(record, new Error('VoiceML softphone stopped'));
        }
        this.sessions.clear();
        // Released after destroy(), so the next tab registers only once this
        // Device has let go of the identity.
        this.#releaseLock();
    }

    // The SDK cannot replace sip.iceServers after construction. Its documented
    // per-call rtcConfiguration takes the refreshed list on dial and accept.
    updateIceServers(iceServers) {
        if (!Array.isArray(iceServers) || iceServers.length === 0) {
            return false;
        }
        if (JSON.stringify(this.#iceServers || null) === JSON.stringify(iceServers)) {
            return false;
        }
        this.#iceServers = iceServers;
        if (this.configuration) {
            this.configuration = { ...this.configuration, iceServers };
        }
        return true;
    }

    #callOptions() {
        return {
            ...(this.#iceServers?.length ? { rtcConfiguration: { iceServers: this.#iceServers } } : {}),
            ...(this.microphoneDeviceId ? {
                rtcConstraints: {
                    audio: { deviceId: { exact: this.microphoneDeviceId } },
                    video: false,
                },
            } : {}),
        };
    }

    async dial({ destination, callerId, vendorCallKey, additional = false }) {
        if (this.#handoffInProgress()) {
            throw new Error('Wait for Device handoff to finish before dialing');
        }
        let device = this.#committedDevice;
        if (additional) {
            const activeDevices = new Set([...this.sessions.values()]
                .filter((record) => !record.finished && ['open', 'connecting', 'ringing'].includes(record.call.status?.()))
                .map((record) => record.device || this.#committedDevice));
            if (activeDevices.size > 1) {
                throw Object.assign(new Error('Additional calls across Device owners are not supported'), { code: 'CONTROL_UNSUPPORTED' });
            }
            if (activeDevices.size === 1) {
                device = [...activeDevices][0];
            }
        }
        const generation = this.#generation;
        if (!this.ready || !this.#ownsDevice(device)) {
            throw new Error('VoiceML softphone is not registered');
        }
        const options = {
            params: {
                To: destination,
                ...(callerId ? { From: callerId } : {}),
                ...(vendorCallKey ? { VendorCallKey: vendorCallKey } : {}),
            },
            ...this.#callOptions(),
        };
        let call;
        if (additional) {
            if (typeof device.connectAdditional !== 'function') {
                throw Object.assign(new Error('The RTC transport does not support additional calls'), { code: 'CONTROL_UNSUPPORTED' });
            }
            const result = await device.connectAdditional(options);
            if (result?.status !== 'ok' || !result.value) {
                throw Object.assign(new Error(result?.reason || 'Additional call is not supported'), { code: 'CONTROL_UNSUPPORTED' });
            }
            call = result.value;
        } else {
            call = await device.connect(options);
        }
        if (generation !== this.#generation || !this.#ownsDevice(device) || this.#handoffInProgress()) {
            call.disconnect();
            throw new Error('VoiceML session changed while the call was being set up');
        }
        const record = this.#trackCall(call, 'outbound', device);
        this.#replayCurrentState(record);
        this.#emitCallStates();
        return { sessionId: record.sessionId, providerCallId: record.providerCallId };
    }

    async consult(sessionId, { destination, callerId, vendorCallKey }) {
        const original = this.#session(sessionId);
        const device = original.device || this.#committedDevice;
        const generation = this.#generation;
        if (!device?.consult) {
            throw Object.assign(new Error('Consult is not supported by the RTC transport'), { code: 'CONTROL_UNSUPPORTED' });
        }
        const result = await device.consult(original.call, {
            params: {
                To: destination,
                ...(callerId ? { From: callerId } : {}),
                ...(vendorCallKey ? { VendorCallKey: vendorCallKey } : {}),
            },
            ...this.#callOptions(),
        });
        if (result?.status !== 'ok' || !result.value) {
            throw Object.assign(new Error(result?.reason || 'Consult is not supported'), { code: 'CONTROL_UNSUPPORTED' });
        }
        if (generation !== this.#generation || !this.#ownsDevice(device) || this.#handoffInProgress()) {
            result.value.disconnect();
            throw new Error('VoiceML session changed while the consultation was being set up');
        }
        const record = this.#trackCall(result.value, 'outbound', device);
        this.#replayCurrentState(record);
        this.#emitCallStates();
        return { sessionId: record.sessionId, providerCallId: record.providerCallId };
    }

    // Hand an open call to another Device for the same identity. Registration
    // moves from the source to the target without ever registering both, and
    // the adapter keeps one browser tab lock. The SDK keeps the reconnect
    // credential inside handoffCall(); it is never added to adapter state,
    // events, logs or browser storage.
    async handoffDevice(sessionId) {
        const record = this.#session(sessionId, { allowHandoff: true });
        const device = record.device || this.#committedDevice;
        const generation = this.#generation;
        const sourceCall = record.call;
        if (!this.ready || !this.#ownsDevice(device)) {
            throw new Error('VoiceML softphone is not registered');
        }
        if (this.#handoffInProgress()) {
            throw new Error('A Device handoff is already in progress');
        }
        if (!['open', 'reconnecting'].includes(sourceCall.status?.())) {
            throw new Error('Only an open call can be handed off');
        }
        const otherSession = [...this.sessions.values()].some((other) => other !== record && !other.finished
            && (other.device || this.#committedDevice) === device);
        const otherCall = (device.calls || []).some((call) => call !== sourceCall && call.status?.() !== 'closed');
        if (otherSession || otherCall) {
            throw Object.assign(new Error('Device handoff requires a single active call on the source Device'), { code: 'CONTROL_UNSUPPORTED' });
        }
        // handoffCall() has no per-call options parameter. The target receives
        // the current ICE list at construction, but a selected microphone cannot
        // be carried safely without silently changing the agent's audio setup.
        if (this.microphoneDeviceId) {
            throw Object.assign(new Error('Device handoff is unavailable with a selected microphone'), { code: 'CONTROL_UNSUPPORTED' });
        }
        const capability = device.capabilities?.deviceHandoff;
        if (!capability?.supported || typeof device.handoffCall !== 'function' || typeof device.unregister !== 'function') {
            throw Object.assign(new Error(capability?.reason || 'Device handoff is not supported by the RTC transport'), { code: 'CONTROL_UNSUPPORTED' });
        }

        record.handoffPending = true;
        record.handoffSourceError = null;
        let target = null;
        let adopted = false;
        try {
            target = await this.#createHandoffTarget(device, generation);
            if (generation !== this.#generation || !this.#ownsDevice(device)
                || record.call !== sourceCall || record.finished) {
                throw new Error('VoiceML session changed during Device handoff');
            }
            const targetCapability = target.capabilities?.deviceHandoff;
            if (!targetCapability?.supported || typeof target.register !== 'function') {
                throw Object.assign(new Error(targetCapability?.reason || 'The target Device cannot take over a call'), { code: 'CONTROL_UNSUPPORTED' });
            }
            this.#bindDevice(target);
            // Registration moves only after the source has given up its
            // binding. The source Call remains open while its audio is isolated
            // by the SDK; unregister() does not end that Call.
            await device.unregister();
            this.ready = false;
            if (device.state !== 'unregistered') {
                throw new Error('Source Device did not unregister');
            }
            if (generation !== this.#generation || !this.#ownsDevice(device)
                || record.call !== sourceCall || record.finished) {
                throw new Error('VoiceML session changed during Device handoff');
            }
            await target.register();
            if (generation !== this.#generation || !this.#ownsDevice(device)
                || record.call !== sourceCall || record.finished || target.state !== 'registered') {
                throw new Error('VoiceML session changed during Device handoff');
            }
            const result = await device.handoffCall(sourceCall, target);
            if (result?.status === 'unsupported') {
                throw Object.assign(new Error(result.reason || 'Device handoff is not supported'), { code: 'CONTROL_UNSUPPORTED' });
            }
            if (result?.status !== 'ok' || !result.value) {
                throw new Error('Device handoff did not return a call');
            }
            if (generation !== this.#generation || !this.#ownsDevice(device)
                || record.call !== sourceCall || record.finished) {
                throw new Error('VoiceML session changed during Device handoff');
            }

            // Let an in-flight refresh finish while the target is still tracked,
            // then commit. A failed refresh is retried through the committed
            // Device's normal token-refresh path instead of being discarded.
            const pendingRefresh = this.#handoffTokenRefreshes.get(target);
            const refreshSucceeded = pendingRefresh ? await pendingRefresh : true;
            if (generation !== this.#generation || !this.#ownsDevice(device)
                || record.call !== sourceCall || record.finished) {
                throw new Error('VoiceML session changed during Device handoff');
            }
            const refreshedIceServers = this.#handoffIceServers.get(target);
            // The target owns the call even if its registration drops while the
            // takeover is in flight. Never destroy that call as a rollback.
            this.#handoffDevices.delete(target);
            this.#handoffTokenRefreshes.delete(target);
            this.#committedDevice = target;
            this.#device = target;
            this.#activeDevice = null;
            this.ready = false;
            if (target.state !== 'registered' || !this.activate()) {
                this.#activeDevice = target;
                this.ready = false;
                this.emit('unregistered', { reason: 'registration-lost' });
            }
            this.#setHardwareControls(target);
            if (!refreshSucceeded) {
                this.#refreshToken(target);
            }
            this.#adoptHandoff(record, sourceCall, result.value, target);
            adopted = true;
            if (refreshedIceServers) {
                // Applies to subsequent calls only; the handed-off Call keeps
                // the ICE list with which its target connection was created.
                this.updateIceServers(refreshedIceServers);
            }
            this.#handoffIceServers.delete(target);
            this.#retireHandoffDevice(device, sourceCall);
            return { sessionId: record.sessionId, providerCallId: record.providerCallId };
        } catch (error) {
            let restoredRegistration = false;
            if (device.state === 'registered') {
                this.ready = true;
            } else if (device.state === 'unregistered') {
                this.ready = false;
            }
            if (!adopted) {
                if (target) {
                    this.#destroyHandoffTarget(target);
                }
                if (device.state === 'unregistered' && generation === this.#generation && this.#ownsDevice(device)) {
                    try {
                        await device.register();
                        this.ready = device.state === 'registered';
                        restoredRegistration = this.ready && this.#activeDevice === device;
                    } catch (rollbackError) {
                        this.ready = false;
                        error.rollbackErrors = [...(error.rollbackErrors || []), rollbackError];
                        this.emit('error', { error: rollbackError });
                    }
                }
            }
            record.handoffPending = false;
            if (restoredRegistration) {
                this.emit('registered', { identity: device.identity || this.#identity });
            }
            const current = generation === this.#generation && record.call === sourceCall;
            const sourceError = record.handoffSourceError;
            record.handoffSourceError = null;
            if (sourceError && current) {
                record.failure ||= sourceError;
                this.emit('error', { sessionId: record.sessionId, error: sourceError });
            }
            if (current && sourceCall.status?.() === 'closed') {
                this.#finish(record, sourceCall);
            }
            throw error;
        } finally {
            if (!adopted) {
                record.handoffPending = false;
            }
        }
    }

    #ownsDevice(device) {
        return device === this.#committedDevice || this.#handoffDevices.has(device);
    }

    #handoffInProgress() {
        return [...this.sessions.values()].some((record) => record.handoffPending);
    }

    async #createHandoffTarget(device, generation) {
        const tokenProvider = this.#deviceTokenProviders.get(device) || this.tokenProvider;
        const credential = await tokenProvider();
        if (generation !== this.#generation || !this.#ownsDevice(device)) {
            throw new Error('VoiceML session changed during Device handoff');
        }
        validateHandoffCredential(credential, this.#identity, this.#accountSid);
        const iceServers = credential.iceServers?.length ? credential.iceServers : this.#iceServers;
        if (credential.iceServers?.length) {
            this.updateIceServers(credential.iceServers);
        }
        const target = new this.Device(credential.token, rtcDeviceOptions(credential, iceServers, {
            tokenRefreshMs: this.tokenRefreshMs,
            now: this.now,
        }));
        if (generation !== this.#generation || !this.#ownsDevice(device)) {
            target.destroy();
            throw new Error('VoiceML session changed during Device handoff');
        }
        this.#handoffIceServers.set(target, iceServers);
        this.#configureDevice(target);
        this.#handoffDevices.set(target, { tokenProvider, generation });
        this.#deviceTokenProviders.set(target, tokenProvider);
        target.on('tokenWillExpire', () => this.#refreshHandoffToken(target, tokenProvider, generation));
        target.on('error', (error) => {
            if (this.#handoffDevices.has(target) && generation === this.#generation) {
                this.emit('error', { error });
            }
        });
        target.on('destroyed', () => {
            this.#handoffDevices.delete(target);
            this.#handoffTokenRefreshes.delete(target);
            this.#handoffIceServers.delete(target);
            this.#deviceTokenProviders.delete(target);
        });
        return target;
    }

    #refreshHandoffToken(target, tokenProvider, generation) {
        if (!this.#handoffDevices.has(target) || generation !== this.#generation || this.#handoffTokenRefreshes.has(target)) {
            return Promise.resolve(false);
        }
        const refresh = (async () => {
            const credential = await tokenProvider();
            if (!this.#handoffDevices.has(target) || generation !== this.#generation) {
                return false;
            }
            validateHandoffCredential(credential, this.#identity, this.#accountSid);
            target.updateOptions?.({ tokenRefreshMs: refreshLead(credential, this.tokenRefreshMs, this.now()) });
            target.updateToken?.(credential.token);
            if (credential.iceServers?.length) {
                // The SDK cannot replace ICE on an existing call. Keep the
                // construction-time list on this call and apply a newer list
                // to the adapter for subsequent calls at commit.
                this.#handoffIceServers.set(target, credential.iceServers);
            }
            return true;
        })().catch((error) => {
            if (this.#handoffDevices.has(target) && generation === this.#generation) {
                this.emit('error', { error });
            }
            return false;
        }).finally(() => {
            this.#handoffTokenRefreshes.delete(target);
        });
        this.#handoffTokenRefreshes.set(target, refresh);
        return refresh;
    }

    #destroyHandoffTarget(target) {
        if (!this.#handoffDevices.has(target)) {
            return;
        }
        this.#handoffDevices.delete(target);
        this.#handoffTokenRefreshes.delete(target);
        this.#handoffIceServers.delete(target);
        this.#deviceTokenProviders.delete(target);
        try {
            target.destroy();
        } catch {
            // Device teardown is best effort during an already failed handoff.
        }
    }

    #destroyHandoffTargets() {
        for (const record of this.sessions.values()) {
            record.handoffPending = false;
            record.handoffSourceError = null;
        }
        for (const target of [...this.#handoffDevices.keys()]) {
            this.#destroyHandoffTarget(target);
        }
        for (const device of [...this.#retiredDevices]) {
            this.#destroyRetiredDevice(device);
        }
    }

    #retireHandoffDevice(device, call) {
        // Keep the unregistered source alive until its isolated dialog closes;
        // destroying it then releases the SDK's per-Device Contact lock.
        this.#retiredDevices.add(device);
        this.#deviceTokenProviders.delete(device);
        this.#clearTokenRetry(device);
        this.#tokenRefreshes.delete(device);
        this.#tokenFailures.delete(device);
        const cleanup = () => this.#destroyRetiredDevice(device);
        call.on('disconnect', cleanup);
        call.on('cancel', cleanup);
        call.on('reject', cleanup);
        device.on('destroyed', () => this.#retiredDevices.delete(device));
        if (call.status?.() === 'closed') {
            queueMicrotask(cleanup);
        }
    }

    #destroyRetiredDevice(device) {
        if (!this.#retiredDevices.has(device)) {
            return;
        }
        this.#retiredDevices.delete(device);
        this.#deviceTokenProviders.delete(device);
        try { device.audio?.hardwareControls?.clear?.(); } catch { /* ignore teardown */ }
        this.#setHardwareControls(this.#committedDevice);
        try {
            device.destroy();
        } catch {
            // The old dialog is already isolated; teardown is best effort.
        }
    }

    #adoptHandoff(record, sourceCall, targetCall, targetDevice) {
        const previousParameters = sourceCall.parameters || {};
        const previousProviderCallId = record.providerCallId;
        const previousFrom = typeof previousParameters.From === 'string' && previousParameters.From !== ''
            ? previousParameters.From : null;
        record.call = targetCall;
        record.device = targetDevice;
        record.finishPending = false;
        record.handoffPending = false;
        record.handoffSourceError = null;
        this.#listenCall(record, targetCall);

        const parameters = targetCall.parameters || {};
        const providerCallId = typeof parameters.CallSid === 'string' && parameters.CallSid !== ''
            ? parameters.CallSid : null;
        const from = typeof parameters.From === 'string' && parameters.From !== '' ? parameters.From : null;
        record.providerCallId = providerCallId;
        if (providerCallId !== previousProviderCallId || from !== previousFrom) {
            // Keep the same local session and Salesforce PhoneCall. A changed
            // provider identity is an update of that call, not a new call.
            this.emit('reconnected', { sessionId: record.sessionId, providerCallId, from });
        }
        this.#replayCurrentState(record, targetCall);
        this.#emitCallStates();
    }

    #trackCall(call, direction, device = this.#committedDevice) {
        const sessionId = this.crypto.randomUUID();
        const record = {
            sessionId,
            call,
            device,
            direction,
            providerCallId: null,
            established: false,
            connectedEmitted: false,
            finished: false,
            finishPending: false,
            localEnd: false,
            failure: null,
            handoffPending: false,
            handoffSourceError: null,
            acceptWaiters: [],
        };
        this.sessions.set(sessionId, record);
        this.#syncProviderCallId(record, false);
        this.#listenCall(record, call);
        return record;
    }

    #listenCall(record, call) {
        call.on('ringing', () => {
            if (record.call === call) {
                this.#syncProviderCallId(record);
            }
        });
        call.on('accept', () => {
            if (record.call === call) {
                this.#connected(record, call);
            }
        });
        call.on('reconnected', () => {
            if (record.call === call) {
                this.#reconnected(record, call);
            }
        });
        call.on('error', (error) => {
            if (record.call !== call) {
                return;
            }
            if (record.handoffPending) {
                record.handoffSourceError ||= error;
                return;
            }
            record.failure ||= error;
            this.#syncProviderCallId(record);
            this.emit('error', { sessionId: record.sessionId, error });
        });
        const finish = () => {
            if (record.call === call) {
                this.#finish(record, call);
            }
        };
        call.on('disconnect', finish);
        call.on('cancel', finish);
        call.on('reject', finish);
    }

    // A fake transport or an unusually fast real answer can expose an already
    // open/closed Call as connect() returns. Normal SDK events are held until
    // listeners are attached; this covers the former without duplicating them.
    #replayCurrentState(record, call = record.call) {
        const status = call.status?.();
        if (status === 'open') {
            queueMicrotask(() => this.#connected(record, call));
        } else if (status === 'closed') {
            queueMicrotask(() => this.#finish(record, call));
        }
    }

    #syncProviderCallId(record, notify = true) {
        const providerCallId = record.call.parameters?.CallSid || null;
        if (!providerCallId || record.providerCallId === providerCallId) {
            return;
        }
        record.providerCallId = providerCallId;
        if (notify) {
            this.emit('identified', { sessionId: record.sessionId, providerCallId });
        }
    }

    // A far-end REFER adopts the same Call onto a new dialog: its CallSid may
    // be replaced (or absent for a direct extension call) and parameters.From
    // names the new party; a refused transfer restores the previous values.
    #reconnected(record, call = record.call) {
        if (record.call !== call || record.finished || record.finishPending) {
            return;
        }
        const parameters = call.parameters || {};
        const providerCallId = typeof parameters.CallSid === 'string' && parameters.CallSid !== ''
            ? parameters.CallSid
            : null;
        record.providerCallId = providerCallId;
        this.emit('reconnected', {
            sessionId: record.sessionId,
            providerCallId,
            from: typeof parameters.From === 'string' && parameters.From !== '' ? parameters.From : null,
        });
    }

    #connected(record, call = record.call) {
        if (record.call !== call || record.finished || record.finishPending || record.connectedEmitted) {
            return;
        }
        this.#syncProviderCallId(record);
        record.established = true;
        record.connectedEmitted = true;
        this.emit('connected', {
            sessionId: record.sessionId,
            providerCallId: record.providerCallId,
        });
        this.#settleAccept(record, null);
        this.#emitCallStates();
    }

    #finish(record, call = record.call) {
        if (record.call !== call || record.handoffPending || record.finished || record.finishPending) {
            return;
        }
        // The official SDK deliberately emits disconnect before error for local
        // media/accept failures. Defer settlement one microtask so that error is
        // recorded before accept waiters and Salesforce see the terminal event.
        record.finishPending = true;
        queueMicrotask(() => this.#finalizeFinish(record, call));
    }

    #finalizeFinish(record, call = record.call) {
        if (record.call !== call || record.finished) {
            return;
        }
        if (record.handoffPending) {
            record.finishPending = false;
            return;
        }
        record.finishPending = false;
        this.#syncProviderCallId(record);
        record.finished = true;
        this.sessions.delete(record.sessionId);
        this.#emitCallStates();
        if (!record.established) {
            this.#settleAccept(record, record.failure || new Error('VoiceML call ended before it was accepted'));
        }
        const failed = record.direction === 'outbound' && !record.established && !record.localEnd;
        this.emit('ended', {
            sessionId: record.sessionId,
            providerCallId: record.providerCallId,
            reason: failed ? 'failed' : 'ended',
            detail: record.failure?.message || null,
        });
    }

    #settleAccept(record, error) {
        for (const waiter of record.acceptWaiters.splice(0)) {
            if (error) {
                waiter.reject(error);
            } else {
                waiter.resolve();
            }
        }
    }

    #session(sessionId, { allowHandoff = false } = {}) {
        const record = this.sessions.get(sessionId);
        if (!record) {
            throw new Error('VoiceML call is no longer active');
        }
        if (!allowHandoff && this.#handoffInProgress()) {
            throw new Error('Wait for Device handoff to finish before changing this call');
        }
        return record;
    }

    async accept(sessionId) {
        const record = this.#session(sessionId);
        if (record.established) {
            return;
        }
        const accepted = new Promise((resolve, reject) => {
            record.acceptWaiters.push({ resolve, reject });
        });
        const device = record.device || this.#committedDevice;
        const otherActive = [...this.sessions.values()].some((other) => other !== record && !other.finished
            && ['open', 'connecting', 'ringing'].includes(other.call.status?.()));
        try {
            if (otherActive && record.call.status?.() === 'pending' && typeof device?.answerWaiting === 'function') {
                const result = await device.answerWaiting(record.call, this.#callOptions());
                if (result?.status !== 'ok') {
                    throw Object.assign(new Error(result?.reason || 'Call waiting is not supported'), { code: 'CONTROL_UNSUPPORTED' });
                }
            } else {
                await record.call.accept(this.#callOptions());
            }
        } catch (error) {
            record.failure ||= error;
            this.#settleAccept(record, error);
            throw error;
        }
        this.#emitCallStates();
        this.#replayCurrentState(record);
        return accepted;
    }

    async decline(sessionId, statusCode = 603) {
        const record = this.#session(sessionId);
        record.localEnd = true;
        if (record.call.status?.() === 'pending') {
            record.call.reject({ statusCode });
        } else {
            await this.end(sessionId);
        }
    }

    async end(sessionId) {
        const record = this.#session(sessionId);
        record.localEnd = true;
        if (record.call.status?.() === 'pending') {
            record.call.reject({ statusCode: 603 });
        } else {
            record.call.disconnect();
        }
    }

    async mute(sessionId, muted) {
        this.#session(sessionId).call.mute(muted);
    }

    async hold(sessionId, onHold) {
        const { call } = this.#session(sessionId);
        await call.hold(onHold);
        return call.isOnHold();
    }

    async swap(sessionId) {
        const { call, device: callDevice } = this.#session(sessionId);
        const device = callDevice || this.#committedDevice;
        if (!device?.swapCall) {
            throw Object.assign(new Error('Call swapping is not supported by the RTC transport'), { code: 'CONTROL_UNSUPPORTED' });
        }
        const result = await device.swapCall(call);
        if (result?.status !== 'ok') {
            throw Object.assign(new Error(result?.reason || 'Call swapping is not supported'), { code: 'CONTROL_UNSUPPORTED' });
        }
        return this.#emitCallStates();
    }

    async cancelConsult(sessionId) {
        const { call, device: callDevice } = this.#session(sessionId);
        const device = callDevice || this.#committedDevice;
        if (!device?.cancelConsult) {
            throw Object.assign(new Error('Cancelling a consultation is not supported by the RTC transport'), { code: 'CONTROL_UNSUPPORTED' });
        }
        const result = await device.cancelConsult(call);
        if (result?.status !== 'ok') {
            throw Object.assign(new Error(result?.reason || 'Cancelling a consultation is not supported'), { code: 'CONTROL_UNSUPPORTED' });
        }
        this.#emitCallStates();
        return true;
    }

    // Snapshot every live SDK call's hold state for Salesforce and utility consumers.
    #emitCallStates() {
        const states = [...this.sessions.values()].map((record) => ({
            sessionId: record.sessionId,
            status: record.call.status?.() || null,
            onHold: Boolean(record.call.isOnHold?.()),
            established: record.established,
        }));
        this.emit('call-state', { states });
        return states;
    }

    async sendDigits(sessionId, digits) {
        this.#session(sessionId).call.sendDigits(digits);
    }

    async getAudioDiagnostics(options = {}) {
        const audio = this.#committedDevice?.audio;
        if (!audio?.runDiagnostics) {
            throw new Error('Audio diagnostics are not supported by this browser');
        }
        return audio.runDiagnostics(options);
    }

    async testMicrophone(options = {}) {
        const audio = this.#committedDevice?.audio;
        if (!audio?.testMicrophone) {
            throw new Error('Microphone test is not supported by this browser');
        }
        return audio.testMicrophone(options);
    }

    async testOutput(options = {}) {
        const audio = this.#committedDevice?.audio;
        if (!audio?.testOutput) {
            throw new Error('Speaker test is not supported by this browser');
        }
        return audio.testOutput(options);
    }

    async startVideo(sessionId) {
        const { call, device } = this.#session(sessionId);
        const meeting = (device || this.#committedDevice)?.meeting;
        if (!meeting?.startVideo) {
            return { status: 'unsupported', reason: 'Video is not supported by this browser or transport' };
        }
        return meeting.startVideo(call);
    }

    async stopVideo(sessionId) {
        const record = sessionId ? this.#session(sessionId) : null;
        const meeting = (record?.device || this.#committedDevice)?.meeting;
        if (!meeting?.stopVideo) {
            return { status: 'unsupported', reason: 'Video is not supported by this browser or transport' };
        }
        return meeting.stopVideo(record?.call);
    }

    getMedia(sessionId) {
        const { call } = this.#session(sessionId);
        return {
            localVideo: call.getLocalStream?.() || null,
            remoteVideo: call.getRemoteStream?.() || null,
            videoTracks: call.getLocalStream?.()?.getVideoTracks?.().length || 0,
        };
    }

    setTextHandler(handler) {
        this.textMessageHandler = handler;
    }

    async sendText(to, text, options = {}) {
        const messages = this.#committedDevice?.messages;
        if (!messages?.isSupported || !messages.send) {
            throw Object.assign(new Error('Text messaging is not supported by the RTC transport'), { code: 'CONTROL_UNSUPPORTED' });
        }
        return messages.send(to, text, options);
    }

    async markTextRead(message) {
        this.#committedDevice?.messages?.markRead?.(message);
    }

    async getRtcCapabilities() {
        return {
            ...this.capabilities,
            // The internal flow is synthetic-only until the paired-device live
            // checks are recorded. Do not advertise it as an available agent
            // capability through RTC state or the console utility.
            deviceHandoff: false,
            reasons: {
                ...this.capabilities.reasons,
                deviceHandoff: 'Live Salesforce/VoiceML verification is required before agent-facing enablement',
            },
            meeting: this.meetingCapabilities,
            hardwareControls: this.#committedDevice?.audio?.hardwareControls?.capabilities || {},
            audio: this.#committedDevice?.audio?.capabilities || {},
        };
    }

    async setSpeakerDevice(deviceId) {
        const audio = this.#committedDevice?.audio;
        if (!audio?.isOutputSelectionSupported) {
            throw new Error('This browser does not support speaker selection');
        }
        const selected = deviceId || 'default';
        await audio.speakerDevices.set(selected);
        await audio.ringtoneDevices.set(selected);
    }

    async getSpeakerDevice() {
        return this.#committedDevice?.audio?.outputDevice?.deviceId || '';
    }

    async setMicrophoneDevice(deviceId) {
        // Keep selection until dial/answer. AudioHelper.setInputDevice() opens
        // and retains the microphone immediately, which would prompt during
        // hidden Salesforce iframe initialization. Per-call constraints use
        // the official SDK without acquiring it early.
        this.microphoneDeviceId = deviceId || '';
    }

    async getMicrophoneDevice() {
        return this.microphoneDeviceId || '';
    }
}
