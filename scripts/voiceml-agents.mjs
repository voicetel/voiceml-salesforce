#!/usr/bin/env node
// Manages the VOICEML_AGENTS file (VOICEML_AGENTS_FILE) without hand-editing
// JSON or hashing access keys by hand:
//
//   npm run agents -- list        --file data/agents.json
//   npm run agents -- add agent1  --file data/agents.json --account AC… --signing-key SK… --application AP… [--sip-domain …] [--sip-server wss://…]
//   npm run agents -- rotate-key agent1 --file data/agents.json
//   npm run agents -- set-signing-key agent1 --file data/agents.json --signing-key SK…
//   npm run agents -- set-sip agent1 --file data/agents.json [--sip-domain …] [--sip-server …] | --clear
//   npm run agents -- remove agent1 --file data/agents.json
//   npm run agents -- check       --file data/agents.json
//
// The signing-key secret is never taken from the command line, where other
// users can read it: it comes from VOICEML_SIGNING_KEY_SECRET or, with
// --signing-secret-stdin, from the first line of standard input. A generated
// agent access key is printed once to standard output and only its SHA-256
// hash is stored. Every write is validated exactly as the connector validates
// at startup, and replaces the file atomically with owner-only permissions.
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseAgents } from '../server/config.js';

const USAGE = `Usage: npm run agents -- <command> [identity] --file <agents.json> [options]

Commands:
  list                    Show identities and their bindings (no secrets)
  add <identity>          Add an agent and print its new access key once
  rotate-key <identity>   Replace an agent's access key and print the new one once
  set-signing-key <id>    Replace an agent's signing key (secret from VOICEML_SIGNING_KEY_SECRET or --signing-secret-stdin)
  set-sip <identity>      Set or --clear the agent's trusted SIP domain/edge
  remove <identity>       Remove an agent
  check                   Validate the file as the connector would

Options:
  --file <path>           The VOICEML_AGENTS_FILE to read and write (required)
  --account <AC…>         VoiceML account SID (add)
  --signing-key <SK…>     Signing-key SID (add, set-signing-key)
  --application <AP…>     Outgoing TwiML application SID (add)
  --sip-domain <host>     Trusted SIP registration domain (add, set-sip)
  --sip-server <wss://…>  Trusted SIP edge (add, set-sip)
  --clear                 Remove the SIP domain and edge (set-sip)
  --signing-secret-stdin  Read the signing-key secret from standard input
`;

export class UsageError extends Error {}

function hash(accessKey) {
    return createHash('sha256').update(accessKey).digest('hex');
}

function newAccessKey() {
    return randomBytes(32).toString('hex');
}

async function readAgents(file) {
    let text;
    try {
        text = await readFile(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            return {};
        }
        throw error;
    }
    let parsed;
    try {
        parsed = text.trim() ? JSON.parse(text) : {};
    } catch {
        // JSON.parse quotes the text around the error, which holds secrets.
        throw new UsageError(`${file} is not valid JSON`);
    }
    parseAgents(JSON.stringify(parsed));
    return parsed;
}

