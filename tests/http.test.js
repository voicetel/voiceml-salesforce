import { describe, expect, it, vi } from 'vitest';
import { HttpError, readBytes, requestJson } from '../server/http.js';

describe('upstream request helpers', () => {
    it('reads a body in full but stops at the limit', async () => {
        expect((await readBytes(new Response('abc'), 10)).toString()).toBe('abc');
        await expect(readBytes(new Response('abcdef'), 3)).rejects.toMatchObject({ status: 413, code: 'UPSTREAM_BODY_TOO_LARGE' });
        // No Content-Length: the limit is enforced while the body streams.
        const chunks = (async function* generate() {
            yield new Uint8Array(10);
            yield new Uint8Array(10);
        })();
        await expect(readBytes(new Response(chunks, { headers: { 'Content-Type': 'application/octet-stream' } }), 15)).rejects.toMatchObject({ status: 413 });
        await expect(readBytes(new Response(null, { status: 204 }), 5)).resolves.toHaveLength(0);
    });

    it('keeps the upstream error body for the caller, without buffering an error page without bound', async () => {
        const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 21201, message: 'Invalid To' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
        }));
        await expect(requestJson(fetchImpl, 'https://voiceml.voicetel.com/x')).rejects.toMatchObject({
            status: 400,
            message: 'Invalid To',
            code: 21201,
            body: { code: 21201, message: 'Invalid To' },
        });
        const huge = new HttpError(502, 'Upstream request failed');
        await expect(requestJson(async () => new Response('x'.repeat(200000), { status: 500 }), 'https://voiceml.voicetel.com/x'))
            .rejects.toMatchObject({ status: 500, message: 'Upstream request failed (500)' });
        expect(huge).toBeInstanceOf(HttpError);
    });

    it('turns a network failure into a retryable upstream error', async () => {
        await expect(requestJson(async () => {
            throw new Error('socket hang up');
        }, 'https://voiceml.voicetel.com/x')).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_UNAVAILABLE' });
    });
});
