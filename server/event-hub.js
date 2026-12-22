import { createHash } from 'node:crypto';

function eventId(event) {
    return createHash('sha256').update(JSON.stringify(event)).digest('hex');
}

function liveKeyOf(value) {
    if (value && typeof value === 'object') {
        value = value.eventStreamToken;
    }
    return createHash('sha256').update(value || '').digest('hex');
}

function streamKeyOf(value) {
    if (value && typeof value === 'object') {
        if (value.eventStreamKey) {
            return value.eventStreamKey;
        }
        value = value.eventStreamToken;
    }
    return createHash('sha256').update(value || '').digest('hex');
}

// The id of a delivered event is its number in the agent's log, which a
// reconnecting browser sends back as Last-Event-ID. Anything else is ignored.
function sequenceOf(lastEventId) {
    const text = String(lastEventId || '');
    return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

// Delivers VoiceML events to an agent over server-sent event streams and keeps
// each agent's events in the state database. Every browser session has its own
// durable cursor, so one tab cannot advance another tab's replay position.
export class EventHub {
    constructor({ state, heartbeatMs = 25000, maxEvents = 1000, now = () => Date.now() } = {}) {
        if (!state) {
            throw new Error('EventHub needs the state database');
        }
        this.state = state;
        this.heartbeatMs = heartbeatMs;
        this.maxEvents = maxEvents;
        this.now = now;
        // Live streams by the hash of their event-stream token.
        this.streams = new Map();
    }

    async register(session, res, isValid = async () => true, { lastEventId = null } = {}) {
        const liveKey = liveKeyOf(session);
        const streamKey = streamKeyOf(session);
        await this.#close(liveKey);
        res.status(200).set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        res.write(': connected\n\n');
        const stream = { res, heartbeat: null, sent: 0, persisted: 0, streamKey, liveKey, ready: false, pending: [] };
        // Buffer live events until the session cursor and backlog are known.
        this.streams.set(liveKey, stream);
        res.on('close', () => this.#close(liveKey));
        try {
            const own = await this.state.get('SELECT delivered_seq FROM sessions WHERE stream_key = ?', liveKey);
            const route = await this.state.get('SELECT last_seq, delivered_seq FROM event_streams WHERE stream_key = ?', streamKey);
            // A legacy session has no cursor row yet. Start at zero rather than
            // skipping events another tab may already have advanced past.
            const persisted = own ? (own.delivered_seq ?? 0) : (route?.delivered_seq ?? 0);
            stream.persisted = route ? Math.min(persisted, route.last_seq) : persisted;
            const requested = sequenceOf(lastEventId);
            const lastSeq = route?.last_seq ?? stream.persisted;
            const cursor = requested !== null && requested <= lastSeq ? requested : stream.persisted;
            if (own && own.delivered_seq === null) {
                await this.state.run('UPDATE sessions SET delivered_seq = ? WHERE stream_key = ? AND delivered_seq IS NULL', stream.persisted, liveKey);
            }
            const backlog = await this.state.all('SELECT seq, value FROM events WHERE stream_key = ? AND seq > ? ORDER BY seq', streamKey, cursor);
            if (this.streams.get(liveKey) !== stream) {
                return;
            }
            stream.sent = cursor;
            stream.ready = true;
            for (const row of backlog) {
                this.#send(liveKey, row.seq, this.state.open(row.value));
            }
            for (const pending of stream.pending.splice(0)) {
                this.#send(liveKey, pending.seq, pending.event);
            }
        } catch (error) {
            if (this.streams.get(liveKey) === stream) {
                await this.#close(liveKey);
            }
            throw error;
        }
        if (this.streams.get(liveKey) !== stream) {
            return;
        }
        stream.heartbeat = setInterval(() => {
            Promise.resolve()
                .then(isValid)
                .then((valid) => {
                    if (!valid) {
                        this.#close(liveKey).catch(() => {});
                    }
                }, () => this.#close(liveKey).catch(() => {}));
        }, this.heartbeatMs);
        stream.heartbeat.unref?.();
    }

    // Whether a browser holds the stream with this key open right now.
    hasLiveStream(streamKey) {
        return Boolean(streamKey) && this.streams.has(streamKey);
    }

    hasLiveSessionStream(session) {
        return this.streams.has(liveKeyOf(session));
    }

    closeStream(eventStreamToken) {
        return this.#close(liveKeyOf(eventStreamToken));
    }

    // Closes every tab reading the agent's durable route.
    async closeAgent(session) {
        const streamKey = streamKeyOf(session);
        await Promise.all([...this.streams.entries()]
            .filter(([, stream]) => stream.streamKey === streamKey)
            .map(([liveKey]) => this.#close(liveKey)));
    }

    async closeAll() {
        await Promise.all([...this.streams.keys()].map((liveKey) => this.#close(liveKey)));
    }

    // Closes only the session that is logging out.
    closeSession(session) {
        return this.#close(liveKeyOf(session));
    }

    // Keeps an event in the agent's log and returns its number, or null when
    // the same event is already there (a callback VoiceML retried).
    async record(session, event) {
        const streamKey = streamKeyOf(session);
        return this.state.transaction(async () => {
            await this.state.run('INSERT INTO event_streams (stream_key, last_seq, delivered_seq) VALUES (?, 0, 0) ON CONFLICT (stream_key) DO NOTHING', streamKey);
            const seq = (await this.state.get('UPDATE event_streams SET last_seq = last_seq + 1 WHERE stream_key = ? RETURNING last_seq', streamKey)).last_seq;
            const kept = await this.state.all(
                'INSERT INTO events (stream_key, seq, event_id, value, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (stream_key, event_id) DO NOTHING RETURNING seq',
                streamKey,
                seq,
                eventId(event),
                this.state.seal(event),
                this.now(),
            );
            if (kept.length === 0) {
                return null;
            }
            // Persist progress for every tab that already received earlier events.
            for (const live of this.#streamsOf(streamKey)) {
                if (live.sent > live.persisted) {
                    await this.#flush(live.liveKey, live);
                }
            }
            // Bounded: only the newest events are kept for each agent.
            const beyond = await this.state.get('SELECT seq FROM events WHERE stream_key = ? ORDER BY seq DESC LIMIT 1 OFFSET ?', streamKey, this.maxEvents);
            if (beyond) {
                await this.state.run('DELETE FROM events WHERE stream_key = ? AND seq <= ?', streamKey, beyond.seq);
            }
            return { seq, streamKey };
        });
    }

    // Writes an event to every connected stream that reads the agent's log.
    deliver(session, event, seq = null) {
        const streamKey = streamKeyOf(session);
        for (const [liveKey, stream] of this.streams) {
            if (stream.streamKey === streamKey) {
                this.#send(liveKey, seq, event);
            }
        }
    }

    // Writes a command to this session's own stream only.
    deliverToSession(session, event) {
        this.#send(liveKeyOf(session), null, event);
    }

    #streamsOf(streamKey) {
        return [...this.streams.values()].filter((stream) => stream.streamKey === streamKey);
    }

    async publish(session, event, { retain = true } = {}) {
        if (!retain) {
            this.deliver(session, event);
            return true;
        }
        const recorded = await this.record(session, event);
        if (!recorded) {
            return false;
        }
        this.deliver(session, event, recorded.seq);
        return true;
    }

    // Events kept for this session but not yet written to its stream.
    async pendingCount(session) {
        const liveKey = liveKeyOf(session);
        const streamKey = streamKeyOf(session);
        const own = await this.state.get('SELECT delivered_seq FROM sessions WHERE stream_key = ?', liveKey);
        const route = await this.state.get('SELECT last_seq, delivered_seq FROM event_streams WHERE stream_key = ?', streamKey);
        const persisted = own ? (own.delivered_seq ?? 0) : (route?.delivered_seq ?? 0);
        const bounded = route ? Math.min(persisted, route.last_seq) : persisted;
        const live = this.streams.get(liveKey);
        const cursor = Math.max(bounded, live?.sent ?? 0);
        const row = await this.state.get('SELECT COUNT(*) AS count FROM events WHERE stream_key = ? AND seq > ?', streamKey, cursor);
        return row?.count ?? 0;
    }

    #send(liveKey, seq, event) {
        const stream = this.streams.get(liveKey);
        if (!stream || stream.res.writableEnded || stream.res.destroyed) {
            return;
        }
        if (!stream.ready) {
            stream.pending.push({ seq, event });
            return;
        }
        // An event already written to this connection is not written again.
        if (seq !== null && seq <= stream.sent) {
            return;
        }
        // An event that is not kept in the log carries no id, so it does not
        // move the point a reconnecting browser resumes from.
        stream.res.write(`${seq === null ? '' : `id: ${seq}\n`}event: voiceml\ndata: ${JSON.stringify(event)}\n\n`);
        if (seq !== null) {
            stream.sent = seq;
        }
    }

    async #close(liveKey) {
        const stream = this.streams.get(liveKey);
        if (!stream) {
            return;
        }
        clearInterval(stream.heartbeat);
        this.streams.delete(liveKey);
        if (!stream.res.writableEnded) {
            stream.res.end();
        }
        await this.#flush(liveKey, stream);
    }

    async #flush(liveKey, stream) {
        if (!stream.ready || stream.sent <= stream.persisted) {
            return;
        }
        try {
            await this.state.run('UPDATE sessions SET delivered_seq = ? WHERE stream_key = ? AND (delivered_seq IS NULL OR delivered_seq < ?)', stream.sent, liveKey, stream.sent);
            await this.state.run('UPDATE event_streams SET delivered_seq = ? WHERE stream_key = ? AND delivered_seq < ?', stream.sent, stream.streamKey, stream.sent);
            stream.persisted = stream.sent;
        } catch {
            // The database is closing; the agent is sent these events again at worst.
        }
    }
}
