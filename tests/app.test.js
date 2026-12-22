import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { createApp } from '../server/app.js';
import { EventHub } from '../server/event-hub.js';
import { SessionStore } from '../server/session-store.js';
import { ACCOUNT_SID, appConfig, CALL_SID, RECORDING_SID, sessionCredentials, signInCredentials, tenant, VOICE_CALL_ID, testState } from './helpers.js';

describe('connector HTTP API', () => {
    let server;
    let baseUrl;
    let sessionStore;
    let scvClient;
    let voicemlClient;
    let eventHub;
    let session;
    let state;

    beforeEach(async () => {
        state = await testState();
        sessionStore = new SessionStore({ state });
        eventHub = new EventHub({ state });
        session = await sessionStore.create(sessionCredentials());
        scvClient = {
            createVoiceCall: vi.fn(async () => ({ data: { voiceCallId: VOICE_CALL_ID }, status: 200 })),
            updateVoiceCall: vi.fn(async () => ({ data: { success: true }, status: 200 })),
            createTranscript: vi.fn(async () => ({ data: { result: 'ok' }, status: 201 })),
            sendRealtimeTranscript: vi.fn(async () => ({ data: { result: 'ok' }, status: 200 })),
        };
        voicemlClient = {
            validateBaseUrl: vi.fn((value) => value),
            validateCredentials: vi.fn(async () => ({ phone_numbers: [] })),
            startRecording: vi.fn(async () => ({ sid: RECORDING_SID, status: 'in-progress' })),
            listCallRecordings: vi.fn(async () => ({ recordings: [{ sid: RECORDING_SID, date_created: '2026-12-08T12:00:00Z' }] })),
            setRecordingPaused: vi.fn(async (_session, _callSid, paused) => ({ sid: RECORDING_SID, status: paused ? 'paused' : 'in-progress' })),
            getRecording: vi.fn(async () => ({ sid: RECORDING_SID, duration: '12' })),
            getRecordingAudio: vi.fn(async () => new Response('AUDIO', {
                status: 206,
                headers: {
                    'Content-Type': 'audio/x-wav',
                    'Content-Length': '5',
                    'Content-Range': 'bytes 0-4/5',
                    'Accept-Ranges': 'bytes',
                },
            })),
            getSipDomainRecording: vi.fn(async () => ({ mode: 'do-not-record', trim: 'do-not-trim' })),
            setSipDomainRecording: vi.fn(async () => ({ mode: 'record-from-answer-dual', trim: 'trim-silence' })),
        };
        const app = createApp({
            config: appConfig({ scvAllowedOrgIds: new Set([tenant().orgId]) }),
            state,
            sessionStore,
            scvClient,
            voicemlClient,
            eventHub,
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
    });

    function authenticated(path, options = {}) {
        return fetch(`${baseUrl}${path}`, {
            ...options,
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${session.sessionToken}`,
                'X-CSRF-Token': session.csrfToken,
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                ...options.headers,
            },
        });
    }

    it('rejects unauthenticated API calls and accepts the agent session', async () => {
        const denied = await fetch(`${baseUrl}/api/session`);
        expect(denied.status).toBe(401);
        const accepted = await authenticated('/api/session');
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toMatchObject({ accountSid: ACCOUNT_SID });
    });

    it('creates a session after validating the VoiceML credential server-side', async () => {
        const response = await fetch(`${baseUrl}/api/public/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(signInCredentials()),
        });
        expect(response.status).toBe(201);
        expect(voicemlClient.validateCredentials).toHaveBeenCalledWith(sessionCredentials());
        const created = await response.json();
        expect(created.sessionToken).toBeTruthy();
        expect(created.csrfToken).toBeTruthy();
        expect(created.apiKey).toBeUndefined();
        expect(created.agentAccessKey).toBeUndefined();
        expect(created.accessKeySha256).toBeUndefined();
        expect(created.signingKeySecret).toBeUndefined();
        expect(created.identity).toBe('agent1');
    });

    it('mints short-lived RTC tokens only for an authenticated agent session', async () => {
        const denied = await fetch(`${baseUrl}/api/voiceml/token`, { method: 'POST' });
        expect(denied.status).toBe(401);
        const response = await authenticated('/api/voiceml/token', { method: 'POST', body: '{}' });
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const body = await response.json();
        expect(body.identity).toBe('agent1');
        expect(body.expiresAt).toBeTruthy();
        expect(body.iceServers.length).toBeGreaterThan(0);
        expect(body.apiKey).toBeUndefined();
        expect(body.agentAccessKey).toBeUndefined();
        expect(body.accessKeySha256).toBeUndefined();
        expect(body.signingKeySecret).toBeUndefined();
        expect(JSON.stringify(body)).not.toContain(sessionCredentials().signingKeySecret);
        const [header, payload, signature] = body.token.split('.');
        expect(header).toBeTruthy();
        expect(signature).toBeTruthy();
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        expect(claims).toMatchObject({
            iss: sessionCredentials().signingKeySid,
            sub: ACCOUNT_SID,
            grants: {
                identity: 'agent1',
                voice: {
                    incoming: { allow: true },
                    outgoing: { application_sid: sessionCredentials().outgoingApplicationSid },
                },
            },
        });
        expect(claims.exp - claims.iat).toBe(3600);
    });

    it('forwards VoiceCall creation to SCRT with the tenant payload', async () => {
        const response = await authenticated('/api/scv/voice-calls', {
            method: 'POST',
            body: JSON.stringify({
                tenant: tenant(),
                vendorCallKey: 'scv-1',
                initiationMethod: 'Outbound',
                to: '+16315550100',
                from: '+18025550191',
                startTime: '2026-12-08T12:00:00.000Z',
            }),
        });
        expect(response.status).toBe(200);
        expect(scvClient.createVoiceCall).toHaveBeenCalledWith(tenant(), expect.objectContaining({ vendorCallKey: 'scv-1' }));
        expect(await response.json()).toEqual({ voiceCallId: VOICE_CALL_ID });
    });

    it('keeps the internal tenant envelope out of SCRT update and transcript payloads', async () => {
        const created = await authenticated('/api/scv/voice-calls', {
            method: 'POST',
            body: JSON.stringify({ tenant: tenant(), vendorCallKey: 'scv-1', initiationMethod: 'Outbound', to: '+16315550100', from: '+18025550191', startTime: '2026-12-08T12:00:00.000Z' }),
        });
        expect(created.status).toBe(200);
        const updated = await authenticated(`/api/scv/voice-calls/${VOICE_CALL_ID}`, {
            method: 'PATCH',
            body: JSON.stringify({ tenant: tenant(), isActiveCall: false }),
        });
        expect(updated.status).toBe(200);
        expect(scvClient.updateVoiceCall).toHaveBeenCalledWith(tenant(), VOICE_CALL_ID, { isActiveCall: false });
        const transcribed = await authenticated('/api/scv/voice-calls/scv-1/messages', {
            method: 'POST',
            body: JSON.stringify({ tenant: tenant(), content: 'hello', messageId: 'message-1' }),
        });
        expect(transcribed.status).toBe(201);
        expect(scvClient.createTranscript).toHaveBeenCalledWith(tenant(), 'scv-1', { content: 'hello', messageId: 'message-1' });
    });

    it('starts and pauses VoiceML recordings through authenticated routes', async () => {
        const started = await authenticated(`/api/voiceml/calls/${CALL_SID}/recordings`, { method: 'POST', body: '{}' });
        expect(started.status).toBe(201);
        const paused = await authenticated(`/api/voiceml/calls/${CALL_SID}/recordings/Twilio.CURRENT`, {
            method: 'POST',
            body: JSON.stringify({ Status: 'paused' }),
        });
        expect(paused.status).toBe(200);
        expect(voicemlClient.setRecordingPaused).toHaveBeenCalledWith(expect.anything(), CALL_SID, true);
        const invalid = await authenticated(`/api/voiceml/calls/${CALL_SID}/recordings/Twilio.CURRENT`, {
            method: 'POST',
            body: JSON.stringify({ Status: 'stopped' }),
        });
        expect(invalid.status).toBe(400);
    });

    it('issues a signed playback link and streams the requested byte range publicly', async () => {
        const linked = await authenticated('/api/voiceml/recording-links', {
            method: 'POST',
            body: JSON.stringify({ callSid: CALL_SID, callId: 'salesforce-voice-call' }),
        });
        expect(linked.status).toBe(200);
        const body = await linked.json();
        expect(body.duration).toBe(12);
        const playback = new URL(body.url);
        const response = await fetch(`http://127.0.0.1:${server.address().port}${playback.pathname}${playback.search}`, {
            headers: { Range: 'bytes=0-4' },
        });
        expect(response.status).toBe(206);
        expect(response.headers.get('content-range')).toBe('bytes 0-4/5');
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        expect(await response.text()).toBe('AUDIO');
        expect(voicemlClient.getRecordingAudio).toHaveBeenCalledWith(expect.anything(), RECORDING_SID, 'bytes=0-4', expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(playback.search).not.toContain(session.sessionToken);
    });

    it('rejects a tampered recording signature', async () => {
        const linked = await authenticated('/api/voiceml/recording-links', {
            method: 'POST',
            body: JSON.stringify({ recordingSid: RECORDING_SID, callId: 'salesforce-voice-call' }),
        });
        const playback = new URL((await linked.json()).url);
        playback.searchParams.set('signature', 'tampered');
        const response = await fetch(`http://127.0.0.1:${server.address().port}${playback.pathname}${playback.search}`);
        expect(response.status).toBe(403);
    });

    it('revokes the agent session on logout', async () => {
        const loggedOut = await authenticated('/api/session/logout', { method: 'POST', body: '{}' });
        expect(loggedOut.status).toBe(200);
        const denied = await authenticated('/api/session');
        expect(denied.status).toBe(401);
    });

    it('verifies VoiceML callbacks, streams them once, and rejects bad signatures', async () => {
        const stream = await fetch(`${baseUrl}/api/public/events/${session.eventStreamToken}`);
        expect(stream.status).toBe(200);
        const reader = stream.body.getReader();
        const callbackBody = {
            TranscriptionEvent: 'transcription-content',
            CallSid: CALL_SID,
            Track: 'inbound_track',
            SequenceId: '1',
            TranscriptionData: JSON.stringify({ transcript: 'hello' }),
        };
        const callbackUrl = `${appConfig().publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`;
        const signaturePayload = Object.keys(callbackBody).sort().reduce((body, key) => `${body}${key}${callbackBody[key]}`, callbackUrl);
        const signature = createHmac('sha1', sessionCredentials().apiKey).update(signaturePayload).digest('base64');
        const sendCallback = (suppliedSignature = signature) => fetch(`${baseUrl}/api/public/voiceml/events/${session.webhookId}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'X-Twilio-Signature': suppliedSignature,
            },
            body: new URLSearchParams(callbackBody).toString(),
        });
        const first = await sendCallback();
        expect(first.status).toBe(204);
        let delivered = '';
        const deadline = Date.now() + 2000;
        // Read for a moment past the first event rather than stopping at it.
        while (Date.now() < deadline - 1500) {
            const { value, done } = await Promise.race([
                reader.read(),
                new Promise((resolve) => setTimeout(() => resolve({ value: undefined, done: false }), 100)),
            ]);
            if (done) break;
            delivered += new TextDecoder().decode(value || new Uint8Array());
        }
        expect(delivered).toContain('"type":"transcription"');
        expect(delivered).toContain('"text":"hello"');
        expect((await sendCallback()).status).toBe(204);
        // The retried callback is kept once, and sent once.
        expect(await state.all('SELECT seq FROM events')).toEqual([{ seq: 1 }]);
        expect(delivered.match(/event: voiceml/g)).toHaveLength(1);
        expect((await sendCallback('invalid')).status).toBe(403);
        await reader.cancel();
    });

    it('exposes a health check without revealing configuration', async () => {
        const response = await fetch(`${baseUrl}/api/health`);
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(JSON.parse(body)).toEqual({ status: 'ok' });
        expect(body).not.toContain('test-only-api-key');
    });
});
