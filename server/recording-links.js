import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.js';

function signature(secret, grantId, expiresAt) {
    return createHmac('sha256', secret).update(`${grantId}.${expiresAt}`).digest('base64url');
}

export function createRecordingLink({ secret, publicBaseUrl, grantId, expiresAt }) {
    if (!secret) {
        throw new HttpError(503, 'Recording-link signing is not configured', { code: 'RECORDING_LINKS_NOT_CONFIGURED' });
    }
    const url = new URL(`${publicBaseUrl}/api/public/recordings/${encodeURIComponent(grantId)}/content`);
    url.searchParams.set('expires', String(expiresAt));
    url.searchParams.set('signature', signature(secret, grantId, expiresAt));
    return url.toString();
}

export function verifyRecordingLink({ secret, grantId, expiresAt, suppliedSignature, now = Date.now() }) {
    if (!secret || !expiresAt || !suppliedSignature || expiresAt <= now) {
        throw new HttpError(403, 'Recording link is invalid or expired', { code: 'RECORDING_LINK_INVALID' });
    }
    const expected = Buffer.from(signature(secret, grantId, expiresAt));
    const supplied = Buffer.from(suppliedSignature);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
        throw new HttpError(403, 'Recording link is invalid or expired', { code: 'RECORDING_LINK_INVALID' });
    }
}
