import { EventEmitter } from 'node:events';
import avro from 'avro-js';
import { describe, expect, it, vi } from 'vitest';
import { SfdcPubSubClient, isReplayRefusal } from '../server/sfdc-pubsub-client.js';

const SCHEMA = { type: 'record', name: 'CloudEvent', fields: [{ name: 'Payload', type: 'bytes' }] };
const schemaType = avro.parse(SCHEMA);
const TOPIC = '/event/VoiceMLMessage__e';

function replayId(value) {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64BE(BigInt(value));
    return buffer;
}

function message(identifier) {
    return {
        conversationIdentifier: 'conv-1',
        recipient: { subject: '+16315550100' },
        payload: {
            identifier,
            entryType: 'Message',
            abstractMessage: { messageType: 'StaticContentMessage', staticContent: { formatType: 'Text', text: identifier } },
        },
    };
}

function batch(values, pendingNumRequested = 5) {
    return {
        pendingNumRequested,
        events: values.map((value) => ({
            replayId: replayId(value),
            event: { payload: schemaType.toBuffer({ Payload: Buffer.from(JSON.stringify(message(String(value)))) }) },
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

function fakeReplayStore({ stored = replayId(10), save = async () => {} } = {}) {
    return {
        prepare: vi.fn(async () => {}),
        load: vi.fn(async () => stored),
        save: vi.fn(save),
        flush: vi.fn(async () => {}),
        clear: vi.fn(async () => {}),
    };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function makeClient({ store = null, client = fakeClient(), logger = { error: vi.fn() } } = {}) {
    const pubsub = new SfdcPubSubClient({
        oauth: {},
        topicName: TOPIC,
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00D000000000000AAA',
        receiveLimit: 5,
        clientFactory: () => client,
        logger,
        reconnectDelayMs: 1,
        replayStore: store,
    });
    return { pubsub, client, logger };
}

describe('Pub/Sub settlement review regressions', () => {
    it('settles successful zero-argument legacy handlers', async () => {
        const store = fakeReplayStore();
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start(() => {});
            client.subscriptions[0].emit('data', batch([11]));
            await tick();
            expect(pubsub.committedReplayId).toEqual(replayId(11));
            expect(store.save).toHaveBeenCalledWith(replayId(11));
        } finally {
            await pubsub.stop();
        }
    });

    it('rolls back a pending zero-argument handler on stream error', async () => {
        const { pubsub, client } = makeClient();
        let finishHandler;
        try {
            await pubsub.start(() => new Promise((resolve) => { finishHandler = resolve; }));
            client.subscriptions[0].emit('data', batch([11]));
            await tick();
            client.subscriptions[0].emit('error', new Error('stream reset'));
            finishHandler();
            await tick(10);
            expect(pubsub.committedReplayId).toBeNull();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 1,
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('rolls back received data that has not reached its queued handler', async () => {
        const store = fakeReplayStore({ stored: null });
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            const subscription = client.subscriptions[0];
            subscription.emit('data', batch([11]));
            subscription.emit('error', new Error('stream reset'));
            await tick(10);
            expect(pubsub.committedReplayId).toBeNull();
            expect(store.clear).not.toHaveBeenCalled();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 1,
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('does not classify replay subscription permission errors as cursor refusals', () => {
        const error = Object.assign(new Error('3 INVALID_ARGUMENT: replay subscription permission denied'), { code: 3 });
        expect(isReplayRefusal(error, { resumed: true, received: false })).toBe(false);
    });

    it('does not ack an event when the handler throws after requesting settlement', async () => {
        const store = fakeReplayStore();
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => {
                settle();
                throw new Error('commit failed after ack');
            });
            client.subscriptions[0].emit('data', batch([11]));
            await tick(10);
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(store.save).not.toHaveBeenCalled();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 2,
                replayId: replayId(10),
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('preserves the cursor for an unrelated INVALID_ARGUMENT gRPC error', async () => {
        const store = fakeReplayStore();
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            client.subscriptions[0].emit('error', Object.assign(new Error('3 INVALID_ARGUMENT: permission denied'), { code: 3 }));
            await tick(10);
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(store.clear).not.toHaveBeenCalled();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 2,
                replayId: replayId(10),
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('marks data received before a queued handler when classifying a stream error', async () => {
        const store = fakeReplayStore();
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            const subscription = client.subscriptions[0];
            subscription.emit('data', batch([11]));
            subscription.emit('error', Object.assign(new Error('3 INVALID_ARGUMENT: replay id corrupted'), { code: 3 }));
            await tick(10);
            expect(store.clear).not.toHaveBeenCalled();
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 2,
                replayId: replayId(10),
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('does not move the committed cursor backwards for an older duplicate delivery', async () => {
        const store = fakeReplayStore();
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            client.subscriptions[0].emit('data', batch([9]));
            await tick();
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(store.save).not.toHaveBeenCalled();
        } finally {
            await pubsub.stop();
        }
    });

    it('settles duplicate callbacks once and ignores a callback from an ended stream', async () => {
        const store = fakeReplayStore();
        const { pubsub, client } = makeClient({ store });
        const settlers = new Map();
        try {
            await pubsub.start((event, settle) => settlers.set(event.replayId, settle));
            client.subscriptions[0].emit('data', batch([11, 12]));
            await tick();
            settlers.get('12')();
            settlers.get('12')();
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            settlers.get('11')();
            settlers.get('11')();
            await tick();
            expect(pubsub.committedReplayId).toEqual(replayId(12));
            expect(store.save).toHaveBeenCalledTimes(1);
            expect(store.save).toHaveBeenCalledWith(replayId(12));

            client.subscriptions[0].emit('data', batch([13]));
            await tick();
            const late = settlers.get('13');
            client.subscriptions[0].emit('error', new Error('stream reset'));
            await tick(10);
            late();
            expect(pubsub.committedReplayId).toEqual(replayId(12));
            expect(store.save).toHaveBeenCalledTimes(1);
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 2,
                replayId: replayId(12),
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('invalidates a late acknowledgement when a gRPC error ends an unfinished handler', async () => {
        const { pubsub, client } = makeClient();
        let finishHandler;
        let lateSettlement;
        try {
            await pubsub.start((event, settle) => {
                lateSettlement = settle;
                return new Promise((resolve) => { finishHandler = resolve; });
            });
            client.subscriptions[0].emit('data', batch([11]));
            await tick();
            client.subscriptions[0].emit('error', new Error('stream reset'));
            finishHandler();
            await tick(10);
            lateSettlement();
            expect(pubsub.committedReplayId).toBeNull();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 1,
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('rolls back a stateless reconnect when a returned handler has not settled', async () => {
        const { pubsub, client } = makeClient();
        let lateSettlement;
        try {
            await pubsub.start((event, settle) => { lateSettlement = settle; });
            client.subscriptions[0].emit('data', batch([11]));
            await tick();
            client.subscriptions[0].emit('error', new Error('stream reset'));
            await tick(10);
            lateSettlement();
            expect(pubsub.committedReplayId).toBeNull();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 1,
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('nacks a rejected handler and leaves its cursor available for retry', async () => {
        const store = fakeReplayStore();
        const { pubsub, client, logger } = makeClient({ store });
        let lateSettlement;
        try {
            await pubsub.start((event, settle) => {
                lateSettlement = settle;
                throw new Error('handler rejected');
            });
            client.subscriptions[0].emit('data', batch([11]));
            await tick(10);
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(store.save).not.toHaveBeenCalled();
            expect(logger.error).toHaveBeenCalledWith('Salesforce Pub/Sub event failed: handler rejected');
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 2,
                replayId: replayId(10),
            });
            lateSettlement();
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(store.save).not.toHaveBeenCalled();
        } finally {
            await pubsub.stop();
        }
    });

    it('replays from EARLIEST when a failure has no earlier cursor to resume from', async () => {
        const store = fakeReplayStore({ stored: null });
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start(() => { throw new Error('no cursor yet'); });
            client.subscriptions[0].emit('data', batch([11]));
            await tick(10);
            expect(pubsub.committedReplayId).toBeNull();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 1,
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('restores a resume cursor when a save finishes after a stream error', async () => {
        let finishSave;
        const store = fakeReplayStore({
            stored: null,
            save: () => new Promise((resolve) => { finishSave = resolve; }),
        });
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            client.subscriptions[0].emit('data', batch([11]));
            await tick();
            expect(store.save).toHaveBeenCalledWith(replayId(11));
            client.subscriptions[0].emit('error', new Error('stream reset'));
            finishSave();
            await tick(10);
            expect(pubsub.committedReplayId).toEqual(replayId(11));
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 2,
                replayId: replayId(11),
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('keeps deferred saves monotonic across reconnect and duplicate delivery', async () => {
        const saves = [];
        const store = fakeReplayStore();
        store.save = vi.fn((replayId) => new Promise((resolve) => saves.push({ replayId, resolve })));
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            const first = client.subscriptions[0];
            first.emit('data', batch([11, 12]));
            await tick();
            expect(saves).toHaveLength(1);
            expect(saves[0].replayId).toEqual(replayId(11));

            first.emit('error', new Error('stream reset'));
            await tick(5);
            expect(client.subscriptions).toHaveLength(2);
            const second = client.subscriptions[1];
            second.emit('data', batch([11]));
            await tick();
            expect(saves).toHaveLength(1);

            saves[0].resolve();
            await tick();
            expect(saves).toHaveLength(2);
            expect(saves[1].replayId).toEqual(replayId(12));
            saves[1].resolve();
            await tick();
            expect(pubsub.committedReplayId).toEqual(replayId(12));
            expect(pubsub.lastReplayId).toEqual(replayId(12));

            second.emit('data', batch([11]));
            await tick();
            expect(pubsub.committedReplayId).toEqual(replayId(12));
            expect(store.save).toHaveBeenCalledTimes(2);
        } finally {
            await pubsub.stop();
        }
    });

    it('serializes replay clearing with an in-flight save before reconnecting', async () => {
        let finishSave;
        let finishClear;
        const store = fakeReplayStore();
        store.save = vi.fn(() => new Promise((resolve) => { finishSave = resolve; }));
        store.clear = vi.fn(() => new Promise((resolve) => { finishClear = resolve; }));
        const { pubsub, client } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            client.subscriptions[0].emit('data', batch([11]));
            await tick();
            expect(store.save).toHaveBeenCalledOnce();
            client.subscriptions[0].emit('error', new Error('stream reset'));
            await tick(5);
            expect(client.subscriptions).toHaveLength(2);

            client.subscriptions[1].emit('error', Object.assign(new Error('3 INVALID_ARGUMENT: replay id corrupted'), { code: 3 }));
            await tick();
            expect(store.clear).not.toHaveBeenCalled();
            finishSave();
            await tick();
            expect(store.clear).toHaveBeenCalledOnce();
            expect(store.save).toHaveBeenCalledOnce();
            expect(client.subscriptions).toHaveLength(2);

            finishClear();
            await tick(10);
            expect(client.subscriptions).toHaveLength(3);
            expect(client.subscriptions[2].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 1,
            });
            expect(pubsub.committedReplayId).toBeNull();
        } finally {
            await pubsub.stop();
        }
    });

    it('uses EARLIEST rather than LATEST when replay clearing fails', async () => {
        const store = fakeReplayStore();
        store.clear = vi.fn(async () => { throw new Error('clear failed'); });
        const { pubsub, client, logger } = makeClient({ store });
        try {
            await pubsub.start((event, settle) => settle());
            client.subscriptions[0].emit('error', Object.assign(new Error('3 INVALID_ARGUMENT: replay id corrupted'), { code: 3 }));
            await tick(10);
            expect(store.clear).toHaveBeenCalledOnce();
            expect(logger.error).toHaveBeenCalledWith('Salesforce Pub/Sub replay position could not be cleared: clear failed');
            expect(pubsub.committedReplayId).toBeNull();
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 1,
            });
        } finally {
            await pubsub.stop();
        }
    });

    it('does not advance the committed cursor when the replay save fails', async () => {
        const store = fakeReplayStore({ save: async () => { throw new Error('disk full'); } });
        const { pubsub, client } = makeClient({ store });
        let lateSettlement;
        try {
            await pubsub.start((event, settle) => {
                lateSettlement = settle;
                settle();
            });
            client.subscriptions[0].emit('data', batch([11]));
            await tick(10);
            expect(store.save).toHaveBeenCalledWith(replayId(11));
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(client.subscriptions[1].write).toHaveBeenNthCalledWith(1, {
                topicName: TOPIC,
                numRequested: 5,
                replayPreset: 2,
                replayId: replayId(10),
            });
            lateSettlement();
            expect(pubsub.committedReplayId).toEqual(replayId(10));
            expect(store.save).toHaveBeenCalledTimes(1);
        } finally {
            await pubsub.stop();
        }
    });
});
