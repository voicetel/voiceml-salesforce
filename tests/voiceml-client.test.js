import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceMLClient } from '../server/voiceml-client.js';
import { ACCOUNT_SID, CALL_SID, CALLER_ID, CUSTOMER_NUMBER, RECORDING_SID, sessionCredentials } from './helpers.js';

function response(body = {}, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('VoiceML REST client', () => {
    let fetchImpl;
    let client;
    beforeEach(() => {
        fetchImpl = vi.fn(async () => response({ sid: RECORDING_SID }));
        client = new VoiceMLClient({ fetchImpl, allowedBaseUrls: ['https://voiceml.voicetel.com'], timeoutMs: 1000 });
    });

    it('uses tenant Basic auth and Twilio-compatible JSON paths', async () => {
        await client.validateCredentials(sessionCredentials());
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url.toString()).toBe(`https://voiceml.voicetel.com/2010-04-01/Accounts/${ACCOUNT_SID}/IncomingPhoneNumbers.json?PageSize=1`);
        expect(options.headers.Authorization).toBe(`Basic ${Buffer.from(`${ACCOUNT_SID}:test-only-api-key`).toString('base64')}`);
        await client.listCallRecordings(sessionCredentials(), CALL_SID);
        expect(fetchImpl.mock.calls[1][0].toString()).toContain(`/Calls/${CALL_SID}/Recordings.json`);
    });

    it('sends recording-control forms with the expected status', async () => {
        await client.startRecording(sessionCredentials(), CALL_SID);
        expect(fetchImpl.mock.calls[0][1].method).toBe('POST');
        expect(fetchImpl.mock.calls[0][1].body).toBe('');
        await client.setRecordingPaused(sessionCredentials(), CALL_SID, true);
        expect(fetchImpl.mock.calls[1][0].toString()).toContain('/Recordings/Twilio.CURRENT.json');
        expect(fetchImpl.mock.calls[1][1].body).toBe('Status=paused');
    });

    it('surfaces the platform refusal for hold on an unstarted conference', async () => {
        // A conference with a single participant is not started, and the
        // platform (like Twilio) refuses participant Hold with this 400
        // (callBroadcast#928). The raw upstream error must reach the caller
        // intact: status, message, code and body.
        fetchImpl.mockResolvedValue(response({ message: 'Participant is not in the conference', code: 400 }, 400));
        const error = await client.updateParticipant(sessionCredentials(), 'CF00000000000000000000000000000001', CALL_SID, { Hold: 'true' })
            .then(() => null, (caught) => caught);
        expect(error).toMatchObject({ status: 400, message: 'Participant is not in the conference', code: 400 });
        expect(error.body).toEqual({ message: 'Participant is not in the conference', code: 400 });
        expect(fetchImpl.mock.calls[0][1].body).toBe('Hold=true');
    });

    it('fetches WAV audio without appending .json and forwards Range', async () => {
        fetchImpl.mockResolvedValue(new Response('audio', { status: 206 }));
        await client.getRecordingAudio(sessionCredentials(), RECORDING_SID, 'bytes=0-99');
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url.toString()).toBe(`https://voiceml.voicetel.com/2010-04-01/Accounts/${ACCOUNT_SID}/Recordings/${RECORDING_SID}.wav`);
        expect(url.toString()).not.toContain('.json');
        expect(options.headers.Range).toBe('bytes=0-99');
    });

    it('configures recording on the SIP domain used by direct device calls', async () => {
        await client.setSipDomainRecording(sessionCredentials(), 'SDaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
            mode: 'record-from-answer-dual',
            trim: 'trim-silence',
        });
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url.toString()).toContain('/SIP/Domains/SDaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/Recording.json');
        expect(options.body).toBe('Mode=record-from-answer-dual&Trim=trim-silence');
    });

    it('sends SMS/MMS with repeated media URLs and delivery callback parameters', async () => {
        await client.createMessage(sessionCredentials(), {
            To: CUSTOMER_NUMBER,
            From: CALLER_ID,
            Body: 'Photo',
            MediaUrl: [
                'https://connector.example.com/api/public/recordings/grant-a/content',
                'https://connector.example.com/api/public/recordings/grant-b/content',
            ],
            StatusCallback: 'https://connector.example.com/api/public/voiceml/events/webhook-id',
            ValidityPeriod: 36000,
        });
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url.toString()).toBe(`https://voiceml.voicetel.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`);
        expect(options.method).toBe('POST');
        const body = new URLSearchParams(options.body);
        expect(body.getAll('MediaUrl')).toEqual([
            'https://connector.example.com/api/public/recordings/grant-a/content',
            'https://connector.example.com/api/public/recordings/grant-b/content',
        ]);
        expect(body.get('StatusCallback')).toContain('webhook-id');
        expect(body.get('ValidityPeriod')).toBe('36000');
    });

    it('validates message content and validity period before sending', async () => {
        await expect(client.createMessage(sessionCredentials(), { To: CUSTOMER_NUMBER, From: CALLER_ID })).rejects.toThrow('Body or at least one MediaUrl');
        await expect(client.createMessage(sessionCredentials(), {
            To: CUSTOMER_NUMBER,
            From: CALLER_ID,
            Body: 'Hello',
            ValidityPeriod: 36001,
        })).rejects.toThrow('ValidityPeriod');
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('lists MMS metadata and restricts media fetches to the VoiceML origin', async () => {
        await client.listMessageMedia(sessionCredentials(), 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
        expect(fetchImpl.mock.calls[0][0].toString()).toContain('/Messages/SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/Media.json');
        await client.fetchMedia(sessionCredentials(), 'https://voiceml.voicetel.com/media/MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg', 'bytes=0-99');
        expect(fetchImpl.mock.calls[1][0].toString()).toBe('https://voiceml.voicetel.com/media/MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg');
        expect(fetchImpl.mock.calls[1][1].headers.Range).toBe('bytes=0-99');
        expect(() => client.fetchMedia(sessionCredentials(), 'https://attacker.example/file.jpg')).toThrow('host is not allowed');
    });

    it('rejects insecure or unapproved API origins before making a request', async () => {
        expect(() => client.validateBaseUrl('http://voiceml.voicetel.com')).toThrow('must be an HTTPS origin');
        expect(() => client.validateBaseUrl('https://attacker.example')).toThrow('not allowed');
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('selects a page directly or follows the cursor VoiceML issued', async () => {
        await client.listMessages(sessionCredentials(), { page: 3 });
        expect(fetchImpl.mock.calls[0][0].toString()).toContain('PageSize=50&Page=3');
        await client.listMessages(sessionCredentials(), { pageToken: 'PAabc' });
        expect(fetchImpl.mock.calls[1][0].toString()).toContain('PageToken=PAabc');
        expect(fetchImpl.mock.calls[1][0].toString()).not.toContain('Page=');
        await client.listMessages(sessionCredentials(), { page: -1, pageToken: '' });
        expect(fetchImpl.mock.calls[2][0].toString()).not.toMatch('Page=|PageToken=');
    });
});
