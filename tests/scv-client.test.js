import { generateKeyPairSync } from 'node:crypto';
import JWT from 'jsonwebtoken';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ScvClient } from '../server/scv-client.js';
import { tenant } from './helpers.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

function response(body = { result: 'ok' }, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Salesforce SCRT client', () => {
    let fetchImpl;
    let client;
    beforeEach(() => {
        fetchImpl = vi.fn(async () => response());
        client = new ScvClient({ fetchImpl, privateKey: privatePem, timeoutMs: 1000 });
    });

    it('signs tenant-specific RS256 tokens and creates a VoiceCall', async () => {
        await client.createVoiceCall(tenant(), {
            vendorCallKey: 'scv-1',
            initiationMethod: 'Outbound',
            to: '+16315550100',
            from: '+18025550191',
            startTime: '2026-12-08T12:00:00.000Z',
            participants: [{ participantKey: '+16315550100', type: 'END_USER' }],
        });
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url.toString()).toBe('https://example.my.salesforce-scrt.com/telephony/v1/voiceCalls');
        const token = options.headers.Authorization.replace('Bearer ', '');
        const decoded = JWT.verify(token, publicPem, { algorithms: ['RS256'] });
        expect(decoded.iss).toBe(tenant().orgId);
        expect(decoded.sub).toBe(tenant().callCenterName);
        expect(options.headers['Telephony-Provider-Name']).toBe('voiceml');
        expect(JSON.parse(options.body)).toMatchObject({
            callCenterApiName: tenant().callCenterName,
            vendorCallKey: 'scv-1',
            initiationMethod: 'Outbound',
        });
    });

    it('uses the Voice Call ID for updates and the vendor key for transcripts', async () => {
        await client.updateVoiceCall(tenant(), '0LQ000000000000AAA', { isActiveCall: false });
        expect(fetchImpl.mock.calls[0][0].toString()).toContain('/voiceCalls/0LQ000000000000AAA');
        expect(fetchImpl.mock.calls[0][1].method).toBe('PATCH');
        await client.createTranscript(tenant(), 'scv-1', {
            messageId: 'message-1',
            content: 'hello',
            senderType: 'END_USER',
            participantId: 'scv-1END_USER',
            startTime: 1,
            endTime: 2,
        });
        expect(fetchImpl.mock.calls[1][0].toString()).toContain('/voiceCalls/scv-1/messages');
        await client.sendRealtimeTranscript(tenant(), 'scv-1', [{ content: 'partial', startTime: 1 }]);
        expect(fetchImpl.mock.calls[2][0].toString()).toContain('/voiceCalls/scv-1/realtimeConversationEvents');
        expect(JSON.parse(fetchImpl.mock.calls[2][1].body)).toMatchObject({ service: 'transcribe', persist: false });
    });

    it('restricts organizations and SCRT origins', async () => {
        const restricted = new ScvClient({ fetchImpl, privateKey: privatePem, allowedOrgIds: new Set(['00Dallowed000000000']) });
        await expect(restricted.updateVoiceCall(tenant(), 'id', {})).rejects.toThrow('organization is not allowed');
        await expect(client.updateVoiceCall({ ...tenant(), scrtBaseUrl: 'https://example.com' }, 'id', {})).rejects.toThrow('salesforce-scrt.com');
        await expect(client.updateVoiceCall({ ...tenant(), scrtBaseUrl: 'http://example.my.salesforce-scrt.com' }, 'id', {})).rejects.toThrow('must use HTTPS');
    });

    it('requires a configured private key only when SCRT is used', async () => {
        const noKey = new ScvClient({ fetchImpl });
        await expect(noKey.updateVoiceCall(tenant(), 'id', {})).rejects.toThrow('private key is not configured');
    });

    it('mints short-lived tokens and refuses update fields the connector never sends', async () => {
        await client.updateVoiceCall(tenant(), '0LQ000000000000AAA', { isActiveCall: false });
        const token = fetchImpl.mock.calls[0][1].headers.Authorization.replace('Bearer ', '');
        const decoded = JWT.verify(token, publicPem, { algorithms: ['RS256'] });
        expect(decoded.exp - decoded.iat).toBeLessThanOrEqual(300);
        await expect(client.updateVoiceCall(tenant(), '0LQ000000000000AAA', { ownerId: '005x' })).rejects.toThrow('cannot be updated');
        expect(fetchImpl).toHaveBeenCalledOnce();
    });
});
