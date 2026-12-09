// Work older than this is no longer worth forwarding: correlations have
// expired too by then.
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_JOBS = 500;

// Work the connector owes to Salesforce, kept in the state database so it
// survives a restart. A job is identified by what it is for, so a duplicate
// delivery joins the job already recorded instead of adding a second one.
export class JobStore {
    constructor({ state, now = () => Date.now(), ttlMs = DEFAULT_TTL_MS, maxJobs = DEFAULT_MAX_JOBS } = {}) {
        if (!state) {
            throw new Error('JobStore needs the state database');
        }
        this.state = state;
        this.now = now;
        this.ttlMs = ttlMs;
        this.maxJobs = maxJobs;
    }

    // Records work once. `orderKey` groups jobs that must run one at a time,
    // oldest first. A parked job waits until releaseParked() queues it.
    async enqueue({ id, kind, orderKey = null, state = 'queued', value, runAt = this.now() }) {
        const time = this.now();
        return this.state.transaction(async () => {
            const pending = (await this.state.get('SELECT COUNT(*) AS count FROM jobs WHERE expires_at > ?', time)).count;
            if (pending >= this.maxJobs) {
                return { created: false, full: true };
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
        return (await this.state.run("UPDATE jobs SET state = 'queued' WHERE state = 'running'")).changes;
    }

    // The job to run next: the oldest due job whose ordering key is idle.
    // `active` holds the keys with a job running. Jobs that share a key keep
    // their order, so a key whose oldest job is still waiting for its retry
    // time waits for that job.
    async next(active) {
        const time = this.now();
        const rows = await this.state.all("SELECT id, kind, order_key, attempts, run_at, value FROM jobs WHERE state = 'queued' ORDER BY position");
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

    // Leaves the job queued for a later attempt. It keeps its place in order.
    async retry(id, attempts, runAt) {
        await this.state.run("UPDATE jobs SET state = 'queued', attempts = ?, run_at = ? WHERE id = ?", attempts, runAt, id);
    }

    async park(id) {
        await this.state.run("UPDATE jobs SET state = 'parked' WHERE id = ?", id);
    }

    // Queues every parked job and returns what it is for.
    async releaseParked() {
        const parked = await this.state.all("SELECT value FROM jobs WHERE state = 'parked' ORDER BY position");
        await this.state.run("UPDATE jobs SET state = 'queued', run_at = ? WHERE state = 'parked'", this.now());
        return parked.map((row) => this.state.open(row.value));
    }

    // Drops the work that was tied to one session. A Salesforce reply is not
    // tied to a session, so it outlives the one it would have been sent from.
    async drop(orderKey) {
        return (await this.state.run('DELETE FROM jobs WHERE order_key = ?', orderKey)).changes;
    }

    // Queued and running jobs: what is in flight. A parked job is waiting for
    // an agent, not for the connector.
    async pendingCount() {
        return (await this.state.get("SELECT COUNT(*) AS count FROM jobs WHERE state IN ('queued', 'running') AND expires_at > ?", this.now())).count;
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
