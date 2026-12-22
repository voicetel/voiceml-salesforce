import { createHash } from 'node:crypto';
import { HttpError } from './http.js';

const STOP_WORDS = new Set(['STOP', 'UNSUBSCRIBE', 'END', 'QUIT', 'STOPALL', 'REVOKE', 'OPTOUT', 'CANCEL']);
const START_WORDS = new Set(['START', 'UNSTOP', 'YES']);
const HELP_WORDS = new Set(['HELP', 'INFO']);
// Opt-out state is a cache of what VoiceML enforces on every send, so it is
// kept for a day and then read from the platform again.
const OPT_OUT_TTL_MS = 24 * 60 * 60 * 1000;

export function optOutAction(body) {
    const keyword = String(body || '').trim().toUpperCase();
    if (STOP_WORDS.has(keyword)) return 'STOP';
    if (START_WORDS.has(keyword)) return 'START';
    if (HELP_WORDS.has(keyword)) return 'HELP';
    return '';
}

function key(value) {
    return createHash('sha256').update(value || '').digest('hex');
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

// Each agent's message threads, the receipts that arrived before their message
// did, and the account's opt-out state. Kept in the state database and sealed
// there: a thread holds message bodies and phone numbers.
export class ConversationStore {
    constructor({ state, now = () => new Date(), listScanLimit = 2000 } = {}) {
        if (!state) {
            throw new Error('ConversationStore needs the state database');
        }
        this.state = state;
        this.now = now;
        this.listScanLimit = listScanLimit;
    }

    async upsert(sessionToken, input, { direction = 'outbound-api', status = 'queued', now = this.now } = {}) {
        // One unit: a receipt racing the message it belongs to is either merged
        // here or left waiting for the next upsert, never lost between the two.
        return this.state.transaction(() => this.#upsert(key(sessionToken), input, { direction, status, now }));
    }

    async applyStatus(sessionToken, input) {
        return this.state.transaction(async () => {
            const streamKey = key(sessionToken);
            const previous = await this.#message(streamKey, input.sid);
            if (!previous) {
                // The receipt arrived before the send did: keep it until then.
                await this.state.run(
                    `INSERT INTO pending_statuses (stream_key, sid, value, updated_at) VALUES (?, ?, ?, ?)
                     ON CONFLICT (stream_key, sid) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
                    streamKey,
                    input.sid,
                    this.state.seal(input),
                    this.now().getTime(),
                );
                return null;
            }
            return this.#upsert(streamKey, {
                ...previous,
                status: input.status || previous.status,
                error_code: input.error_code ?? input.errorCode ?? previous.errorCode,
                error_message: input.error_message || input.errorMessage || previous.errorMessage,
                date_updated: input.date_updated || input.dateUpdated || this.now().toISOString(),
                date_sent: input.date_sent || input.dateSent || previous.dateSent,
            });
        });
    }

    async get(sessionToken, sid) {
        return this.#message(key(sessionToken), sid);
    }

    // Threads built from the agent's most recently handled messages, at most
    // `scanLimit` of them, so a long history is not decrypted on every list.
    async list(sessionToken, { contact, limit = 50, scanLimit = this.listScanLimit } = {}) {
        const threads = new Map();
        const rows = await this.state.all('SELECT position, value FROM threads WHERE stream_key = ? ORDER BY position DESC LIMIT ?', key(sessionToken), scanLimit);
        for (const row of rows) {
            const message = this.state.open(row.value);
            if (!threads.has(message.contact)) {
                threads.set(message.contact, { contact: message.contact, messages: [], lastActivity: null, position: -1 });
            }
            const thread = threads.get(message.contact);
            thread.messages.push(message);
            // A thread is as recent as the message handled into it last.
            if (row.position > thread.position) {
                thread.lastActivity = message.dateUpdated;
                thread.position = row.position;
            }
        }
        return [...threads.values()]
            .filter((thread) => !contact || thread.contact === contact)
            .map((thread) => ({
                contact: thread.contact,
                lastActivity: thread.lastActivity,
                messages: thread.messages
                    .sort((left, right) => left.dateCreated.localeCompare(right.dateCreated))
                    .slice(-limit),
            }))
            .sort((left, right) => (right.lastActivity || '').localeCompare(left.lastActivity || ''));
    }

    async isOptedOut(sessionToken, from, to) {
        const row = await this.state.get('SELECT opted_out FROM opt_outs WHERE key_hash = ? AND expires_at > ?', await this.#optOutKey(key(sessionToken), from, to), this.now().getTime());
        return row?.opted_out === 1;
    }

    async assertCanSend(sessionToken, from, to) {
        if (await this.isOptedOut(sessionToken, from, to)) {
            throw new HttpError(400, 'Attempt to send to unsubscribed recipient', { code: 21610 });
        }
    }

    async linkRtcMessage(streamKey, rtcId, sid, direction = 'inbound', { ttlMs = 24 * 60 * 60 * 1000 } = {}) {
        const ref = key(`${streamKey}:${rtcId}`);
        await this.state.run(
            'INSERT INTO rtc_messages (ref_hash, stream_key, sid, direction, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (ref_hash) DO UPDATE SET stream_key = EXCLUDED.stream_key, sid = EXCLUDED.sid, direction = EXCLUDED.direction, expires_at = EXCLUDED.expires_at',
            ref,
            streamKey,
            sid,
            direction,
            this.now().getTime() + ttlMs,
        );
        return ref;
    }

    async rtcMessage(streamKey, rtcId) {
        const row = await this.state.get('SELECT sid, direction FROM rtc_messages WHERE ref_hash = ? AND stream_key = ? AND expires_at > ?', key(`${streamKey}:${rtcId}`), streamKey, this.now().getTime());
        return row ? { sid: row.sid, direction: row.direction } : null;
    }

    // Forgets the agent's threads. Opt-out state belongs to the account and stays.
    async clear(sessionToken) {
        const streamKey = key(sessionToken);
        await this.state.transaction(async () => {
            await this.state.run('DELETE FROM threads WHERE stream_key = ?', streamKey);
            await this.state.run('DELETE FROM pending_statuses WHERE stream_key = ?', streamKey);
        });
    }

    async #upsert(streamKey, input, { direction = 'outbound-api', status = 'queued', now = this.now } = {}) {
        const sid = input.sid;
        if (!sid) {
            throw new HttpError(400, 'MessageSid is required', { code: 'MESSAGE_SID_REQUIRED' });
        }
        const inbound = (input.direction || direction) === 'inbound';
        const contact = inbound ? input.from : input.to;
        const time = now();
        const [stored, pendingRow] = await Promise.all([
            this.state.get('SELECT first_seen, value FROM threads WHERE stream_key = ? AND sid = ?', streamKey, sid),
            this.state.get('SELECT value FROM pending_statuses WHERE stream_key = ? AND sid = ?', streamKey, sid),
        ]);
        const previous = stored ? this.state.open(stored.value) : null;
        const pending = pendingRow ? this.state.open(pendingRow.value) : null;
        const action = optOutAction(input.body);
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
            transport: input.transport || previous?.transport || 'rest',
            replyAddress: input.replyAddress || previous?.replyAddress || null,
            rtcRef: input.rtcRef || previous?.rtcRef || null,
            wantsReadReceipt: input.wantsReadReceipt ?? previous?.wantsReadReceipt ?? false,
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
        if (inbound && action) {
            await this.#applyOptOut(streamKey, input.to, input.from, action, time.getTime());
        }
        await this.state.run(
            'INSERT INTO threads (stream_key, sid, position, first_seen, updated_at, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (stream_key, sid) DO UPDATE SET position = EXCLUDED.position, updated_at = EXCLUDED.updated_at, value = EXCLUDED.value',
            streamKey,
            sid,
            await this.state.counter('thread'),
            stored?.first_seen ?? time.getTime(),
            time.getTime(),
            this.state.seal(message),
        );
        if (pendingRow) {
            await this.state.run('DELETE FROM pending_statuses WHERE stream_key = ? AND sid = ?', streamKey, sid);
        }
        return message;
    }

    async #message(streamKey, sid) {
        const row = await this.state.get('SELECT value FROM threads WHERE stream_key = ? AND sid = ?', streamKey, sid);
        return row ? this.state.open(row.value) : null;
    }

    // Scoped to the account when the session is known, so one agent's STOP
    // holds for every agent of that account.
    async #optOutKey(streamKey, from, to) {
        const session = await this.state.get(
            'SELECT account_sid FROM sessions WHERE stream_key = ? OR event_stream_key = ? LIMIT 1',
            streamKey,
            streamKey,
        );
        const route = session ? null : await this.state.get('SELECT account_sid FROM callback_routes WHERE stream_key = ?', streamKey);
        return key(`${session?.account_sid || route?.account_sid || streamKey}:${from}:${to}`);
    }

    async #applyOptOut(streamKey, from, to, action, time) {
        await this.state.run(
            'INSERT INTO opt_outs (key_hash, opted_out, updated_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (key_hash) DO UPDATE SET opted_out = EXCLUDED.opted_out, updated_at = EXCLUDED.updated_at, expires_at = EXCLUDED.expires_at',
            await this.#optOutKey(streamKey, from, to),
            action === 'STOP' ? 1 : 0,
            time,
            time + OPT_OUT_TTL_MS,
        );
    }
}
