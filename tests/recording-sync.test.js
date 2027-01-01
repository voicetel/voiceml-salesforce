import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { HttpError } from '../server/http.js';
import { SessionStore } from '../server/session-store.js';
import { appConfig, CALL_SID, RECORDING_SID, sessionCredentials, tenant, testState } from './helpers.js';

function signatureFor(url, params, apiKey) {
    const payload = Object.keys(params).sort().reduce((message, name) => `${message}${name}${params[name]}`, url);
    return createHmac('sha1', apiKey).update(payload).digest('base64');
}

const VENDOR_CALL_KEY = 'scv-call-1';
const VOICE_CALL = '0LQ000000000000AAA';

describe('recordings are written to their Voice Call by the server', () => {
    let state;
    let sessionStore;
    let scvClient;
    let server;
    let app;
    let baseUrl;
    let session;

    beforeEach(async () => {
        state = await testState();
        sessionStore = new SessionStore({ state });
        scvClient = {
            createVoiceCall: vi.fn(async () => ({ data: { voiceCallId: VOICE_CALL }, status: 200 })),
            updateVoiceCall: vi.fn(async () => ({ data: { success: true }, status: 200 })),
        };
        app = createApp({
            config: appConfig({ scvAllowedOrgIds: new Set([tenant().orgId]) }),
            state,
            sessionStore,
            scvClient,
            voicemlClient: { validateBaseUrl: (value) => value, validateCredentials: vi.fn(async () => ({})) },
            fetchImpl: vi.fn(),
        });
        app.locals.recordingSync.retryBaseDelayMs = 1;
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        session = await sessionStore.create(sessionCredentials());
    });

    afterEach(async () => {
        app.locals.recordingSync.stop();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await state.close();
    });

    const call = (path, body) => fetch(`${baseUrl}/api${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.sessionToken}`, 'X-CSRF-Token': session.csrfToken },
        body: JSON.stringify(body),
    });

    async function placeCall() {
        expect((await call('/scv/voice-calls', { tenant: tenant(), vendorCallKey: VENDOR_CALL_KEY })).status).toBe(200);
        expect((await call(`/voiceml/calls/${CALL_SID}/register`, { vendorCallKey: VENDOR_CALL_KEY })).status).toBe(200);
    }

    async function recordingCallback(params) {
        const url = `${appConfig().publicBaseUrl}/api/public/voiceml/events/${session.webhookId}`;
        const response = await fetch(`${baseUrl}/api/public/voiceml/events/${session.webhookId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signatureFor(url, params, sessionCredentials().apiKey) },
            body: new URLSearchParams(params),
        });
        expect(response.status).toBe(204);
    }

    const completed = { AccountSid: sessionCredentials().accountSid, CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed', RecordingDuration: '42' };
    const recordingWrites = () => scvClient.updateVoiceCall.mock.calls.filter(([, , update]) => update.recordingLocation);

    it('attaches a recording reported after the agent signed out', async () => {
        await placeCall();
        expect((await call('/session/logout', {})).status).toBe(200);
        await recordingCallback(completed);
        await vi.waitFor(() => expect(recordingWrites()).toHaveLength(1));
        const [[writtenTenant, voiceCallId, update]] = recordingWrites();
        expect(writtenTenant).toMatchObject({ orgId: tenant().orgId });
        expect(voiceCallId).toBe(VOICE_CALL);
        expect(update.totalRecordingDuration).toBe(42);
        const recordingUrl = new URL(update.recordingLocation);
        expect(recordingUrl.origin).toBe(appConfig().publicBaseUrl);
        expect(recordingUrl.pathname).toMatch(/^\/api\/public\/recordings\/[^/]+\/content$/);
        expect(recordingUrl.searchParams.get('signature')).toBeTruthy();
        expect(recordingUrl.searchParams.get('expires')).toBeTruthy();
        expect(await app.locals.recordingSync.counts()).toEqual({ pending: 0, failed: 0 });
    });

    it('persists durable transcription context for an earlier Call SID alias', async () => {
        await placeCall();
        const nextSid = `CA${'9'.repeat(32)}`;
        expect((await call(`/voiceml/calls/${nextSid}/register`, {
            vendorCallKey: VENDOR_CALL_KEY,
            previousRegistrations: [{ callSid: CALL_SID, registrationSequence: 1 }],
            registrationSequence: 2,
        })).status).toBe(200);
        await recordingCallback({
            AccountSid: sessionCredentials().accountSid,
            CallSid: CALL_SID,
            TranscriptionEvent: 'transcription-content',
            TranscriptionData: JSON.stringify({ transcript: 'hello' }),
            Track: 'inbound_track',
            SequenceId: '1',
            Timestamp: new Date().toISOString(),
            Final: 'true',
        });
        const rows = await state.all('SELECT value FROM events');
        const events = rows.map((row) => state.open(row.value));
        const transcription = events.find((event) => event.type === 'transcription');
        expect(transcription.vendorCallKey).toBe(VENDOR_CALL_KEY);
        expect(transcription.tenant).toMatchObject({ orgId: tenant().orgId });
        expect(transcription.agentId).toBe(sessionCredentials().identity);
    });

    it('refuses to bind a SID to a different Voice Call', async () => {
        await placeCall();
        expect((await call('/scv/voice-calls', { tenant: tenant(), vendorCallKey: 'scv-call-2' })).status).toBe(200);
        const response = await call(`/voiceml/calls/${CALL_SID}/register`, {
            vendorCallKey: 'scv-call-2',
            registrationSequence: 2,
        });
        expect(response.status).toBe(409);
    });

    it('retries the Salesforce write until it is accepted', async () => {
        await placeCall();
        scvClient.updateVoiceCall
            .mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'))
            .mockRejectedValueOnce(new HttpError(503, 'Salesforce unavailable'));
        await recordingCallback(completed);
        await vi.waitFor(() => expect(scvClient.updateVoiceCall).toHaveBeenCalledTimes(3));
        await vi.waitFor(async () => expect(await app.locals.recordingSync.counts()).toEqual({ pending: 0, failed: 0 }));
    });

    it('ignores a recording still in progress, and one for a call the agent did not link', async () => {
        await placeCall();
        await recordingCallback({ ...completed, RecordingStatus: 'in-progress' });
        await recordingCallback({ ...completed, CallSid: `CA${'f'.repeat(32)}` });
        await app.locals.recordingSync.kick();
        expect(recordingWrites()).toHaveLength(0);
        expect(await app.locals.recordingSync.counts()).toEqual({ pending: 0, failed: 0 });
    });

    it('does not write to a Voice Call of another agent', async () => {
        await placeCall();
        const other = await sessionStore.create({ ...sessionCredentials(), identity: 'agent_2' });
        const url = `${appConfig().publicBaseUrl}/api/public/voiceml/events/${other.webhookId}`;
        const response = await fetch(`${baseUrl}/api/public/voiceml/events/${other.webhookId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signatureFor(url, completed, sessionCredentials().apiKey) },
            body: new URLSearchParams(completed),
        });
        expect(response.status).toBe(403);
        await app.locals.recordingSync.kick();
        expect(recordingWrites()).toHaveLength(0);
    });
});
