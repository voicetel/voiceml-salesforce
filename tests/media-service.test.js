import { mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MediaService } from '../server/media-service.js';
import { SessionStore } from '../server/session-store.js';
import { sessionCredentials, testState } from './helpers.js';

const drain = async (stream) => {
    let text = '';
    for await (const chunk of stream) {
        text += chunk.toString();
    }
    return text;
};

describe('MMS media service', () => {
    let directory;
    let state;
    let service;
    let sessions;
    let session;
    beforeEach(async () => {
        directory = await mkdtemp(path.join(tmpdir(), 'voiceml-media-test-'));
        state = await testState();
        sessions = new SessionStore({ state });
        session = await sessions.create(sessionCredentials());
        service = new MediaService({
            state,
            directory,
            maxBytes: 8,
            publicBaseUrl: 'https://connector.example.com',
            secret: 'test-secret',
            ttlSeconds: 60,
        });
    });
    afterEach(async () => {
        await state.close();
        await rm(directory, { recursive: true, force: true });
    });

    it('stores an upload, signs its URL, and serves full and ranged content', async () => {
        const uploaded = await service.upload(session.sessionToken, session, {
            buffer: Buffer.from('abcdefgh'),
            mimetype: 'text/plain',
            originalname: 'notes.txt',
        }, sessions);
        expect(uploaded.sid).toMatch(/^ME[0-9a-f]{32}$/);
        expect(uploaded.source_url).toContain('/api/public/recordings/');
        expect(uploaded.content_type).toBe('text/plain');
        expect(await service.originalUpload(uploaded.source_url)).toEqual(uploaded);
        expect(await service.originalUpload('https://connector.example.com/api/public/recordings/none/content')).toBeNull();
        const grantId = new URL(uploaded.source_url).pathname.split('/').at(-2);
        const grant = await sessions.getRecordingGrant(grantId);
        expect(grant.kind).toBe('upload');
        const full = await service.serveUpload(grant);
        expect(full.status).toBe(200);
        expect(full.headers['Content-Length']).toBe('8');
        expect(await readFile(grant.filePath, 'utf8')).toBe('abcdefgh');
        const ranged = await service.serveUpload(grant, 'bytes=2-4');
        expect(ranged.status).toBe(206);
        expect(ranged.headers['Content-Range']).toBe('bytes 2-4/8');
        expect(ranged.headers['Content-Length']).toBe('3');
    });

    it('rejects oversized and unsupported attachments before writing a file', async () => {
        await expect(service.upload(session.sessionToken, session, {
            buffer: Buffer.from('too-large'),
            mimetype: 'text/plain',
            originalname: 'large.txt',
        }, sessions)).rejects.toMatchObject({ status: 413 });
        await expect(service.upload(session.sessionToken, session, {
            buffer: Buffer.from('x'),
            mimetype: 'application/x-msdownload',
            originalname: 'unsafe.exe',
        }, sessions)).rejects.toMatchObject({ status: 415 });
    });

    it('rejects an unsatisfiable range', async () => {
        const uploaded = await service.upload(session.sessionToken, session, {
            buffer: Buffer.from('abc'),
            mimetype: 'text/plain',
            originalname: 'small.txt',
        }, sessions);
        const grantId = new URL(uploaded.source_url).pathname.split('/').at(-2);
        const grant = await sessions.getRecordingGrant(grantId);
        await expect(service.serveUpload(grant, 'bytes=99-100')).rejects.toThrow('not satisfiable');
    });

    it('answers 404 for a file that is gone and honours a suffix range', async () => {
        const uploaded = await service.upload(session.sessionToken, session, { buffer: Buffer.from('abcdef'), mimetype: 'text/plain', originalname: 'tail.txt' }, sessions);
        const grant = await sessions.getRecordingGrant(new URL(uploaded.source_url).pathname.split('/').at(-2));
        const tail = await service.serveUpload(grant, 'bytes=-2');
        expect(tail.status).toBe(206);
        expect(tail.headers['Content-Range']).toBe('bytes 4-5/6');
        expect(await drain(tail.stream)).toBe('ef');
        await rm(grant.filePath);
        await expect(service.serveUpload(grant)).rejects.toMatchObject({ status: 404, code: 'MEDIA_NOT_FOUND' });
    });

    it('deletes upload files past retention and forgets them', async () => {
        const old = await service.upload(session.sessionToken, session, { buffer: Buffer.from('old'), mimetype: 'text/plain', originalname: 'old.txt' }, sessions);
        const past = new Date(Date.now() - 10 * 86400 * 1000);
        await utimes(old.filePath, past, past);
        const recent = await service.upload(session.sessionToken, session, { buffer: Buffer.from('new'), mimetype: 'text/plain', originalname: 'new.txt' }, sessions);
        expect(await service.sweepExpired({ retentionSeconds: 60 })).toBe(1);
        expect(await service.originalUpload(old.source_url)).toBeNull();
        expect(await service.originalUpload(recent.source_url)).toEqual(recent);
        expect(await service.sweepExpired({ retentionSeconds: 60 })).toBe(0);
    });

    it('remembers an upload across a restart, so its link still resolves', async () => {
        const filePath = path.join(directory, 'state.sqlite');
        const media = path.join(directory, 'media');
        const options = { maxBytes: 64, publicBaseUrl: 'https://connector.example.com', secret: 'test-secret', ttlSeconds: 60 };
        const before = await testState(filePath);
        const beforeSessions = new SessionStore({ state: before });
        const beforeSession = await beforeSessions.create(sessionCredentials());
        const uploaded = await new MediaService({ state: before, directory: media, ...options }).upload(beforeSession.sessionToken, beforeSession, {
            buffer: Buffer.from('abcdefgh'),
            mimetype: 'text/plain',
            originalname: 'notes.txt',
        }, beforeSessions);
        await before.close();

        const after = await testState(filePath);
        try {
            const afterSessions = new SessionStore({ state: after });
            const again = new MediaService({ state: after, directory: media, ...options });
            expect(await again.originalUpload(uploaded.source_url)).toEqual(uploaded);
            // The carrier may fetch the attachment after the restart.
            const grant = await afterSessions.getRecordingGrant(new URL(uploaded.source_url).pathname.split('/').at(-2));
            expect(await drain((await again.serveUpload(grant)).stream)).toBe('abcdefgh');
            await afterSessions.destroy(beforeSession.sessionToken);
            expect(await afterSessions.getRecordingGrant(new URL(uploaded.source_url).pathname.split('/').at(-2))).toMatchObject({ kind: 'upload' });
        } finally {
            await after.close();
        }
    });

    it('never serves a file outside its own directory, whatever a grant names', async () => {
        await expect(service.serveUpload({ filePath: '/etc/hostname', contentType: 'text/plain' })).rejects.toThrow('no longer exists');
        await expect(service.serveUpload({ filePath: path.join(directory, '..', 'escape.txt') })).rejects.toThrow('no longer exists');
    });

    it('serves only passive types inline and never lets served media run script', async () => {
        const uploaded = await service.upload(session.sessionToken, session, { buffer: Buffer.from('%PDF-1'), mimetype: 'application/pdf', originalname: 'quote"x.pdf' }, sessions);
        const grant = await sessions.getRecordingGrant(new URL(uploaded.source_url).pathname.split('/').at(-2));
        const served = await service.serveUpload(grant);
        served.stream.destroy();
        expect(served.headers['Content-Type']).toBe('application/pdf');
        expect(served.headers['Content-Disposition']).toBe('attachment; filename="quote_x.pdf"');
        expect(served.headers['Content-Security-Policy']).toContain('sandbox');
    });

    it('views a claimed upload as remote media unless the connector stored it itself', async () => {
        const forged = { sourceUrl: 'https://connector.example.com/x', filePath: '/etc/passwd', storage: 'upload', contentType: 'text/html' };
        await service.grantForView(session.sessionToken, session, forged, sessions);
        const grants = await state.all('SELECT value FROM grants');
        expect(grants).toHaveLength(1);
        const grant = state.open(grants[0].value);
        expect(grant.kind).toBe('remote');
        expect(grant.filePath).toBeUndefined();
        expect(grant.contentType).toBeUndefined();
    });
});
