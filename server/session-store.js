import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { agentBindingHash, agentKeyForSession, agentKeyFrom } from './agent-key.js';
import { HttpError } from './http.js';

// A session may act only on this many of the Voice Calls it created, the newest first.
const OWNED_LIMIT = 200;
// A busy agent costs one activity write per interval, not one per request.
const ACTIVITY_INTERVAL_MS = 30000;
// What a session may record that it created.
export const VOICE_CALL = 'voiceCall';
export const VENDOR_CALL_KEY = 'vendorCallKey';
export const CALL_SID = 'providerCallSid';
export const CONFERENCE = 'conference';

function digest(value) {
    return createHash('sha256').update(value || '').digest();
}

function key(value) {
    return digest(value).toString('hex');
}

// An active Voice Call nobody closed is forgotten after a day.
const ACTIVE_VOICE_CALL_TTL_MS = 24 * 60 * 60 * 1000;

// The agent behind a session, independent of the session itself.
function agentKey(session) {
    return agentKeyForSession(session);
}

function token() {
    return randomBytes(32).toString('base64url');
}

// Sessions and the grants they mint are kept in the state database, so they
// outlive a connector restart. Each is looked up by the hash of its token and
// expires on its own.
export class SessionStore {
    constructor({ state, ttlSeconds = 28800, callbackRouteTtlSeconds = 30 * 86400, now = () => Date.now() } = {}) {
        if (!state) {
            throw new Error('SessionStore needs the state database');
        }
        this.state = state;
        this.ttlSeconds = ttlSeconds;
        this.callbackRouteTtlSeconds = callbackRouteTtlSeconds;
        this.now = now;
        this.activity = new Map();
    }

    // The public session never contains REST/signing keys or the agent key hash.
    async create({
        accountSid,
        apiKey,
        baseUrl,
        identity,
        signingKeySid,
        signingKeySecret,
        outgoingApplicationSid,
        accessKeySha256,
        sipDomain,
        sipServer,
    }, { ttlSeconds = this.ttlSeconds } = {}) {
        const sessionToken = token();
        const csrfToken = token();
        const eventStreamToken = token();
        const time = this.now();
        const expiresAt = time + ttlSeconds * 1000;
        const sessionKey = key(sessionToken);
        const routeKey = agentKeyFrom(accountSid, identity);
        const created = await this.state.transaction(async () => {
            const existing = await this.state.get('SELECT * FROM callback_routes WHERE agent_key = ? AND expires_at > ?', routeKey, time);
            let route;
            if (existing) {
                const previous = this.state.open(existing.value);
                route = {
                    ...previous,
                    apiKey,
                    baseUrl,
                    accountSid,
                    identity,
                    webhookId: previous.webhookId,
                    bindingHash: agentBindingHash({ accountSid, signingKeySid, signingKeySecret, outgoingApplicationSid, accessKeySha256, sipDomain, sipServer, apiKey }),
                };
                await this.state.run(
                    'UPDATE callback_routes SET value = ?, updated_at = ?, expires_at = ? WHERE agent_key = ?',
                    this.state.seal(route),
                    time,
                    time + this.callbackRouteTtlSeconds * 1000,
                    routeKey,
                );
            } else {
                const webhookId = token();
                route = { webhookId, apiKey, baseUrl, accountSid, identity, bindingHash: agentBindingHash({ accountSid, signingKeySid, signingKeySecret, outgoingApplicationSid, accessKeySha256, sipDomain, sipServer, apiKey }) };
                await this.state.run(
                    'INSERT INTO callback_routes (agent_key, account_sid, identity, webhook_key, stream_key, value, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                    routeKey,
                    accountSid || '',
                    identity || '',
                    key(webhookId),
                    key(`route:${routeKey}`),
                    this.state.seal(route),
                    time,
                    time + this.callbackRouteTtlSeconds * 1000,
                );
            }
            const routeRow = await this.state.get('SELECT stream_key FROM callback_routes WHERE agent_key = ?', routeKey);
            const progress = await this.state.get('SELECT delivered_seq FROM event_streams WHERE stream_key = ?', routeRow.stream_key);
            // The session keeps its own random webhook key column for compatibility,
            // while the public URL uses the durable agent route ID.
            await this.state.run(
                'INSERT INTO sessions (key, stream_key, webhook_key, account_sid, base_url, csrf_hash, value, last_active_at, expires_at, agent_key, event_stream_key, delivered_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                sessionKey,
                key(eventStreamToken),
                key(`${route.webhookId}:${sessionToken}`),
                accountSid,
                baseUrl,
                key(csrfToken),
                // Sealed together: whoever opens the database holds no token and no tenant key.
                this.state.seal({
                    sessionToken,
                    apiKey,
                    eventStreamToken,
                    webhookId: route.webhookId,
                    identity,
                    signingKeySid,
                    signingKeySecret,
                    outgoingApplicationSid,
                    accessKeySha256,
                    ...(sipDomain ? { sipDomain } : {}),
                    ...(sipServer ? { sipServer } : {}),
                }),
                time,
                expiresAt,
                routeKey,
                routeRow.stream_key,
                progress?.delivered_seq ?? 0,
            );
            return { route, streamKey: routeRow.stream_key };
        });
        this.activity.set(sessionKey, time);
        return {
            sessionToken,
            csrfToken,
            eventStreamToken,
            eventStreamKey: created.streamKey,
            webhookId: created.route.webhookId,
            accountSid,
            baseUrl,
            identity,
            expiresAt,
        };
    }

