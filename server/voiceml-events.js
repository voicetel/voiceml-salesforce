import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.js';

const MAX_MEDIA_ITEMS = 10;

export function verifyVoiceMLSignature({ apiKey, url, params, suppliedSignature }) {
    const payload = Object.keys(params || {})
        .sort()
        .reduce((message, key) => `${message}${key}${params[key]}`, url);
    const expected = createHmac('sha1', apiKey).update(payload).digest('base64');
    const expectedBytes = Buffer.from(expected);
    const suppliedBytes = Buffer.from(suppliedSignature || '');
    if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
        throw new HttpError(403, 'VoiceML webhook signature is invalid', { code: 'INVALID_WEBHOOK_SIGNATURE' });
    }
}

function parseTranscriptionData(value) {
    if (!value) {
        return {};
    }
    try {
        return JSON.parse(value);
    } catch {
        throw new HttpError(400, 'TranscriptionData is not valid JSON', { code: 'INVALID_TRANSCRIPTION_DATA' });
    }
}

export function normalizeVoiceMLWebhook(body) {
    if (body.MessageSid && !body.TranscriptionEvent && !body.RecordingSid) {
        const status = body.MessageStatus || (body.SmsStatus && body.SmsStatus !== 'received' ? body.SmsStatus : undefined);
        const media = [];
        // A message carries at most ten attachments; never loop on a larger claim.
        const count = Math.min(Number.parseInt(body.NumMedia || '0', 10) || 0, MAX_MEDIA_ITEMS);
        for (let index = 0; index < count; index += 1) {
            media.push({
                source_url: body[`MediaUrl${index}`],
                content_type: body[`MediaContentType${index}`] || 'application/octet-stream',
                filename: `attachment-${index + 1}`,
                storage: 'remote',
            });
        }
        if (status) {
            return {
                type: 'message-status',
                sid: body.MessageSid,
                status: status.toLowerCase(),
                error_code: body.ErrorCode ? Number(body.ErrorCode) : null,
                error_message: body.ErrorMessage || null,
            };
        }
        return {
            type: 'message',
            sid: body.MessageSid,
            direction: 'inbound',
            status: 'received',
            from: body.From,
            to: body.To,
            body: body.Body || '',
            num_segments: Number(body.NumSegments || 1),
            num_media: count,
            media,
            opt_out_type: body.OptOutType || '',
        };
    }
    if (body.TranscriptionEvent) {
        const data = parseTranscriptionData(body.TranscriptionData);
        return {
            type: 'transcription',
            providerCallId: body.CallSid,
            messageId: `${body.CallSid}:${body.Track || 'unknown'}:${body.SequenceId || '0'}`,
            text: data.transcript || data.text || '',
            track: body.Track,
            final: body.TranscriptionEvent === 'transcription-content' && !/^false$/i.test(body.Final || ''),
            startTime: Date.parse(body.Timestamp) || undefined,
            endTime: Date.parse(body.Timestamp) || undefined,
            timestamp: body.Timestamp,
            rawEvent: body.TranscriptionEvent,
        };
    }
    if (body.RecordingSid) {
        return {
            type: 'recording',
            providerCallId: body.CallSid,
            recordingSid: body.RecordingSid,
            status: body.RecordingStatus,
            duration: Number(body.RecordingDuration),
            recordingUrl: body.RecordingUrl,
            track: body.RecordingTrack,
            startTime: body.RecordingStartTime,
        };
    }
    throw new HttpError(400, 'Unsupported VoiceML event', { code: 'UNSUPPORTED_EVENT' });
}
