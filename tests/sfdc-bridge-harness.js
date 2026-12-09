import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { ConversationStore } from '../server/conversation-store.js';
import { MediaService } from '../server/media-service.js';
import { SfdcConversationStore } from '../server/sfdc-conversation-store.js';
import { SfdcMessageBridge } from '../server/sfdc-message-bridge.js';
import { SessionStore } from '../server/session-store.js';
import { appConfig, CALLER_ID, CUSTOMER_NUMBER, sessionCredentials, testState } from './helpers.js';

export const OUTBOUND_SID = 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const INBOUND_SID = 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const MEDIA_SID = 'MEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

export const inboundEvent = () => ({
    type: 'message',
    sid: INBOUND_SID,
    from: CUSTOMER_NUMBER,
    to: CALLER_ID,
    body: 'Inbound photo',
    media: [{
        sid: MEDIA_SID,
        sourceUrl: `https://voiceml.voicetel.com/media/${MEDIA_SID}.jpg`,
        contentType: 'image/jpeg',
        filename: 'photo.jpg',
        storage: 'remote',
    }],
});

// An event's own callback URL must never decide where delivery receipts go.
export const agentReply = (overrides = {}) => ({
    replayId: '42',
    identifier: 'entry-1',
    conversationIdentifier: 'conv-1',
    channelAddressIdentifier: CALLER_ID,
    recipient: CUSTOMER_NUMBER,
    entryType: 'Message',
    messageType: 'StaticContentMessage',
    text: 'Agent reply',
    statusCallback: 'https://attacker.example/collect',
    ...overrides,
});

// A Salesforce bridge over a state database of its own, with every outside
// dependency mocked. `clock` is the bridge's own idea of the time; `make`
// builds another bridge over the same database, which is what a connector
// that restarted looks like to the work already recorded.
export async function bridgeHarness({ filePath = ':memory:', client: givenClient, voicemlClient: givenVoiceML } = {}) {
    const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-sfdc-bridge-'));
    const state = await testState(filePath);
    // The bridge's clock: real time, which a test can move forward.
    const clock = { offset: 0 };
    const now = () => Date.now() + clock.offset;
    const sessionStore = new SessionStore({ state, now });
    const session = await sessionStore.create(sessionCredentials());
    // The same outside systems can be given to a second harness, which then
    // stands for a connector that restarted against the same state.
    const client = givenClient || {
        sendText: vi.fn(async () => ({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-1'] } })),
        sendAttachment: vi.fn(async () => ({ data: { conversationIdentifier: 'conv-1', workItemIds: ['work-1'] } })),
        createAgentWork: vi.fn(async () => ({ data: { agentWorkId: 'aw-1' } })),
        sendDeliveryAcknowledgement: vi.fn(async () => ({ data: { success: true } })),
        fetchAttachment: vi.fn(async () => new Response('sf-image', { status: 200 })),
    };
    const voicemlClient = givenVoiceML || {
        fetchMedia: vi.fn(async () => new Response('vm-image', { status: 200 })),
        createMessage: vi.fn(async () => ({ sid: OUTBOUND_SID, direction: 'outbound-api', status: 'queued' })),
    };
    const conversationStore = new ConversationStore({ state, now: () => new Date('2026-12-08T12:00:00Z') });
    const eventHub = { publish: vi.fn() };
    const store = new SfdcConversationStore({ state, now });
    const logger = { error: vi.fn() };
    const bridges = [];
    const make = (overrides = {}) => {
        const bridge = new SfdcMessageBridge({
            client,
            voicemlClient,
            mediaService: new MediaService({
                state,
                directory,
                maxBytes: 1024,
                publicBaseUrl: appConfig().publicBaseUrl,
                secret: appConfig().recordingLinkSecret,
                ttlSeconds: 300,
            }),
            sessionStore,
            state,
            conversationStore,
            eventHub,
            store,
            channelAddressIdentifier: CALLER_ID,
            publicBaseUrl: appConfig().publicBaseUrl,
            routingOwner: 'Partner',
            autoCreateAgentWork: true,
            userId: '005000000000000AAA',
            capacityWeight: 1,
            retryBaseDelayMs: 1,
            logger,
            now,
            ...overrides,
        });
        bridges.push(bridge);
        return bridge;
    };
    const bridge = make();
    const close = async () => {
        for (const made of bridges) {
            made.stop();
        }
        await state.close();
        await rm(directory, { recursive: true, force: true });
    };
    return { directory, state, clock, now, sessionStore, session, client, voicemlClient, conversationStore, eventHub, store, logger, bridge, make, close };
}
