import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import { EventEmitter } from '../src/events.js';
import { VoiceMLSdk } from '../src/voiceml-sdk.js';
import { openState } from '../server/state-db.js';

export const ACCOUNT_SID = 'AC11111111111111111111111111111111';
export const CALL_SID = 'CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const RECORDING_SID = 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const CALLER_ID = '+18025550191';
export const CUSTOMER_NUMBER = '+16315550100';
export const AGENT_ID = '005000000000000AAA';
export const VOICE_CALL_ID = '0LQ000000000000AAA';
// The key the tests seal their state databases with, independent of every other test secret.
export const STATE_ENCRYPTION_KEY = 'test-only-state-encryption-key-0123456789abcdef';
export const AGENT_ACCESS_KEY = 'test-only-agent-access-key';

// A state database for one test. In memory unless a path is given, so nothing
// is left on disk; a path is what a restart test reopens.
export function testState(filePath = ':memory:') {
    return openState({ filePath, encryptionKey: STATE_ENCRYPTION_KEY });
}

export function tenant() {
    return {
        scrtBaseUrl: 'https://example.my.salesforce-scrt.com',
        orgId: '00D000000000000AAA',
        callCenterName: 'VoiceML_Contact_Center',
    };
}

export function callCenterConfig() {
    return {
        ...tenant(),
        scrtUrl: tenant().scrtBaseUrl,
        organizationId: tenant().orgId,
        userId: AGENT_ID,
        userName: 'agent@example.com',
        userFullName: 'Test Agent',
        '/reqGeneralInfo/reqInternalName': tenant().callCenterName,
    };
}

export class FakeSoftphone extends EventEmitter {
    constructor() {
        super();
        this.configuration = {
            identity: 'agent1',
            callerId: CALLER_ID,
        };
        this.ready = false;
        this.start = vi.fn(async () => { this.ready = true; });
        this.stop = vi.fn(async () => { this.ready = false; });
        this.dial = vi.fn(async () => ({ sessionId: 'rtc-outbound-1', providerCallId: CALL_SID }));
        this.accept = vi.fn(async () => {});
        this.decline = vi.fn(async () => {});
        this.end = vi.fn(async () => {});
        this.mute = vi.fn(async () => {});
        this.hold = vi.fn(async (_sessionId, held) => held);
        this.swap = vi.fn(async () => []);
        this.consult = vi.fn(async () => ({ sessionId: 'rtc-consult-1', providerCallId: null }));
        this.cancelConsult = vi.fn(async () => true);
        this.sendDigits = vi.fn(async () => {});
        this.sendText = vi.fn(async (to, _text, options) => ({ id: options?.id || 'rtc-text-1', to }));
        this.updateIceServers = vi.fn(() => true);
        this.getAudioDiagnostics = vi.fn(async () => ({ capabilities: {}, permission: { state: 'prompt' } }));
        this.testMicrophone = vi.fn(async () => ({ status: 'completed' }));
        this.testOutput = vi.fn(async () => ({ status: 'completed' }));
        this.startVideo = vi.fn(async () => ({ status: 'supported' }));
        this.stopVideo = vi.fn(async () => ({ status: 'supported' }));
        this.getMedia = vi.fn(() => ({ localVideo: null, remoteVideo: null, videoTracks: 0 }));
        this.getRtcCapabilities = vi.fn(async () => ({
            hold: true, multiCall: false, callWaiting: false, swap: false, consult: false,
            meeting: { video: { status: 'unsupported', reason: 'not enabled' } },
        }));
        this.capabilities = {};
    }
}

