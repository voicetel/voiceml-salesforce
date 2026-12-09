import { describe, expect, it, vi } from 'vitest';
import { EventHub } from '../server/event-hub.js';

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

describe('VoiceML event hub', () => {
    it('delivers each event once and closes cleanly', () => {
        const hub = new EventHub({ heartbeatMs: 1000 });
        const session = { eventStreamToken: 'stream-token' };
        const res = response();
        hub.register(session, res);
        expect(res.write).toHaveBeenCalledWith(': connected\n\n');
        const event = { type: 'recording', recordingSid: 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
        expect(hub.publish(session, event)).toBe(true);
        expect(hub.publish(session, event)).toBe(false);
        const delivery = res.write.mock.calls.find(([value]) => value.includes('event: voiceml'))?.[0];
        expect(delivery).toContain('"type":"recording"');
        hub.closeSession(session);
        expect(res.end).toHaveBeenCalledOnce();
        expect(hub.streams.size).toBe(0);
    });

    it('queues events received while the agent is disconnected', () => {
        const hub = new EventHub();
        const session = { eventStreamToken: 'stream-token' };
        hub.publish(session, { type: 'recording', recordingSid: 'RE1' });
        const res = response();
        hub.register(session, res);
        expect(res.write).toHaveBeenCalledWith(expect.stringContaining('"recordingSid":"RE1"'));
        expect(hub.pendingEvents.size).toBe(0);
    });

    it('expires a stream when its session becomes invalid', () => {
        const hub = new EventHub({ heartbeatMs: 1 });
        const session = { eventStreamToken: 'stream-token' };
        const res = response();
        hub.register(session, res, () => false);
        return new Promise((resolve) => setTimeout(resolve, 5)).then(() => {
            expect(res.end).toHaveBeenCalledOnce();
        });
    });

    it('drops queued events for dead streams and can close every stream', () => {
        const hub = new EventHub({ heartbeatMs: 1000 });
        hub.publish({ eventStreamToken: 'dead' }, { type: 'recording' });
        hub.publish({ eventStreamToken: 'alive' }, { type: 'recording' });
        expect(hub.prune((token) => token === 'alive')).toBe(1);
        expect([...hub.pendingEvents.keys()]).toEqual(['alive']);
        const res = response();
        hub.register({ eventStreamToken: 'live' }, res);
        hub.closeAll();
        expect(res.end).toHaveBeenCalledOnce();
        expect(hub.streams.size).toBe(0);
    });
});
