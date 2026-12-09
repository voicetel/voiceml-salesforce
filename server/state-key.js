import { createHash } from 'node:crypto';

const MIN_LENGTH = 32;
const PLACEHOLDERS = new Set(['replace-with-a-long-random-value']);

// STATE_ENCRYPTION_KEY seals everything the state database stores: the tenant
// API key of every signed-in agent, transcript text and message bodies. It may
// be the base64 or hex encoding of 32 bytes (`openssl rand -base64 32`). Any
// other independent random value of at least 32 characters derives one, so a
// secret manager's output works as it is.

// The key exactly as configured, or null when none is. A short or example
// value would let anyone who sees the repository open the database, so it is
// refused here, at configuration time.
export function encryptionKeySetting(value) {
    const text = (value || '').trim();
    if (!text) {
        return null;
    }
    if (text.length < MIN_LENGTH || PLACEHOLDERS.has(text)) {
        throw new Error(`STATE_ENCRYPTION_KEY must be an independent random value of at least ${MIN_LENGTH} characters`);
    }
    return text;
}

// The 256-bit key the setting names, or null when none is set.
export function parseEncryptionKey(value) {
    const text = encryptionKeySetting(value);
    return text ? keyFrom(text) : null;
}

export function keyFrom(text) {
    if (/^[0-9a-f]{64}$/i.test(text)) {
        return Buffer.from(text, 'hex');
    }
    if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
        const decoded = Buffer.from(text, 'base64');
        if (decoded.length >= 32) {
            return decoded.subarray(0, 32);
        }
    }
    return createHash('sha256').update(text).digest();
}
