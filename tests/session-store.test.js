import { describe, expect, it } from 'vitest';
import { SessionStore } from '../server/session-store.js';
import { RECORDING_SID, sessionCredentials } from './helpers.js';

describe('server session and recording grants', () => {
    it('requires both the bearer token and CSRF token', () => {
        const store = new SessionStore();
        const session = store.create(sessionCredentials());
        expect(store.get(session.sessionToken, session.csrfToken).accountSid).toBe(session.accountSid);
        expect(() => store.get(session.sessionToken, 'wrong')).toThrow('session is missing');
        expect(() => store.get('wrong', session.csrfToken)).toThrow('session is missing');
    });

    it('expires sessions and revokes recording grants on logout', () => {
        let time = 1000;
        const store = new SessionStore({ ttlSeconds: 10, now: () => time });
        const session = store.create(sessionCredentials());
        const grant = store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'voice-call', 30);
        expect(store.getRecordingGrant(grant.id).recordingSid).toBe(RECORDING_SID);
        store.destroy(session.sessionToken);
        expect(() => store.get(session.sessionToken, session.csrfToken)).toThrow();
        expect(() => store.getRecordingGrant(grant.id)).toThrow('invalid or expired');
    });

    it('expires grants independently of the agent session', () => {
        let time = 1000;
        const store = new SessionStore({ now: () => time });
        const session = store.create(sessionCredentials());
        const grant = store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'voice-call', 5);
        time += 5001;
        expect(() => store.getRecordingGrant(grant.id)).toThrow('invalid or expired');
        expect(store.get(session.sessionToken, session.csrfToken)).toBeTruthy();
    });

    it('resolves a live session by token alone, and nothing once it is gone', () => {
        let time = 1000;
        const store = new SessionStore({ ttlSeconds: 10, now: () => time });
        const session = store.create(sessionCredentials());
        expect(store.getByToken(session.sessionToken).accountSid).toBe(session.accountSid);
        expect(store.getByToken('unknown')).toBeNull();
        time += 10001;
        expect(store.getByToken(session.sessionToken)).toBeNull();
        const again = store.create(sessionCredentials());
        store.destroy(again.sessionToken);
        expect(store.getByToken(again.sessionToken)).toBeNull();
    });

    it('reuses a live grant and releases only what a logout should', () => {
        let time = 1000;
        const store = new SessionStore({ now: () => time });
        const session = store.create(sessionCredentials());
        const recording = 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        const view = { kind: 'remote', sourceUrl: 'https://voiceml.voicetel.com/media/x.jpg', reuseKey: 'view:remote:x' };
        const first = store.createRecordingGrant(session.sessionToken, session, recording, 'mms-view', 30, view);
        expect(store.createRecordingGrant(session.sessionToken, session, recording, 'mms-view', 30, view).id).toBe(first.id);
        // A carrier link is served from disk: it needs no credentials and outlives the session.
        const carrier = store.createRecordingGrant(session.sessionToken, session, 'MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'mms-upload', 30, { kind: 'upload', filePath: '/tmp/x.jpg', revokable: false });
        expect(store.getRecordingGrant(carrier.id)).not.toHaveProperty('apiKey');
        expect(store.getRecordingGrant(first.id).recordingSid).toBe(recording);
        store.destroy(session.sessionToken);
        expect(() => store.getRecordingGrant(first.id)).toThrow('invalid or expired');
        expect(store.getRecordingGrant(carrier.id).kind).toBe('upload');
        time += 30001;
        expect(() => store.getRecordingGrant(carrier.id)).toThrow('invalid or expired');
    });

    it('prunes expired grants without disturbing longer-lived ones', () => {
        let time = 1000;
        const store = new SessionStore({ now: () => time });
        const session = store.create(sessionCredentials());
        for (let index = 0; index < 500; index += 1) {
            store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'playback', 10, {});
        }
        const day = store.createRecordingGrant(session.sessionToken, session, RECORDING_SID, 'mms-upload', 86400, { kind: 'upload' });
        time += 10001;
        expect(store.getRecordingGrant(day.id).kind).toBe('upload');
        expect(store.recordingGrants.size).toBe(1);
        expect(store.activeCount()).toBe(1);
    });
});
