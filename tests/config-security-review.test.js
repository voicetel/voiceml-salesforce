import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, reloadAgents } from '../server/config.js';

function agent(overrides = {}) {
    return {
        accountSid: `AC${'1'.repeat(32)}`,
        signingKeySid: `SK${'1'.repeat(32)}`,
        signingKeySecret: 'test-signing-secret',
        outgoingApplicationSid: `AP${'3'.repeat(32)}`,
        accessKeySha256: 'a'.repeat(64),
        ...overrides,
    };
}

describe('production-review configuration hardening', () => {
    it('keeps the operator API disabled for absent or blank tokens', () => {
        expect(loadConfig({}).operatorApiToken).toBeNull();
        expect(loadConfig({ OPERATOR_API_TOKEN: '' }).operatorApiToken).toBeNull();
        expect(loadConfig({ OPERATOR_API_TOKEN: '   ' }).operatorApiToken).toBeNull();
    });

    it('rejects short, placeholder, and predictable operator tokens', () => {
        for (const token of [
            'too-short',
            'replace-with-a-long-random-value',
            'CHANGE-ME',
            'x'.repeat(32),
        ]) {
            expect(() => loadConfig({ OPERATOR_API_TOKEN: token })).toThrow('OPERATOR_API_TOKEN');
        }
    });

    it('accepts a high-entropy token without changing its value', () => {
        const token = 'operator-review-token-0123456789abcdef';
        expect(loadConfig({ OPERATOR_API_TOKEN: `  ${token}  ` }).operatorApiToken).toBe(token);
    });

    it('reloads a file-backed agent snapshot atomically', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-config-review-'));
        try {
            const file = path.join(directory, 'agents.json');
            await writeFile(file, JSON.stringify({ agent1: agent() }));
            const config = loadConfig({ VOICEML_AGENTS_FILE: file });
            const liveAgents = config.voicemlAgents;
            expect(config.voicemlAgentsFile).toBe(file);
            expect(liveAgents.has('agent1')).toBe(true);

            await writeFile(file, JSON.stringify({
                agent2: agent({
                    signingKeySid: `SK${'2'.repeat(32)}`,
                    accessKeySha256: 'b'.repeat(64),
                }),
            }));
            expect(config.reloadAgents()).toBe(liveAgents);
            expect(liveAgents.has('agent1')).toBe(false);
            expect(liveAgents.has('agent2')).toBe(true);

            await writeFile(file, '{not valid JSON');
            expect(() => reloadAgents(config)).toThrow('VOICEML_AGENTS');
            expect([...liveAgents.keys()]).toEqual(['agent2']);

            await writeFile(file, JSON.stringify({
                agent3: agent({
                    signingKeySid: `SK${'3'.repeat(32)}`,
                    accessKeySha256: 'c'.repeat(64),
                }),
                agent4: agent({
                    signingKeySid: `SK${'4'.repeat(32)}`,
                    accessKeySha256: 'c'.repeat(64),
                }),
            }));
            expect(() => config.reloadAgents()).toThrow('distinct access key per agent');
            expect([...liveAgents.keys()]).toEqual(['agent2']);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('refuses to reload inline agent configuration as though it were a file', () => {
        const config = loadConfig({ VOICEML_AGENTS: JSON.stringify({ agent1: agent() }) });
        expect(config.voicemlAgentsFile).toBeNull();
        expect(() => config.reloadAgents()).toThrow('VOICEML_AGENTS_FILE');
    });
});