async function writeAgents(file, agents) {
    // Validated first: the connector must never be handed a file it refuses.
    parseAgents(JSON.stringify(agents));
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temporary, `${JSON.stringify(agents, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
}

async function signingSecret(values, { env, readStdin }) {
    const secret = values['signing-secret-stdin'] ? (await readStdin()).split(/\r?\n/)[0] : env.VOICEML_SIGNING_KEY_SECRET;
    if (!secret) {
        throw new UsageError('Provide the signing-key secret in VOICEML_SIGNING_KEY_SECRET or with --signing-secret-stdin');
    }
    return secret;
}

function sipFields(values) {
    return {
        ...(values['sip-domain'] ? { sipDomain: values['sip-domain'] } : {}),
        ...(values['sip-server'] ? { sipServer: values['sip-server'] } : {}),
    };
}

function requireIdentity(identity, agents, { exists }) {
    if (!identity) {
        throw new UsageError('An agent identity is required');
    }
    if (exists && !Object.hasOwn(agents, identity)) {
        throw new UsageError(`No agent ${identity} in the file`);
    }
    if (!exists && Object.hasOwn(agents, identity)) {
        throw new UsageError(`Agent ${identity} already exists; use rotate-key, set-signing-key or set-sip`);
    }
}

async function readAllStdin() {
    const chunks = [];
    for await (const chunk of process.stdin) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

export async function run(argv, { env = process.env, readStdin = readAllStdin, out = (line) => console.log(line) } = {}) {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            file: { type: 'string' },
            account: { type: 'string' },
            'signing-key': { type: 'string' },
            application: { type: 'string' },
            'sip-domain': { type: 'string' },
            'sip-server': { type: 'string' },
            clear: { type: 'boolean' },
            'signing-secret-stdin': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
        },
    });
    const [command, identity] = positionals;
    if (values.help || !command) {
        out(USAGE);
        return;
    }
    if (!values.file) {
        throw new UsageError('--file is required (the path VOICEML_AGENTS_FILE points at)');
    }
    const file = path.resolve(values.file);
    const agents = await readAgents(file);

    switch (command) {
    case 'list':
    case 'check': {
        const parsed = parseAgents(JSON.stringify(agents));
        if (command === 'check') {
            out(`OK: ${parsed.size} agent${parsed.size === 1 ? '' : 's'}`);
            return;
        }
        for (const [name, agent] of parsed) {
            const sip = [agent.sipDomain, agent.sipServer].filter(Boolean).join(' via ') || 'derived from account';
            out(`${name}\taccount=${agent.accountSid}\tsigningKey=${agent.signingKeySid}\tapplication=${agent.outgoingApplicationSid}\tsip=${sip}`);
        }
        return;
    }
    case 'add': {
        requireIdentity(identity, agents, { exists: false });
        for (const option of ['account', 'signing-key', 'application']) {
            if (!values[option]) {
                throw new UsageError(`add needs --${option}`);
            }
        }
        const accessKey = newAccessKey();
        agents[identity] = {
            accountSid: values.account,
            signingKeySid: values['signing-key'],
            signingKeySecret: await signingSecret(values, { env, readStdin }),
            outgoingApplicationSid: values.application,
            accessKeySha256: hash(accessKey),
            ...sipFields(values),
        };
        await writeAgents(file, agents);
        out(`Added ${identity}. Give the agent this access key; it is not stored and is shown only once:`);
        out(accessKey);
        return;
    }
    case 'rotate-key': {
        requireIdentity(identity, agents, { exists: true });
        const accessKey = newAccessKey();
        agents[identity] = { ...agents[identity], accessKeySha256: hash(accessKey) };
        await writeAgents(file, agents);
        out(`Rotated ${identity}'s access key. Existing sessions must sign in again once the connector reloads the file. New key, shown only once:`);
        out(accessKey);
        return;
    }
    case 'set-signing-key': {
        requireIdentity(identity, agents, { exists: true });
        if (!values['signing-key']) {
            throw new UsageError('set-signing-key needs --signing-key');
        }
        agents[identity] = {
            ...agents[identity],
            signingKeySid: values['signing-key'],
            signingKeySecret: await signingSecret(values, { env, readStdin }),
        };
        await writeAgents(file, agents);
        out(`Replaced ${identity}'s signing key. Revoke the old key in VoiceML once agents have signed in again.`);
        return;
    }
    case 'set-sip': {
        requireIdentity(identity, agents, { exists: true });
        const rest = { ...agents[identity] };
        delete rest.sipDomain;
        delete rest.sipServer;
        if (!values.clear && !values['sip-domain'] && !values['sip-server']) {
            throw new UsageError('set-sip needs --sip-domain and/or --sip-server, or --clear');
        }
        agents[identity] = values.clear ? rest : { ...rest, ...sipFields(values) };
        await writeAgents(file, agents);
        out(`Updated ${identity}'s SIP edge. The agent signs in again once the connector reloads the file.`);
        return;
    }
    case 'remove': {
        requireIdentity(identity, agents, { exists: true });
        delete agents[identity];
        await writeAgents(file, agents);
        out(`Removed ${identity}. Revoke its signing key in VoiceML to end tokens already issued.`);
        return;
    }
    default:
        throw new UsageError(`Unknown command ${command}\n\n${USAGE}`);
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    run(process.argv.slice(2)).catch((error) => {
        console.error(error instanceof UsageError ? error.message : `Error: ${error.message}`);
        process.exitCode = 1;
    });
}
