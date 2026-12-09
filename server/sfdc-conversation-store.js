// Correlations are needed for as long as a delivery receipt can still arrive
// for the message, which is minutes. A day covers a delayed carrier.
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Maps a message to what Salesforce made of it: the conversation, the entry,
// the work item and, once created, its AgentWork. Kept in the state database,
// so a receipt that arrives after a connector restart can still be acknowledged.
export class SfdcConversationStore {
    constructor({ state, now = () => Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
        if (!state) {
            throw new Error('SfdcConversationStore needs the state database');
        }
        this.state = state;
        this.now = now;
        this.maxAgeMs = maxAgeMs;
    }

    // Records the correlation, or refreshes it when the message is seen again.
    async correlate(messageSid, correlation) {
        const time = this.now();
        const value = { ...correlation, messageSid, touchedAt: time };
        await this.state.transaction(async () => {
            await this.state.run(
                `INSERT INTO correlations (message_sid, conversation_identifier, work_item_id, touched_at, position, expires_at, value)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (message_sid) DO UPDATE SET
                    conversation_identifier = EXCLUDED.conversation_identifier,
                    work_item_id = EXCLUDED.work_item_id,
                    touched_at = EXCLUDED.touched_at,
                    position = EXCLUDED.position,
                    expires_at = EXCLUDED.expires_at,
                    value = EXCLUDED.value`,
                messageSid,
                correlation.conversationIdentifier || null,
                correlation.workItemId || null,
                time,
                await this.state.counter('correlation'),
                time + this.maxAgeMs,
                this.state.seal(value),
            );
        });
        return value;
    }

    async bySid(messageSid) {
        return this.#one('SELECT value FROM correlations WHERE message_sid = ? AND expires_at > ?', messageSid);
    }

    // The message handled most recently in that conversation, or for that work item.
    async byConversationId(conversationIdentifier) {
        return this.#one('SELECT value FROM correlations WHERE conversation_identifier = ? AND expires_at > ? ORDER BY position DESC', conversationIdentifier);
    }

    async byWorkItemId(workItemId) {
        return this.#one('SELECT value FROM correlations WHERE work_item_id = ? AND expires_at > ? ORDER BY position DESC', workItemId);
    }

    // True once an interaction or reply has been carried out. A retry after a
    // partial failure then sends only what is missing.
    async seen(marker) {
        return Boolean(await this.state.get('SELECT 1 FROM markers WHERE key = ? AND expires_at > ?', marker, this.now()));
    }

    // Marks it, and reports whether this call was the first to.
    async markSeen(marker) {
        if (!marker) {
            return false;
        }
        const recorded = await this.state.run('INSERT INTO markers (key, expires_at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', marker, this.now() + this.maxAgeMs);
        return recorded.changes === 1;
    }

    // AgentWork is created once per work item. The first caller to claim the
    // item creates it; the claim is kept until the correlation expires.
    async claimWorkItem(workItemId) {
        return this.state.transaction(async () => {
            await this.state.run('DELETE FROM work_items WHERE work_item_id = ? AND expires_at <= ?', workItemId, this.now());
            const claimed = await this.state.run('INSERT INTO work_items (work_item_id, agent_work_id, expires_at) VALUES (?, NULL, ?) ON CONFLICT (work_item_id) DO NOTHING', workItemId, this.now() + this.maxAgeMs);
            return claimed.changes === 1;
        });
    }

    async setAgentWorkId(workItemId, agentWorkId) {
        await this.state.run('UPDATE work_items SET agent_work_id = ? WHERE work_item_id = ?', agentWorkId || null, workItemId);
    }

    // Gives the next attempt the chance to create the work item again.
    async releaseWorkItem(workItemId) {
        await this.state.run('DELETE FROM work_items WHERE work_item_id = ?', workItemId);
    }

    // Forgets correlations, markers and claims that have expired. Reads already
    // ignore them, so nothing depends on when this runs.
    async prune() {
        let dropped = (await this.state.run('DELETE FROM correlations WHERE expires_at <= ?', this.now())).changes;
        dropped += (await this.state.run('DELETE FROM markers WHERE expires_at <= ?', this.now())).changes;
        dropped += (await this.state.run('DELETE FROM work_items WHERE expires_at <= ?', this.now())).changes;
        return dropped;
    }

    async #one(sql, ...params) {
        const row = await this.state.get(sql, ...params, this.now());
        return row ? this.state.open(row.value) : null;
    }
}
