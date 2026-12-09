import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import JWT from 'jsonwebtoken';
import { HttpError, requestJson } from './http.js';

// Salesforce states how long an access token lives; assume little when it does not.
const DEFAULT_CACHE_MS = 165000;
const MAX_CACHE_SECONDS = 3600;

export class SfdcOAuthClient {
    constructor({
        fetchImpl = globalThis.fetch,
        consumerKey,
        privateKey,
        privateKeyFile,
        audience = 'https://login.salesforce.com',
        subject,
        authEndpoint = 'https://login.salesforce.com/services/oauth2/token',
        timeoutMs = 12000,
        now = () => Date.now(),
    }) {
        this.fetch = fetchImpl;
        this.consumerKey = consumerKey;
        this.privateKey = privateKey;
        this.privateKeyFile = privateKeyFile;
        this.audience = audience;
        this.subject = subject;
        this.authEndpoint = authEndpoint;
        this.timeoutMs = timeoutMs;
        this.now = now;
        this.cached = null;
        this.pending = null;
    }

    // Drops the cached token, for callers that just saw it refused.
    invalidate() {
        this.cached = null;
    }

    async #privateKey() {
        if (this.privateKey) return this.privateKey;
        if (!this.privateKeyFile) {
            throw new HttpError(503, 'Salesforce messaging private key is not configured', { code: 'SFDC_KEY_NOT_CONFIGURED' });
        }
        return readFile(this.privateKeyFile, 'utf8');
    }

    // Concurrent callers share one token request instead of racing, which would
    // send Salesforce the same assertion more than once.
    accessToken() {
        if (this.cached && this.cached.expiresAt > this.now() + 15000) {
            return Promise.resolve(this.cached.token);
        }
        if (!this.pending) {
            this.pending = this.#fetchToken().finally(() => {
                this.pending = null;
            });
        }
        return this.pending;
    }

    async #fetchToken() {
        if (!this.consumerKey || !this.subject) {
            throw new HttpError(503, 'Salesforce messaging OAuth is not configured', { code: 'SFDC_OAUTH_NOT_CONFIGURED' });
        }
        const assertion = JWT.sign({}, await this.#privateKey(), {
            algorithm: 'RS256',
            expiresIn: '3m',
            jwtid: randomUUID(),
            issuer: this.consumerKey,
            subject: this.subject,
            audience: this.audience,
        });
        const body = new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion,
        }).toString();
        const { data } = await requestJson(this.fetch, this.authEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body,
            timeoutMs: this.timeoutMs,
        });
        if (!data?.access_token) {
            throw new HttpError(502, 'Salesforce OAuth did not return an access token', { code: 'SFDC_OAUTH_FAILED' });
        }
        this.cached = {
            token: data.access_token,
            expiresAt: this.now() + this.#cacheMs(data),
        };
        return this.cached.token;
    }

    #cacheMs(data) {
        const seconds = Number(data.expires_in);
        if (!Number.isFinite(seconds) || seconds <= 60) {
            return DEFAULT_CACHE_MS;
        }
        return Math.min(seconds - 60, MAX_CACHE_SECONDS) * 1000;
    }
}
