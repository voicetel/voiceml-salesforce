import { createHash } from 'node:crypto';
import { HttpError } from './http.js';

const STOP_WORDS = new Set(['STOP', 'UNSUBSCRIBE', 'END', 'QUIT', 'STOPALL', 'REVOKE', 'OPTOUT', 'CANCEL']);
const START_WORDS = new Set(['START', 'UNSTOP', 'YES']);
const HELP_WORDS = new Set(['HELP', 'INFO']);

export function optOutAction(body) {
    const keyword = String(body || '').trim().toUpperCase();
    if (STOP_WORDS.has(keyword)) return 'STOP';
    if (START_WORDS.has(keyword)) return 'START';
    if (HELP_WORDS.has(keyword)) return 'HELP';
    return '';
}

function sessionKey(token) {
    return createHash('sha256').update(token || '').digest('hex');
}

// Stores one canonical form. VoiceML reports RFC 1123 dates while live events
// carry ISO ones, and sorting those as text puts threads in the wrong order.
function iso(value, fallback) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    if (typeof value === 'string' && value) {
        const parsed = Date.parse(value);
        if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
    }
    return fallback().toISOString();
}

// Describes an attachment for display only. Where its bytes live is never
// recorded here: the media service decides that from its own records.
function normalizeMedia(media, index) {
    return {
        sid: media.sid || null,
        sourceUrl: media.source_url || media.sourceUrl || media.url || null,
        contentType: media.content_type || media.contentType || 'application/octet-stream',
        filename: media.filename || `attachment-${index + 1}`,
    };
}

export class ConversationStore {
    constructor({ now = () => new Date() } = {}) {
        this.now = now;
        this.conversations = new Map();
        this.messages = new Map();
        this.messageIndex = new Map();
        this.pendingStatuses = new Map();
        this.optOuts = new Map();
        this.accounts = new Map();
        this.lastSeen = new Map();
    }

    bind(sessionToken, accountSid) {
        this.accounts.set(sessionToken, accountSid);
        this.lastSeen.set(sessionToken, this.now().getTime());
    }

    // Drops the threads of sessions idle for longer than maxIdleMs, which is how
    // a session that expired without a logout is reclaimed.
    sweep({ maxIdleMs, now = this.now() } = {}) {
        if (!(maxIdleMs > 0)) {
            return 0;
        }
        const cutoff = now.getTime() - maxIdleMs;
        let dropped = 0;
        for (const [sessionToken, seenAt] of this.lastSeen) {
            if (seenAt > cutoff) {
                continue;
            }
            this.clear(sessionToken);
            dropped += 1;
        }
        return dropped;
    }