    async get(sessionToken, csrfToken) {
        const row = await this.#row('key', key(sessionToken));
        if (!row || !timingSafeEqual(digest(csrfToken), Buffer.from(row.csrf_hash, 'hex'))) {
            throw new HttpError(401, 'VoiceML session is missing, invalid, or expired', { code: 'SESSION_REQUIRED' });
        }
        return this.#session(row);
    }

    // The session behind a bearer token, or null once it has expired or been
    // destroyed. No CSRF check: this is for server-side lookups, not requests.
    async getByToken(sessionToken) {
        return this.#optional(await this.#row('key', key(sessionToken)));
    }

    async getByKey(sessionKey) {
        const live = await this.#optional(await this.#row('key', sessionKey));
        if (live) {
            return live;
        }
        return this.#routeContextByAgentKey(sessionKey);
    }

    async getByEventStream(eventStreamToken) {
        const row = await this.#row('stream_key', key(eventStreamToken));
        if (row) {
            return this.#session(row);
        }
        throw new HttpError(403, 'Event stream is invalid or expired', { code: 'EVENT_STREAM_INVALID' });
    }

    async getByWebhookId(webhookId) {
        const route = await this.state.get('SELECT * FROM callback_routes WHERE webhook_key = ? AND expires_at > ?', key(webhookId), this.now());
        if (route) {
            const context = this.#routeContext(route);
            const live = await this.state.get('SELECT * FROM sessions WHERE agent_key = ? AND expires_at > ? ORDER BY last_active_at DESC LIMIT 1', route.agent_key, this.now());
            if (!live) {
                return context;
            }
            const session = this.#session(live);
            return {
                ...session,
                ...(context.apiKey ? { apiKey: context.apiKey, baseUrl: context.baseUrl } : {}),
                webhookId: context.webhookId,
                eventStreamKey: context.eventStreamKey,
                bindingHash: context.bindingHash,
            };
        }
        // Sessions created before durable routes keep their original lookup.
        const row = await this.#row('webhook_key', key(webhookId));
        if (row) {
            return this.#session(row);
        }
        throw new HttpError(404, 'VoiceML webhook was not found', { code: 'WEBHOOK_NOT_FOUND' });
    }

    async activeCount() {
        return (await this.state.get('SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?', this.now())).count;
    }

