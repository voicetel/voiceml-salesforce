import { Constants } from '@salesforce/scv-connector-base';
import { ConnectorError } from './errors.js';

// A standalone tab has no Salesforce contact center: the SCRT tenant is then
// absent and every SCRT call is skipped. A configuration that carries some, but
// not all, of the contact-center fields is an error rather than a silent fallback.
export function normalizeTenant(callCenterConfig = {}) {
    if (Object.keys(callCenterConfig).length === 0) {
        return null;
    }
    const tenant = {
        scrtBaseUrl: callCenterConfig.scrtUrl,
        orgId: callCenterConfig.organizationId,
        callCenterName: callCenterConfig['/reqGeneralInfo/reqInternalName'],
    };
    if (!tenant.scrtBaseUrl || !tenant.orgId || !tenant.callCenterName) {
        throw new ConnectorError('Salesforce contact center configuration is incomplete', Constants.VOICE_ERROR_TYPE.INVALID_PARAMS);
    }
    return tenant;
}

export function normalizeAgent(callCenterConfig = {}, softphone = {}) {
    const id = callCenterConfig.userId || callCenterConfig.userName || softphone.sipUsername;
    const name = callCenterConfig.userFullName || callCenterConfig.userName || softphone.sipUsername;
    return {
        id,
        username: callCenterConfig.userName || softphone.sipUsername,
        fullName: name,
        callerId: softphone.callerId,
        contact: {
            id,
            name,
            phoneNumber: softphone.callerId,
            type: Constants.CONTACT_TYPE.AGENT,
        },
    };
}

export function normalizeDestination(contact = {}) {
    const raw = contact.phoneNumber || contact.number || '';
    const destination = raw.startsWith('+') ? raw : `${contact.prefix || ''}${raw}`;
    if (!/^\+[1-9]\d{1,14}$/.test(destination)) {
        throw new ConnectorError(
            'Dial a complete international number in E.164 format',
            Constants.VOICE_ERROR_TYPE.PHONE_NUMBER_NOT_VALID_E164_FORMAT,
        );
    }
    return destination;
}
