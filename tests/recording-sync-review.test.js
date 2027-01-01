import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordingSync } from '../server/recording-sync.js';
import { SessionStore } from '../server/session-store.js';
import { CALL_SID, RECORDING_SID, sessionCredentials, testState } from './helpers.js';

const OTHER_RECORDING = `RE${'c'.repeat(32)}`;
const event = (recordingSid) => ({
    type: 'recording',
    recordingSid,
    providerCallId: CALL_SID,
    status: 'completed',
    duration: 12,
});

describe('recording synchronization review', () => {
    let state;
    let sessionStore;
    let session;
    let scvClient;
    let sync;

    beforeEach(async () => {
        state = await testState();
        sessionStore = new SessionStore({ state });
        const created = await sessionStore.create(sessionCredentials());
        session = await sessionStore.getByToken(created.sessionToken);
        scvClient = { updateVoiceCall: vi.fn(async () => ({ data: { success: true } })) };
        sync = new RecordingSync({
            state,
            sessionStore,
            scvClient,
            publicBaseUrl: 'https://connector.example.com',
            recordingLinkSecret: 'test-only-recording-link-secret',
            retryBaseDelayMs: 1,
        });
        await sync.link(session, { vendorCallKey: 'call-1', voiceCallId: '0LQ000000000000AAA', tenant: {} });
        await sync.attachCallSid(session, 'call-1', CALL_SID);
    });

    afterEach(async () => {
        sync.stop();
        await state.close();
    });

    it('does not let a stale recording overwrite a newer durable job', async () => {
        expect(await sync.record(session, event(RECORDING_SID))).toBe(true);
        expect(await sync.record(session, event(OTHER_RECORDING))).toBe(true);
        await sync.kick();
        expect(scvClient.updateVoiceCall).toHaveBeenCalledOnce();
        const rows = await state.all('SELECT recording_sid, synced FROM recording_jobs ORDER BY recording_sid');
        expect(rows).toEqual(expect.arrayContaining([
            { recording_sid: RECORDING_SID, synced: -2 },
            { recording_sid: OTHER_RECORDING, synced: 1 },
        ]));
    });

    it('joins duplicate callbacks without resetting retry state', async () => {
        scvClient.updateVoiceCall.mockRejectedValueOnce(new Error('temporary'));
        expect(await sync.record(session, event(RECORDING_SID))).toBe(true);
        expect(await sync.record(session, event(RECORDING_SID))).toBe(true);
        await sync.kick();
        await new Promise((resolve) => setTimeout(resolve, 10));
        await sync.kick();
        expect(scvClient.updateVoiceCall).toHaveBeenCalledTimes(2);
        const row = await state.get('SELECT attempts, synced FROM recording_jobs WHERE recording_sid = ?', RECORDING_SID);
        expect(row).toEqual({ attempts: 1, synced: 1 });
    });
});
