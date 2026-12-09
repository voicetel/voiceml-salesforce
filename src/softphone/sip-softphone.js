import {
    Inviter,
    Registerer,
    RegistererState,
    SessionState,
    UserAgent,
} from 'sip.js';
import { EventEmitter } from '../events.js';
import { deriveOpenSIPSCallSid } from '../voiceml-call-sid.js';
import { CONNECTOR_VERSION } from '../version.js';
import { DEFAULT_ICE_SERVERS } from '../ice-servers.js';

const REGISTRATION_TIMEOUT_MS = 12000;
const HOLD_TIMEOUT_MS = 10000;

function timeoutAfter(milliseconds, message) {
    return new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), milliseconds);
        timer.unref?.();
    });
}

const ACCOUNT_FIELDS = ['sipUsername', 'sipPassword', 'sipDomain', 'wssServer', 'callerId', 'contactName', 'instanceId'];

function sameAccount(left, right) {
    return Boolean(left && right) && ACCOUNT_FIELDS.every((field) => left[field] === right[field])
        && JSON.stringify(left.iceServers || null) === JSON.stringify(right.iceServers || null);
}

function sessionCallId(session) {
    return session?.request?.callId
        || session?.request?.getHeader?.('call-id')
        || session?.request?.getHeader?.('Call-ID')
        || session?.id
        || null;
}

export class SipSoftphone extends EventEmitter {
    #started = false;
    #registered = false;
    #unhealthyPolls = 0;
    #unregisteredTimer = null;
    #healthTimer = null;
    #settleRegistration = null;
    #activeConfiguration = null;
    #iceServers = null;

    constructor({
        configuration = null,
        audioElement = null,
        userAgentClass = UserAgent,
        inviterClass = Inviter,
        registererClass = Registerer,
        crypto = globalThis.crypto,
        mediaStreamClass = globalThis.MediaStream,
        registrationTimeoutMs = REGISTRATION_TIMEOUT_MS,
        unregisteredDelayMs = 5000,
        healthIntervalMs = 10000,
    } = {}) {
        super();
        this.configuration = configuration;
        this.audioElement = audioElement;
        this.UserAgent = userAgentClass;
        this.Inviter = inviterClass;
        this.Registerer = registererClass;
        this.crypto = crypto;
        this.MediaStream = mediaStreamClass;
        this.sessions = new Map();
        this.ready = false;
        this.userAgent = null;
        this.registerer = null;
        this.microphoneDeviceId = '';
        this.registrationTimeoutMs = registrationTimeoutMs;
        this.unregisteredDelayMs = unregisteredDelayMs;
        this.healthIntervalMs = healthIntervalMs;
    }

