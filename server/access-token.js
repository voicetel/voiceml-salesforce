import { createHmac, randomBytes } from 'node:crypto';

import { HttpError } from './http.js';

const DEFAULT_TTL_SECONDS = 3600;
const MAX_TTL_SECONDS = 86400;
const ACCOUNT_SID_PATTERN = /^AC[0-9a-f]{32}$/i;
const API_KEY_SID_PATTERN = /^SK[0-9a-f]{32}$/i;
const APPLICATION_SID_PATTERN = /^AP[0-9a-f]{32}$/i;
const IDENTITY_PATTERN = /^[A-Za-z0-9_]{1,121}$/;

function invalid(message) {
    throw new HttpError(400, message, { code: 'INVALID_RTC_CONFIGURATION' });
}

function base64url(value) {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/**
 * Validates RTC token settings and returns a new object with defaults applied.
 * Every failure is safe to return from a route as a 400 response.
 */
export function validateAccessTokenConfig(options = {}) {
    const {
        accountSid,
        apiKeySid,
        apiKeySecret,
        identity,
        outgoingApplicationSid,
        ttlSeconds = DEFAULT_TTL_SECONDS,
        now = Math.floor(Date.now() / 1000),
    } = options ?? {};

    if (typeof accountSid !== 'string' || !ACCOUNT_SID_PATTERN.test(accountSid)) {
        invalid('accountSid must be an account SID (AC followed by 32 hexadecimal characters)');
    }
    if (typeof apiKeySid !== 'string' || !API_KEY_SID_PATTERN.test(apiKeySid)) {
        invalid('apiKeySid must be an API key SID (SK followed by 32 hexadecimal characters)');
    }
    if (typeof apiKeySecret !== 'string' || apiKeySecret.length === 0 || apiKeySecret.length > 512) {
        invalid('apiKeySecret must be a nonempty string of at most 512 characters');
    }
    if (typeof identity !== 'string' || !IDENTITY_PATTERN.test(identity)) {
        invalid('identity must be 1 to 121 ASCII letters, digits or underscores');
    }
    if (typeof outgoingApplicationSid !== 'string' || !APPLICATION_SID_PATTERN.test(outgoingApplicationSid)) {
        invalid('outgoingApplicationSid is required and must be an application SID (AP followed by 32 hexadecimal characters)');
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
        invalid(`ttlSeconds must be a whole number from 1 to ${MAX_TTL_SECONDS}`);
    }
    if (!Number.isInteger(now)) {
        invalid('now must be an integer number of seconds since the epoch');
    }
    // An ISO expiresAt is part of the return contract, so reject timestamps
    // outside the range supported by Date instead of leaking a RangeError.
    if (!Number.isFinite(new Date((now + ttlSeconds) * 1000).getTime())) {
        invalid('now is outside the supported timestamp range');
    }

    return {
        accountSid,
        apiKeySid,
        apiKeySecret,
        identity,
        outgoingApplicationSid,
        ttlSeconds,
        now,
    };
}

/** Creates a signed VoiceML RTC access token and its exact expiry time. */
export function createAccessToken(options) {
    const {
        accountSid,
        apiKeySid,
        apiKeySecret,
        identity,
        outgoingApplicationSid,
        ttlSeconds,
        now,
    } = validateAccessTokenConfig(options);
    const expiresAtSeconds = now + ttlSeconds;
    const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
    const payload = {
        iss: apiKeySid,
        sub: accountSid,
        iat: now,
        exp: expiresAtSeconds,
        jti: `${apiKeySid}-${randomBytes(16).toString('hex')}`,
        grants: {
            identity,
            voice: {
                incoming: { allow: true },
                outgoing: { application_sid: outgoingApplicationSid },
            },
        },
    };

    const unsigned = `${base64url(header)}.${base64url(payload)}`;
    const signature = createHmac('sha256', apiKeySecret).update(unsigned).digest('base64url');
    return {
        token: `${unsigned}.${signature}`,
        expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
    };
}