    // Every live session, the most recently active first.
    async liveSessions() {
        const rows = await this.state.all('SELECT * FROM sessions WHERE expires_at > ? ORDER BY last_active_at DESC', this.now());
        return rows.map((row) => this.#session(row));
    }

    // Records that the agent is active, at most once per interval.
    async touch(sessionKey) {
        const time = this.now();
        if (time - (this.activity.get(sessionKey) ?? -Infinity) < ACTIVITY_INTERVAL_MS) {
            return false;
        }
        this.activity.set(sessionKey, time);
        await this.state.run('UPDATE sessions SET last_active_at = ? WHERE key = ?', time, sessionKey);
        return true;
    }

    // Remembers what the session created, so it may act on it after a restart too.
    async own(session, kind, value) {
        await this.state.transaction(async () => {
            await this.state.run(
                'INSERT INTO session_owned (session_key, kind, value, position) VALUES (?, ?, ?, ?) ON CONFLICT (session_key, kind, value) DO NOTHING',
                session.key,
                kind,
                value,
                await this.state.counter('owned'),
            );
            const owned = await this.state.all('SELECT value FROM session_owned WHERE session_key = ? AND kind = ? ORDER BY position DESC', session.key, kind);
            for (const { value: stale } of owned.slice(OWNED_LIMIT)) {
                await this.state.run('DELETE FROM session_owned WHERE session_key = ? AND kind = ? AND value = ?', session.key, kind, stale);
            }
        });
    }

    async owns(session, kind, value) {
        return Boolean(await this.state.get('SELECT 1 FROM session_owned WHERE session_key = ? AND kind = ? AND value = ?', session.key, kind, value));
    }

    // Voice Calls left active are tracked per agent, across sessions, so the
    // agent's next registered tab can close those whose tab is gone.
    async trackActiveVoiceCall(session, voiceCallId, tenant) {
        const time = this.now();
        await this.state.run(
            'INSERT INTO active_voice_calls (voice_call_id, agent_key, session_key, tenant, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (voice_call_id) DO NOTHING',
            voiceCallId,
            agentKey(session),
            session.key,
            JSON.stringify(tenant || {}),
            time,
            time + ACTIVE_VOICE_CALL_TTL_MS,
        );
    }

    async releaseActiveVoiceCall(session, voiceCallId) {
        await this.state.run('DELETE FROM active_voice_calls WHERE voice_call_id = ? AND agent_key = ?', voiceCallId, agentKey(session));
    }

    // Every active Voice Call of the session's agent, with the stream key of
    // the session that created it (null once that session is gone).
    async activeVoiceCallsFor(session) {
        const rows = await this.state.all(
            `SELECT a.voice_call_id, a.session_key, a.tenant, a.created_at, s.stream_key
             FROM active_voice_calls a LEFT JOIN sessions s ON s.key = a.session_key AND s.expires_at > ?
             WHERE a.agent_key = ? AND a.expires_at > ? ORDER BY a.created_at`,
            this.now(),
            agentKey(session),
            this.now(),
        );
        return rows.map((row) => ({
            voiceCallId: row.voice_call_id,
            sessionKey: row.session_key,
            streamKey: row.stream_key || null,
            createdAt: row.created_at,
            tenant: JSON.parse(row.tenant),
        }));
    }

    async destroy(sessionToken) {
        const sessionKey = key(sessionToken || '');
        await this.state.transaction(async () => {
            // Carrier media links already handed out keep working until they expire.
            await this.state.run('DELETE FROM grants WHERE session_key = ? AND revokable = 1', sessionKey);
            await this.state.forgetSession(sessionKey);
        });
        this.activity.delete(sessionKey);
    }

    // Revokes every session and durable route for one agent. Used when its
    // server-side binding is removed or rotated.
    async destroyAgent(agentKey) {
        if (!agentKey) {
            return;
        }
        const sessions = await this.state.all('SELECT key FROM sessions WHERE agent_key = ?', agentKey);
        const route = await this.state.get('SELECT stream_key FROM callback_routes WHERE agent_key = ?', agentKey);
        await this.state.transaction(async () => {
            // Revocation also revokes Salesforce replies prepared for this
            // agent. Inbound customer work stays durable for a later valid
            // route, but can never send with the revoked binding.
            for (const row of await this.state.all('SELECT job_id FROM outbound_replies WHERE agent_key = ?', agentKey)) {
                await this.state.run('DELETE FROM jobs WHERE id = ?', row.job_id);
            }
            await this.state.run('DELETE FROM grants WHERE session_key = ?', agentKey);
            for (const { key: sessionKey } of sessions) {
                await this.state.run('DELETE FROM grants WHERE session_key = ? AND revokable = 1', sessionKey);
                await this.state.forgetSession(sessionKey);
                this.activity.delete(sessionKey);
            }
            if (route) {
                const threadKey = createHash('sha256').update(route.stream_key).digest('hex');
                await this.state.run('DELETE FROM threads WHERE stream_key = ?', threadKey);
                await this.state.run('DELETE FROM pending_statuses WHERE stream_key = ?', threadKey);
                await this.state.run('DELETE FROM rtc_messages WHERE stream_key = ?', threadKey);
                await this.state.run('DELETE FROM events WHERE stream_key = ?', route.stream_key);
                await this.state.run('DELETE FROM event_streams WHERE stream_key = ?', route.stream_key);
                await this.state.run('DELETE FROM callback_routes WHERE agent_key = ?', agentKey);
            }
            await this.state.run('DELETE FROM active_voice_calls WHERE agent_key = ?', agentKey);
            await this.state.run('DELETE FROM call_sid_aliases WHERE agent_key = ?', agentKey);
            await this.state.run('DELETE FROM call_links WHERE agent_key = ?', agentKey);
            await this.state.run('DELETE FROM recording_jobs WHERE agent_key = ?', agentKey);
            await this.state.run('DELETE FROM outbound_replies WHERE agent_key = ?', agentKey);
        });
    }

    // `extra` may carry `kind`, `revokable` and `reuseKey`. A reusable grant is
    // returned again while it lives, so repeatedly listing a conversation does
    // not mint a fresh grant for every attachment each time.
    async createRecordingGrant(sessionToken, session, recordingSid, callId, ttlSeconds, extra = {}) {
        // Grants made from a durable route belong to the agent, not to the
        // empty token of a logged-out browser. This lets agent revocation
        // revoke those grants as well as tab-scoped grants.
        const sessionKey = sessionToken ? key(sessionToken) : (session.callbackRoute || session.agentKey ? session.agentKey : key(''));
        const reuseKey = extra.reuseKey ? `${sessionKey}:${extra.reuseKey}` : null;
        const time = this.now();
        const expiresAt = time + ttlSeconds * 1000;
        return this.state.transaction(async () => {
            if (reuseKey) {
                const existing = await this.state.get('SELECT expires_at, value FROM grants WHERE reuse_hash = ? AND expires_at > ?', key(reuseKey), time);
                if (existing) {
                    return { id: this.state.open(existing.value).id, expiresAt: existing.expires_at };
                }
            }
            const id = token();
            // Carrier media is served from disk and needs no credentials; only grants
            // that fetch from VoiceML on demand carry them.
            const credentials = extra.kind === 'upload'
                ? {}
                : { accountSid: session.accountSid, apiKey: session.apiKey, baseUrl: session.baseUrl };
            await this.state.run(
                'INSERT INTO grants (key, session_key, kind, reuse_hash, revokable, ttl_seconds, expires_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                key(id),
                sessionKey,
                extra.kind || 'recording',
                reuseKey ? key(reuseKey) : null,
                extra.revokable === false ? 0 : 1,
                ttlSeconds,
                expiresAt,
                this.state.seal({ ...credentials, id, recordingSid, callId, expiresAt, ttlSeconds, sessionKey, reuseKey, ...extra }),
            );
            return { id, expiresAt };
        });
    }

    async getRecordingGrant(id) {
        const row = await this.state.get('SELECT revokable, value FROM grants WHERE key = ? AND expires_at > ?', key(id || ''), this.now());
        if (!row) {
            throw new HttpError(403, 'Recording link is invalid or expired', { code: 'RECORDING_LINK_INVALID' });
        }
        return { ...this.state.open(row.value), revokable: Boolean(row.revokable) };
    }

    // Grants that have not expired, whether or not the sweep has run since.
    async grantCount() {
        return (await this.state.get('SELECT COUNT(*) AS count FROM grants WHERE expires_at > ?', this.now())).count;
    }

    async #row(column, value) {
        return this.state.get(`SELECT * FROM sessions WHERE ${column} = ? AND expires_at > ?`, value, this.now());
    }

