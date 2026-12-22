import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, HttpError, request, requestJson, requireFields, requireSid } from './http.js';

function authorization(session) {
    return `Basic ${Buffer.from(`${session.accountSid}:${session.apiKey}`).toString('base64')}`;
}

function requireMessageSid(value) {
    if (typeof value !== 'string' || !/^(SM|MM)[0-9a-fA-F]{32}$/.test(value)) {
        throw new HttpError(400, 'Invalid Message resource identifier', { code: 'INVALID_RESOURCE_ID' });
    }
}

function formBody(form) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(form)) {
        if (value === undefined) {
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                params.append(key, item);
            }
        } else {
            params.append(key, value);
        }
    }
    return params.toString();
}

export class VoiceMLClient {
    constructor({ fetchImpl = globalThis.fetch, timeoutMs = 12000, idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS, allowedBaseUrls = [] } = {}) {
        this.fetch = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.idleTimeoutMs = idleTimeoutMs;
        this.allowedBaseUrls = allowedBaseUrls;
    }

    validateBaseUrl(baseUrl) {
        let parsed;
        try {
            parsed = new URL(baseUrl);
        } catch {
            throw new HttpError(400, 'VoiceML base URL is invalid', { code: 'INVALID_BASE_URL' });
        }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
            throw new HttpError(400, 'VoiceML base URL must be an HTTPS origin without a path', { code: 'INVALID_BASE_URL' });
        }
        const origin = parsed.origin;
        if (!this.allowedBaseUrls.includes(origin)) {
            throw new HttpError(403, 'VoiceML base URL is not allowed by this deployment', { code: 'BASE_URL_NOT_ALLOWED' });
        }
        return origin;
    }

    #url(session, path, query) {
        const base = this.validateBaseUrl(session.baseUrl);
        const url = new URL(`${base}/2010-04-01/Accounts/${session.accountSid}${path}.json`);
        for (const [key, value] of Object.entries(query || {})) {
            url.searchParams.set(key, value);
        }
        return url;
    }

    async #json(session, path, { method = 'GET', form, query, idempotencyKey } = {}) {
        const headers = { Authorization: authorization(session), Accept: 'application/json' };
        if (idempotencyKey) {
            headers['Idempotency-Key'] = idempotencyKey;
        }
        let body;
        if (form !== undefined) {
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
            body = formBody(form);
        }
        const { data } = await requestJson(this.fetch, this.#url(session, path, query), {
            method,
            headers,
            body,
            timeoutMs: this.timeoutMs,
        });
        return data;
    }

    validateCredentials(session) {
        return this.#json(session, '/IncomingPhoneNumbers', { query: { PageSize: 1 } });
    }

    listCallRecordings(session, callSid) {
        requireSid(callSid, 'CA');
        return this.#json(session, `/Calls/${callSid}/Recordings`);
    }

    getCall(session, callSid) {
        requireSid(callSid, 'CA');
        return this.#json(session, `/Calls/${callSid}`);
    }

    listCalls(session, query = {}) {
        return this.#json(session, '/Calls', { query });
    }

    updateCall(session, callSid, form) {
        requireSid(callSid, 'CA');
        return this.#json(session, `/Calls/${callSid}`, { method: 'POST', form });
    }

    listConferences(session, query = {}) {
        return this.#json(session, '/Conferences', { query });
    }

    createParticipant(session, conferenceSid, form) {
        requireSid(conferenceSid, 'CF');
        return this.#json(session, `/Conferences/${conferenceSid}/Participants`, { method: 'POST', form });
    }

    updateParticipant(session, conferenceSid, callSid, form) {
        requireSid(conferenceSid, 'CF');
        requireSid(callSid, 'CA');
        return this.#json(session, `/Conferences/${conferenceSid}/Participants/${callSid}`, { method: 'POST', form });
    }

    removeParticipant(session, conferenceSid, callSid) {
        requireSid(conferenceSid, 'CF');
        requireSid(callSid, 'CA');
        return this.#json(session, `/Conferences/${conferenceSid}/Participants/${callSid}`, { method: 'DELETE' });
    }

    startRecording(session, callSid) {
        requireSid(callSid, 'CA');
        return this.#json(session, `/Calls/${callSid}/Recordings`, { method: 'POST', form: {} });
    }

    setRecordingPaused(session, callSid, paused) {
        requireSid(callSid, 'CA');
        return this.#json(session, `/Calls/${callSid}/Recordings/Twilio.CURRENT`, {
            method: 'POST',
            form: { Status: paused ? 'paused' : 'in-progress' },
        });
    }

    getRecording(session, recordingSid, callSid) {
        requireSid(recordingSid, 'RE');
        if (callSid) {
            requireSid(callSid, 'CA');
            return this.#json(session, `/Calls/${callSid}/Recordings/${recordingSid}`);
        }
        return this.#json(session, `/Recordings/${recordingSid}`);
    }

    getRecordingAudio(session, recordingSid, range, options = {}) {
        requireSid(recordingSid, 'RE');
        const headers = { Authorization: authorization(session), Accept: 'audio/*' };
        if (range) {
            headers.Range = range;
        }
        const base = this.validateBaseUrl(session.baseUrl);
        return request(this.fetch, new URL(`${base}/2010-04-01/Accounts/${session.accountSid}/Recordings/${recordingSid}.wav`), {
            headers,
            timeoutMs: this.timeoutMs,
            stream: true,
            idleTimeoutMs: this.idleTimeoutMs,
            ...options,
        });
    }

    setSipDomainRecording(session, domainSid, { mode, trim }) {
        requireSid(domainSid, 'SD');
        const form = {};
        if (mode !== undefined) form.Mode = mode;
        if (trim !== undefined) form.Trim = trim;
        return this.#json(session, `/SIP/Domains/${domainSid}/Recording`, { method: 'POST', form });
    }

    getSipDomainRecording(session, domainSid) {
        requireSid(domainSid, 'SD');
        return this.#json(session, `/SIP/Domains/${domainSid}/Recording`);
    }

    async createMessage(session, message) {
        requireFields(message, ['To', 'From']);
        if (typeof message.Body !== 'string' && (!Array.isArray(message.MediaUrl) || message.MediaUrl.length === 0)) {
            throw new HttpError(400, 'Body or at least one MediaUrl is required', { code: 'MESSAGE_CONTENT_REQUIRED' });
        }
        if (message.ValidityPeriod !== undefined && (!Number.isInteger(message.ValidityPeriod) || message.ValidityPeriod < 1 || message.ValidityPeriod > 36000)) {
            throw new HttpError(400, 'ValidityPeriod must be between 1 and 36000 seconds', { code: 'INVALID_VALIDITY_PERIOD' });
        }
        const { IdempotencyKey, idempotencyKey, ...form } = message;
        return this.#json(session, '/Messages', {
            method: 'POST',
            form,
            idempotencyKey: IdempotencyKey || idempotencyKey,
        });
    }

    getMessage(session, messageSid) {
        requireMessageSid(messageSid);
        return this.#json(session, `/Messages/${messageSid}`);
    }

    // `page` selects a page directly; `pageToken` follows a cursor VoiceML issued.
    listMessages(session, { to, from, pageSize = 50, page, pageToken } = {}) {
        const query = { PageSize: pageSize };
        if (to) query.To = to;
        if (from) query.From = from;
        if (Number.isInteger(page) && page >= 0) query.Page = page;
        if (pageToken) query.PageToken = pageToken;
        return this.#json(session, '/Messages', { query });
    }

    listMessageMedia(session, messageSid) {
        requireMessageSid(messageSid);
        return this.#json(session, `/Messages/${messageSid}/Media`);
    }

    getMessageMedia(session, messageSid, mediaSid) {
        requireMessageSid(messageSid);
        requireSid(mediaSid, 'ME');
        return this.#json(session, `/Messages/${messageSid}/Media/${mediaSid}`);
    }

    fetchMedia(session, mediaUrl, range, options = {}) {
        const url = new URL(mediaUrl);
        const base = this.validateBaseUrl(session.baseUrl);
        if (url.protocol !== 'https:' || url.origin !== base) {
            throw new HttpError(403, 'Media URL host is not allowed by this deployment', { code: 'MEDIA_HOST_NOT_ALLOWED' });
        }
        const headers = { Authorization: authorization(session), Accept: 'application/octet-stream' };
        if (range) {
            headers.Range = range;
        }
        return request(this.fetch, url, {
            headers,
            timeoutMs: this.timeoutMs,
            stream: true,
            idleTimeoutMs: this.idleTimeoutMs,
            ...options,
        });
    }
}
