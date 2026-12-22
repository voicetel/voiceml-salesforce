import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HttpError, readBytes, request } from '../server/http.js';
import { MediaService } from '../server/media-service.js';
import { VoiceMLClient } from '../server/voiceml-client.js';
import { RECORDING_SID, sessionCredentials, testState } from './helpers.js';

const URL = 'https://voiceml.voicetel.com/media/test';
const encode = (value) => new TextEncoder().encode(value);

function activeStream() {
    let timer;
    const body = new ReadableStream({
        start(controller) {
            let index = 0;
            timer = setInterval(() => {
                controller.enqueue(encode(String.fromCharCode(65 + index)));
                index += 1;
                if (index === 5) {
                    clearInterval(timer);
                    controller.close();
                }
            }, 15);
        },
        cancel() {
            clearInterval(timer);
        },
    });
    return new Response(body);
}

function idleStream(onCancel = () => {}) {
    return new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(encode('A'));
        },
        cancel() {
            onCancel();
        },
    }));
}

describe('streaming upstream timeout review', () => {
    it('allows an active stream to outlive the total request timeout', async () => {
        const response = await request(async () => activeStream(), URL, {
            stream: true,
            timeoutMs: 25,
            idleTimeoutMs: 120,
        });
        expect((await readBytes(response, 10)).toString()).toBe('ABCDE');
    });

    it('times out an idle stream as an upstream error and cancels it', async () => {
        let cancelled = false;
        const response = await request(async () => idleStream(() => {
            cancelled = true;
        }), URL, {
            stream: true,
            timeoutMs: 1000,
            idleTimeoutMs: 30,
        });
        await expect(readBytes(response, 10)).rejects.toMatchObject({
            status: 502,
            code: 'UPSTREAM_UNAVAILABLE',
        });
        expect(cancelled).toBe(true);
    });

    it('keeps total timeouts for header and ordinary bounded body reads', async () => {
        await expect(request(() => new Promise(() => {}), URL, { timeoutMs: 20 }))
            .rejects.toMatchObject({ status: 502, code: 'UPSTREAM_UNAVAILABLE' });
        const response = await request(async () => idleStream(), URL, { timeoutMs: 20 });
        await expect(readBytes(response, 10)).rejects.toBeInstanceOf(HttpError);
    });

    it('uses configurable streaming deadlines for both media fetch methods', async () => {
        const fetchImpl = vi.fn(async () => activeStream());
        const client = new VoiceMLClient({
            fetchImpl,
            allowedBaseUrls: ['https://voiceml.voicetel.com'],
            timeoutMs: 25,
            idleTimeoutMs: 120,
        });
        const audio = await client.getRecordingAudio(sessionCredentials(), RECORDING_SID);
        expect(await audio.text()).toBe('ABCDE');

        const idleClient = new VoiceMLClient({
            fetchImpl: async () => idleStream(),
            allowedBaseUrls: ['https://voiceml.voicetel.com'],
            timeoutMs: 1000,
            idleTimeoutMs: 30,
        });
        const media = await idleClient.fetchMedia(sessionCredentials(), URL);
        await expect(media.text()).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_UNAVAILABLE' });
    });

    it('sweeps only tracked uploads and leaves unrelated old files alone', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-streaming-review-'));
        const state = await testState();
        try {
            const trackedPath = path.join(directory, 'tracked.txt');
            const untrackedPath = path.join(directory, 'untracked.txt');
            await writeFile(trackedPath, 'tracked');
            await writeFile(untrackedPath, 'keep');
            const now = Date.now();
            const old = new Date(now - 10000);
            await utimes(trackedPath, old, old);
            await utimes(untrackedPath, old, old);
            await state.run(
                'INSERT INTO uploads (key, file_path, value, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
                'tracked-upload',
                trackedPath,
                state.seal({ filePath: trackedPath }),
                now,
                now + 1000,
            );
            const service = new MediaService({ state, directory });
            expect(await service.sweepExpired({ retentionSeconds: 1, now: () => now })).toBe(1);
            await expect(readFile(trackedPath)).rejects.toThrow();
            expect(await readFile(untrackedPath, 'utf8')).toBe('keep');
        } finally {
            await state.close();
            await rm(directory, { recursive: true, force: true });
        }
    });
});
