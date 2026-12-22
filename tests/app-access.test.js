import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, RateLimiter } from '../server/app.js';
import { EventHub } from '../server/event-hub.js';
import { HttpError } from '../server/http.js';
import { SessionStore } from '../server/session-store.js';
import { ACCOUNT_SID, AGENT_ACCESS_KEY, agentCredentials, appConfig, CALL_SID, RECORDING_SID, sessionCredentials, signInCredentials, tenant, testState } from './helpers.js';

const OTHER_ACCOUNT = 'ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('connector access control', () => {
    let server;
    let baseUrl;
    let state;
    let sessionStore;
    let session;
    let scvClient;
    let voicemlClient;

    beforeEach(async () => {
        state = await testState();
        sessionStore = new SessionStore({ state });
        session = await sessionStore.create(sessionCredentials());
        scvClient = {
            createVoiceCall: vi.fn(async () => ({ data: { voiceCallId: '0LQ1' }, status: 200 })),
            updateVoiceCall: vi.fn(async () => ({ data: { success: true }, status: 200 })),
            createTranscript: vi.fn(async () => ({ data: { result: 'ok' }, status: 201 })),
        };
        voicemlClient = {
            validateBaseUrl: vi.fn((value) => value),
            validateCredentials: vi.fn(async () => ({ phone_numbers: [] })),
            startRecording: vi.fn(async () => ({ sid: RECORDING_SID })),
        };
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await state.close();
    });

    async function start(overrides = {}, turnService = null) {
        const app = createApp({ config: appConfig(overrides), state, sessionStore, eventHub: new EventHub({ state }), scvClient, voicemlClient, fetchImpl: vi.fn(), turnService });
        await new Promise((resolve) => {
            server = app.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    }

    const signIn = (accountSid = ACCOUNT_SID, overrides = {}) => fetch(`${baseUrl}/api/public/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...signInCredentials(), accountSid, ...overrides }),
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

    it('admits only allowlisted VoiceML accounts, before any credential is used', async () => {
        await start({
            voicemlAllowedAccountSids: [OTHER_ACCOUNT],
            voicemlAgents: new Map([['agent1', { ...agentCredentials(), accountSid: OTHER_ACCOUNT }]]),
        });
        const denied = await signIn();
        expect(denied.status).toBe(403);
        expect((await denied.json()).code).toBe('ACCOUNT_NOT_ALLOWED');
        expect(voicemlClient.validateCredentials).not.toHaveBeenCalled();
        const allowed = await signIn(OTHER_ACCOUNT);
        expect(allowed.status).toBe(201);
        expect(voicemlClient.validateCredentials).toHaveBeenCalledOnce();
    });

    it('authenticates the agent access key and ignores browser-supplied RTC signing material', async () => {
        await start();
        const unknown = await signIn(ACCOUNT_SID, { identity: 'agent2' });
        expect(unknown.status).toBe(403);
        expect((await unknown.json()).code).toBe('IDENTITY_NOT_ALLOWED');
        const wrongKey = await signIn(ACCOUNT_SID, { agentAccessKey: 'wrong-agent-key' });
        expect(wrongKey.status).toBe(403);
        expect((await wrongKey.json()).code).toBe('AGENT_ACCESS_DENIED');
        const wrongAccount = await signIn(OTHER_ACCOUNT);
        expect(wrongAccount.status).toBe(403);
        expect((await wrongAccount.json()).code).toBe('AGENT_ACCESS_DENIED');
        expect(voicemlClient.validateCredentials).not.toHaveBeenCalled();

        const response = await signIn(ACCOUNT_SID, {
            signingKeySid: `SK${'9'.repeat(32)}`,
            signingKeySecret: 'browser-must-not-choose-this',
            outgoingApplicationSid: `AP${'9'.repeat(32)}`,
        });
        expect(response.status).toBe(201);
        const created = await response.json();
        const stored = await sessionStore.getByToken(created.sessionToken);
        expect(stored.signingKeySid).toBe(agentCredentials().signingKeySid);
        expect(stored.signingKeySecret).toBe(agentCredentials().signingKeySecret);
        expect(stored.outgoingApplicationSid).toBe(agentCredentials().outgoingApplicationSid);
        expect(JSON.stringify(created)).not.toContain(agentCredentials().signingKeySecret);
    });

    it('uses a server-managed REST key when the browser omits it', async () => {
        const agent = { ...agentCredentials(), apiKey: 'server-managed-rest-key' };
        await start({ voicemlAgents: new Map([['agent1', agent]]) });
        const response = await signIn(ACCOUNT_SID, { apiKey: undefined });
        expect(response.status).toBe(201);
        const created = await response.json();
        expect((await sessionStore.getByToken(created.sessionToken)).apiKey).toBe('server-managed-rest-key');
        expect(JSON.stringify(created)).not.toContain('server-managed-rest-key');
    });

    it('does not let one agent’s raw access key authenticate another identity', async () => {
        const second = {
            ...agentCredentials(),
            signingKeySid: `SK${'4'.repeat(32)}`,
            signingKeySecret: 'second-agent-signing-secret',
            outgoingApplicationSid: `AP${'4'.repeat(32)}`,
            accessKeySha256: createHash('sha256').update('second-agent-access-key').digest('hex'),
        };
        await start({ voicemlAgents: new Map([['agent1', agentCredentials()], ['agent2', second]]) });
        const response = await signIn(ACCOUNT_SID, { identity: 'agent2', agentAccessKey: AGENT_ACCESS_KEY });
        expect(response.status).toBe(403);
        expect((await response.json()).code).toBe('AGENT_ACCESS_DENIED');
        expect(voicemlClient.validateCredentials).not.toHaveBeenCalled();
    });

    it('refuses to mint RTC tokens after the server-side agent binding is removed', async () => {
        const agents = new Map([['agent1', agentCredentials()]]);
        await start({ voicemlAgents: agents });
        agents.delete('agent1');
        const response = await authenticated('/api/voiceml/token', { method: 'POST', body: '{}' });
        expect(response.status).toBe(403);
        expect((await response.json()).code).toBe('IDENTITY_NOT_ALLOWED');
    });

    it('reloads a removed agent from its file and revokes the existing session and route', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-agent-reload-'));
        const file = path.join(directory, 'agents.json');
        const agent = agentCredentials();
        await writeFile(file, JSON.stringify({ agent1: agent }));
        try {
            await start({ voicemlAgentsFile: file, voicemlAgents: new Map([['agent1', agent]]) });
            expect((await authenticated('/api/session')).status).toBe(200);
            await writeFile(file, '{}');
            expect((await authenticated('/api/session')).status).toBe(401);
            expect(await sessionStore.getByToken(session.sessionToken)).toBeNull();
            expect(await state.get('SELECT agent_key FROM callback_routes')).toBeUndefined();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('requires a new login after agent credentials are rotated', async () => {
        const agents = new Map([['agent1', agentCredentials()]]);
        await start({ voicemlAgents: agents });
        agents.set('agent1', { ...agentCredentials(), accessKeySha256: '0'.repeat(64) });
        const response = await authenticated('/api/voiceml/token', { method: 'POST', body: '{}' });
        expect(response.status).toBe(403);
        expect((await response.json()).code).toBe('AGENT_CONFIGURATION_CHANGED');
    });

    it('caps live sessions and rate-limits sign-in attempts per client address', async () => {
        // One session already exists from the test setup, so one more fits.
        await start({ sessionRateLimitPerMinute: 2, sessionMaxActive: 2 });
        expect((await signIn()).status).toBe(201);
        const overCapacity = await signIn();
        expect(overCapacity.status).toBe(503);
        expect((await overCapacity.json()).code).toBe('SESSION_CAPACITY');
        const limited = await signIn();
        expect(limited.status).toBe(429);
        expect(limited.headers.get('retry-after')).toBe('60');
        expect((await limited.json()).code).toBe('RATE_LIMITED');
    });

    it('starts a new rate-limit window once the previous one has passed', () => {
        let time = 0;
        const limiter = new RateLimiter({ limit: 2, windowMs: 60000, now: () => time });
        expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([true, true, false]);
        expect(limiter.take('b')).toBe(true);
        time = 60001;
        expect(limiter.take('a')).toBe(true);
    });

    it('pins the Salesforce side server-side so the browser cannot choose where the SCV key is used', async () => {
        const pinned = { scrtBaseUrl: 'https://pinned.my.salesforce-scrt.com', orgId: '00Dpinned000000000', callCenterName: 'Pinned_Center' };
        await start({ scvScrtBaseUrl: pinned.scrtBaseUrl, scvOrgId: pinned.orgId, scvCallCenterName: pinned.callCenterName });
        const spoofed = { ...tenant(), scrtBaseUrl: 'https://evil.my.salesforce-scrt.com', orgId: '00Devil00000000000', callCenterName: 'Evil' };
        const created = await authenticated('/api/scv/voice-calls', { method: 'POST', body: JSON.stringify({ tenant: spoofed, vendorCallKey: CALL_SID }) });
        expect(created.status).toBe(200);
        expect(scvClient.createVoiceCall).toHaveBeenCalledWith(pinned, expect.objectContaining({ vendorCallKey: CALL_SID }));
        const patched = await authenticated('/api/scv/voice-calls/0LQ1', { method: 'PATCH', body: JSON.stringify({ tenant: spoofed, isActiveCall: false }) });
        expect(patched.status).toBe(200);
        expect(scvClient.updateVoiceCall).toHaveBeenCalledWith(pinned, '0LQ1', { isActiveCall: false });
        // A request without any tenant still reaches the pinned side.
        const transcript = await authenticated(`/api/scv/voice-calls/${CALL_SID}/messages`, { method: 'POST', body: JSON.stringify({ content: 'hello' }) });
        expect(transcript.status).toBe(201);
        expect(scvClient.createTranscript).toHaveBeenCalledWith(pinned, CALL_SID, { content: 'hello' });
    });

    it('passes the upstream explanation through instead of dropping it', async () => {
        await start();
        const details = { code: 21201, message: 'Invalid To', more_info: 'https://example.test/21201' };
        voicemlClient.startRecording.mockRejectedValue(new HttpError(400, details.message, { code: details.code, body: details }));
        const response = await authenticated(`/api/voiceml/calls/${CALL_SID}/recordings`, { method: 'POST', body: '{}' });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ message: 'Invalid To', code: 21201, details });
    });

    it('never serves configuration publicly; ICE servers come only with a session', async () => {
        const iceServers = [{ urls: 'turn:turn.example.com:3478', username: 'agent', credential: 'turn-secret' }];
        await start({ iceServers, recordingLinkSecret: 'a-secret-that-must-stay-server-side' });
        // The former public configuration endpoint is gone, credentials included.
        const pub = await fetch(`${baseUrl}/api/public/config`);
        expect(pub.status).toBe(404);
        expect(await pub.text()).not.toContain('turn-secret');
        expect((await fetch(`${baseUrl}/api/config`)).status).toBe(401);

        const signedIn = await fetch(`${baseUrl}/api/public/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(signInCredentials()),
        });
        const created = await signedIn.json();
        expect(created.iceServers).toEqual(iceServers);
        const configured = await fetch(`${baseUrl}/api/config`, {
            headers: { Authorization: `Bearer ${created.sessionToken}`, 'X-CSRF-Token': created.csrfToken },
        });
        expect(configured.status).toBe(200);
        expect(configured.headers.get('cache-control')).toBe('no-store');
        expect(await configured.json()).toEqual({ iceServers, mediaMaxBytes: 1048576 });
    });

    it('offers Google and Cloudflare STUN servers by default when the deployment sets none', async () => {
        await start({ iceServers: null });
        expect((await fetch(`${baseUrl}/api/public/config`)).status).toBe(404);
        const signedIn = await fetch(`${baseUrl}/api/public/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(signInCredentials()),
        });
        const { iceServers } = await signedIn.json();
        expect(iceServers.map((entry) => entry.urls)).toEqual([
            'stun:stun.l.google.com:19302',
            'stun:stun.cloudflare.com:3478',
        ]);
    });

    it('keeps SCRT off until the deployment fixes or allowlists the Salesforce org', async () => {
        await start();
        const response = await authenticated('/api/scv/voice-calls', { method: 'POST', body: JSON.stringify({ tenant: tenant(), vendorCallKey: 'scv-1' }) });
        expect(response.status).toBe(503);
        expect((await response.json()).code).toBe('SCRT_NOT_CONFIGURED');
        expect(scvClient.createVoiceCall).not.toHaveBeenCalled();
    });

    it('lets a session update only Voice Calls it created, and only the fields the connector sends', async () => {
        await start({ scvAllowedOrgIds: new Set([tenant().orgId]) });
        const foreign = await authenticated('/api/scv/voice-calls/0LQ1', { method: 'PATCH', body: JSON.stringify({ tenant: tenant(), isActiveCall: false }) });
        expect(foreign.status).toBe(404);
        const foreignTranscript = await authenticated('/api/scv/voice-calls/scv-other/messages', { method: 'POST', body: JSON.stringify({ tenant: tenant(), content: 'x' }) });
        expect(foreignTranscript.status).toBe(404);
        expect(scvClient.updateVoiceCall).not.toHaveBeenCalled();

        expect((await authenticated('/api/scv/voice-calls', { method: 'POST', body: JSON.stringify({ tenant: tenant(), vendorCallKey: 'scv-1' }) })).status).toBe(200);
        const smuggled = await authenticated('/api/scv/voice-calls/0LQ1', { method: 'PATCH', body: JSON.stringify({ tenant: tenant(), isActiveCall: false, ownerId: '005x' }) });
        expect(smuggled.status).toBe(400);
        const allowed = await authenticated('/api/scv/voice-calls/0LQ1', { method: 'PATCH', body: JSON.stringify({ tenant: tenant(), isActiveCall: false, endTime: '2026-12-08T12:00:00Z' }) });
        expect(allowed.status).toBe(200);

        // Another agent's session cannot act on it.
        const other = await sessionStore.create(sessionCredentials());
        const theirs = await fetch(`${baseUrl}/api/scv/voice-calls/0LQ1`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${other.sessionToken}`, 'X-CSRF-Token': other.csrfToken },
            body: JSON.stringify({ tenant: tenant(), isActiveCall: false }),
        });
        expect(theirs.status).toBe(404);
    });

    it('sends a CSP that limits connections to the connector and WebSockets, and accepts TRUST_PROXY=true', async () => {
        await start({ trustProxy: true, softphoneWssOrigins: ['wss://sip.example.com:8443'] });
        const response = await fetch(`${baseUrl}/api/health`);
        const csp = response.headers.get('content-security-policy');
        expect(csp).toContain("connect-src 'self' https://connector.example.com https://voiceml.voicetel.com wss://sip.example.com:8443;");
        expect(csp).toContain("media-src 'self' blob: data:;");
        expect(csp).not.toContain('https:;');
        expect(csp).not.toMatch(/connect-src[^;]* https: /);
    });

    it('never serves configuration or source files, and refuses a dist directory that contains them', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-dist-'));
        try {
            await writeFile(path.join(directory, 'index.html'), '<html>connector</html>');
            await writeFile(path.join(directory, 'login.html'), '<html>login</html>');
            await writeFile(path.join(directory, 'messages.html'), '<html>messages</html>');
            await mkdir(path.join(directory, 'assets'));
            await writeFile(path.join(directory, 'assets', 'app.js'), 'console.log(1)');
            await writeFile(path.join(directory, '.env'), 'RECORDING_LINK_SECRET=leaked');
            await writeFile(path.join(directory, 'secret.json'), '{"key":"leaked"}');
            await expect((async () => {
                const unsafe = createApp({ config: appConfig({ distDirectory: directory }), state, sessionStore, eventHub: new EventHub({ state }), scvClient, voicemlClient, fetchImpl: vi.fn() });
                return unsafe;
            })()).rejects.toThrow('refusing to serve');
            await rm(path.join(directory, '.env'));
            // A planted configuration file in an otherwise clean dist is refused by path.
            await start({ distDirectory: directory });
            for (const blocked of ['/.env', '/secret.json', '/config/contact-center.xml', '/server/config.js', '/src/config.js', '/package.json', '/sfdx-project.json', '/docs/architecture.md', '/%2eenv', '/assets/../secret.json']) {
                const response = await fetch(`${baseUrl}${blocked}`);
                expect(response.status, blocked).toBe(404);
                expect(await response.text(), blocked).not.toContain('leaked');
            }
            const asset = await fetch(`${baseUrl}/assets/app.js`);
            expect(asset.status).toBe(200);
            expect(await asset.text()).toContain('console.log');
            const home = await fetch(`${baseUrl}/`);
            expect(home.status).toBe(200);
            expect(await home.text()).toContain('connector');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('hands generated Cloudflare TURN credentials only to signed-in sessions', async () => {
        const turnService = {
            iceServers: vi.fn(async () => [
                { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'cf-user', credential: 'cf-pass' },
                { urls: 'stun:stun.cloudflare.com:3478' },
            ]),
        };
        await start({}, turnService);
        expect((await fetch(`${baseUrl}/api/config`)).status).toBe(401);
        const signedIn = await fetch(`${baseUrl}/api/public/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(signInCredentials()),
        });
        expect(signedIn.status).toBe(201);
        const created = await signedIn.json();
        const urls = created.iceServers.map((entry) => [entry.urls].flat().join(','));
        expect(urls).toContain('turn:turn.cloudflare.com:3478?transport=udp');
        // Provider STUN duplicates the static default instead of repeating it.
        expect(urls.filter((value) => value === 'stun:stun.cloudflare.com:3478')).toHaveLength(1);
        expect(created.iceServers.find((entry) => entry.username === 'cf-user').credential).toBe('cf-pass');

        const configured = await fetch(`${baseUrl}/api/config`, {
            headers: { Authorization: `Bearer ${created.sessionToken}`, 'X-CSRF-Token': created.csrfToken },
        });
        expect((await configured.json()).iceServers).toEqual(created.iceServers);
        expect(turnService.iceServers).toHaveBeenCalled();
    });
});