    #optional(row) {
        return row ? this.#session(row) : null;
    }

    async #routeContextByAgentKey(agentKey) {
        const route = await this.state.get('SELECT * FROM callback_routes WHERE agent_key = ? AND expires_at > ?', agentKey, this.now());
        if (!route) {
            return null;
        }
        const live = await this.state.get('SELECT * FROM sessions WHERE agent_key = ? AND expires_at > ? ORDER BY last_active_at DESC LIMIT 1', agentKey, this.now());
        const context = this.#routeContext(route);
        if (!live) {
            return context;
        }
        const session = this.#session(live);
        return {
            ...session,
            ...(context.apiKey ? { apiKey: context.apiKey, baseUrl: context.baseUrl } : {}),
            webhookId: context.webhookId,
            eventStreamKey: context.eventStreamKey,
        };
    }

    #routeContext(row) {
        const value = this.state.open(row.value);
        return {
            key: row.agent_key,
            agentKey: row.agent_key,
            accountSid: row.account_sid,
            identity: row.identity,
            baseUrl: value.baseUrl,
            apiKey: value.apiKey,
            webhookId: value.webhookId,
            eventStreamKey: row.stream_key,
            bindingHash: value.bindingHash || null,
            eventStreamToken: null,
            sessionToken: null,
            csrfToken: null,
            expiresAt: row.expires_at,
            callbackRoute: true,
        };
    }

    #session(row) {
        return {
            ...this.state.open(row.value),
            key: row.key,
            agentKey: row.agent_key || null,
            eventStreamKey: row.event_stream_key || null,
            accountSid: row.account_sid,
            baseUrl: row.base_url,
            expiresAt: row.expires_at,
            lastActiveAt: row.last_active_at,
        };
    }
}
