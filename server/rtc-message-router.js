import { HttpError } from './http.js';

// Bridges a Salesforce reply to the browser Device that owns the registered RTC
// text endpoint. The browser returns the result through the authenticated API;
// the pending wait belongs to this process and a restart leaves the job to retry.
export class RtcMessageRouter {
    constructor({ eventHub, timeoutMs = 15000 } = {}) {
        this.eventHub = eventHub;
        this.timeoutMs = timeoutMs;
        this.pending = new Map();
    }

    send(session, { commandId, to, text }) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(commandId);
                reject(new HttpError(503, 'The signed-in RTC Device did not acknowledge the text request', { code: 'RTC_DEVICE_UNAVAILABLE' }));
            }, this.timeoutMs);
            timer.unref?.();
            this.pending.set(commandId, { sessionKey: session.key, resolve, reject, timer });
            // Only the browser session that owns the Device may receive this
            // command; other tabs of the same agent must not send it.
            this.eventHub?.deliverToSession(session, {
                type: 'rtc-message-send',
                commandId,
                id: commandId,
                to,
                text,
            });
        });
    }

    complete(session, commandId, result) {
        const pending = this.pending.get(commandId);
        if (!pending || pending.sessionKey !== session.key) {
            throw new HttpError(404, 'RTC text request was not found', { code: 'RTC_REQUEST_NOT_FOUND' });
        }
        this.pending.delete(commandId);
        clearTimeout(pending.timer);
        if (result?.ok) {
            pending.resolve({ id: result.id || commandId, to: result.to || null });
        } else {
            pending.reject(new HttpError(502, result?.error || 'The RTC Device could not send the text', { code: result?.code || 'RTC_SEND_FAILED' }));
        }
        return { success: true };
    }

    close(session) {
        for (const [commandId, pending] of this.pending) {
            if (pending.sessionKey === session?.key) {
                this.pending.delete(commandId);
                clearTimeout(pending.timer);
                pending.reject(new HttpError(503, 'The RTC Device signed out before sending the text', { code: 'RTC_SESSION_CLOSED' }));
            }
        }
        return Promise.resolve();
    }

    stop() {
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new HttpError(503, 'The connector stopped before the RTC Device acknowledged the text', { code: 'RTC_DEVICE_UNAVAILABLE' }));
        }
        this.pending.clear();
    }
}
