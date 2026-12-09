import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.js';

function hash(value) {
    return createHash('sha256').update(value).digest();
}

function token() {
    return randomBytes(32).toString('base64url');
}

function safeEqual(left, right) {
    const leftHash = hash(left || '');
    const rightHash = hash(right || '');
    return timingSafeEqual(leftHash, rightHash);
}

function key(value) {
    return hash(value || '').toString('hex');
}

export class SessionStore {
    constructor({ ttlSeconds = 28800, now = () => Date.now() } = {}) {
        this.ttlSeconds = ttlSeconds;
        this.now = now;
        this.sessions = new Map();
        // Event-stream and webhook tokens are looked up by their hash, so a
        // lookup costs the same however many sessions are active.
        this.byEventStream = new Map();
        this.byWebhook = new Map();
        this.recordingGrants = new Map();
        // Grants sharing a lifetime expire in creation order, so each lifetime
        // has its own queue and pruning only ever looks at the front of one.
        this.grantBuckets = new Map();
        this.reusableGrants = new Map();
    }

    #prune() {
        const time = this.now();
        for (const [sessionKey, session] of this.sessions) {
            if (session.expiresAt <= time) {
                this.#forgetSession(sessionKey);
            }
        }
        for (const bucket of this.grantBuckets.values()) {
            for (;;) {
                const key = bucket.keys[bucket.cursor];
                if (key === undefined) {
                    break;
                }
                const grant = this.recordingGrants.get(key);
                // A gap is a grant that was released early; step over it.
                if (grant && grant.expiresAt > time) {
                    break;
                }
                if (grant) {
                    this.#forgetGrant(key);
                }
                bucket.cursor += 1;
            }
            if (bucket.cursor > bucket.keys.length / 2) {
                bucket.keys = bucket.keys.slice(bucket.cursor);
                bucket.cursor = 0;
            }
        }
    }

    #forgetSession(sessionKey) {
        const session = this.sessions.get(sessionKey);
        this.sessions.delete(sessionKey);
        if (session) {
            this.byEventStream.delete(key(session.eventStreamToken));
            this.byWebhook.delete(key(session.webhookId));
        }
    }

    #forgetGrant(key) {
        const grant = this.recordingGrants.get(key);
        this.recordingGrants.delete(key);
        if (grant?.reuseKey && this.reusableGrants.get(grant.reuseKey) === key) {
            this.reusableGrants.delete(grant.reuseKey);
        }
    }

    create({ accountSid, apiKey, baseUrl }) {
        this.#prune();
        const sessionToken = token();
        const csrfToken = token();
        const eventStreamToken = token();
        const webhookId = token();
        const expiresAt = this.now() + this.ttlSeconds * 1000;
        const sessionKey = key(sessionToken);
        this.sessions.set(sessionKey, {
            sessionToken,
            accountSid,
            apiKey,
            baseUrl,
            csrfToken,
            eventStreamToken,
            webhookId,
            expiresAt,
            // Salesforce Voice Call records this session created; it may act only on these.
            voiceCallIds: new Set(),
            vendorCallKeys: new Set(),
        });
        this.byEventStream.set(key(eventStreamToken), sessionKey);
        this.byWebhook.set(key(webhookId), sessionKey);
        return { sessionToken, csrfToken, eventStreamToken, webhookId, expiresAt, accountSid, baseUrl };
    }

    get(sessionToken, csrfToken) {
        this.#prune();
        const session = this.sessions.get(hash(sessionToken || '').toString('hex'));
        if (!session || !safeEqual(session.csrfToken, csrfToken)) {
            throw new HttpError(401, 'VoiceML session is missing, invalid, or expired', { code: 'SESSION_REQUIRED' });
        }
        return session;
    }

    // Returns the session behind a bearer token, or null once it has expired or
    // been destroyed. No CSRF check: this is for server-side lookups, not requests.
    getByToken(sessionToken) {
        this.#prune();
        return this.sessions.get(hash(sessionToken || '').toString('hex')) || null;
    }

    activeCount() {
        this.#prune();
        return this.sessions.size;
    }

    #byIndex(index, token, field) {
        const session = this.sessions.get(index.get(key(token)));
        return session && safeEqual(session[field], token) ? session : null;
    }

    getByEventStream(eventStreamToken) {
        this.#prune();
        const session = this.#byIndex(this.byEventStream, eventStreamToken, 'eventStreamToken');
        if (session) {
            return session;
        }
        throw new HttpError(403, 'Event stream is invalid or expired', { code: 'EVENT_STREAM_INVALID' });
    }

    getByWebhookId(webhookId) {
        this.#prune();
        const session = this.#byIndex(this.byWebhook, webhookId, 'webhookId');
        if (session) {
            return session;
        }
        throw new HttpError(404, 'VoiceML webhook was not found', { code: 'WEBHOOK_NOT_FOUND' });
    }

    destroy(sessionToken) {
        const sessionKey = hash(sessionToken || '').toString('hex');
        this.#forgetSession(sessionKey);
        // Carrier media links already handed out keep working until they expire.
        // Everything else the session owned is released now.
        for (const [key, grant] of this.recordingGrants) {
            if (grant.sessionKey === sessionKey && grant.revokable !== false) {
                this.#forgetGrant(key);
            }
        }
    }

    // `extra` may carry `kind`, `revokable` and `reuseKey`. A reusable grant is
    // returned again while it lives, so repeatedly listing a conversation does
    // not mint a fresh grant for every attachment each time.
    createRecordingGrant(sessionToken, session, recordingSid, callId, ttlSeconds, extra = {}) {
        this.#prune();
        const sessionKey = hash(sessionToken || '').toString('hex');
        const reuseKey = extra.reuseKey ? `${sessionKey}:${extra.reuseKey}` : null;
        if (reuseKey) {
            const existingKey = this.reusableGrants.get(reuseKey);
            const existing = existingKey ? this.recordingGrants.get(existingKey) : null;
            if (existing) {
                return { id: existing.id, expiresAt: existing.expiresAt };
            }
        }
        const id = token();
        const key = hash(id).toString('hex');
        const expiresAt = this.now() + ttlSeconds * 1000;
        // Carrier media is served from disk and needs no credentials; only grants
        // that fetch from VoiceML on demand carry them.
        const credentials = extra.kind === 'upload'
            ? {}
            : { accountSid: session.accountSid, apiKey: session.apiKey, baseUrl: session.baseUrl };
        this.recordingGrants.set(key, {
            ...credentials,
            id,
            recordingSid,
            callId,
            expiresAt,
            ttlSeconds,
            sessionKey,
            reuseKey,
            ...extra,
        });
        if (!this.grantBuckets.has(ttlSeconds)) {
            this.grantBuckets.set(ttlSeconds, { keys: [], cursor: 0 });
        }
        this.grantBuckets.get(ttlSeconds).keys.push(key);
        if (reuseKey) {
            this.reusableGrants.set(reuseKey, key);
        }
        return { id, expiresAt };
    }

    getRecordingGrant(id) {
        this.#prune();
        const grant = this.recordingGrants.get(hash(id || '').toString('hex'));
        if (!grant) {
            throw new HttpError(403, 'Recording link is invalid or expired', { code: 'RECORDING_LINK_INVALID' });
        }
        return grant;
    }
}
