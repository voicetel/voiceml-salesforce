import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Keeps the Pub/Sub replay id of the last event this connector finished with,
// so a restart resumes after it instead of at the live tip. One small JSON
// file, replaced atomically.
export class FileReplayStore {
    constructor({ filePath, topicName }) {
        this.filePath = filePath;
        this.topicName = topicName;
        this.writing = null;
        this.queued = null;
    }

    // Creates the directory and proves it is writable, so a deployment whose
    // replay directory cannot be written is reported once at startup instead
    // of silently losing its position on every event. Throws on failure.
    async prepare() {
        const directory = path.dirname(this.filePath);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const probe = path.join(directory, `.replay-write-test-${process.pid}`);
        await writeFile(probe, '', { mode: 0o600 });
        await rm(probe, { force: true });
    }

    // Forgets the stored position, for example when Salesforce refused it:
    // keeping it would make every restart retry the same refused id.
    async clear() {
        this.queued = null;
        if (this.writing) {
            await this.writing.catch(() => {});
        }
        await rm(this.filePath, { force: true });
        await rm(`${this.filePath}.${process.pid}.tmp`, { force: true });
    }

    async load() {
        let text;
        try {
            text = await readFile(this.filePath, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') {
                return null;
            }
            throw error;
        }
        let stored;
        try {
            stored = JSON.parse(text);
        } catch {
            return null;
        }
        // A replay id means nothing on another topic.
        if (stored?.topicName !== this.topicName || typeof stored.replayId !== 'string') {
            return null;
        }
        const replayId = Buffer.from(stored.replayId, 'base64');
        return replayId.length > 0 ? replayId : null;
    }

    // Saves are coalesced: while one is being written only the newest value
    // waits, so a burst of events costs at most two writes.
    save(replayId) {
        this.queued = Buffer.from(replayId);
        if (!this.writing) {
            this.writing = this.#drain().finally(() => {
                this.writing = null;
            });
        }
        return this.writing;
    }

    async #drain() {
        while (this.queued) {
            const replayId = this.queued;
            this.queued = null;
            await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
            const temporary = `${this.filePath}.${process.pid}.tmp`;
            await writeFile(temporary, JSON.stringify({
                topicName: this.topicName,
                replayId: replayId.toString('base64'),
                savedAt: new Date().toISOString(),
            }), { mode: 0o600 });
            await rename(temporary, this.filePath);
        }
    }

    // Resolves once every save requested so far is on disk.
    async flush() {
        while (this.writing) {
            await this.writing;
        }
    }
}
