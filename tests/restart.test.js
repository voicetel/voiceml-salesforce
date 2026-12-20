import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { openState } from '../server/state-db.js';
import { appConfig, CALLER_ID, CALL_SID, CUSTOMER_NUMBER, RECORDING_SID, sessionCredentials, signInCredentials, STATE_ENCRYPTION_KEY, tenant } from './helpers.js';

const STOP_SID = 'SMcccccccccccccccccccccccccccccccc';

function signatureFor(url, params, apiKey) {
    const payload = Object.keys(params).sort().reduce((body, key) => `${body}${key}${params[key]}`, url);
    return createHmac('sha1', apiKey).update(payload).digest('base64');
}

// Reads a server-sent event stream until a frame arrives, or the deadline passes.
async function firstFrame(response, field) {
    const reader = response.body.getReader();
    const deadline = Date.now() + 2000;
    let text = '';
    try {
        while (!text.includes(field) && Date.now() < deadline) {
            const { value, done } = await Promise.race([
                reader.read(),
                new Promise((resolve) => setTimeout(() => resolve({ value: undefined, done: false }), 50)),
            ]);
            if (done) break;
            text += new TextDecoder().decode(value || new Uint8Array());
        }
    } finally {
        await reader.cancel();
    }
    return text;
}

describe('a connector restart', () => {
    let directory;
    let filePath;
    let scvClient;
    let voicemlClient;
    let running;

    // Starts the connector on the state file, as a fresh process would.
    async function start({ config = {}, fetchImpl = vi.fn() } = {}) {
        const state = await openState({ filePath, encryptionKey: STATE_ENCRYPTION_KEY });
        const app = createApp({
            config: appConfig({ scvAllowedOrgIds: new Set([tenant().orgId]), mediaStorageDir: directory, ...config }),
            state,
            scvClient,
            voicemlClient,
            fetchImpl,
        });
        const server = await new Promise((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        running = { app, server, state, baseUrl: `http://127.0.0.1:${server.address().port}` };
        return running;
    }

    // Stops it the way a signal does: streams closed and state closed, nothing discarded.
    async function stop() {
        const current = running;
        running = null;
        current.app.locals.sfdcMessageBridge?.stop();
        await current.app.locals.eventHub.closeAll();
        current.server.closeAllConnections();
        await new Promise((resolve) => current.server.close(resolve));
        await current.state.close();
    }

    beforeEach(async () => {
        directory = await mkdtemp(path.join(tmpdir(), 'voiceml-restart-'));
        filePath = path.join(directory, 'state', 'connector.sqlite');
        scvClient = {
            createVoiceCall: vi.fn(async () => ({ data: { voiceCallId: '0LQ1' }, status: 200 })),
            updateVoiceCall: vi.fn(async () => ({ data: { success: true }, status: 200 })),
        };
        voicemlClient = {
            validateBaseUrl: (value) => value,
            validateCredentials: async () => ({}),
            listCallRecordings: async () => ({ recordings: [{ sid: RECORDING_SID, date_created: '2026-12-08T12:00:00Z' }] }),
            getRecording: async () => ({ sid: RECORDING_SID, duration: '12' }),
            getRecordingAudio: async () => new Response('AUDIO', { status: 200, headers: { 'Content-Type': 'audio/x-wav' } }),
            createMessage: vi.fn(async (_session, input) => ({
                sid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                direction: 'outbound-api',
                status: 'queued',
                from: input.From,
                to: input.To,
                body: input.Body || '',
                num_media: input.MediaUrl?.length || 0,
                date_created: '2026-12-08T12:00:00Z',
            })),
            listMessages: async () => ({ messages: [] }),
            listMessageMedia: async () => ({ media_list: [] }),
        };
    });

    afterEach(async () => {
        if (running) {
            await stop();
        }
        await rm(directory, { recursive: true, force: true });
    });

    const request = (base, url, options = {}) => fetch(`${base}${url}`, {
        ...options,
        headers: { Accept: 'application/json', ...(options.body && typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    });
    const authenticated = (base, session, url, options = {}) => request(base, url, {
        ...options,
        headers: { Authorization: `Bearer ${session.sessionToken}`, 'X-CSRF-Token': session.csrfToken, ...options.headers },
    });
    const local = (base, url) => `${base}${new URL(url).pathname}${new URL(url).search}`;

    it('keeps an agent signed in with everything the agent had, and delivers what arrived meanwhile', async () => {
        const before = await start();
        const signedIn = await request(before.baseUrl, '/api/public/session', { method: 'POST', body: JSON.stringify(signInCredentials()) });
        expect(signedIn.status).toBe(201);
        const session = await signedIn.json();

        // A Voice Call, a playback link, an attachment and a message.
        const call = await authenticated(before.baseUrl, session, '/api/scv/voice-calls', {
            method: 'POST',
            body: JSON.stringify({ tenant: tenant(), vendorCallKey: 'scv-1', initiationMethod: 'Outbound', to: CUSTOMER_NUMBER, from: CALLER_ID }),
        });
        expect(call.status).toBe(200);
        const linked = await authenticated(before.baseUrl, session, '/api/voiceml/recording-links', {
            method: 'POST',
            body: JSON.stringify({ callSid: CALL_SID, callId: 'salesforce-voice-call' }),
        });
        const playback = (await linked.json()).url;
        const form = new FormData();
        form.append('file', new File(['hello'], 'note.txt', { type: 'text/plain' }));
        const uploaded = await (await authenticated(before.baseUrl, session, '/api/messages/media', { method: 'POST', body: form })).json();
        const callbackUrl = session.webhookUrl;
        const callback = (body) => request(before.baseUrl, new URL(callbackUrl).pathname, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signatureFor(callbackUrl, body, sessionCredentials().apiKey) },
            body: new URLSearchParams(body).toString(),
        });
        const sent = await authenticated(before.baseUrl, session, '/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID, Body: 'Before the restart' }),
        });
        expect(sent.status).toBe(201);
        expect((await callback({ MessageSid: STOP_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'STOP' })).status).toBe(204);

        // The agent is not connected when VoiceML reports the recording.
        expect((await callback({ RecordingSid: RECORDING_SID, RecordingStatus: 'completed', CallSid: CALL_SID, RecordingDuration: '12' })).status).toBe(204);
        await stop();

        // A new process on the same state file.
        const after = await start();
        expect((await authenticated(after.baseUrl, session, '/api/session')).status).toBe(200);

        // It may still finish the Voice Call it created before the restart, and no other.
        const finished = await authenticated(after.baseUrl, session, '/api/scv/voice-calls/0LQ1', {
            method: 'PATCH',
            body: JSON.stringify({ tenant: tenant(), isActiveCall: false, endTime: '2026-12-08T12:01:00Z' }),
        });
        expect(finished.status).toBe(200);
        const foreign = await authenticated(after.baseUrl, session, '/api/scv/voice-calls/0LQ9', {
            method: 'PATCH',
            body: JSON.stringify({ tenant: tenant(), isActiveCall: false }),
        });
        expect(foreign.status).toBe(404);

        // Its playback link still plays.
        const range = await fetch(local(after.baseUrl, playback), { headers: { Range: 'bytes=0-4' } });
        expect(range.status).toBe(200);
        expect(await range.text()).toBe('AUDIO');
        // So does the carrier's link to the attachment.
        const attachment = await fetch(local(after.baseUrl, uploaded.source_url));
        expect(attachment.status).toBe(200);
        expect(await attachment.text()).toBe('hello');

        // Its thread and the opt-out it learned are still there.
        const { conversations } = await (await authenticated(after.baseUrl, session, '/api/messages/conversations')).json();
        expect(conversations).toHaveLength(1);
        expect(conversations[0].messages.map((message) => [message.body, message.optOutType])).toEqual([['Before the restart', ''], ['STOP', 'STOP']]);
        const blocked = await authenticated(after.baseUrl, session, '/api/messages', {
            method: 'POST',
            body: JSON.stringify({ To: CUSTOMER_NUMBER, From: CALLER_ID, Body: 'Blocked' }),
        });
        expect(blocked.status).toBe(400);
        expect((await blocked.json()).code).toBe(21610);

        // What arrived while nobody was listening is delivered on reconnect,
        // once: the inbound STOP, then the recording, in the order they came.
        const stream = await fetch(local(after.baseUrl, session.eventsUrl));
        const delivered = await firstFrame(stream, '"type":"recording"');
        expect(delivered.match(/event: voiceml/g)).toHaveLength(2);
        expect(delivered.indexOf('"body":"STOP"')).toBeLessThan(delivered.indexOf('"type":"recording"'));
        const again = await fetch(local(after.baseUrl, session.eventsUrl));
        expect(await firstFrame(again, 'event: voiceml')).not.toContain('event: voiceml');

        // A logout after the restart still ends everything it should.
        expect((await authenticated(after.baseUrl, session, '/api/session/logout', { method: 'POST', body: '{}' })).status).toBe(200);
        expect((await authenticated(after.baseUrl, session, '/api/session')).status).toBe(401);
        const revoked = await fetch(local(after.baseUrl, playback));
        expect(revoked.status).toBe(403);
        // The carrier may still be fetching media it was already given.
        expect((await fetch(local(after.baseUrl, uploaded.source_url))).status).toBe(200);
    });

    it('forwards to Salesforce the messages a restart found waiting', async () => {
        const salesforce = vi.fn(async () => new Response(JSON.stringify({ message: 'Salesforce is down' }), { status: 503, headers: { 'Content-Type': 'application/json' } }));
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const messaging = {
            sfdcMessaging: {
                enabled: true,
                consumerKey: 'connected-app-key',
                privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
                subject: 'integration@example.com',
                scrtBaseUrl: 'https://example.my.salesforce-scrt.com',
                orgId: '00D000000000000AAA',
                authorizationContext: 'VoiceMLCustomChannel',
                channelAddressIdentifier: CALLER_ID,
                instanceUrl: 'https://example.my.salesforce.com',
                pubSubTopic: '/event/VoiceMLMessage__e',
            },
        };
        const before = await start({ config: messaging, fetchImpl: salesforce });
        const base = before.baseUrl;
        const signedIn = await (await request(base, '/api/public/session', { method: 'POST', body: JSON.stringify(signInCredentials()) })).json();
        const callbackUrl = signedIn.webhookUrl;
        const inbound = { MessageSid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Hello' };
        expect((await request(base, new URL(callbackUrl).pathname, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signatureFor(callbackUrl, inbound, sessionCredentials().apiKey) },
            body: new URLSearchParams(inbound).toString(),
        })).status).toBe(204);
        // Salesforce is down, so the message is owed. VoiceML was told it arrived.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(salesforce).toHaveBeenCalled();
        expect(await before.app.locals.sfdcMessageBridge.pendingCount()).toBe(1);
        await stop();

        // Salesforce is back when the connector restarts.
        salesforce.mockImplementation(async (url) => new Response(JSON.stringify(
            url.toString().startsWith('https://login.salesforce.com/') ? { access_token: 'sf-token', expires_in: 3600 } : { conversationIdentifier: 'conv-1', workItemIds: [] },
        ), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        const after = await start({ config: messaging, fetchImpl: salesforce });
        expect(await after.app.locals.sfdcMessageBridge.idle()).toBe(0);
        expect(await after.app.locals.sfdcMessageBridge.store.bySid('SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')).toMatchObject({ conversationIdentifier: 'conv-1', direction: 'inbound' });
    });
});
