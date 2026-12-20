export const LOGIN_RESULT_TIMEOUT_MS = 60000;

// A missing/older connector runtime must not leave the login form disabled
// forever. A late acknowledgement is ignored after the bounded wait; the user
// is told to check the connector before retrying because its outcome is unknown.
export function waitForLoginResult(channel, requestId, {
    timeoutMs = LOGIN_RESULT_TIMEOUT_MS,
    setTimer = (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimer = (timer) => clearTimeout(timer),
} = {}) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const cleanup = () => {
            settled = true;
            channel.removeEventListener('message', listener);
            if (timer !== null) {
                clearTimer(timer);
                timer = null;
            }
        };
        const listener = (event) => {
            if (settled || event.data?.type !== 'LOGIN_RESULT' || event.data?.requestId !== requestId) {
                return;
            }
            cleanup();
            resolve(event.data);
        };
        channel.addEventListener('message', listener);
        timer = setTimer(() => {
            if (settled) {
                return;
            }
            cleanup();
            const seconds = Math.ceil(timeoutMs / 1000);
            reject(new Error(`The connector did not acknowledge login within ${seconds} second${seconds === 1 ? '' : 's'}. Check the connector before trying again`));
        }, timeoutMs);
        timer?.unref?.();
        if (settled && timer !== null) {
            clearTimer(timer);
            timer = null;
        }
    });
}
