import { createHash } from 'node:crypto';

function eventId(event) {
    return createHash('sha256').update(JSON.stringify(event)).digest('hex');
}

export class EventHub {
    constructor({ heartbeatMs = 25000, maxSeenEvents = 10000 } = {}) {
        this.heartbeatMs = heartbeatMs;
        this.maxSeenEvents = maxSeenEvents;
        this.streams = new Map();
        this.pendingEvents = new Map();
        this.seenEvents = new Map();
    }

    register(session, res, isValid = () => true) {
        const streamToken = session.eventStreamToken;
        this.closeStream(streamToken);
        res.status(200).set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        res.write(': connected\n\n');
        for (const pending of this.pendingEvents.get(streamToken) || []) {
            this.#write(streamToken, res, pending.id, pending.event);
        }
        this.pendingEvents.delete(streamToken);
        const heartbeat = setInterval(() => {
            if (!isValid()) {
                this.closeStream(streamToken);
                return;
            }
            res.write(': heartbeat\n\n');
        }, this.heartbeatMs);
        heartbeat.unref?.();
        this.streams.set(streamToken, { res, heartbeat });
        res.on('close', () => this.closeStream(streamToken));
    }

    closeStream(streamToken) {
        const stream = this.streams.get(streamToken);
        if (!stream) {
            return;
        }
        clearInterval(stream.heartbeat);
        this.streams.delete(streamToken);
        if (!stream.res.writableEnded) {
            stream.res.end();
        }
    }

    closeAll() {
        for (const streamToken of [...this.streams.keys()]) {
            this.closeStream(streamToken);
        }
    }

    // Drops queued events for streams whose session no longer exists.
    prune(isAlive) {
        let dropped = 0;
        for (const streamToken of [...this.pendingEvents.keys()]) {
            if (!isAlive(streamToken)) {
                this.pendingEvents.delete(streamToken);
                dropped += 1;
            }
        }
        return dropped;
    }

    closeSession(session) {
        this.closeStream(session.eventStreamToken);
    }

    publish(session, event) {
        const id = `${session.eventStreamToken}:${eventId(event)}`;
        if (this.seenEvents.has(id)) {
            return false;
        }
        this.seenEvents.set(id, Date.now());
        if (this.seenEvents.size > this.maxSeenEvents) {
            this.seenEvents.delete(this.seenEvents.keys().next().value);
        }
        const stream = this.streams.get(session.eventStreamToken);
        if (stream && !stream.res.writableEnded) {
            this.#write(session.eventStreamToken, stream.res, id, event);
        } else {
            const pending = this.pendingEvents.get(session.eventStreamToken) || [];
            pending.push({ id, event });
            this.pendingEvents.set(session.eventStreamToken, pending.slice(-1000));
        }
        return true;
    }

    #write(streamToken, res, id, event) {
        res.write(`id: ${id}\nevent: voiceml\ndata: ${JSON.stringify(event)}\n\n`);
    }
}
