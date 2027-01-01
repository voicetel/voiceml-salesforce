import {
    ActiveCallsResult,
    AgentConfigResult,
    AgentVendorStatusInfo,
    AudioDevice,
    AudioDevicesResult,
    CallResult,
    Constants,
    ContactsResult,
    GenericResult,
    HangupResult,
    InitResult,
    LogoutResult,
    HoldToggleResult,
    MuteToggleResult,
    ParticipantResult,
    Phone,
    PhoneContactsResult,
    RecordingToggleResult,
    SetAgentConfigResult,
    SharedCapabilitiesResult,
    SignedRecordingUrlResult,
    VoiceCapabilitiesResult,
    publishError,
    publishEvent,
} from '@salesforce/scv-connector-base';
import { activePhoneCalls, makePhoneCall, updatePhoneCallParty } from './call-model.js';
import { normalizeAgent, normalizeDestination, normalizeTenant } from './config.js';
import { ConnectorError, requireCondition, VOICE_ERROR_TYPE } from './errors.js';
import { DEVICE_ACTIVE_ELSEWHERE } from './softphone/tab-lock.js';

const TERMINAL_REASON = 'ended';

let lastRegistrationSequence = 0;

function nextRegistrationSequence() {
    lastRegistrationSequence = Math.max(Date.now(), lastRegistrationSequence + 1);
    return lastRegistrationSequence;
}

function recordingSidFromUrl(value) {
    if (!value) {
        return null;
    }
    if (/^RE[0-9a-f]{32}$/i.test(value)) {
        return value;
    }
    return value.match(/\/Recordings\/(RE[0-9a-f]{32})(?:\/|\b)/i)?.[1] || null;
}

export class VoiceMLSdk {
    #authGeneration = 0;
    #logoutPromise = null;
    #takeover = null;

    constructor({
        api,
        softphone,
        connectorOrigin = globalThis.location?.origin || '',
        // Bound on purpose: it is invoked as this.idGenerator(), and an unbound
        // Crypto method rejects any other `this`.
        idGenerator = () => globalThis.crypto.randomUUID(),
        publish = publishEvent,
        publishFailure = publishError,
        now = () => new Date(),
        clearSession = null,
        logoutTimeoutMs = 10000,
        setTimer = (callback, milliseconds) => setTimeout(callback, milliseconds),
        clearTimer = (timer) => clearTimeout(timer),
        orphanCleanupTimeoutMs = 5000,
    } = {}) {
        if (!api || !softphone) {
            throw new Error('api and softphone are required');
        }
        this.api = api;
        this.softphone = softphone;
        this.connectorOrigin = connectorOrigin;
        this.idGenerator = idGenerator;
        this.publish = publish;
        this.publishFailure = publishFailure;
        this.now = now;
        this.clearSession = clearSession;
        this.logoutTimeoutMs = logoutTimeoutMs;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.orphanCleanupTimeoutMs = orphanCleanupTimeoutMs;
        this.calls = new Map();
        this.sessions = new Map();
        this.pendingTranscripts = new Map();
        this.transcriptMessageIds = new Set();
        this.callCenterConfig = {};
        this.agentStatus = Constants.AGENT_STATUS.OFFLINE;
        this.agentConfig = {
            phones: [Constants.PHONE_TYPE.SOFT_PHONE],
            selectedPhone: new Phone({ type: Constants.PHONE_TYPE.SOFT_PHONE }),
            speakerDeviceId: '',
            microphoneDeviceId: '',
        };
        this.unsubscribers = [
            softphone.on('incoming', (event) => this.#runEvent(() => this.handleIncoming(event))),
            softphone.on('connected', (event) => this.#runEvent(() => this.handleConnected(event))),
            softphone.on('identified', (event) => this.handleIdentified(event)),
            softphone.on('reconnected', (event) => this.#runEvent(() => this.handleReconnected(event))),
            softphone.on('ended', (event) => this.#runEvent(() => this.handleEnded(event))),
            softphone.on('transcription', (event) => this.#runEvent(() => this.handleTranscription(event))),
            softphone.on('recording', (event) => this.#runEvent(() => this.handleRecording(event))),
            softphone.on('error', (event) => this.handleSoftphoneError(event)),
            softphone.on('unregistered', () => this.handleUnregistered()),
            softphone.on('call-state', (event) => this.#syncHoldStates(event)),
            softphone.on('hardware-mute', (event) => this.#runEvent(() => this.#handleHardwareMute(event))),
            softphone.on('hardware-hangup', () => this.#runEvent(() => this.#handleHardwareHangup())),
            softphone.on('rtc-message-send', (event) => this.#runEvent(() => this.handleRtcMessageSend(event))),
            softphone.on('text-receipt', (receipt) => this.#runEvent(() => this.handleTextReceipt(receipt))),
        ];
    }

    async handleRtcMessageSend(event) {
        try {
            const sent = await this.softphone.sendText(event.to, event.text, { id: event.id });
            await this.api.rtcMessageResult?.(event.commandId, { ok: true, id: sent.id, to: sent.to });
        } catch (error) {
            await this.api.rtcMessageResult?.(event.commandId, {
                ok: false,
                error: error?.message || 'RTC text send failed',
                code: error?.code || 'RTC_SEND_FAILED',
            }).catch(() => {});
            throw error;
        }
    }

    async handleTextReceipt(receipt) {
        await this.api.rtcInboundReceipt?.(receipt);
    }

    #runEvent(handler) {
        return handler().catch((error) => this.reportError(error));
    }

    #syncHoldStates(event = {}) {
        for (const state of event.states || []) {
            const record = this.#recordBySession(state.sessionId);
            if (!record || record.phoneCall.state === Constants.CALL_STATE.ENDED) {
                continue;
            }
            const onHold = Boolean(state.onHold);
            if (record.phoneCall.callInfo.isOnHold === onHold) {
                continue;
            }
            record.phoneCall.callInfo.isOnHold = onHold;
            this.#emit({
                eventType: Constants.VOICE_EVENT_TYPE.HOLD_TOGGLE,
                payload: new HoldToggleResult({
                    calls: [record.phoneCall],
                    isCustomerOnHold: onHold,
                    isCallMerged: false,
                }),
            });
        }
    }

    async #handleHardwareMute({ muted }) {
        const record = [...this.calls.values()].find((item) => item.phoneCall.state === Constants.CALL_STATE.CONNECTED
            && !item.phoneCall.callInfo.isOnHold);
        if (!record) {
            return;
        }
        const result = muted ? await this.mute(record.phoneCall) : await this.unmute(record.phoneCall);
        this.#emit({ eventType: Constants.VOICE_EVENT_TYPE.MUTE_TOGGLE, payload: result });
    }

    async #handleHardwareHangup() {
        const record = [...this.calls.values()].find((item) => item.phoneCall.state !== Constants.CALL_STATE.ENDED
            && !item.phoneCall.callInfo.isOnHold);
        if (record) {
            await this.endCall(record.phoneCall);
        }
    }

    // TURN credentials expire (an hour by default) long before an agent
    // session does. Refresh them before call setup; the RTC adapter passes the
    // latest list to each new call through the SDK's per-call RTC configuration.
    // A failed refresh keeps the servers already configured.
    async #refreshIceServers() {
        if (typeof this.api.config !== 'function' || typeof this.softphone.updateIceServers !== 'function') {
            return;
        }
        try {
            const { iceServers } = await this.api.config();
            if (Array.isArray(iceServers) && iceServers.length > 0) {
                this.softphone.updateIceServers(iceServers);
            }
        } catch {
            // Keep the ICE servers already configured.
        }
    }

    reportError(error, eventType = Constants.VOICE_EVENT_TYPE.SOFTPHONE_ERROR) {
        try {
            this.publishFailure({ eventType, error });
        } catch (publishError) {
            this.#logPublishFailure(publishError);
        }
    }

    // Salesforce's channel is absent in a standalone tab and can disappear in an
    // iframe. A failed publish must never surface as an unhandled rejection.
    #emit(event) {
        let result;
        try {
            result = this.publish(event);
        } catch (error) {
            this.#logPublishFailure(error);
            return;
        }
        if (result && typeof result.catch === 'function') {
            result.catch((error) => this.#logPublishFailure(error));
        }
    }

    #logPublishFailure(error) {
        console.error('VoiceML connector could not publish a Salesforce event:', error?.message || error);
    }

    get initialized() {
        return Boolean(this.agent && this.api.hasSession);
    }

    get ready() {
        return this.initialized && this.api.hasSession && this.softphone.ready;
    }

    #registered() {
        return typeof this.softphone.registered === 'boolean' ? this.softphone.registered : this.softphone.ready;
    }

    #activateSoftphone() {
        const activated = this.softphone.activate?.();
        return activated !== false && this.#registered();
    }

    // A tab closed or reloaded mid-call leaves its Salesforce Voice Call marked
    // active. Once this tab holds the agent's Device, and before it accepts a
    // call, the backend closes those. Bounded: activation never waits long on it.
    async #closeOrphans(tenant) {
        if (!tenant || typeof this.api.closeOrphanedVoiceCalls !== 'function') {
            return;
        }
        const keep = [...this.calls.values()]
            .map((record) => record.phoneCall.callAttributes?.voiceCallId)
            .filter(Boolean);
        let timer = null;
        try {
            await Promise.race([
                this.api.closeOrphanedVoiceCalls(tenant, keep),
                new Promise((resolve) => {
                    timer = this.setTimer(resolve, this.orphanCleanupTimeoutMs);
                    timer?.unref?.();
                }),
            ]);
        } catch (error) {
            console.warn('VoiceML connector could not close orphaned Voice Calls:', error?.message || error);
        } finally {
            if (timer !== null) {
                this.clearTimer(timer);
            }
        }
    }

