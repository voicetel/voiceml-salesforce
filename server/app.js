import { existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import compression from 'compression';
import express from 'express';
import multer from 'multer';
import { ConversationStore } from './conversation-store.js';
import { DEFAULT_ICE_SERVERS } from './config.js';
import { EventHub } from './event-hub.js';
import { HttpError, requireFields, requireSid } from './http.js';
import { MediaService, mediaResponseHeaders } from './media-service.js';
import { createRecordingLink, verifyRecordingLink } from './recording-links.js';
import { FileReplayStore } from './replay-store.js';
import { ScvClient, VOICE_CALL_UPDATE_FIELDS } from './scv-client.js';
import { SfdcMessageBridge } from './sfdc-message-bridge.js';
import { SfdcMessagingClient } from './sfdc-messaging-client.js';
import { SfdcOAuthClient } from './sfdc-oauth-client.js';
import { SfdcPubSubClient } from './sfdc-pubsub-client.js';
import { SessionStore } from './session-store.js';
import { TurnCredentialService } from './turn-credentials.js';
import { VoiceMLClient } from './voiceml-client.js';
import { normalizeVoiceMLWebhook, verifyVoiceMLSignature } from './voiceml-events.js';

const SYNC_CONCURRENCY = 4;
const MAX_MEDIA_URLS = 10;
const VOICE_CALL_UPDATE_FIELD_SET = new Set(VOICE_CALL_UPDATE_FIELDS);
const OWNED_LIMIT = 200;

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

// Bounded record of what a session created, so it can only act on its own.
function own(set, value) {
    set.add(value);
    if (set.size > OWNED_LIMIT) {
        set.delete(set.values().next().value);
    }
}

// Viewable media is either an upload this connector stored itself, looked up by
// its link and never by anything the caller claims, or media on the account's
// own VoiceML origin.
function presentMessage(mediaService, sessionStore, sessionToken, session, message) {
    return {
        ...message,
        media: (message.media || []).map((media) => {
            let allowed = Boolean(media.sourceUrl && mediaService.originalUpload(media.sourceUrl));
            if (!allowed && media.sourceUrl) {
                try {
                    allowed = new URL(media.sourceUrl).origin === session.baseUrl;
                } catch {
                    allowed = false;
                }
            }
            return {
                ...media,
                allowed,
                url: allowed ? mediaService.grantForView(sessionToken, session, media, sessionStore) : null,
            };
        }),
    };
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

export function contentSecurityPolicy({ publicBaseUrl, softphoneWssOrigins = [] } = {}) {
    let connectOrigin = '';
    try {
        connectOrigin = ` ${new URL(publicBaseUrl).origin}`;
    } catch {
        connectOrigin = '';
    }
    const sockets = softphoneWssOrigins.length > 0 ? softphoneWssOrigins.join(' ') : 'wss:';
    return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'${connectOrigin} ${sockets}; media-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors https://*.lightning.force.com https://*.salesforce.com https://*.my.salesforce.com`;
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
    fetchImpl = globalThis.fetch,
    sessionStore = new SessionStore({ ttlSeconds: config.sessionTtlSeconds }),
    scvClient = new ScvClient({
        fetchImpl,
        privateKey: config.scvPrivateKey,
        privateKeyFile: config.scvPrivateKeyFile,
        allowedOrgIds: config.scvAllowedOrgIds,
        providerName: config.scvProviderName,
        allowInsecureDev: config.scvAllowInsecureDev,
        timeoutMs: config.requestTimeoutMs,
    }),
    voicemlClient = new VoiceMLClient({
        fetchImpl,
        allowedBaseUrls: config.voicemlAllowedBaseUrls,
        timeoutMs: config.requestTimeoutMs,
    }),
    eventHub = new EventHub(),
    conversationStore = new ConversationStore(),
    mediaService = new MediaService({
        directory: config.mediaStorageDir,
        maxBytes: config.mediaMaxBytes,
        publicBaseUrl: config.publicBaseUrl,
        secret: config.recordingLinkSecret,
        ttlSeconds: config.mediaLinkTtlSeconds,
    }),
    rateLimiter = null,
    turnService = null,
} = {}) {
    if (!config) {
        throw new Error('config is required');
    }
    const app = express();
    app.disable('x-powered-by');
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
            conversationStore,
            eventHub,
            channelAddressIdentifier: config.sfdcMessaging.channelAddressIdentifier,
            allowedAccountSid: config.sfdcMessaging.allowedAccountSid,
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
    const csp = contentSecurityPolicy(config);
    app.locals.eventHub = eventHub;

    app.use((req, res, next) => {
        res.set({
            'Content-Security-Policy': csp,
            'Cross-Origin-Resource-Policy': 'cross-origin',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            'Permissions-Policy': 'microphone=(self)',
        });
        next();
    });
    app.use(compression());
    app.use(express.json({ limit: '64kb', type: 'application/json' }));

    const authenticate = route(async (req, res, next) => {
        const match = /^Bearer ([A-Za-z0-9_-]{32,})$/.exec(req.get('authorization') || '');
        if (!match) {
            throw new HttpError(401, 'VoiceML session is required', { code: 'SESSION_REQUIRED' });
        }
        req.voicemlSessionToken = match[1];
        req.voicemlSession = sessionStore.get(req.voicemlSessionToken, req.get('x-csrf-token'));
        conversationStore.bind(req.voicemlSession.eventStreamToken, req.voicemlSession.accountSid);
        app.locals.sfdcMessageBridge?.remember(req.voicemlSessionToken, req.voicemlSession);
        next();
    });

    app.get('/api/health', (req, res) => {
        res.json({ status: 'ok' });
    });

    app.post('/api/public/session', route(async (req, res) => {
        requireFields(req.body, ['accountSid', 'apiKey', 'baseUrl']);
        requireSid(req.body.accountSid, 'AC');
        if (typeof req.body.apiKey !== 'string' || req.body.apiKey.length > 512) {
            throw new HttpError(400, 'VoiceML API key is invalid', { code: 'INVALID_API_KEY' });
        }
        // The allowlist is checked before any credential leaves the connector.
        if (allowedAccountSids.length > 0 && !allowedAccountSids.includes(req.body.accountSid)) {
            throw new HttpError(403, 'VoiceML account is not allowed by this deployment', { code: 'ACCOUNT_NOT_ALLOWED' });
        }
        if (!limiter.take(req.ip || 'unknown')) {
            res.set('Retry-After', '60');
            throw new HttpError(429, 'Too many sign-in attempts from this address; wait a minute and try again', { code: 'RATE_LIMITED' });
        }
        if (sessionStore.activeCount() >= maxActiveSessions) {
            throw new HttpError(503, 'Too many agent sessions are active; try again soon', { code: 'SESSION_CAPACITY' });
        }
        const session = {
            accountSid: req.body.accountSid,
            apiKey: req.body.apiKey,
            baseUrl: voicemlClient.validateBaseUrl(req.body.baseUrl),
        };
        await voicemlClient.validateCredentials(session);
        const created = sessionStore.create(session);
        app.locals.sfdcMessageBridge?.remember(created.sessionToken, sessionStore.getByToken(created.sessionToken));
        const { eventStreamToken, webhookId, ...publicSession } = created;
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
            expiresAt: req.voicemlSession.expiresAt,
            iceServers: await resolveIceServers(),
            eventsUrl: `${config.publicBaseUrl}/api/public/events/${req.voicemlSession.eventStreamToken}`,
            webhookUrl: `${config.publicBaseUrl}/api/public/voiceml/events/${req.voicemlSession.webhookId}`,
        });
    }));

    app.post('/api/session/logout', authenticate, (req, res) => {
        eventHub.closeSession(req.voicemlSession);
        conversationStore.clear(req.voicemlSession.eventStreamToken);
        app.locals.sfdcMessageBridge?.forget(req.voicemlSessionToken);
        sessionStore.destroy(req.voicemlSessionToken);
        res.json({ success: true });
    });

    app.get('/api/public/events/:streamId', route(async (req, res) => {
        const session = sessionStore.getByEventStream(req.params.streamId);
        eventHub.register(session, res, () => {
            try {
                sessionStore.getByEventStream(req.params.streamId);
                return true;
            } catch {
                return false;
            }
        });
    }));

    app.post('/api/public/voiceml/events/:webhookId', express.urlencoded({ extended: false, limit: '64kb' }), route(async (req, res) => {
        const session = sessionStore.getByWebhookId(req.params.webhookId);
        verifyVoiceMLSignature({
            apiKey: session.apiKey,
            url: `${config.publicBaseUrl}${req.originalUrl}`,
            params: req.body,
            suppliedSignature: req.get('x-twilio-signature'),
        });
        const event = normalizeVoiceMLWebhook(req.body);
        conversationStore.bind(session.eventStreamToken, session.accountSid);
        if (event.type === 'message') {
            conversationStore.upsert(session.eventStreamToken, event);
        } else if (event.type === 'message-status') {
            conversationStore.applyStatus(session.eventStreamToken, event);
        }
        eventHub.publish(session, event);
        // The agent is served and VoiceML is acknowledged first. Forwarding to
        // Salesforce then runs on its own with retries, so a Salesforce outage
        // neither delays the agent nor turns the callback into a failure.
        res.status(204).end();
        app.locals.sfdcMessageBridge?.accept(session, event);
    }));

    const mediaUpload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: config.mediaMaxBytes, files: 1, parts: 3 },
    });
    const syncMaxPages = config.syncMaxPages > 0 ? config.syncMaxPages : 20;

    app.get('/api/messages/conversations', authenticate, (req, res) => {
        const requested = Number.parseInt(req.query.limit, 10);
        const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 500) : 50;
        const conversations = conversationStore.list(req.voicemlSession.eventStreamToken, { limit }).map((conversation) => ({
            ...conversation,
            messages: conversation.messages.map((message) => presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message)),
        }));
        res.json({ conversations });
    });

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
        const streamToken = req.voicemlSession.eventStreamToken;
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
                await Promise.all(messages.slice(index, index + SYNC_CONCURRENCY).map(async (message) => {
                    const known = conversationStore.get(streamToken, message.sid);
                    if (Number(message.num_media) > 0 && !(known?.media?.length > 0)) {
                        const media = await voicemlClient.listMessageMedia(req.voicemlSession, message.sid);
                        message.media = media.media_list || [];
                    }
                    if (!known || known.status !== message.status) {
                        changed += 1;
                    }
                    conversationStore.upsert(streamToken, message);
                }));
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
        res.json({
            complete,
            caughtUp: complete || caughtUp,
            fetched,
            next,
            conversations: conversationStore.list(streamToken).map((conversation) => ({
                ...conversation,
                messages: conversation.messages.map((message) => presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message)),
            })),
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
        conversationStore.assertCanSend(req.voicemlSession.eventStreamToken, req.body.From, req.body.To);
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
        const media = mediaUrls.map((url) => {
            const upload = mediaService.originalUpload(url);
            return upload
                ? { sid: upload.sid, source_url: url, content_type: upload.content_type, filename: upload.filename }
                : { source_url: url };
        });
        const message = conversationStore.upsert(req.voicemlSession.eventStreamToken, {
            ...created,
            direction: 'outbound-api',
            media,
        });
        res.status(201).json(presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message));
    }));

    app.get('/api/messages/:sid', authenticate, (req, res) => {
        const message = conversationStore.get(req.voicemlSession.eventStreamToken, req.params.sid);
        if (!message) {
            res.status(404).json({ message: 'Message not found', code: 'MESSAGE_NOT_FOUND' });
            return;
        }
        res.json(presentMessage(mediaService, sessionStore, req.voicemlSessionToken, req.voicemlSession, message));
    });

    // A session acts only on Voice Call records it created itself.
    const requireOwnedCallKey = (req) => {
        if (!req.voicemlSession.vendorCallKeys?.has(req.params.vendorCallKey)) {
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
        const result = await scvClient.createVoiceCall(tenant, req.body);
        own(req.voicemlSession.vendorCallKeys, req.body.vendorCallKey);
        if (result?.data?.voiceCallId) {
            own(req.voicemlSession.voiceCallIds, result.data.voiceCallId);
        }
        send(res, result, 201);
    }));

    app.patch('/api/scv/voice-calls/:voiceCallId', authenticate, requireScrt, route(async (req, res) => {
        const { tenant: supplied, ...update } = req.body || {};
        if (!req.voicemlSession.voiceCallIds?.has(req.params.voiceCallId)) {
            throw new HttpError(404, 'Voice call was not created by this session', { code: 'VOICE_CALL_NOT_FOUND' });
        }
        const unknown = Object.keys(update).filter((field) => !VOICE_CALL_UPDATE_FIELD_SET.has(field));
        if (unknown.length > 0) {
            throw new HttpError(400, `Voice call fields cannot be updated: ${unknown.join(', ')}`, { code: 'INVALID_PARAMETER' });
        }
        send(res, await scvClient.updateVoiceCall(tenantFor(supplied), req.params.voiceCallId, update));
    }));

    app.post('/api/scv/voice-calls/:vendorCallKey/messages', authenticate, requireScrt, route(async (req, res) => {
        const { tenant: supplied, ...transcript } = req.body || {};
        requireFields(transcript, ['content']);
        requireOwnedCallKey(req);
        send(res, await scvClient.createTranscript(tenantFor(supplied), req.params.vendorCallKey, transcript), 201);
    }));

    app.post('/api/scv/voice-calls/:vendorCallKey/realtime-transcripts', authenticate, requireScrt, route(async (req, res) => {
        const { tenant: supplied, events } = req.body || {};
        if (!Array.isArray(events)) {
            throw new HttpError(400, 'events must be an array', { code: 'INVALID_EVENTS' });
        }
        requireOwnedCallKey(req);
        send(res, await scvClient.sendRealtimeTranscript(tenantFor(supplied), req.params.vendorCallKey, events));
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
        const grant = sessionStore.createRecordingGrant(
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
        const grant = sessionStore.getRecordingGrant(req.params.grantId);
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
        const upstream = grant.kind === 'remote'
            ? await voicemlClient.fetchMedia(grant, grant.sourceUrl, req.get('range'))
            : await voicemlClient.getRecordingAudio(grant, grant.recordingSid, req.get('range'));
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
    }

    // Drops what nothing references any more: threads of sessions that expired
    // without a logout, events queued for dead streams, old correlations and
    // upload files past retention. index.js runs this periodically.
    app.locals.maintenance = async () => {
        const swept = conversationStore.sweep({
            maxIdleMs: (config.sessionTtlSeconds > 0 ? config.sessionTtlSeconds : 28800) * 1000,
        });
        const dropped = eventHub.prune((streamToken) => {
            try {
                sessionStore.getByEventStream(streamToken);
                return true;
            } catch {
                return false;
            }
        });
        const expired = await mediaService.sweepExpired({
            retentionSeconds: config.mediaRetentionSeconds > 0 ? config.mediaRetentionSeconds : 604800,
        });
        app.locals.sfdcMessageBridge?.store.prune();
        return { swept, dropped, expired };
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
