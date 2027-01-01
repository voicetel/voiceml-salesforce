import { createHash } from 'node:crypto';
import { createRecordingLink } from './recording-links.js';
import { HttpError } from './http.js';

// A recording callback can arrive after the call, tab and agent session are
// gone. Keep both the call link and each recording long enough to retry it.
const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECORDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 12;
const SYNCED = 1;
const GAVE_UP = -1;
const SUPERSEDED = -2;

function linkKey(agentKey, vendorCallKey) {
    return createHash('sha256').update(`${agentKey}:${vendorCallKey}`).digest('hex');
}

// Writes finished recordings to the Salesforce Voice Call they belong to.
// recording_jobs, rather than the mutable call link, is the unit of work: a
// duplicate callback joins the existing job and cannot reset its retry state.
export class RecordingSync {
    #timer = null;
    #running = null;

    constructor({
        state,
        scvClient,
        sessionStore = null,
        publicBaseUrl,
        recordingLinkSecret = null,
        recordingLinkTtlSeconds = 300,
        logger = console,
        now = () => Date.now(),
        retryBaseDelayMs = 5000,
        retryMaxDelayMs = 15 * 60 * 1000,
        maxAttempts = MAX_ATTEMPTS,
        enabled = true,
    }) {
        if (!state || !scvClient) {
            throw new Error('RecordingSync needs the state database and SCRT client');
        }
        this.state = state;
        this.scvClient = scvClient;
        this.sessionStore = sessionStore;
        this.publicBaseUrl = publicBaseUrl.replace(/\/$/, '');
        this.recordingLinkSecret = recordingLinkSecret;
        this.recordingLinkTtlSeconds = recordingLinkTtlSeconds;
        this.logger = logger;
        this.now = now;
        this.retryBaseDelayMs = retryBaseDelayMs;
        this.retryMaxDelayMs = retryMaxDelayMs;
        this.maxAttempts = maxAttempts;
        this.enabled = enabled;
        this.stopped = false;
    }

