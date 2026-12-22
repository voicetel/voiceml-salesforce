import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import avro from 'avro-js';
import { describe, expect, it, vi } from 'vitest';
import { FileReplayStore } from '../server/replay-store.js';
import { isReplayRefusal } from '../server/sfdc-pubsub-client.js';
import { SfdcPubSubClient, createMetadataGenerator } from '../server/sfdc-pubsub-client.js';

// The real envelope shape: a CloudEvent whose Payload field is bytes holding JSON.
const SCHEMA = { type: 'record', name: 'CloudEvent', fields: [{ name: 'Payload', type: 'bytes' }] };
const schemaType = avro.parse(SCHEMA);
const TOPIC = '/event/VoiceMLMessage__e';

function replayId(value) {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64BE(BigInt(value));
    return buffer;
}

function reply(identifier) {
    return {
        conversationIdentifier: 'conv-1',
        recipient: { subject: '+16315550100' },
        payload: {
            identifier,
            entryType: 'Message',
            abstractMessage: { messageType: 'StaticContentMessage', staticContent: { formatType: 'Text', text: `Agent reply ${identifier}` } },
        },
    };
}

function batch(messages, pendingNumRequested) {
    return {
        pendingNumRequested,
        events: messages.map(([value, message]) => ({
            replayId: replayId(value),
            event: { payload: schemaType.toBuffer({ Payload: Buffer.from(JSON.stringify(message)) }) },
        })),
    };
}

