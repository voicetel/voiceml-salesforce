import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { agentKeyFrom } from './agent-key.js';
import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEncryptionKey } from './state-key.js';

// Schema changes are appended here and applied in order at startup, each once.
// The statements are written to run on any current SQL engine: text and integer
// columns, explicit keys, JSON kept in a text column. A later adapter for
// another engine needs to change the placeholders, the job claim and the
// wake-up between processes, not this schema.
const MIGRATIONS = [`
    -- Agent sessions, looked up by the hash of each of their three tokens, so a
    -- leaked database holds no usable bearer token. The sealed value holds the
    -- session, stream and webhook tokens together with the tenant API key.
    CREATE TABLE sessions (
        key            TEXT PRIMARY KEY,
        stream_key     TEXT NOT NULL UNIQUE,
        webhook_key    TEXT NOT NULL UNIQUE,
        account_sid    TEXT NOT NULL,
        base_url       TEXT NOT NULL,
        csrf_hash      TEXT NOT NULL,
        value          TEXT NOT NULL,
        last_active_at INTEGER NOT NULL,
        expires_at     INTEGER NOT NULL
    );
    CREATE INDEX sessions_expiry ON sessions (expires_at);

    -- The Voice Calls and vendor call keys a session created. It acts only on these.
    CREATE TABLE session_owned (
        session_key TEXT NOT NULL,
        kind        TEXT NOT NULL,
        value       TEXT NOT NULL,
        position    INTEGER NOT NULL,
        PRIMARY KEY (session_key, kind, value)
    );

    -- Recording, playback and media grants. A grant that fetches from VoiceML
    -- carries the tenant credential, so its value is sealed.
    CREATE TABLE grants (
        key         TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        kind        TEXT NOT NULL,
        reuse_hash  TEXT UNIQUE,
        revokable   INTEGER NOT NULL,
        ttl_seconds INTEGER NOT NULL,
        expires_at  INTEGER NOT NULL,
        value       TEXT NOT NULL
    );
    CREATE INDEX grants_session ON grants (session_key);
    CREATE INDEX grants_expiry ON grants (expires_at);

    -- Each agent's event log. last_seq is the newest event's number and
    -- delivered_seq the newest already written to that agent's stream.
    CREATE TABLE event_streams (
        stream_key    TEXT PRIMARY KEY,
        last_seq      INTEGER NOT NULL,
        delivered_seq INTEGER NOT NULL
    );
    CREATE TABLE events (
        stream_key TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        event_id   TEXT NOT NULL,
        value      TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (stream_key, seq)
    );
    CREATE UNIQUE INDEX events_once ON events (stream_key, event_id);

    -- Work the connector owes to Salesforce. Jobs that share an order_key run
    -- one at a time, oldest first. A parked job waits for an agent to sign in.
    CREATE TABLE jobs (
        id         TEXT PRIMARY KEY,
        kind       TEXT NOT NULL,
        order_key  TEXT,
        state      TEXT NOT NULL,
        value      TEXT NOT NULL,
        attempts   INTEGER NOT NULL,
        run_at     INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        position   INTEGER NOT NULL
    );
    CREATE INDEX jobs_due ON jobs (state, run_at, position);
    CREATE INDEX jobs_order ON jobs (order_key);
    CREATE INDEX jobs_expiry ON jobs (expires_at);

    -- Monotonic counters, such as the order in which work was queued.
    CREATE TABLE counters (
        name  TEXT PRIMARY KEY,
        value INTEGER NOT NULL
    );

    -- A message to its Salesforce conversation, entry and work item. The
    -- identifiers are indexed in the clear; the parties are in the sealed value.
    CREATE TABLE correlations (
        message_sid              TEXT PRIMARY KEY,
        conversation_identifier TEXT,
        work_item_id            TEXT,
        touched_at              INTEGER NOT NULL,
        position                INTEGER NOT NULL,
        expires_at              INTEGER NOT NULL,
        value                   TEXT NOT NULL
    );
    CREATE INDEX correlations_conversation ON correlations (conversation_identifier);
    CREATE INDEX correlations_work_item ON correlations (work_item_id);
    CREATE INDEX correlations_expiry ON correlations (expires_at);
    CREATE TABLE work_items (
        work_item_id  TEXT PRIMARY KEY,
        agent_work_id TEXT,
        expires_at    INTEGER NOT NULL
    );

    -- Interactions and replies already carried out, so a retry sends only
    -- what is missing.
    CREATE TABLE markers (
        key        TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
    );
    CREATE INDEX markers_expiry ON markers (expires_at);

    -- Each agent's message threads, and receipts that arrived before their
    -- message did.
    CREATE TABLE threads (
        stream_key TEXT NOT NULL,
        sid        TEXT NOT NULL,
        position   INTEGER NOT NULL,
        first_seen INTEGER NOT NULL,
        value      TEXT NOT NULL,
        PRIMARY KEY (stream_key, sid)
    );
    CREATE TABLE pending_statuses (
        stream_key TEXT NOT NULL,
        sid        TEXT NOT NULL,
        value      TEXT NOT NULL,
        PRIMARY KEY (stream_key, sid)
    );

    -- Opt-out state per account, sender and recipient. The key is a hash, so
    -- no number is stored in the clear.
    CREATE TABLE opt_outs (
        key_hash   TEXT PRIMARY KEY,
        opted_out  INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
    );

    -- The uploads this connector stored itself, by the hash of their public link.
    CREATE TABLE uploads (
        key        TEXT PRIMARY KEY,
        file_path  TEXT NOT NULL,
        value      TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
    );
`, `
    -- Salesforce Voice Calls still marked active, by the agent (a hash of the
    -- account and identity) rather than the session: a tab closed mid-call
    -- loses its tab-scoped session, and the agent's next registered tab must
    -- still be able to close what it left open. The tenant is not secret.
    CREATE TABLE active_voice_calls (
        voice_call_id TEXT PRIMARY KEY,
        agent_key     TEXT NOT NULL,
        session_key   TEXT NOT NULL,
        tenant        TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL
    );
    CREATE INDEX active_voice_calls_agent ON active_voice_calls (agent_key);
`, `
    -- Durable provider callback routes, keyed by account and agent identity
    -- rather than by an expiring browser session. The sealed value carries the
    -- latest tenant credential so a signed callback can still be verified and
    -- stored after logout, expiry or a restart.
    ALTER TABLE sessions ADD COLUMN agent_key TEXT;
    ALTER TABLE sessions ADD COLUMN event_stream_key TEXT;
    CREATE INDEX sessions_agent ON sessions (agent_key, expires_at);

    CREATE TABLE callback_routes (
        agent_key   TEXT PRIMARY KEY,
        account_sid TEXT NOT NULL,
        identity    TEXT NOT NULL,
        webhook_key TEXT NOT NULL UNIQUE,
        stream_key  TEXT NOT NULL UNIQUE,
        value       TEXT NOT NULL,
        updated_at  INTEGER NOT NULL,
        expires_at  INTEGER NOT NULL
    );
    CREATE INDEX callback_routes_expiry ON callback_routes (expires_at);

    -- A failed job is kept for inspection and explicit replay. Its error is
    -- sealed and only its code/status are returned by operator APIs.
    ALTER TABLE jobs ADD COLUMN error_value TEXT;
    ALTER TABLE jobs ADD COLUMN failed_at INTEGER;
    CREATE INDEX jobs_failed ON jobs (state, failed_at);

    -- Maps an RTC text message ID to its thread message so delivery/read
    -- receipts can update the same conversation entry.
    CREATE TABLE rtc_messages (
        ref_hash   TEXT PRIMARY KEY,
        stream_key TEXT NOT NULL,
        sid        TEXT NOT NULL,
        direction  TEXT NOT NULL,
        expires_at INTEGER NOT NULL
    );
    CREATE INDEX rtc_messages_expiry ON rtc_messages (expires_at);
`, `
    -- Durable links between Salesforce Voice Calls and VoiceML calls/recordings.
    CREATE TABLE call_links (
        link_key      TEXT PRIMARY KEY,
        agent_key     TEXT NOT NULL,
        voice_call_id TEXT NOT NULL,
        tenant        TEXT NOT NULL,
        call_sid      TEXT,
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL
    );
    CREATE INDEX call_links_call ON call_links (call_sid, agent_key);
    CREATE INDEX call_links_expiry ON call_links (expires_at);

    -- One durable job per recording, so duplicate or stale callbacks cannot
    -- reset retries or overwrite a newer recording.
    CREATE TABLE recording_jobs (
        recording_sid TEXT PRIMARY KEY,
        agent_key     TEXT NOT NULL,
        call_sid      TEXT NOT NULL,
        voice_call_id TEXT,
        tenant        TEXT,
        duration      REAL,
        recorded_at   INTEGER NOT NULL,
        synced        INTEGER NOT NULL DEFAULT 0,
        attempts      INTEGER NOT NULL DEFAULT 0,
        next_at       INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL
    );
    CREATE INDEX recording_jobs_call ON recording_jobs (call_sid, agent_key);
    CREATE INDEX recording_jobs_due ON recording_jobs (synced, next_at);
    -- event_key is a hash of the Salesforce replay/entry ID. job_id links the
    -- prepared reply to its durable forwarding job for revocation/replay.
    CREATE TABLE outbound_replies (
        event_key   TEXT PRIMARY KEY,
        job_id      TEXT NOT NULL,
        agent_key   TEXT NOT NULL,
        value       TEXT NOT NULL,
        created     TEXT,
        created_at  INTEGER NOT NULL,
        expires_at  INTEGER NOT NULL
    );
    CREATE INDEX outbound_replies_agent ON outbound_replies (agent_key, expires_at);
    CREATE INDEX outbound_replies_expiry ON outbound_replies (expires_at);
`, `
    -- Bound retained message history and pending receipts by time.
    ALTER TABLE threads ADD COLUMN updated_at INTEGER;
    UPDATE threads SET updated_at = first_seen WHERE updated_at IS NULL;
    CREATE INDEX threads_updated ON threads (updated_at);
    CREATE INDEX threads_recent ON threads (stream_key, position);
    ALTER TABLE pending_statuses ADD COLUMN updated_at INTEGER;
    UPDATE pending_statuses SET updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE updated_at IS NULL;
    CREATE INDEX pending_statuses_updated ON pending_statuses (updated_at);
`, `
    -- Replay progress is per browser session, not per agent route.
    ALTER TABLE sessions ADD COLUMN delivered_seq INTEGER;
`, `
    -- A Device handoff or far-end transfer can replace the provider Call SID.
    -- Keep prior SIDs as aliases of the same Voice Call so late recording and
    -- transcription callbacks remain correlated after repeated changes.
    CREATE TABLE call_sid_aliases (
        agent_key           TEXT NOT NULL,
        call_sid            TEXT NOT NULL,
        link_key            TEXT NOT NULL,
        registration_sequence INTEGER NOT NULL,
        vendor_call_key     TEXT,
        created_at          INTEGER NOT NULL,
        expires_at          INTEGER NOT NULL,
        PRIMARY KEY (agent_key, call_sid)
    );
    CREATE INDEX call_sid_aliases_link ON call_sid_aliases (link_key);
    CREATE INDEX call_sid_aliases_sequence ON call_sid_aliases (link_key, registration_sequence);
    CREATE INDEX call_sid_aliases_expiry ON call_sid_aliases (expires_at);
    ALTER TABLE call_links ADD COLUMN registration_sequence INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE call_links ADD COLUMN vendor_call_key TEXT;
`];

