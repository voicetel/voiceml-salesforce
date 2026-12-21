import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionStore, VENDOR_CALL_KEY, VOICE_CALL } from '../server/session-store.js';
import { RECORDING_SID, sessionCredentials, testState } from './helpers.js';

describe('server session and recording grants', () => {
    let state;
    let store;
    beforeEach(async () => {
        state = await testState();
        store = new SessionStore({ state });
    });
    afterEach(async () => {
        await state.close();
    });

    it('requires both the bearer token and CSRF token', async () => {
        const session = await store.create(sessionCredentials());
        expect((await store.get(session.sessionToken, session.csrfToken)).accountSid).toBe(session.accountSid);
        await expect(store.get(session.sessionToken, 'wrong')).rejects.toThrow('session is missing');
        await expect(store.get('wrong', session.csrfToken)).rejects.toThrow('session is missing');
        // What the agent is given never includes the tenant key; the stored session has it.
        expect(session.apiKey).toBeUndefined();
        expect(session.signingKeySecret).toBeUndefined();
        expect(session.accessKeySha256).toBeUndefined();
        expect(session.identity).toBe('agent1');
        const stored = await store.getByToken(session.sessionToken);
        expect(stored.apiKey).toBe(sessionCredentials().apiKey);
        expect(stored.signingKeySecret).toBe(sessionCredentials().signingKeySecret);
        expect(stored.outgoingApplicationSid).toBe(sessionCredentials().outgoingApplicationSid);
        expect(stored.accessKeySha256).toBe(sessionCredentials().accessKeySha256);
    });

    it('expires sessions and revokes recording grants on logout', async () => {
        let time = 1000;
        store = new SessionStore({ state, ttlSeconds: 10, now: () => time });
        const session = await store.create(sessionCredentials());
        const grant = await store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'voice-call', 30);
        expect((await store.getRecordingGrant(grant.id)).recordingSid).toBe(RECORDING_SID);
        await store.destroy(session.sessionToken);
        await expect(store.get(session.sessionToken, session.csrfToken)).rejects.toThrow();
        await expect(store.getRecordingGrant(grant.id)).rejects.toThrow('invalid or expired');
        time += 10001;
        const expiring = await store.create(sessionCredentials());
        time += 10001;
        await expect(store.get(expiring.sessionToken, expiring.csrfToken)).rejects.toThrow('session is missing');
    });

    it('expires grants independently of the agent session', async () => {
        let time = 1000;
        store = new SessionStore({ state, now: () => time });
        const session = await store.create(sessionCredentials());
        const grant = await store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'voice-call', 5);
        time += 5001;
        await expect(store.getRecordingGrant(grant.id)).rejects.toThrow('invalid or expired');
        expect(await store.get(session.sessionToken, session.csrfToken)).toBeTruthy();
    });

    it('resolves a live session by token alone, and nothing once it is gone', async () => {
        let time = 1000;
        store = new SessionStore({ state, ttlSeconds: 10, now: () => time });
        const session = await store.create(sessionCredentials());
        expect((await store.getByToken(session.sessionToken)).accountSid).toBe(session.accountSid);
        expect(await store.getByToken('unknown')).toBeNull();
        time += 10001;
        expect(await store.getByToken(session.sessionToken)).toBeNull();
        const again = await store.create(sessionCredentials());
        await store.destroy(again.sessionToken);
        expect(await store.getByToken(again.sessionToken)).toBeNull();
    });

    it('resolves the same session from its stream token and its webhook id', async () => {
        const session = await store.create(sessionCredentials());
        expect((await store.getByEventStream(session.eventStreamToken)).sessionToken).toBe(session.sessionToken);
        expect((await store.getByWebhookId(session.webhookId)).sessionToken).toBe(session.sessionToken);
        await expect(store.getByEventStream('unknown')).rejects.toMatchObject({ status: 403, code: 'EVENT_STREAM_INVALID' });
        await expect(store.getByWebhookId('unknown')).rejects.toMatchObject({ status: 404, code: 'WEBHOOK_NOT_FOUND' });
        await store.destroy(session.sessionToken);
        // The agent's callback route survives logout for late provider callbacks.
        const route = await store.getByWebhookId(session.webhookId);
        expect(route).toMatchObject({ callbackRoute: true, accountSid: session.accountSid, identity: session.identity });
        expect(route.apiKey).toBe(sessionCredentials().apiKey);
        const next = await store.create(sessionCredentials());
        expect(next.webhookId).toBe(session.webhookId);
        expect(next.eventStreamKey).toBe(session.eventStreamKey);
        await expect(store.getByWebhookId('unknown')).rejects.toMatchObject({ status: 404 });
    });

    it('reuses a live grant and releases only what a logout should', async () => {
        let time = 1000;
        store = new SessionStore({ state, now: () => time });
        const session = await store.create(sessionCredentials());
        const recording = 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        const view = { kind: 'remote', sourceUrl: 'https://voiceml.voicetel.com/media/x.jpg', reuseKey: 'view:remote:x' };
        const first = await store.createRecordingGrant(session.sessionToken, session, recording, 'mms-view', 30, view);
        expect((await store.createRecordingGrant(session.sessionToken, session, recording, 'mms-view', 30, view)).id).toBe(first.id);
        // The same key under another session is another grant.
        const other = await store.create(sessionCredentials());
        expect((await store.createRecordingGrant(other.sessionToken, other, recording, 'mms-view', 30, view)).id).not.toBe(first.id);
        // A carrier link is served from disk: it needs no credentials and outlives the session.
        const carrier = await store.createRecordingGrant(session.sessionToken, session, 'MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'mms-upload', 30, { kind: 'upload', filePath: '/tmp/x.jpg', revokable: false });
        expect(await store.getRecordingGrant(carrier.id)).not.toHaveProperty('apiKey');
        expect((await store.getRecordingGrant(first.id)).recordingSid).toBe(recording);
        await store.destroy(session.sessionToken);
        await expect(store.getRecordingGrant(first.id)).rejects.toThrow('invalid or expired');
        expect((await store.getRecordingGrant(carrier.id)).kind).toBe('upload');
        time += 30001;
        await expect(store.getRecordingGrant(carrier.id)).rejects.toThrow('invalid or expired');
    });

    it('sweeps expired grants without disturbing longer-lived ones', async () => {
        let time = 1000;
        store = new SessionStore({ state, now: () => time });
        const session = await store.create(sessionCredentials());
        await state.transaction(async () => {
            for (let index = 0; index < 500; index += 1) {
                await store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'playback', 10, {});
            }
        });
        const day = await store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'mms-upload', 86400, { kind: 'upload' });
        time += 10001;
        expect((await store.getRecordingGrant(day.id)).kind).toBe('upload');
        expect(await store.grantCount()).toBe(1);
        expect(await store.activeCount()).toBe(1);
        expect((await state.sweep(time)).grants).toBe(500);
        expect(await store.grantCount()).toBe(1);
    });

    it('lets a session act only on the Voice Calls it created, the newest ones first', async () => {
        let time = 1000;
        store = new SessionStore({ state, now: () => time });
        const session = await store.create(sessionCredentials());
        const full = await store.getByToken(session.sessionToken);
        await state.transaction(async () => {
            for (let index = 0; index < 205; index += 1) {
                await store.own(full, VENDOR_CALL_KEY, `scv-${index}`);
            }
        });
        await store.own(full, VOICE_CALL, '0LQ1');
        expect(await store.owns(full, VENDOR_CALL_KEY, 'scv-204')).toBe(true);
        expect(await store.owns(full, VENDOR_CALL_KEY, 'scv-200')).toBe(true);
        // The oldest four have made way; recording the same one twice changes nothing.
        expect(await store.owns(full, VENDOR_CALL_KEY, 'scv-0')).toBe(false);
        expect(await store.owns(full, VOICE_CALL, '0LQ1')).toBe(true);
        expect(await store.owns(full, VOICE_CALL, '0LQ2')).toBe(false);
        const other = await store.getByToken((await store.create(sessionCredentials())).sessionToken);
        expect(await store.owns(other, VOICE_CALL, '0LQ1')).toBe(false);
        await store.destroy(session.sessionToken);
        expect(await state.all('SELECT 1 FROM session_owned')).toEqual([]);
    });

    it('records activity no more often than once per interval, most recently active first', async () => {
        let time = 1000;
        store = new SessionStore({ state, now: () => time });
        const first = await store.create({ ...sessionCredentials(), accountSid: 'ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
        time += 1000;
        const second = await store.create(sessionCredentials());
        expect((await store.liveSessions()).map((session) => session.accountSid)).toEqual([second.accountSid, first.accountSid]);
        time += 1000;
        // Too soon to write again.
        expect(await store.touch(first.key ?? (await store.getByToken(first.sessionToken)).key)).toBe(false);
        time += 60000;
        expect(await store.touch((await store.getByToken(first.sessionToken)).key)).toBe(true);
        expect((await store.liveSessions()).map((session) => session.accountSid)).toEqual([first.accountSid, second.accountSid]);
    });

    it('keeps sessions, what they created and their grants across a restart, sealed on disk', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-session-state-'));
        const filePath = path.join(directory, 'state.sqlite');
        try {
            const before = new SessionStore({ state: await testState(filePath) });
            const session = await before.create(sessionCredentials());
            const full = await before.getByToken(session.sessionToken);
            await before.own(full, VENDOR_CALL_KEY, 'scv-1');
            const grant = await before.createRecordingGrant(session.sessionToken, full, RECORDING_SID, 'voice-call', 300);
            const carrier = await before.createRecordingGrant(session.sessionToken, full, 'MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'mms-upload', 300, { kind: 'upload', revokable: false });
            await before.state.close();

            // Nothing in the file opens a session or acts as the tenant.
            const stored = await readFile(filePath);
            for (const secret of [session.sessionToken, session.csrfToken, session.eventStreamToken, session.webhookId, sessionCredentials().apiKey, grant.id]) {
                expect(stored.includes(Buffer.from(secret)), secret.slice(0, 8)).toBe(false);
            }

            const after = new SessionStore({ state: await testState(filePath) });
            const again = await after.get(session.sessionToken, session.csrfToken);
            expect(again).toMatchObject({ accountSid: session.accountSid, apiKey: sessionCredentials().apiKey, eventStreamToken: session.eventStreamToken, webhookId: session.webhookId });
            expect(await after.owns(again, VENDOR_CALL_KEY, 'scv-1')).toBe(true);
            expect(await after.owns(again, VENDOR_CALL_KEY, 'scv-2')).toBe(false);
            expect((await after.getRecordingGrant(grant.id)).recordingSid).toBe(RECORDING_SID);
            expect((await after.getRecordingGrant(carrier.id)).kind).toBe('upload');
            expect(await after.activeCount()).toBe(1);
            // A logout after the restart revokes what it would have before.
            await after.destroy(session.sessionToken);
            await expect(after.getRecordingGrant(grant.id)).rejects.toThrow('invalid or expired');
            expect((await after.getRecordingGrant(carrier.id)).kind).toBe('upload');
            await after.state.close();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});
