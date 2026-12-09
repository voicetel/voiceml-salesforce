import { beforeEach, describe, expect, it } from 'vitest';
import { CALL_SID, CUSTOMER_NUMBER, initSdk, makeSdk, RECORDING_SID } from './helpers.js';

describe('VoiceML SDK call controls', () => {
    let context;
    beforeEach(async () => {
        context = makeSdk();
        await initSdk(context.sdk);
        await context.sdk.dial({ phoneNumber: CUSTOMER_NUMBER });
    });

    it('applies mute and hold to the real SIP session', async () => {
        const { sdk, softphone } = context;
        const call = sdk.getActiveCalls().activeCalls[0];
        const muted = await sdk.mute(call);
        expect(softphone.mute).toHaveBeenCalledWith('sip-outbound-1', true);
        expect(muted.isMuted).toBe(true);
        expect(call.callInfo.isMuted).toBe(true);
        await sdk.unmute(call);
        expect(softphone.mute).toHaveBeenLastCalledWith('sip-outbound-1', false);
        const held = await sdk.hold(call);
        expect(softphone.hold).toHaveBeenCalledWith('sip-outbound-1', true);
        expect(held.isCustomerOnHold).toBe(true);
        expect(call.callAttributes.isOnHold).toBe(true);
        await sdk.resume(call);
        expect(softphone.hold).toHaveBeenLastCalledWith('sip-outbound-1', false);
        expect(call.callInfo.isOnHold).toBe(false);
    });

    it('validates DTMF before touching the active call', async () => {
        const { sdk, softphone } = context;
        await sdk.sendDigits('42*#');
        expect(softphone.sendDigits).toHaveBeenCalledWith('sip-outbound-1', '42*#');
        await expect(sdk.sendDigits('11200')).resolves.toBeUndefined();
        await expect(sdk.sendDigits('DROP TABLE')).rejects.toThrow('invalid character');
        expect(softphone.sendDigits).toHaveBeenCalledTimes(2);
    });

    it('starts, pauses, and resumes recording using the derived VoiceML Call SID', async () => {
        const { sdk, api } = context;
        const call = sdk.getActiveCalls().activeCalls[0];
        const paused = await sdk.pauseRecording(call);
        expect(api.startRecording).toHaveBeenCalledWith(CALL_SID);
        expect(api.setRecordingPaused).toHaveBeenCalledWith(CALL_SID, true);
        expect(paused.isRecordingPaused).toBe(true);
        expect(call.callInfo.isRecordingPaused).toBe(true);
        await sdk.resumeRecording(call);
        expect(api.startRecording).toHaveBeenCalledTimes(1);
        expect(api.setRecordingPaused).toHaveBeenLastCalledWith(CALL_SID, false);
        expect(call.callInfo.isRecordingPaused).toBe(false);
    });

    it('publishes the recording location and creates scoped playback links', async () => {
        const { sdk, api, softphone } = context;
        const call = sdk.getActiveCalls().activeCalls[0];
        softphone.emit('recording', {
            sessionId: 'sip-outbound-1',
            recordingSid: RECORDING_SID,
            duration: 12.4,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(api.updateVoiceCall).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({
                recordingLocation: `https://connector.example.com/api/public/recordings/${RECORDING_SID}/content`,
                totalRecordingDuration: 12,
            }),
        );
        const result = await sdk.getSignedRecordingUrl(call.callInfo.recordingLocation || `https://connector.example.com/api/public/recordings/${RECORDING_SID}/content`, call.callId, 'salesforce-call-id');
        expect(result.success).toBe(true);
        expect(result.duration).toBe(12);
        expect(api.createRecordingLink).toHaveBeenCalledWith({
            recordingSid: RECORDING_SID,
            callSid: CALL_SID,
            callId: 'salesforce-call-id',
        });
    });

    it('routes partial and final transcripts to their respective SCRT resources', async () => {
        const { api, softphone } = context;
        softphone.emit('transcription', {
            sessionId: 'sip-outbound-1',
            text: 'partial words',
            track: 'inbound_track',
            final: false,
            startTime: 100,
            endTime: 200,
        });
        softphone.emit('transcription', {
            sessionId: 'sip-outbound-1',
            text: 'final words',
            track: 'outbound_track',
            final: true,
            startTime: 200,
            endTime: 400,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(api.sendRealtimeTranscript).toHaveBeenCalledWith(
            expect.anything(),
            'scv-test-1',
            [expect.objectContaining({ content: 'partial words', senderType: 'HUMAN_AGENT' })],
        );
        expect(api.createTranscript).toHaveBeenCalledWith(
            expect.anything(),
            'scv-test-1',
            expect.objectContaining({ content: 'final words', senderType: 'END_USER' }),
        );
    });

    it('maps server-delivered callbacks by VoiceML Call SID without a SIP session ID', async () => {
        const { api, softphone } = context;
        softphone.emit('transcription', {
            providerCallId: CALL_SID,
            messageId: `${CALL_SID}:inbound_track:8`,
            text: 'callback transcript',
            track: 'inbound_track',
            final: true,
        });
        softphone.emit('recording', {
            providerCallId: CALL_SID,
            recordingSid: RECORDING_SID,
            duration: 8,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(api.createTranscript).toHaveBeenCalledWith(
            expect.anything(),
            'scv-test-1',
            expect.objectContaining({ content: 'callback transcript', messageId: `${CALL_SID}:inbound_track:8` }),
        );
        expect(api.updateVoiceCall).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ recordingLocation: expect.stringContaining(RECORDING_SID) }),
        );
    });

    it('rejects recording control until a VoiceML Call SID is known', async () => {
        const { sdk } = context;
        sdk.calls.get('scv-test-1').providerCallId = null;
        await expect(sdk.pauseRecording(sdk.getActiveCalls().activeCalls[0])).rejects.toThrow('Call SID is not available');
    });
});
