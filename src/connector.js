import { VendorConnector } from '@salesforce/scv-connector-base';
import { VoiceMLTelephonyConnector } from './telephony-connector.js';

export class VoiceMLConnector extends VendorConnector {
    constructor(sdk) {
        super();
        this.sdk = sdk;
        this.telephonyConnector = new VoiceMLTelephonyConnector(sdk);
    }

    init(callCenterConfig) { return this.sdk.init(callCenterConfig); }
    getTelephonyConnector() { return this.telephonyConnector; }
    setAgentStatus(status, info, enqueueNextState) { return this.sdk.setAgentStatus(status, info, enqueueNextState); }
    getAgentStatus() { return this.sdk.getAgentStatus(); }
    onAgentWorkEvent(work) { return this.sdk.onAgentWorkEvent(work); }
    logout() { return this.sdk.logout(); }
    handleMessage(message) { return this.sdk.handleMessage(message); }
    getContacts(filter, workItemId) { return this.sdk.getContacts(filter, workItemId); }
    getSharedCapabilities() { return this.sdk.getSharedCapabilities(); }
    getAudioDevices() { return this.sdk.getAudioDevices(); }
}
