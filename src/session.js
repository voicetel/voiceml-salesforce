const STORAGE_KEY = 'voiceml-salesforce.session.v2';
const LEGACY_STORAGE_KEY = 'voiceml-salesforce.session.v1';

// Only the expiring connector session is tab-scoped. REST/agent access keys are
// not persisted, RTC signing material never enters the browser, and short-lived
// RTC tokens/TURN credentials are fetched without being persisted.
function persistedSession(value) {
    return {
        voiceml: {
            sessionToken: value?.voiceml?.sessionToken,
            csrfToken: value?.voiceml?.csrfToken,
            accountSid: value?.voiceml?.accountSid,
            baseUrl: value?.voiceml?.baseUrl,
            expiresAt: value?.voiceml?.expiresAt,
            eventsUrl: value?.voiceml?.eventsUrl,
            webhookUrl: value?.voiceml?.webhookUrl,
            identity: value?.voiceml?.identity || value?.softphone?.identity,
        },
        softphone: {
            identity: value?.softphone?.identity || value?.voiceml?.identity,
            callerId: value?.softphone?.callerId,
        },
    };
}

export function loadConnectorSession(storage = window.sessionStorage) {
    // Version 1 could contain a raw SIP password. Do not read it or leave it
    // behind after upgrading to SDK access tokens.
    storage.removeItem(LEGACY_STORAGE_KEY);
    const serialized = storage.getItem(STORAGE_KEY);
    if (!serialized) {
        return null;
    }
    try {
        const value = JSON.parse(serialized);
        if (!value?.voiceml?.sessionToken || !value?.voiceml?.csrfToken || !value?.softphone?.identity) {
            storage.removeItem(STORAGE_KEY);
            return null;
        }
        return value;
    } catch {
        storage.removeItem(STORAGE_KEY);
        return null;
    }
}

export function saveConnectorSession(value, storage = window.sessionStorage) {
    storage.setItem(STORAGE_KEY, JSON.stringify(persistedSession(value)));
}

export function clearConnectorSession(storage = window.sessionStorage) {
    storage.removeItem(STORAGE_KEY);
    storage.removeItem(LEGACY_STORAGE_KEY);
}
