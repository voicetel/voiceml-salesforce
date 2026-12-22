// Work older than this is no longer worth forwarding: correlations have
// expired too by then.
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_JOBS = 500;
const DEFAULT_FAILED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Work the connector owes to Salesforce, kept in the state database so it
// survives a restart. A job is identified by what it is for, so a duplicate
// delivery joins the job already recorded instead of adding a second one.
export class JobStore {
    constructor({ state, now = () => Date.now(), ttlMs = DEFAULT_TTL_MS, failedTtlMs = DEFAULT_FAILED_TTL_MS, maxJobs = DEFAULT_MAX_JOBS } = {}) {
        if (!state) {
            throw new Error('JobStore needs the state database');
        }
        this.state = state;
        this.now = now;
        this.ttlMs = ttlMs;
        this.failedTtlMs = failedTtlMs;
        this.maxJobs = maxJobs;
    }

    // Records work once. `orderKey` groups jobs that must run one at a time,
    // oldest first. A parked job waits until releaseParked() queues it.
    async enqueue({ id, kind, orderKey = null, state = 'queued', value, runAt = this.now() }) {
        const time = this.now();
        return this.state.transaction(async () => {
            // An expired id must not prevent a genuinely new delivery from
            // being recorded. Live jobs still join by id and never reset retry
            // state when VoiceML or Salesforce delivers them again.
            await this.state.run('DELETE FROM jobs WHERE expires_at <= ?', time);
            const pending = (await this.state.get(
                "SELECT COUNT(*) AS count FROM jobs WHERE state IN ('queued', 'running', 'parked') AND expires_at > ?",
                time,
            )).count;
            if (pending >= this.maxJobs) {
                // Preserve the rejected work for an operator instead of dropping
                // it silently. It does not consume a live queue slot.
                const recorded = await this.state.run(
                    `INSERT INTO jobs (id, kind, order_key, state, value, attempts, run_at, created_at, expires_at, position, error_value, failed_at)
                     VALUES (?, ?, ?, 'failed', ?, 0, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
                    id,
                    kind,
                    orderKey,
                    this.state.seal(value),
                    runAt,
                    time,
                    time + this.failedTtlMs,
                    await this.state.counter('job'),
                    this.state.seal({ code: 'QUEUE_FULL', status: 503 }),
                    time,
                );
                return { created: recorded.changes === 1, full: true, failed: true };
            }
            const recorded = await this.state.run(
                `INSERT INTO jobs (id, kind, order_key, state, value, attempts, run_at, created_at, expires_at, position)
                 VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
                id,
                kind,
                orderKey,
                state,
                this.state.seal(value),
                runAt,
                time,
                time + this.ttlMs,
                await this.state.counter('job'),
            );
            return { created: recorded.changes === 1, full: false };
        });
    }

    // A process that stopped left its running jobs unfinished; they run again.
    async recover() {
        return (await this.state.run("UPDATE jobs SET state = 'queued', run_at = ? WHERE state = 'running' AND expires_at > ?", this.now(), this.now())).changes;
    }

    // The job to run next: the oldest due job whose ordering key is idle.
    // `active` holds the keys with a job running. Jobs that share a key keep
    // their order, so a key whose oldest job is still waiting for its retry
    // time waits for that job.
    async next(active) {
        const time = this.now();
        const rows = await this.state.all("SELECT id, kind, order_key, attempts, run_at, value FROM jobs WHERE state = 'queued' AND expires_at > ? ORDER BY position", time);
        const blocked = new Set();
        for (const row of rows) {
            const due = row.run_at <= time;
            if (row.order_key === null) {
                if (due) {
                    return this.#job(row);
                }
                continue;
            }
            if (!due || active.has(row.order_key) || blocked.has(row.order_key)) {
                blocked.add(row.order_key);
                continue;
            }
            return this.#job(row);
        }
        return null;
    }

    async running(id) {
        await this.state.run("UPDATE jobs SET state = 'running' WHERE id = ? AND state = 'queued'", id);
    }

    async done(id) {
        await this.state.run('DELETE FROM jobs WHERE id = ?', id);
    }

    async fail(id, attempts, error) {
        const time = this.now();
        const details = {
            code: typeof error?.code === 'string' ? error.code : 'JOB_FAILED',
            status: Number.isInteger(error?.status) ? error.status : null,
        };
        await this.state.run(
            "UPDATE jobs SET state = 'failed', attempts = ?, error_value = ?, failed_at = ?, expires_at = ? WHERE id = ?",
            attempts,
            this.state.seal(details),
            time,
            time + this.failedTtlMs,
            id,
        );
    }

    async failedCount() {
        return (await this.state.get("SELECT COUNT(*) AS count FROM jobs WHERE state = 'failed' AND expires_at > ?", this.now())).count;
    }

    async listFailed({ limit = 100 } = {}) {
        const rows = await this.state.all(
            "SELECT id, kind, order_key, attempts, created_at, failed_at, error_value FROM jobs WHERE state = 'failed' AND expires_at > ? ORDER BY failed_at DESC, position DESC LIMIT ?",
            this.now(),
            Math.max(1, Math.min(Number(limit) || 100, 500)),
        );
        return rows.map((row) => {
            const error = row.error_value ? this.state.open(row.error_value) : {};
            return {
                id: row.id,
                kind: row.kind,
                orderKey: row.order_key,
                attempts: row.attempts,
                createdAt: row.created_at,
                failedAt: row.failed_at,
                errorCode: error.code || 'JOB_FAILED',
                errorStatus: error.status ?? null,
            };
        });
    }

    // Replays only a terminal failed job. A second click races the state
    // transition and gets a conflict rather than queueing a duplicate.
    async replay(id) {
        const time = this.now();
        return this.state.transaction(async () => {
            const row = await this.state.get('SELECT state FROM jobs WHERE id = ? AND expires_at > ?', id, time);
            if (!row) {
                return 'missing';
            }
            if (row.state !== 'failed') {
                return 'conflict';
            }
            const changed = await this.state.run(
                "UPDATE jobs SET state = 'queued', attempts = 0, error_value = NULL, failed_at = NULL, run_at = ?, expires_at = ? WHERE id = ? AND state = 'failed'",
                time,
                time + this.ttlMs,
                id,
            );
            return changed.changes === 1 ? 'queued' : 'conflict';
        });
    }

    // Leaves the job queued for a later attempt. It keeps its place in order.
    async retry(id, attempts, runAt) {
        await this.state.run("UPDATE jobs SET state = 'queued', attempts = ?, run_at = ? WHERE id = ?", attempts, runAt, id);
    }

    async park(id) {
        await this.state.run("UPDATE jobs SET state = 'parked' WHERE id = ?", id);
    }

    // Queues every parked job and returns what it is for.
    async releaseParked() {
        const time = this.now();
        const parked = await this.state.all("SELECT value FROM jobs WHERE state = 'parked' AND expires_at > ? ORDER BY position", time);
        await this.state.run("UPDATE jobs SET state = 'queued', run_at = ? WHERE state = 'parked' AND expires_at > ?", time, time);
        return parked.map((row) => this.state.open(row.value));
    }

    // Drops the work that was tied to one session. A Salesforce reply is not
    // tied to a session, so it outlives the one it would have been sent from.
    // Moves unfinished work from one ordering key to another.
    async rekey(from, to) {
        if (!from || !to || from === to) {
            return 0;
        }
        return (await this.state.run('UPDATE jobs SET order_key = ? WHERE order_key = ?', to, from)).changes;
    }

    async drop(orderKey) {
        return (await this.state.run('DELETE FROM jobs WHERE order_key = ?', orderKey)).changes;
    }

    // Queued and running jobs: what is in flight. A parked job is waiting for
    // an agent, not for the connector.
    async pendingCount() {
        return (await this.state.get("SELECT COUNT(*) AS count FROM jobs WHERE state IN ('queued', 'running') AND expires_at > ?", this.now())).count;
    }

    async counts() {
        const time = this.now();
        const rows = await this.state.all('SELECT state, COUNT(*) AS count FROM jobs WHERE expires_at > ? GROUP BY state', time);
        return Object.fromEntries(rows.map((row) => [row.state, row.count]));
    }

    async count(state) {
        return (await this.state.get('SELECT COUNT(*) AS count FROM jobs WHERE state = ? AND expires_at > ?', state, this.now())).count;
    }

    // When the earliest queued job is due, or null when none is waiting.
    async nextRunAt() {
        const row = await this.state.get("SELECT MIN(run_at) AS run_at FROM jobs WHERE state = 'queued' AND expires_at > ?", this.now());
        return row?.run_at ?? null;
    }

    #job(row) {
        return { id: row.id, kind: row.kind, orderKey: row.order_key, attempts: row.attempts, event: this.state.open(row.value) };
    }
}
