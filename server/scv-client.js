import { readFile } from 'node:fs/promises';
import JWT from 'jsonwebtoken';
import { HttpError, requestJson, requireFields } from './http.js';

// The only Voice Call fields this connector ever updates. Enforced both at
// the HTTP route and here, so no caller can smuggle extra fields (owner,
// status, arbitrary custom fields) into a PATCH signed with the deployment's
// telephony-integration key. Adding a field the connector needs means adding
// it here and sending it from src/voiceml-sdk.js.
export const VOICE_CALL_UPDATE_FIELDS = Object.freeze([
    'isActiveCall',
    'endTime',
    'agentInteractionDuration',
    'recordingLocation',
    'totalRecordingDuration',
]);

export class ScvClient {
    constructor({
        fetchImpl = globalThis.fetch,
        privateKey,
        privateKeyFile,
        allowedOrgIds = new Set(),
        providerName = 'voiceml',
        allowInsecureDev = false,
        timeoutMs = 12000,
    }) {
        this.fetch = fetchImpl;
        this.privateKey = privateKey;
        this.privateKeyFile = privateKeyFile;
        this.allowedOrgIds = allowedOrgIds;
        this.providerName = providerName;
        this.allowInsecureDev = allowInsecureDev;
        this.timeoutMs = timeoutMs;
    }

    validateTenant(tenant) {
        requireFields(tenant, ['scrtBaseUrl', 'orgId', 'callCenterName']);
        if (this.allowedOrgIds.size > 0 && !this.allowedOrgIds.has(tenant.orgId)) {
            throw new HttpError(403, 'Salesforce organization is not allowed by this deployment', { code: 'ORG_NOT_ALLOWED' });
        }
        let url;
        try {
            url = new URL(tenant.scrtBaseUrl);
        } catch {
            throw new HttpError(400, 'Salesforce SCRT URL is invalid', { code: 'INVALID_SCRT_URL' });
        }
        const local = ['localhost', '127.0.0.1'].includes(url.hostname);
        const salesforce = url.hostname.endsWith('.salesforce-scrt.com');
        if (url.protocol !== 'https:' && !(this.allowInsecureDev && local && url.protocol === 'http:')) {
            throw new HttpError(400, 'Salesforce SCRT URL must use HTTPS', { code: 'INVALID_SCRT_URL' });
        }
        if (!salesforce && !(this.allowInsecureDev && local)) {
            throw new HttpError(400, 'Salesforce SCRT URL must be a salesforce-scrt.com origin', { code: 'INVALID_SCRT_URL' });
        }
        return {
            ...tenant,
            scrtBaseUrl: `${url.origin}${url.pathname.replace(/\/$/, '')}`,
        };
    }

    async #key() {
        if (this.privateKey) {
            return this.privateKey;
        }
        if (!this.privateKeyFile) {
            throw new HttpError(503, 'Salesforce telephony integration private key is not configured', { code: 'SCV_KEY_NOT_CONFIGURED' });
        }
        return readFile(this.privateKeyFile, 'utf8');
    }

    async #request(tenantInput, path, { method = 'GET', body } = {}) {
        const tenant = this.validateTenant(tenantInput);
        const token = JWT.sign({}, await this.#key(), {
            issuer: tenant.orgId,
            subject: tenant.callCenterName,
            // Minted per request and used immediately; five minutes covers
            // clock skew without leaving a long-lived bearer token around.
            expiresIn: '5m',
            algorithm: 'RS256',
        });
        const headers = {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Telephony-Provider-Name': this.providerName,
        };
        const { data, response } = await requestJson(this.fetch, `${tenant.scrtBaseUrl}/telephony/v1${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            timeoutMs: this.timeoutMs,
        });
        return { data, status: response.status };
    }

    createVoiceCall(tenant, call) {
        requireFields(call, ['vendorCallKey', 'initiationMethod', 'to', 'from', 'startTime']);
        return this.#request(tenant, '/voiceCalls', {
            method: 'POST',
            body: {
                callCenterApiName: tenant.callCenterName,
                vendorCallKey: call.vendorCallKey,
                initiationMethod: call.initiationMethod,
                to: call.to,
                from: call.from,
                startTime: call.startTime,
                callAttributes: call.additionalFields,
                participants: call.participants,
                parentVoiceCallId: call.parentVoiceCallId,
                callOrigin: call.callOrigin,
            },
        });
    }

    async updateVoiceCall(tenant, voiceCallId, update) {
        const unknown = Object.keys(update || {}).filter((field) => !VOICE_CALL_UPDATE_FIELDS.includes(field));
        if (unknown.length > 0) {
            throw new HttpError(400, `Voice call fields cannot be updated: ${unknown.join(', ')}`, { code: 'INVALID_PARAMETER' });
        }
        return this.#request(tenant, `/voiceCalls/${encodeURIComponent(voiceCallId)}`, {
            method: 'PATCH',
            body: update,
        });
    }

    createTranscript(tenant, vendorCallKey, transcript) {
        requireFields(transcript, ['messageId', 'content', 'senderType', 'participantId', 'startTime', 'endTime']);
        return this.#request(tenant, `/voiceCalls/${encodeURIComponent(vendorCallKey)}/messages`, {
            method: 'POST',
            body: transcript,
        });
    }

    sendRealtimeTranscript(tenant, vendorCallKey, events) {
        return this.#request(tenant, `/voiceCalls/${encodeURIComponent(vendorCallKey)}/realtimeConversationEvents`, {
            method: 'POST',
            body: {
                service: 'transcribe',
                persist: false,
                events: events.map((event) => ({
                    ...event,
                    startTime: event.startTime || Date.now(),
                })),
            },
        });
    }
}
