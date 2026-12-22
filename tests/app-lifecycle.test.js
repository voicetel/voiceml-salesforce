import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { ConversationStore } from '../server/conversation-store.js';
import { EventHub } from '../server/event-hub.js';
import { MediaService } from '../server/media-service.js';
import { SessionStore } from '../server/session-store.js';
import { appConfig, CALLER_ID, CUSTOMER_NUMBER, sessionCredentials, testState } from './helpers.js';

const BASE = 'https://voiceml.voicetel.com';
const LIST = `/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json`;

function row(last, dateCreated) {
    return {
        sid: `SM${last.repeat(32)}`,
        direction: 'inbound',
        status: 'received',
        from: CUSTOMER_NUMBER,
        to: CALLER_ID,
        body: `message ${last}`,
        num_media: 0,
        date_created: dateCreated,
    };
}

describe('connector message lifecycle', () => {
    let directory;
    let server;
    let baseUrl;
    let state;
    let sessionStore;
    let session;
    let conversationStore;
    let eventHub;
    let voicemlClient;
    let app;

    beforeEach(async () => {
        directory = await mkdtemp(path.join(tmpdir(), 'voiceml-lifecycle-'));
        state = await testState();
        sessionStore = new SessionStore({ state });
        session = await sessionStore.create(sessionCredentials());
        conversationStore = new ConversationStore({ state });
        eventHub = new EventHub({ state });
        voicemlClient = {
            validateBaseUrl: (value) => value,
            listMessages: vi.fn(async () => ({ messages: [] })),
            listMessageMedia: vi.fn(async () => ({ media_list: [] })),
            fetchMedia: vi.fn(async (_session, url) => {
                const type = url.endsWith('.jpg') ? 'image/jpeg' : 'text/html';
                return new Response('payload', { status: 200, headers: { 'Content-Type': type } });
            }),
        };
        app = createApp({
            config: appConfig({ mediaStorageDir: directory }),
            state,
            sessionStore,
            conversationStore,
            eventHub,
            voicemlClient,
            mediaService: new MediaService({
                state,
                directory,
                maxBytes: 1024,
                publicBaseUrl: appConfig().publicBaseUrl,
                secret: appConfig().recordingLinkSecret,
                ttlSeconds: 300,
            }),
            scvClient: {},
            fetchImpl: vi.fn(),
        });
        await new Promise((resolve) => {
            server = app.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await state.close();
        await rm(directory, { recursive: true, force: true });
    });

    const authenticated = (path, options = {}) => fetch(`${baseUrl}${path}`, {
        ...options,
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${session.sessionToken}`,
            'X-CSRF-Token': session.csrfToken,
            'Content-Type': 'application/json',
            ...options.headers,
        },
    });
    const list = async () => (await (await authenticated('/api/messages/conversations')).json()).conversations;
    const local = (value) => {
        const url = new URL(value);
        return `${baseUrl}${url.pathname}${url.search}`;
    };

    it('serves carrier-supplied media as a download unless its type is known to be passive', async () => {
        conversationStore.upsert(session.eventStreamKey, {
            type: 'message',
            sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            direction: 'inbound',
            status: 'received',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'two attachments',
            num_media: 2,
            media: [
                { sid: 'MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceUrl: `${BASE}/media/page.html`, contentType: 'text/html', filename: 'page.html', storage: 'remote' },
                { sid: 'MEcccccccccccccccccccccccccccccccc', sourceUrl: `${BASE}/media/photo.jpg`, contentType: 'image/jpeg', filename: 'photo.jpg', storage: 'remote' },
            ],
        });
        const [page, photo] = (await list())[0].messages[0].media;
        const html = await fetch(local(page.url));
        expect(html.status).toBe(200);
        expect(html.headers.get('content-type')).toBe('application/octet-stream');
        expect(html.headers.get('content-disposition')).toBe('attachment; filename="page.html"');
        expect(html.headers.get('content-security-policy')).toContain('sandbox');
        const image = await fetch(local(photo.url));
        expect(image.headers.get('content-type')).toBe('image/jpeg');
        expect(image.headers.get('content-disposition')).toBe('inline; filename="photo.jpg"');
    });

    it('reuses a media grant while it lives instead of minting one per list', async () => {
        conversationStore.upsert(session.eventStreamKey, {
            type: 'message',
            sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            direction: 'inbound',
            status: 'received',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'one attachment',
            num_media: 1,
            media: [{ sid: 'MEcccccccccccccccccccccccccccccccc', sourceUrl: `${BASE}/media/photo.jpg`, contentType: 'image/jpeg', storage: 'remote' }],
        });
        let first;
        for (let index = 0; index < 50; index += 1) {
            first ||= (await list())[0].messages[0].media[0].url;
        }
        expect(await sessionStore.grantCount()).toBe(1);
        expect((await list())[0].messages[0].media[0].url).toBe(first);
    });

    it('orders synced history chronologically whatever date format VoiceML used', async () => {
        voicemlClient.listMessages.mockResolvedValue({
            messages: [
                row('b', 'Wed, 09 Dec 2026 12:00:00 +0000'),
                row('c', 'Fri, 05 Dec 2026 12:00:00 +0000'),
                row('d', '2026-12-08T12:00:00Z'),
            ],
        });
        expect((await authenticated('/api/messages/sync', { method: 'POST', body: '{}' })).status).toBe(200);
        expect((await list())[0].messages.map((message) => message.body)).toEqual(['message c', 'message d', 'message b']);
    });

    it('walks from the newest page and returns the cursor into older history', async () => {
        // VoiceML, like Twilio, lists newest first: page 0 holds the newest message.
        voicemlClient.listMessages.mockImplementation(async (_session, query) => ({
            messages: [row(query.page === 0 ? '2' : '1', query.page === 0 ? '2026-12-08T13:00:00Z' : '2026-12-08T12:00:00Z')],
            ...(query.page === 0 ? { next_page_uri: `${BASE}${LIST}?PageSize=50&Page=1&PageToken=PAcursor` } : {}),
        }));
        const first = await (await authenticated('/api/messages/sync', { method: 'POST', body: JSON.stringify({ maxPages: 1 }) })).json();
        expect(first).toMatchObject({ complete: false, caughtUp: false, fetched: 1, next: { page: 1, pageToken: 'PAcursor' } });
        expect(voicemlClient.listMessages).toHaveBeenCalledTimes(1);

        const older = await (await authenticated('/api/messages/sync', { method: 'POST', body: JSON.stringify({ cursor: first.next }) })).json();
        expect(older).toMatchObject({ complete: true, caughtUp: true, fetched: 1, next: null });
        expect(voicemlClient.listMessages.mock.calls[1][1]).toMatchObject({ page: 1, pageToken: 'PAcursor' });
        expect(older.conversations[0].messages.map((message) => message.body)).toEqual(['message 1', 'message 2']);

        // A refresh starts at the newest page again and stops once nothing changed.
        voicemlClient.listMessages.mockClear();
        const refreshed = await (await authenticated('/api/messages/sync', { method: 'POST', body: JSON.stringify({ stopWhenKnown: true }) })).json();
        expect(refreshed).toMatchObject({ complete: false, caughtUp: true, fetched: 1 });
        expect(voicemlClient.listMessages).toHaveBeenCalledOnce();
        expect(voicemlClient.listMessages.mock.calls[0][1]).toMatchObject({ page: 0 });
    });

    it('refuses a malformed sync cursor', async () => {
        const response = await authenticated('/api/messages/sync', { method: 'POST', body: JSON.stringify({ cursor: { page: -1 } }) });
        expect(response.status).toBe(400);
        expect((await response.json()).code).toBe('INVALID_SYNC_CURSOR');
    });

    it('refuses to follow a next page on another host', async () => {
        voicemlClient.listMessages.mockResolvedValue({
            messages: [row('1', '2026-12-08T12:00:00Z')],
            next_page_uri: `https://attacker.example${LIST}?Page=1`,
        });
        const response = await authenticated('/api/messages/sync', { method: 'POST', body: '{}' });
        expect(response.status).toBe(502);
        expect((await response.json()).code).toBe('UPSTREAM_UNEXPECTED');
    });

    it('sweeps what nothing references any more', async () => {
        // Signed in three hours ago for a minute, and never logged out.
        const earlier = new SessionStore({ state, now: () => Date.now() - 3 * 3600 * 1000 });
        const stale = await earlier.create({ ...sessionCredentials(), accountSid: 'ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, { ttlSeconds: 60 });
        await conversationStore.upsert(stale.eventStreamKey, { ...row('e', '2026-12-08T12:00:00Z'), type: 'message' });
        // The live session stays within the lifetime.
        await list();
        await eventHub.publish({ eventStreamToken: 'stream-nobody-owns' }, { type: 'recording' });
        const old = path.join(directory, 'MEold.jpg');
        await writeFile(old, 'stale upload');
        // Only uploads tracked by the connector are retention candidates.
        await state.run(
            'INSERT INTO uploads (key, file_path, value, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
            'old-upload',
            old,
            state.seal({ filePath: old }),
            Date.now() - 10 * 86400 * 1000,
            Date.now() + 86400 * 1000,
        );
        const past = new Date(Date.now() - 10 * 86400 * 1000);
        await utimes(old, past, past);

        expect(await app.locals.maintenance()).toEqual({ swept: 1, dropped: 1, expired: 1 });
        // The agent's durable route retains late-callback threads independently
        // of the expired browser session; an unowned stream is dropped.
        expect(await conversationStore.list(stale.eventStreamKey)).toHaveLength(1);
        expect(await eventHub.pendingCount({ eventStreamToken: 'stream-nobody-owns' })).toBe(0);
        expect(await state.all('SELECT key FROM sessions')).toEqual([{ key: (await sessionStore.getByToken(session.sessionToken)).key }]);
        await expect(stat(old)).rejects.toThrow();
        // Still recognised: an authenticated request for the live session works.
        expect((await authenticated('/api/session')).status).toBe(200);
    });
});
