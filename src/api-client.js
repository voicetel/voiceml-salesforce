export class ApiError extends Error {
    constructor(message, { status = 0, code, body } = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
        this.body = body;
    }
}

async function parseResponse(response) {
    const contentType = response.headers.get('content-type') || '';
    const body = contentType.includes('json') ? await response.json() : await response.text();
    if (!response.ok) {
        const message = body?.message || body?.error || `Connector API request failed (${response.status})`;
        throw new ApiError(message, { status: response.status, code: body?.code, body });
    }
    return body;
}

export class ConnectorApi {
    constructor({ fetchImpl = globalThis.fetch?.bind(globalThis), session = null } = {}) {
        if (!fetchImpl) {
            throw new Error('fetch is required');
        }
        this.fetch = fetchImpl;
        this.session = session;
    }

    setSession(session) {
        this.session = session;
    }

    get hasSession() {
        return Boolean(this.session?.sessionToken && this.session?.csrfToken);
    }

    async request(path, { method = 'GET', body, authenticated = true, tenant } = {}) {
        const headers = { Accept: 'application/json' };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        if (authenticated) {
            if (!this.hasSession) {
                throw new ApiError('VoiceML session required', { status: 401 });
            }
            headers.Authorization = `Bearer ${this.session.sessionToken}`;
            headers['X-CSRF-Token'] = this.session.csrfToken;
        }
        const response = await this.fetch(`/api${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(tenant ? { ...body, tenant } : body),
        });
        return parseResponse(response);
    }

    createSession(credentials) {
        return this.request('/public/session', { method: 'POST', body: credentials, authenticated: false });
    }

    sessionStatus() {
        return this.request('/session', { tenant: undefined });
    }

    logout() {
        return this.request('/session/logout', { method: 'POST', body: {} });
    }

    createRtcToken() {
        return this.request('/voiceml/token', { method: 'POST', body: {} });
    }

    createVoiceCall(tenant, call) {
        return this.request('/scv/voice-calls', { method: 'POST', tenant, body: call });
    }

    // Closes this agent's Voice Calls left active by a tab that is gone. `keep`
    // lists the Voice Calls this tab still tracks.
    closeOrphanedVoiceCalls(tenant, keep = []) {
        return this.request('/scv/voice-calls/close-orphans', { method: 'POST', tenant, body: { keep } });
    }

    updateVoiceCall(tenant, voiceCallId, update) {
        return this.request(`/scv/voice-calls/${encodeURIComponent(voiceCallId)}`, {
            method: 'PATCH',
            tenant,
            body: update,
        });
    }

    createTranscript(tenant, vendorCallKey, transcript) {
        return this.request(`/scv/voice-calls/${encodeURIComponent(vendorCallKey)}/messages`, {
            method: 'POST',
            tenant,
            body: transcript,
        });
    }

    sendRealtimeTranscript(tenant, vendorCallKey, events) {
        return this.request(`/scv/voice-calls/${encodeURIComponent(vendorCallKey)}/realtime-transcripts`, {
            method: 'POST',
            tenant,
            body: { events },
        });
    }

    startRecording(callSid) {
        return this.request(`/voiceml/calls/${encodeURIComponent(callSid)}/recordings`, {
            method: 'POST',
            body: {},
        });
    }

    setRecordingPaused(callSid, paused) {
        return this.request(`/voiceml/calls/${encodeURIComponent(callSid)}/recordings/Twilio.CURRENT`, {
            method: 'POST',
            body: { Status: paused ? 'paused' : 'in-progress' },
        });
    }

    listCallRecordings(callSid) {
        return this.request(`/voiceml/calls/${encodeURIComponent(callSid)}/recordings`);
    }

    rtcInboundMessage(message) {
        return this.request('/rtc/messages/inbound', { method: 'POST', body: message });
    }

    rtcInboundReceipt(receipt) {
        return this.request('/rtc/messages/receipt', { method: 'POST', body: receipt });
    }

    rtcMessageResult(commandId, result) {
        return this.request(`/rtc/messages/${encodeURIComponent(commandId)}/result`, {
            method: 'POST',
            body: result,
        });
    }

    registerProviderCall(callSid, vendorCallKey, previousRegistrations = [], registrationSequence = 0) {
        return this.request(`/voiceml/calls/${encodeURIComponent(callSid)}/register`, {
            method: 'POST',
            body: {
                vendorCallKey,
                ...(previousRegistrations.length ? { previousRegistrations } : {}),
                ...(registrationSequence ? { registrationSequence } : {}),
            },
        });
    }

    transferCall(callSid, { to, callerId, vendorCallKey }) {
        return this.request(`/voiceml/calls/${encodeURIComponent(callSid)}/transfer`, {
            method: 'POST',
            body: { to, callerId, vendorCallKey },
        });
    }

    startConference(callSid, vendorCallKey) {
        return this.request(`/voiceml/calls/${encodeURIComponent(callSid)}/conference`, {
            method: 'POST',
            body: { vendorCallKey },
        });
    }

    addConferenceParticipant(conferenceId, { to, from, muted }) {
        return this.request(`/voiceml/conferences/${encodeURIComponent(conferenceId)}/participants`, {
            method: 'POST',
            body: { to, from, muted },
        });
    }

    updateConferenceParticipant(conferenceId, callSid, { hold, muted }) {
        return this.request(`/voiceml/conferences/${encodeURIComponent(conferenceId)}/participants/${encodeURIComponent(callSid)}`, {
            method: 'POST',
            body: { hold, muted },
        });
    }

    removeConferenceParticipant(conferenceId, callSid) {
        return this.request(`/voiceml/conferences/${encodeURIComponent(conferenceId)}/participants/${encodeURIComponent(callSid)}`, {
            method: 'DELETE',
        });
    }

    superviseCall(callSid, { conferenceId, mode, supervisorIdentity, from }) {
        return this.request(`/voiceml/calls/${encodeURIComponent(callSid)}/supervise`, {
            method: 'POST',
            body: { conferenceId, mode, supervisorIdentity, from },
        });
    }

    createRecordingLink({ recordingSid, callSid, callId }) {
        return this.request('/voiceml/recording-links', {
            method: 'POST',
            body: { recordingSid, callSid, callId },
        });
    }

    // Lists every thread; the selected one is highlighted, not filtered.
    listConversations() {
        return this.request('/messages/conversations');
    }

    // Walks history from the newest message, or from `cursor` (a previous
    // response's `next`) into older history. `stopWhenKnown` ends a walk from
    // the newest message at the first page that changed nothing.
    syncMessages({ cursor, maxPages, stopWhenKnown } = {}) {
        return this.request('/messages/sync', {
            method: 'POST',
            body: { cursor, maxPages, stopWhenKnown },
        });
    }

    // Deployment configuration (ICE servers, upload limits) is never public:
    // it is returned only to an authenticated agent session.
    config() {
        return this.request('/config');
    }

    getMessage(sid) {
        return this.request(`/messages/${encodeURIComponent(sid)}`);
    }

    sendMessage(message) {
        return this.request('/messages', {
            method: 'POST',
            body: message,
        });
    }

    async uploadMedia(file) {
        if (!this.hasSession) {
            throw new ApiError('VoiceML session required', { status: 401 });
        }
        const form = new FormData();
        form.append('file', file, file.name);
        const response = await this.fetch('/api/messages/media', {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${this.session.sessionToken}`,
                'X-CSRF-Token': this.session.csrfToken,
            },
            body: form,
        });
        return parseResponse(response);
    }
}
