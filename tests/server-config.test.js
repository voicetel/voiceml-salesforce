import { describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config.js';

function env(overrides = {}) {
    return loadConfig(overrides);
}

describe('server configuration', () => {
    it('defaults to safe values when nothing is set', () => {
        const config = env({});
        expect(config.host).toBe('127.0.0.1');
        expect(config.voicemlAllowedBaseUrls).toEqual(['https://voiceml.voicetel.com']);
        expect(config.voicemlAllowedAccountSids).toEqual([]);
        expect(config.recordingLinkSecret).toBeNull();
        expect(config.trustProxy).toBeNull();
        expect(config.scvOrgId).toBeNull();
        expect(config.iceServers[0].urls).toMatch(/^stun:/);
        expect(config.sfdcMessaging.allowedAccountSid).toBeNull();
        expect(config.stateEncryptionKey).toBeNull();
    });

    it('reads where the state lives and refuses a weak key for it', () => {
        expect(env({}).stateDatabasePath).toMatch(/data\/connector\.sqlite$/);
        expect(env({ STATE_DATABASE_PATH: '/var/lib/connector/state.sqlite' }).stateDatabasePath).toBe('/var/lib/connector/state.sqlite');
        expect(() => env({ STATE_ENCRYPTION_KEY: 'replace-with-a-long-random-value' })).toThrow('STATE_ENCRYPTION_KEY');
        expect(() => env({ STATE_ENCRYPTION_KEY: 'too-short' })).toThrow('at least 32 characters');
        expect(env({ STATE_ENCRYPTION_KEY: 'k'.repeat(48) }).stateEncryptionKey).toBe('k'.repeat(48));
    });

    it('refuses a placeholder or short link secret instead of signing with it', () => {
        expect(() => env({ RECORDING_LINK_SECRET: 'replace-with-a-long-random-value' })).toThrow('RECORDING_LINK_SECRET');
        expect(() => env({ RECORDING_LINK_SECRET: 'too-short' })).toThrow('at least 32 characters');
        expect(env({ RECORDING_LINK_SECRET: 'x'.repeat(48) }).recordingLinkSecret).toHaveLength(48);
    });

    it('refuses settings that would silently disable a limit', () => {
        for (const name of ['SESSION_TTL_SECONDS', 'MEDIA_MAX_BYTES', 'SESSION_MAX_ACTIVE', 'SESSION_RATE_LIMIT_PER_MINUTE', 'MESSAGE_SYNC_MAX_PAGES']) {
            expect(() => env({ [name]: '0' }), name).toThrow(name);
            expect(() => env({ [name]: '-5' }), name).toThrow(name);
        }
        expect(env({ SESSION_MAX_ACTIVE: '25' }).sessionMaxActive).toBe(25);
    });

    it('reads the account allowlist and the pinned Salesforce side', () => {
        const config = env({
            VOICEML_ALLOWED_ACCOUNT_SIDS: ' AC11111111111111111111111111111111 , ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb,,',
            SCV_ORG_ID: ' 00Dpinned ',
            SCV_CALL_CENTER_NAME: 'Pinned_Center',
            SCV_SCRT_BASE_URL: 'https://pinned.my.salesforce-scrt.com',
            TRUST_PROXY: '2',
        });
        expect(config.voicemlAllowedAccountSids).toEqual(['AC11111111111111111111111111111111', 'ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']);
        expect(config.scvOrgId).toBe('00Dpinned');
        expect(config.scvCallCenterName).toBe('Pinned_Center');
        expect(config.trustProxy).toBe(2);
    });

    it('validates the ICE servers offered to browsers', () => {
        expect(() => env({ ICE_SERVERS: '{"urls":"stun:x"}' })).toThrow('JSON array');
        expect(() => env({ ICE_SERVERS: '[{"urls":"ftp://x"}]' })).toThrow('stun: or turn:');
        expect(() => env({ ICE_SERVERS: '[{}]' })).toThrow('stun: or turn:');
        const turn = [{ urls: 'turn:turn.example.com:3478', username: 'agent', credential: 'secret' }];
        // Configured TURN supplements the default STUN servers rather than replacing them.
        const merged = env({ ICE_SERVERS: JSON.stringify(turn) }).iceServers;
        expect(merged.map((entry) => entry.urls)).toEqual([
            'stun:stun.l.google.com:19302',
            'stun:stun1.l.google.com:19302',
            'stun:stun2.l.google.com:19302',
            'stun:stun3.l.google.com:19302',
            'stun:stun4.l.google.com:19302',
            'stun:stun.cloudflare.com:3478',
            'turn:turn.example.com:3478',
        ]);
        expect(merged.at(-1)).toEqual(turn[0]);
        // The default itself is Google (5) and Cloudflare STUN.
        expect(env({}).iceServers.map((entry) => entry.urls)).toEqual(merged.slice(0, 6).map((entry) => entry.urls));
        expect(env({}).turn).toEqual({ ttlSeconds: 3600, cloudflare: null });
    });

    it('reads the messaging account pin and passes a valid key through', () => {
        const config = env({ SFDC_VOICEML_ACCOUNT_SID: 'AC11111111111111111111111111111111', SF_PUB_SUB_EVENT_RECEIVE_LIMIT: '250' });
        expect(config.sfdcMessaging.allowedAccountSid).toBe('AC11111111111111111111111111111111');
        expect(config.sfdcMessaging.pubSubReceiveLimit).toBe(250);
        expect(() => env({ CAPACITY_WEIGHT: '0' })).toThrow('CAPACITY_WEIGHT');
    });

    it('reads TRUST_PROXY as Express expects it and validates softphone origins', () => {
        expect(env({ TRUST_PROXY: 'true' }).trustProxy).toBe(true);
        expect(env({ TRUST_PROXY: 'false' }).trustProxy).toBeNull();
        expect(env({ TRUST_PROXY: 'loopback, 10.0.0.0/8' }).trustProxy).toBe('loopback, 10.0.0.0/8');
        expect(env({}).softphoneWssOrigins).toEqual([]);
        expect(env({ SOFTPHONE_WSS_ORIGINS: 'wss://sip.example.com:8443' }).softphoneWssOrigins).toEqual(['wss://sip.example.com:8443']);
        expect(() => env({ SOFTPHONE_WSS_ORIGINS: 'https://sip.example.com' })).toThrow('wss://');
        expect(env({}).sfdcMessaging.pubSubReplayFile).toMatch(/sfdc-pubsub-replay\.json$/);
    });

    it('reads TURN provider groups and refuses a partial group', () => {
        const config = env({
            TURN_CLOUDFLARE_KEY_ID: 'cf-key-id',
            TURN_CLOUDFLARE_API_TOKEN: 'cf-token',
            TURN_CREDENTIAL_TTL_SECONDS: '7200',
        });
        expect(config.turn).toEqual({
            ttlSeconds: 7200,
            cloudflare: { keyId: 'cf-key-id', apiToken: 'cf-token' },
        });
        expect(() => env({ TURN_CLOUDFLARE_KEY_ID: 'k' })).toThrow('TURN_CLOUDFLARE is partially configured; missing TURN_CLOUDFLARE_API_TOKEN');
    });
});
