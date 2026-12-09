import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseEncryptionKey } from '../server/state-key.js';
import { openState } from '../server/state-db.js';
import { STATE_ENCRYPTION_KEY, testState } from './helpers.js';

const OTHER_KEY = 'another-state-encryption-key-0123456789abcdef';

async function temporaryDatabase(prefix) {
    const directory = await mkdtemp(path.join(tmpdir(), prefix));
    return { directory, filePath: path.join(directory, 'state.sqlite') };
}

describe('state database', () => {
    let state;
    beforeEach(async () => {
        state = await testState();
    });
    afterEach(async () => {
        await state.close();
    });

    it('seals a value so that neither its contents nor the key can be read from it', () => {
        const value = { apiKey: 'tenant-secret-key', list: [1, { a: null }], text: 'hello' };
        const sealed = state.seal(value);
        expect(sealed).not.toContain('tenant-secret-key');
        expect(sealed).not.toContain('hello');
        expect(state.open(sealed)).toEqual(value);
        // A fresh IV every time, so two copies of one value look nothing alike.
        expect(state.seal(value)).not.toBe(sealed);
        expect(state.open(state.seal(value))).toEqual(value);
    });

    it('refuses a value that was altered, and one sealed with another key', async () => {
        const sealed = state.seal({ apiKey: 'tenant-secret-key' });
        const [version, iv, data] = sealed.split('.');
        const tampered = Buffer.from(data, 'base64url');
        tampered[0] ^= 0xff;
        expect(() => state.open([version, iv, tampered.toString('base64url')].join('.'))).toThrow('STATE_ENCRYPTION_KEY has changed, or the state database is damaged');
        expect(() => state.open('not-a-sealed-value')).toThrow('could not be opened');

        const { directory, filePath } = await temporaryDatabase('voiceml-state-key-');
        try {
            const writer = await testState(filePath);
            await writer.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'a', 9);
            await writer.run('INSERT INTO threads (stream_key, sid, position, first_seen, value) VALUES (?, ?, ?, ?, ?)', 'stk', 'SM1', 1, 1, writer.seal({ text: 'sealed with the first key' }));
            await writer.close();
            // A different key cannot open what was sealed, and the connector says so at startup.
            await expect(openState({ filePath, encryptionKey: OTHER_KEY })).rejects.toThrow('STATE_ENCRYPTION_KEY is not the key that sealed the state database');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('commits a transaction as a whole, or not at all', async () => {
        await state.run('INSERT INTO counters (name, value) VALUES (?, ?)', 'n', 0);
        await expect(state.transaction(async () => {
            await state.run('UPDATE counters SET value = 5 WHERE name = ?', 'n');
            // Work opened inside a transaction is part of it.
            await state.transaction(() => state.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'inside', 9));
            throw new Error('the unit failed');
        })).rejects.toThrow('the unit failed');
        expect((await state.get('SELECT value FROM counters WHERE name = ?', 'n')).value).toBe(0);
        expect(await state.get('SELECT key FROM markers WHERE key = ?', 'inside')).toBeUndefined();

        await state.transaction(() => state.run('UPDATE counters SET value = 7 WHERE name = ?', 'n'));
        expect((await state.get('SELECT value FROM counters WHERE name = ?', 'n')).value).toBe(7);
    });

    it('never interleaves a transaction with other work', async () => {
        const order = [];
        await state.transaction(async () => {
            await state.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'first', 9);
            await new Promise((resolve) => setTimeout(resolve, 5));
            order.push('first committed');
        });
        const paused = state.transaction(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            await state.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'second', 9);
            order.push('second committed');
        });
        const outside = state.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'outside', 9).then(() => order.push('outside ran'));
        await Promise.all([paused, outside]);
        expect(order).toEqual(['first committed', 'second committed', 'outside ran']);
    });

    it('counts in order, forgets a session with everything scoped to it, and sweeps what expired', async () => {
        expect([await state.counter('jobs'), await state.counter('jobs'), await state.counter('jobs')]).toEqual([1, 2, 3]);
        await state.run('INSERT INTO sessions (key, stream_key, webhook_key, account_sid, base_url, csrf_hash, value, last_active_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', 'sk', 'stk', 'wk', 'AC', 'https://voiceml.voicetel.com', 'h', 'v', 1, 1000);
        await state.run('INSERT INTO event_streams (stream_key, last_seq, delivered_seq) VALUES (?, ?, ?)', 'stk', 2, 1);
        await state.run('INSERT INTO events (stream_key, seq, event_id, value, created_at) VALUES (?, ?, ?, ?, ?)', 'stk', 1, 'e1', 'v', 1);
        await state.run('INSERT INTO threads (stream_key, sid, position, first_seen, value) VALUES (?, ?, ?, ?, ?)', 'stk', 'SM1', 1, 1, 'v');
        await state.run('INSERT INTO pending_statuses (stream_key, sid, value) VALUES (?, ?, ?)', 'stk', 'SM2', 'v');
        await state.run('INSERT INTO session_owned (session_key, kind, value, position) VALUES (?, ?, ?, ?)', 'sk', 'voiceCall', '0LQ1', 1);
        await state.run('INSERT INTO grants (key, session_key, kind, revokable, ttl_seconds, expires_at, value) VALUES (?, ?, ?, ?, ?, ?, ?)', 'gk', 'sk', 'recording', 1, 5, 1000, 'v');
        await state.forgetSession('sk');
        for (const table of ['sessions', 'event_streams', 'events', 'threads', 'pending_statuses', 'session_owned']) {
            expect(await state.all(`SELECT 1 FROM ${table}`), table).toEqual([]);
        }
        // A grant outlives its session and expires on its own.
        expect(await state.all('SELECT key FROM grants')).toEqual([{ key: 'gk' }]);

        await state.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'old', 500);
        await state.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'new', 5000);
        await state.run('INSERT INTO event_streams (stream_key, last_seq, delivered_seq) VALUES (?, ?, ?)', 'orphan', 1, 0);
        expect(await state.sweep(1000)).toMatchObject({ grants: 1, markers: 1, streams: 1 });
        expect(await state.all('SELECT key FROM markers')).toEqual([{ key: 'new' }]);
        expect(await state.all('SELECT key FROM grants')).toEqual([]);
        expect(await state.all('SELECT stream_key FROM event_streams')).toEqual([]);
    });

    it('is created private, keeps its contents sealed, and reopens with its schema unchanged', async () => {
        const { directory, filePath } = await temporaryDatabase('voiceml-state-file-');
        try {
            const first = await testState(filePath);
            await first.run('INSERT INTO markers (key, expires_at) VALUES (?, ?)', 'kept', 9);
            await first.run('INSERT INTO threads (stream_key, sid, position, first_seen, value) VALUES (?, ?, ?, ?, ?)', 'stk', 'SM1', 1, 1, first.seal({ body: 'private message body', apiKey: 'tenant-secret-key' }));
            await first.close();
            // Owner-only: the file holds what the connector was told in confidence.
            expect((await stat(filePath)).mode & 0o777).toBe(0o600);
            expect((await stat(directory)).mode & 0o777).toBe(0o700);
            // What it holds is sealed, not merely protected by permissions.
            const stored = await readFile(filePath);
            expect(stored.includes(Buffer.from('private message body'))).toBe(false);
            expect(stored.includes(Buffer.from('tenant-secret-key'))).toBe(false);

            const again = await testState(filePath);
            expect(await again.get('SELECT key FROM markers WHERE key = ?', 'kept')).toEqual({ key: 'kept' });
            expect(again.open((await again.get('SELECT value FROM threads WHERE sid = ?', 'SM1')).value)).toEqual({ body: 'private message body', apiKey: 'tenant-secret-key' });
            expect((await again.get('SELECT version FROM schema_version')).version).toBe(1);
            await again.close();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('refuses to open without a key, and to open a database from a newer connector', async () => {
        await expect(openState({ filePath: ':memory:' })).rejects.toThrow('STATE_ENCRYPTION_KEY must be set');
        await expect(openState({ filePath: ':memory:', encryptionKey: 'too-short' })).rejects.toThrow('STATE_ENCRYPTION_KEY');
        await expect(openState({ filePath: null, encryptionKey: STATE_ENCRYPTION_KEY })).rejects.toThrow('STATE_DATABASE_PATH must be set');

        const { directory, filePath } = await temporaryDatabase('voiceml-state-newer-');
        try {
            const first = await testState(filePath);
            await first.run('UPDATE schema_version SET version = 99');
            await first.close();
            await expect(testState(filePath)).rejects.toThrow('newer connector');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});

describe('STATE_ENCRYPTION_KEY', () => {
    it('accepts an encoded key, derives one from any other strong secret, and refuses a weak one', () => {
        const encoded = Buffer.alloc(32, 7).toString('base64');
        expect(parseEncryptionKey(encoded)).toEqual(Buffer.alloc(32, 7));        expect(parseEncryptionKey('ab'.repeat(32))).toEqual(Buffer.alloc(32, 0xab));
        expect(parseEncryptionKey(STATE_ENCRYPTION_KEY)).toEqual(parseEncryptionKey(STATE_ENCRYPTION_KEY));
        expect(parseEncryptionKey(STATE_ENCRYPTION_KEY)).not.toEqual(parseEncryptionKey(OTHER_KEY));
        expect(parseEncryptionKey(undefined)).toBeNull();
        expect(() => parseEncryptionKey('replace-with-a-long-random-value')).toThrow('at least 32 characters');
        expect(() => parseEncryptionKey('short')).toThrow('at least 32 characters');
    });
});
