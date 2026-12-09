import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventHub } from '../server/event-hub.js';
import { SessionStore } from '../server/session-store.js';
import { sessionCredentials, testState } from './helpers.js';

function response() {
    const res = {
        write: vi.fn(),
        on: vi.fn(),
        flushHeaders: vi.fn(),
        writableEnded: false,
    };
    res.end = vi.fn(() => { res.writableEnded = true; });
    res.status = vi.fn(() => res);
    res.set = vi.fn(() => res);
    return res;
}

const frame = (seq, event) => `id: ${seq}\nevent: voiceml\ndata: ${JSON.stringify(event)}\n\n`;
const delivered = (res) => res.write.mock.calls.map(([value]) => value).filter((value) => value.includes('data:'));

describe('VoiceML event hub', () => {
    let state;
    beforeEach(async () => {
        state = await testState();
    });
    afterEach(async () => {
        await state.close();
    });

    it('delivers each event once and closes cleanly', async () => {
        const hub = new EventHub({ state, heartbeatMs: 1000 });
        const session = { eventStreamToken: 'stream-token' };
        const res = response();
        await hub.register(session, res);
        expect(res.write).toHaveBeenCalledWith(': connected\n\n');
        const event = { type: 'recording', recordingSid: 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
        expect(await hub.publish(session, event)).toBe(true);
        // The same event again is a callback VoiceML retried.
        expect(await hub.publish(session, event)).toBe(false);
        expect(delivered(res)).toEqual([frame(1, event)]);
        await hub.closeSession(session);
        expect(res.end).toHaveBeenCalledOnce();
        expect(hub.streams.size).toBe(0);
    });

    it('keeps events that arrive while the agent is disconnected, and delivers them on return', async () => {
        const hub = new EventHub({ state });
        const session = { eventStreamToken: 'stream-token' };
        await hub.publish(session, { type: 'recording', recordingSid: 'RE1' });
        expect(await hub.pendingCount(session)).toBe(1);
        const res = response();
        await hub.register(session, res);
        expect(delivered(res)).toEqual([frame(1, { type: 'recording', recordingSid: 'RE1' })]);
        expect(await hub.pendingCount(session)).toBe(0);
        // Delivered once: a second fresh connection has nothing left to receive.
        const again = response();
        await hub.register(session, again);
        expect(delivered(again)).toEqual([]);
    });

    it('resumes a reconnecting browser after the last event it received', async () => {
        const hub = new EventHub({ state });
        const session = { eventStreamToken: 'stream-token' };
        const first = { type: 'recording', recordingSid: 'RE1' };
        const second = { type: 'recording', recordingSid: 'RE2' };
        const third = { type: 'recording', recordingSid: 'RE3' };
        await hub.publish(session, first);
        await hub.publish(session, second);
        const res = response();
        await hub.register(session, res, undefined, { lastEventId: '1' });
        expect(delivered(res)).toEqual([frame(2, second)]);
        await hub.publish(session, third);
        const again = response();
        await hub.register(session, again, undefined, { lastEventId: '2' });
        expect(delivered(again)).toEqual([frame(3, third)]);
        // An id that is not one of this log's is ignored: the agent gets what was never delivered.
        const strange = response();
        await hub.register(session, strange, undefined, { lastEventId: 'stream-token:0123abc' });
        expect(delivered(strange)).toEqual([]);
    });

    it('replays what the agent never received after a restart', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-event-state-'));
        const filePath = path.join(directory, 'state.sqlite');
        try {
            const before = new EventHub({ state: await testState(filePath) });
            const session = { eventStreamToken: 'stream-token' };
            const connected = response();
            await before.register(session, connected);
            const spoken = { type: 'transcription', text: 'final one', final: true };
            await before.publish(session, spoken);
            await before.closeSession(session);
            // The agent is gone when these arrive, and then the connector restarts.
            const recorded = { type: 'recording', recordingSid: 'RE2' };
            const answered = { type: 'transcription', text: 'final three', final: true };
            await before.publish(session, recorded);
            await before.publish(session, answered);
            await before.state.close();

            const after = new EventHub({ state: await testState(filePath) });
            // A page that reloaded sends no id; it is given exactly what it missed.
            const reloaded = response();
            await after.register(session, reloaded);
            expect(delivered(reloaded)).toEqual([frame(2, recorded), frame(3, answered)]);
            // A browser that reconnected sends the id of the last event it has.
            const reconnected = response();
            await after.register(session, reconnected, undefined, { lastEventId: '2' });
            expect(delivered(reconnected)).toEqual([frame(3, answered)]);
            await after.state.close();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('delivers an interim transcript live and keeps it out of the log', async () => {
        const hub = new EventHub({ state });
        const session = { eventStreamToken: 'stream-token' };
        const res = response();
        await hub.register(session, res);
        const partial = { type: 'transcription', text: 'hel', final: false };
        await hub.publish(session, partial, { retain: false });
        await hub.publish(session, partial, { retain: false });
        // No id: an event that is not kept must not move the resume point.
        expect(delivered(res)).toEqual([
            'event: voiceml\ndata: {"type":"transcription","text":"hel","final":false}\n\n',
            'event: voiceml\ndata: {"type":"transcription","text":"hel","final":false}\n\n',
        ]);
        expect(await state.all('SELECT 1 FROM events')).toEqual([]);
    });

    it('keeps only the newest events for each agent', async () => {
        const hub = new EventHub({ state, maxEvents: 3 });
        const session = { eventStreamToken: 'stream-token' };
        for (let index = 0; index < 5; index += 1) {
            await hub.publish(session, { type: 'recording', recordingSid: `RE${index}` });
        }
        expect((await state.all('SELECT seq FROM events ORDER BY seq')).map((row) => row.seq)).toEqual([3, 4, 5]);
    });

    it('expires a stream when its session becomes invalid', async () => {
        const hub = new EventHub({ state, heartbeatMs: 1 });
        const session = { eventStreamToken: 'stream-token' };
        const res = response();
        await hub.register(session, res, () => false);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(res.end).toHaveBeenCalledOnce();
    });

    it('keeps the log of a live session and drops the log of a stream nobody owns', async () => {
        const hub = new EventHub({ state });
        const session = await new SessionStore({ state }).create(sessionCredentials());
        await hub.publish({ eventStreamToken: session.eventStreamToken }, { type: 'recording', recordingSid: 'RE1' });
        await hub.publish({ eventStreamToken: 'dead' }, { type: 'recording' });
        expect((await state.sweep()).streams).toBe(1);
        expect(await state.all('SELECT COUNT(*) AS count FROM events')).toEqual([{ count: 1 }]);
        const res = response();
        await hub.register({ eventStreamToken: session.eventStreamToken }, res);
        await hub.closeAll();
        expect(res.end).toHaveBeenCalledOnce();
        expect(hub.streams.size).toBe(0);
    });
});
