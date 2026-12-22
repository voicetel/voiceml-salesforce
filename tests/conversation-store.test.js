import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConversationStore, optOutAction } from '../server/conversation-store.js';
import { SessionStore } from '../server/session-store.js';
import { CALLER_ID, CUSTOMER_NUMBER, sessionCredentials, testState } from './helpers.js';

const SESSION = 'event-stream-token';
const OTHER_SESSION = 'other-event-stream-token';
const SID = 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('conversation store', () => {
    let state;
    let store;
    beforeEach(async () => {
        state = await testState();
        store = new ConversationStore({ state, now: () => new Date('2026-12-08T12:00:00Z') });
    });
    afterEach(async () => {
        await state.close();
    });

    it('keeps inbound and outbound messages in the same contact thread without duplicates', async () => {
        await store.upsert(SESSION, {
            sid: SID,
            direction: 'outbound-api',
            from: CALLER_ID,
            to: CUSTOMER_NUMBER,
            body: 'Hello',
            date_created: '2026-12-08T11:00:00Z',
        });
        await store.upsert(SESSION, {
            sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'Reply',
            date_created: '2026-12-08T11:01:00Z',
        });
        await store.upsert(SESSION, {
            sid: SID,
            direction: 'outbound-api',
            from: CALLER_ID,
            to: CUSTOMER_NUMBER,
            body: 'Hello',
            date_created: '2026-12-08T11:00:00Z',
        });
        const conversations = await store.list(SESSION);
        expect(conversations).toHaveLength(1);
        expect(conversations[0].contact).toBe(CUSTOMER_NUMBER);
        expect(conversations[0].messages).toHaveLength(2);
        expect(conversations[0].messages.map((message) => message.direction)).toEqual(['outbound-api', 'inbound']);
        expect(await store.list(OTHER_SESSION)).toHaveLength(0);
        expect((await store.get(SESSION, SID)).body).toBe('Hello');
        expect(await store.get(OTHER_SESSION, SID)).toBeNull();
    });

    it('applies a delivery receipt that arrived before the send response', async () => {
        expect(await store.applyStatus(SESSION, { sid: SID, status: 'delivered' })).toBeNull();
        const message = await store.upsert(SESSION, {
            sid: SID,
            direction: 'outbound-api',
            from: CALLER_ID,
            to: CUSTOMER_NUMBER,
            body: 'Race',
        });
        expect(message.status).toBe('delivered');
        expect(message.dateUpdated).toBe('2026-12-08T12:00:00.000Z');
        // Only the first receipt was waiting; the message is simply updated from now on.
        expect((await store.applyStatus(SESSION, { sid: SID, status: 'read' })).status).toBe('read');
    });

    it('blocks sends after STOP and permits them again after START', async () => {
        await store.upsert(SESSION, {
            sid: SID,
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'stop',
        });
        expect(await store.isOptedOut(SESSION, CALLER_ID, CUSTOMER_NUMBER)).toBe(true);
        await expect(store.assertCanSend(SESSION, CALLER_ID, CUSTOMER_NUMBER)).rejects.toMatchObject(
            expect.objectContaining({ code: 21610, message: 'Attempt to send to unsubscribed recipient' }),
        );
        await store.upsert(SESSION, {
            sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'START',
        });
        expect(await store.isOptedOut(SESSION, CALLER_ID, CUSTOMER_NUMBER)).toBe(false);
        await expect(store.assertCanSend(SESSION, CALLER_ID, CUSTOMER_NUMBER)).resolves.toBeUndefined();
    });

    it('shares opt-out state between the agents of one account', async () => {
        const sessions = new SessionStore({ state });
        const one = await sessions.create(sessionCredentials());
        const two = await sessions.create(sessionCredentials());
        await store.upsert(one.eventStreamToken, { sid: SID, direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'STOP' });
        expect(await store.isOptedOut(two.eventStreamToken, CALLER_ID, CUSTOMER_NUMBER)).toBe(true);
        // Another recipient is not affected.
        expect(await store.isOptedOut(two.eventStreamToken, CALLER_ID, '+16315550199')).toBe(false);
    });

    it('does not change opt-out state for HELP, and clears the threads on logout', async () => {
        await store.upsert(SESSION, {
            sid: SID,
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'HELP',
        });
        expect(await store.isOptedOut(SESSION, CALLER_ID, CUSTOMER_NUMBER)).toBe(false);
        expect(await store.applyStatus(SESSION, { sid: 'SMpending', status: 'delivered' })).toBeNull();
        await store.clear(SESSION);
        expect(await store.list(SESSION)).toHaveLength(0);
        // What was waiting for a message went with the threads.
        const later = await store.upsert(SESSION, { sid: 'SMpending', direction: 'outbound-api', from: CALLER_ID, to: CUSTOMER_NUMBER, body: 'Sent later' });
        expect(later.status).toBe('queued');
    });

    it('classifies keywords case-insensitively and ignores ordinary text', () => {
        expect(optOutAction(' stop ')).toBe('STOP');
        expect(optOutAction('UnStop')).toBe('START');
        expect(optOutAction('info')).toBe('HELP');
        expect(optOutAction('hello world')).toBe('');
    });

    it('orders threads by time whatever the date format', async () => {
        let time = new Date('2026-12-09T13:00:00Z');
        const timed = new ConversationStore({ state, now: () => time });
        await timed.upsert(SESSION, { sid: SID, direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'RFC 09 Dec', date_created: 'Wed, 09 Dec 2026 12:00:00 +0000' });
        await timed.upsert(SESSION, { sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'ISO 05 Dec', date_created: '2026-12-05T12:00:00Z' });
        await timed.upsert(SESSION, { sid: 'SMcccccccccccccccccccccccccccccccc', direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'RFC 08 Dec', date_created: 'Tue, 08 Dec 2026 12:00:00 +0000' });
        expect((await timed.list(SESSION))[0].messages.map((message) => [message.body, message.dateCreated])).toEqual([
            ['ISO 05 Dec', '2026-12-05T12:00:00.000Z'],
            ['RFC 08 Dec', '2026-12-08T12:00:00.000Z'],
            ['RFC 09 Dec', '2026-12-09T12:00:00.000Z'],
        ]);
        // A date that cannot be read falls back to now rather than breaking the sort.
        const undated = await timed.upsert(SESSION, { sid: 'SMdddddddddddddddddddddddddddddddd', direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'no date', date_created: 'yesterday, roughly' });
        expect(undated.dateCreated).toBe('2026-12-09T13:00:00.000Z');
        // The thread is as recent as the message handled into it last.
        expect((await timed.list(SESSION))[0].lastActivity).toBe('2026-12-09T13:00:00.000Z');
        // A thread shows only its newest messages.
        expect((await timed.list(SESSION, { limit: 2 }))[0].messages.map((message) => message.body)).toEqual(['RFC 09 Dec', 'no date']);
        expect(await timed.list(SESSION, { contact: '+16315550199' })).toEqual([]);
    });

    it('drops the threads with the session they belonged to', async () => {
        let time = 1000;
        const sessions = new SessionStore({ state, ttlSeconds: 1, now: () => time });
        const session = await sessions.create(sessionCredentials());
        await store.upsert(session.eventStreamKey, { sid: SID, direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'Kept with the durable route' });
        await store.applyStatus(session.eventStreamKey, { sid: 'SMpending', status: 'delivered' });
        expect(await store.list(session.eventStreamKey)).toHaveLength(1);
        // Session expiry retires the browser session; the durable agent route
        // keeps late-callback threads until its own retention expires.
        time += 2000;
        expect((await state.sweep(time)).sessions).toBe(1);
        expect(await store.list(session.eventStreamKey)).toHaveLength(1);
        expect((await store.upsert(session.eventStreamKey, { sid: 'SMpending', direction: 'outbound-api', from: CALLER_ID, to: CUSTOMER_NUMBER, body: '' })).status).toBe('delivered');
    });
});

