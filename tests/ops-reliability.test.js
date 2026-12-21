import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { JobStore } from '../server/job-store.js';
import { SessionStore } from '../server/session-store.js';
import { appConfig, CALLER_ID, CUSTOMER_NUMBER, sessionCredentials, testState } from './helpers.js';

function signatureFor(url, params, apiKey) {
    const payload = Object.keys(params).sort().reduce((message, key) => `${message}${key}${params[key]}`, url);
    return createHmac('sha1', apiKey).update(payload).digest('base64');
}

describe('stable callbacks and operator job recovery', () => {
    let state;
    let sessionStore;
    let server;
    let app;
    let baseUrl;
    let voicemlClient;

    beforeEach(async () => {
        state = await testState();
        sessionStore = new SessionStore({ state });
        voicemlClient = {
            validateBaseUrl: (value) => value,
            validateCredentials: vi.fn(async () => ({ phone_numbers: [] })),
            createMessage: vi.fn(async (_session, input) => ({ sid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', direction: 'outbound-api', status: 'queued', from: input.From, to: input.To })),
        };
    });

    afterEach(async () => {
        app?.locals?.sfdcMessageBridge?.stop();
        if (server) {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
        await state?.close();
    });

    async function start(overrides = {}) {
        app = createApp({
            config: appConfig({ operatorApiToken: 'operator-secret', ...overrides }),
            state,
            sessionStore,
            voicemlClient,
            scvClient: {},
            fetchImpl: vi.fn(async () => new Response(JSON.stringify({ message: 'down' }), { status: 503, headers: { 'Content-Type': 'application/json' } })),
        });
        server = await new Promise((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    }

    function signWebhook(webhookUrl, body) {
        const pathName = new URL(webhookUrl).pathname;
        const signature = signatureFor(webhookUrl, body, sessionCredentials().apiKey);
        return fetch(`${baseUrl}${pathName}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
            body: new URLSearchParams(body).toString(),
        });
    }

    it('keeps one durable callback URL and its event log across logout and a new sign-in', async () => {
        await start();
        const first = await sessionStore.create(sessionCredentials());
        const body = { RecordingSid: 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', RecordingStatus: 'completed', CallSid: 'CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', RecordingDuration: '4' };
        expect((await signWebhook(`https://connector.example.com/api/public/voiceml/events/${first.webhookId}`, body)).status).toBe(204);
        await sessionStore.destroy(first.sessionToken);

        expect((await signWebhook(`https://connector.example.com/api/public/voiceml/events/${first.webhookId}`, body)).status).toBe(204);
        const second = await sessionStore.create(sessionCredentials());
        expect(second.webhookId).toBe(first.webhookId);
        expect(second.eventStreamKey).toBe(first.eventStreamKey);
        const stream = await fetch(`${baseUrl}/api/public/events/${second.eventStreamToken}`);
        expect(stream.status).toBe(200);
        const reader = stream.body.getReader();
        let text = '';
        const deadline = Date.now() + 1000;
        while (!text.includes('"type":"recording"') && Date.now() < deadline) {
            const { value, done } = await reader.read();
            if (done) break;
            text += new TextDecoder().decode(value);
        }
        await reader.cancel();
        expect(text).toContain('REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    });

    it('persists queue-full jobs and exposes only safe failure details for replay', async () => {
        await start();
        await state.run('INSERT INTO jobs (id, kind, order_key, state, value, attempts, run_at, created_at, expires_at, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            'occupied', 'inbound', 'order', 'queued', state.seal({}), 0, 0, 0, 99999999999999, 1);
        const jobs = new JobStore({ state, maxJobs: 1, now: () => 1000 });
        const result = await jobs.enqueue({ id: 'new-job', kind: 'inbound', orderKey: 'order2', value: { type: 'message', body: 'private' } });
        expect(result).toMatchObject({ full: true, failed: true });
        const failed = await jobs.listFailed();
        expect(failed).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'new-job', errorCode: 'QUEUE_FULL', errorStatus: 503 })]));
        expect(JSON.stringify(failed)).not.toContain('private');
        expect(await jobs.replay('new-job')).toBe('queued');
        expect(await jobs.replay('new-job')).toBe('conflict');
        expect(await jobs.replay('missing')).toBe('missing');
    });

    it('requires operator authentication and replays a failed forwarding job once', async () => {
        const { privateKey } = await import('node:crypto').then(({ generateKeyPairSync }) => generateKeyPairSync('rsa', { modulusLength: 2048 }));
        await start({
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
        });
        const bridge = app.locals.sfdcMessageBridge;
        expect(bridge).toBeTruthy();
        bridge.maxAttempts = 1;
        const session = await sessionStore.create(sessionCredentials());
        const webhook = `https://connector.example.com/api/public/voiceml/events/${session.webhookId}`;
        expect((await signWebhook(webhook, { MessageSid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Hello' })).status).toBe(204);
        await vi.waitFor(async () => expect(await bridge.failedCount()).toBe(1), { timeout: 3000 });
        const unauthorized = await fetch(`${baseUrl}/api/admin/jobs`);
        expect(unauthorized.status).toBe(401);
        const listed = await fetch(`${baseUrl}/api/admin/jobs`, { headers: { Authorization: 'Bearer operator-secret' } });
        expect(listed.status).toBe(200);
        const body = await listed.json();
        expect(body.jobs).toEqual([expect.objectContaining({ id: 'inbound:SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', errorCode: 'JOB_FAILED', errorStatus: 503 })]);
        expect(JSON.stringify(body)).not.toContain('Hello');
        expect(body.counts.failed).toBe(1);
        const replay = await fetch(`${baseUrl}/api/admin/jobs/${encodeURIComponent(body.jobs[0].id)}/replay`, {
            method: 'POST',
            headers: { Authorization: 'Bearer operator-secret' },
        });
        expect(replay.status).toBe(200);
        await vi.waitFor(async () => expect(await bridge.failedCount()).toBe(1), { timeout: 3000 });
        const second = await fetch(`${baseUrl}/api/admin/jobs/${encodeURIComponent(body.jobs[0].id)}/replay`, {
            method: 'POST',
            headers: { Authorization: 'Bearer operator-secret' },
        });
        expect(second.status).toBe(200);
    });

    it('accepts signed RTC texts durably, routes Salesforce replies through the browser, and deduplicates receipts', async () => {
        await start({ sfdcMessaging: undefined });
        const session = await sessionStore.create(sessionCredentials());
        const auth = { Authorization: `Bearer ${session.sessionToken}`, 'X-CSRF-Token': session.csrfToken, 'Content-Type': 'application/json' };
        const message = { id: 'text-1', from: 'sip:agent_1@acct.vml.voice.tel', sender: '+18025550191', text: 'Hello from RTC', sentAt: '2026-12-21T12:00:00Z', wantsReadReceipt: true };
        const received = await fetch(`${baseUrl}/api/rtc/messages/inbound`, { method: 'POST', headers: auth, body: JSON.stringify(message) });
        expect(received.status, await received.clone().text()).toBe(204);
        const duplicate = await fetch(`${baseUrl}/api/rtc/messages/inbound`, { method: 'POST', headers: auth, body: JSON.stringify(message) });
        expect(duplicate.status).toBe(204);
        const stored = await app.locals.conversationStore.list(session.eventStreamKey);
        expect(stored).toHaveLength(1);
        expect(stored[0].messages[0]).toMatchObject({ body: 'Hello from RTC', transport: 'rtc', replyAddress: message.from });
        const receipt = await fetch(`${baseUrl}/api/rtc/messages/receipt`, { method: 'POST', headers: auth, body: JSON.stringify({ id: 'text-1', status: 'delivered' }) });
        expect(receipt.status).toBe(204);
        const after = await app.locals.conversationStore.list(session.eventStreamKey);
        expect(after[0].messages[0].status).toBe('delivered');
    });
});
