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

// Delivers VoiceML events to an agent over a server-sent event stream, and
// keeps each agent's events in the state database. An event is written to the
// log before it is delivered, so one that arrives while the agent is
// disconnected, or while the connector restarts, is delivered on reconnection.
export class EventHub {
    constructor({ state, heartbeatMs = 25000, maxEvents = 1000, now = () => Date.now() } = {}) {
        if (!state) {
            throw new Error('EventHub needs the state database');
        }
        this.state = state;
        this.heartbeatMs = heartbeatMs;
        this.maxEvents = maxEvents;
        this.now = now;
        // Live streams by the hash of their token: the response, its heartbeat,
        // and how far along the log the agent has been read.
        this.streams = new Map();
    }

    // `isValid` is checked on every heartbeat; the stream ends once it is not.
    // A browser reconnecting after a dropped connection sends the number of
    // the last event it received, and gets exactly what came after it.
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
        const stream = { res, heartbeat: null, sent: 0, persisted: 0, streamKey };
        // Registered before anything is awaited, so an event that arrives now is
        // written to the stream rather than left for the backlog below.
        this.streams.set(liveKey, stream);
        res.on('close', () => this.#close(liveKey));
        try {
            const progress = await this.state.get('SELECT delivered_seq FROM event_streams WHERE stream_key = ?', streamKey);
            stream.persisted = progress?.delivered_seq ?? 0;
            // A fresh connection gets what was never delivered; a reconnect
            // gets what came after the last event it received.
            const cursor = sequenceOf(lastEventId) ?? stream.persisted;
            const backlog = await this.state.all('SELECT seq, value FROM events WHERE stream_key = ? AND seq > ? ORDER BY seq', streamKey, cursor);
            for (const row of backlog) {
                this.#send(liveKey, row.seq, this.state.open(row.value));
            }
        } catch (error) {
            await this.#close(liveKey);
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

    // Whether a browser holds the stream with this key open right now. An open
    // stream means the tab that owns the session is still alive.
    hasLiveStream(streamKey) {
        return Boolean(streamKey) && this.streams.has(streamKey);
    }

    hasLiveSessionStream(session) {
        return this.streams.has(liveKeyOf(session));
    }

    // Ends the agent's stream and records how far along the log it was read.
    closeStream(eventStreamToken) {
        return this.#close(liveKeyOf(eventStreamToken));
    }

    closeAgent(session) {
        return this.#close(liveKeyOf(session));
    }

    // Resolves once every stream has recorded how far its agent had been read.
    async closeAll() {
        await Promise.all([...this.streams.keys()].map((streamKey) => this.#close(streamKey)));
    }

    closeSession(session) {
        return this.closeAgent(session);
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
            // An event already written to the stream is never sent again from the log.
            const live = this.streams.get(liveKeyOf(session));
            if (live && live.sent > live.persisted) {
                await this.#flush(liveKeyOf(session), live);
            }
            // Bounded: only the newest events are kept for each agent.
            const beyond = await this.state.get('SELECT seq FROM events WHERE stream_key = ? ORDER BY seq DESC LIMIT 1 OFFSET ?', streamKey, this.maxEvents);
            if (beyond) {
                await this.state.run('DELETE FROM events WHERE stream_key = ? AND seq <= ?', streamKey, beyond.seq);
            }
            return { seq, streamKey };
        });
    }

    // Writes an event to the agent's stream if it is connected. `seq` is the
    // event's number in the log, or null for one that is not kept there.
    deliver(session, event, seq = null) {
        this.#send(liveKeyOf(session), seq, event);
    }

    // Keeps the event in the agent's log, delivers it, and reports whether it
    // was new. An event that is not retained (an interim transcript, of no use
    // once the moment has passed) is only delivered while the agent is connected.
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

    // Events kept for the agent but not yet written to its stream.
    async pendingCount(session) {
        const streamKey = streamKeyOf(session);
        const progress = await this.state.get('SELECT delivered_seq FROM event_streams WHERE stream_key = ?', streamKey);
        // What a live stream has been read up to is only recorded when it closes.
        const cursor = Math.max(progress?.delivered_seq ?? 0, this.streams.get(liveKeyOf(session))?.sent ?? 0);
        const row = await this.state.get('SELECT COUNT(*) AS count FROM events WHERE stream_key = ? AND seq > ?', streamKey, cursor);
        return row?.count ?? 0;
    }

    #send(streamKey, seq, event) {
        const stream = this.streams.get(streamKey);
        if (!stream || stream.res.writableEnded || stream.res.destroyed) {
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

    async #close(streamKey) {
        const stream = this.streams.get(streamKey);
        if (!stream) {
            return;
        }
        clearInterval(stream.heartbeat);
        this.streams.delete(streamKey);
        if (!stream.res.writableEnded) {
            stream.res.end();
        }
        await this.#flush(stream.streamKey, stream);
    }

    async #flush(streamKey, stream) {
        if (stream.sent <= stream.persisted) {
            return;
        }
        try {
            await this.state.run('UPDATE event_streams SET delivered_seq = ? WHERE stream_key = ? AND delivered_seq < ?', stream.sent, streamKey, stream.sent);
            stream.persisted = stream.sent;
        } catch {
            // The database is closing; the agent is sent these events again at worst.
        }
    }
}