    #index(sessionToken) {
        const key = sessionKey(sessionToken);
        if (!this.messageIndex.has(key)) {
            this.messageIndex.set(key, new Map());
        }
        return this.messageIndex.get(key);
    }

    #messages(sessionToken) {
        const key = sessionKey(sessionToken);
        if (!this.messages.has(key)) {
            this.messages.set(key, new Map());
        }
        return this.messages.get(key);
    }

    #conversation(sessionToken, contact) {
        const messages = this.#messages(sessionToken);
        if (!messages.has(contact)) {
            messages.set(contact, { contact, messages: [], lastActivity: null });
        }
        return messages.get(contact);
    }

    #optOutKey(sessionToken, from, to) {
        return `${this.accounts.get(sessionToken) || sessionKey(sessionToken)}:${from}:${to}`;
    }

    isOptedOut(sessionToken, from, to) {
        return this.optOuts.get(this.#optOutKey(sessionToken, from, to)) === true;
    }

    assertCanSend(sessionToken, from, to) {
        if (this.isOptedOut(sessionToken, from, to)) {
            throw new HttpError(400, 'Attempt to send to unsubscribed recipient', { code: 21610 });
        }
    }

    #applyOptOut(sessionToken, from, to, action) {
        if (action === 'STOP') {
            this.optOuts.set(this.#optOutKey(sessionToken, from, to), true);
        } else if (action === 'START') {
            this.optOuts.set(this.#optOutKey(sessionToken, from, to), false);
        }
    }

    upsert(sessionToken, input, { direction = 'outbound-api', status = 'queued', now = this.now } = {}) {
        const sid = input.sid;
        if (!sid) {
            throw new HttpError(400, 'MessageSid is required', { code: 'MESSAGE_SID_REQUIRED' });
        }
        const inbound = (input.direction || direction) === 'inbound';
        const contact = inbound ? input.from : input.to;
        const conversation = this.#conversation(sessionToken, contact);
        const index = this.#index(sessionToken);
        const previous = index.get(sid);
        const pendingKey = sessionKey(sessionToken);
        const pending = this.pendingStatuses.get(pendingKey)?.get(sid);
        const action = optOutAction(input.body);
        if (inbound && action) {
            this.#applyOptOut(sessionToken, input.to, input.from, action);
        }
        const message = {
            ...pending,
            ...previous,
            ...input,
            sid,
            direction: input.direction || direction,
            status: input.status || previous?.status || status,
            body: typeof input.body === 'string' ? input.body : previous?.body || '',
            from: input.from,
            to: input.to,
            contact,
            optOutType: action || previous?.optOutType || '',
            numSegments: Number(input.num_segments ?? input.numSegments ?? previous?.numSegments ?? 1),
            numMedia: Number(input.num_media ?? input.numMedia ?? previous?.numMedia ?? 0),
            media: (input.media || previous?.media || []).map(normalizeMedia),
            dateCreated: iso(input.date_created || input.dateCreated || previous?.dateCreated, now),
            dateUpdated: iso(input.date_updated || input.dateUpdated || input.date_created || input.dateCreated || previous?.dateUpdated, now),
            dateSent: input.date_sent || input.dateSent || previous?.dateSent || null,
            errorCode: input.error_code ?? input.errorCode ?? previous?.errorCode ?? null,
            errorMessage: input.error_message || input.errorMessage || previous?.errorMessage || null,
        };
        if (pending) {
            message.status = pending.status || message.status;
            message.errorCode = pending.error_code ?? pending.errorCode ?? message.errorCode;
            message.errorMessage = pending.error_message || pending.errorMessage || message.errorMessage;
            message.dateUpdated = iso(pending.date_updated || pending.dateUpdated || message.dateUpdated, now);
            message.dateSent = pending.date_sent || pending.dateSent || message.dateSent;
        }
        message.numMedia = Math.max(message.numMedia, message.media.length);
        if (!previous) {
            conversation.messages.push(sid);
        }
        conversation.lastActivity = message.dateUpdated;
        index.set(sid, message);
        this.pendingStatuses.get(pendingKey)?.delete(sid);
        return message;
    }

    applyStatus(sessionToken, input) {
        const index = this.#index(sessionToken);
        const sid = input.sid;
        const previous = index.get(sid);
        if (!previous) {
            const key = sessionKey(sessionToken);
            if (!this.pendingStatuses.has(key)) {
                this.pendingStatuses.set(key, new Map());
            }
            this.pendingStatuses.get(key).set(sid, input);
            return null;
        }
        return this.upsert(sessionToken, {
            ...previous,
            status: input.status || previous.status,
            error_code: input.error_code ?? input.errorCode ?? previous.errorCode,
            error_message: input.error_message || input.errorMessage || previous.errorMessage,
            date_updated: input.date_updated || input.dateUpdated || this.now().toISOString(),
            date_sent: input.date_sent || input.dateSent || previous.dateSent,
        });
    }

    get(sessionToken, sid) {
        return this.#index(sessionToken).get(sid) || null;
    }

    list(sessionToken, { contact, limit = 50 } = {}) {
        const messages = this.#messages(sessionToken);
        const index = this.#index(sessionToken);
        const conversations = [...messages.values()]
            .filter((conversation) => !contact || conversation.contact === contact)
            .map((conversation) => ({
                ...conversation,
                messages: conversation.messages
                    .map((sid) => index.get(sid))
                    .sort((left, right) => left.dateCreated.localeCompare(right.dateCreated))
                    .slice(-limit),
            }))
            .sort((left, right) => (right.lastActivity || '').localeCompare(left.lastActivity || ''));
        return conversations;
    }

    clear(sessionToken) {
        this.messages.delete(sessionKey(sessionToken));
        this.messageIndex.delete(sessionKey(sessionToken));
        this.pendingStatuses.delete(sessionKey(sessionToken));
        this.accounts.delete(sessionToken);
        this.lastSeen.delete(sessionToken);
    }
}
