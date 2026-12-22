export class HttpError extends Error {
    constructor(status, message, { code, body } = {}) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.code = code;
        this.body = body;
    }
}

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30000;

function upstreamError(error) {
    if (error instanceof HttpError) {
        return error;
    }
    return new HttpError(502, `Upstream request failed: ${error?.message || String(error)}`, { code: 'UPSTREAM_UNAVAILABLE' });
}

// A single controller remains attached to fetch for the whole response. The
// timer can therefore change from a total deadline to an inactivity deadline
// without replacing the signal that an upstream implementation is using.
function createTimeout(controller, timeoutMs) {
    let timer;
    let rejectWait;
    let wait;
    let failure = null;
    const clear = () => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    };
    const arm = (ms, message) => {
        clear();
        if (failure) {
            return;
        }
        wait = new Promise((_, reject) => {
            rejectWait = reject;
        });
        // An idle response is allowed to have no reader yet. Keep a timeout
        // rejection from becoming an unhandled rejection in that case.
        wait.catch(() => {});
        timer = setTimeout(() => {
            timer = undefined;
            failure = new HttpError(502, message, { code: 'UPSTREAM_UNAVAILABLE' });
            controller.abort();
            rejectWait(failure);
        }, ms);
    };
    const race = (operation) => Promise.race([operation, failure ? Promise.reject(failure) : wait]);
    arm(timeoutMs, `Upstream request timed out after ${timeoutMs}ms`);
    return {
        controller,
        arm,
        clear,
        race,
        get failure() {
            return failure;
        },
    };
}

// Native Response methods consume their internal body, not an overridden body
// property. Return a new Response around the wrapper so json(), text(), and
// direct stream readers all observe the same deadlines and cleanup.
function wrapResponseBody(response, timeout, idleTimeoutMs) {
    const source = response.body;
    if (!source) {
        timeout.clear();
        return response;
    }
    let reader;
    let finished = false;
    const getReader = () => {
        if (!reader) {
            reader = source.getReader();
        }
        return reader;
    };
    const finish = () => {
        finished = true;
        timeout.clear();
    };
    const body = new ReadableStream({
        async pull(destination) {
            if (finished) {
                destination.close();
                return;
            }
            try {
                const result = await timeout.race(getReader().read());
                if (finished) {
                    return;
                }
                if (timeout.failure) {
                    throw timeout.failure;
                }
                if (result.done) {
                    finish();
                    destination.close();
                    return;
                }
                if (idleTimeoutMs !== undefined) {
                    // Activity, rather than the original request start, starts
                    // the next idle window.
                    timeout.arm(idleTimeoutMs, `Upstream response timed out after ${idleTimeoutMs}ms without activity`);
                }
                destination.enqueue(result.value);
            } catch (error) {
                if (finished) {
                    return;
                }
                finish();
                const failure = upstreamError(error);
                timeout.controller.abort(failure);
                try {
                    // Do not let a non-cooperative source delay the error that
                    // tells the consumer the upstream read has failed.
                    getReader().cancel(failure)?.catch(() => {});
                } catch {
                    // The source may already have errored or been cancelled.
                }
                destination.error(failure);
            }
        },
        cancel(reason) {
            finished = true;
            timeout.clear();
            timeout.controller.abort(reason);
            try {
                getReader().cancel(reason)?.catch(() => {});
            } catch {
                // Cancellation is best-effort; the caller is already done.
            }
        },
    });
    let wrapped;
    try {
        wrapped = new Response(body, response);
    } catch {
        // This is only relevant for non-standard Response implementations.
        // Native fetch responses take the branch above.
        Object.defineProperty(response, 'body', { configurable: true, enumerable: true, value: body });
        return response;
    }
    for (const property of ['url', 'redirected', 'type']) {
        if (response[property] !== undefined) {
            Object.defineProperty(wrapped, property, { configurable: true, enumerable: true, value: response[property] });
        }
    }
    return wrapped;
}

export async function request(fetchImpl, url, {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 12000,
    stream = false,
    idleTimeoutMs,
    signal,
} = {}) {
    const timeout = createTimeout(new AbortController(), timeoutMs);
    const cancel = () => timeout.controller.abort(signal?.reason);
    if (signal?.aborted) {
        cancel();
    } else {
        signal?.addEventListener('abort', cancel, { once: true });
    }
    let response;
    try {
        response = await timeout.race(fetchImpl(url, {
            method,
            headers,
            body,
            signal: timeout.controller.signal,
            redirect: 'follow',
        }));
    } catch (error) {
        timeout.clear();
        signal?.removeEventListener('abort', cancel);
        throw upstreamError(error);
    }
    const useIdleTimeout = response.ok && (stream || idleTimeoutMs !== undefined);
    const bodyIdleTimeout = idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    if (useIdleTimeout) {
        timeout.clear();
        timeout.arm(bodyIdleTimeout, `Upstream response timed out after ${bodyIdleTimeout}ms without activity`);
    }
    return wrapResponseBody(response, timeout, useIdleTimeout ? bodyIdleTimeout : undefined);
}

// Upstream error bodies are small; an error page is never buffered without bound.
const ERROR_BODY_LIMIT = 64 * 1024;

export async function requestJson(fetchImpl, url, options = {}) {
    const response = await request(fetchImpl, url, options);
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
        const text = await readBytes(response, ERROR_BODY_LIMIT).then((buffer) => buffer.toString('utf8'), (error) => {
            if (error instanceof HttpError && error.code === 'UPSTREAM_UNAVAILABLE') {
                throw error;
            }
            return '';
        });
        let body = text;
        if (contentType.includes('json')) {
            try {
                body = JSON.parse(text);
            } catch {
                body = null;
            }
        }
        throw new HttpError(response.status, body?.message || body?.error || `Upstream request failed (${response.status})`, {
            code: body?.code,
            body,
        });
    }
    const body = response.status === 204
        ? null
        : contentType.includes('json')
            ? await response.json().catch((error) => {
                if (error instanceof SyntaxError) {
                    return null;
                }
                throw upstreamError(error);
            })
            : await response.text().catch((error) => {
                throw upstreamError(error);
            });
    return { data: body, response };
}

export function requireFields(body, fields) {
    for (const field of fields) {
        if (body?.[field] === undefined || body?.[field] === null || body?.[field] === '') {
            throw new HttpError(400, `Missing required parameter ${field}`, { code: 'MISSING_PARAMETER' });
        }
    }
}

export function requireSid(value, prefix) {
    if (typeof value !== 'string' || !new RegExp(`^${prefix}[0-9a-fA-F]{32}$`).test(value)) {
        throw new HttpError(400, `Invalid ${prefix} resource identifier`, { code: 'INVALID_RESOURCE_ID' });
    }
}

// Reads an upstream body in full but never buffers more than maxBytes, so an
// oversized attachment fails before it can consume memory.
export async function readBytes(response, maxBytes) {
    const tooLarge = () => new HttpError(413, `Upstream body exceeds the ${maxBytes}-byte limit`, { code: 'UPSTREAM_BODY_TOO_LARGE' });
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw tooLarge();
    }
    if (!response.body) {
        return Buffer.alloc(0);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            return Buffer.concat(chunks);
        }
        received += value.byteLength;
        if (received > maxBytes) {
            reader.cancel().catch(() => {});
            throw tooLarge();
        }
        chunks.push(Buffer.from(value));
    }
}
