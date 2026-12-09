const encoder = new TextEncoder();

// Mirrors VoiceML's OpenSIPS call-record identity: CA + the first 16 bytes
// of SHA-256("opensips-call-record:" + SIP Call-ID), lower-case hex.
export async function deriveOpenSIPSCallSid(sipCallId, cryptoImpl = globalThis.crypto) {
    if (!sipCallId || !cryptoImpl?.subtle) {
        return null;
    }
    const digest = await cryptoImpl.subtle.digest('SHA-256', encoder.encode(`opensips-call-record:${sipCallId}`));
    const bytes = new Uint8Array(digest, 0, 16);
    return `CA${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
