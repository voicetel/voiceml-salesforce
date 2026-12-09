import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { EventHub } from '../server/event-hub.js';
import { MediaService } from '../server/media-service.js';
import { SessionStore } from '../server/session-store.js';
import { appConfig, CALLER_ID, CUSTOMER_NUMBER, sessionCredentials, testState } from './helpers.js';

const OUTBOUND_SID = 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const INBOUND_SID = 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OPT_OUT_SID = 'SMcccccccccccccccccccccccccccccccc';
const OPT_IN_SID = 'SMdddddddddddddddddddddddddddddddd';

function signatureFor(url, params, apiKey) {
    const payload = Object.keys(params).sort().reduce((body, key) => `${body}${key}${params[key]}`, url);
    return createHmac('sha1', apiKey).update(payload).digest('base64');
}

describe('SMS and MMS HTTP integration', () => {
    let directory;
    let server;
    let baseUrl;
    let state;
    let sessionStore;
    let session;
    let eventHub;
    let voicemlClient;

    beforeEach(async () => {
        directory = await mkdtemp(path.join(tmpdir(), 'voiceml-app-messaging-'));
        state = await testState();
        sessionStore = new SessionStore({ state });
        session = await sessionStore.create(sessionCredentials());
        eventHub = new EventHub({ state });
        voicemlClient = {
            validateBaseUrl: vi.fn((value) => value),
            validateCredentials: vi.fn(async () => ({})),
            createMessage: vi.fn(async (_session, input) => ({
                sid: OUTBOUND_SID,
                direction: 'outbound-api',
                status: 'queued',
                from: input.From,
                to: input.To,
                body: input.Body || '',
                num_media: input.MediaUrl?.length || 0,
                num_segments: 1,
                date_created: '2026-12-08T12:00:00Z',
                date_updated: '2026-12-08T12:00:00Z',
            })),
            listMessages: vi.fn(async () => ({ messages: [] })),
            listMessageMedia: vi.fn(async () => ({ media_list: [] })),
            fetchMedia: vi.fn(async () => new Response('JPEG', {
                status: 200,
                headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '4' },
            })),
        };
        const app = createApp({
            config: appConfig({
                mediaStorageDir: directory,
                mediaMaxBytes: 16,
                mediaLinkTtlSeconds: 300,
            }),
            state,
            sessionStore,
            eventHub,
            voicemlClient,
            mediaService: new MediaService({
                state,
                directory,
                maxBytes: 16,
                publicBaseUrl: appConfig().publicBaseUrl,
                secret: appConfig().recordingLinkSecret,
                ttlSeconds: 300,
            }),
            scvClient: {},
            fetchImpl: vi.fn(),
        });
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
        await state.close();
    });

    function authenticated(path, options = {}) {
        return fetch(`${baseUrl}${path}`, {
            ...options,
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${session.sessionToken}`,
                'X-CSRF-Token': session.csrfToken,
                ...(typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
                ...options.headers,
            },
        });
    }

    function localUrl(value) {
        const url = new URL(value);
        return `${baseUrl}${url.pathname}${url.search}`;
    }

    function callback(body) {
        const url = `${appConfig().publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`;
        return fetch(`${baseUrl}/api/public/voiceml/events/${session.webhookId}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'X-Twilio-Signature': signatureFor(url, body, sessionCredentials().apiKey),
            },
            body: new URLSearchParams(body).toString(),
        });
    }

    it('uploads, sends, and downloads an MMS with byte ranges', async () => {
        const form = new FormData();
        form.append('file', new File(['hello'], 'note.txt', { type: 'text/plain' }));
        const uploadedResponse = await authenticated('/api/messages/media', { method: 'POST', body: form });
        expect(uploadedResponse.status, await uploadedResponse.clone().text()).toBe(201);
        const uploaded = await uploadedResponse.json();
        expect(uploaded.source_url).toContain('/api/public/recordings/');
        expect(uploaded.content_type).toBe('text/plain');

        const sentResponse = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({
                To: CUSTOMER_NUMBER,
                From: CALLER_ID,
                Body: 'Photo caption',
                MediaUrl: [uploaded.source_url],
                media: [uploaded],
            }),
        });
        expect(sentResponse.status).toBe(201);
        const sent = await sentResponse.json();
        expect(sent.direction).toBe('outbound-api');
        expect(sent.numMedia).toBe(1);
        expect(voicemlClient.createMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            To: CUSTOMER_NUMBER,
            From: CALLER_ID,
            MediaUrl: [uploaded.source_url],
            StatusCallback: `${appConfig().publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`,
        }));
        expect(voicemlClient.createMessage.mock.calls[0][1].media).toBeUndefined();

        const conversationsResponse = await authenticated('/api/messages/conversations');
        const { conversations } = await conversationsResponse.json();
        expect(conversations).toHaveLength(1);
        expect(conversations[0].messages).toHaveLength(1);
        const attachment = conversations[0].messages[0].media[0];
        expect(attachment.allowed).toBe(true);
        const download = await fetch(localUrl(attachment.url), { headers: { Range: 'bytes=1-3' } });
        expect(download.status).toBe(206);
        expect(download.headers.get('content-range')).toBe('bytes 1-3/5');
        expect(await download.text()).toBe('ell');
    });

    it('processes inbound MMS, delivery receipts, duplicates, and STOP/START', async () => {
        const initialResponse = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID, Body: 'Initial outbound' }),
        });
        expect(initialResponse.status, await initialResponse.clone().text()).toBe(201);
        const inbound = {
            MessageSid: INBOUND_SID,
            From: CUSTOMER_NUMBER,
            To: CALLER_ID,
            Body: 'Inbound photo',
            NumMedia: '1',
            MediaUrl0: 'https://voiceml.voicetel.com/media/MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
            MediaContentType0: 'image/jpeg',
        };
        expect((await callback(inbound)).status).toBe(204);
        expect((await callback(inbound)).status).toBe(204);
        expect((await callback({ MessageSid: OUTBOUND_SID, SmsStatus: 'delivered' })).status).toBe(204);
        expect((await callback({ MessageSid: OPT_OUT_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'STOP' })).status).toBe(204);

        let response = await authenticated('/api/messages/conversations');
        let { conversations } = await response.json();
        expect(conversations[0].messages).toHaveLength(3);
        expect(conversations[0].messages.map((message) => message.direction)).toEqual(['outbound-api', 'inbound', 'inbound']);
        expect(conversations[0].messages[0].status).toBe('delivered');
        expect(conversations[0].messages[1].media[0].allowed).toBe(true);
        const remoteDownload = await fetch(localUrl(conversations[0].messages[1].media[0].url));
        expect(remoteDownload.status).toBe(200);
        expect(await remoteDownload.text()).toBe('JPEG');

        const blocked = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID, Body: 'Blocked' }),
        });
        expect(blocked.status).toBe(400);
        expect((await blocked.json()).code).toBe(21610);
        expect((await callback({ MessageSid: OPT_IN_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'START' })).status).toBe(204);
        const allowed = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID, Body: 'Allowed again' }),
        });
        expect(allowed.status).toBe(201);
        response = await authenticated('/api/messages/conversations');
        conversations = (await response.json()).conversations;
        expect(conversations[0].messages.find((message) => message.sid === OUTBOUND_SID).body).toBe('Allowed again');
        expect(conversations[0].messages.find((message) => message.sid === OPT_IN_SID).optOutType).toBe('START');
    });

    it('synchronizes message history and rejects disallowed media hosts', async () => {
        voicemlClient.listMessages.mockResolvedValue({
            messages: [{
                sid: INBOUND_SID,
                direction: 'inbound',
                status: 'received',
                from: CUSTOMER_NUMBER,
                to: CALLER_ID,
                body: 'Remote attachment',
                num_media: 1,
                date_created: '2026-12-08T12:00:00Z',
            }],
        });
        voicemlClient.listMessageMedia.mockResolvedValue({
            media_list: [{
                sid: 'MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                source_url: 'https://attacker.example/file.jpg',
                content_type: 'image/jpeg',
            }],
        });
        const response = await authenticated('/api/messages/sync', { method: 'POST', body: '{}' });
        expect(response.status).toBe(200);
        const result = await response.json();
        const media = result.conversations[0].messages[0].media[0];
        expect(media.allowed).toBe(false);
        expect(media.url).toBeNull();
    });

    it('requires text or an attachment and rejects an invalid content type', async () => {
        const response = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID }),
        });
        expect(response.status).toBe(400);
        const form = new FormData();
        form.append('file', new File(['x'], 'unsafe.exe', { type: 'application/x-msdownload' }));
        const rejected = await authenticated('/api/messages/media', { method: 'POST', body: form });
        expect(rejected.status, await rejected.clone().text()).toBe(415);
    });

    it('never serves a local file or a caller-chosen type from attachment records sent with a message', async () => {
        const sent = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({
                To: CUSTOMER_NUMBER,
                From: CALLER_ID,
                Body: 'forged',
                media: [{ storage: 'upload', filePath: '/etc/hostname', sourceUrl: 'x', contentType: 'text/html' }],
                StatusCallback: 'https://attacker.example/receipts',
                MessagingServiceSid: 'MGaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            }),
        });
        expect(sent.status).toBe(201);
        const message = await sent.json();
        expect(message.media).toEqual([]);
        const forwarded = voicemlClient.createMessage.mock.calls[0][1];
        expect(forwarded.StatusCallback).toBe(`${appConfig().publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`);
        expect(forwarded.MessagingServiceSid).toBeUndefined();
        expect(forwarded.media).toBeUndefined();

        // A MediaUrl that is not this connector's own upload stays remote, and is
        // viewable only on the account's VoiceML origin.
        const remote = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID, MediaUrl: ['https://attacker.example/x.html'] }),
        });
        expect(remote.status).toBe(201);
        expect((await remote.json()).media[0]).toMatchObject({ allowed: false, url: null, sourceUrl: 'https://attacker.example/x.html' });
    });

    it('refuses malformed media URLs and clamps the thread length', async () => {
        const bad = await authenticated('/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID, MediaUrl: ['file:///etc/passwd'] }),
        });
        expect(bad.status).toBe(400);
        expect((await bad.json()).code).toBe('INVALID_MEDIA_URL');
        for (const limit of ['-5', '0', 'abc', '100000']) {
            expect((await authenticated(`/api/messages/conversations?limit=${limit}`)).status).toBe(200);
        }
    });
});
