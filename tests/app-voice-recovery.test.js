import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentSecurityPolicy, createApp } from '../server/app.js';
import { EventHub } from '../server/event-hub.js';
import { SessionStore } from '../server/session-store.js';
import { ACCOUNT_SID, agentCredentials, appConfig, sessionCredentials, signInCredentials, tenant, testState } from './helpers.js';

const OTHER_ACCOUNT = 'ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('account binding, SIP edge and orphaned Voice Calls', () => {
    let server;
    let baseUrl;
    let state;
    let sessionStore;
    let eventHub;
    let scvClient;
    let time;
    let voiceCallIds;
    const streams = [];

    beforeEach(async () => {
        state = await testState();
        time = 1_000_000;
        sessionStore = new SessionStore({ state, now: () => time });
        eventHub = new EventHub({ state, now: () => time });
        voiceCallIds = 0;
        scvClient = {
            createVoiceCall: vi.fn(async () => ({ data: { voiceCallId: `0LQ${++voiceCallIds}` }, status: 200 })),
            updateVoiceCall: vi.fn(async () => ({ data: { success: true }, status: 200 })),
        };
    });

    afterEach(async () => {
        for (const reader of streams.splice(0)) {
            await reader.cancel().catch(() => {});
        }
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await state.close();
    });

    async function start(overrides = {}) {
        const voicemlClient = {
            validateBaseUrl: vi.fn((value) => value),
            validateCredentials: vi.fn(async () => ({})),
        };
        const app = createApp({
            config: appConfig({ scvAllowedOrgIds: new Set([tenant().orgId]), ...overrides }),
            state,
            sessionStore,
            eventHub,
            scvClient,
            voicemlClient,
            fetchImpl: vi.fn(),
        });
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    }

    const as = (session) => (path, body, method = 'POST') => fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.sessionToken}`,
            'X-CSRF-Token': session.csrfToken,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

    async function openStream(session) {
        const response = await fetch(`${baseUrl}/api/public/events/${session.eventStreamToken}`);
        const reader = response.body.getReader();
        await reader.read();
        streams.push(reader);
        return reader;
    }

    async function createCall(call, vendorCallKey) {
        const response = await call('/api/scv/voice-calls', { tenant: tenant(), vendorCallKey });
        expect(response.status).toBe(200);
        return (await response.json()).voiceCallId;
    }

    it('returns the account and the server-fixed SIP edge with the token, and binds the session to that edge', async () => {
        const sip = { sipDomain: 'sip.example.com', sipServer: 'wss://edge.example.com:8443' };
        const agents = new Map([['agent1', { ...agentCredentials(), ...sip }]]);
        await start({ voicemlAgents: agents });
        const signedIn = await fetch(`${baseUrl}/api/public/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(signInCredentials()),
        });
        const session = await signedIn.json();
        expect(session.sipDomain).toBeUndefined();

        const token = await (await as(session)('/api/voiceml/token', {})).json();
        expect(token.accountSid).toBe(ACCOUNT_SID);
        expect(token.sip).toEqual({ domain: 'sip.example.com', server: 'wss://edge.example.com:8443' });

        // A changed edge needs a fresh sign-in, not a token for the old Device.
        agents.set('agent1', { ...agentCredentials(), sipDomain: 'sip.example.com', sipServer: 'wss://other.example.com:8443' });
        const refused = await as(session)('/api/voiceml/token', {});
        expect(refused.status).toBe(403);
        expect((await refused.json()).code).toBe('AGENT_CONFIGURATION_CHANGED');
    });

    it('omits sip from the token when the SDK derives the domain from the account', async () => {
        await start();
        const session = await sessionStore.create(sessionCredentials());
        const token = await (await as(session)('/api/voiceml/token', {})).json();
        expect(token).not.toHaveProperty('sip');
        expect(token.accountSid).toBe(ACCOUNT_SID);
    });

    it('admits configured SIP edges through a restricted socket allowlist', () => {
        const voicemlAgents = new Map([
            ['a', { ...agentCredentials(), sipServer: 'wss://edge.example.com:8443' }],
            ['b', { ...agentCredentials(), sipDomain: 'tenant.vml.voice.tel' }],
            ['c', agentCredentials()],
        ]);
        const restricted = contentSecurityPolicy({ publicBaseUrl: 'https://connector.example.com', softphoneWssOrigins: ['wss://sip.example.com:8443'], voicemlAgents });
        expect(restricted).toContain('wss://sip.example.com:8443 wss://edge.example.com:8443 wss://tenant.vml.voice.tel:8443;');
        const open = contentSecurityPolicy({ publicBaseUrl: 'https://connector.example.com', voicemlAgents });
        expect(open).toMatch(/connect-src [^;]* wss:;/);
    });

    it('refuses to create a Voice Call for a leg of another VoiceML account', async () => {
        await start();
        const session = await sessionStore.create(sessionCredentials());
        const foreign = await as(session)('/api/scv/voice-calls', { tenant: tenant(), vendorCallKey: 'scv-1', accountSid: OTHER_ACCOUNT });
        expect(foreign.status).toBe(403);
        expect((await foreign.json()).code).toBe('ACCOUNT_MISMATCH');
        expect((await as(session)('/api/scv/voice-calls', { tenant: tenant(), vendorCallKey: 'scv-1', accountSid: 'not-a-sid' })).status).toBe(400);
        expect(scvClient.createVoiceCall).not.toHaveBeenCalled();
        expect((await as(session)('/api/scv/voice-calls', { tenant: tenant(), vendorCallKey: 'scv-1', accountSid: ACCOUNT_SID })).status).toBe(200);
    });

    it('closes untracked calls of this session, keeps listed ones, and forgets calls that ended normally', async () => {
        await start();
        const session = await sessionStore.create(sessionCredentials());
        const call = as(session);
        const orphan = await createCall(call, 'scv-1');
        const kept = await createCall(call, 'scv-2');
        const ended = await createCall(call, 'scv-3');
        expect((await call(`/api/scv/voice-calls/${ended}`, { tenant: tenant(), isActiveCall: false }, 'PATCH')).status).toBe(200);
        scvClient.updateVoiceCall.mockClear();

        time += 1000;
        const result = await (await call('/api/scv/voice-calls/close-orphans', { tenant: tenant(), keep: [kept] })).json();
        expect(result).toEqual({ closed: [orphan], failed: [] });
        expect(scvClient.updateVoiceCall).toHaveBeenCalledOnce();
        expect(scvClient.updateVoiceCall).toHaveBeenCalledWith(tenant(), orphan, { isActiveCall: false, endTime: new Date(time).toISOString() });
        // Closed once: a second pass finds nothing more to do.
        expect((await (await call('/api/scv/voice-calls/close-orphans', { keep: [kept] })).json()).closed).toEqual([]);
    });

    it("closes another session's calls only once its tab is gone, and not in the first minute after a restart", async () => {
        const secondAgent = { ...agentCredentials(), signingKeySid: `SK${'4'.repeat(32)}`, outgoingApplicationSid: `AP${'4'.repeat(32)}`, accessKeySha256: '4'.repeat(64) };
        await start({ voicemlAgents: new Map([['agent1', agentCredentials()], ['agent2', secondAgent]]) });
        const previous = await sessionStore.create(sessionCredentials());
        const left = await createCall(as(previous), 'scv-old');
        const current = await sessionStore.create(sessionCredentials());
        const otherAgent = await sessionStore.create({ ...sessionCredentials(), ...secondAgent, identity: 'agent2' });
        await createCall(as(otherAgent), 'scv-agent2');

        // Just started: the previous tab may simply not have reconnected yet.
        expect((await (await as(current)('/api/scv/voice-calls/close-orphans', {})).json()).closed).toEqual([]);

        time += 61000;
        const reader = await openStream(previous);
        // A live event stream means the previous tab still has its call.
        expect((await (await as(current)('/api/scv/voice-calls/close-orphans', {})).json()).closed).toEqual([]);

        await reader.cancel();
        await vi.waitFor(() => expect(eventHub.streams.size).toBe(0));
        const result = await (await as(current)('/api/scv/voice-calls/close-orphans', {})).json();
        // Only this agent's calls; agent2's are none of this session's business.
        expect(result.closed).toEqual([left]);
    });

    it("closes a call whose session was logged out or expired", async () => {
        await start();
        const previous = await sessionStore.create(sessionCredentials());
        const left = await createCall(as(previous), 'scv-old');
        await sessionStore.destroy(previous.sessionToken);
        time += 61000;
        const current = await sessionStore.create(sessionCredentials());
        expect((await (await as(current)('/api/scv/voice-calls/close-orphans', {})).json()).closed).toEqual([left]);
    });

    it('keeps a call it could not close for the next attempt', async () => {
        await start();
        const session = await sessionStore.create(sessionCredentials());
        const orphan = await createCall(as(session), 'scv-1');
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        scvClient.updateVoiceCall.mockRejectedValueOnce(new Error('SCRT down'));
        time += 1000;
        expect(await (await as(session)('/api/scv/voice-calls/close-orphans', {})).json()).toEqual({ closed: [], failed: [orphan] });
        expect((await (await as(session)('/api/scv/voice-calls/close-orphans', {})).json()).closed).toEqual([orphan]);
        error.mockRestore();
    });
});