export function fakeApi() {
    return {
        hasSession: true,
        setSession: vi.fn(function (session) { this.hasSession = Boolean(session); }),
        logout: vi.fn(async () => ({ success: true })),
        config: vi.fn(async () => ({
            iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'turn:turn.cloudflare.com:3478?transport=udp', username: 'cf-user', credential: 'cf-pass' }],
            callControl: { transfer: false, conference: false, supervisor: false },
        })),
        registerProviderCall: vi.fn(async () => ({ success: true })),
        transferCall: vi.fn(async () => ({ transferred: true })),
        startConference: vi.fn(async () => ({ conferenceName: 'vml-test', conferenceSid: 'CF000000000000000000000000000001' })),
        addConferenceParticipant: vi.fn(async () => ({ conferenceSid: 'CF000000000000000000000000000001' })),
        updateConferenceParticipant: vi.fn(async () => ({})),
        removeConferenceParticipant: vi.fn(async () => ({ removed: true })),
        superviseCall: vi.fn(async () => ({ mode: 'listen' })),
        createVoiceCall: vi.fn(async () => ({ voiceCallId: VOICE_CALL_ID })),
        updateVoiceCall: vi.fn(async () => ({ success: true })),
        closeOrphanedVoiceCalls: vi.fn(async () => ({ closed: [], failed: [] })),
        createTranscript: vi.fn(async () => ({ result: 'created' })),
        sendRealtimeTranscript: vi.fn(async () => ({ result: 'created' })),
        rtcInboundMessage: vi.fn(async () => ({})),
        rtcInboundReceipt: vi.fn(async () => ({})),
        rtcMessageResult: vi.fn(async () => ({ success: true })),
        startRecording: vi.fn(async () => ({ sid: RECORDING_SID, status: 'in-progress' })),
        setRecordingPaused: vi.fn(async (_callSid, paused) => ({ sid: RECORDING_SID, status: paused ? 'paused' : 'in-progress' })),
        listCallRecordings: vi.fn(async () => ({ recordings: [] })),
        createRecordingLink: vi.fn(async ({ callId }) => ({
            url: `https://connector.example.com/api/public/recordings/grant/content?callId=${callId}`,
            duration: 12,
        })),
    };
}

export function makeSdk({ api = fakeApi(), softphone = new FakeSoftphone(), ready = true, clearSession = null, logoutTimeoutMs, setTimer, clearTimer } = {}) {
    if (ready) {
        softphone.ready = true;
    }
    const publish = vi.fn();
    const publishFailure = vi.fn();
    let id = 0;
    const sdk = new VoiceMLSdk({
        api,
        softphone,
        publish,
        publishFailure,
        connectorOrigin: 'https://connector.example.com',
        idGenerator: () => `test-${++id}`,
        now: () => new Date('2026-12-08T12:00:00.000Z'),
        clearSession,
        logoutTimeoutMs,
        setTimer,
        clearTimer,
    });
    return { sdk, api, softphone, publish, publishFailure };
}

export async function initSdk(sdk, config = callCenterConfig()) {
    await sdk.init(config);
    sdk.softphone.ready = true;
}

export function appConfig(overrides = {}) {
    return {
        host: '127.0.0.1',
        port: 0,
        publicBaseUrl: 'https://connector.example.com',
        distDirectory: null,
        scvPrivateKey: null,
        scvPrivateKeyFile: null,
        scvAllowedOrgIds: new Set(),
        scvProviderName: 'voiceml',
        scvAllowInsecureDev: false,
        voicemlAllowedBaseUrls: ['https://voiceml.voicetel.com'],
        recordingLinkSecret: 'test-only-recording-link-secret',
        recordingLinkTtlSeconds: 300,
        mediaMaxBytes: 1048576,
        mediaLinkTtlSeconds: 86400,
        mediaRetentionSeconds: 604800,
        sessionTtlSeconds: 3600,
        sessionMaxActive: 1000,
        sessionRateLimitPerMinute: 30,
        voicemlTokenTtlSeconds: 3600,
        syncMaxPages: 20,
        voicemlAllowedAccountSids: [],
        voicemlAgents: new Map([['agent1', agentCredentials()]]),
        requestTimeoutMs: 1000,
        ...overrides,
    };
}

export function agentCredentials() {
    return {
        accountSid: ACCOUNT_SID,
        signingKeySid: `SK${'2'.repeat(32)}`,
        signingKeySecret: 'test-only-signing-key-secret',
        outgoingApplicationSid: `AP${'3'.repeat(32)}`,
        accessKeySha256: createHash('sha256').update(AGENT_ACCESS_KEY).digest('hex'),
    };
}

// Stored server-side session fields, used by store and token-route tests.
export function sessionCredentials() {
    return {
        apiKey: 'test-only-api-key',
        baseUrl: 'https://voiceml.voicetel.com',
        identity: 'agent1',
        ...agentCredentials(),
    };
}

// The browser sends only these fields; RTC signing material comes from the
// server-side VOICEML_AGENTS entry instead.
export function signInCredentials() {
    const { accountSid, apiKey, baseUrl, identity } = sessionCredentials();
    return { accountSid, apiKey, baseUrl, identity, agentAccessKey: AGENT_ACCESS_KEY };
}
