import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normalizeVoiceMLWebhook, verifyVoiceMLSignature } from '../server/voiceml-events.js';
import { CALL_SID, RECORDING_SID } from './helpers.js';

describe('VoiceML webhook validation and normalization', () => {
    it('validates the Twilio-compatible HMAC-SHA1 signature', () => {
        const url = 'https://connector.example.com/api/public/voiceml/events/webhook-id';
        const params = { CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed' };
        const payload = Object.keys(params).sort().reduce((body, key) => `${body}${key}${params[key]}`, url);
        const signature = createHmac('sha1', 'test-api-key').update(payload).digest('base64');
        expect(() => verifyVoiceMLSignature({ apiKey: 'test-api-key', url, params, suppliedSignature: signature })).not.toThrow();
        expect(() => verifyVoiceMLSignature({ apiKey: 'wrong-key', url, params, suppliedSignature: signature })).toThrow('signature is invalid');
        expect(() => verifyVoiceMLSignature({ apiKey: 'test-api-key', url, params, suppliedSignature: 'bad' })).toThrow();
    });

    it('normalizes a final transcription with track and sequence identity', () => {
        const event = normalizeVoiceMLWebhook({
            TranscriptionEvent: 'transcription-content',
            CallSid: CALL_SID,
            Track: 'inbound_track',
            SequenceId: '4',
            Timestamp: '2026-12-08T12:00:00.123456789Z',
            TranscriptionData: JSON.stringify({ transcript: 'Brown fox', confidence: 0.99 }),
        });
        expect(event).toMatchObject({
            type: 'transcription',
            providerCallId: CALL_SID,
            messageId: `${CALL_SID}:inbound_track:4`,
            text: 'Brown fox',
            track: 'inbound_track',
            final: true,
        });
        expect(event.startTime).toBe(Date.parse('2026-12-08T12:00:00.123456789Z'));
    });

    it('marks interim transcription events as non-final', () => {
        const event = normalizeVoiceMLWebhook({
            TranscriptionEvent: 'transcription-content',
            Final: 'false',
            CallSid: CALL_SID,
            TranscriptionData: JSON.stringify({ transcript: 'partial' }),
        });
        expect(event.final).toBe(false);
    });

    it('normalizes a completed recording callback', () => {
        const event = normalizeVoiceMLWebhook({
            CallSid: CALL_SID,
            RecordingSid: RECORDING_SID,
            RecordingStatus: 'completed',
            RecordingDuration: '12',
        });
        expect(event).toMatchObject({
            type: 'recording',
            providerCallId: CALL_SID,
            recordingSid: RECORDING_SID,
            status: 'completed',
            duration: 12,
        });
    });

    it('rejects unsupported events and malformed transcription JSON', () => {
        expect(() => normalizeVoiceMLWebhook({})).toThrow('Unsupported VoiceML event');
        expect(() => normalizeVoiceMLWebhook({ TranscriptionEvent: 'transcription-content', TranscriptionData: '{bad' })).toThrow('not valid JSON');
    });

    it('never expands more attachments than a message can carry', () => {
        const body = { MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', From: '+18025550191', To: '+16315550100', NumMedia: '1000000' };
        for (let index = 0; index < 12; index += 1) {
            body[`MediaUrl${index}`] = `https://voiceml.voicetel.com/media/${index}.jpg`;
        }
        const event = normalizeVoiceMLWebhook(body);
        expect(event.media).toHaveLength(10);
        expect(event.num_media).toBe(10);
    });
});
