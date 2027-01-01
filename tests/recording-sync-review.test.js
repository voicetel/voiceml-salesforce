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

    it('retains aliases supplied with a replacement registration', async () => {
        const nextSid = `CA${'e'.repeat(32)}`;
        await state.run('UPDATE call_links SET call_sid = NULL');
        await sync.attachCallSid(session, 'call-1', nextSid, {
            previousRegistrations: [{ callSid: CALL_SID, registrationSequence: 1 }],
            registrationSequence: 2,
        });
        const alias = await state.get('SELECT call_sid, link_key FROM call_sid_aliases WHERE agent_key = ? AND call_sid = ?', session.agentKey, CALL_SID);
        expect(alias.call_sid).toBe(CALL_SID);
        expect(await sync.record(session, { ...event(OTHER_RECORDING), providerCallId: CALL_SID })).toBe(true);
        const recording = await state.get('SELECT voice_call_id FROM recording_jobs WHERE recording_sid = ?', OTHER_RECORDING);
        expect(recording.voice_call_id).toBe('0LQ000000000000AAA');
    });

    it('keeps old Call SID aliases without allowing stale reattachment', async () => {
        const nextSid = `CA${'d'.repeat(32)}`;
        await sync.attachCallSid(session, 'call-1', nextSid);
        expect(await sync.record(session, { ...event(OTHER_RECORDING), providerCallId: CALL_SID })).toBe(true);
        const recording = await state.get('SELECT voice_call_id FROM recording_jobs WHERE recording_sid = ?', OTHER_RECORDING);
        expect(recording.voice_call_id).toBe('0LQ000000000000AAA');

        await expect(sync.attachCallSid(session, 'call-1', CALL_SID, { registrationSequence: 1 })).rejects.toMatchObject({ code: 'CALL_SID_CONFLICT' });
        const link = await state.get('SELECT call_sid FROM call_links WHERE agent_key = ?', session.agentKey);
        expect(link.call_sid).toBe(nextSid);
        const resolved = await sync.resolveCall(session.agentKey, CALL_SID);
        expect(resolved.vendorCallKey).toBe('call-1');
    });

    it('orders repeated SID changes and allows an explicit newer return', async () => {
        const secondSid = `CA${'2'.repeat(32)}`;
        const thirdSid = `CA${'3'.repeat(32)}`;
        await sync.attachCallSid(session, 'call-1', secondSid, { registrationSequence: 2 });
        await sync.attachCallSid(session, 'call-1', thirdSid, {
            registrationSequence: 3,
            previousRegistrations: [
                { callSid: CALL_SID, registrationSequence: 1 },
                { callSid: secondSid, registrationSequence: 2 },
            ],
        });
        await expect(sync.attachCallSid(session, 'call-1', secondSid, { registrationSequence: 2 })).rejects.toMatchObject({ code: 'CALL_SID_CONFLICT' });
        await sync.attachCallSid(session, 'call-1', CALL_SID, { registrationSequence: 4 });
        const link = await state.get('SELECT call_sid, registration_sequence FROM call_links WHERE agent_key = ?', session.agentKey);
        expect(link).toEqual({ call_sid: CALL_SID, registration_sequence: 4 });
    });

    it('rejects cross-call aliases and completes pending registrations when the link arrives', async () => {
        const pendingSid = `CA${'4'.repeat(32)}`;
        await expect(sync.attachCallSid(session, 'pending-call', pendingSid, { registrationSequence: 1 })).resolves.toEqual({ pending: true });
        await sync.link(session, { vendorCallKey: 'pending-call', voiceCallId: '0LQ000000000000BBB', tenant: {} });
        const pendingLink = await state.get('SELECT call_sid, vendor_call_key FROM call_links WHERE agent_key = ? AND vendor_call_key = ?', session.agentKey, 'pending-call');
        expect(pendingLink).toEqual({ call_sid: pendingSid, vendor_call_key: 'pending-call' });
        await expect(sync.attachCallSid(session, 'call-1', pendingSid, { registrationSequence: 2 })).rejects.toMatchObject({ code: 'CALL_SID_CONFLICT' });
    });
});
