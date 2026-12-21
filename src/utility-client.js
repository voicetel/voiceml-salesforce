// Client side of the same-origin utility BroadcastChannel. Requests carry only
// public call/configuration data; session and provider credentials never cross it.
export function createUtilityClient({ channelName = 'voiceml-utility', channel = globalThis.BroadcastChannel ? new BroadcastChannel(channelName) : null, timeoutMs = 10000 } = {}) {
    if (!channel) {
        return {
            async request() { throw new Error('BroadcastChannel is not supported in this browser'); },
            close() {},
        };
    }
    const pending = new Map();
    let nextId = 1;
    const listener = (event) => {
        const message = event.data;
        if (message?.type !== 'UTILITY_RESPONSE' || !pending.has(message.requestId)) {
            return;
        }
        const { resolve, reject, timer } = pending.get(message.requestId);
        pending.delete(message.requestId);
        clearTimeout(timer);
        if (message.ok) {
            resolve(message.result);
        } else {
            const error = new Error(message.error || 'Utility action failed');
            if (message.code) error.code = message.code;
            reject(error);
        }
    };
    channel.addEventListener('message', listener);
    return {
        request(action, args = {}) {
            const requestId = `utility-${Date.now()}-${nextId++}`;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(requestId);
                    reject(new Error('The VoiceML connector did not respond. Open the connector or sign in first.'));
                }, timeoutMs);
                pending.set(requestId, { resolve, reject, timer });
                channel.postMessage({ type: 'UTILITY_REQUEST', requestId, action, args });
            });
        },
        close() {
            channel.removeEventListener('message', listener);
            channel.close?.();
            for (const { reject, timer } of pending.values()) {
                clearTimeout(timer);
                reject(new Error('Utility closed'));
            }
            pending.clear();
        },
    };
}
