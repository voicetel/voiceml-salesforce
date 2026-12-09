const STORAGE_KEY = 'voiceml-salesforce.session.v1';

export function loadConnectorSession(storage = window.sessionStorage) {
    const serialized = storage.getItem(STORAGE_KEY);
    if (!serialized) {
        return null;
    }
    try {
        const value = JSON.parse(serialized);
        if (!value?.voiceml?.sessionToken || !value?.softphone?.sipUsername) {
            return null;
        }
        return value;
    } catch {
        storage.removeItem(STORAGE_KEY);
        return null;
    }
}

export function saveConnectorSession(value, storage = window.sessionStorage) {
    storage.setItem(STORAGE_KEY, JSON.stringify(value));
}

export function clearConnectorSession(storage = window.sessionStorage) {
    storage.removeItem(STORAGE_KEY);
}
