import { describe, expect, it, vi } from 'vitest';
import { waitForLoginResult } from '../src/login-result.js';

function channel() {
    const listeners = new Set();
    return {
        listeners,
        addEventListener: vi.fn((type, listener) => listeners.add(listener)),
        removeEventListener: vi.fn((type, listener) => listeners.delete(listener)),
        emit(data) {
            for (const listener of listeners) listener({ data });
        },
    };
}

describe('bounded login acknowledgement', () => {
    it('resolves only the matching result and cancels the timeout', async () => {
        const source = channel();
        const clearTimer = vi.fn();
        const timer = { unref: vi.fn() };
        const setTimer = vi.fn(() => timer);
        const waiting = waitForLoginResult(source, 'request-1', { setTimer, clearTimer });
        source.emit({ type: 'LOGIN_RESULT', requestId: 'other', success: true });
        source.emit({ type: 'LOGIN_RESULT', requestId: 'request-1', success: true });
        await expect(waiting).resolves.toMatchObject({ requestId: 'request-1', success: true });
        expect(clearTimer).toHaveBeenCalledWith(timer);
        expect(source.listeners.size).toBe(0);
    });

    it('rejects on a bounded timeout and ignores a late acknowledgement', async () => {
        const source = channel();
        let timeout;
        const timer = { unref: vi.fn() };
        const setTimer = vi.fn((callback) => {
            timeout = callback;
            return timer;
        });
        const waiting = waitForLoginResult(source, 'request-1', { timeoutMs: 1000, setTimer, clearTimer: vi.fn() });
        timeout();
        await expect(waiting).rejects.toThrow('within 1 second');
        expect(source.listeners.size).toBe(0);
        expect(() => source.emit({ type: 'LOGIN_RESULT', requestId: 'request-1', success: true })).not.toThrow();
    });
});
