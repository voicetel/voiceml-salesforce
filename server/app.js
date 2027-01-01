import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import compression from 'compression';
import express from 'express';
import multer from 'multer';
import { createAccessToken, validateAccessTokenConfig } from './access-token.js';
import { CallControlService } from './call-control.js';
import { ConversationStore } from './conversation-store.js';
import { agentSipOrigin, DEFAULT_ICE_SERVERS, reloadAgents } from './config.js';
import { agentBindingHash, agentKeyFrom } from './agent-key.js';
import { EventHub } from './event-hub.js';
import { HttpError, requireFields, requireSid } from './http.js';
import { MediaService, mediaResponseHeaders } from './media-service.js';
import { createRecordingLink, verifyRecordingLink } from './recording-links.js';
import { FileReplayStore } from './replay-store.js';
import { RtcMessageRouter } from './rtc-message-router.js';
import { ScvClient, VOICE_CALL_UPDATE_FIELDS } from './scv-client.js';
import { SfdcMessageBridge } from './sfdc-message-bridge.js';
import { SfdcMessagingClient } from './sfdc-messaging-client.js';
import { SfdcOAuthClient } from './sfdc-oauth-client.js';
import { SfdcPubSubClient } from './sfdc-pubsub-client.js';
import { CALL_SID, CONFERENCE, SessionStore, VENDOR_CALL_KEY, VOICE_CALL } from './session-store.js';
import { TurnCredentialService } from './turn-credentials.js';
import { VoiceMLClient } from './voiceml-client.js';
import { normalizeVoiceMLWebhook, verifyVoiceMLSignature } from './voiceml-events.js';
import { RecordingSync } from './recording-sync.js';

const SYNC_CONCURRENCY = 4;
const MAX_MEDIA_URLS = 10;
const VOICE_CALL_UPDATE_FIELD_SET = new Set(VOICE_CALL_UPDATE_FIELDS);
// How long after startup open tabs are given to reconnect their event streams
// before a missing stream is taken to mean the tab is gone.
const ORPHAN_STREAM_GRACE_MS = 60000;

// Fixed-window counter per client key, kept in memory and cleared every window.
export class RateLimiter {
    constructor({ limit, windowMs = 60000, now = () => Date.now() } = {}) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.now = now;
        this.windowStartedAt = now();
        this.counts = new Map();
    }

    take(key) {
        const time = this.now();
        if (time - this.windowStartedAt >= this.windowMs) {
            this.windowStartedAt = time;
            this.counts.clear();
        }
        const count = (this.counts.get(key) || 0) + 1;
        this.counts.set(key, count);
        return count <= this.limit;
    }
}

function route(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (error) {
            next(error);
        }
    };
}

function send(res, result, fallbackStatus = 200) {
    res.status(result?.status || fallbackStatus).json(result?.data ?? { success: true });
}

function newestRecording(list) {
    return [...(list?.recordings || [])].sort((left, right) => {
        const leftTime = Date.parse(left.date_created || left.dateCreated || 0) || 0;
        const rightTime = Date.parse(right.date_created || right.dateCreated || 0) || 0;
        return leftTime - rightTime;
    }).at(-1) || null;
}

function rtcTokenOptions(session, ttlSeconds) {
    return {
        accountSid: session.accountSid,
        apiKeySid: session.signingKeySid,
        apiKeySecret: session.signingKeySecret,
        identity: session.identity,
        outgoingApplicationSid: session.outgoingApplicationSid,
        ttlSeconds: ttlSeconds ?? 3600,
    };
}

function agentFor(config, identity) {
    const agent = config.voicemlAgents?.get?.(identity);
    if (!agent) {
        throw new HttpError(403, 'VoiceML identity is not configured for this deployment', { code: 'IDENTITY_NOT_ALLOWED' });
    }
    return agent;
}

function verifyAgentLogin(config, { accountSid, identity, agentAccessKey }) {
    const agent = agentFor(config, identity);
    const expected = Buffer.from(agent.accessKeySha256, 'hex');
    const supplied = createHash('sha256').update(typeof agentAccessKey === 'string' ? agentAccessKey : '').digest();
    if (agent.accountSid.toLowerCase() !== accountSid?.toLowerCase()
        || expected.length !== supplied.length
        || !timingSafeEqual(expected, supplied)) {
        throw new HttpError(403, 'VoiceML agent authentication failed', { code: 'AGENT_ACCESS_DENIED' });
    }
    return agent;
}

function agentMatchesSession(agent, session) {
    return Boolean(agent) && agent.accountSid.toLowerCase() === session.accountSid?.toLowerCase()
        && agent.signingKeySid.toLowerCase() === session.signingKeySid?.toLowerCase()
        && agent.signingKeySecret === session.signingKeySecret
        && agent.outgoingApplicationSid.toLowerCase() === session.outgoingApplicationSid?.toLowerCase()
        && agent.accessKeySha256 === session.accessKeySha256
        // A Device stays bound to the SIP edge it registered with, so a changed
        // edge needs a fresh sign-in rather than a token for the old Device.
        && (agent.sipDomain || null) === (session.sipDomain || null)
        && (agent.sipServer || null) === (session.sipServer || null);
}

function requireAgentSession(config, session) {
    const agent = agentFor(config, session.identity);
    if (!agentMatchesSession(agent, session)) {
        throw new HttpError(403, 'VoiceML agent configuration changed; sign in again', { code: 'AGENT_CONFIGURATION_CHANGED' });
    }
}

function requireAgentRoute(config, session) {
    if (!session.callbackRoute) {
        requireAgentSession(config, session);
        return;
    }
    const agent = agentFor(config, session.identity);
    const matches = agent.accountSid.toLowerCase() === session.accountSid?.toLowerCase()
        && (!session.bindingHash || session.bindingHash === agentBindingHash({ ...agent, apiKey: session.apiKey }));
    if (!matches) {
        throw new HttpError(403, 'VoiceML agent configuration changed; sign in again', { code: 'AGENT_CONFIGURATION_CHANGED' });
    }
}

// Viewable media is either an upload this connector stored itself, looked up by
// its link and never by anything the caller claims, or media on the account's
// own VoiceML origin.
function streamKeyFor(session) {
    return session?.eventStreamKey || session?.eventStreamToken;
}

async function presentMessage(mediaService, sessionStore, sessionToken, session, message) {
    const media = await Promise.all((message.media || []).map(async (item) => {
        let allowed = Boolean(item.sourceUrl && await mediaService.originalUpload(item.sourceUrl));
        if (!allowed && item.sourceUrl) {
            try {
                allowed = new URL(item.sourceUrl).origin === session.baseUrl;
            } catch {
                allowed = false;
            }
        }
        return {
            ...item,
            allowed,
            url: allowed ? await mediaService.grantForView(sessionToken, session, item, sessionStore) : null,
        };
    }));
    return { ...message, media };
}

// VoiceML lists history newest first and points at the next page itself. Only
// follow a cursor it issued for this account's own origin.
function nextPageFrom(uri, baseUrl) {
    let url;
    let origin;
    try {
        url = new URL(String(uri), baseUrl);
        origin = new URL(baseUrl).origin;
    } catch {
        throw new HttpError(502, 'VoiceML returned an unusable next page reference', { code: 'UPSTREAM_UNEXPECTED' });
    }
    if (url.origin !== origin) {
        throw new HttpError(502, 'VoiceML returned a next page on an unexpected host', { code: 'UPSTREAM_UNEXPECTED' });
    }
    const pageText = url.searchParams.get('Page');
    const page = pageText === null ? NaN : Number(pageText);
    const pageToken = url.searchParams.get('PageToken') || undefined;
    return { page: Number.isInteger(page) && page >= 0 ? page : null, pageToken };
}

// A cursor the browser hands back from an earlier sync response.
function syncCursor(value) {
    if (value === undefined || value === null) {
        return null;
    }
    const page = value?.page;
    const pageToken = value?.pageToken;
    const pageValid = Number.isInteger(page) && page >= 0 && page <= 1000000;
    const tokenValid = pageToken === undefined || pageToken === null || (typeof pageToken === 'string' && /^[A-Za-z0-9_.~%=-]{1,512}$/.test(pageToken));
    if (!pageValid || !tokenValid) {
        throw new HttpError(400, 'Sync cursor is invalid', { code: 'INVALID_SYNC_CURSOR' });
    }
    return { page, pageToken: pageToken || undefined };
}