// A sealed value is a version, a fresh 96-bit IV, and AES-256-GCM over JSON.
// The tag covers both, so a value cannot be read or altered without the key.
function sealValue(key, value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(value), 'utf8')), cipher.final(), cipher.getAuthTag()]);
    return `v1.${iv.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

function openValue(key, sealed) {
    const [version, iv, data] = String(sealed).split('.');
    if (version !== 'v1' || !iv || !data) {
        throw new Error('unrecognised format');
    }
    const buffer = Buffer.from(data, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(buffer.subarray(buffer.length - 16));
    return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(0, -16)), decipher.final()]).toString('utf8'));
}

function migrate(database) {
    database.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const stored = database.prepare('SELECT version FROM schema_version').get();
    const version = stored?.version ?? 0;
    if (version > MIGRATIONS.length) {
        throw new Error(`the state database was written by a newer connector (schema ${version}, this connector understands ${MIGRATIONS.length})`);
    }
    database.exec('BEGIN IMMEDIATE');
    try {
        for (let index = version; index < MIGRATIONS.length; index += 1) {
            database.exec(MIGRATIONS[index]);
        }
        if (stored) {
            database.prepare('UPDATE schema_version SET version = ?').run(MIGRATIONS.length);
        } else {
            database.prepare('INSERT INTO schema_version (version) VALUES (?)').run(MIGRATIONS.length);
        }
        database.exec('COMMIT');
    } catch (error) {
        try {
            database.exec('ROLLBACK');
        } catch {
            // There is nothing left to roll back.
        }
        throw error;
    }
}

// A key other than the one that sealed the database would make every stored
// value fail at use time. Refuse at startup instead, and say why.
function verifyKey(database, key) {
    for (const table of ['sessions', 'grants', 'events', 'jobs', 'correlations', 'threads', 'pending_statuses', 'uploads', 'callback_routes', 'outbound_replies']) {
        const row = database.prepare(`SELECT value FROM ${table} LIMIT 1`).get();
        if (!row) {
            continue;
        }
        try {
            openValue(key, row.value);
        } catch {
            throw new Error('STATE_ENCRYPTION_KEY is not the key that sealed the state database. Restore the previous key, or move the state file aside to start empty (every agent then signs in again, and what was stored is lost)');
        }
        return;
    }
}

// One connection to the connector's state. Every statement and every
// transaction runs on its own: work is queued and executed one unit at a time,
// so a transaction is never interleaved with another statement.
export class StateDatabase {
    #database;
    #filePath;
    #key;
    #now;
    #statements = new Map();
    #tail = Promise.resolve();
    #context = new AsyncLocalStorage();
    #closed = false;

    constructor({ database, filePath, key, now = () => Date.now() } = {}) {
        this.#database = database;
        this.#filePath = filePath;
        this.#key = key;
        this.#now = now;
    }

    get filePath() {
        return this.#filePath;
    }

    seal(value) {
        return sealValue(this.#key, value);
    }

    open(sealed) {
        try {
            return openValue(this.#key, sealed);
        } catch {
            throw new Error('A stored value could not be opened. STATE_ENCRYPTION_KEY has changed, or the state database is damaged.');
        }
    }

    // Resolves to { changes }, the number of rows the statement wrote.
    run(sql, ...params) {
        return this.#schedule('run', sql, params);
    }

    // Resolves to the first row, or undefined when the statement returns none.
    get(sql, ...params) {
        return this.#schedule('get', sql, params);
    }

    all(sql, ...params) {
        return this.#schedule('all', sql, params);
    }

    // Runs the body as one unit: either every statement it issues is committed,
    // or none is. Statements issued anywhere inside the body belong to the
    // transaction, so the body need not pass a handle around. It must await its
    // own statements and nothing slow: the database serves nobody else meanwhile.
    transaction(body) {
        const outer = this.#context.getStore();
        // Work opened inside another transaction joins it.
        if (outer?.active) {
            return Promise.resolve().then(body);
        }
        if (this.#closed) {
            return Promise.reject(new Error('The state database is closed'));
        }
        return this.#exclusive(() => {
            const scope = { active: true };
            return this.#context.run(scope, async () => {
                this.#database.exec('BEGIN IMMEDIATE');
                try {
                    const result = await body();
                    this.#database.exec('COMMIT');
                    return result;
                } catch (error) {
                    try {
                        this.#database.exec('ROLLBACK');
                    } catch {
                        // The connection may already have given up on the transaction.
                    }
                    throw error;
                } finally {
                    // Nothing issued after this point may bypass the queue.
                    scope.active = false;
                }
            });
        });
    }

    // Runs the callback outside any transaction that surrounds the caller, for
    // work that must not join it.
    detached(callback) {
        return this.#context.run(undefined, callback);
    }

    // Returns the next value of a named counter.
    async counter(name) {
        await this.run('INSERT INTO counters (name, value) VALUES (?, 0) ON CONFLICT (name) DO NOTHING', name);
        const row = await this.get('UPDATE counters SET value = value + 1 WHERE name = ? RETURNING value', name);
        return row.value;
    }

    // Removes a session with everything scoped to it. Grants are left to expire
    // on their own: a carrier may still be fetching media it was already given.
    async forgetSession(sessionKey) {
        // Move legacy session-keyed inbound work to the durable agent before
        // deleting the session. Otherwise expiry strands the job without a
        // route even when the agent can sign in again.
        const session = await this.get('SELECT agent_key, account_sid, value FROM sessions WHERE key = ?', sessionKey);
        let agentKey = session?.agent_key;
        if (!agentKey && session) {
            try {
                const value = this.open(session.value);
                agentKey = agentKeyFrom(value.accountSid, value.identity);
            } catch {
                // A legacy row may not be sealed; there is no reliable agent to rekey to.
            }
        }
        if (agentKey) {
            await this.run("UPDATE jobs SET order_key = ? WHERE order_key = ? AND kind = 'inbound'", agentKey, sessionKey);
        }
        // Legacy sessions kept their event log on the session row. Durable
        // agent routes share that log across sessions, so only session-only
        // rows are removed here; route streams are swept by their own expiry.
        const stream = '(SELECT stream_key FROM sessions WHERE key = ? AND event_stream_key IS NULL)';
        for (const table of ['events', 'event_streams', 'threads', 'pending_statuses']) {
            await this.run(`DELETE FROM ${table} WHERE stream_key = ${stream}`, sessionKey);
        }
        await this.run('DELETE FROM session_owned WHERE session_key = ?', sessionKey);
        await this.run('DELETE FROM sessions WHERE key = ?', sessionKey);
    }

    // Deletes what has expired. Reads already ignore expired rows, so nothing
    // depends on when this runs; it only keeps the file small.
    // `threadRetentionMs` deletes messages not handled for that long.
    async sweep(now = this.#now(), { threadRetentionMs = null } = {}) {
        const counts = {};
        await this.transaction(async () => {
            const expired = await this.all('SELECT key FROM sessions WHERE expires_at <= ?', now);
            for (const { key } of expired) {
                await this.forgetSession(key);
            }
            counts.sessions = expired.length;
            // Threads and their pending receipts are deleted with an expired
            // durable route. ConversationStore hashes the route stream key
            // again when it keys those rows.
            const expiredRoutes = await this.all('SELECT stream_key FROM callback_routes WHERE expires_at <= ?', now);
            counts.threads = 0;
            counts.pendingStatuses = 0;
            for (const { stream_key: streamKey } of expiredRoutes) {
                const threadKey = createHash('sha256').update(streamKey).digest('hex');
                counts.threads += (await this.run('DELETE FROM threads WHERE stream_key = ?', threadKey)).changes;
                counts.pendingStatuses += (await this.run('DELETE FROM pending_statuses WHERE stream_key = ?', threadKey)).changes;
                await this.run('DELETE FROM rtc_messages WHERE stream_key = ?', threadKey);
            }
            counts.callbackRoutes = (await this.run('DELETE FROM callback_routes WHERE expires_at <= ?', now)).changes;
            if (threadRetentionMs > 0) {
                const cutoff = now - threadRetentionMs;
                // A pending receipt for a deleted thread must not be applied to
                // a later message with the same SID.
                await this.run('DELETE FROM pending_statuses WHERE (stream_key, sid) IN (SELECT stream_key, sid FROM threads WHERE COALESCE(updated_at, first_seen) <= ?)', cutoff);
                counts.threads += (await this.run('DELETE FROM threads WHERE COALESCE(updated_at, first_seen) <= ?', cutoff)).changes;
                counts.pendingStatuses += (await this.run('DELETE FROM pending_statuses WHERE updated_at <= ?', cutoff)).changes;
            }
            const orphans = await this.all(
                `SELECT stream_key FROM event_streams
                 WHERE stream_key NOT IN (SELECT stream_key FROM sessions WHERE event_stream_key IS NULL)
                   AND stream_key NOT IN (SELECT event_stream_key FROM sessions WHERE event_stream_key IS NOT NULL)
                   AND stream_key NOT IN (SELECT stream_key FROM callback_routes)`,
            );
            for (const { stream_key } of orphans) {
                await this.run('DELETE FROM events WHERE stream_key = ?', stream_key);
                await this.run('DELETE FROM event_streams WHERE stream_key = ?', stream_key);
            }
            counts.streams = orphans.length;
            counts.grants = (await this.run('DELETE FROM grants WHERE expires_at <= ?', now)).changes;
            counts.correlations = (await this.run('DELETE FROM correlations WHERE expires_at <= ?', now)).changes;
            counts.workItems = (await this.run('DELETE FROM work_items WHERE expires_at <= ?', now)).changes;
            counts.markers = (await this.run('DELETE FROM markers WHERE expires_at <= ?', now)).changes;
            counts.jobs = (await this.run('DELETE FROM jobs WHERE expires_at <= ?', now)).changes;
            counts.optOuts = (await this.run('DELETE FROM opt_outs WHERE expires_at <= ?', now)).changes;
            counts.uploads = (await this.run('DELETE FROM uploads WHERE expires_at <= ?', now)).changes;
            counts.rtcMessages = (await this.run('DELETE FROM rtc_messages WHERE expires_at <= ?', now)).changes;
            counts.activeVoiceCalls = (await this.run('DELETE FROM active_voice_calls WHERE expires_at <= ?', now)).changes;
            counts.callLinks = (await this.run('DELETE FROM call_links WHERE expires_at <= ?', now)).changes;
            counts.callSidAliases = (await this.run('DELETE FROM call_sid_aliases WHERE expires_at <= ? OR link_key NOT IN (SELECT link_key FROM call_links)', now)).changes;
            counts.recordingJobs = (await this.run('DELETE FROM recording_jobs WHERE expires_at <= ?', now)).changes;
            counts.outboundReplies = (await this.run('DELETE FROM outbound_replies WHERE expires_at <= ?', now)).changes;
        });
        return counts;
    }

    async close() {
        // Statements already queued still run.
        await this.#tail;
        if (this.#closed) {
            return;
        }
        this.#closed = true;
        this.#statements.clear();
        this.#database.close();
    }

    #statement(sql) {
        let statement = this.#statements.get(sql);
        if (!statement) {
            statement = this.#database.prepare(sql);
            this.#statements.set(sql, statement);
        }
        return statement;
    }

    #schedule(method, sql, params) {
        if (this.#closed) {
            return Promise.reject(new Error('The state database is closed'));
        }
        const scope = this.#context.getStore();
        const execute = () => {
            const result = this.#statement(sql)[method](...params);
            return method === 'run' ? { changes: Number(result.changes) } : result;
        };
        // A statement issued inside a transaction belongs to it.
        if (scope?.active) {
            return Promise.resolve().then(execute);
        }
        return this.#exclusive(execute);
    }

    // Holds the queue for one unit of work, whatever its outcome.
    #exclusive(unit) {
        const result = this.#tail.then(unit, unit);
        this.#tail = result.then(() => undefined, () => undefined);
        return result;
    }
}

// Opens the connector's state, creating the database and applying the schema
// when they are missing. A committed write is on disk before it is reported:
// in write-ahead logging with synchronous FULL, every commit is flushed.
export async function openState({ filePath, encryptionKey, now = () => Date.now() } = {}) {
    const key = parseEncryptionKey(encryptionKey);
    if (!key) {
        throw new Error('STATE_ENCRYPTION_KEY must be set: the state database seals everything it stores with it');
    }
    if (!filePath) {
        throw new Error('STATE_DATABASE_PATH must be set');
    }
    const memory = filePath === ':memory:';
    if (!memory) {
        await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    }
    const database = new DatabaseSync(filePath);
    if (!memory) {
        database.exec('PRAGMA busy_timeout = 5000');
        database.exec('PRAGMA journal_mode = WAL');
    }
    database.exec('PRAGMA synchronous = FULL');
    migrate(database);
    verifyKey(database, key);
    if (!memory) {
        // The database and its log hold sealed secrets; the directory is private too.
        await chmod(filePath, 0o600).catch(() => {});
    }
    return new StateDatabase({ database, filePath, key, now });
}
