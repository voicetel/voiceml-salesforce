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
    HoldToggleResult,
    InitResult,
    LogoutResult,
    MuteToggleResult,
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
import { activePhoneCalls, makePhoneCall } from './call-model.js';
import { normalizeAgent, normalizeDestination, normalizeTenant } from './config.js';
import { ConnectorError, requireCondition, VOICE_ERROR_TYPE } from './errors.js';

const TERMINAL_REASON = 'ended';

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
        this.calls = new Map();
        this.sessions = new Map();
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
            softphone.on('ended', (event) => this.#runEvent(() => this.handleEnded(event))),
            softphone.on('transcription', (event) => this.#runEvent(() => this.handleTranscription(event))),
            softphone.on('recording', (event) => this.#runEvent(() => this.handleRecording(event))),
            softphone.on('error', (event) => this.handleSoftphoneError(event)),
            softphone.on('unregistered', () => this.handleUnregistered()),
        ];
    }

    #runEvent(handler) {
        return handler().catch((error) => this.reportError(error));
    }

    // TURN credentials expire (an hour by default) long before an agent
    // session does, and the list captured at sign-in is baked into the
    // softphone configuration. Refresh it from the connector before any
    // call setup so a later call never dials with dead TURN credentials.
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
        return Boolean(this.agent);
    }

    get ready() {
        return this.initialized && this.api.hasSession && this.softphone.ready;
    }

    async init(callCenterConfig) {
        this.callCenterConfig = callCenterConfig || {};
        this.tenant = normalizeTenant(this.callCenterConfig);
        this.agent = normalizeAgent(this.callCenterConfig, this.softphone.configuration || {});
        if (this.api.hasSession) {
            try {
                await this.#refreshIceServers();
                await this.softphone.start(this.softphone.configuration);
                this.agentStatus = Constants.AGENT_STATUS.ONLINE;
                return new InitResult({});
            } catch (error) {
                this.reportError(error, Constants.SHARED_EVENT_TYPE.LOGIN_RESULT);
                return new InitResult({ showLogin: true });
            }
        }
        return new InitResult({ showLogin: true });
    }

    async completeLogin() {
        try {
            this.agent = normalizeAgent(this.callCenterConfig, this.softphone.configuration || {});
            await this.#refreshIceServers();
            await this.softphone.start(this.softphone.configuration);
            this.agentStatus = Constants.AGENT_STATUS.ONLINE;
            this.#emit({
                eventType: Constants.SHARED_EVENT_TYPE.LOGIN_RESULT,
                payload: new GenericResult({ success: true }),
            });
            return true;
        } catch (error) {
            this.reportError(error, Constants.SHARED_EVENT_TYPE.LOGIN_RESULT);
            this.#emit({
                eventType: Constants.SHARED_EVENT_TYPE.LOGIN_RESULT,
                payload: new GenericResult({ success: false }),
            });
            return false;
        }
    }

    async logout() {
        const errors = [];
        try {
            await this.softphone.stop();
        } catch (error) {
            errors.push(error);
        }
        try {
            if (this.api.hasSession) {
                await this.api.logout();
            }
        } catch (error) {
            errors.push(error);
        }
        this.api.setSession(null);
        this.agentStatus = Constants.AGENT_STATUS.OFFLINE;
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
        return new VoiceCapabilitiesResult({
            hasMute: true,
            hasRecord: true,
            hasMerge: false,
            hasSwap: false,
            hasBlindTransfer: false,
            hasSignedRecordingUrl: true,
            supportsMos: false,
            hasSupervisorListenIn: false,
            hasSupervisorBargeIn: false,
            hasPhoneBook: false,
            canConsult: false,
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
            return this.#recordBySession(event.sessionId);
        }
        if (event.providerCallId) {
            return [...this.calls.values()].find((record) => record.providerCallId === event.providerCallId) || null;
        }
        return null;
    }

    #bindSession(record, sessionId, providerCallId) {
        if (sessionId) {
            record.sessionId = sessionId;
            this.sessions.set(sessionId, record.callId);
        }
        if (providerCallId) {
            record.providerCallId = providerCallId;
        }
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
        requireCondition(activePhoneCalls(this.calls).length === 0, 'Agent already has an active call', Constants.VOICE_ERROR_TYPE.AGENT_AT_MAXIMUM_CAPACITY);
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
            });
            this.#bindSession(record, session.sessionId, session.providerCallId);
            return new CallResult({ call: record.phoneCall });
        } catch (error) {
            record.suppressProviderHangup = true;
            await this.finalizeCall(record, TERMINAL_REASON);
            throw error;
        }
    }

    async handleIncoming(event) {
        requireCondition(this.ready, 'VoiceML agent is not initialized', Constants.VOICE_ERROR_TYPE.AGENT_NOT_INITIALIZED);
        if (activePhoneCalls(this.calls).length > 0) {
            await this.softphone.decline(event.sessionId, 486);
            return;
        }
        const record = this.#newRecord(Constants.CALL_TYPE.INBOUND, event.from, event.providerCallId, event.additionalFields);
        this.#bindSession(record, event.sessionId, event.providerCallId);
        try {
            const voiceCall = this.tenant ? await this.api.createVoiceCall(this.tenant, this.#voiceCallPayload(record, 'Inbound')) : null;
            record.phoneCall.callAttributes.voiceCallId = voiceCall?.voiceCallId;
            this.#emit({
                eventType: Constants.VOICE_EVENT_TYPE.CALL_STARTED,
                payload: new CallResult({ call: record.phoneCall }),
            });
        } catch (error) {
            record.suppressProviderHangup = true;
            await this.softphone.decline(event.sessionId, 503);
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
        }
        record.answeredAt ||= this.now();
        record.phoneCall.state = Constants.CALL_STATE.CONNECTED;
        record.phoneCall.callInfo.callStateTimestamp = record.answeredAt;
    }

    async handleConnected(event) {
        const record = this.#recordBySession(event.sessionId);
        if (!record || record.phoneCall.state === Constants.CALL_STATE.ENDED) {
            return;
        }
        this.#markConnected(record, event.providerCallId);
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
        const record = this.#recordBySession(event.sessionId);
        if (record) {
            const failed = !record.answeredAt && event.reason === 'failed' && !record.suppressProviderHangup;
            record.endDetail = event.detail || null;
            await this.finalizeCall(record, failed ? Constants.HANGUP_REASON.PHONE_CALL_ERROR : TERMINAL_REASON);
        }
    }

    // The softphone took itself offline because its SIP registration was lost.
    handleUnregistered() {
        if (this.agentStatus !== Constants.AGENT_STATUS.OFFLINE) {
            this.reportError(new ConnectorError('VoiceML SIP registration was lost; waiting for reconnection'));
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
        const update = {
            isActiveCall: false,
            endTime: record.endedAt.toISOString(),
        };
        if (record.answeredAt) {
            update.agentInteractionDuration = Math.max(0, Math.round((record.endedAt - record.answeredAt) / 1000));
        }
        const scrt = this.#scrtTarget(record);
        if (scrt) {
            try {
                await this.api.updateVoiceCall(scrt.tenant, scrt.voiceCallId, update);
            } catch (error) {
                this.reportError(error);
            }
        }
        this.#emit({
            eventType: Constants.VOICE_EVENT_TYPE.AFTER_CALL_WORK_STARTED,
            payload: { callId: record.callId },
        });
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
        return this.#setHold(call, true);
    }

    async resume(call) {
        return this.#setHold(call, false);
    }

    async #setHold(call, isOnHold) {
        const record = this.#record(call);
        await this.softphone.hold(record.sessionId, isOnHold);
        record.phoneCall.callInfo.isOnHold = isOnHold;
        record.phoneCall.callAttributes.isOnHold = isOnHold;
        return new HoldToggleResult({
            isCustomerOnHold: isOnHold,
            isThirdPartyOnHold: false,
            calls: [record.phoneCall],
        });
    }

    async sendDigits(digits) {
        requireCondition(/^[0-9*#ABCD]+$/i.test(digits || ''), 'DTMF digits contain an invalid character', Constants.VOICE_ERROR_TYPE.INVALID_PARAMS);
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

    async handleRecording(event) {
        const record = this.#recordByEvent(event);
        if (!record || !event.recordingSid) {
            return;
        }
        record.recordingSid = event.recordingSid;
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

    async handleTranscription(event) {
        const record = this.#recordByEvent(event);
        if (!record || !event.text?.trim() || !this.tenant) {
            return;
        }
        // Events are matched on the agent's own call leg (its Call SID), and a
        // track is named from that leg's side: inbound_track is the audio VoiceML
        // receives from the leg's participant, which is the agent.
        const senderType = event.senderType || (event.track === 'inbound_track' ? 'HUMAN_AGENT' : 'END_USER');
        const transcript = {
            messageId: event.messageId || `${record.callId}:${event.startTime || this.now().getTime()}`,
            content: event.text.trim(),
            senderType,
            participantId: senderType === 'HUMAN_AGENT' ? this.agent.id : `${record.callId}END_USER`,
            startTime: event.startTime || this.now().getTime(),
            endTime: event.endTime || this.now().getTime(),
        };
        if (event.final === false) {
            await this.api.sendRealtimeTranscript(this.tenant, record.callId, [transcript]);
        } else {
            await this.api.createTranscript(this.tenant, record.callId, transcript);
        }
    }

    handleSoftphoneError(event = {}) {
        const error = event.error instanceof Error ? event.error : new ConnectorError(event.message || 'WebRTC softphone error');
        this.reportError(error);
    }
}
