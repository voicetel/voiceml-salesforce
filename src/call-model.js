import {
    CallInfo,
    Constants,
    Contact,
    PhoneCall,
    PhoneCallAttributes,
} from '@salesforce/scv-connector-base';

export function makePhoneCall({
    callId,
    callType,
    phoneNumber,
    agent,
    voiceCallId,
    providerCallId,
    additionalFields,
}) {
    const outbound = callType.toLowerCase() !== Constants.CALL_TYPE.INBOUND.toLowerCase();
    const customer = new Contact({
        id: providerCallId || callId,
        phoneNumber,
        name: phoneNumber,
        type: Constants.CONTACT_TYPE.PHONENUMBER,
    });
    const agentContact = new Contact(agent.contact);
    return new PhoneCall({
        callId,
        callType,
        callSubtype: Constants.CALL_SUBTYPE.WEB_RTC,
        contact: customer,
        fromContact: outbound ? agentContact : customer,
        toContact: outbound ? customer : agentContact,
        phoneNumber,
        state: Constants.CALL_STATE.RINGING,
        callAttributes: new PhoneCallAttributes({
            voiceCallId,
            participantType: Constants.PARTICIPANT_TYPE.INITIAL_CALLER,
        }),
        callInfo: new CallInfo({
            callStateTimestamp: new Date(),
            isOnHold: false,
            isSoftphoneCall: true,
            additionalFields,
            swapEnabled: false,
            conferenceEnabled: false,
            holdEnabled: false,
            addCallerEnabled: false,
            showAddCallerButton: false,
            showAddBlindTransferButton: false,
            showMergeButton: false,
            showSwapButton: false,
        }),
    });
}

export function activePhoneCalls(calls) {
    return [...calls.values()]
        .map((record) => record.phoneCall || record)
        .filter((call) => call.state !== Constants.CALL_STATE.ENDED);
}

// A far-end transfer keeps the same Salesforce call but the other party on the
// line changes. Replace the customer contact and the direction-appropriate
// contact reference with the new party's identity.
export function updatePhoneCallParty(phoneCall, { phoneNumber, providerCallId }) {
    const outbound = phoneCall.callType.toLowerCase() !== Constants.CALL_TYPE.INBOUND.toLowerCase();
    const customer = new Contact({
        id: providerCallId || phoneCall.callId,
        phoneNumber,
        name: phoneNumber,
        type: Constants.CONTACT_TYPE.PHONENUMBER,
    });
    phoneCall.contact = customer;
    phoneCall.phoneNumber = phoneNumber;
    if (outbound) {
        phoneCall.toContact = customer;
    } else {
        phoneCall.fromContact = customer;
    }
    return phoneCall;
}