    async start(configuration = this.configuration) {
        if (this.ready) {
            if (sameAccount(this.#activeConfiguration, configuration)) {
                return;
            }
            // A new sign-in with different SIP details replaces the registration,
            // but never by cutting off a call in progress.
            if (this.sessions.size > 0) {
                throw new Error('Finish the active call before signing in with different SIP details');
            }
            await this.stop();
        }
        if (!configuration?.sipUsername || !configuration?.sipPassword || !configuration?.sipDomain || !configuration?.wssServer) {
            throw new Error('SIP username, password, domain, and secure WebSocket URL are required');
        }
        if (!configuration.wssServer.startsWith('wss://')) {
            throw new Error('The softphone requires a wss:// transport URL');
        }
        this.configuration = configuration;
        const aor = UserAgent.makeURI(`sip:${configuration.sipUsername}@${configuration.sipDomain}`);
        const iceServers = configuration.iceServers?.length ? configuration.iceServers : DEFAULT_ICE_SERVERS;
        const userAgent = new this.UserAgent({
            uri: aor,
            authorizationUsername: configuration.sipUsername,
            authorizationPassword: configuration.sipPassword,
            displayName: configuration.displayName || configuration.sipUsername,
            transportOptions: {
                server: configuration.wssServer,
                keepAliveInterval: 30,
            },
            reconnectionAttempts: 15,
            reconnectionDelay: 4,
            contactName: configuration.contactName || configuration.sipUsername,
            instanceId: configuration.instanceId,
            viaHost: configuration.contactHost || 'voiceml.invalid',
            hackIpInContact: configuration.contactHost || 'voiceml.invalid',
            userAgentString: `VoiceML-Salesforce/${CONNECTOR_VERSION}`,
            delegate: {
                onInvite: (invitation) => {
                    this.#acceptIncoming(invitation).catch((error) => this.emit('error', { error }));
                },
            },
            // sip.js's default session-description-handler factory reads
            // `peerConnectionConfiguration` (an RTCConfiguration). Anything
            // else here is silently ignored and the peer connection falls
            // back to sip.js's single built-in STUN server, so this shape is
            // load-bearing and covered against the real factory in tests.
            sessionDescriptionHandlerFactoryOptions: {
                peerConnectionConfiguration: { iceServers },
            },
        });
        const registerer = new this.Registerer(userAgent, {
            registrar: UserAgent.makeURI(`sip:${configuration.sipDomain}`),
            expires: 180,
        });
        this.userAgent = userAgent;
        this.registerer = registerer;
        this.#registered = false;
        const registration = new Promise((resolve) => {
            this.#settleRegistration = resolve;
        });
        this.#watchRegistration(registerer);
        try {
            const connecting = (async () => {
                await userAgent.start();
                await registerer.register();
                return registration;
            })();
            // A late failure of an attempt abandoned by the timeout must not go unhandled.
            connecting.catch(() => {});
            if (!await Promise.race([connecting, timeoutAfter(this.registrationTimeoutMs, 'VoiceML SIP registration timed out')])) {
                throw new Error('VoiceML SIP registration failed');
            }
        } catch (error) {
            await this.#teardown();
            throw error;
        }
        this.#settleRegistration = null;
        this.#activeConfiguration = { ...configuration };
        this.#iceServers = iceServers;
        this.#started = true;
        this.ready = true;
        this.#healthTimer = setInterval(() => this.checkRegistration(), this.healthIntervalMs);
        this.#healthTimer.unref?.();
    }

    async stop() {
        this.ready = false;
        this.#started = false;
        for (const session of this.sessions.values()) {
            try {
                await this.end(session.id);
            } catch {
                // Continue tearing down the remaining sessions.
            }
        }
        this.sessions.clear();
        await this.#teardown();
    }

    // Releases the transport and registration. Used both by stop() and when
    // start() fails, so a failed attempt never leaves a UserAgent running.
    async #teardown() {
        this.ready = false;
        this.#started = false;
        this.#activeConfiguration = null;
        this.#clearUnregisteredTimer();
        clearInterval(this.#healthTimer);
        this.#healthTimer = null;
        const { registerer, userAgent } = this;
        this.registerer = null;
        this.userAgent = null;
        if (registerer) {
            try {
                await registerer.unregister();
            } catch {
                // The transport may already be closed.
            }
        }
        if (userAgent) {
            await userAgent.stop().catch(() => {});
        }
    }

    // Replaces the ICE servers used by sessions started from now on. The
    // session description handler reads the UserAgent's factory options when
    // it is set up for a session, so updating them here is enough for the
    // next call or answer; a session already established keeps the peer
    // connection (and TURN allocation) it started with.
    updateIceServers(iceServers) {
        if (!Array.isArray(iceServers) || iceServers.length === 0) {
            return false;
        }
        const serialized = JSON.stringify(iceServers);
        if (this.#iceServers && JSON.stringify(this.#iceServers) === serialized) {
            return false;
        }
        this.#iceServers = iceServers;
        if (this.configuration) {
            this.configuration = { ...this.configuration, iceServers };
        }
        const factoryOptions = this.userAgent?.configuration?.sessionDescriptionHandlerFactoryOptions;
        if (factoryOptions) {
            factoryOptions.peerConnectionConfiguration = {
                ...(factoryOptions.peerConnectionConfiguration || {}),
                iceServers,
            };
        }
        return true;
    }

    get iceServers() {
        return this.#iceServers;
    }

    // Registration health is polled rather than inferred from library events:
    // sip.js reconnects on its own and exposes no transport state on the UserAgent.
    // A loss is only reported once it outlasts the grace period, so a routine
    // re-REGISTER does not take the agent offline.
    checkRegistration({ confirmed = false } = {}) {
        const userAgent = this.userAgent;
        if (!this.#started || !userAgent) {
            return this.ready;
        }
        const connected = typeof userAgent.isConnected === 'function' ? userAgent.isConnected() : true;
        const healthy = connected && this.#registered;
        if (healthy) {
            this.#unhealthyPolls = 0;
            this.#clearUnregisteredTimer();
        } else {
            this.#unhealthyPolls += 1;
        }
        if (healthy === this.ready) {
            return this.ready;
        }
        if (!healthy && !confirmed && (this.#unhealthyPolls < 2 || !connected)) {
            this.#scheduleUnregistered();
            return this.ready;
        }
        this.ready = healthy;
        this.emit(healthy ? 'registered' : 'unregistered', {
            reason: healthy ? null : (connected ? 'registration-lost' : 'transport-disconnected'),
        });
        return this.ready;
    }

    #watchRegistration(registerer) {
        registerer.stateChange?.on?.((state) => {
            if (state === RegistererState.Registered) {
                this.#registered = true;
                this.#settleRegistration?.(true);
                this.checkRegistration();
            } else if (state === RegistererState.Unregistered) {
                this.#registered = false;
                this.#settleRegistration?.(false);
                this.#scheduleUnregistered();
            }
        });
    }

    #scheduleUnregistered() {
        if (!this.#started || this.#unregisteredTimer) {
            return;
        }
        this.#unregisteredTimer = setTimeout(() => {
            this.#unregisteredTimer = null;
            this.checkRegistration({ confirmed: true });
        }, this.unregisteredDelayMs);
        this.#unregisteredTimer.unref?.();
    }

    #clearUnregisteredTimer() {
        clearTimeout(this.#unregisteredTimer);
        this.#unregisteredTimer = null;
    }

    async dial({ destination, vendorCallKey }) {
        if (!this.ready || !this.userAgent) {
            throw new Error('VoiceML softphone is not registered');
        }
        const target = UserAgent.makeURI(`sip:${destination}@${this.configuration.sipDomain}`);
        const extraHeaders = [`X-VoiceML-SCV-Key: ${vendorCallKey}`];
        const inviter = new this.Inviter(this.userAgent, target, {
            extraHeaders,
            sessionDescriptionHandlerOptions: { constraints: this.#audioConstraints() },
        });
        this.#trackSession(inviter, 'outbound');
        inviter.invite().catch((error) => {
            inviter.voicemlFailureDetail = error?.message || null;
            this.emit('error', { sessionId: inviter.id, error });
            this.#finishSession(inviter);
        });
        return { sessionId: inviter.id, providerCallId: await deriveOpenSIPSCallSid(sessionCallId(inviter), this.crypto) };
    }

    async #acceptIncoming(invitation) {
        this.#trackSession(invitation, 'inbound');
        const from = invitation.remoteIdentity?.uri?.user || 'Unknown caller';
        const to = invitation.request?.to?.uri?.user || this.configuration.sipUsername;
        const providerCallId = await deriveOpenSIPSCallSid(sessionCallId(invitation), this.crypto);
        this.emit('incoming', {
            sessionId: invitation.id,
            from,
            to,
            providerCallId,
            displayName: invitation.remoteIdentity?.displayName || from,
        });
    }

    #trackSession(session, direction) {
        session.voicemlDirection = direction;
        session.voicemlMediaState = { muted: false, held: false };
        session.voicemlEstablished = false;
        this.sessions.set(session.id, session);
        session.stateChange.on((state) => {
            if (state === SessionState.Established) {
                session.voicemlEstablished = true;
                this.#attachRemoteAudio(session);
                deriveOpenSIPSCallSid(sessionCallId(session), this.crypto)
                    .then((providerCallId) => this.emit('connected', { sessionId: session.id, providerCallId }))
                    .catch((error) => this.emit('error', { sessionId: session.id, error }));
            } else if (state === SessionState.Terminated) {
                this.#finishSession(session);
            }
        });
    }

    // One terminal event per session. An outbound call that never established
    // failed (busy, no answer, declined); the SIP text is passed as detail only.
    #finishSession(session) {
        if (session.voicemlFinished) {
            return;
        }
        session.voicemlFinished = true;
        this.sessions.delete(session.id);
        const failed = !session.voicemlEstablished && session.voicemlDirection === 'outbound';
        this.emit('ended', {
            sessionId: session.id,
            reason: failed ? 'failed' : 'ended',
            detail: session.voicemlFailureDetail || null,
        });
    }

    #session(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session) {
            throw new Error('VoiceML call is no longer active');
        }
        return session;
    }

    async accept(sessionId) {
        const session = this.#session(sessionId);
        await session.accept({
            sessionDescriptionHandlerOptions: { constraints: this.#audioConstraints() },
        });
    }

    async decline(sessionId, statusCode = 603) {
        const session = this.#session(sessionId);
        if (typeof session.reject === 'function' && session.state !== SessionState.Established) {
            await session.reject({ statusCode });
        } else {
            await this.end(sessionId);
        }
    }

    async end(sessionId) {
        const session = this.#session(sessionId);
        if (session.state === SessionState.Established) {
            await session.bye();
        } else if (session.voicemlDirection === 'outbound' && typeof session.cancel === 'function') {
            await session.cancel();
        } else if (typeof session.reject === 'function') {
            await session.reject({ statusCode: 603 });
        } else if (typeof session.terminate === 'function') {
            await session.terminate();
        }
    }

    async mute(sessionId, muted) {
        const session = this.#session(sessionId);
        session.voicemlMediaState.muted = muted;
        this.#applyMediaState(session);
    }

    #applyMediaState(session) {
        const { muted, held } = session.voicemlMediaState;
        const peerConnection = session.sessionDescriptionHandler?.peerConnection;
        for (const sender of peerConnection?.getSenders?.() || []) {
            if (sender.track?.kind === 'audio') {
                sender.track.enabled = !muted && !held;
            }
        }
    }

    async hold(sessionId, held) {
        const session = this.#session(sessionId);
        if (session.voicemlMediaState.held === held || session.localHold === held) {
            return;
        }
        const accepted = new Promise((resolve, reject) => {
            session.voicemlHoldDelegate = { resolve, reject };
        });
        try {
            session.sessionDescriptionHandlerOptionsReInvite = {
                ...session.sessionDescriptionHandlerOptionsReInvite,
                hold: held,
            };
            const invitation = session.invite({
                requestDelegate: {
                    onAccept: () => session.voicemlHoldDelegate?.resolve(),
                    onReject: (response) => session.voicemlHoldDelegate?.reject(
                        new Error(`VoiceML hold renegotiation rejected (${response?.statusCode || 'unknown'})`),
                    ),
                },
            });
            await Promise.race([
                Promise.all([invitation, accepted]),
                timeoutAfter(HOLD_TIMEOUT_MS, 'VoiceML hold renegotiation timed out'),
            ]);
        } catch (error) {
            throw new Error(`VoiceML could not change hold state: ${error.message}`, { cause: error });
        } finally {
            delete session.voicemlHoldDelegate;
        }
        session.voicemlMediaState.held = held;
        this.#applyMediaState(session);
    }

    async sendDigits(sessionId, digits) {
        const session = this.#session(sessionId);
        const handler = session.sessionDescriptionHandler;
        if (typeof handler?.sendDtmf === 'function') {
            const sent = await handler.sendDtmf(digits, { duration: 100, interToneGap: 70 });
            if (!sent) {
                throw new Error('VoiceML could not send DTMF over the active audio stream');
            }
            return;
        }
        for (const digit of digits) {
            await session.info({
                requestOptions: {
                    body: {
                        contentType: 'application/dtmf-relay',
                        content: `Signal=${digit}\r\nDuration=100\r\n`,
                    },
                },
            });
        }
    }

    #audioConstraints() {
        return this.microphoneDeviceId
            ? { deviceId: { exact: this.microphoneDeviceId } }
            : true;
    }

    #attachRemoteAudio(session) {
        if (!this.audioElement || !this.MediaStream) {
            return;
        }
        const peerConnection = session.sessionDescriptionHandler?.peerConnection;
        const tracks = (peerConnection?.getReceivers?.() || [])
            .map((receiver) => receiver.track)
            .filter((track) => track?.kind === 'audio');
        if (tracks.length === 0) {
            return;
        }
        this.audioElement.srcObject = new this.MediaStream(tracks);
        const playback = this.audioElement.play?.();
        playback?.catch?.((error) => this.emit('error', { sessionId: session.id, error }));
    }

    async setSpeakerDevice(deviceId) {
        if (!this.audioElement?.setSinkId) {
            throw new Error('This browser does not support speaker selection');
        }
        await this.audioElement.setSinkId(deviceId);
    }

    async getSpeakerDevice() {
        return this.audioElement?.sinkId || '';
    }

    async setMicrophoneDevice(deviceId) {
        this.microphoneDeviceId = deviceId;
    }

    async getMicrophoneDevice() {
        return this.microphoneDeviceId;
    }
}
