import { describe, expect, it } from 'vitest';
import { createRecordingLink, verifyRecordingLink } from '../server/recording-links.js';

const options = {
    secret: 'test-secret',
    publicBaseUrl: 'https://connector.example.com',
    grantId: 'grant-id',
    expiresAt: 2000,
};

describe('recording link signatures', () => {
    it('round-trips a valid expiring link', () => {
        const url = createRecordingLink(options);
        const parsed = new URL(url);
        expect(parsed.pathname).toBe('/api/public/recordings/grant-id/content');
        expect(() => verifyRecordingLink({
            secret: options.secret,
            grantId: options.grantId,
            expiresAt: options.expiresAt,
            suppliedSignature: parsed.searchParams.get('signature'),
            now: 1000,
        })).not.toThrow();
    });

    it('rejects expired, altered, and unsigned links', () => {
        const signature = new URL(createRecordingLink(options)).searchParams.get('signature');
        for (const update of [
            { expiresAt: 1000, now: 1001 },
            { grantId: 'other-grant' },
            { suppliedSignature: 'wrong' },
        ]) {
            expect(() => verifyRecordingLink({
                secret: options.secret,
                grantId: options.grantId,
                expiresAt: options.expiresAt,
                suppliedSignature: signature,
                now: 1000,
                ...update,
            })).toThrow('invalid or expired');
        }
    });
});
