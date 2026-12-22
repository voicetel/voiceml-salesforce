import { createHmac, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { EventHub } from '../server/event-hub.js';
import { SessionStore } from '../server/session-store.js';
import { HttpError } from '../server/http.js';
import { appConfig, CALLER_ID, CUSTOMER_NUMBER, sessionCredentials, signInCredentials, testState } from './helpers.js';

const INBOUND_SID = 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SCRT = 'https://example.my.salesforce-scrt.com';
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe('webhook hand-off to the Salesforce bridge', () => {
    let server;
    let baseUrl;
    let state;
    let sessionStore;
    let session;
    let eventHub;
    let app;
    let fetchImpl;
    let voicemlClient;

    beforeEach(async () => {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        state = await testState();
        sessionStore = new SessionStore({ state });
        session = await sessionStore.create(sessionCredentials());
        eventHub = new EventHub({ state });
        fetchImpl = vi.fn(async (url) => {
            const target = url.toString();
            const headers = { 'Content-Type': 'application/json' };
            if (target.startsWith('https://login.salesforce.com/')) {
                return new Response(JSON.stringify({ access_token: 'sf-token', expires_in: 3600 }), { status: 200, headers });
            }
            if (target.startsWith(SCRT)) {
                return new Response(JSON.stringify({ message: 'Salesforce is down' }), { status: 503, headers });
            }
            throw new Error(`Unexpected request to ${target}`);
        });
        voicemlClient = {
            validateBaseUrl: (value) => value,
            validateCredentials: async () => ({}),
            createMessage: vi.fn(async () => ({ sid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', direction: 'outbound-api', status: 'queued' })),
        };
        app = createApp({
            state,
            config: appConfig({
                sfdcMessaging: {
                    enabled: true,
                    consumerKey: 'connected-app-key',
                    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
                    subject: 'integration@example.com',
                    scrtBaseUrl: SCRT,
                    orgId: '00D000000000000AAA',
                    authorizationContext: 'VoiceMLCustomChannel',
                    channelAddressIdentifier: CALLER_ID,
                    instanceUrl: 'https://example.my.salesforce.com',
                    pubSubTopic: '/event/VoiceMLMessage__e',
                    routingOwner: 'Salesforce',
                },
            }),
            sessionStore,
            eventHub,
            voicemlClient,
            scvClient: {},
            fetchImpl,
        });
        await new Promise((resolve) => {
            server = app.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        app.locals.sfdcMessageBridge.stop();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await state.close();
    });

    function signedWebhook(body) {
        const url = `${appConfig().publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`;
        const payload = Object.keys(body).sort().reduce((message, key) => `${message}${key}${body[key]}`, url);
        const signature = createHmac('sha1', sessionCredentials().apiKey).update(payload).digest('base64');
        return fetch(`${baseUrl}/api/public/voiceml/events/${session.webhookId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
            body: new URLSearchParams(body).toString(),
        });
    }

    it('acknowledges VoiceML and serves the agent even while Salesforce is down, then retries', async () => {
        const stream = await fetch(`${baseUrl}/api/public/events/${session.eventStreamToken}`);
        const reader = stream.body.getReader();

        // The first interaction attempt fails and is retried in the background.
        expect((await signedWebhook({ MessageSid: INBOUND_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Hello' })).status).toBe(204);

        let delivered = '';
        const deadline = Date.now() + 2000;
        while (!delivered.includes('"type":"message"') && Date.now() < deadline) {
            const { value, done } = await reader.read();
            if (done) break;
            delivered += new TextDecoder().decode(value);
        }
        await reader.cancel();
        expect(delivered).toContain('"body":"Hello"');
        const { conversations } = await (await fetch(`${baseUrl}/api/messages/conversations`, {
            headers: { Authorization: `Bearer ${session.sessionToken}`, 'X-CSRF-Token': session.csrfToken },
        })).json();
        expect(conversations[0].messages.map((message) => message.direction)).toEqual(['inbound']);

        const bridge = app.locals.sfdcMessageBridge;
        await settle();
        expect(await bridge.pendingCount()).toBe(1);
        expect(fetchImpl.mock.calls.some(([url]) => url.toString() === `${SCRT}/api/v1/interactions`)).toBe(true);

        // Salesforce comes back; the retry succeeds and the queue drains.
        fetchImpl.mockImplementation(async (url) => {
            const target = url.toString();
            const headers = { 'Content-Type': 'application/json' };
            if (target.startsWith('https://login.salesforce.com/')) {
                return new Response(JSON.stringify({ access_token: 'sf-token', expires_in: 3600 }), { status: 200, headers });
            }
            return new Response(JSON.stringify({ conversationIdentifier: 'conv-1', workItemIds: [] }), { status: 200, headers });
        });
        expect(await bridge.idle()).toBe(0);
        expect(await bridge.store.bySid(INBOUND_SID)).toMatchObject({ conversationIdentifier: 'conv-1', direction: 'inbound' });
    });

    it('stops sending from a session that logged out, but still owes Salesforce the customer\'s message', async () => {
        const bridge = app.locals.sfdcMessageBridge;
        await signedWebhook({ MessageSid: INBOUND_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Hello' });
        await settle();
        expect(await bridge.sessionCount()).toBe(1);
        const loggedOut = await fetch(`${baseUrl}/api/session/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${session.sessionToken}`, 'X-CSRF-Token': session.csrfToken, 'Content-Type': 'application/json' },
            body: '{}',
        });
        expect(loggedOut.status).toBe(200);
        expect(await bridge.sessionCount()).toBe(0);
        // The message that arrived before logout is still owed to Salesforce.
        expect(await bridge.pendingCount()).toBe(1);
        // The durable callback route still accepts a signed late provider event.
        expect((await signedWebhook({ MessageSid: INBOUND_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Again' })).status).toBe(204);
        expect(await bridge.pendingCount()).toBeGreaterThanOrEqual(1);
    });

    it('has already acknowledged VoiceML before the bridge runs, so a throwing bridge cannot fail the callback', async () => {
        const bridge = app.locals.sfdcMessageBridge;
        vi.spyOn(bridge, 'resume').mockImplementation(() => {
            throw new HttpError(502, 'bridge exploded');
        });
        expect((await signedWebhook({ MessageSid: INBOUND_SID, From: CUSTOMER_NUMBER, To: CALLER_ID, Body: 'Hello' })).status).toBe(204);
        // The work was recorded with the event, so it is still owed.
        expect(await bridge.pendingCount()).toBe(1);
    });

    it('sends a reply that was waiting as soon as an agent signs in, before any VoiceML webhook', async () => {
        const bridge = app.locals.sfdcMessageBridge;
        await sessionStore.destroy(session.sessionToken);
        const settled = vi.fn();
        const reply = {
            replayId: '9',
            identifier: 'entry-9',
            conversationIdentifier: 'conv-1',
            channelAddressIdentifier: CALLER_ID,
            recipient: CUSTOMER_NUMBER,
            entryType: 'Message',
            messageType: 'StaticContentMessage',
            text: 'Waiting for you',
        };
        expect(await bridge.acceptSfdcEvent(reply, { onSettled: settled })).toBe(false);
        expect(settled).toHaveBeenCalledOnce();
        expect(await bridge.parkedCount()).toBe(1);
        expect(voicemlClient.createMessage).not.toHaveBeenCalled();

        const signedIn = await fetch(`${baseUrl}/api/public/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(signInCredentials()),
        });
        expect(signedIn.status).toBe(201);
        expect(await bridge.idle()).toBe(0);
        expect(await bridge.parkedCount()).toBe(0);
        expect(voicemlClient.createMessage).toHaveBeenCalledOnce();
        expect(voicemlClient.createMessage.mock.calls[0][1]).toMatchObject({ To: CUSTOMER_NUMBER, Body: 'Waiting for you' });
    });
});