function mediaUrlsOf(value) {
    const urls = value === undefined || value === null ? [] : [value].flat();
    if (urls.length > MAX_MEDIA_URLS || !urls.every((url) => typeof url === 'string' && url.length <= 2048 && /^https:\/\//i.test(url))) {
        throw new HttpError(400, `MediaUrl must be up to ${MAX_MEDIA_URLS} HTTPS URLs`, { code: 'INVALID_MEDIA_URL' });
    }
    return urls;
}

export function contentSecurityPolicy({ publicBaseUrl, softphoneWssOrigins = [], voicemlAllowedBaseUrls = [], voicemlAgents = new Map() } = {}) {
    const connectOrigins = new Set();
    for (const value of [publicBaseUrl, ...voicemlAllowedBaseUrls]) {
        try {
            const url = new URL(value);
            if (url.protocol === 'https:' || value === publicBaseUrl) {
                connectOrigins.add(url.origin);
            }
        } catch {
            // Invalid deployment URLs are rejected by their own configuration
            // validation; CSP simply must not turn one into a broad source.
        }
    }
    const httpsOrigins = [...connectOrigins].map((origin) => ` ${origin}`).join('');
    // A restricted socket list still admits every SIP edge configured for an
    // agent in VOICEML_AGENTS, so a custom domain cannot be silently blocked.
    const socketOrigins = new Set(softphoneWssOrigins);
    for (const agent of voicemlAgents?.values?.() || []) {
        const origin = agentSipOrigin(agent);
        if (origin) {
            socketOrigins.add(origin);
        }
    }
    const sockets = softphoneWssOrigins.length > 0 ? [...socketOrigins].join(' ') : 'wss:';
    return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'${httpsOrigins} ${sockets}; media-src 'self' blob: data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors https://*.lightning.force.com https://*.salesforce.com https://*.my.salesforce.com`;
}

// Configuration and source files must never be reachable over HTTP, even if
// DIST_DIRECTORY is pointed at the wrong directory. Anything that looks like
// configuration, source, documentation, a manifest, a credential or a log is
// refused before static serving is considered.
const BLOCKED_PATH_SEGMENTS = new Set([
    'config', 'server', 'src', 'tests', 'test', 'docs', 'scripts', 'force-app',
    'licenses', 'node_modules', '.git', '.github', '.secrets', 'data', '.sf', '.sfdx',
]);
const BLOCKED_EXTENSIONS = new Set([
    '.env', '.json', '.xml', '.md', '.txt', '.map', '.pem', '.key', '.crt', '.cer',
    '.p12', '.log', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.sh', '.mjs',
    '.cjs', '.ts', '.tsx', '.jsx', '.lock',
]);
const STATIC_EXTENSIONS = new Set([
    '.html', '.js', '.css', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp',
    '.ico', '.woff', '.woff2', '.ttf', '.otf',
]);
// Entries whose presence means a directory holds source or configuration,
// not a built browser bundle.
const UNSAFE_DIST_ENTRIES = ['.env', 'package.json', 'package-lock.json', 'node_modules', 'server', '.git'];

export function isBlockedPublicPath(requestPath) {
    let decoded;
    try {
        decoded = decodeURIComponent(requestPath || '');
    } catch {
        return true;
    }
    if (decoded.includes('\\') || decoded.includes('\0')) {
        return true;
    }
    const segments = decoded.split('/').filter(Boolean);
    for (const segment of segments) {
        if (segment.startsWith('.') || BLOCKED_PATH_SEGMENTS.has(segment.toLowerCase())) {
            return true;
        }
    }
    const last = (segments.at(-1) || '').toLowerCase();
    if (last.startsWith('.env')) {
        return true;
    }
    const dot = last.lastIndexOf('.');
    if (dot > 0 && BLOCKED_EXTENSIONS.has(last.slice(dot))) {
        return true;
    }
    return false;
}

function assertSafeDistDirectory(distDirectory) {
    for (const entry of UNSAFE_DIST_ENTRIES) {
        if (existsSync(path.join(distDirectory, entry))) {
            throw new Error(`DIST_DIRECTORY (${distDirectory}) contains ${entry}; refusing to serve a directory that holds configuration or source files`);
        }
    }
}

export function createApp({
    config,
    state,
    fetchImpl = globalThis.fetch,
    sessionStore = null,
    scvClient = null,
    voicemlClient = null,
    eventHub = null,
    conversationStore = null,
    mediaService = null,
    rateLimiter = null,
    turnService = null,
} = {}) {
    if (!config) {
        throw new Error('config is required');
    }
    // Everything the connector must remember across a restart lives here.
    if (!state) {
        throw new Error('state is required');
    }
    sessionStore ||= new SessionStore({ state, ttlSeconds: config.sessionTtlSeconds, callbackRouteTtlSeconds: config.callbackRouteTtlSeconds });
    scvClient ||= new ScvClient({
        fetchImpl,
        privateKey: config.scvPrivateKey,
        privateKeyFile: config.scvPrivateKeyFile,
        allowedOrgIds: config.scvAllowedOrgIds,
        providerName: config.scvProviderName,
        allowInsecureDev: config.scvAllowInsecureDev,
        timeoutMs: config.requestTimeoutMs,
    });
    voicemlClient ||= new VoiceMLClient({
        fetchImpl,
        allowedBaseUrls: config.voicemlAllowedBaseUrls,
        timeoutMs: config.requestTimeoutMs,
    });
    eventHub ||= new EventHub({ state });
    conversationStore ||= new ConversationStore({ state });
    mediaService ||= new MediaService({
        state,
        directory: config.mediaStorageDir,
        maxBytes: config.mediaMaxBytes,
        publicBaseUrl: config.publicBaseUrl,
        secret: config.recordingLinkSecret,
        ttlSeconds: config.mediaLinkTtlSeconds,
        retentionSeconds: config.mediaRetentionSeconds,
    });
    const app = express();
    app.disable('x-powered-by');
    app.locals.rtcMessageRouter = new RtcMessageRouter({ eventHub, timeoutMs: config.rtcMessageTimeoutMs });
    app.locals.callControl = new CallControlService({ voicemlClient, config });
    if (config.trustProxy !== null && config.trustProxy !== undefined && config.trustProxy !== false) {
        try {
            app.set('trust proxy', config.trustProxy);
        } catch (error) {
            throw new Error(`TRUST_PROXY is invalid: ${error.message}`, { cause: error });
        }
    }
    if (config.sfdcMessaging?.enabled) {
        const required = {
            consumerKey: config.sfdcMessaging.consumerKey,
            subject: config.sfdcMessaging.subject,
            scrtBaseUrl: config.sfdcMessaging.scrtBaseUrl,
            orgId: config.sfdcMessaging.orgId,
            authorizationContext: config.sfdcMessaging.authorizationContext,
            channelAddressIdentifier: config.sfdcMessaging.channelAddressIdentifier,
            instanceUrl: config.sfdcMessaging.instanceUrl,
            pubSubTopic: config.sfdcMessaging.pubSubTopic,
        };
        for (const [name, value] of Object.entries(required)) {
            if (!value) {
                throw new Error(`Salesforce messaging is enabled but ${name} is not configured`);
            }
        }
        if (!config.sfdcMessaging.privateKey && !config.sfdcMessaging.privateKeyFile) {
            throw new Error('Salesforce messaging is enabled but no private key is configured');
        }
        const oauth = new SfdcOAuthClient({
            fetchImpl,
            consumerKey: config.sfdcMessaging.consumerKey,
            privateKey: config.sfdcMessaging.privateKey,
            privateKeyFile: config.sfdcMessaging.privateKeyFile,
            audience: config.sfdcMessaging.audience,
            subject: config.sfdcMessaging.subject,
            authEndpoint: config.sfdcMessaging.authEndpoint,
            timeoutMs: config.requestTimeoutMs,
        });
        const messagingClient = new SfdcMessagingClient({
            oauth,
            scrtBaseUrl: config.sfdcMessaging.scrtBaseUrl,
            orgId: config.sfdcMessaging.orgId,
            authorizationContext: config.sfdcMessaging.authorizationContext,
            timeoutMs: config.requestTimeoutMs,
        });
        app.locals.sfdcMessageBridge = new SfdcMessageBridge({
            client: messagingClient,
            voicemlClient,
            mediaService,
            sessionStore,
            state,
            conversationStore,
            eventHub,
            rtcMessageRouter: app.locals.rtcMessageRouter,
            channelAddressIdentifier: config.sfdcMessaging.channelAddressIdentifier,
            allowedAccountSid: config.sfdcMessaging.allowedAccountSid,
            sessionValidator: (session) => requireAgentRoute(config, session),
            publicBaseUrl: config.publicBaseUrl,
            routingOwner: config.sfdcMessaging.routingOwner,
            autoCreateAgentWork: config.sfdcMessaging.autoCreateAgentWork,
            userId: config.sfdcMessaging.userId,
            capacityWeight: config.sfdcMessaging.capacityWeight,
        });
        app.locals.sfdcPubSubClient = new SfdcPubSubClient({
            oauth,
            endpoint: config.sfdcMessaging.pubSubEndpoint,
            topicName: config.sfdcMessaging.pubSubTopic,
            instanceUrl: config.sfdcMessaging.instanceUrl,
            orgId: config.sfdcMessaging.orgId,
            receiveLimit: config.sfdcMessaging.pubSubReceiveLimit,
            replayStore: config.sfdcMessaging.pubSubReplayFile
                ? new FileReplayStore({ filePath: config.sfdcMessaging.pubSubReplayFile, topicName: config.sfdcMessaging.pubSubTopic })
                : null,
        });
    }
    const allowedAccountSids = config.voicemlAllowedAccountSids || [];
    const maxActiveSessions = config.sessionMaxActive > 0 ? config.sessionMaxActive : Infinity;
    const limiter = rateLimiter || new RateLimiter({ limit: config.sessionRateLimitPerMinute > 0 ? config.sessionRateLimitPerMinute : 30 });
    // When the deployment fixes the Salesforce side, the browser no longer decides
    // where the telephony-integration key is used.
    const pinnedTenant = Object.fromEntries(Object.entries({
        scrtBaseUrl: config.scvScrtBaseUrl,
        orgId: config.scvOrgId,
        callCenterName: config.scvCallCenterName,
    }).filter(([, value]) => value));
    const tenantFor = (supplied) => ({ ...(supplied || {}), ...pinnedTenant });
    const requireOperator = (req, res, next) => {
        const expected = config.operatorApiToken;
        if (!expected) {
            next(new HttpError(503, 'Operator API is disabled until OPERATOR_API_TOKEN is configured', { code: 'OPERATOR_API_DISABLED' }));
            return;
        }
        const supplied = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1] || '';
        const expectedBytes = Buffer.from(expected);
        const suppliedBytes = Buffer.from(supplied);
        if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
            next(new HttpError(401, 'Operator authentication is required', { code: 'OPERATOR_AUTH_REQUIRED' }));
            return;
        }
        next();
    };
    const appStartedAt = sessionStore.now();
    // The telephony-integration key signs for whatever org a request names, so
    // SCRT calls run only where the deployment fixed or allowlisted the org.
    const scrtScoped = Boolean(config.scvOrgId) || (config.scvAllowedOrgIds?.size || 0) > 0 || config.scvAllowInsecureDev === true;
    const requireScrt = (req, res, next) => {
        if (!scrtScoped) {
            next(new HttpError(503, 'Salesforce SCRT is disabled until SCV_ORG_ID or SCV_ALLOWED_ORG_IDS is configured', { code: 'SCRT_NOT_CONFIGURED' }));
            return;
        }
        next();
    };
    const staticIceServers = config.iceServers?.length ? config.iceServers : DEFAULT_ICE_SERVERS;
    const turn = turnService || new TurnCredentialService({
        fetchImpl,
        timeoutMs: config.requestTimeoutMs,
        ttlSeconds: config.turn?.ttlSeconds,
        cloudflare: config.turn?.cloudflare,
    });
    // STUN defaults plus short-lived TURN credentials from Cloudflare
    // when configured. Deduplicated by URL; provider entries never leak into
    // any unauthenticated response.
    const resolveIceServers = async () => {
        let generated = [];
        try {
            generated = await turn.iceServers();
        } catch (error) {
            console.error(`TURN credentials unavailable (${error.message}); continuing with STUN only`);
        }
        const seen = new Set();
        const merged = [];
        for (const entry of [...staticIceServers, ...generated]) {
            const key = [entry.urls].flat().join(',');
            if (!seen.has(key)) {
                seen.add(key);
                merged.push(entry);
            }
        }
        return merged;
    };
    let csp = contentSecurityPolicy(config);
    let agentsSnapshot = JSON.stringify([...(config.voicemlAgents || [])]);
    // File-backed agent configuration can change while the connector is live.
    // Parse a complete new snapshot first; if it is invalid, the request fails
    // closed instead of continuing with credentials that may have been revoked.
    const reloadAgentConfiguration = async () => {
        if (!config.voicemlAgentsFile) {
            return;
        }
        if (typeof config.reloadAgents === 'function') {
            config.reloadAgents();
        } else {
            reloadAgents(config);
        }
        const nextSnapshot = JSON.stringify([...(config.voicemlAgents || [])]);
        csp = contentSecurityPolicy(config);
        if (nextSnapshot === agentsSnapshot) {
            return;
        }
        agentsSnapshot = nextSnapshot;
        const revoked = new Set();
        for (const session of await sessionStore.liveSessions()) {
            if (!agentMatchesSession(config.voicemlAgents.get(session.identity), session)) {
                revoked.add(session.agentKey || agentKeyFrom(session.accountSid, session.identity));
            }
        }
        // Routes outlive browser sessions. Check their sealed binding too, so
        // removing an agent with no open tab still revokes its callback URL.
        for (const row of await state.all('SELECT agent_key, account_sid, identity, value FROM callback_routes')) {
            const value = state.open(row.value);
            const agent = config.voicemlAgents.get(row.identity);
            const matches = agent
                && agent.accountSid.toLowerCase() === row.account_sid?.toLowerCase()
                && (!value.bindingHash || value.bindingHash === agentBindingHash({ ...agent, apiKey: value.apiKey }));
            if (!matches) {
                revoked.add(row.agent_key);
            }
        }
        for (const agentKey of revoked) {
            if (agentKey) {
                await sessionStore.destroyAgent(agentKey);
            }
        }
    };
    app.locals.eventHub = eventHub;
    app.locals.conversationStore = conversationStore;
    app.locals.state = state;
    // Work recorded before a restart, and replies that were waiting for an
    // agent, resume now.
    app.locals.sfdcMessageBridge?.start().catch((error) => {
        console.error(`Salesforce bridge could not resume queued work: ${error.message}`);
    });
    // Recordings are written to their Voice Call by the server, which outlives
    // the call, the tab and a restart. Only a deployment that may call SCRT has any.
    const recordingSync = new RecordingSync({
        state,
        scvClient,
        sessionStore,
        publicBaseUrl: config.publicBaseUrl,
        recordingLinkSecret: config.recordingLinkSecret,
        recordingLinkTtlSeconds: config.recordingLinkTtlSeconds,
        enabled: scrtScoped,
    });
    app.locals.recordingSync = recordingSync;
    if (Boolean(config.scvOrgId) || (config.scvAllowedOrgIds?.size || 0) > 0 || config.scvAllowInsecureDev === true) {
        recordingSync.kick();
    }

    app.use(async (req, res, next) => {
        try {
            await reloadAgentConfiguration();
        } catch (error) {
            next(new HttpError(503, 'Agent configuration could not be reloaded', { code: 'AGENT_CONFIG_INVALID', cause: error }));
            return;
        }
        res.set({
            'Content-Security-Policy': csp,
            'Cross-Origin-Resource-Policy': 'cross-origin',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            'Permissions-Policy': 'microphone=(self)',
        });
        if (req.secure) {
            res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        }
        next();
    });
    app.use(compression());
    app.use(express.json({ limit: '64kb', type: 'application/json' }));
    // Agent sessions, RTC tokens and TURN credentials must not be reused from
    // a browser or intermediary cache.
    app.use('/api', (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });

    // Runs work that must not affect a response, and says so when it fails.
    const inBackground = (what, work) => {
        Promise.resolve()
            .then(work)
            .catch((error) => console.error(`Salesforce bridge could not ${what}: ${error.message}`));
    };

    // Registers a new session with the bridge without holding up the response.
    const bridgeRemembers = (sessionToken) => {
        if (!app.locals.sfdcMessageBridge) {
            return;
        }
        inBackground('register a session', async () => {
            const session = await sessionStore.getByToken(sessionToken);
            if (session) {
                await app.locals.sfdcMessageBridge.resume(session);
            }
        });
    };

    const authenticate = route(async (req, res, next) => {
        const match = /^Bearer ([A-Za-z0-9_-]{32,})$/.exec(req.get('authorization') || '');
        if (!match) {
            throw new HttpError(401, 'VoiceML session is required', { code: 'SESSION_REQUIRED' });
        }
        req.voicemlSessionToken = match[1];
        req.voicemlSession = await sessionStore.get(req.voicemlSessionToken, req.get('x-csrf-token'));
        await reloadAgentConfiguration();
        try {
            requireAgentSession(config, req.voicemlSession);
        } catch (error) {
            // Revocation is immediate, including for an already open Device.
            await app.locals.rtcMessageRouter?.close(req.voicemlSession);
            await eventHub.closeSession(req.voicemlSession);
            await app.locals.sfdcMessageBridge?.forget(req.voicemlSessionToken, req.voicemlSession);
            await sessionStore.destroyAgent(req.voicemlSession.agentKey || agentKeyFrom(req.voicemlSession.accountSid, req.voicemlSession.identity));
            if (req.path === '/api/session/logout') {
                req.agentRevoked = true;
                next();
                return;
            }
            throw error;
        }
        // The session counts as active, and may be the one a waiting reply needs.
        await app.locals.sfdcMessageBridge?.remember(req.voicemlSessionToken, req.voicemlSession);
        next();
    });

    app.get('/api/health', (req, res) => {
        res.json({ status: 'ok' });
    });

    app.post('/api/public/session', route(async (req, res) => {
        res.set('Cache-Control', 'no-store');
        requireFields(req.body, [
            'accountSid',
            'baseUrl',
            'identity',
            'agentAccessKey',
        ]);
        requireSid(req.body.accountSid, 'AC');
        if (req.body.apiKey !== undefined && (typeof req.body.apiKey !== 'string' || req.body.apiKey.length > 512)) {
            throw new HttpError(400, 'VoiceML API key is invalid', { code: 'INVALID_API_KEY' });
        }
        if (typeof req.body.agentAccessKey !== 'string' || req.body.agentAccessKey.length > 512) {
            throw new HttpError(400, 'VoiceML agent access key is invalid', { code: 'INVALID_AGENT_ACCESS_KEY' });
        }
        // The allowlist is checked before any credential leaves the connector.
        if (allowedAccountSids.length > 0 && !allowedAccountSids.includes(req.body.accountSid)) {
            throw new HttpError(403, 'VoiceML account is not allowed by this deployment', { code: 'ACCOUNT_NOT_ALLOWED' });
        }
        if (!limiter.take(req.ip || 'unknown')) {
            res.set('Retry-After', '60');
            throw new HttpError(429, 'Too many sign-in attempts from this address; wait a minute and try again', { code: 'RATE_LIMITED' });
        }
        if (await sessionStore.activeCount() >= maxActiveSessions) {
            throw new HttpError(503, 'Too many agent sessions are active; try again soon', { code: 'SESSION_CAPACITY' });
        }
        const agent = verifyAgentLogin(config, req.body);
        // A deployment may keep the tenant REST credential entirely on the
        // server. A browser-supplied key remains supported for existing clients,
        // but can never override the configured server-side credential.
        const apiKey = agent.apiKey || req.body.apiKey;
        if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 512) {
            throw new HttpError(400, 'VoiceML API key is required', { code: 'INVALID_API_KEY' });
        }
        const session = {
            accountSid: req.body.accountSid,
            apiKey,
            baseUrl: voicemlClient.validateBaseUrl(req.body.baseUrl),
            identity: req.body.identity,
            signingKeySid: agent.signingKeySid,
            signingKeySecret: agent.signingKeySecret,
            outgoingApplicationSid: agent.outgoingApplicationSid,
            accessKeySha256: agent.accessKeySha256,
            ...(agent.sipDomain ? { sipDomain: agent.sipDomain } : {}),
            ...(agent.sipServer ? { sipServer: agent.sipServer } : {}),
        };
        validateAccessTokenConfig(rtcTokenOptions(session, config.voicemlTokenTtlSeconds));
        await voicemlClient.validateCredentials(session);
        const created = await sessionStore.create(session);
        bridgeRemembers(created.sessionToken);
        const { eventStreamToken, webhookId, ...publicSession } = created;
        delete publicSession.eventStreamKey;
        res.status(201).json({
            ...publicSession,
            iceServers: await resolveIceServers(),
            eventsUrl: `${config.publicBaseUrl}/api/public/events/${eventStreamToken}`,
            webhookUrl: `${config.publicBaseUrl}/api/public/voiceml/events/${webhookId}`,
        });
    }));

    // Deployment configuration for the browser (ICE servers including any TURN
    // credentials, upload limits). Configuration is never public: this requires
    // an authenticated agent session, as does everything else under /api
    // outside the token/signature-gated public callbacks.
    app.get('/api/config', authenticate, route(async (req, res) => {
        res.json({
            iceServers: await resolveIceServers(),
            mediaMaxBytes: config.mediaMaxBytes > 0 ? config.mediaMaxBytes : 1048576,
        });
    }));

    app.get('/api/session', authenticate, route(async (req, res) => {
        res.json({
            accountSid: req.voicemlSession.accountSid,
            baseUrl: req.voicemlSession.baseUrl,
            identity: req.voicemlSession.identity,
            expiresAt: req.voicemlSession.expiresAt,
            iceServers: await resolveIceServers(),
            eventsUrl: `${config.publicBaseUrl}/api/public/events/${req.voicemlSession.eventStreamToken}`,
            webhookUrl: `${config.publicBaseUrl}/api/public/voiceml/events/${req.voicemlSession.webhookId}`,
        });
    }));

    // The browser authenticates to the connector first; the VoiceML signing
    // secret stays in the sealed server-side session and never reaches it.
    app.post('/api/voiceml/token', authenticate, route(async (req, res) => {
        res.set('Cache-Control', 'no-store');
        requireAgentSession(config, req.voicemlSession);
        const credential = createAccessToken(rtcTokenOptions(req.voicemlSession, config.voicemlTokenTtlSeconds));
        const { sipDomain, sipServer } = req.voicemlSession;
        res.json({
            ...credential,
            identity: req.voicemlSession.identity,
            // The account the token is minted for: incoming calls naming another
            // account are refused by the browser adapter.
            accountSid: req.voicemlSession.accountSid,
            ...(sipDomain || sipServer ? {
                sip: { ...(sipDomain ? { domain: sipDomain } : {}), ...(sipServer ? { server: sipServer } : {}) },
            } : {}),
            iceServers: await resolveIceServers(),
        });
    }));

    app.post('/api/session/logout', authenticate, route(async (req, res) => {
        if (req.agentRevoked) {
            res.json({ success: true });
            return;
        }
        await app.locals.rtcMessageRouter?.close(req.voicemlSession);
        await eventHub.closeSession(req.voicemlSession);
        // Queued forwarding outlives the session: a customer's message still
        // reaches Salesforce, and a reply waits for whichever agent can send it.
        await app.locals.sfdcMessageBridge?.forget(req.voicemlSessionToken, req.voicemlSession);
        await sessionStore.destroy(req.voicemlSessionToken);
        res.json({ success: true });
    }));

    app.get('/api/public/events/:streamId', route(async (req, res) => {
        const session = await sessionStore.getByEventStream(req.params.streamId);
        await reloadAgentConfiguration();
        try {
            requireAgentSession(config, session);
        } catch (error) {
            await eventHub.closeSession(session);
            await sessionStore.destroyAgent(session.agentKey || agentKeyFrom(session.accountSid, session.identity));
            throw error;
        }
        await eventHub.register(session, res, async () => {
            let current = null;
            try {
                await reloadAgentConfiguration();
                current = await sessionStore.getByEventStream(req.params.streamId);
                requireAgentSession(config, current);
                return true;
            } catch {
                if (current) {
                    await sessionStore.destroyAgent(current.agentKey || agentKeyFrom(current.accountSid, current.identity)).catch(() => {});
                }
                return false;
            }
        }, { lastEventId: req.get('last-event-id') });
    }));

    app.post('/api/public/voiceml/events/:webhookId', express.urlencoded({ extended: false, limit: '64kb' }), route(async (req, res) => {
        const session = await sessionStore.getByWebhookId(req.params.webhookId);
        try {
            requireAgentRoute(config, session);
        } catch (error) {
            await sessionStore.destroyAgent(session.agentKey || agentKeyFrom(session.accountSid, session.identity));
            throw error;
        }
        verifyVoiceMLSignature({
            apiKey: session.apiKey,
            url: `${config.publicBaseUrl}${req.originalUrl}`,
            params: req.body,
            suppliedSignature: req.get('x-twilio-signature'),
        });
        const event = normalizeVoiceMLWebhook(req.body);
        // An interim transcript is of no use once the moment has passed: it is
        // delivered live and not kept. Everything else is committed, together
        // with the work it owes Salesforce, before VoiceML is told it arrived.
        const retained = !(event.type === 'transcription' && event.final === false);
        let recorded = null;
        await state.transaction(async () => {
            if (event.type === 'transcription') {
                const resolved = await recordingSync.resolveCall(session.agentKey, event.providerCallId);
                if (resolved) {
                    event.vendorCallKey = resolved.vendorCallKey;
                    event.tenant = resolved.tenant;
                    event.agentId = session.identity;
                }
            }
            if (event.type === 'message') {
                await conversationStore.upsert(streamKeyFor(session), event);
            } else if (event.type === 'message-status') {
                await conversationStore.applyStatus(streamKeyFor(session), event);
            }
            if (retained) {
                recorded = await eventHub.record(session, event);
            }
            await app.locals.sfdcMessageBridge?.record(session, event);
            await recordingSync.record(session, event);
        });
        if (!retained || recorded) {
            eventHub.deliver(session, event, recorded?.seq ?? null);
        }
        res.status(204).end();
        // The agent is served and VoiceML is acknowledged. Forwarding to
        // Salesforce then runs on its own with retries, so a Salesforce outage
        // neither delays the agent nor turns the callback into a failure.
        if (app.locals.sfdcMessageBridge) {
            inBackground(`take a ${event.type} event`, () => app.locals.sfdcMessageBridge.resume(session));
        }
        if (event.type === 'recording') {
            recordingSync.kick();
        }
    }));

    const mediaUpload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: config.mediaMaxBytes, files: 1, parts: 3 },
    });
    const syncMaxPages = config.syncMaxPages > 0 ? config.syncMaxPages : 20;

    app.post('/api/rtc/messages/inbound', authenticate, route(async (req, res) => {
        const message = req.body || {};
        if (typeof message.id !== 'string' || !message.id || message.id.length > 512
            || typeof message.from !== 'string' || !message.from || message.from.length > 512
            || typeof message.text !== 'string' || message.text.length > 8000) {
            throw new HttpError(400, 'RTC text message is invalid', { code: 'INVALID_RTC_MESSAGE' });
        }
        const streamKey = streamKeyFor(req.voicemlSession);
        const sid = `RT${createHash('sha256').update(`${message.from}|${message.id}`).digest('hex').slice(0, 32)}`;
        const sender = typeof message.sender === 'string' && message.sender ? message.sender : message.from;
        // The browser may identify the RTC peer, but an arbitrary sender claim
        // must not become a Salesforce end-user identity. E.164 and the SDK's
        // own SIP peer address are the accepted forms.
        if (!/^\+[1-9]\d{7,14}$/.test(sender) && sender !== message.from) {
            throw new HttpError(400, 'RTC text sender is invalid', { code: 'INVALID_RTC_SENDER' });
        }
        const channelAddress = config.sfdcMessaging?.channelAddressIdentifier || req.voicemlSession.identity;
        const timestamp = Number.isFinite(Date.parse(message.sentAt)) ? new Date(message.sentAt).toISOString() : new Date().toISOString();
        const event = {
            type: 'message',
            sid,
            direction: 'inbound',
            status: 'received',
            from: sender,
            to: channelAddress,
            body: message.text,
            transport: 'rtc',
            replyAddress: message.from,
            rtcRef: message.id,
            wantsReadReceipt: Boolean(message.wantsReadReceipt),
            num_segments: 1,
            num_media: 0,
            media: [],
            date_created: timestamp,
            date_updated: timestamp,
        };
        let recorded = null;
        await state.transaction(async () => {
            await conversationStore.upsert(streamKey, event);
            await conversationStore.linkRtcMessage(streamKey, message.id, sid, 'inbound');
            recorded = await eventHub.record(req.voicemlSession, event);
            await app.locals.sfdcMessageBridge?.record(req.voicemlSession, event);
        });
        if (recorded) {
            eventHub.deliver(req.voicemlSession, event, recorded.seq);
        }
        res.status(204).end();
        if (app.locals.sfdcMessageBridge) {
            inBackground('forward an RTC text', () => app.locals.sfdcMessageBridge.resume(req.voicemlSession));
        }
    }));

    app.post('/api/rtc/messages/receipt', authenticate, route(async (req, res) => {
        const input = req.body || {};
        const status = String(input.status || '').toLowerCase();
        if (typeof input.id !== 'string' || !input.id || !['sent', 'delivered', 'read', 'failed'].includes(status)) {
            throw new HttpError(400, 'RTC text receipt is invalid', { code: 'INVALID_RTC_RECEIPT' });
        }
        const streamKey = streamKeyFor(req.voicemlSession);
        const reference = await conversationStore.rtcMessage(streamKey, input.id);
        if (!reference) {
            res.status(202).end();
            return;
        }
        const event = {
            type: 'message-status',
            sid: reference.sid,
            status,
            transport: 'rtc',
            date_updated: new Date().toISOString(),
        };
        let recorded = null;
        await state.transaction(async () => {
            await conversationStore.applyStatus(streamKey, event);
            recorded = await eventHub.record(req.voicemlSession, event);
            await app.locals.sfdcMessageBridge?.record(req.voicemlSession, event);
        });
        eventHub.deliver(req.voicemlSession, event, recorded?.seq ?? null);
        res.status(204).end();
        if (app.locals.sfdcMessageBridge) {
            inBackground('acknowledge an RTC text receipt', () => app.locals.sfdcMessageBridge.resume(req.voicemlSession));
        }
    }));

    app.post('/api/rtc/messages/:commandId/result', authenticate, route(async (req, res) => {
        res.json(app.locals.rtcMessageRouter.complete(req.voicemlSession, req.params.commandId, req.body || {}));
    }));

    app.get('/api/messages/conversations', authenticate, route(async (req, res) => {
        const requested = Number.parseInt(req.query.limit, 10);
        const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 500) : 50;
        const stored = await conversationStore.list(streamKeyFor(req.voicemlSession), { limit });
        const conversations = await Promise.all(stored.map(async (conversation) => ({
            ...conversation,
            messages: await Promise.all(conversation.messages.map((message) => presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message))),
        })));
        res.json({ conversations });
    }));

    // VoiceML lists history newest first, as Twilio does. A sync without a
    // cursor starts at the newest page; with `stopWhenKnown` it stops at the
    // first page that changed nothing, which is how a refresh stays cheap.
    // A response that did not reach the oldest message returns `next`, the
    // cursor that continues the walk into older history.
    app.post('/api/messages/sync', authenticate, route(async (req, res) => {
        const cursor = syncCursor(req.body?.cursor);
        const stopWhenKnown = req.body?.stopWhenKnown === true;
        const requestedPages = Number.isInteger(req.body?.maxPages) && req.body.maxPages > 0
            ? Math.min(req.body.maxPages, syncMaxPages)
            : syncMaxPages;
        const pageSize = Number.isInteger(req.body?.pageSize) && req.body.pageSize > 0 && req.body.pageSize <= 100
            ? req.body.pageSize
            : undefined;
        const streamToken = streamKeyFor(req.voicemlSession);
        let page = cursor?.page ?? 0;
        let pageToken = cursor?.pageToken;
        let complete = false;
        let caughtUp = false;
        let next = null;
        let fetched = 0;
        for (let visited = 0; visited < requestedPages; visited += 1) {
            const result = await voicemlClient.listMessages(req.voicemlSession, {
                to: req.body?.to,
                from: req.body?.from,
                pageSize,
                page,
                pageToken,
            });
            const messages = result.messages || [];
            fetched += messages.length;
            let changed = 0;
            for (let index = 0; index < messages.length; index += SYNC_CONCURRENCY) {
                const batch = messages.slice(index, index + SYNC_CONCURRENCY);
                await Promise.all(batch.map(async (message) => {
                    const known = await conversationStore.get(streamToken, message.sid);
                    if (Number(message.num_media) > 0 && !(known?.media?.length > 0)) {
                        const media = await voicemlClient.listMessageMedia(req.voicemlSession, message.sid);
                        message.media = media.media_list || [];
                    }
                    if (!known || known.status !== message.status) {
                        changed += 1;
                    }
                }));
                // Each batch is stored in one write, not one per message.
                await state.transaction(() => Promise.all(batch.map((message) => conversationStore.upsert(streamToken, message))));
            }
            if (!result.next_page_uri) {
                complete = true;
                next = null;
                break;
            }
            const following = nextPageFrom(result.next_page_uri, req.voicemlSession.baseUrl);
            if (following.page === null && !following.pageToken) {
                complete = true;
                next = null;
                break;
            }
            page = following.page ?? page + 1;
            pageToken = following.pageToken;
            next = { page, ...(pageToken ? { pageToken } : {}) };
            if (stopWhenKnown && changed === 0) {
                caughtUp = true;
                break;
            }
        }
        const stored = await conversationStore.list(streamToken);
        const conversations = await Promise.all(stored.map(async (conversation) => ({
            ...conversation,
            messages: await Promise.all(conversation.messages.map((message) => presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message))),
        })));
        res.json({
            complete,
            caughtUp: complete || caughtUp,
            fetched,
            next,
            conversations,
        });
    }));

    app.post('/api/messages/media', authenticate, mediaUpload.single('file'), route(async (req, res) => {
        res.status(201).json(await mediaService.upload(req.voicemlSessionToken, req.voicemlSession, req.file, sessionStore));
    }));

    app.post('/api/messages', authenticate, route(async (req, res) => {
        requireFields(req.body, ['To', 'From']);
        if (typeof req.body.To !== 'string' || typeof req.body.From !== 'string' || (req.body.Body !== undefined && typeof req.body.Body !== 'string')) {
            throw new HttpError(400, 'To, From and Body must be strings', { code: 'INVALID_PARAMETER' });
        }
        const mediaUrls = mediaUrlsOf(req.body.MediaUrl);
        if (!req.body.Body && mediaUrls.length === 0) {
            throw new HttpError(400, 'Body or at least one MediaUrl is required', { code: 'MESSAGE_CONTENT_REQUIRED' });
        }
        await conversationStore.assertCanSend(streamKeyFor(req.voicemlSession), req.body.From, req.body.To);
        // Only the message itself is forwarded. Delivery receipts always come
        // back to this connector, whatever the request asked for.
        const created = await voicemlClient.createMessage(req.voicemlSession, {
            To: req.body.To,
            From: req.body.From,
            Body: req.body.Body,
            MediaUrl: mediaUrls.length > 0 ? mediaUrls : undefined,
            ValidityPeriod: req.body.ValidityPeriod,
            StatusCallback: `${config.publicBaseUrl}/api/public/voiceml/events/${req.voicemlSession.webhookId}`,
        });
        // What the thread shows is derived from the URLs, never from caller-supplied
        // attachment records.
        const media = await Promise.all(mediaUrls.map(async (url) => {
            const upload = await mediaService.originalUpload(url);
            return upload
                ? { sid: upload.sid, source_url: url, content_type: upload.content_type, filename: upload.filename }
                : { source_url: url };
        }));
        const message = await conversationStore.upsert(streamKeyFor(req.voicemlSession), {
            ...created,
            direction: 'outbound-api',
            media,
        });
        res.status(201).json(await presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message));
    }));

    app.get('/api/messages/:sid', authenticate, route(async (req, res) => {
        const message = await conversationStore.get(streamKeyFor(req.voicemlSession), req.params.sid);
        if (!message) {
            res.status(404).json({ message: 'Message not found', code: 'MESSAGE_NOT_FOUND' });
            return;
        }
        res.json(await presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message));
    }));

    // A session acts only on Voice Call records it created itself.
    const requireOwnedCallKey = async (req) => {
        if (!(await sessionStore.owns(req.voicemlSession, VENDOR_CALL_KEY, req.params.vendorCallKey))) {
            throw new HttpError(404, 'Voice call was not created by this session', { code: 'VOICE_CALL_NOT_FOUND' });
        }
    };

    app.post('/api/scv/voice-calls', authenticate, requireScrt, route(async (req, res) => {
        const tenant = tenantFor(req.body.tenant);
        requireFields(tenant, ['scrtBaseUrl', 'orgId', 'callCenterName']);
        requireFields(req.body, ['vendorCallKey']);
        if (typeof req.body.vendorCallKey !== 'string' || req.body.vendorCallKey.length > 255) {
            throw new HttpError(400, 'vendorCallKey must be a string of up to 255 characters', { code: 'INVALID_PARAMETER' });
        }
        // The browser reports the AccountSid VoiceML put on an incoming leg. A
        // leg for another account never becomes a Voice Call of this agent.
        if (req.body.accountSid !== undefined && req.body.accountSid !== null) {
            requireSid(req.body.accountSid, 'AC');
            if (req.body.accountSid.toLowerCase() !== String(req.voicemlSession.accountSid).toLowerCase()) {
                throw new HttpError(403, 'The call belongs to a different VoiceML account', { code: 'ACCOUNT_MISMATCH' });
            }
        }
        const result = await scvClient.createVoiceCall(tenant, req.body);
        await sessionStore.own(req.voicemlSession, VENDOR_CALL_KEY, req.body.vendorCallKey);
        if (result?.data?.voiceCallId) {
            await sessionStore.own(req.voicemlSession, VOICE_CALL, result.data.voiceCallId);
            await sessionStore.trackActiveVoiceCall(req.voicemlSession, result.data.voiceCallId, tenant);
            await recordingSync.link(req.voicemlSession, { vendorCallKey: req.body.vendorCallKey, voiceCallId: result.data.voiceCallId, tenant });
        }
        send(res, result, 201);
    }));

    // Closes the agent's Voice Calls that are still marked active but whose tab
    // is gone: one this session created that the browser no longer tracks, or
    // one from a session with no open event stream (a closed or reloaded tab).
    // The browser calls this once its Device holds the agent's tab lock and is
    // registered, before it accepts calls, and lists the calls it still has.
    app.post('/api/scv/voice-calls/close-orphans', authenticate, requireScrt, route(async (req, res) => {
        const keep = new Set(Array.isArray(req.body?.keep) ? req.body.keep.filter((id) => typeof id === 'string') : []);
        const startedAt = sessionStore.now();
        const closed = [];
        const failed = [];
        // Right after a restart no stream has reconnected yet, so a live tab
        // would look gone. Until browsers have had time to reconnect, only this
        // session's own untracked calls are closed.
        const streamsSettled = startedAt - appStartedAt >= ORPHAN_STREAM_GRACE_MS;
        for (const call of await sessionStore.activeVoiceCallsFor(req.voicemlSession)) {
            const ownSession = call.sessionKey === req.voicemlSession.key;
            if (keep.has(call.voiceCallId) || call.createdAt > startedAt
                || (!ownSession && (!streamsSettled || eventHub.hasLiveStream(call.streamKey)))) {
                continue;
            }
            try {
                await scvClient.updateVoiceCall(tenantFor(call.tenant), call.voiceCallId, {
                    isActiveCall: false,
                    endTime: new Date(startedAt).toISOString(),
                });
                await sessionStore.releaseActiveVoiceCall(req.voicemlSession, call.voiceCallId);
                closed.push(call.voiceCallId);
            } catch (error) {
                failed.push(call.voiceCallId);
                console.error(`Could not close orphaned Voice Call ${call.voiceCallId}: ${error.message}`);
            }
        }
        res.json({ closed, failed });
    }));

    app.patch('/api/scv/voice-calls/:voiceCallId', authenticate, requireScrt, route(async (req, res) => {
        const { tenant: supplied, ...update } = req.body || {};
        if (!(await sessionStore.owns(req.voicemlSession, VOICE_CALL, req.params.voiceCallId))) {
            throw new HttpError(404, 'Voice call was not created by this session', { code: 'VOICE_CALL_NOT_FOUND' });
        }
        const unknown = Object.keys(update).filter((field) => !VOICE_CALL_UPDATE_FIELD_SET.has(field));
        if (unknown.length > 0) {
            throw new HttpError(400, `Voice call fields cannot be updated: ${unknown.join(', ')}`, { code: 'INVALID_PARAMETER' });
        }
        const result = await scvClient.updateVoiceCall(tenantFor(supplied), req.params.voiceCallId, update);
        if (update.isActiveCall === false) {
            await sessionStore.releaseActiveVoiceCall(req.voicemlSession, req.params.voiceCallId);
        }
        send(res, result);
    }));

    app.post('/api/scv/voice-calls/:vendorCallKey/messages', authenticate, requireScrt, route(async (req, res) => {
        const { tenant: supplied, ...transcript } = req.body || {};
        requireFields(transcript, ['content']);
        await requireOwnedCallKey(req);
        send(res, await scvClient.createTranscript(tenantFor(supplied), req.params.vendorCallKey, transcript), 201);
    }));

    app.post('/api/scv/voice-calls/:vendorCallKey/realtime-transcripts', authenticate, requireScrt, route(async (req, res) => {
        const { tenant: supplied, events } = req.body || {};
        if (!Array.isArray(events)) {
            throw new HttpError(400, 'events must be an array', { code: 'INVALID_EVENTS' });
        }
        await requireOwnedCallKey(req);
        send(res, await scvClient.sendRealtimeTranscript(tenantFor(supplied), req.params.vendorCallKey, events));
    }));

    const requireOwnedCallSid = async (req) => {
        requireSid(req.params.callSid, 'CA');
        if (!(await sessionStore.owns(req.voicemlSession, CALL_SID, req.params.callSid))) {
            throw new HttpError(404, 'Voice call was not created by this session', { code: 'VOICE_CALL_NOT_FOUND' });
        }
    };
    const requireOwnedConference = async (req) => {
        const conferenceId = req.params.conferenceId || req.body?.conferenceId;
        if (typeof conferenceId !== 'string' || !(await sessionStore.owns(req.voicemlSession, CONFERENCE, conferenceId))) {
            throw new HttpError(404, 'Conference was not created by this session', { code: 'CONFERENCE_NOT_FOUND' });
        }
        return conferenceId;
    };

    app.post('/api/voiceml/calls/:callSid/register', authenticate, route(async (req, res) => {
        requireSid(req.params.callSid, 'CA');
        requireFields(req.body, ['vendorCallKey']);
        const previousRegistrations = req.body.previousRegistrations || [];
        if (!Array.isArray(previousRegistrations) || previousRegistrations.length > 20) {
            throw new HttpError(400, 'Invalid previous Call SID registrations', { code: 'INVALID_CALL_SID_ALIAS' });
        }
        for (const entry of previousRegistrations) {
            if (!entry || !Number.isInteger(entry.registrationSequence) || entry.registrationSequence < 1) {
                throw new HttpError(400, 'Invalid previous Call SID registration sequence', { code: 'INVALID_CALL_SID_ALIAS' });
            }
            requireSid(entry.callSid, 'CA');
        }
        const registrationSequence = req.body.registrationSequence;
        if (registrationSequence !== undefined && (!Number.isInteger(registrationSequence) || registrationSequence < 1)) {
            throw new HttpError(400, 'Invalid Call SID registration sequence', { code: 'INVALID_CALL_SID_SEQUENCE' });
        }
        if (!(await sessionStore.owns(req.voicemlSession, VENDOR_CALL_KEY, req.body.vendorCallKey))) {
            throw new HttpError(404, 'Voice call was not created by this session', { code: 'VOICE_CALL_NOT_FOUND' });
        }
        await sessionStore.own(req.voicemlSession, CALL_SID, req.params.callSid);
        for (const entry of previousRegistrations) {
            await sessionStore.own(req.voicemlSession, CALL_SID, entry.callSid);
        }
        const result = await recordingSync.attachCallSid(req.voicemlSession, req.body.vendorCallKey, req.params.callSid, {
            previousRegistrations,
            registrationSequence: registrationSequence || null,
            validateOwnership: true,
        });
        res.json({ success: true, ...(result.pending ? { pending: true } : {}) });
    }));

    app.post('/api/voiceml/calls/:callSid/transfer', authenticate, route(async (req, res) => {
        await requireOwnedCallSid(req);
        if (req.body?.vendorCallKey !== undefined && !(await sessionStore.owns(req.voicemlSession, VENDOR_CALL_KEY, req.body.vendorCallKey))) {
            throw new HttpError(404, 'Voice call was not created by this session', { code: 'VOICE_CALL_NOT_FOUND' });
        }
        res.json(await app.locals.callControl.transfer(req.voicemlSession, {
            agentCallSid: req.params.callSid,
            to: req.body?.to,
            callerId: req.body?.callerId,
        }));
    }));

    app.post('/api/voiceml/calls/:callSid/conference', authenticate, route(async (req, res) => {
        await requireOwnedCallSid(req);
        requireFields(req.body, ['vendorCallKey']);
        if (!(await sessionStore.owns(req.voicemlSession, VENDOR_CALL_KEY, req.body.vendorCallKey))) {
            throw new HttpError(404, 'Voice call was not created by this session', { code: 'VOICE_CALL_NOT_FOUND' });
        }
        const result = await app.locals.callControl.conference(req.voicemlSession, {
            agentCallSid: req.params.callSid,
            vendorCallKey: req.body.vendorCallKey,
        });
        await sessionStore.own(req.voicemlSession, CONFERENCE, result.conferenceName);
        if (result.conferenceSid) {
            await sessionStore.own(req.voicemlSession, CONFERENCE, result.conferenceSid);
        }
        res.json(result);
    }));

    app.post('/api/voiceml/conferences/:conferenceId/participants', authenticate, route(async (req, res) => {
        const conferenceId = await requireOwnedConference(req);
        res.status(201).json(await app.locals.callControl.addParticipant(req.voicemlSession, {
            conferenceId,
            to: req.body?.to,
            from: req.body?.from,
            muted: req.body?.muted === true,
        }));
    }));

    app.post('/api/voiceml/conferences/:conferenceId/participants/:callSid', authenticate, route(async (req, res) => {
        const conferenceId = await requireOwnedConference(req);
        requireSid(req.params.callSid, 'CA');
        res.json(await app.locals.callControl.updateParticipant(req.voicemlSession, {
            conferenceId,
            callSid: req.params.callSid,
            hold: req.body?.hold,
            muted: req.body?.muted,
        }));
    }));

    app.delete('/api/voiceml/conferences/:conferenceId/participants/:callSid', authenticate, route(async (req, res) => {
        const conferenceId = await requireOwnedConference(req);
        requireSid(req.params.callSid, 'CA');
        res.json(await app.locals.callControl.removeParticipant(req.voicemlSession, {
            conferenceId,
            callSid: req.params.callSid,
        }));
    }));

    app.post('/api/voiceml/calls/:callSid/supervise', authenticate, route(async (req, res) => {
        await requireOwnedCallSid(req);
        const conferenceId = await requireOwnedConference(req);
        res.status(201).json(await app.locals.callControl.supervise(req.voicemlSession, {
            conferenceId,
            mode: req.body?.mode,
            supervisorIdentity: req.body?.supervisorIdentity,
            from: req.body?.from,
        }));
    }));

    app.post('/api/voiceml/calls/:callSid/recordings', authenticate, route(async (req, res) => {
        res.status(201).json(await voicemlClient.startRecording(req.voicemlSession, req.params.callSid));
    }));

    app.get('/api/voiceml/calls/:callSid/recordings', authenticate, route(async (req, res) => {
        res.json(await voicemlClient.listCallRecordings(req.voicemlSession, req.params.callSid));
    }));

    app.post('/api/voiceml/calls/:callSid/recordings/Twilio.CURRENT', authenticate, route(async (req, res) => {
        requireFields(req.body, ['Status']);
        if (!['paused', 'in-progress'].includes(req.body.Status)) {
            throw new HttpError(400, 'Status must be paused or in-progress', { code: 'INVALID_RECORDING_STATUS' });
        }
        res.json(await voicemlClient.setRecordingPaused(req.voicemlSession, req.params.callSid, req.body.Status === 'paused'));
    }));

    app.post('/api/voiceml/recording-links', authenticate, route(async (req, res) => {
        let { recordingSid, callSid, callId } = req.body;
        requireFields(req.body, ['callId']);
        if (!recordingSid) {
            requireSid(callSid, 'CA');
            const recording = newestRecording(await voicemlClient.listCallRecordings(req.voicemlSession, callSid));
            if (!recording) {
                throw new HttpError(404, 'No recording exists for this call', { code: 'RECORDING_NOT_FOUND' });
            }
            recordingSid = recording.sid;
        }
        requireSid(recordingSid, 'RE');
        const recording = await voicemlClient.getRecording(req.voicemlSession, recordingSid, callSid);
        const grant = await sessionStore.createRecordingGrant(
            req.voicemlSessionToken,
            req.voicemlSession,
            recordingSid,
            callId,
            config.recordingLinkTtlSeconds,
        );
        const url = createRecordingLink({
            secret: config.recordingLinkSecret,
            publicBaseUrl: config.publicBaseUrl,
            grantId: grant.id,
            expiresAt: grant.expiresAt,
        });
        const duration = Number(recording?.duration);
        res.json({
            url,
            duration: Number.isFinite(duration) ? duration : undefined,
            callId,
        });
    }));

    app.get('/api/public/recordings/:grantId/content', route(async (req, res) => {
        const expiresAt = Number(req.query.expires);
        verifyRecordingLink({
            secret: config.recordingLinkSecret,
            grantId: req.params.grantId,
            expiresAt,
            suppliedSignature: req.query.signature,
        });
        const grant = await sessionStore.getRecordingGrant(req.params.grantId);
        if (grant.kind === 'upload') {
            const served = await mediaService.serveUpload(grant, req.get('range'));
            res.status(served.status);
            for (const [header, value] of Object.entries(served.headers)) {
                res.set(header, value);
            }
            served.stream.on('error', (error) => res.destroy(error)).pipe(res);
            return;
        }
        if (grant.kind === 'remote' && !grant.sourceUrl) {
            res.status(404).json({ message: 'Media URL is missing', code: 'MEDIA_NOT_FOUND' });
            return;
        }
        const listener = new AbortController();
        res.on('close', () => listener.abort());
        const transfer = { signal: listener.signal };
        const upstream = grant.kind === 'remote'
            ? await voicemlClient.fetchMedia(grant, grant.sourceUrl, req.get('range'), transfer)
            : await voicemlClient.getRecordingAudio(grant, grant.recordingSid, req.get('range'), transfer);
        res.status(upstream.status);
        for (const header of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
            const value = upstream.headers.get(header);
            if (value) {
                res.set(header, value);
            }
        }
        // Media a carrier or an end user supplied renders on this origin only
        // when its type is known to be passive; anything else is downloaded.
        const filename = grant.kind === 'remote' ? grant.filename || 'attachment' : `${grant.recordingSid}.wav`;
        res.set(mediaResponseHeaders(upstream.headers.get('content-type'), filename));
        if (!upstream.body) {
            res.end();
            return;
        }
        Readable.fromWeb(upstream.body).on('error', (error) => res.destroy(error)).pipe(res);
    }));

    app.get('/api/voiceml/sip-domains/:domainSid/recording', authenticate, route(async (req, res) => {
        res.json(await voicemlClient.getSipDomainRecording(req.voicemlSession, req.params.domainSid));
    }));

    app.post('/api/voiceml/sip-domains/:domainSid/recording', authenticate, route(async (req, res) => {
        requireFields(req.body, ['mode']);
        res.json(await voicemlClient.setSipDomainRecording(req.voicemlSession, req.params.domainSid, req.body));
    }));

    app.get('/api/admin/jobs', requireOperator, route(async (req, res) => {
        const bridge = app.locals.sfdcMessageBridge;
        if (!bridge) {
            throw new HttpError(503, 'Salesforce messaging bridge is not enabled', { code: 'SFDC_MESSAGING_DISABLED' });
        }
        res.json({
            jobs: await bridge.failedJobs({ limit: req.query.limit }),
            counts: await bridge.counts(),
        });
    }));

    app.post('/api/admin/jobs/:id/replay', requireOperator, route(async (req, res) => {
        const bridge = app.locals.sfdcMessageBridge;
        if (!bridge) {
            throw new HttpError(503, 'Salesforce messaging bridge is not enabled', { code: 'SFDC_MESSAGING_DISABLED' });
        }
        const result = await bridge.replayFailed(req.params.id);
        if (result === 'missing') {
            throw new HttpError(404, 'Forwarding job was not found', { code: 'JOB_NOT_FOUND' });
        }
        if (result === 'conflict') {
            throw new HttpError(409, 'Only a failed forwarding job can be replayed', { code: 'JOB_NOT_REPLAYABLE' });
        }
        res.json({ success: true, id: req.params.id, state: 'queued' });
    }));

    app.use('/api', (req, res) => {
        res.status(404).json({ message: 'API route not found', code: 'NOT_FOUND' });
    });

    // Nothing outside the API may serve configuration or source files. This
    // guard runs regardless of what DIST_DIRECTORY contains.
    app.use((req, res, next) => {
        if (!req.path.startsWith('/api/') && isBlockedPublicPath(req.path)) {
            res.status(404).json({ message: 'Not found', code: 'NOT_FOUND' });
            return;
        }
        next();
    });

    if (config.distDirectory && existsSync(config.distDirectory)) {
        assertSafeDistDirectory(config.distDirectory);
        const serveStatic = express.static(config.distDirectory, { index: false, dotfiles: 'deny' });
        // Only built browser assets are ever served: an allowlist of asset
        // extensions, never configuration, manifests or source files.
        app.use((req, res, next) => {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                next();
                return;
            }
            const extension = path.extname(req.path).toLowerCase();
            if (extension && !STATIC_EXTENSIONS.has(extension)) {
                next();
                return;
            }
            serveStatic(req, res, next);
        });
        app.get('/', (req, res) => res.sendFile(path.join(config.distDirectory, 'index.html')));
        app.get('/login', (req, res) => res.sendFile(path.join(config.distDirectory, 'login.html')));
        app.get('/messages', (req, res) => res.sendFile(path.join(config.distDirectory, 'messages.html')));
        app.get('/utility', (req, res) => res.sendFile(path.join(config.distDirectory, 'utility.html')));
    }

    // Drops what nothing references any more: sessions that expired without a
    // logout, with their threads and event logs; events kept for streams that
    // no longer exist; grants, correlations and queued work past their time;
    // and upload files past retention. index.js runs this periodically.
    app.locals.maintenance = async () => {
        const swept = await state.sweep(undefined, {
            threadRetentionMs: (config.threadRetentionSeconds > 0 ? config.threadRetentionSeconds : 7776000) * 1000,
        });
        // Retries recordings whose Salesforce write is due, after a restart too.
        await app.locals.recordingSync?.kick();
        const expired = await mediaService.sweepExpired({
            retentionSeconds: config.mediaRetentionSeconds > 0 ? config.mediaRetentionSeconds : 604800,
        });
        return { swept: swept.sessions, dropped: swept.streams, expired };
    };

    app.use((error, req, res, next) => {
        if (res.headersSent) {
            next(error);
            return;
        }
        const status = error.status || (error.type === 'entity.parse.failed' ? 400 : error.code === 'LIMIT_FILE_SIZE' ? 413 : error.code?.startsWith('LIMIT_') ? 400 : 500);
        if (status >= 500) {
            console.error(`[${req.method} ${req.path}]`, error.message);
        }
        res.status(status).json({
            message: status >= 500 && !error.status ? 'Connector request failed' : error.message,
            code: error.code || 'CONNECTOR_ERROR',
            // The upstream's own explanation, so the caller is not left with only a status code.
            ...(error.body && typeof error.body === 'object' ? { details: error.body } : {}),
        });
    });

    return app;
}