    async #attachWaitingJobs(linkKey, agentKey, voiceCallId, tenant) {
        const tenantValue = typeof tenant === 'string' ? tenant : JSON.stringify(tenant || {});
        await this.state.run(
            `UPDATE recording_jobs SET voice_call_id = ?, tenant = ?
             WHERE agent_key = ? AND voice_call_id IS NULL AND call_sid IN (
                 SELECT call_sid FROM call_links WHERE link_key = ?
                 UNION
                 SELECT call_sid FROM call_sid_aliases WHERE link_key = ? AND agent_key = ?
             )`,
            voiceCallId,
            tenantValue,
            agentKey,
            linkKey,
            linkKey,
            agentKey,
        );
    }

    async #linkForCallSid(agentKey, callSid, time) {
        const current = await this.state.get(
            'SELECT voice_call_id, tenant FROM call_links WHERE call_sid = ? AND agent_key = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
            callSid,
            agentKey,
            time,
        );
        if (current) {
            return current;
        }
        return this.state.get(
            `SELECT l.voice_call_id, l.tenant
             FROM call_sid_aliases a
             JOIN call_links l ON l.link_key = a.link_key
             WHERE a.call_sid = ? AND a.agent_key = ? AND a.expires_at > ? AND l.expires_at > ?
             ORDER BY a.created_at DESC LIMIT 1`,
            callSid,
            agentKey,
            time,
            time,
        );
    }

    // Remembers the Voice Call a session created for one of its calls.
    async link(session, { vendorCallKey, voiceCallId, tenant }) {
        if (!session?.agentKey || !vendorCallKey || !voiceCallId) {
            return;
        }
        const time = this.now();
        await this.state.transaction(async () => {
            await this.state.run(
                `INSERT INTO call_links (link_key, agent_key, voice_call_id, tenant, call_sid, created_at, expires_at)
                 VALUES (?, ?, ?, ?, NULL, ?, ?)
                 ON CONFLICT (link_key) DO UPDATE SET
                    voice_call_id = excluded.voice_call_id,
                    tenant = excluded.tenant,
                    expires_at = excluded.expires_at`,
                linkKey(session.agentKey, vendorCallKey),
                session.agentKey,
                voiceCallId,
                JSON.stringify(tenant || {}),
                time,
                time + LINK_TTL_MS,
            );
            await this.state.run(
                'UPDATE call_sid_aliases SET expires_at = ? WHERE link_key = ?',
                time + LINK_TTL_MS,
                linkKey(session.agentKey, vendorCallKey),
            );
            // A callback may have arrived before the browser registered the
            // VoiceML call SID. Attach any such waiting recording now, including
            // recordings that arrived through a previous SID alias.
            await this.#attachWaitingJobs(
                linkKey(session.agentKey, vendorCallKey),
                session.agentKey,
                voiceCallId,
                tenant,
            );
        });
        this.kick();
    }

    // Records which VoiceML call is the agent's leg of the Voice Call. Previous
    // SIDs remain aliases, and a delayed registration for an old SID cannot
    // move the link back to that SID.
    async attachCallSid(session, vendorCallKey, callSid, previousCallSids = []) {
        if (!session?.agentKey) {
            return;
        }
        const key = linkKey(session.agentKey, vendorCallKey);
        await this.state.transaction(async () => {
            const link = await this.state.get('SELECT * FROM call_links WHERE link_key = ?', key);
            if (!link) {
                return;
            }
            for (const previousCallSid of previousCallSids) {
                if (previousCallSid === callSid || previousCallSid === link.call_sid) {
                    continue;
                }
                const existing = await this.state.get(
                    'SELECT link_key FROM call_sid_aliases WHERE agent_key = ? AND call_sid = ?',
                    session.agentKey,
                    previousCallSid,
                );
                if (existing && existing.link_key !== key) {
                    return;
                }
                await this.state.run(
                    `INSERT INTO call_sid_aliases (agent_key, call_sid, link_key, created_at, expires_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT (agent_key, call_sid) DO NOTHING`,
                    session.agentKey,
                    previousCallSid,
                    key,
                    this.now(),
                    link.expires_at,
                );
            }
            if (link.call_sid === callSid) {
                await this.#attachWaitingJobs(key, session.agentKey, link.voice_call_id, link.tenant);
                return;
            }
            const historical = await this.state.get(
                'SELECT link_key FROM call_sid_aliases WHERE agent_key = ? AND call_sid = ?',
                session.agentKey,
                callSid,
            );
            if (historical && (historical.link_key !== key || link.call_sid)) {
                return;
            }
            if (link.call_sid) {
                const existingAlias = await this.state.get(
                    'SELECT link_key FROM call_sid_aliases WHERE agent_key = ? AND call_sid = ?',
                    session.agentKey,
                    link.call_sid,
                );
                if (existingAlias && existingAlias.link_key !== key) {
                    return;
                }
                await this.state.run(
                    `INSERT INTO call_sid_aliases (agent_key, call_sid, link_key, created_at, expires_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT (agent_key, call_sid) DO NOTHING`,
                    session.agentKey,
                    link.call_sid,
                    key,
                    this.now(),
                    link.expires_at,
                );
            }
            await this.state.run(
                'UPDATE call_links SET call_sid = ? WHERE link_key = ? AND agent_key = ?',
                callSid,
                key,
                session.agentKey,
            );
            const updated = await this.state.get('SELECT voice_call_id, tenant FROM call_links WHERE link_key = ?', key);
            if (updated) {
                await this.#attachWaitingJobs(key, session.agentKey, updated.voice_call_id, updated.tenant);
            }
        });
        this.kick();
    }

    // Takes a recording callback. Only a completed recording is written, and
    // only to a Voice Call of the agent whose callback route received it.
    // Returns whether the recording belongs to this agent and call.
    async record(session, event) {
        if (event.type !== 'recording' || !event.recordingSid || !event.providerCallId || !session?.agentKey) {
            return false;
        }
        if (event.status && event.status !== 'completed') {
            return false;
        }
        const time = this.now();
        const duration = Number.isFinite(Number(event.duration)) ? Math.round(Number(event.duration)) : null;
        return this.state.transaction(async () => {
            const existing = await this.state.get('SELECT * FROM recording_jobs WHERE recording_sid = ?', event.recordingSid);
            if (existing) {
                // A SID is globally unique upstream. Never let a stale or
                // cross-agent callback rewrite the job that already owns it.
                if (existing.agent_key !== session.agentKey || existing.call_sid !== event.providerCallId) {
                    return false;
                }
                if (!existing.voice_call_id) {
                    const link = await this.#linkForCallSid(session.agentKey, event.providerCallId, time);
                    if (link) {
                        await this.state.run(
                            'UPDATE recording_jobs SET voice_call_id = ?, tenant = ? WHERE recording_sid = ?',
                            link.voice_call_id,
                            link.tenant,
                            event.recordingSid,
                        );
                    }
                }
                // In particular, do not reset attempts or next_at here.
                return true;
            }
            const link = await this.#linkForCallSid(session.agentKey, event.providerCallId, time);
            await this.state.run(
                `INSERT INTO recording_jobs
                    (recording_sid, agent_key, call_sid, voice_call_id, tenant, duration, recorded_at, synced, attempts, next_at, created_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
                event.recordingSid,
                session.agentKey,
                event.providerCallId,
                link?.voice_call_id || null,
                link?.tenant || null,
                duration,
                time,
                time,
                time,
                time + RECORDING_TTL_MS,
            );
            return true;
        });
    }

    // Writes every recording that is due. Calls are serialized within this
    // process, so a newer recording is written after an older in-flight one.
    kick() {
        if (this.stopped || !this.enabled) {
            return Promise.resolve();
        }
        this.#running ||= this.state.detached(() => this.#drain())
            .catch((error) => this.logger.error(`Recording sync failed: ${error.message}`))
            .finally(() => {
                this.#running = null;
            });
        return this.#running;
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.#timer);
        this.#timer = null;
    }

    // Recordings Salesforce has not accepted yet, and those given up on.
    async counts() {
        const pending = await this.state.get(
            'SELECT COUNT(*) AS count FROM recording_jobs WHERE synced = 0 AND voice_call_id IS NOT NULL AND expires_at > ?',
            this.now(),
        );
        const failed = await this.state.get(
            'SELECT COUNT(*) AS count FROM recording_jobs WHERE synced = ? AND expires_at > ?',
            GAVE_UP,
            this.now(),
        );
        return { pending: pending.count, failed: failed.count };
    }

    async #drain() {
        for (;;) {
            if (this.stopped) {
                return;
            }
            const row = await this.state.get(
                `SELECT * FROM recording_jobs
                 WHERE synced = 0 AND voice_call_id IS NOT NULL AND next_at <= ? AND expires_at > ?
                 ORDER BY recorded_at, created_at, rowid LIMIT 1`,
                this.now(),
                this.now(),
            );
            if (!row) {
                break;
            }
            await this.#write(row);
        }
        await this.#scheduleNext();
    }

    async #recordingLocation(row) {
        if (!this.sessionStore || !this.recordingLinkSecret) {
            throw new HttpError(503, 'Recording-link signing is not configured', { code: 'RECORDING_LINKS_NOT_CONFIGURED' });
        }
        const context = await this.sessionStore.getByKey(row.agent_key);
        if (!context) {
            throw new HttpError(410, 'The agent callback route has expired', { code: 'AGENT_ROUTE_EXPIRED' });
        }
        // The durable route carries the tenant credential even when every
        // browser session has logged out. The grant still expires on its own.
        const grant = await this.sessionStore.createRecordingGrant(
            null,
            context,
            row.recording_sid,
            row.voice_call_id,
            this.recordingLinkTtlSeconds,
            { kind: 'recording', revokable: false },
        );
        return createRecordingLink({
            secret: this.recordingLinkSecret,
            publicBaseUrl: this.publicBaseUrl,
            grantId: grant.id,
            expiresAt: grant.expiresAt,
        });
    }

    async #write(row) {
        // If a newer recording for this call arrived while an older write was
        // waiting, do not let the older one become the final Salesforce state.
        const latest = await this.state.get(
            `SELECT recording_sid FROM recording_jobs
             WHERE agent_key = ? AND call_sid = ? AND synced != ?
             ORDER BY recorded_at DESC, created_at DESC, rowid DESC LIMIT 1`,
            row.agent_key,
            row.call_sid,
            SUPERSEDED,
        );
        if (latest?.recording_sid !== row.recording_sid) {
            await this.state.run('UPDATE recording_jobs SET synced = ? WHERE recording_sid = ? AND synced = 0', SUPERSEDED, row.recording_sid);
            return;
        }
        try {
            const update = {
                recordingLocation: await this.#recordingLocation(row),
                ...(row.duration !== null && row.duration !== undefined ? { totalRecordingDuration: row.duration } : {}),
            };
            await this.scvClient.updateVoiceCall(JSON.parse(row.tenant || '{}'), row.voice_call_id, update);
            await this.state.run('UPDATE recording_jobs SET synced = ? WHERE recording_sid = ? AND synced = 0', SYNCED, row.recording_sid);
        } catch (error) {
            const attempts = row.attempts + 1;
            if (attempts >= this.maxAttempts) {
                await this.state.run('UPDATE recording_jobs SET synced = ?, attempts = ? WHERE recording_sid = ? AND synced = 0', GAVE_UP, attempts, row.recording_sid);
                this.logger.error(`Recording ${row.recording_sid} could not be attached to Voice Call ${row.voice_call_id} after ${attempts} attempts: ${error.status || error.code || error.message}`);
                return;
            }
            const delay = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** (attempts - 1));
            await this.state.run(
                'UPDATE recording_jobs SET attempts = ?, next_at = ? WHERE recording_sid = ? AND synced = 0',
                attempts,
                this.now() + delay,
                row.recording_sid,
            );
        }
    }

    async #scheduleNext() {
        const next = await this.state.get(
            'SELECT MIN(next_at) AS at FROM recording_jobs WHERE synced = 0 AND voice_call_id IS NOT NULL AND expires_at > ?',
            this.now(),
        );
        if (next?.at === null || next?.at === undefined || this.stopped) {
            return;
        }
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
            this.#timer = null;
            this.kick();
        }, Math.max(0, next.at - this.now()));
        this.#timer.unref?.();
    }
}
