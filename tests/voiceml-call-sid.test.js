import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveOpenSIPSCallSid } from '../src/voiceml-call-sid.js';

describe('OpenSIPS Call SID correlation', () => {
    it('matches VoiceML MintDerivedSid exactly', async () => {
        const sipCallId = 'salesforce-call-123@192.0.2.10';
        const digest = createHash('sha256').update(`opensips-call-record:${sipCallId}`).digest();
        const expected = `CA${digest.subarray(0, 16).toString('hex')}`;
        await expect(deriveOpenSIPSCallSid(sipCallId)).resolves.toBe(expected);
        expect(expected).toMatch(/^CA[0-9a-f]{32}$/);
    });

    it('returns null when the SIP Call-ID or Web Crypto is unavailable', async () => {
        await expect(deriveOpenSIPSCallSid('')).resolves.toBeNull();
        await expect(deriveOpenSIPSCallSid('id', {})).resolves.toBeNull();
    });
});
