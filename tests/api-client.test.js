import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ConnectorApi } from '../src/api-client.js';
import { tenant } from './helpers.js';

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

describe('browser connector API client', () => {
    let fetchImpl;
    let api;
    const session = { sessionToken: 'session-token', csrfToken: 'csrf-token' };
    beforeEach(() => {
        fetchImpl = vi.fn(async () => jsonResponse({ success: true }));
        api = new ConnectorApi({ fetchImpl, session });
    });

    it('sends the session bearer and CSRF headers with tenant-scoped bodies', async () => {
        await api.createVoiceCall(tenant(), { vendorCallKey: 'scv-1' });
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/scv/voice-calls');
        expect(options.headers.Authorization).toBe('Bearer session-token');
        expect(options.headers['X-CSRF-Token']).toBe('csrf-token');
        expect(JSON.parse(options.body)).toMatchObject({ vendorCallKey: 'scv-1', tenant: tenant() });
    });

    it('creates public sessions without sending stale credentials', async () => {
        api.setSession(null);
        await api.createSession({ accountSid: 'AC11111111111111111111111111111111', apiKey: 'secret', baseUrl: 'https://voiceml.voicetel.com' });
        const [, options] = fetchImpl.mock.calls[0];
        expect(options.headers.Authorization).toBeUndefined();
        expect(options.headers['X-CSRF-Token']).toBeUndefined();
    });

    it('fetches RTC access tokens with the agent session and CSRF token', async () => {
        await api.createRtcToken();
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/voiceml/token');
        expect(options.method).toBe('POST');
        expect(options.headers.Authorization).toBe('Bearer session-token');
        expect(options.headers['X-CSRF-Token']).toBe('csrf-token');
    });

    it('uses VoiceML recording resources and no secrets in the URL', async () => {
        await api.setRecordingPaused('CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', true);
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/voiceml/calls/CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/recordings/Twilio.CURRENT');
        expect(url).not.toContain('session-token');
        expect(JSON.parse(options.body).Status).toBe('paused');
    });

    it('maps structured API errors', async () => {
        fetchImpl.mockResolvedValue(jsonResponse({ message: 'Denied', code: 20003 }, 403));
        await expect(api.sessionStatus()).rejects.toMatchObject({
            name: 'ApiError',
            status: 403,
            code: 20003,
            message: 'Denied',
        });
    });

    it('fails closed before making an authenticated request without a session', async () => {
        api.setSession(null);
        await expect(api.sessionStatus()).rejects.toBeInstanceOf(ApiError);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('lists every thread, resumes a bounded history walk, and reads configuration only with a session', async () => {
        await api.listConversations();
        expect(fetchImpl.mock.calls[0][0]).toBe('/api/messages/conversations');
        await api.syncMessages({ cursor: { page: 4, pageToken: 'PAcursor' }, stopWhenKnown: true });
        expect(fetchImpl.mock.calls[1][0]).toBe('/api/messages/sync');
        expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ cursor: { page: 4, pageToken: 'PAcursor' }, stopWhenKnown: true });
        await api.config();
        expect(fetchImpl.mock.calls[2][0]).toBe('/api/config');
        expect(fetchImpl.mock.calls[2][1].headers.Authorization).toMatch(/^Bearer /);
        api.setSession(null);
        await expect(api.config()).rejects.toBeInstanceOf(ApiError);
        expect(fetchImpl.mock.calls.length).toBe(3);
    });
});
