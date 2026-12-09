import { describe, expect, it } from 'vitest';
import { clearConnectorSession, loadConnectorSession, saveConnectorSession } from '../src/session.js';

function storage() {
    const values = new Map();
    return {
        getItem: (key) => values.get(key) || null,
        setItem: (key, value) => values.set(key, value),
        removeItem: (key) => values.delete(key),
    };
}

describe('tab-scoped connector session', () => {
    it('round-trips only the current agent session', () => {
        const store = storage();
        const value = {
            voiceml: { sessionToken: 'session-token', csrfToken: 'csrf-token' },
            softphone: { sipUsername: 'agent1', sipPassword: 'tab-secret' },
        };
        saveConnectorSession(value, store);
        expect(loadConnectorSession(store)).toEqual(value);
        clearConnectorSession(store);
        expect(loadConnectorSession(store)).toBeNull();
    });

    it('discards malformed or incomplete state', () => {
        const store = storage();
        store.setItem('voiceml-salesforce.session.v1', '{broken');
        expect(loadConnectorSession(store)).toBeNull();
        saveConnectorSession({ voiceml: {}, softphone: {} }, store);
        expect(loadConnectorSession(store)).toBeNull();
    });
});
