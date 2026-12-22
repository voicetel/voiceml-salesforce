import { readFileSync } from 'node:fs';
import path from 'node:path';

import { DEFAULT_ICE_SERVERS } from '../src/ice-servers.js';
import { encryptionKeySetting } from './state-key.js';

const MIN_SECRET_LENGTH = 32;
const MIN_OPERATOR_TOKEN_DISTINCT_CHARACTERS = 8;
const PLACEHOLDER_SECRETS = new Set(['replace-with-a-long-random-value']);
const OPERATOR_TOKEN_PLACEHOLDERS = new Set([
    ...PLACEHOLDER_SECRETS,
    'change-me',
    'change-me-now',
    'operator-api-token',
    'operator-token',
    'your-operator-api-token',
    'your-operator-token',
]);

function integer(value, fallback) {
    const parsed = Number.parseInt(value || '', 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function list(value) {
    return (value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function positiveInteger(value, fallback, name) {
    const parsed = integer(value, fallback);
    if (!(parsed > 0)) {
        throw new Error(`${name} must be a positive integer`);
    }
    return parsed;
}

function signedLinkSecret(value) {
    const secret = (value || '').trim();
    if (!secret) {
        return null;
    }
    // A short or example value would let anyone who sees the repository forge links.
    if (secret.length < MIN_SECRET_LENGTH || PLACEHOLDER_SECRETS.has(secret)) {
        throw new Error(`RECORDING_LINK_SECRET must be an independent random value of at least ${MIN_SECRET_LENGTH} characters`);
    }
    return secret;
}

function operatorTokenSetting(value) {
    const token = (value || '').trim();
    if (!token) {
        return null;
    }
    // Bearer tokens grant operator access. Reject examples and repeated-character
    // placeholders as well as short values; length alone is not a useful floor
    // against an accidentally committed, predictable token.
    if (token.length < MIN_SECRET_LENGTH
        || OPERATOR_TOKEN_PLACEHOLDERS.has(token.toLowerCase())
        || new Set(token).size < MIN_OPERATOR_TOKEN_DISTINCT_CHARACTERS) {
        throw new Error(`OPERATOR_API_TOKEN must be an independent random value of at least ${MIN_SECRET_LENGTH} characters with sufficient character diversity`);
    }
    return token;
}

function iceServers(value) {
    const text = (value || '').trim();
    if (!text) {
        return DEFAULT_ICE_SERVERS;
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error('ICE_SERVERS must be a JSON array');
    }
    const urlsOf = (entry) => [entry.urls].flat();
    const valid = Array.isArray(parsed) && parsed.length > 0 && parsed.length <= 10 && parsed.every((entry) => entry
        && typeof entry === 'object'
        && urlsOf(entry).length > 0
        && urlsOf(entry).every((url) => typeof url === 'string' && /^(stuns?|turns?):/.test(url)));
    if (!valid) {
        throw new Error('ICE_SERVERS must be a JSON array of up to 10 entries, each with "urls" starting with stun: or turn:');
    }
    // Configured servers (typically TURN, which always needs credentials)
    // supplement the official SDK's STUN defaults instead of replacing them.
    const seen = new Set(DEFAULT_ICE_SERVERS.map((entry) => entry.urls));
    const merged = [...DEFAULT_ICE_SERVERS];
    for (const entry of parsed) {
        const key = urlsOf(entry).join(',');
        if (!seen.has(key)) {
            seen.add(key);
            merged.push(entry);
        }
    }
    if (merged.length > 12) {
        throw new Error('ICE_SERVERS may add at most 10 servers beyond the default STUN servers');
    }
    return merged;
}

// Express reads a hop count as a number, `true` as "trust every proxy", and
// anything else as addresses or subnets. Environment values are all strings.
function trustProxy(value) {
    const text = (value || '').trim();
    if (!text || text === 'false') {
        return null;
    }
    if (text === 'true') {
        return true;
    }
    if (/^\d+$/.test(text)) {
        return Number(text);
    }
    return text;
}

// Origins the official RTC SDK may open a WebSocket to, for the page's CSP.
function wssOrigins(value) {
    return list(value).map((entry) => {
        let url;
        try {
            url = new URL(entry);
        } catch {
            throw new Error('SOFTPHONE_WSS_ORIGINS must be a comma-separated list of wss:// origins');
        }
        if (url.protocol !== 'wss:' || url.pathname !== '/' || url.search || url.hash || url.username) {
            throw new Error('SOFTPHONE_WSS_ORIGINS must be a comma-separated list of wss:// origins');
        }
        return url.origin === 'null' ? `wss://${url.host}` : url.origin;
    });
}

// TURN credentials are generated per provider. A provider counts as
// configured only when all of its settings are present; a partial group is
// a configuration error rather than a silently disabled provider.
function turnProvider(env, prefix, fields) {
    const values = Object.fromEntries(fields.map(([name, key]) => [key, env[`${prefix}_${name}`]?.trim() || null]));
    const present = Object.values(values).filter(Boolean).length;
    if (present === 0) {
        return null;
    }
    if (present < fields.length) {
        const missing = fields.filter(([, key]) => !values[key]).map(([name]) => `${prefix}_${name}`);
        throw new Error(`${prefix} is partially configured; missing ${missing.join(', ')}`);
    }
    return values;
}

function turnConfig(env) {
    return {
        ttlSeconds: positiveInteger(env.TURN_CREDENTIAL_TTL_SECONDS, 3600, 'TURN_CREDENTIAL_TTL_SECONDS'),
        cloudflare: turnProvider(env, 'TURN_CLOUDFLARE', [['KEY_ID', 'keyId'], ['API_TOKEN', 'apiToken']]),
    };
}

function rtcTokenTtl(value) {
    const ttlSeconds = positiveInteger(value, 3600, 'VOICEML_TOKEN_TTL_SECONDS');
    // Very short tokens can expire while the browser is still registering them.
    // The adapter also derives its refresh lead from each token's actual expiry.
    if (ttlSeconds < 120) {
        throw new Error('VOICEML_TOKEN_TTL_SECONDS must be at least 120 seconds');
    }
    if (ttlSeconds > 86400) {
        throw new Error('VOICEML_TOKEN_TTL_SECONDS must not exceed 86400 (24 hours)');
    }
    return ttlSeconds;
}

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
// The one-label managed form the RTC SDK derives an edge for by itself.
const MANAGED_DOMAIN = /^[a-z0-9-]+\.vml\.voice\.tel$/i;

// The SIP edge an agent's Device connects to: the configured server, or the
// SDK's default for a managed domain. Null means the SDK derives it from the
// token's account (`<account>.vml.voice.tel`).
export function agentSipOrigin(agent) {
    if (agent?.sipServer) {
        return new URL(agent.sipServer).origin.replace(/^https?:/, 'wss:');
    }
    if (agent?.sipDomain && MANAGED_DOMAIN.test(agent.sipDomain)) {
        return `wss://${agent.sipDomain.toLowerCase()}:8443`;
    }
    return null;
}

// Optional trusted SIP registration target for an agent. The access token is
// presented to this edge, so it comes only from server configuration.
function agentSip(identity, agent) {
    const result = {};
    if (agent.sipDomain !== undefined && agent.sipDomain !== null && agent.sipDomain !== '') {
        if (typeof agent.sipDomain !== 'string' || !HOST_NAME.test(agent.sipDomain.trim())) {
            throw new Error(`VOICEML_AGENTS entry ${identity} sipDomain must be a host name such as tenant.vml.voice.tel`);
        }
        result.sipDomain = agent.sipDomain.trim().toLowerCase();
    }
    if (agent.sipServer !== undefined && agent.sipServer !== null && agent.sipServer !== '') {
        let url;
        try {
            url = new URL(agent.sipServer);
        } catch {
            url = null;
        }
        if (!url || url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
            throw new Error(`VOICEML_AGENTS entry ${identity} sipServer must be a wss:// URL without credentials, query or fragment`);
        }
        result.sipServer = url.href.replace(/\/$/, '');
    }
    if (result.sipDomain && !result.sipServer && !MANAGED_DOMAIN.test(result.sipDomain)) {
        throw new Error(`VOICEML_AGENTS entry ${identity} needs sipServer: the RTC SDK derives an edge only for <label>.vml.voice.tel domains`);
    }
    return result;
}

function readAgentsFile(file) {
    try {
        return readFileSync(file, 'utf8');
    } catch (error) {
        throw new Error(`VOICEML_AGENTS_FILE could not be read: ${error.code || error.message}`);
    }
}

// VOICEML_AGENTS holds the JSON itself; VOICEML_AGENTS_FILE names a file that
// does (as written by `npm run agents`). Setting both is ambiguous and refused.
function agentsSetting(env) {
    const inline = (env.VOICEML_AGENTS || '').trim();
    const file = (env.VOICEML_AGENTS_FILE || '').trim();
    if (inline && file) {
        throw new Error('Set VOICEML_AGENTS or VOICEML_AGENTS_FILE, not both');
    }
    if (!file) {
        return { value: inline, file: null };
    }
    const filePath = path.resolve(file);
    return { value: readAgentsFile(filePath), file: filePath };
}

// Agent RTC credentials live only in server configuration. The access-key hash
// authenticates the login; the remaining fields bind that login to one account,
// identity, signing key, outgoing application and optional SIP edge.
export function parseAgents(value) {
    const text = (value || '').trim();
    if (!text) {
        return new Map();
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error('VOICEML_AGENTS must be a JSON object keyed by agent identity');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('VOICEML_AGENTS must be a JSON object keyed by agent identity');
    }
    const result = new Map();
    const owners = new Map();
    const accessKeyOwners = new Map();
    for (const [identity, agent] of Object.entries(parsed)) {
        const valid = /^[A-Za-z0-9_]{1,121}$/.test(identity)
            && agent && typeof agent === 'object' && !Array.isArray(agent)
            && typeof agent.accountSid === 'string' && /^AC[0-9a-f]{32}$/i.test(agent.accountSid)
            && typeof agent.signingKeySid === 'string' && /^SK[0-9a-f]{32}$/i.test(agent.signingKeySid)
            && typeof agent.signingKeySecret === 'string' && agent.signingKeySecret.length > 0 && agent.signingKeySecret.length <= 512
            && typeof agent.outgoingApplicationSid === 'string' && /^AP[0-9a-f]{32}$/i.test(agent.outgoingApplicationSid)
            && typeof agent.accessKeySha256 === 'string' && /^[0-9a-f]{64}$/i.test(agent.accessKeySha256)
            && (agent.apiKey === undefined || (typeof agent.apiKey === 'string' && agent.apiKey.length > 0 && agent.apiKey.length <= 512));
        if (!valid) {
            throw new Error(`VOICEML_AGENTS entry ${identity} must contain accountSid, signingKeySid, signingKeySecret, outgoingApplicationSid and a SHA-256 accessKeySha256`);
        }
        const canonicalSid = agent.signingKeySid.toLowerCase();
        if (owners.has(canonicalSid)) {
            throw new Error(`VOICEML_AGENTS signing key ${agent.signingKeySid} is assigned to both ${owners.get(canonicalSid)} and ${identity}; use a distinct key per agent`);
        }
        const accessKeyHash = agent.accessKeySha256.toLowerCase();
        if (accessKeyOwners.has(accessKeyHash)) {
            throw new Error(`VOICEML_AGENTS accessKeySha256 is assigned to both ${accessKeyOwners.get(accessKeyHash)} and ${identity}; use a distinct access key per agent`);
        }
        result.set(identity, {
            accountSid: agent.accountSid,
            signingKeySid: agent.signingKeySid,
            signingKeySecret: agent.signingKeySecret,
            outgoingApplicationSid: agent.outgoingApplicationSid,
            accessKeySha256: accessKeyHash,
            ...(agent.apiKey ? { apiKey: agent.apiKey } : {}),
            ...agentSip(identity, agent),
        });
        owners.set(canonicalSid, identity);
        accessKeyOwners.set(accessKeyHash, identity);
    }
    return result;
}

// Reload only a file-backed configuration. Parse and validate the complete new
// snapshot before touching the live map, so a malformed or partial file cannot
// leave a mixture of old and new agent bindings behind.
export function reloadAgents(config) {
    const file = config?.voicemlAgentsFile;
    if (!file) {
        throw new Error('Agent file reload requires VOICEML_AGENTS_FILE');
    }
    const next = parseAgents(readAgentsFile(file));
    if (config.voicemlAgents && typeof config.voicemlAgents.clear === 'function' && typeof config.voicemlAgents.set === 'function') {
        config.voicemlAgents.clear();
        for (const [identity, agent] of next) {
            config.voicemlAgents.set(identity, agent);
        }
        return config.voicemlAgents;
    }
    config.voicemlAgents = next;
    return next;
}

export { DEFAULT_ICE_SERVERS };

export function loadConfig(env = process.env) {
    const agentSource = agentsSetting(env);
    const config = {
        host: env.HOST || '127.0.0.1',
        port: integer(env.PORT, 3030),
        publicBaseUrl: (env.PUBLIC_BASE_URL || `http://127.0.0.1:${integer(env.PORT, 3030)}`).replace(/\/$/, ''),
        distDirectory: path.resolve(env.DIST_DIRECTORY || 'dist'),
        // Set when a reverse proxy fronts the connector, so client addresses are
        // read from the proxy's forwarded header rather than the proxy itself.
        trustProxy: trustProxy(env.TRUST_PROXY),
        // Empty allows the official SDK to reach any wss:// server.
        softphoneWssOrigins: wssOrigins(env.SOFTPHONE_WSS_ORIGINS),
        scvPrivateKey: env.SCV_PRIVATE_KEY || null,
        scvPrivateKeyFile: env.SCV_PRIVATE_KEY_FILE || null,
        scvAllowedOrgIds: new Set(list(env.SCV_ALLOWED_ORG_IDS)),
        scvProviderName: env.SCV_PROVIDER_NAME || 'voiceml',
        scvAllowInsecureDev: env.SCV_ALLOW_INSECURE_DEV === 'true',
        // Optional: fix the Salesforce side server-side, so the browser no longer
        // chooses where the telephony-integration key is used.
        scvOrgId: env.SCV_ORG_ID?.trim() || null,
        scvCallCenterName: env.SCV_CALL_CENTER_NAME?.trim() || null,
        scvScrtBaseUrl: env.SCV_SCRT_BASE_URL?.trim() || null,
        voicemlAllowedBaseUrls: list(env.VOICEML_ALLOWED_BASE_URLS).length > 0
            ? list(env.VOICEML_ALLOWED_BASE_URLS)
            : ['https://voiceml.voicetel.com'],
        // Empty allows any VoiceML account that can sign in to the allowed hosts.
        voicemlAllowedAccountSids: list(env.VOICEML_ALLOWED_ACCOUNT_SIDS),
        voicemlAgents: parseAgents(agentSource.value),
        voicemlAgentsFile: agentSource.file,
        recordingLinkSecret: signedLinkSecret(env.RECORDING_LINK_SECRET),
        recordingLinkTtlSeconds: positiveInteger(env.RECORDING_LINK_TTL_SECONDS, 300, 'RECORDING_LINK_TTL_SECONDS'),
        mediaStorageDir: path.resolve(env.MEDIA_STORAGE_DIR || 'data/media'),
        mediaMaxBytes: positiveInteger(env.MEDIA_MAX_BYTES, 1048576, 'MEDIA_MAX_BYTES'),
        mediaLinkTtlSeconds: positiveInteger(env.MEDIA_LINK_TTL_SECONDS, 86400, 'MEDIA_LINK_TTL_SECONDS'),
        mediaRetentionSeconds: positiveInteger(env.MEDIA_RETENTION_SECONDS, 604800, 'MEDIA_RETENTION_SECONDS'),
        // Message threads not handled for this long are deleted (90 days).
        threadRetentionSeconds: positiveInteger(env.THREAD_RETENTION_SECONDS, 7776000, 'THREAD_RETENTION_SECONDS'),
        // Where sessions, grants, event logs, queued work and correlations are
        // kept across restarts. One connector process opens it at a time.
        stateDatabasePath: path.resolve(env.STATE_DATABASE_PATH || 'data/connector.sqlite'),
        // Seals everything the state database stores. Unset is refused at startup.
        stateEncryptionKey: encryptionKeySetting(env.STATE_ENCRYPTION_KEY),
        sessionTtlSeconds: positiveInteger(env.SESSION_TTL_SECONDS, 28800, 'SESSION_TTL_SECONDS'),
        callbackRouteTtlSeconds: positiveInteger(env.CALLBACK_ROUTE_TTL_SECONDS, 30 * 86400, 'CALLBACK_ROUTE_TTL_SECONDS'),
        sessionMaxActive: positiveInteger(env.SESSION_MAX_ACTIVE, 1000, 'SESSION_MAX_ACTIVE'),
        operatorApiToken: operatorTokenSetting(env.OPERATOR_API_TOKEN),
        sessionRateLimitPerMinute: positiveInteger(env.SESSION_RATE_LIMIT_PER_MINUTE, 30, 'SESSION_RATE_LIMIT_PER_MINUTE'),
        voicemlTokenTtlSeconds: rtcTokenTtl(env.VOICEML_TOKEN_TTL_SECONDS),
        requestTimeoutMs: positiveInteger(env.REQUEST_TIMEOUT_MS, 12000, 'REQUEST_TIMEOUT_MS'),
        rtcMessageTimeoutMs: positiveInteger(env.RTC_MESSAGE_TIMEOUT_MS, 15000, 'RTC_MESSAGE_TIMEOUT_MS'),
        syncMaxPages: positiveInteger(env.MESSAGE_SYNC_MAX_PAGES, 20, 'MESSAGE_SYNC_MAX_PAGES'),
        maintenanceIntervalMs: positiveInteger(env.MAINTENANCE_INTERVAL_MS, 600000, 'MAINTENANCE_INTERVAL_MS'),
        iceServers: iceServers(env.ICE_SERVERS),
        turn: turnConfig(env),
        sfdcMessaging: {
            enabled: env.SFDC_MESSAGING_ENABLED === 'true',
            consumerKey: env.SFDC_CONSUMER_KEY || null,
            privateKey: env.SFDC_PRIVATE_KEY || env.SCV_PRIVATE_KEY || null,
            privateKeyFile: env.SFDC_PRIVATE_KEY_FILE || env.SCV_PRIVATE_KEY_FILE || null,
            audience: env.SFDC_AUDIENCE || 'https://login.salesforce.com',
            subject: env.SFDC_SUBJECT || null,
            authEndpoint: env.SFDC_AUTH_ENDPOINT || 'https://login.salesforce.com/services/oauth2/token',
            scrtBaseUrl: env.SFDC_SCRT_INSTANCE_URL || null,
            orgId: env.SFDC_ORG_ID || null,
            authorizationContext: env.SFDC_AUTHORIZATION_CONTEXT || null,
            channelAddressIdentifier: env.CHANNEL_ADDRESS_IDENTIFIER || null,
            instanceUrl: env.SFDC_INSTANCE_URL || null,
            pubSubEndpoint: env.SFDC_PUB_SUB_ENDPOINT || 'api.pubsub.salesforce.com:7443',
            pubSubTopic: env.SFDC_PUB_SUB_TOPIC || null,
            // Where the last handled event's replay id is kept across restarts.
            pubSubReplayFile: path.resolve(env.SFDC_PUB_SUB_REPLAY_FILE || 'data/sfdc-pubsub-replay.json'),
            pubSubReceiveLimit: positiveInteger(env.SF_PUB_SUB_EVENT_RECEIVE_LIMIT, 100, 'SF_PUB_SUB_EVENT_RECEIVE_LIMIT'),
            routingOwner: env.ROUTING_OWNER || 'Salesforce',
            autoCreateAgentWork: env.AUTO_CREATE_AGENT_WORK === 'true',
            capacityWeight: positiveInteger(env.CAPACITY_WEIGHT, 1, 'CAPACITY_WEIGHT'),
            userId: env.USER_ID || null,
            allowedAccountSid: env.SFDC_VOICEML_ACCOUNT_SID || null,
        },
    };
    // Keep the reload hook out of enumerable configuration snapshots while
    // making it available to the process that owns the loaded configuration.
    Object.defineProperty(config, 'reloadAgents', {
        value: () => reloadAgents(config),
        enumerable: false,
    });
    return config;
}
