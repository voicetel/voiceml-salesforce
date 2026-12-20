import { createHmac } from 'node:crypto';

import { decodeToken } from '@voicetel.com/voiceml-rtc';
import { describe, expect, it } from 'vitest';

import { createAccessToken, validateAccessTokenConfig } from '../server/access-token.js';
import { HttpError } from '../server/http.js';

const VALID_OPTIONS = {
    accountSid: `AC${'a'.repeat(32)}`,
    apiKeySid: `SK${'b'.repeat(32)}`,
    apiKeySecret: 'a-test-secret-that-must-never-appear-in-the-payload',
    identity: 'agent_123',
    outgoingApplicationSid: `AP${'c'.repeat(32)}`,
    now: 1_700_000_000,
};

function options(overrides = {}) {
    return { ...VALID_OPTIONS, ...overrides };
}

function encode(value) {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decode(value) {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
}

function payloadOf(token) {
    return decode(token.split('.')[1]);
}

function thrownBy(callback) {
    try {
        callback();
    } catch (error) {
        return error;
    }
    throw new Error('Expected callback to throw');
}

function expectInvalid(candidate, field) {
    for (const validate of [validateAccessTokenConfig, createAccessToken]) {
        const error = thrownBy(() => validate(candidate));
        expect(error).toBeInstanceOf(HttpError);
        expect(error).toMatchObject({ status: 400, code: 'INVALID_RTC_CONFIGURATION' });
        expect(error.message).toContain(field);
    }
}

describe('VoiceML RTC access tokens', () => {
    it('mints the exact header, claims, signing input, signature, and expiry', () => {
        const result = createAccessToken(options({ now: 1000 }));
        expect(Object.keys(result).sort()).toEqual(['expiresAt', 'token']);

        const segments = result.token.split('.');
        expect(segments).toHaveLength(3);
        const [encodedHeader, encodedPayload, signature] = segments;
        const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
        expect(decode(encodedHeader)).toEqual(header);
        expect(encodedHeader).toBe(encode(header));

        const payload = decode(encodedPayload);
        expect(payload.jti).toMatch(new RegExp(`^${VALID_OPTIONS.apiKeySid}-[0-9a-f]{32}$`));
        const expectedPayload = {
            iss: VALID_OPTIONS.apiKeySid,
            sub: VALID_OPTIONS.accountSid,
            iat: 1000,
            exp: 4600,
            jti: payload.jti,
            grants: {
                identity: VALID_OPTIONS.identity,
                voice: {
                    incoming: { allow: true },
                    outgoing: { application_sid: VALID_OPTIONS.outgoingApplicationSid },
                },
            },
        };
        expect(payload).toEqual(expectedPayload);
        expect(encodedPayload).toBe(encode(expectedPayload));

        const unsigned = `${encodedHeader}.${encodedPayload}`;
        const expectedSignature = createHmac('sha256', VALID_OPTIONS.apiKeySecret)
            .update(unsigned)
            .digest('base64url');
        expect(signature).toBe(expectedSignature);
        expect(result.token).toBe(`${unsigned}.${expectedSignature}`);
        expect(result.expiresAt).toBe('1970-01-01T01:16:40.000Z');
        expect(Date.parse(result.expiresAt) / 1000).toBe(payload.exp);
    });

    it('is readable by the official RTC SDK token decoder', () => {
        const result = createAccessToken(options());
        expect(decodeToken(result.token)).toMatchObject({
            iss: VALID_OPTIONS.apiKeySid,
            sub: VALID_OPTIONS.accountSid,
            exp: VALID_OPTIONS.now + 3600,
            grants: { identity: VALID_OPTIONS.identity },
        });
    });

    it('uses the supplied TTL for both exp and expiresAt', () => {
        const result = createAccessToken(options({ now: 0, ttlSeconds: 1 }));
        expect(payloadOf(result.token)).toMatchObject({ iat: 0, exp: 1 });
        expect(result.expiresAt).toBe('1970-01-01T00:00:01.000Z');
    });

    it('defaults to the current epoch second and a one-hour TTL', () => {
        const before = Math.floor(Date.now() / 1000);
        const result = createAccessToken(options({ now: undefined, ttlSeconds: undefined }));
        const after = Math.floor(Date.now() / 1000);
        const payload = payloadOf(result.token);

        expect(payload.iat).toBeGreaterThanOrEqual(before);
        expect(payload.iat).toBeLessThanOrEqual(after);
        expect(payload.exp).toBe(payload.iat + 3600);
        expect(result.expiresAt).toBe(new Date(payload.exp * 1000).toISOString());
    });

    it('generates a unique random token ID for each mint', () => {
        const first = createAccessToken(options());
        const second = createAccessToken(options());
        const firstPayload = payloadOf(first.token);
        const secondPayload = payloadOf(second.token);

        expect(firstPayload.jti).not.toBe(secondPayload.jti);
        expect(first.token).not.toBe(second.token);
        expect(firstPayload.jti).toMatch(/-[0-9a-f]{32}$/);
        expect(secondPayload.jti).toMatch(/-[0-9a-f]{32}$/);
    });

    it('does not put the API key secret or its field name in the payload', () => {
        const { token } = createAccessToken(options());
        const encodedPayload = token.split('.')[1];
        const rawPayload = Buffer.from(encodedPayload, 'base64url').toString('utf8');

        expect(rawPayload).not.toContain(VALID_OPTIONS.apiKeySecret);
        expect(rawPayload).not.toContain('apiKeySecret');
        expect(decode(encodedPayload)).not.toHaveProperty('apiKeySecret');
    });

    it('returns validated options with defaults without mutating the input', () => {
        const input = options({ now: undefined, ttlSeconds: undefined });
        const validated = validateAccessTokenConfig(input);

        expect(validated).toEqual({
            ...VALID_OPTIONS,
            ttlSeconds: 3600,
            now: expect.any(Number),
        });
        expect(Number.isInteger(validated.now)).toBe(true);
        expect(input).toEqual(options({ now: undefined, ttlSeconds: undefined }));
        expect(input).not.toBe(validated);
    });

    it('accepts identity lengths at both boundaries', () => {
        for (const identity of ['A', 'a'.repeat(121), '0', '_']) {
            expect(validateAccessTokenConfig(options({ identity })).identity).toBe(identity);
        }
    });

    it('accepts secret lengths at both boundaries', () => {
        for (const apiKeySecret of ['x', 'x'.repeat(512)]) {
            expect(validateAccessTokenConfig(options({ apiKeySecret })).apiKeySecret).toBe(apiKeySecret);
        }
    });

    it.each([1, 86400])('accepts the inclusive TTL boundary %i', (ttlSeconds) => {
        const result = createAccessToken(options({ now: 1000, ttlSeconds }));
        expect(payloadOf(result.token).exp).toBe(1000 + ttlSeconds);
    });

    it('accepts uppercase hexadecimal SID characters', () => {
        const validated = validateAccessTokenConfig(options({
            accountSid: `AC${'A'.repeat(32)}`,
            apiKeySid: `SK${'B'.repeat(32)}`,
            outgoingApplicationSid: `AP${'C'.repeat(32)}`,
        }));
        expect(validated.accountSid).toBe(`AC${'A'.repeat(32)}`);
        expect(validated.apiKeySid).toBe(`SK${'B'.repeat(32)}`);
        expect(validated.outgoingApplicationSid).toBe(`AP${'C'.repeat(32)}`);
    });
});

describe('RTC access-token configuration validation', () => {
    it.each([
        ['missing', undefined],
        ['null', null],
        ['empty', ''],
        ['wrong prefix', `SK${'a'.repeat(32)}`],
        ['too short', `AC${'a'.repeat(31)}`],
        ['too long', `AC${'a'.repeat(33)}`],
        ['non-hexadecimal', `AC${'g'.repeat(32)}`],
        ['non-string', 123],
    ])('rejects a %s accountSid', (_label, accountSid) => {
        expectInvalid(options({ accountSid }), 'accountSid');
    });

    it.each([
        ['missing', undefined],
        ['null', null],
        ['wrong prefix', `AC${'b'.repeat(32)}`],
        ['too short', `SK${'b'.repeat(31)}`],
        ['too long', `SK${'b'.repeat(33)}`],
        ['non-hexadecimal', `SK${'z'.repeat(32)}`],
        ['non-string', {}],
    ])('rejects a %s apiKeySid', (_label, apiKeySid) => {
        expectInvalid(options({ apiKeySid }), 'apiKeySid');
    });

    it.each([
        ['missing', undefined],
        ['null', null],
        ['empty', ''],
        ['too long', 'x'.repeat(513)],
        ['numeric', 123],
        ['boolean', true],
        ['object', {}],
    ])('rejects a %s apiKeySecret', (_label, apiKeySecret) => {
        expectInvalid(options({ apiKeySecret }), 'apiKeySecret');
    });

    it.each([
        ['missing', undefined],
        ['null', null],
        ['empty', ''],
        ['too long', 'a'.repeat(122)],
        ['space', 'agent 123'],
        ['hyphen', 'agent-123'],
        ['non-ASCII', 'agenté'],
        ['numeric', 123],
        ['object', {}],
    ])('rejects a %s identity', (_label, identity) => {
        expectInvalid(options({ identity }), 'identity');
    });

    it.each([
        ['missing', undefined],
        ['null', null],
        ['empty', ''],
        ['wrong prefix', `SK${'c'.repeat(32)}`],
        ['too short', `AP${'c'.repeat(31)}`],
        ['too long', `AP${'c'.repeat(33)}`],
        ['non-hexadecimal', `AP${'x'.repeat(32)}`],
        ['non-string', 123],
    ])('rejects a %s outgoingApplicationSid', (_label, outgoingApplicationSid) => {
        expectInvalid(options({ outgoingApplicationSid }), 'outgoingApplicationSid');
    });

    it.each([
        ['null', null],
        ['zero', 0],
        ['negative', -1],
        ['too large', 86401],
        ['fractional', 1.5],
        ['NaN', Number.NaN],
        ['infinite', Number.POSITIVE_INFINITY],
        ['string', '3600'],
        ['boolean', true],
        ['object', {}],
    ])('rejects a %s ttlSeconds', (_label, ttlSeconds) => {
        expectInvalid(options({ ttlSeconds }), 'ttlSeconds');
    });

    it.each([
        ['null', null],
        ['fractional', 1.5],
        ['NaN', Number.NaN],
        ['infinite', Number.POSITIVE_INFINITY],
        ['string', '1700000000'],
        ['boolean', true],
        ['BigInt', 1n],
        ['object', {}],
        ['outside the Date range', Number.MAX_VALUE],
    ])('rejects a %s now', (_label, now) => {
        expectInvalid(options({ now }), 'now');
    });

    it.each([
        ['undefined', undefined],
        ['null', null],
    ])('returns an HttpError for %s options', (_label, candidate) => {
        expectInvalid(candidate, 'accountSid');
    });

    it('does not include configuration secrets in validation errors', () => {
        const error = thrownBy(() => createAccessToken(options({ identity: 'not valid' })));
        expect(error.message).not.toContain(VALID_OPTIONS.apiKeySecret);
        expect(error.message).not.toContain('apiKeySecret');
    });
});
