import { describe, expect, it, vi } from 'vitest';
import { TurnCredentialService } from '../server/turn-credentials.js';

const CLOUDFLARE = { keyId: 'cf-key-id', apiToken: 'cf-api-token' };

function json(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function cloudflareFetch(calls) {
    return vi.fn(async (url, options) => {
        calls.push([url.toString(), options]);
        if (url.toString().startsWith('https://rtc.live.cloudflare.com/')) {
            return json({
                iceServers: [
                    { urls: ['stun:stun.cloudflare.com:3478'] },
                    {
                        urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
                        username: 'cf-user',
                        credential: 'cf-pass',
                    },
                ],
            }, 201);
        }
        throw new Error(`unexpected ${url}`);
    });
}

describe('Cloudflare TURN credential generation', () => {
    it('requests Cloudflare TURN credentials with server-side secrets only', async () => {
        const calls = [];
        const service = new TurnCredentialService({
            fetchImpl: cloudflareFetch(calls),
            cloudflare: CLOUDFLARE,
            ttlSeconds: 3600,
            logger: { error: vi.fn() },
        });
        const servers = await service.iceServers();
        expect(servers).toEqual([
            { urls: 'stun:stun.cloudflare.com:3478' },
            { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'cf-user', credential: 'cf-pass' },
        ]);
        expect(calls).toHaveLength(1);
        const [url, options] = calls[0];
        expect(url).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/cf-key-id/credentials/generate-ice-servers');
        expect(options.headers.Authorization).toBe('Bearer cf-api-token');
        expect(JSON.parse(options.body)).toEqual({ ttl: 3600 });

        // Cached until near expiry: a second caller does not mint again.
        expect(await service.iceServers()).toEqual(servers);
        expect(calls).toHaveLength(1);
    });

    it('refreshes credentials after they near expiry', async () => {
        const calls = [];
        let time = 0;
        const service = new TurnCredentialService({
            fetchImpl: cloudflareFetch(calls),
            cloudflare: CLOUDFLARE,
            ttlSeconds: 3600,
            now: () => time,
            logger: { error: vi.fn() },
        });
        await service.iceServers();
        time += 3600 * 1000;
        await service.iceServers();
        expect(calls).toHaveLength(2);
    });

    it('falls back to no TURN entries when Cloudflare fails, without logging secrets', async () => {
        const logger = { error: vi.fn() };
        const fetchImpl = vi.fn(async () => json({ message: 'bad key' }, 401));
        const service = new TurnCredentialService({
            fetchImpl,
            cloudflare: CLOUDFLARE,
            logger,
        });
        expect(await service.iceServers()).toEqual([]);
        expect(fetchImpl).toHaveBeenCalledOnce();
        // Backed off rather than minting on every request.
        expect(await service.iceServers()).toEqual([]);
        expect(fetchImpl).toHaveBeenCalledOnce();
        const logged = logger.error.mock.calls.flat().join(' ');
        expect(logged).toContain('continuing with STUN only');
        expect(logged).not.toContain('cf-api-token');
    });

    it('drops TURN entries that arrive without credentials', async () => {
        const service = new TurnCredentialService({
            fetchImpl: async () => json({ iceServers: [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'] }] }),
            cloudflare: CLOUDFLARE,
            logger: { error: vi.fn() },
        });
        expect(await service.iceServers()).toEqual([]);
    });
});
