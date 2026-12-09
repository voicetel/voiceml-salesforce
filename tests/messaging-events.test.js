import { describe, expect, it } from 'vitest';
import { normalizeVoiceMLWebhook } from '../server/voiceml-events.js';
import { CALLER_ID, CUSTOMER_NUMBER } from './helpers.js';

const SID = 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('VoiceML messaging event normalization', () => {
    it('normalizes an inbound MMS with ordered attachments', () => {
        const event = normalizeVoiceMLWebhook({
            MessageSid: SID,
            From: CUSTOMER_NUMBER,
            To: CALLER_ID,
            Body: 'Photo',
            NumMedia: '2',
            NumSegments: '1',
            MediaUrl0: 'https://voiceml.voicetel.com/media/MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
            MediaContentType0: 'image/jpeg',
            MediaUrl1: 'https://voiceml.voicetel.com/media/MEbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.pdf',
            MediaContentType1: 'application/pdf',
        });
        expect(event).toMatchObject({
            type: 'message',
            sid: SID,
            direction: 'inbound',
            status: 'received',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            num_media: 2,
        });
        expect(event.media.map((media) => media.content_type)).toEqual(['image/jpeg', 'application/pdf']);
        expect(event.media.map((media) => media.source_url)).toEqual([
            'https://voiceml.voicetel.com/media/MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
            'https://voiceml.voicetel.com/media/MEbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.pdf',
        ]);
    });

    it('normalizes delivery receipts separately from inbound messages', () => {
        const event = normalizeVoiceMLWebhook({
            MessageSid: SID,
            SmsStatus: 'delivered',
        });
        expect(event).toEqual({ type: 'message-status', sid: SID, status: 'delivered', error_code: null, error_message: null });
        const failed = normalizeVoiceMLWebhook({
            MessageSid: SID,
            MessageStatus: 'undelivered',
            ErrorCode: '21610',
            ErrorMessage: 'Attempt to send to unsubscribed recipient',
        });
        expect(failed).toMatchObject({ type: 'message-status', status: 'undelivered', error_code: 21610 });
    });

    it('accepts media-only MMS with no body', () => {
        const event = normalizeVoiceMLWebhook({
            MessageSid: SID,
            From: CUSTOMER_NUMBER,
            To: CALLER_ID,
            NumMedia: '1',
            MediaUrl0: 'https://voiceml.voicetel.com/media/MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
            MediaContentType0: 'image/jpeg',
        });
        expect(event.body).toBe('');
        expect(event.num_media).toBe(1);
    });
});
