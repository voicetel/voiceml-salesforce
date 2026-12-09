import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { openState } from '../server/state-db.js';

// The connector as an operator runs it: the real entry point, as its own process.
const root = fileURLToPath(new URL('..', import.meta.url));
const entry = fileURLToPath(new URL('../server/index.js', import.meta.url));
const KEY = 'startup-test-state-encryption-key-0123456789abcdef';
const OTHER_KEY = 'startup-test-with-another-encryption-key-0123456';

async function freePort() {
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
}

async function until(ready, { timeoutMs = 10000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            if (await ready()) {
                return;
            }
        } catch {
            // Not up yet.
        }
        if (Date.now() > deadline) {
            throw new Error('The connector did not come up in time');
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

describe('connector startup', () => {
    let directory;
    let filePath;
    let port;
    let launched;
    beforeEach(async () => {
        directory = await mkdtemp(path.join(tmpdir(), 'voiceml-startup-'));
        filePath = path.join(directory, 'state', 'connector.sqlite');
        port = await freePort();
        launched = [];
    });
    afterEach(async () => {
        for (const child of launched) {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
        }
        await rm(directory, { recursive: true, force: true });
    });

    // Starts the connector with only what this test sets, never the test
    // runner's own environment.
    function start(settings) {
        const child = spawn(process.execPath, [entry], {
            cwd: root,
            env: {
                PATH: process.env.PATH,
                HOST: '127.0.0.1',
                PORT: String(port),
                PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
                STATE_DATABASE_PATH: filePath,
                STATE_ENCRYPTION_KEY: KEY,
                RECORDING_LINK_SECRET: 'startup-test-recording-link-secret-0123456789abcdef',
                MEDIA_STORAGE_DIR: path.join(directory, 'media'),
                DIST_DIRECTORY: path.join(directory, 'no-built-assets'),
                SFDC_PUB_SUB_REPLAY_FILE: path.join(directory, 'replay.json'),
                ...settings,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', (chunk) => { output += chunk; });
        child.stderr.on('data', (chunk) => { output += chunk; });
        const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
        launched.push(child);
        return { child, done, output: () => output.replace(/ExperimentalWarning[^\n]*|trace-warnings[^\n]*\n?/g, '') };
    }

    it('starts, answers a health check, and stops cleanly with its state on disk', async () => {
        const running = start();
        await until(async () => {
            const response = await fetch(`http://127.0.0.1:${port}/api/health`);
            return response.ok && (await response.json()).status === 'ok';
        });
        running.child.kill('SIGTERM');
        expect(await running.done).toEqual({ code: 0, signal: null });
        expect(running.output()).toContain('SIGTERM received');
        expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    }, 20000);

    it('refuses to start without a key, with the example key, or with a weak key', async () => {
        for (const [settings, message] of [
            [{ STATE_ENCRYPTION_KEY: '' }, 'STATE_ENCRYPTION_KEY must be set'],
            [{ STATE_ENCRYPTION_KEY: 'replace-with-a-long-random-value' }, 'STATE_ENCRYPTION_KEY must be an independent random value'],
            [{ STATE_ENCRYPTION_KEY: 'too-short' }, 'at least 32 characters'],
        ]) {
            const running = start(settings);
            expect(await running.done, JSON.stringify(settings)).toEqual({ code: 1, signal: null });
            expect(running.output()).toContain(message);
        }
        await expect(stat(filePath)).rejects.toThrow();
    }, 20000);

    it('refuses to start with a key other than the one that sealed its state', async () => {
        // Something is sealed into the state file, as a sign-in would do.
        const writer = await openState({ filePath, encryptionKey: KEY });
        await writer.run(
            'INSERT INTO threads (stream_key, sid, position, first_seen, value) VALUES (?, ?, ?, ?, ?)',
            'stream', 'SM1', 1, 1, writer.seal({ body: 'sealed with the first key' }),
        );
        await writer.close();

        const refused = start({ STATE_ENCRYPTION_KEY: OTHER_KEY });
        expect(await refused.done).toEqual({ code: 1, signal: null });
        expect(refused.output()).toContain('STATE_ENCRYPTION_KEY is not the key that sealed the state database');

        // The key that sealed it still starts, and stops before serving anything.
        const allowed = start();
        await until(() => allowed.output().includes('listening'));
        allowed.child.kill('SIGTERM');
        expect(await allowed.done).toEqual({ code: 0, signal: null });
    }, 20000);
});