    #cancelTakeover() {
        this.#takeover?.abort();
        this.#takeover = null;
    }

    // Another tab holds this agent's Device. Wait for it to let go (closed,
    // reloaded or signed out), then register here and report the login.
    #awaitTakeover(generation) {
        const identity = this.softphone.configuration?.identity;
        if (!identity || typeof this.softphone.waitForDeviceAvailable !== 'function') {
            return;
        }
        this.#cancelTakeover();
        const controller = new AbortController();
        this.#takeover = controller;
        const attempt = async () => {
            await this.softphone.waitForDeviceAvailable(identity, { signal: controller.signal });
            if (this.#takeover !== controller || generation !== this.#authGeneration || !this.api.hasSession) {
                return;
            }
            try {
                const started = await this.softphone.start(this.softphone.configuration, { deferActivation: true });
                if (started === false || this.#takeover !== controller || generation !== this.#authGeneration) {
                    return;
                }
            } catch (error) {
                if (error?.code === DEVICE_ACTIVE_ELSEWHERE && this.#takeover === controller) {
                    // A third tab won the race; keep waiting behind it.
                    await attempt();
                    return;
                }
                if (this.#takeover === controller && generation === this.#authGeneration) {
                    this.#takeover = null;
                    this.loginFailed(error);
                }
                return;
            }
            this.#takeover = null;
            await this.completeLogin({ skipStart: true });
        };
        attempt().catch(() => {});
    }

    #staleInitResult() {
        return new InitResult({ showLogin: !this.api.hasSession || !this.softphone.ready });
    }

    async init(callCenterConfig) {
        const logout = this.#logoutPromise;
        if (logout) {
            await logout;
        }
        const generation = ++this.#authGeneration;
        this.#cancelTakeover();
        const nextConfig = callCenterConfig || {};
        const tenant = normalizeTenant(nextConfig);
        const agent = normalizeAgent(nextConfig, this.softphone.configuration || {});
        if (this.api.hasSession) {
            try {
                const started = await this.softphone.start(this.softphone.configuration, { deferActivation: true });
                if (generation !== this.#authGeneration || started === false) {
                    return this.#staleInitResult();
                }
                if (!this.#registered()) {
                    throw new Error('VoiceML Device is not registered');
                }
                this.callCenterConfig = nextConfig;
                this.tenant = tenant;
                this.agent = agent;
                await this.#closeOrphans(tenant);
                if (generation !== this.#authGeneration) {
                    return this.#staleInitResult();
                }
                if (!this.#activateSoftphone()) {
                    throw new Error('VoiceML Device could not be activated');
                }
                await this.#refreshIceServers();
                this.agentStatus = Constants.AGENT_STATUS.ONLINE;
                this.#flushPendingTranscripts();
                return new InitResult({});
            } catch (error) {
                if (generation !== this.#authGeneration) {
                    return this.#staleInitResult();
                }
                if (error?.code === DEVICE_ACTIVE_ELSEWHERE) {
                    this.#awaitTakeover(generation);
                }
                this.callCenterConfig = nextConfig;
                this.tenant = tenant;
                this.agent = agent;
                this.reportError(error, Constants.SHARED_EVENT_TYPE.LOGIN_RESULT);
                return new InitResult({ showLogin: true });
            }
        }
        if (generation === this.#authGeneration) {
            this.callCenterConfig = nextConfig;
            this.tenant = tenant;
            this.agent = agent;
        }
        return new InitResult({ showLogin: true });
    }

    async completeLogin({ skipStart = false } = {}) {
        const logout = this.#logoutPromise;
        if (logout) {
            await logout;
        }
        const generation = ++this.#authGeneration;
        try {
            if (!this.api.hasSession) {
                throw new Error('VoiceML agent session is required');
            }
            const agent = normalizeAgent(this.callCenterConfig, this.softphone.configuration || {});
            if (!skipStart) {
                const started = await this.softphone.start(this.softphone.configuration, { deferActivation: true });
                if (generation !== this.#authGeneration || started === false) {
                    return 'superseded';
                }
            }
            if (generation !== this.#authGeneration) {
                return 'superseded';
            }
            if (!this.#registered()) {
                throw new Error('VoiceML Device is not registered');
            }
            this.agent = agent;
            await this.#closeOrphans(this.tenant);
            if (generation !== this.#authGeneration) {
                return 'superseded';
            }
            if (!this.#activateSoftphone()) {
                throw new Error('VoiceML Device could not be activated');
            }
            await this.#refreshIceServers();
            this.agentStatus = Constants.AGENT_STATUS.ONLINE;
            this.#flushPendingTranscripts();
            this.#emit({
                eventType: Constants.SHARED_EVENT_TYPE.LOGIN_RESULT,
                payload: new GenericResult({ success: true }),
            });
            return true;
        } catch (error) {
            if (generation !== this.#authGeneration) {
                return 'superseded';
            }
            this.loginFailed(error);
            return false;
        }
    }

    loginFailed(error) {
        this.reportError(error, Constants.SHARED_EVENT_TYPE.LOGIN_RESULT);
        this.#emit({
            eventType: Constants.SHARED_EVENT_TYPE.LOGIN_RESULT,
            payload: new GenericResult({ success: false }),
        });
    }

    logout() {
        if (this.#logoutPromise) {
            return this.#logoutPromise;
        }
        // Once logout starts, newer init/login operations wait for it. The old
        // server session must never be reused after the server revoked it.
        this.#authGeneration += 1;
        this.#cancelTakeover();
        const operation = this.#performLogout();
        this.#logoutPromise = operation;
        const clear = () => {
            if (this.#logoutPromise === operation) {
                this.#logoutPromise = null;
            }
        };
        operation.then(clear, clear);
        return operation;
    }

    async #waitForRevocation(request) {
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = this.setTimer(() => {
                const seconds = Math.ceil(this.logoutTimeoutMs / 1000);
                reject(new Error(`VoiceML server logout did not complete within ${seconds} second${seconds === 1 ? '' : 's'}; the local session was cleared`));
            }, this.logoutTimeoutMs);
            timer?.unref?.();
        });
        try {
            return await Promise.race([request, timeout]);
        } finally {
            if (timer !== null) {
                this.clearTimer(timer);
            }
        }
    }

    async #performLogout() {
        const api = this.api;
        const errors = [];
        // Start both operations without awaiting either one. In particular, a
        // stalled Device stop cannot gate revocation, local cleanup or the timer.
        let stop;
        try {
            stop = this.softphone.stop();
        } catch (error) {
            stop = Promise.reject(error);
        }
        const hadSession = api.hasSession;
        let revocation;
        try {
            revocation = hadSession ? api.logout() : Promise.resolve();
        } catch (error) {
            revocation = Promise.reject(error);
        }

        // Clear local authority immediately after starting both operations.
        try {
            api.setSession(null);
        } catch (error) {
            errors.push(error);
        }
        try {
            this.clearSession?.();
        } catch (error) {
            errors.push(error);
        }
        this.agent = null;
        this.agentStatus = Constants.AGENT_STATUS.OFFLINE;
        this.agentStatusInfo = null;
        try {
            const results = await this.#waitForRevocation(Promise.allSettled([stop, revocation]));
            for (const result of results) {
                if (result.status === 'rejected') {
                    errors.push(result.reason);
                }
            }
        } catch (error) {
            errors.push(error);
        }
        const success = errors.length === 0;
        if (!success) {
            this.reportError(errors[0], Constants.SHARED_EVENT_TYPE.LOGOUT_RESULT);
        }
        return new LogoutResult({ success });
    }

    async setAgentStatus(agentStatus, statusInfo) {
        this.agentStatus = agentStatus;
        this.agentStatusInfo = statusInfo;
        return new GenericResult({ success: true });
    }

    // The SDK validates GET_AGENT_STATUS responses as AgentVendorStatusInfo.
    getAgentStatus() {
        const statusTypes = {
            [Constants.AGENT_STATUS.ONLINE]: 'routable',
            [Constants.AGENT_STATUS.ACW]: 'not_routable',
        };
        return new AgentVendorStatusInfo({
            statusId: this.agentStatus,
            statusType: statusTypes[this.agentStatus] || 'offline',
            statusName: this.agentStatus,
        });
    }

    getAgentConfig() {
        return new AgentConfigResult(this.agentConfig);
    }

    async setAgentConfig(config = {}) {
        if (config.selectedPhone && config.selectedPhone.type !== Constants.PHONE_TYPE.SOFT_PHONE) {
            throw new ConnectorError(
                'This connector supports the WebRTC softphone only',
                VOICE_ERROR_TYPE.CAN_NOT_SET_AGENT_CONFIG,
            );
        }
        if (config.speakerDeviceId !== undefined && this.softphone.setSpeakerDevice) {
            await this.softphone.setSpeakerDevice(config.speakerDeviceId);
        }
        if (config.microphoneDeviceId !== undefined && this.softphone.setMicrophoneDevice) {
            await this.softphone.setMicrophoneDevice(config.microphoneDeviceId);
        }
        this.agentConfig = { ...this.agentConfig, ...config };
        return new SetAgentConfigResult({ success: true });
    }

    getSharedCapabilities() {
        return new SharedCapabilitiesResult({
            debugEnabled: true,
            hasContactSearch: false,
            hasAgentAvailability: false,
            hasQueueWaitTime: false,
            hasTransferToOmniFlow: false,
            hasPendingStatusChange: false,
        });
    }

    getVoiceCapabilities() {
        const controls = this.softphone.capabilities || {};
        return new VoiceCapabilitiesResult({
            hasMute: true,
            hasRecord: true,
            hasMerge: true,
            hasSwap: Boolean(controls.swap),
            hasBlindTransfer: true,
            hasSignedRecordingUrl: true,
            supportsMos: false,
            hasSupervisorListenIn: false,
            hasSupervisorBargeIn: false,
            hasPhoneBook: false,
            canConsult: Boolean(controls.consult),
            hasGetExternalSpeakerDeviceSetting: Boolean(this.softphone.getSpeakerDevice),
            hasSetExternalSpeakerDeviceSetting: Boolean(this.softphone.setSpeakerDevice),
            hasGetExternalMicrophoneDeviceSetting: Boolean(this.softphone.getMicrophoneDevice),
            hasSetExternalMicrophoneDeviceSetting: Boolean(this.softphone.setMicrophoneDevice),
        });
    }

    getActiveCalls() {
        return new ActiveCallsResult({ activeCalls: activePhoneCalls(this.calls) });
    }

    getContacts() {
        return new ContactsResult({ contacts: [], contactTypes: [Constants.CONTACT_TYPE.PHONENUMBER] });
    }

    getPhoneContacts() {
        return new PhoneContactsResult({ contacts: [], contactTypes: [Constants.CONTACT_TYPE.PHONENUMBER] });
    }

    async getAudioDevices() {
        if (!globalThis.navigator?.mediaDevices?.enumerateDevices) {
            return new AudioDevicesResult({ audioDevices: [] });
        }
        const devices = await globalThis.navigator.mediaDevices.enumerateDevices();
        return new AudioDevicesResult({
            audioDevices: devices.map((device) => new AudioDevice({
                deviceId: device.deviceId,
                kind: device.kind,
                label: device.label,
                groupId: device.groupId,
            })),
        });
    }

    onAgentWorkEvent() {
        return Promise.resolve();
    }

    handleMessage() {
        return Promise.resolve();
    }

    #newRecord(callType, destination, providerCallId, additionalFields) {
        const callId = `scv-${this.idGenerator()}`;
        const phoneCall = makePhoneCall({
            callId,
            callType,
            phoneNumber: destination,
            agent: this.agent,
            providerCallId,
            additionalFields,
        });
        const record = {
            phoneCall,
            callId,
            sessionId: null,
            providerCallId: providerCallId || null,
            providerCallIds: new Set(providerCallId ? [providerCallId] : []),
            originalProviderCallId: providerCallId || null,
            originalFrom: phoneCall.phoneNumber,
            refusalPending: false,
            providerRegisteredSequence: 0,
            providerRegistrationSequence: 0,
            providerRegistrationPending: false,
            providerRegistrationSid: null,
            providerRegistration: Promise.resolve(),
            reconnectedQueue: Promise.resolve(),
            reconnectedGeneration: 0,
            startedAt: this.now(),
            answeredAt: null,
            endedAt: null,
            recordingSid: null,
            recordingPaused: false,
            finalization: null,
            hangupPublished: false,
            suppressNextConnected: false,
            suppressProviderHangup: false,
            endDetail: null,
        };
        this.calls.set(callId, record);
        return record;
    }

    #record(callOrId) {
        if (!callOrId) {
            const active = activePhoneCalls(this.calls);
            if (active.length === 0) {
                throw new ConnectorError('No active VoiceML call');
            }
            return this.calls.get(active[0].callId);
        }
        const callId = typeof callOrId === 'string' ? callOrId : callOrId.callId;
        const record = this.calls.get(callId);
        if (!record) {
            throw new ConnectorError(`Unknown VoiceML call: ${callId || 'not initialized'}`);
        }
        return record;
    }

    #recordBySession(sessionId) {
        const callId = this.sessions.get(sessionId);
        return callId ? this.calls.get(callId) : null;
    }

    #recordByEvent(event) {
        if (event.sessionId) {
            const record = this.#recordBySession(event.sessionId);
            if (record) {
                return record;
            }
        }
        if (event.providerCallId) {
            return [...this.calls.values()].find((record) => record.providerCallId === event.providerCallId
                || record.providerCallIds?.has(event.providerCallId)) || null;
        }
        return null;
    }

    #bindSession(record, sessionId, providerCallId, { register = true } = {}) {
        if (sessionId) {
            record.sessionId = sessionId;
            this.sessions.set(sessionId, record.callId);
        }
        if (providerCallId) {
            record.providerCallId = providerCallId;
            record.providerCallIds.add(providerCallId);
            if (register) {
                this.#registerProviderCall(record);
            }
        }
    }

    #registerProviderCall(record, callSid = record.providerCallId, generation = null) {
        if (!callSid || record.phoneCall.state === Constants.CALL_STATE.ENDED) {
            return record.providerRegistration || Promise.resolve();
        }
        if (record.providerRegistrationPending && record.providerRegistrationSid === callSid) {
            return record.providerRegistration;
        }
        if (!record.providerRegistrationPending && record.providerRegistered === callSid && record.providerCallId === callSid) {
            return record.providerRegistration || Promise.resolve();
        }
        const sequence = nextRegistrationSequence();
        record.providerRegistrationSequence = sequence;
        record.providerRegistrationPending = true;
        record.providerRegistrationSid = callSid;
        const previous = record.providerRegistration || Promise.resolve();
        const registration = previous.catch(() => {}).then(async () => {
            if (record.providerRegistered === callSid && record.providerRegisteredSequence >= sequence) {
                return;
            }
            if (generation !== null && record.reconnectedGeneration !== generation) {
                return;
            }
            await this.api.registerProviderCall?.(callSid, record.callId, sequence);
            // Only a confirmed response makes this SID registered. A failure
            // leaves it retryable by a later identification or callback.
            record.providerRegistered = callSid;
            record.providerRegisteredSequence = sequence;
        }).finally(() => {
            if (record.providerRegistrationSid === callSid && record.providerRegistrationSequence === sequence) {
                record.providerRegistrationPending = false;
                record.providerRegistrationSid = null;
            }
        });
        record.providerRegistration = registration.catch((error) => this.reportError(error));
        return record.providerRegistration;
    }

    #voiceCallPayload(record, initiationMethod) {
        return {
            vendorCallKey: record.callId,
            initiationMethod,
            to: record.phoneCall.toContact?.phoneNumber || this.agent.callerId,
            from: record.phoneCall.fromContact?.phoneNumber || record.phoneCall.phoneNumber,
            startTime: record.startedAt.toISOString(),
            participants: [{
                participantKey: record.phoneCall.phoneNumber,
                type: 'END_USER',
            }],
        };
    }

    // SCRT is optional: a standalone tab has no Salesforce contact center.
    #scrtTarget(record) {
        const voiceCallId = record.phoneCall.callAttributes.voiceCallId;
        return this.tenant && voiceCallId ? { tenant: this.tenant, voiceCallId } : null;
    }

    async dial(contact, dialOptions = {}) {
        requireCondition(this.ready, 'VoiceML agent is not initialized', Constants.VOICE_ERROR_TYPE.AGENT_NOT_INITIALIZED);
        const active = activePhoneCalls(this.calls);
        const additional = active.length > 0;
        if (additional) {
            const controls = this.softphone.capabilities || {};
            const allConnected = active.every((call) => call.state === Constants.CALL_STATE.CONNECTED);
            requireCondition(active.length < 2 && allConnected && controls.multiCall, 'Agent already has an active call', Constants.VOICE_ERROR_TYPE.AGENT_AT_MAXIMUM_CAPACITY);
        }
        const destination = normalizeDestination(contact);
        const callType = dialOptions.isCallback ? Constants.CALL_TYPE.DIALED_CALLBACK : Constants.CALL_TYPE.OUTBOUND;
        const record = this.#newRecord(callType, destination, null, contact.additionalFields);
        try {
            await this.#refreshIceServers();
            const voiceCall = this.tenant ? await this.api.createVoiceCall(this.tenant, this.#voiceCallPayload(record, 'Outbound')) : null;
            record.phoneCall.callAttributes.voiceCallId = voiceCall?.voiceCallId;
            const session = await this.softphone.dial({
                destination,
                callerId: this.agent.callerId,
                vendorCallKey: record.callId,
                additional,
            });
            this.#bindSession(record, session.sessionId, session.providerCallId);
            return new CallResult({ call: record.phoneCall });
        } catch (error) {
            record.suppressProviderHangup = true;
            await this.finalizeCall(record, TERMINAL_REASON);
            throw error;
        }
    }

    async consult(call, contact) {
        requireCondition(this.ready, 'VoiceML agent is not initialized', Constants.VOICE_ERROR_TYPE.AGENT_NOT_INITIALIZED);
        const original = this.#record(call);
        const controls = this.softphone.capabilities || {};
        requireCondition(original.phoneCall.state === Constants.CALL_STATE.CONNECTED
            && activePhoneCalls(this.calls).length < 2 && controls.consult,
        'Consults are not available for this call', Constants.VOICE_ERROR_TYPE.CAN_NOT_SWAP_PARTICIPANTS);
        const destination = normalizeDestination(contact);
        const record = this.#newRecord(Constants.CALL_TYPE.CONSULT, destination, null, contact.additionalFields);
        try {
            await this.#refreshIceServers();
            const voiceCall = this.tenant ? await this.api.createVoiceCall(this.tenant, this.#voiceCallPayload(record, 'Outbound')) : null;
            record.phoneCall.callAttributes.voiceCallId = voiceCall?.voiceCallId;
            const session = await this.softphone.consult(original.sessionId, {
                destination,
                callerId: this.agent.callerId,
                vendorCallKey: record.callId,
            });
            this.#bindSession(record, session.sessionId, session.providerCallId);
            return new CallResult({ call: record.phoneCall });
        } catch (error) {
            record.suppressProviderHangup = true;
            await this.finalizeCall(record, TERMINAL_REASON);
            throw error;
        }
    }

    async cancelConsult(call) {
        const record = this.#record(call);
        await this.softphone.cancelConsult(record.sessionId);
        await this.finalizeCall(record, TERMINAL_REASON);
        return new GenericResult({ success: true });
    }

    async swap(callToHold, callToResume) {
        const holdRecord = this.#record(callToHold);
        const resumeRecord = this.#record(callToResume || callToHold);
        const controls = this.softphone.capabilities || {};
        requireCondition(controls.swap, 'Call swapping is not supported by this transport', Constants.VOICE_ERROR_TYPE.CAN_NOT_SWAP_PARTICIPANTS);
        await this.softphone.swap(resumeRecord.sessionId);
        return new HoldToggleResult({
            calls: [...new Set([holdRecord.phoneCall, resumeRecord.phoneCall])],
            isCustomerOnHold: false,
            isCallMerged: false,
        });
    }

    async handleIncoming(event) {
        requireCondition(this.ready, 'VoiceML agent is not initialized', Constants.VOICE_ERROR_TYPE.AGENT_NOT_INITIALIZED);
        const active = activePhoneCalls(this.calls);
        if (active.length > 0) {
            const controls = this.softphone.capabilities || {};
            const canWait = active.length < 2 && controls.callWaiting
                && active.every((call) => call.state === Constants.CALL_STATE.CONNECTED);
            if (!canWait) {
                await this.softphone.decline(event.sessionId, 486);
                return;
            }
        }
        const record = this.#newRecord(Constants.CALL_TYPE.INBOUND, event.from, event.providerCallId, event.additionalFields);
        record.accountSid = event.accountSid || null;
        this.#bindSession(record, event.sessionId, event.providerCallId, { register: false });
        try {
            // The backend refuses a Voice Call for a leg of another account.
            const payload = {
                ...this.#voiceCallPayload(record, 'Inbound'),
                ...(record.accountSid ? { accountSid: record.accountSid } : {}),
            };
            const voiceCall = this.tenant ? await this.api.createVoiceCall(this.tenant, payload) : null;
            record.phoneCall.callAttributes.voiceCallId = voiceCall?.voiceCallId;
            if (record.phoneCall.state !== Constants.CALL_STATE.ENDED) {
                this.#registerProviderCall(record);
            }
            if (record.phoneCall.state === Constants.CALL_STATE.ENDED) {
                // The caller can cancel while SCRT creation is in flight. The
                // first finalization had no VoiceCall ID yet; now that it exists,
                // complete that record instead of publishing a late CALL_STARTED.
                await record.finalization;
                await this.#updateScrt(record, this.#finalUpdate(record));
                return;
            }
            this.#emit({
                eventType: Constants.VOICE_EVENT_TYPE.CALL_STARTED,
                payload: new CallResult({ call: record.phoneCall }),
            });
        } catch (error) {
            record.suppressProviderHangup = true;
            if (record.phoneCall.state !== Constants.CALL_STATE.ENDED) {
                await this.softphone.decline(event.sessionId, 503);
            }
            await this.finalizeCall(record, TERMINAL_REASON);
            throw error;
        }
    }

    async acceptCall(call) {
        const record = this.#record(call);
        record.suppressNextConnected = true;
        await this.#refreshIceServers();
        await this.softphone.accept(record.sessionId);
        this.#markConnected(record);
        return new CallResult({ call: record.phoneCall });
    }

    #markConnected(record, providerCallId) {
        if (providerCallId) {
            record.providerCallId = providerCallId;
            record.providerCallIds.add(providerCallId);
            record.originalProviderCallId = providerCallId;
            record.originalFrom = record.phoneCall.phoneNumber;
        }
        record.answeredAt ||= this.now();
        record.phoneCall.state = Constants.CALL_STATE.CONNECTED;
        record.phoneCall.callInfo.holdEnabled = true;
        record.phoneCall.callInfo.callStateTimestamp = record.answeredAt;
    }

    handleIdentified(event) {
        const record = this.#recordBySession(event.sessionId);
        if (record && record.phoneCall.state !== Constants.CALL_STATE.ENDED) {
            this.#bindSession(record, event.sessionId, event.providerCallId);
        }
    }

    // A far-end transfer stays one Salesforce Voice Call and one connected
    // call; the provider CallSid and the party on the line are re-synced and a
    // CALL_UPDATED refreshes Salesforce. A refused transfer restores the old
    // parameters, so neither changes and no update is emitted.
    handleReconnected(event = {}) {
        const record = this.#recordBySession(event.sessionId);
        if (!record || record.phoneCall.state === Constants.CALL_STATE.ENDED) {
            return Promise.resolve();
        }
        const generation = ++record.reconnectedGeneration;
        const run = async () => {
            const providerCallId = typeof event.providerCallId === 'string' && event.providerCallId !== ''
                ? event.providerCallId
                : null;
            const from = typeof event.from === 'string' ? event.from.trim() : '';
            const providerChanged = event.providerCallId !== undefined && record.providerCallId !== providerCallId;
            const partyChanged = from !== '' && from !== record.phoneCall.phoneNumber;
            const matchesOriginal = record.refusalPending
                && record.originalProviderCallId === providerCallId
                && (from === record.originalFrom || (!from && !record.originalFrom));
            if (matchesOriginal) {
                const changed = record.providerCallId !== providerCallId || record.phoneCall.phoneNumber !== from;
                record.providerCallId = record.originalProviderCallId;
                record.refusalPending = false;
                if (changed) {
                    updatePhoneCallParty(record.phoneCall, {
                        phoneNumber: record.originalFrom,
                        providerCallId: record.originalProviderCallId,
                    });
                }
                if (providerCallId) {
                    // If the replacement registration already completed, restore
                    // the original SID silently. If it was still pending, the
                    // generation check above cancels it and this is a no-op.
                    await this.#registerProviderCall(record, providerCallId, generation);
                }
                return;
            }
            if (!providerChanged && !partyChanged) {
                return;
            }
            if (providerChanged) {
                record.providerCallId = providerCallId;
                record.providerCallIds.add(providerCallId);
            }
            if (providerCallId) {
                await this.#registerProviderCall(record, providerCallId, generation);
            }
            if (record.reconnectedGeneration !== generation || record.providerCallId !== providerCallId) {
                return;
            }
            record.originalProviderCallId = providerCallId;
            record.originalFrom = from || record.phoneCall.phoneNumber;
            record.refusalPending = false;
            updatePhoneCallParty(record.phoneCall, {
                phoneNumber: partyChanged ? from : record.phoneCall.phoneNumber,
                providerCallId: providerCallId ?? record.providerCallId,
            });
            this.#emit({
                eventType: Constants.VOICE_EVENT_TYPE.CALL_UPDATED,
                payload: new CallResult({ call: record.phoneCall }),
            });
        };
        const result = record.reconnectedQueue.then(run, run);
        record.reconnectedQueue = result.catch(() => {});
        return result;
    }

    async handleConnected(event) {
        const record = this.#recordBySession(event.sessionId);
        if (!record || record.phoneCall.state === Constants.CALL_STATE.ENDED) {
            return;
        }
        this.#markConnected(record, event.providerCallId);
        record.refusalPending = false;
        if (record.suppressNextConnected) {
            record.suppressNextConnected = false;
            return;
        }
        this.#emit({
            eventType: Constants.VOICE_EVENT_TYPE.CALL_CONNECTED,
            payload: new CallResult({ call: record.phoneCall }),
        });
    }

    async declineCall(call) {
        const record = this.#record(call);
        record.suppressProviderHangup = true;
        await this.softphone.decline(record.sessionId, 603);
        await this.finalizeCall(record, TERMINAL_REASON);
        return new CallResult({ call: record.phoneCall });
    }

    async endCall(call, agentStatus) {
        const record = this.#record(call);
        record.suppressProviderHangup = true;
        await this.softphone.end(record.sessionId);
        await this.finalizeCall(record, TERMINAL_REASON, agentStatus);
        return new HangupResult({ calls: [record.phoneCall] });
    }

    // Only the SDK's two reason values are published. A call the network failed
    // before anyone answered ends with `error`; the provider's own text is kept
    // off the wire. An agent command already owns its call's outcome.
    async handleEnded(event) {
        const record = this.#recordByEvent(event);
        if (record) {
            const failed = !record.answeredAt && event.reason === 'failed' && !record.suppressProviderHangup;
            record.endDetail = event.detail || null;
            await this.finalizeCall(record, failed ? Constants.HANGUP_REASON.PHONE_CALL_ERROR : TERMINAL_REASON);
        }
    }

    // The official SDK reports registration loss and performs reconnection.
    handleUnregistered() {
        if (this.agentStatus !== Constants.AGENT_STATUS.OFFLINE) {
            this.reportError(new ConnectorError('VoiceML registration was lost; waiting for the SDK to reconnect'));
        }
    }

    finalizeCall(record, reason = TERMINAL_REASON, agentStatus) {
        if (!record.finalization) {
            record.finalization = this.#finalizeCall(record, reason, agentStatus);
        }
        return record.finalization;
    }

    async #finalizeCall(record, reason, agentStatus) {
        record.endedAt ||= this.now();
        record.phoneCall.state = Constants.CALL_STATE.ENDED;
        record.phoneCall.callInfo.holdEnabled = false;
        record.phoneCall.callInfo.isOnHold = false;
        record.phoneCall.reason = reason;
        record.phoneCall.agentStatus = agentStatus;
        record.phoneCall.callInfo.callStateTimestamp = record.endedAt;
        if (!record.hangupPublished && !record.suppressProviderHangup) {
            record.hangupPublished = true;
            this.#emit({
                eventType: Constants.VOICE_EVENT_TYPE.HANGUP,
                payload: new HangupResult({ calls: [record.phoneCall] }),
            });
        }
        await this.#updateScrt(record, this.#finalUpdate(record));
        this.#emit({
            eventType: Constants.VOICE_EVENT_TYPE.AFTER_CALL_WORK_STARTED,
            payload: { callId: record.callId },
        });
    }

    #finalUpdate(record) {
        const update = {
            isActiveCall: false,
            endTime: record.endedAt.toISOString(),
        };
        if (record.answeredAt) {
            update.agentInteractionDuration = Math.max(0, Math.round((record.endedAt - record.answeredAt) / 1000));
        }
        return update;
    }

    async #updateScrt(record, update) {
        const scrt = this.#scrtTarget(record);
        if (!scrt) {
            return;
        }
        try {
            await this.api.updateVoiceCall(scrt.tenant, scrt.voiceCallId, update);
        } catch (error) {
            this.reportError(error);
        }
    }

    async endWrapup(call) {
        const record = this.#record(call);
        this.sessions.delete(record.sessionId);
        this.calls.delete(record.callId);
        this.#emit({
            eventType: Constants.VOICE_EVENT_TYPE.WRAP_UP_ENDED,
            payload: { callId: record.callId },
        });
    }

    async mute(call) {
        return this.#setMuted(call, true);
    }

    async unmute(call) {
        return this.#setMuted(call, false);
    }

    async #setMuted(call, isMuted) {
        const record = this.#record(call);
        await this.softphone.mute(record.sessionId, isMuted);
        record.phoneCall.callInfo.isMuted = isMuted;
        return new MuteToggleResult({ isMuted, call: record.phoneCall, isGlobal: true });
    }

    async hold(call) {
        return this.#setHeld(call, true);
    }

    async resume(call) {
        return this.#setHeld(call, false);
    }

    async transferCall(call, target, { callerId, blind = true } = {}) {
        const record = this.#record(call);
        requireCondition(record.providerCallId, 'VoiceML Call SID is not available for transfer yet', Constants.VOICE_ERROR_TYPE.CAN_NOT_ADD_PARTICIPANT);
        const result = await this.api.transferCall(record.providerCallId, {
            to: target,
            callerId: callerId || this.agent?.callerId,
            vendorCallKey: record.callId,
        });
        if (blind) {
            record.suppressProviderHangup = true;
            await this.finalizeCall(record, TERMINAL_REASON);
        }
        return result;
    }

    async startConference(call) {
        const record = this.#record(call);
        requireCondition(record.providerCallId, 'VoiceML Call SID is not available for conference yet', Constants.VOICE_ERROR_TYPE.CAN_NOT_CONFERENCE);
        const result = await this.api.startConference(record.providerCallId, record.callId);
        record.conferenceId = result.conferenceSid || result.conferenceName;
        record.phoneCall.callInfo.conferenceEnabled = true;
        return result;
    }

    async addConferenceParticipant(call, target, { muted = false } = {}) {
        const record = this.#record(call);
        const conferenceId = record.conferenceId;
        requireCondition(conferenceId, 'This call is not in a conference yet', Constants.VOICE_ERROR_TYPE.CAN_NOT_ADD_PARTICIPANT);
        return this.api.addConferenceParticipant(conferenceId, {
            to: target,
            from: this.agent?.callerId,
            muted,
        });
    }

    async updateConferenceParticipant(call, participantCallSid, updates) {
        const record = this.#record(call);
        const conferenceId = record.conferenceId;
        requireCondition(conferenceId, 'This call is not in a conference yet', Constants.VOICE_ERROR_TYPE.CAN_NOT_UPDATE_CALL);
        return this.api.updateConferenceParticipant(conferenceId, participantCallSid, updates);
    }

    async removeConferenceParticipant(call, participantCallSid) {
        const record = this.#record(call);
        const conferenceId = record.conferenceId;
        requireCondition(conferenceId, 'This call is not in a conference yet', Constants.VOICE_ERROR_TYPE.CAN_NOT_HANGUP_PARTICIPANT);
        return this.api.removeConferenceParticipant(conferenceId, participantCallSid);
    }

    async superviseCall(call, { mode, supervisorIdentity, from } = {}) {
        const record = this.#record(call);
        const conferenceId = record.conferenceId;
        requireCondition(conferenceId, 'This call is not in a conference yet', Constants.VOICE_ERROR_TYPE.CAN_NOT_SUPERVISE_CALL);
        return this.api.superviseCall(record.providerCallId, {
            conferenceId, mode, supervisorIdentity, from: from || this.agent?.callerId,
        });
    }

    async addParticipant(contact, parentCall, isBlindTransfer = true) {
        const record = this.#record(parentCall);
        const destination = contact?.phoneNumber || contact?.number;
        if (isBlindTransfer) {
            await this.transferCall(record.phoneCall, destination, { blind: true });
            return new ParticipantResult({
                initialCallHasEnded: true,
                callInfo: record.phoneCall.callInfo,
                callAttributes: record.phoneCall.callAttributes,
                phoneNumber: destination,
                callId: record.callId,
                contact,
            });
        }
        if (!record.conferenceId) {
            await this.startConference(record.phoneCall);
        }
        await this.addConferenceParticipant(record.phoneCall, destination);
        return new ParticipantResult({
            initialCallHasEnded: false,
            callInfo: record.phoneCall.callInfo,
            callAttributes: record.phoneCall.callAttributes,
            phoneNumber: destination,
            callId: record.callId,
            contact,
        });
    }

    async conference(calls = []) {
        const record = this.#record(calls?.[0]);
        const joined = [];
        for (const call of calls || []) {
            const item = this.#record(call);
            if (!item.conferenceId) {
                await this.startConference(item.phoneCall);
            }
            joined.push(item.phoneCall);
        }
        return new HoldToggleResult({
            calls: joined.length ? joined : [record.phoneCall],
            isCustomerOnHold: false,
            isCallMerged: true,
        });
    }

    async getAudioDiagnostics(options = {}) {
        return this.softphone.getAudioDiagnostics(options);
    }

    async testMicrophone(options = {}) {
        return this.softphone.testMicrophone(options);
    }

    async testOutput(options = {}) {
        return this.softphone.testOutput(options);
    }

    async startVideo(call) {
        const record = this.#record(call);
        return this.softphone.startVideo(record.sessionId);
    }

    async stopVideo(call) {
        const record = call ? this.#record(call) : null;
        return this.softphone.stopVideo(record?.sessionId);
    }

    getMedia(call) {
        const record = this.#record(call);
        return this.softphone.getMedia(record.sessionId);
    }

    async getRtcCapabilities() {
        await this.#refreshIceServers();
        const capabilities = await (this.softphone.getRtcCapabilities?.() || {
            ...(this.softphone.capabilities || {}),
            meeting: this.softphone.meetingCapabilities || {},
        });
        return {
            ...capabilities,
            deviceHandoff: false,
            reasons: {
                ...capabilities.reasons,
                deviceHandoff: 'Device handoff is disabled pending a complete design and live verification',
            },
        };
    }

    async #setHeld(call, onHold) {
        const type = onHold ? VOICE_ERROR_TYPE.CAN_NOT_TOGGLE_HOLD : VOICE_ERROR_TYPE.CAN_NOT_RESUME_CALL;
        const record = this.#record(call);
        const { phoneCall } = record;
        requireCondition(phoneCall.callInfo.holdEnabled, 'Hold requires a connected call', type);
        requireCondition(!record.holdPending, 'A hold change is already pending', type);
        record.holdPending = true;
        try {
            const held = await this.softphone.hold(record.sessionId, onHold);
            requireCondition(this.calls.get(record.callId) === record && phoneCall.callInfo.holdEnabled,
                'Call ended during hold change', type);
            requireCondition(held === onHold, 'VoiceML did not confirm the hold change', type);
            phoneCall.callInfo.isOnHold = held;
            return new HoldToggleResult({ calls: [phoneCall], isCustomerOnHold: held, isCallMerged: false });
        } catch (error) {
            if (error instanceof ConnectorError && error.type === type) throw error;
            throw new ConnectorError(onHold ? 'Unable to hold call' : 'Unable to resume call', type, { cause: error });
        } finally {
            record.holdPending = false;
        }
    }

    async sendDigits(digits) {
        requireCondition(/^[0-9*#w]+$/.test(digits || ''), 'DTMF digits contain an invalid character', Constants.VOICE_ERROR_TYPE.INVALID_PARAMS);
        const record = this.#record();
        await this.softphone.sendDigits(record.sessionId, digits);
    }

    async #ensureRecording(record) {
        if (!record.recordingSid) {
            requireCondition(record.providerCallId, 'VoiceML Call SID is not available yet', VOICE_ERROR_TYPE.CAN_NOT_TOGGLE_RECORD);
            const recording = await this.api.startRecording(record.providerCallId);
            record.recordingSid = recording.sid;
        }
        return record.recordingSid;
    }

    async pauseRecording(call) {
        return this.#setRecordingPaused(call, true);
    }

    async resumeRecording(call) {
        return this.#setRecordingPaused(call, false);
    }

    async #setRecordingPaused(call, isRecordingPaused) {
        const record = this.#record(call);
        await this.#ensureRecording(record);
        await this.api.setRecordingPaused(record.providerCallId, isRecordingPaused);
        record.recordingPaused = isRecordingPaused;
        record.phoneCall.callInfo.isRecordingPaused = isRecordingPaused;
        return new RecordingToggleResult({ isRecordingPaused, contactId: record.callId });
    }

    // The connector server writes a finished recording to its Voice Call, even
    // after this call has left memory. This write covers a call the server
    // could not link, and is the same update, so writing twice is harmless.
    async handleRecording(event) {
        const record = this.#recordByEvent(event);
        if (!record || !event.recordingSid) {
            return;
        }
        record.recordingSid = event.recordingSid;
        if (event.status && event.status !== 'completed') {
            return;
        }
        const scrt = this.#scrtTarget(record);
        if (!scrt) {
            return;
        }
        // Not a playable link: recording links are signed and short-lived. This
        // identifies the recording; Salesforce passes it back to
        // getSignedRecordingUrl, which extracts the RE sid and signs a fresh link.
        const update = {
            recordingLocation: `${this.connectorOrigin}/api/public/recordings/${encodeURIComponent(event.recordingSid)}/content`,
        };
        if (Number.isFinite(event.duration)) {
            update.totalRecordingDuration = Math.round(event.duration);
        }
        await this.api.updateVoiceCall(scrt.tenant, scrt.voiceCallId, update);
    }

    async getSignedRecordingUrl(recordingUrl, vendorCallKey, callId) {
        const recordingSid = recordingSidFromUrl(recordingUrl);
        const record = this.calls.get(vendorCallKey);
        const callSid = record?.providerCallId || (/^CA[0-9a-f]{32}$/i.test(vendorCallKey || '') ? vendorCallKey : undefined);
        const result = await this.api.createRecordingLink({ recordingSid, callSid, callId });
        return new SignedRecordingUrlResult({
            success: true,
            url: result.url,
            duration: result.duration,
            callId,
        });
    }

    #flushPendingTranscripts() {
        const pending = [...this.pendingTranscripts.values()];
        this.pendingTranscripts.clear();
        for (const event of pending) {
            this.handleTranscription(event).catch((error) => this.reportError(error));
        }
    }

    async handleTranscription(event) {
        if (!event.text?.trim()) {
            return;
        }
        const messageId = event.messageId || `${event.providerCallId || 'call'}:${event.startTime || this.now().getTime()}`;
        if (!this.agent) {
            this.pendingTranscripts.set(messageId, event);
            if (this.pendingTranscripts.size > 100) {
                this.pendingTranscripts.delete(this.pendingTranscripts.keys().next().value);
            }
            return;
        }
        const record = this.#recordByEvent(event);
        const vendorCallKey = record?.callId || event.vendorCallKey;
        const tenant = record ? (this.tenant || event.tenant) : event.tenant;
        if (!vendorCallKey || !tenant) {
            return;
        }
        if (this.transcriptMessageIds.has(messageId)) {
            return;
        }
        // Events are matched on the agent's own call leg (its Call SID), and a
        // track is named from that leg's side: inbound_track is the audio VoiceML
        // receives from the leg's participant, which is the agent.
        const senderType = event.senderType || (event.track === 'inbound_track' ? 'HUMAN_AGENT' : 'END_USER');
        const transcript = {
            messageId,
            content: event.text.trim(),
            senderType,
            participantId: senderType === 'HUMAN_AGENT' ? this.agent.id : `${vendorCallKey}END_USER`,
            startTime: event.startTime || this.now().getTime(),
            endTime: event.endTime || this.now().getTime(),
        };
        if (event.final === false) {
            await this.api.sendRealtimeTranscript(tenant, vendorCallKey, [transcript]);
        } else {
            await this.api.createTranscript(tenant, vendorCallKey, transcript);
        }
        this.transcriptMessageIds.add(messageId);
        if (this.transcriptMessageIds.size > 1000) {
            this.transcriptMessageIds.delete(this.transcriptMessageIds.values().next().value);
        }
    }

    handleSoftphoneError(event = {}) {
        const record = this.#recordByEvent(event);
        if (record) {
            record.refusalPending = true;
        }
        const error = event.error instanceof Error ? event.error : new ConnectorError(event.message || 'WebRTC softphone error');
        this.reportError(error);
    }
}
