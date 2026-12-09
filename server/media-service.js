import { createReadStream } from 'node:fs';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { HttpError } from './http.js';
import { createRecordingLink } from './recording-links.js';

// The only types allowed to render on the connector's own origin. Anything else
// is served as a download, whatever its declared type.
export const INLINE_MEDIA_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/gif',
    'audio/mpeg',
    'audio/x-wav',
    'audio/wav',
    'audio/mp4',
    'audio/ogg',
    'video/mp4',
]);

export function safeFilename(value) {
    return String(value || 'attachment').replace(/[^\x20-\x7e]|["\\/;]/g, '_').slice(0, 120) || 'attachment';
}

// Headers for media served on the connector's origin: passive types render,
// everything else downloads, and nothing served here can run script. Only a
// type this connector validated itself keeps its name on a download; anything
// else is labelled as plain bytes.
export function mediaResponseHeaders(contentType, filename, { trustedType = false } = {}) {
    const type = String(contentType || '').split(';')[0].trim().toLowerCase();
    const inline = INLINE_MEDIA_TYPES.has(type);
    return {
        'Content-Type': inline || (trustedType && type) ? type : 'application/octet-stream',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeFilename(filename)}"`,
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, no-store',
    };
}

const EXTENSIONS = new Map([
    ['image/jpeg', '.jpg'],
    ['image/png', '.png'],
    ['image/gif', '.gif'],
    ['application/pdf', '.pdf'],
    ['text/plain', '.txt'],
    ['audio/mpeg', '.mp3'],
    ['audio/x-wav', '.wav'],
    ['audio/wav', '.wav'],
    ['video/mp4', '.mp4'],
    ['text/vcard', '.vcf'],
    ['text/x-vcard', '.vcf'],
]);

export class MediaService {
    constructor({
        directory,
        maxBytes = 1048576,
        allowedTypes = new Set(EXTENSIONS.keys()),
        publicBaseUrl,
        secret,
        ttlSeconds = 86400,
        maxTracked = 5000,
        now = () => Date.now(),
    }) {
        this.directory = directory;
        this.maxBytes = maxBytes;
        this.allowedTypes = allowedTypes;
        this.publicBaseUrl = publicBaseUrl;
        this.secret = secret;
        this.ttlSeconds = ttlSeconds;
        this.maxTracked = maxTracked;
        this.now = now;
        this.originalUploads = new Map();
    }

    #validate(file) {
        if (!file?.buffer?.length) {
            throw new HttpError(400, 'An attachment is required', { code: 'ATTACHMENT_REQUIRED' });
        }
        if (file.buffer.length > this.maxBytes) {
            throw new HttpError(413, `Attachment exceeds the ${this.maxBytes}-byte limit`, { code: 'ATTACHMENT_TOO_LARGE' });
        }
        const contentType = String(file.mimetype || 'application/octet-stream').toLowerCase();
        if (!this.allowedTypes.has(contentType)) {
            throw new HttpError(415, `Attachment type ${contentType} is not allowed`, { code: 'ATTACHMENT_TYPE_NOT_ALLOWED' });
        }
        return contentType;
    }

    async upload(sessionToken, session, file, sessionStore) {
        const contentType = this.#validate(file);
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const id = `ME${randomBytes(16).toString('hex')}`;
        const filePath = path.join(this.directory, id + (EXTENSIONS.get(contentType) || '.bin'));
        await writeFile(filePath, file.buffer, { mode: 0o600, flag: 'wx' });
        const filename = safeFilename(file.originalname);
        // The carrier may fetch an MMS attachment long after the agent signs out,
        // so the link is not revoked with the session. It still expires on its own.
        const grant = sessionStore.createRecordingGrant(
            sessionToken,
            session,
            id,
            'mms-upload',
            this.ttlSeconds,
            { kind: 'upload', filePath, contentType, filename, revokable: false },
        );
        const sourceUrl = createRecordingLink({
            secret: this.secret,
            publicBaseUrl: this.publicBaseUrl,
            grantId: grant.id,
            expiresAt: grant.expiresAt,
        });
        const uploaded = {
            sid: id,
            source_url: sourceUrl,
            content_type: contentType,
            filename,
            size: file.buffer.length,
            storage: 'upload',
            filePath,
        };
        this.#track(sourceUrl, uploaded);
        return uploaded;
    }

    // Bounded: entries for long-gone uploads are of no use to a sync.
    #track(sourceUrl, uploaded) {
        this.originalUploads.set(sourceUrl, uploaded);
        while (this.originalUploads.size > this.maxTracked) {
            this.originalUploads.delete(this.originalUploads.keys().next().value);
        }
    }

    originalUpload(sourceUrl) {
        return this.originalUploads.get(sourceUrl) || null;
    }

    // Only an upload this connector itself stored is served from disk. Anything
    // else, whatever the caller claims about it, is remote media fetched from
    // VoiceML on demand.
    grantForView(sessionToken, session, media, sessionStore) {
        const original = this.originalUpload(media.sourceUrl);
        const extra = original
            ? {
                kind: 'upload',
                filePath: original.filePath,
                contentType: original.content_type,
                filename: original.filename,
                reuseKey: `view:upload:${original.filePath}`,
            }
            : {
                kind: 'remote',
                sourceUrl: media.sourceUrl,
                filename: media.filename,
                reuseKey: `view:remote:${media.sourceUrl}`,
            };
        const grant = sessionStore.createRecordingGrant(
            sessionToken,
            session,
            original?.sid || media.sid || randomBytes(16).toString('hex'),
            'mms-view',
            this.ttlSeconds,
            extra,
        );
        return createRecordingLink({
            secret: this.secret,
            publicBaseUrl: this.publicBaseUrl,
            grantId: grant.id,
            expiresAt: grant.expiresAt,
        });
    }

    // True only for a path inside the upload directory.
    #contains(filePath) {
        const relative = path.relative(path.resolve(this.directory), path.resolve(filePath));
        return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
    }

    // Supports full responses and single byte ranges, including a suffix range
    // such as bytes=-500 for the last 500 bytes.
    async serveUpload(grant, range) {
        if (!grant.filePath || !this.#contains(grant.filePath)) {
            throw new HttpError(404, 'Uploaded media no longer exists', { code: 'MEDIA_NOT_FOUND' });
        }
        const filePath = grant.filePath;
        let info;
        try {
            info = await stat(filePath);
        } catch {
            throw new HttpError(404, 'Uploaded media no longer exists', { code: 'MEDIA_NOT_FOUND' });
        }
        const size = info.size;
        let start = 0;
        let end = Math.max(0, size - 1);
        let status = 200;
        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (!match || (!match[1] && !match[2])) {
                throw new HttpError(416, 'Requested range is not satisfiable', { code: 'INVALID_RANGE' });
            }
            if (!match[1]) {
                const suffix = Number(match[2]);
                start = Math.max(0, size - suffix);
            } else {
                start = Number(match[1]);
                end = match[2] ? Number(match[2]) : Math.max(0, size - 1);
            }
            if (start > end || start >= size) {
                throw new HttpError(416, 'Requested range is not satisfiable', { code: 'INVALID_RANGE' });
            }
            end = Math.min(end, size - 1);
            status = 206;
        }
        return {
            status,
            headers: {
                ...mediaResponseHeaders(grant.contentType, grant.filename, { trustedType: true }),
                'Content-Length': String(end - start + 1),
                'Accept-Ranges': 'bytes',
                ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
            },
            stream: createReadStream(filePath, { start, end }),
        };
    }

    // Deletes upload files older than the retention period. Their links died with
    // the grants that signed them, so nothing can still be serving them.
    async sweepExpired({ retentionSeconds, now = this.now } = {}) {
        if (!(retentionSeconds > 0)) {
            return 0;
        }
        const cutoff = now() - retentionSeconds * 1000;
        let entries;
        try {
            entries = await readdir(this.directory);
        } catch {
            return 0;
        }
        let removed = 0;
        for (const name of entries) {
            const filePath = path.join(this.directory, name);
            try {
                const info = await stat(filePath);
                if (!info.isFile() || info.mtimeMs >= cutoff) {
                    continue;
                }
                await unlink(filePath);
            } catch {
                continue;
            }
            for (const [sourceUrl, upload] of this.originalUploads) {
                if (upload.filePath === filePath) {
                    this.originalUploads.delete(sourceUrl);
                }
            }
            removed += 1;
        }
        return removed;
    }
}
