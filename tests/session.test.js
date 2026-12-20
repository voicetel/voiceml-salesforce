import { describe, expect, it } from 'vitest';
import { clearConnectorSession, loadConnectorSession, saveConnectorSession } from '../src/session.js';

function storage() {
    const values = new Map();
    return {
        values,
        getItem: (key) => values.get(key) || null,
        setItem: (key, value) => values.set(key, value),
        removeItem: (key) => values.delete(key),
    };
}

describe('tab-scoped connector session', () => {
    it('round-trips public state without persisting credentials, RTC tokens or TURN secrets', () => {
        const store = storage();
        saveConnectorSession({
            voiceml: {
                sessionToken: 'session-token',
                csrfToken: 'csrf-token',
                accountSid: 'AC11111111111111111111111111111111',
                baseUrl: 'https://voiceml.voicetel.com',
                eventsUrl: 'https://connector.example.com/api/public/events/stream',
                webhookUrl: 'https://connector.example.com/api/public/voiceml/events/webhook',
                identity: 'agent1',
                apiKey: 'rest-secret',
                agentAccessKey: 'agent-access-secret',
                signingKeySecret: 'signing-secret',
                token: 'rtc-token',
                iceServers: [{ urls: 'turn:turn.example.com', credential: 'turn-secret' }],
            },
            softphone: {
                identity: 'agent1',
                callerId: '+18025550191',
                sipPassword: 'legacy-secret',
            },
        }, store);
        const serialized = store.values.get('voiceml-salesforce.session.v2');
        expect(serialized).not.toContain('rest-secret');
        expect(serialized).not.toContain('agent-access-secret');
        expect(serialized).not.toContain('signing-secret');
        expect(serialized).not.toContain('rtc-token');
        expect(serialized).not.toContain('turn-secret');
        expect(serialized).not.toContain('legacy-secret');
        expect(loadConnectorSession(store)).toEqual({
            voiceml: {
                sessionToken: 'session-token',
                csrfToken: 'csrf-token',
                accountSid: 'AC11111111111111111111111111111111',
                baseUrl: 'https://voiceml.voicetel.com',
                eventsUrl: 'https://connector.example.com/api/public/events/stream',
                webhookUrl: 'https://connector.example.com/api/public/voiceml/events/webhook',
                identity: 'agent1',
            },
            softphone: { identity: 'agent1', callerId: '+18025550191' },
        });
        clearConnectorSession(store);
        expect(loadConnectorSession(store)).toBeNull();
    });

    it('discards malformed or incomplete state and removes legacy SIP credential storage', () => {
        const store = storage();
        store.setItem('voiceml-salesforce.session.v1', JSON.stringify({ softphone: { sipPassword: 'old-secret' } }));
        store.setItem('voiceml-salesforce.session.v2', '{broken');
        expect(loadConnectorSession(store)).toBeNull();
        expect(store.values.has('voiceml-salesforce.session.v1')).toBe(false);
        saveConnectorSession({ voiceml: {}, softphone: {} }, store);
        expect(loadConnectorSession(store)).toBeNull();
    });
});
