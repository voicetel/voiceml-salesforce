// Correlations are needed for as long as a delivery receipt can still arrive
// for the message, which is minutes. A day covers a delayed carrier.
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_SEEN = 10000;

export class SfdcConversationStore {
    constructor({ now = () => Date.now() } = {}) {
        this.now = now;
        this.byMessageSid = new Map();
        this.byConversation = new Map();
        this.byWorkItem = new Map();
        this.seenEvents = new Map();
    }

    correlate(messageSid, correlation) {
        const value = { ...correlation, messageSid, touchedAt: this.now() };
        this.byMessageSid.set(messageSid, value);
        if (correlation.conversationIdentifier) {
            this.byConversation.set(correlation.conversationIdentifier, value);
        }
        if (correlation.workItemId) {
            this.byWorkItem.set(correlation.workItemId, value);
        }
        return value;
    }

    bySid(messageSid) {
        return this.byMessageSid.get(messageSid) || null;
    }

    byConversationId(conversationIdentifier) {
        return this.byConversation.get(conversationIdentifier) || null;
    }

    byWorkItemId(workItemId) {
        return this.byWorkItem.get(workItemId) || null;
    }

    seen(key) {
        return this.seenEvents.has(key);
    }

    markSeen(key) {
        if (!key || this.seenEvents.has(key)) {
            return false;
        }
        this.seenEvents.set(key, this.now());
        if (this.seenEvents.size > MAX_SEEN) {
            this.seenEvents.delete(this.seenEvents.keys().next().value);
        }
        return true;
    }

    // Drops correlations and seen markers not touched within maxAgeMs.
    prune({ maxAgeMs = DEFAULT_MAX_AGE_MS, now = this.now() } = {}) {
        const cutoff = now - maxAgeMs;
        let dropped = 0;
        for (const [key, seenAt] of this.seenEvents) {
            if (seenAt <= cutoff) {
                this.seenEvents.delete(key);
            }
        }
        for (const map of [this.byMessageSid, this.byConversation, this.byWorkItem]) {
            for (const [key, value] of map) {
                if (value.touchedAt <= cutoff) {
                    map.delete(key);
                    dropped += 1;
                }
            }
        }
        return dropped;
    }
}