function fakeClient() {
    const subscriptions = [];
    return {
        subscriptions,
        GetTopic: vi.fn((_request, callback) => callback(null, { schemaId: 'schema-1' })),
        GetSchema: vi.fn((_request, callback) => callback(null, { schemaJson: JSON.stringify(SCHEMA) })),
        Subscribe: vi.fn(() => {
            const subscription = new EventEmitter();
            subscription.write = vi.fn();
            subscription.end = vi.fn();
            subscriptions.push(subscription);
            return subscription;
        }),
        close: vi.fn(),
    };
}

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Salesforce Pub/Sub client', () => {
    it('subscribes, decodes bytes payloads, and keeps the flow-control window full', async () => {
        const client = fakeClient();
        const pubsub = new SfdcPubSubClient({
            oauth: {},
            topicName: TOPIC,
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00D000000000000AAA',
            receiveLimit: 5,
            clientFactory: () => client,
            logger: { error: vi.fn() },
        });
        const events = [];
        await pubsub.start((event) => events.push(event));
        expect(client.GetTopic).toHaveBeenCalledWith({ topicName: TOPIC }, expect.any(Function));
        expect(client.GetSchema).toHaveBeenCalledWith({ schemaId: 'schema-1' }, expect.any(Function));
        const subscription = client.subscriptions[0];
        expect(subscription.write).toHaveBeenNthCalledWith(1, { topicName: TOPIC, numRequested: 5 });

        subscription.emit('data', batch([[42, reply('entry-1')]], 3));
        await settle();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            replayId: '42',
            conversationIdentifier: 'conv-1',
            recipient: '+16315550100',
            identifier: 'entry-1',
            entryType: 'Message',
            messageType: 'StaticContentMessage',
            text: 'Agent reply entry-1',
        });
        // Without a further request the server would stop after the first window.
        expect(subscription.write).toHaveBeenNthCalledWith(2, { numRequested: 2 });

        // An empty keepalive with the window already full asks for nothing.
        subscription.emit('data', batch([], 5));
        await settle();
        expect(subscription.write).toHaveBeenCalledTimes(2);

        await pubsub.stop();
        expect(subscription.end).toHaveBeenCalledOnce();
        expect(client.close).toHaveBeenCalledOnce();
    });

    it('resumes just after the last replay id when the stream ends', async () => {
        const client = fakeClient();
        const logger = { error: vi.fn() };
        const pubsub = new SfdcPubSubClient({
            oauth: {},
            topicName: TOPIC,
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00D000000000000AAA',
            receiveLimit: 5,
            clientFactory: () => client,
            logger,
            reconnectDelayMs: 1,
        });
        await pubsub.start((_event, settle) => settle());
        const first = client.subscriptions[0];
        first.emit('data', batch([[41, reply('a')], [42, reply('b')]], 5));
        await settle();
        // error, end and close can all fire for one stream; only one resubscribe follows.
        first.emit('error', new Error('stream reset'));
        first.emit('end');
        first.emit('close');
        await settle(15);
        expect(client.Subscribe).toHaveBeenCalledTimes(2);
        const second = client.subscriptions[1];
        expect(second.write).toHaveBeenNthCalledWith(1, {
            topicName: TOPIC,
            numRequested: 5,
            replayPreset: 2,
            replayId: replayId(42),
        });
        expect(logger.error).toHaveBeenCalledOnce();
        await pubsub.stop();
    });

    it('waits with backoff when the subscription cannot be set up, and stops cleanly', async () => {
        const client = fakeClient();
        let attempts = 0;
        const flaky = {
            ...client,
            Subscribe: vi.fn(() => {
                attempts += 1;
                if (attempts === 1) {
                    throw new Error('channel down');
                }
                return client.Subscribe();
            }),
        };
        const pubsub = new SfdcPubSubClient({
            oauth: {},
            topicName: TOPIC,
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00D000000000000AAA',
            receiveLimit: 5,
            clientFactory: () => flaky,
            logger: { error: vi.fn() },
            reconnectDelayMs: 1,
        });
        await pubsub.start(() => {});
        expect(client.subscriptions).toHaveLength(0);
        await settle(10);
        expect(client.subscriptions).toHaveLength(1);
        await pubsub.stop();
        await settle(10);
        // Nothing further is attempted after stop().
        expect(flaky.Subscribe).toHaveBeenCalledTimes(2);
    });

    it('also accepts an Avro-schema event whose Payload is already a decoded record', async () => {
        const nestedSchema = {
            type: 'record',
            name: 'CloudEvent',
            fields: [{
                name: 'Payload',
                type: {
                    type: 'record',
                    name: 'Reply',
                    fields: [
                        { name: 'conversationIdentifier', type: 'string' },
                        { name: 'recipient', type: { type: 'record', name: 'Recipient', fields: [{ name: 'subject', type: 'string' }] } },
                        { name: 'payload', type: { type: 'record', name: 'Entry', fields: [{ name: 'identifier', type: 'string' }, { name: 'entryType', type: 'string' }] } },
                    ],
                },
            }],
        };
        const nested = avro.parse(nestedSchema);
        const client = fakeClient();
        client.GetSchema.mockImplementation((_request, callback) => callback(null, { schemaJson: JSON.stringify(nestedSchema) }));
        const pubsub = new SfdcPubSubClient({
            oauth: {},
            topicName: TOPIC,
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00D000000000000AAA',
            receiveLimit: 5,
            clientFactory: () => client,
            logger: { error: vi.fn() },
        });
        const events = [];
        await pubsub.start((event) => events.push(event));
        const replay = Buffer.alloc(8);
        replay.writeBigUInt64BE(7n);
        client.subscriptions[0].emit('data', {
            pendingNumRequested: 5,
            events: [{ replayId: replay, event: { payload: nested.toBuffer({ Payload: reply('nested') }) } }],
        });
        await settle();
        expect(events[0]).toMatchObject({ replayId: '7', recipient: '+16315550100', identifier: 'nested', entryType: 'Message' });
        await pubsub.stop();
    });

    it('does not let one bad event abandon its batch', async () => {
        const client = fakeClient();
        const logger = { error: vi.fn() };
        const pubsub = new SfdcPubSubClient({
            oauth: {},
            topicName: TOPIC,
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00D000000000000AAA',
            receiveLimit: 5,
            clientFactory: () => client,
            logger,
        });
        const delivered = [];
        await pubsub.start((event) => {
            if (event.identifier === 'poison') {
                throw new Error('cannot send');
            }
            delivered.push(event.identifier);
        });
        client.subscriptions[0].emit('data', batch([[1, reply('first')], [2, reply('poison')], [3, reply('last')]], 5));
        await settle();
        expect(delivered).toEqual(['first', 'last']);
        expect(logger.error).toHaveBeenCalledWith('Salesforce Pub/Sub event failed: cannot send');
        await pubsub.stop();
    });

    it('presents a current token on every call and drops it when the stream is refused', async () => {
        const oauth = { accessToken: vi.fn(async () => `token-${Math.random()}`), invalidate: vi.fn() };
        const generator = createMetadataGenerator(oauth, 'https://example.my.salesforce.com', '00D000000000000AAA');
        const presented = await Promise.all([1, 2].map(() => new Promise((resolve, reject) => generator({}, (error, metadata) => (
            error ? reject(error) : resolve(metadata.get('accesstoken')[0])
        )))));
        expect(oauth.accessToken).toHaveBeenCalledTimes(2);
        expect(presented[0]).not.toBe(presented[1]);
        expect(presented[0]).toMatch(/^token-/);

        const client = fakeClient();
        const pubsub = new SfdcPubSubClient({
            oauth,
            topicName: TOPIC,
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00D000000000000AAA',
            clientFactory: () => client,
            logger: { error: vi.fn() },
        });
        await pubsub.start(() => {});
        client.subscriptions[0].emit('error', Object.assign(new Error('16 UNAUTHENTICATED'), { code: 16 }));
        expect(oauth.invalidate).toHaveBeenCalledOnce();
        await pubsub.stop();
    });

    it('stores the replay position only past events that settled, in order, and resumes from it after a restart', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-replay-'));
        const filePath = path.join(directory, 'replay.json');
        try {
            const client = fakeClient();
            const options = {
                oauth: {},
                topicName: TOPIC,
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00D000000000000AAA',
                receiveLimit: 5,
                clientFactory: () => client,
                logger: { error: vi.fn() },
            };
            const pubsub = new SfdcPubSubClient({ ...options, replayStore: new FileReplayStore({ filePath, topicName: TOPIC }) });
            const settlers = new Map();
            await pubsub.start((event, done) => settlers.set(event.identifier, done));
            client.subscriptions[0].emit('data', batch([[41, reply('a')], [42, reply('b')], [43, reply('c')]], 5));
            await settle();
            // The middle event finishing first must not move the position past the first.
            settlers.get('b')();
            await pubsub.replayStore.flush();
            expect(pubsub.committedReplayId).toBeNull();
            settlers.get('a')();
            await pubsub.replayStore.flush();
            expect(pubsub.committedReplayId).toEqual(replayId(42));
            await pubsub.stop();
            expect(JSON.parse(await readFile(filePath, 'utf8'))).toMatchObject({ topicName: TOPIC, replayId: replayId(42).toString('base64') });

            // A new process resumes after 42, so the unsettled 43 is delivered again.
            const restarted = fakeClient();
            const again = new SfdcPubSubClient({ ...options, clientFactory: () => restarted, replayStore: new FileReplayStore({ filePath, topicName: TOPIC }) });
            await again.start(() => {});
            expect(restarted.subscriptions[0].write).toHaveBeenNthCalledWith(1, { topicName: TOPIC, numRequested: 5, replayPreset: 2, replayId: replayId(42) });
            await again.stop();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('ignores a stored position for another topic and falls back to the latest event when Salesforce refuses one', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-replay-'));
        const filePath = path.join(directory, 'replay.json');
        try {
            await writeFile(filePath, JSON.stringify({ topicName: '/event/Other__e', replayId: replayId(7).toString('base64') }));
            expect(await new FileReplayStore({ filePath, topicName: TOPIC }).load()).toBeNull();
            await writeFile(filePath, JSON.stringify({ topicName: TOPIC, replayId: replayId(7).toString('base64') }));
            const client = fakeClient();
            const logger = { error: vi.fn() };
            const pubsub = new SfdcPubSubClient({
                oauth: {},
                topicName: TOPIC,
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00D000000000000AAA',
                receiveLimit: 5,
                clientFactory: () => client,
                logger,
                reconnectDelayMs: 1,
                replayStore: new FileReplayStore({ filePath, topicName: TOPIC }),
            });
            await pubsub.start(() => {});
            expect(client.subscriptions[0].write).toHaveBeenNthCalledWith(1, { topicName: TOPIC, numRequested: 5, replayPreset: 2, replayId: replayId(7) });
            client.subscriptions[0].emit('error', Object.assign(new Error('3 INVALID_ARGUMENT: replay id'), { code: 3 }));
            await settle(15);
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, { topicName: TOPIC, numRequested: 5 });
            expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('refused the stored replay position'));
            await pubsub.stop();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('requires a configured topic before creating a client', async () => {
        const pubsub = new SfdcPubSubClient({ oauth: {}, topicName: '' });
        await expect(pubsub.start(() => {})).rejects.toThrow('topic is required');
    });

    it('clears a refused replay position from disk so a restart does not retry it', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-replay-'));
        const filePath = path.join(directory, 'replay.json');
        try {
            await writeFile(filePath, JSON.stringify({ topicName: TOPIC, replayId: replayId(7).toString('base64') }));
            const client = fakeClient();
            const logger = { error: vi.fn() };
            const pubsub = new SfdcPubSubClient({
                oauth: {}, topicName: TOPIC, instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00D000000000000AAA', receiveLimit: 5, clientFactory: () => client,
                logger, reconnectDelayMs: 1,
                replayStore: new FileReplayStore({ filePath, topicName: TOPIC }),
            });
            await pubsub.start(() => {});
            const refusal = Object.assign(new Error('3 INVALID_ARGUMENT: sfdc.platform.eventbus.grpc.subscription.fetch.replayid.corrupted'), { code: 3 });
            expect(isReplayRefusal(refusal, { resumed: true, received: false })).toBe(true);
            expect(isReplayRefusal(refusal, { resumed: false, received: false })).toBe(false);
            expect(isReplayRefusal(refusal, { resumed: true, received: true })).toBe(false);
            client.subscriptions[0].emit('error', refusal);
            // Reconnect (1ms backoff) and the on-disk clear are both async.
            for (let attempt = 0; attempt < 100 && client.subscriptions.length < 2; attempt += 1) {
                await settle(5);
            }
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, { topicName: TOPIC, numRequested: 5 });
            for (let attempt = 0; attempt < 100 && await new FileReplayStore({ filePath, topicName: TOPIC }).load(); attempt += 1) {
                await settle(5);
            }
            expect(await new FileReplayStore({ filePath, topicName: TOPIC }).load()).toBeNull();
            await pubsub.stop();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('keeps subscribing at the latest event when the replay directory is not writable', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'voiceml-replay-'));
        try {
            const blocker = path.join(directory, 'blocker');
            await writeFile(blocker, 'not a directory');
            const client = fakeClient();
            const logger = { error: vi.fn() };
            const pubsub = new SfdcPubSubClient({
                oauth: {}, topicName: TOPIC, instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00D000000000000AAA', receiveLimit: 5, clientFactory: () => client, logger,
                replayStore: new FileReplayStore({ filePath: path.join(blocker, 'replay.json'), topicName: TOPIC }),
            });
            await pubsub.start(() => {});
            expect(client.Subscribe).toHaveBeenCalledOnce();
            expect(pubsub.replayStore).toBeNull();
            expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('will not persist'));
            await pubsub.stop();
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});
