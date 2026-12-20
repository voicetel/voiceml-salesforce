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
    } = {}) {
        super();
        if (typeof tokenProvider !== 'function') {
            throw new Error('A VoiceML access-token provider is required');
        }
        this.configuration = configuration;
        this.tokenProvider = tokenProvider;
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

            const device = new this.Device(credential.token, {
                appName: 'VoiceML Salesforce Connector',
                appVersion: CONNECTOR_VERSION,
                allowIncomingWhileBusy: true,
                codecPreferences: ['opus', 'pcmu'],
                logLevel: 'warn',
                tokenRefreshMs: refreshLead(credential, this.tokenRefreshMs, this.now()),
                // Warn before a reload or close drops a call in progress: the
                // SDK cannot carry browser media across a page load.
                closeProtection: true,
                ...sipOptions(credential, iceServers),
            });
            if (generation !== this.#generation) {
                device.destroy();
                return false;
            }
            this.#deviceTokenProviders.set(device, tokenProvider);
            this.#device = device;
            // Salesforce's own dialpad plays DTMF tones. The SDK still sends the
            // digits; only its duplicate local tones are disabled.
            device.audio?.digits(false);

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

    #bindDevice(device) {
        device.on('registered', () => {
            if (this.#committedDevice !== device) return;
            if (this.#activeDevice === device) {
                this.ready = true;
                this.emit('registered', { identity: device.identity || this.#identity });
            }
        });
        device.on('unregistered', () => {
            if (this.#committedDevice !== device) return;
            this.ready = false;
            if (this.#activeDevice === device) {
                this.emit('unregistered', { reason: 'registration-lost' });
            }
        });
        device.on('error', (error, call) => {
            if (this.#committedDevice !== device) return;
            if (!canRetryTokenError(error)) {
                this.#tokenFailures.set(device, error);
                this.#clearTokenRetry(device);
                this.#tokenRefreshes.delete(device);
            }
            const record = call ? [...this.sessions.values()].find((item) => item.call === call) : null;
            this.emit('error', { sessionId: record?.sessionId, error });
        });
        device.on('incoming', (call) => {
            if (this.#activeDevice !== device || !this.ready) {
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
            const record = this.#trackCall(call, 'inbound');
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
            if (this.#committedDevice === device) {
                this.#refreshToken(device);
            }
        });
        device.on('destroyed', () => {
            if (this.#committedDevice !== device) return;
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
        const device = this.#device;
        this.#device = null;
        this.#committedDevice = null;
        this.#activeDevice = null;
        this.#identity = null;
        this.#accountSid = null;
        if (device) {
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

    async dial({ destination, callerId, vendorCallKey }) {
        const device = this.#committedDevice;
        const generation = this.#generation;
        if (!this.ready || !device) {
            throw new Error('VoiceML softphone is not registered');
        }
        const call = await device.connect({
            params: {
                To: destination,
                ...(callerId ? { From: callerId } : {}),
                ...(vendorCallKey ? { VendorCallKey: vendorCallKey } : {}),
            },
            ...this.#callOptions(),
        });
        if (generation !== this.#generation || this.#committedDevice !== device) {
            call.disconnect();
            throw new Error('VoiceML session changed while the call was being set up');
        }
        const record = this.#trackCall(call, 'outbound');
        this.#replayCurrentState(record);
        return { sessionId: record.sessionId, providerCallId: record.providerCallId };
    }

    #trackCall(call, direction) {
        const sessionId = this.crypto.randomUUID();
        const record = {
            sessionId,
            call,
            direction,
            providerCallId: null,
            established: false,
            connectedEmitted: false,
            finished: false,
            finishPending: false,
            localEnd: false,
            failure: null,
            acceptWaiters: [],
        };
        this.sessions.set(sessionId, record);
        this.#syncProviderCallId(record, false);

        call.on('ringing', () => this.#syncProviderCallId(record));
        call.on('accept', () => this.#connected(record));
        call.on('error', (error) => {
            record.failure ||= error;
            this.#syncProviderCallId(record);
            this.emit('error', { sessionId, error });
        });
        call.on('disconnect', () => this.#finish(record));
        call.on('cancel', () => this.#finish(record));
        call.on('reject', () => this.#finish(record));
        return record;
    }

    // A fake transport or an unusually fast real answer can expose an already
    // open/closed Call as connect() returns. Normal SDK events are held until
    // listeners are attached; this covers the former without duplicating them.
    #replayCurrentState(record) {
        const status = record.call.status?.();
        if (status === 'open') {
            queueMicrotask(() => this.#connected(record));
        } else if (status === 'closed') {
            queueMicrotask(() => this.#finish(record));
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

    #connected(record) {
        if (record.finished || record.finishPending || record.connectedEmitted) {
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
    }

    #finish(record) {
        if (record.finished || record.finishPending) {
            return;
        }
        // The official SDK deliberately emits disconnect before error for local
        // media/accept failures. Defer settlement one microtask so that error is
        // recorded before accept waiters and Salesforce see the terminal event.
        record.finishPending = true;
        queueMicrotask(() => this.#finalizeFinish(record));
    }

    #finalizeFinish(record) {
        if (record.finished) {
            return;
        }
        record.finishPending = false;
        this.#syncProviderCallId(record);
        record.finished = true;
        this.sessions.delete(record.sessionId);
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

    #session(sessionId) {
        const record = this.sessions.get(sessionId);
        if (!record) {
            throw new Error('VoiceML call is no longer active');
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
        try {
            await record.call.accept(this.#callOptions());
        } catch (error) {
            record.failure ||= error;
            this.#settleAccept(record, error);
            throw error;
        }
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

    async sendDigits(sessionId, digits) {
        this.#session(sessionId).call.sendDigits(digits);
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
