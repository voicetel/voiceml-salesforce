import { TelephonyConnector } from '@salesforce/scv-connector-base';
import { ConnectorError, VOICE_ERROR_TYPE } from './errors.js';

function unsupported(feature, errorType) {
    throw new ConnectorError(`${feature} is not supported by the VoiceML connector`, errorType);
}

export class VoiceMLTelephonyConnector extends TelephonyConnector {
    constructor(sdk) {
        super();
        this.sdk = sdk;
    }

    getActiveCalls() { return this.sdk.getActiveCalls(); }
    acceptCall(call) { return this.sdk.acceptCall(call); }
    declineCall(call) { return this.sdk.declineCall(call); }
    endCall(call, agentStatus) { return this.sdk.endCall(call, agentStatus); }
    mute(call) { return this.sdk.mute(call); }
    unmute(call) { return this.sdk.unmute(call); }
    hold(call) { return this.sdk.hold(call); }
    resume(call) { return this.sdk.resume(call); }
    dial(contact, dialOptions) { return this.sdk.dial(contact, dialOptions); }
    sendDigits(digits) { return this.sdk.sendDigits(digits); }
    getPhoneContacts(filter) { return this.sdk.getPhoneContacts(filter); }
    pauseRecording(call) { return this.sdk.pauseRecording(call); }
    resumeRecording(call) { return this.sdk.resumeRecording(call); }
    getAgentConfig() { return this.sdk.getAgentConfig(); }
    setAgentConfig(config) { return this.sdk.setAgentConfig(config); }
    getVoiceCapabilities() { return this.sdk.getVoiceCapabilities(); }
    wrapUpCall(call) { return this.sdk.endWrapup(call); }
    getSignedRecordingUrl(recordingUrl, vendorCallKey, callId) {
        return this.sdk.getSignedRecordingUrl(recordingUrl, vendorCallKey, callId);
    }
    getAudioDevices() { return this.sdk.getAudioDevices(); }

    swap() { unsupported('Participant swapping', VOICE_ERROR_TYPE.CAN_NOT_SWAP_PARTICIPANTS); }
    conference() { unsupported('Ad hoc conferences', VOICE_ERROR_TYPE.CAN_NOT_CONFERENCE); }
    addParticipant() { unsupported('Adding participants', VOICE_ERROR_TYPE.CAN_NOT_ADD_PARTICIPANT); }
    superviseCall() { unsupported('Supervisor listen-in', VOICE_ERROR_TYPE.CAN_NOT_SUPERVISE_CALL); }
    supervisorDisconnect() { unsupported('Supervisor disconnect', VOICE_ERROR_TYPE.CAN_NOT_DISCONNECT_SUPERVISOR); }
    supervisorBargeIn() { unsupported('Supervisor barge-in', VOICE_ERROR_TYPE.CAN_NOT_BARGE_IN_SUPERVISOR); }
}
