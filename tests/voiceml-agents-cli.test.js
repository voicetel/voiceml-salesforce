import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config.js';
import { run, UsageError } from '../scripts/voiceml-agents.mjs';

const ACCOUNT = `AC${'1'.repeat(32)}`;
const SECRET = 'cli-test-signing-secret';

describe('VOICEML_AGENTS provisioning CLI', () => {
    let directory;
    let file;
    let lines;
    const cli = (args, options = {}) => run([...args, '--file', file], {
        env: { VOICEML_SIGNING_KEY_SECRET: SECRET },
        out: (line) => lines.push(line),
        ...options,
    });
    const stored = async () => JSON.parse(await readFile(file, 'utf8'));
    const add = (identity, key = '2', extra = []) => cli(['add', identity, '--account', ACCOUNT, '--signing-key', `SK${key.repeat(32)}`, '--application', `AP${'3'.repeat(32)}`, ...extra]);

    beforeEach(async () => {
        directory = await mkdtemp(path.join(tmpdir(), 'voiceml-agents-cli-'));
        file = path.join(directory, 'nested', 'agents.json');
        lines = [];
    });

    afterEach(async () => {
        await rm(directory, { recursive: true, force: true });
    });

    it('adds an agent with a one-time access key that the connector accepts', async () => {
        await add('agent1');
        const accessKey = lines.at(-1);
        expect(accessKey).toMatch(/^[0-9a-f]{64}$/);
        const agents = await stored();
        expect(agents.agent1).toEqual({
            accountSid: ACCOUNT,
            signingKeySid: `SK${'2'.repeat(32)}`,
            signingKeySecret: SECRET,
            outgoingApplicationSid: `AP${'3'.repeat(32)}`,
            accessKeySha256: createHash('sha256').update(accessKey).digest('hex'),
        });
        expect(JSON.stringify(agents)).not.toContain(accessKey);
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(loadConfig({ VOICEML_AGENTS_FILE: file }).voicemlAgents.get('agent1').accountSid).toBe(ACCOUNT);
    });

    it('reads the signing secret from stdin and refuses to run without one', async () => {
        await cli(['add', 'agent1', '--account', ACCOUNT, '--signing-key', `SK${'2'.repeat(32)}`, '--application', `AP${'3'.repeat(32)}`, '--signing-secret-stdin'], {
            env: {},
            readStdin: async () => 'from-stdin\nignored',
        });
        expect((await stored()).agent1.signingKeySecret).toBe('from-stdin');
        await expect(cli(['set-signing-key', 'agent1', '--signing-key', `SK${'4'.repeat(32)}`], { env: {} })).rejects.toBeInstanceOf(UsageError);
    });

    it('rotates the access key, replaces the signing key and manages the SIP edge', async () => {
        await add('agent1');
        const before = (await stored()).agent1.accessKeySha256;
        await cli(['rotate-key', 'agent1']);
        expect((await stored()).agent1.accessKeySha256).not.toBe(before);
        expect((await stored()).agent1.accessKeySha256).toBe(createHash('sha256').update(lines.at(-1)).digest('hex'));

        await cli(['set-signing-key', 'agent1', '--signing-key', `SK${'4'.repeat(32)}`], { env: { VOICEML_SIGNING_KEY_SECRET: 'new-secret' } });
        expect((await stored()).agent1).toMatchObject({ signingKeySid: `SK${'4'.repeat(32)}`, signingKeySecret: 'new-secret' });

        await cli(['set-sip', 'agent1', '--sip-domain', 'sip.example.com', '--sip-server', 'wss://edge.example.com:8443']);
        expect((await stored()).agent1).toMatchObject({ sipDomain: 'sip.example.com', sipServer: 'wss://edge.example.com:8443' });
        await cli(['set-sip', 'agent1', '--clear']);
        expect((await stored()).agent1).not.toHaveProperty('sipDomain');
    });

    it('never writes a file the connector would refuse', async () => {
        await add('agent1');
        const before = await readFile(file, 'utf8');
        // Same signing key for a second agent.
        await expect(add('agent2')).rejects.toThrow('distinct key per agent');
        await expect(cli(['set-sip', 'agent1', '--sip-domain', 'sip.example.com'])).rejects.toThrow('needs sipServer');
        await expect(add('agent1', '5')).rejects.toThrow('already exists');
        await expect(cli(['rotate-key', 'nobody'])).rejects.toThrow('No agent nobody');
        expect(await readFile(file, 'utf8')).toBe(before);
    });

    it('lists and checks without printing secrets, removes agents, and hides malformed contents', async () => {
        await add('agent1', '2', ['--sip-domain', 'tenant.vml.voice.tel']);
        await add('agent2', '6');
        lines = [];
        await cli(['list']);
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain('sip=tenant.vml.voice.tel');
        expect(lines.join('\n')).not.toContain(SECRET);
        await cli(['check']);
        expect(lines.at(-1)).toBe('OK: 2 agents');
        await cli(['remove', 'agent2']);
        expect(Object.keys(await stored())).toEqual(['agent1']);

        await writeFile(file, `{"agent1": {"signingKeySecret": "${SECRET}"`);
        const error = await cli(['check']).catch((caught) => caught);
        expect(error.message).toContain('not valid JSON');
        expect(error.message).not.toContain(SECRET);
    });

    it('requires --file and rejects unknown commands', async () => {
        await expect(run(['list'], { out: () => {} })).rejects.toThrow('--file is required');
        await expect(cli(['frobnicate'])).rejects.toThrow('Unknown command');
    });
});
