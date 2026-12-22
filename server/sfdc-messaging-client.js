import { randomUUID } from 'node:crypto';
import { request, requestJson } from './http.js';

// Salesforce reads an interaction from a multipart body: a JSON part plus one
// file part per attachment. The runtime's own FormData is used because fetch
// serialises it natively; any other form object is stringified instead.
function interactionForm(payload, attachments = []) {
    const form = new FormData();
    form.append('json', new Blob([JSON.stringify(payload)], { type: 'application/json' }));
    for (const attachment of attachments) {
        form.append('attachments', new Blob([attachment.buffer], { type: attachment.contentType }), attachment.filename);
    }
    return form;
}

export class SfdcMessagingClient {
    constructor({ oauth, scrtBaseUrl, orgId, authorizationContext, timeoutMs = 12000, now = () => Date.now() }) {
        this.oauth = oauth;
        this.scrtBaseUrl = scrtBaseUrl.replace(/\/$/, '');
        this.orgId = orgId;
        this.authorizationContext = authorizationContext;
        this.timeoutMs = timeoutMs;
        this.now = now;
    }

    async #headers() {
        return {
            Authorization: `Bearer ${await this.oauth.accessToken()}`,
            Accept: 'application/json',
            OrgId: this.orgId,
            AuthorizationContext: this.authorizationContext,
            RequestId: randomUUID(),
        };
    }

    async #json(path, { method = 'POST', body, form, idempotencyKey } = {}) {
        const headers = await this.#headers();
        if (idempotencyKey) {
            headers['Idempotency-Key'] = idempotencyKey;
        }
        if (form) {
            // fetch sets the multipart boundary itself; a manual Content-Type would break it.
            delete headers['Content-Type'];
        } else {
            headers['Content-Type'] = 'application/json';
        }
        try {
            const { data, response } = await requestJson(this.oauth.fetch, `${this.scrtBaseUrl}${path}`, {
                method,
                headers,
                // The form is passed through untouched so the runtime serialises it.
                body: form || (body === undefined ? undefined : JSON.stringify(body)),
                timeoutMs: this.timeoutMs,
            });
            return { data, status: response.status };
        } catch (error) {
            if (error.status === 401) {
                this.oauth.invalidate?.();
            }
            throw error;
        }
    }

    sendText({ channelAddressIdentifier, endUserClientIdentifier, text, entryId = randomUUID(), timestamp = this.now() }) {
        return this.#json('/api/v1/interactions', {
            form: interactionForm({
                to: channelAddressIdentifier,
                from: endUserClientIdentifier,
                interactions: [{
                    timestamp,
                    interactionType: 'EntryInteraction',
                    payload: {
                        id: entryId,
                        entryType: 'Message',
                        abstractMessage: {
                            messageType: 'StaticContentMessage',
                            id: entryId,
                            staticContent: { formatType: 'Text', text },
                        },
                    },
                }],
            }),
            idempotencyKey: `text:${entryId}`,
        });
    }

    sendAttachment({
        channelAddressIdentifier,
        endUserClientIdentifier,
        text = '',
        entryId = randomUUID(),
        timestamp = this.now(),
        attachment,
    }) {
        return this.#json('/api/v1/interactions', {
            form: interactionForm({
                to: channelAddressIdentifier,
                from: endUserClientIdentifier,
                interactions: [{
                    timestamp,
                    interactionType: 'AttachmentInteraction',
                    id: entryId,
                    attachmentIndex: 0,
                    contentLength: attachment.buffer.length,
                    text,
                }],
            }, [attachment]),
            idempotencyKey: `attachment:${entryId}`,
        });
    }

    createAgentWork({ userId, workItemId, conversationIdentifier, capacityWeight = 1, routingCorrelationId = `agent-work:${workItemId}` }) {
        return this.#json('/api/v1/agentWork', {
            body: {
                userId,
                workItemId,
                capacityWeight,
                routingContext: {
                    conversationIdentifier,
                    routingCorrelationId,
                    routingType: 'Initial',
                },
            },
            idempotencyKey: `agent-work:${workItemId}`,
        });
    }

    sendDeliveryAcknowledgement({
        conversationIdentifier,
        endUserClientIdentifier,
        entryId,
        acknowledgementId = randomUUID(),
        timestamp = this.now(),
    }) {
        return this.#json('/api/v1/acknowledgement', {
            body: {
                sender: { appType: 'custom', subject: endUserClientIdentifier, role: 'EndUser' },
                conversationIdentifier,
                acknowledgements: [{
                    acknowledgementTimestamp: timestamp,
                    acknowledgementType: 'delivery',
                    acknowledgedConversationEntryIdentifier: entryId,
                    acknowledgmentCreatedConversationEntryIdentifier: acknowledgementId,
                }],
            },
            idempotencyKey: `acknowledgement:${acknowledgementId}`,
        });
    }

    async fetchAttachment(url) {
        const parsed = new URL(url);
        const allowed = parsed.protocol === 'https:' && (
            parsed.hostname.endsWith('.salesforce.com')
            || parsed.hostname.endsWith('.salesforce-scrt.com')
        );
        if (!allowed) {
            throw new Error('Salesforce attachment URL host is not allowed');
        }
        return request(this.oauth.fetch, parsed, {
            headers: {
                Accept: 'application/octet-stream',
                Authorization: `Bearer ${await this.oauth.accessToken()}`,
            },
            timeoutMs: this.timeoutMs,
        });
    }
}
