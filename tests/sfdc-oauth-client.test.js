import { generateKeyPairSync } from 'node:crypto';
import JWT from 'jsonwebtoken';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SfdcOAuthClient } from '../server/sfdc-oauth-client.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

describe('Salesforce messaging OAuth', () => {
    let fetchImpl;
    let client;
    beforeEach(() => {
        fetchImpl = vi.fn(async () => new Response(JSON.stringify({ access_token: 'sf-token' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }));
        client = new SfdcOAuthClient({
            fetchImpl,
            consumerKey: 'connected-app-key',
            privateKey: privatePem,
            subject: 'integration@example.com',
            now: () => 1000000,
        });
    });

    it('uses RS256 JWT bearer and caches the access token briefly', async () => {
        const first = await client.accessToken();
        const second = await client.accessToken();
        expect(first).toBe('sf-token');
        expect(second).toBe('sf-token');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url.toString()).toBe('https://login.salesforce.com/services/oauth2/token');
        const body = new URLSearchParams(options.body);
        expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
        const assertion = JWT.verify(body.get('assertion'), publicPem, { algorithms: ['RS256'] });
        expect(assertion.iss).toBe('connected-app-key');
        expect(assertion.sub).toBe('integration@example.com');
        expect(assertion.aud).toBe('https://login.salesforce.com');
    });

    it('fails closed when OAuth is not configured', async () => {
        const unconfigured = new SfdcOAuthClient({ fetchImpl });
        await expect(unconfigured.accessToken()).rejects.toThrow('OAuth is not configured');
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('shares one token request between concurrent callers', async () => {
        const tokens = await Promise.all([client.accessToken(), client.accessToken(), client.accessToken()]);
        expect(tokens).toEqual(['sf-token', 'sf-token', 'sf-token']);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('gives every assertion a unique id so a repeated request is not a duplicate JWT', async () => {
        await client.accessToken();
        await new Promise((resolve) => setTimeout(resolve, 5));
        client.invalidate();
        await client.accessToken();
        const ids = fetchImpl.mock.calls.map(([, options]) => JWT.decode(new URLSearchParams(options.body).get('assertion')).jti);
        expect(ids[0]).toEqual(expect.any(String));
        expect(ids[1]).toEqual(expect.any(String));
        expect(ids[0]).not.toBe(ids[1]);
    });

    it('caches the token for the lifetime Salesforce reports', async () => {
        let time = 1000000;
        fetchImpl.mockImplementation(async () => new Response(JSON.stringify({ access_token: 'long-lived', expires_in: 3600 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }));
        const reported = new SfdcOAuthClient({
            fetchImpl,
            consumerKey: 'connected-app-key',
            privateKey: privatePem,
            subject: 'integration@example.com',
            now: () => time,
        });
        await reported.accessToken();
        time += 3000000;
        await reported.accessToken();
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        time += 600000;
        await reported.accessToken();
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        reported.invalidate();
        await reported.accessToken();
        expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('recovers by replacing a token once it has been refused', async () => {
        await client.accessToken();
        fetchImpl.mockResolvedValue(new Response(JSON.stringify({ access_token: 'fresh-token' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }));
        await expect(client.accessToken()).resolves.toBe('sf-token');
        client.invalidate();
        await expect(client.accessToken()).resolves.toBe('fresh-token');
    });
});