describe('conversation retention', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const inbound = (sid, at, contact = CUSTOMER_NUMBER) => ({ sid, direction: 'inbound', from: contact, to: CALLER_ID, body: 'Hi', date_created: new Date(at).toISOString() });
    let state;
    afterEach(async () => {
        await state.close();
    });

    it('deletes threads not handled within the retention period, and keeps recent ones', async () => {
        state = await testState();
        let time = Date.parse('2026-01-01T00:00:00Z');
        const store = new ConversationStore({ state, now: () => new Date(time) });
        await store.upsert(SESSION, inbound('SM' + 'a'.repeat(32), time));
        time += 80 * DAY;
        await store.upsert(SESSION, inbound('SM' + 'b'.repeat(32), time));
        const swept = await state.sweep(time + 20 * DAY, { threadRetentionMs: 90 * DAY });
        expect(swept.threads).toBe(1);
        const [thread] = await store.list(SESSION);
        expect(thread.messages.map((message) => message.sid)).toEqual(['SM' + 'b'.repeat(32)]);
    });

    it("deletes an agent's threads once its callback route expires", async () => {
        state = await testState();
        let now = Date.parse('2026-01-01T00:00:00Z');
        const sessionStore = new SessionStore({ state, now: () => now, callbackRouteTtlSeconds: 60 });
        const store = new ConversationStore({ state, now: () => new Date(now) });
        const created = await sessionStore.create(sessionCredentials());
        await store.upsert(created.eventStreamKey, inbound('SM' + 'c'.repeat(32), now));
        await sessionStore.destroy(created.sessionToken);
        expect(await store.list(created.eventStreamKey)).toHaveLength(1);
        now += 61000;
        expect((await state.sweep(now)).threads).toBe(1);
        expect(await store.list(created.eventStreamKey)).toEqual([]);
    });

    it('lists threads from the most recently handled messages only', async () => {
        state = await testState();
        let time = Date.parse('2026-01-01T00:00:00Z');
        const store = new ConversationStore({ state, now: () => new Date(time), listScanLimit: 2 });
        await store.upsert(SESSION, inbound('SM' + '1'.repeat(32), time, '+16315550101'));
        time += 1000;
        await store.upsert(SESSION, inbound('SM' + '2'.repeat(32), time, '+16315550102'));
        time += 1000;
        await store.upsert(SESSION, inbound('SM' + '3'.repeat(32), time, '+16315550103'));
        const threads = await store.list(SESSION);
        expect(threads.map((thread) => thread.contact)).toEqual(['+16315550103', '+16315550102']);
    });
});
