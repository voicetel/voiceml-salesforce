// One registered Device per agent identity per browser. Two tabs registering
// the same identity would both ring, and answering in one leaves the other's
// Salesforce state stale, so the Device holds a Web Lock for its lifetime.
//
// Web Locks are scoped to the storage partition: tabs of the same Salesforce
// org (connector iframe under the same top-level site) share one, while a
// standalone connector tab is a different partition. Browsers without the API
// get no guard rather than no calling.

export const DEVICE_ACTIVE_ELSEWHERE = 'DEVICE_ACTIVE_ELSEWHERE';

export function deviceActiveElsewhereError(identity) {
    const error = new Error(`VoiceML is already active for ${identity} in another tab or window. Close it or sign out there; this tab takes over when it does.`);
    error.name = 'DeviceActiveElsewhereError';
    error.code = DEVICE_ACTIVE_ELSEWHERE;
    error.permanent = true;
    return error;
}

export function lockNameFor(identity) {
    return `voiceml-salesforce.device.${identity}`;
}

export class TabLock {
    constructor({ locks = globalThis.navigator?.locks, recheckMs = 50 } = {}) {
        this.locks = typeof locks?.request === 'function' ? locks : null;
        this.recheckMs = recheckMs;
    }

    get supported() {
        return Boolean(this.locks);
    }

    // Resolves to a release function when the lock was free, or null when
    // another tab holds it. Never waits for the holder. A lock this tab just
    // released is freed asynchronously, so a refusal is checked once more
    // after a short pause before it is reported.
    async acquire(name) {
        if (!this.locks) {
            return () => {};
        }
        const release = await this.#tryAcquire(name);
        if (release) {
            return release;
        }
        await new Promise((resolve) => setTimeout(resolve, this.recheckMs));
        return this.#tryAcquire(name);
    }

    #tryAcquire(name) {
        return new Promise((resolve, reject) => {
            this.locks.request(name, { ifAvailable: true }, (lock) => {
                if (!lock) {
                    resolve(null);
                    return undefined;
                }
                // The lock is held until this promise settles.
                return new Promise((release) => {
                    let released = false;
                    resolve(() => {
                        if (!released) {
                            released = true;
                            release();
                        }
                    });
                });
            }).catch(reject);
        });
    }

    // Resolves once the current holder releases the lock (or at once when it
    // is free). Rejects with an AbortError when `signal` aborts first.
    waitUntilFree(name, { signal } = {}) {
        if (!this.locks) {
            return Promise.resolve();
        }
        return this.locks.request(name, { signal }, () => undefined);
    }
}
