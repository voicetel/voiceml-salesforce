export class HttpError extends Error {
    constructor(status, message, { code, body } = {}) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.code = code;
        this.body = body;
    }
}

export async function request(fetchImpl, url, {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 12000,
} = {}) {
    let response;
    try {
        response = await fetchImpl(url, {
            method,
            headers,
            body,
            signal: AbortSignal.timeout(timeoutMs),
            redirect: 'follow',
        });
    } catch (error) {
        throw new HttpError(502, `Upstream request failed: ${error.message}`, { code: 'UPSTREAM_UNAVAILABLE' });
    }
    return response;
}

// Upstream error bodies are small; an error page is never buffered without bound.
const ERROR_BODY_LIMIT = 64 * 1024;

export async function requestJson(fetchImpl, url, options = {}) {
    const response = await request(fetchImpl, url, options);
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
        const text = await readBytes(response, ERROR_BODY_LIMIT).then((buffer) => buffer.toString('utf8'), () => '');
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
            ? await response.json().catch(() => null)
            : await response.text();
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
