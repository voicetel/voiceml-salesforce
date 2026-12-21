import { Call, Device, ErrorCode } from '@voicetel.com/voiceml-rtc';
import { describe, expect, it } from 'vitest';

// Adapter tests inject fake Devices and Calls. These tests check the methods
// and error codes on the actual npm release those fakes stand in for.
describe('installed VoiceML RTC SDK contract', () => {
    it.each(['on', 'register', 'connect', 'updateToken', 'destroy'])(
        'exposes Device.%s', method => {
            expect(typeof Device.prototype[method]).toBe('function');
        },
    );

    it.each(['on', 'status', 'accept', 'reject', 'disconnect', 'mute', 'hold', 'isOnHold', 'sendDigits'])(
        'exposes Call.%s', method => {
            expect(typeof Call.prototype[method]).toBe('function');
        },
    );

    it.each([
        'AccessTokenInvalidVoice',
        'AccessTokenExpiredVoice',
        'AuthenticationFailed',
        'AuthorizationTokenMissing',
        'Authorization',
        'AccessTokenSignatureValidationFailed',
        'NoValidAccount',
        'AccessTokenInvalid',
        'AccessTokenExpired',
        'AccessTokenExpirationTooLong',
    ])('exports a numeric %s code for token retry classification', name => {
        expect(Number.isInteger(ErrorCode[name])).toBe(true);
    });
});
