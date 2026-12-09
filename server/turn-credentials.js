import { HttpError, requestJson } from './http.js';

const CLOUDFLARE_API_BASE = 'https://rtc.live.cloudflare.com';
// A failed provider is not retried on every session request.
const FAILURE_BACKOFF_MS = 30000;

// Normalizes one provider ICE entry, or returns null for anything that is not
// a usable STUN/TURN entry. TURN entries without credentials are unusable.
function normalizeEntry(entry) {
    if (!entry || typeof entry !== 'object') {
        return null;
    }
    const urls = [entry.urls ?? entry.url].flat().filter((url) => typeof url === 'string'
        && /^(stuns?|turns?):/.test(url));
    if (urls.length === 0) {
        return null;
    }
    const needsCredentials = urls.some((url) => /^turns?:/.test(url));
    const username = typeof entry.username === 'string' ? entry.username : undefined;
    const credential = typeof entry.credential === 'string' ? entry.credential
        : typeof entry.password === 'string' ? entry.password : undefined;
    if (needsCredentials && (!username || !credential)) {
        return null;
    }
    return {
        urls: urls.length === 1 ? urls[0] : urls,
        ...(username ? { username } : {}),
        ...(credential ? { credential } : {}),
    };
}

function normalizeServers(list) {
    const servers = [];
    const seen = new Set();
    for (const entry of Array.isArray(list) ? list : []) {
        const normalized = normalizeEntry(entry);
        if (!normalized) {
            continue;
        }
        const key = `${[normalized.urls].flat().join(',')}|${normalized.username || ''}`;
        if (!seen.has(key)) {
            seen.add(key);
            servers.push(normalized);
        }
    }
    return servers;
}

// Generates short-lived TURN credentials from Cloudflare's TURN keys,
// caching the answer until
// shortly before it expires. Credentials exist only in memory and in
// responses to authenticated agent sessions; they are never logged.
export class TurnCredentialService {
    constructor({
        fetchImpl = globalThis.fetch,
        timeoutMs = 12000,
        ttlSeconds = 3600,
        cloudflare = null,
        now = () => Date.now(),
        logger = console,
    } = {}) {
        this.fetch = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.ttlSeconds = ttlSeconds;
        this.cloudflare = cloudflare;
        this.now = now;
        this.logger = logger;
        this.cache = new Map();
        this.pending = new Map();
        this.failedUntil = new Map();
    }

    get configured() {
        return Boolean(this.cloudflare);
    }

    // TURN (and provider STUN) entries from every configured provider.
    // A provider that fails contributes nothing: STUN-only calling still works.
    async iceServers() {
        const providers = [];
        if (this.cloudflare) {
            providers.push(['cloudflare', () => this.#cloudflareServers()]);
        }
        const results = await Promise.all(providers.map(([name, load]) => this.#cached(name, load)));
        return normalizeServers(results.flat());
    }

    async #cached(name, load) {
        const now = this.now();
        const cached = this.cache.get(name);
        if (cached && cached.expiresAt > now) {
            return cached.servers;
        }
        if ((this.failedUntil.get(name) || 0) > now) {
            return [];
        }
        if (!this.pending.has(name)) {
            this.pending.set(name, (async () => {
                try {
                    const servers = await load();
                    // Refresh shortly before the credentials expire, so an
                    // agent never receives one that dies mid-sign-in.
                    const marginMs = Math.min(300, this.ttlSeconds / 4) * 1000;
                    this.cache.set(name, {
                        servers,
                        expiresAt: this.now() + Math.max(1000, this.ttlSeconds * 1000 - marginMs),
                    });
                    this.failedUntil.delete(name);
                    return servers;
                } catch (error) {
                    this.failedUntil.set(name, this.now() + FAILURE_BACKOFF_MS);
                    this.logger.error(`TURN credentials from ${name} are unavailable (${error.message}); continuing with STUN only`);
                    return [];
                } finally {
                    this.pending.delete(name);
                }
            })());
        }
        return this.pending.get(name);
    }

    // Cloudflare TURN: generate short-lived credentials for a TURN key. The
    // answer is an iceServers array whose TURN entry carries the credentials.
    async #cloudflareServers() {
        const { keyId, apiToken } = this.cloudflare;
        const { data } = await requestJson(this.fetch, `${CLOUDFLARE_API_BASE}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiToken}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify({ ttl: this.ttlSeconds }),
            timeoutMs: this.timeoutMs,
        });
        const list = data?.iceServers ?? data?.ice_servers ?? [];
        const servers = normalizeServers(Array.isArray(list) ? list : [list]);
        if (servers.length === 0) {
            throw new HttpError(502, 'Cloudflare TURN returned no ICE servers', { code: 'TURN_UNAVAILABLE' });
        }
        return servers;
    }
}
