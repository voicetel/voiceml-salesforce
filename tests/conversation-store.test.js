import { beforeEach, describe, expect, it } from 'vitest';
import { ConversationStore, optOutAction } from '../server/conversation-store.js';
import { CALLER_ID, CUSTOMER_NUMBER } from './helpers.js';

const SESSION = 'event-stream-token';
const OTHER_SESSION = 'other-event-stream-token';
const SID = 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('conversation store', () => {
    let store;
    beforeEach(() => {
        store = new ConversationStore({ now: () => new Date('2026-12-08T12:00:00Z') });
    });

    it('keeps inbound and outbound messages in the same contact thread without duplicates', () => {
        store.upsert(SESSION, {
            sid: SID,
            direction: 'outbound-api',
            from: CALLER_ID,
            to: CUSTOMER_NUMBER,
            body: 'Hello',
            date_created: '2026-12-08T11:00:00Z',
        });
        store.upsert(SESSION, {
            sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'Reply',
            date_created: '2026-12-08T11:01:00Z',
        });
        store.upsert(SESSION, {
            sid: SID,
            direction: 'outbound-api',
            from: CALLER_ID,
            to: CUSTOMER_NUMBER,
            body: 'Hello',
            date_created: '2026-12-08T11:00:00Z',
        });
        const conversations = store.list(SESSION);
        expect(conversations).toHaveLength(1);
        expect(conversations[0].contact).toBe(CUSTOMER_NUMBER);
        expect(conversations[0].messages).toHaveLength(2);
        expect(conversations[0].messages.map((message) => message.direction)).toEqual(['outbound-api', 'inbound']);
        expect(store.list(OTHER_SESSION)).toHaveLength(0);
    });

    it('applies a delivery receipt that arrived before the send response', () => {
        expect(store.applyStatus(SESSION, { sid: SID, status: 'delivered' })).toBeNull();
        const message = store.upsert(SESSION, {
            sid: SID,
            direction: 'outbound-api',
            from: CALLER_ID,
            to: CUSTOMER_NUMBER,
            body: 'Race',
        });
        expect(message.status).toBe('delivered');
        expect(message.dateUpdated).toBe('2026-12-08T12:00:00.000Z');
    });

    it('blocks sends after STOP and permits them again after START', () => {
        store.upsert(SESSION, {
            sid: SID,
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'stop',
        });
        expect(store.isOptedOut(SESSION, CALLER_ID, CUSTOMER_NUMBER)).toBe(true);
        expect(() => store.assertCanSend(SESSION, CALLER_ID, CUSTOMER_NUMBER)).toThrowError(
            expect.objectContaining({ code: 21610, message: 'Attempt to send to unsubscribed recipient' }),
        );
        store.upsert(SESSION, {
            sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'START',
        });
        expect(store.isOptedOut(SESSION, CALLER_ID, CUSTOMER_NUMBER)).toBe(false);
        expect(() => store.assertCanSend(SESSION, CALLER_ID, CUSTOMER_NUMBER)).not.toThrow();
    });

    it('does not change opt-out state for HELP and clears state on logout', () => {
        store.upsert(SESSION, {
            sid: SID,
            direction: 'inbound',
            from: CUSTOMER_NUMBER,
            to: CALLER_ID,
            body: 'HELP',
        });
        expect(store.isOptedOut(SESSION, CALLER_ID, CUSTOMER_NUMBER)).toBe(false);
        store.clear(SESSION);
        expect(store.list(SESSION)).toHaveLength(0);
        expect(store.pendingStatuses.size).toBe(0);
    });

    it('classifies keywords case-insensitively and ignores ordinary text', () => {
        expect(optOutAction(' stop ')).toBe('STOP');
        expect(optOutAction('UnStop')).toBe('START');
        expect(optOutAction('info')).toBe('HELP');
        expect(optOutAction('hello world')).toBe('');
    });

    it('orders threads by time whatever the date format, and reclaims idle sessions', () => {
        let time = new Date('2026-12-09T13:00:00Z');
        const timed = new ConversationStore({ now: () => time });
        const ACCOUNT = 'AC11111111111111111111111111111111';
        timed.bind(SESSION, ACCOUNT);
        timed.upsert(SESSION, { sid: SID, direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'RFC 09 Dec', date_created: 'Wed, 09 Dec 2026 12:00:00 +0000' });
        timed.upsert(SESSION, { sid: 'SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'ISO 05 Dec', date_created: '2026-12-05T12:00:00Z' });
        timed.upsert(SESSION, { sid: 'SMcccccccccccccccccccccccccccccccc', direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'RFC 08 Dec', date_created: 'Tue, 08 Dec 2026 12:00:00 +0000' });
        expect(timed.list(SESSION)[0].messages.map((message) => [message.body, message.dateCreated])).toEqual([
            ['ISO 05 Dec', '2026-12-05T12:00:00.000Z'],
            ['RFC 08 Dec', '2026-12-08T12:00:00.000Z'],
            ['RFC 09 Dec', '2026-12-09T12:00:00.000Z'],
        ]);
        // A date that cannot be read falls back to now rather than breaking the sort.
        const undated = timed.upsert(SESSION, { sid: 'SMdddddddddddddddddddddddddddddddd', direction: 'inbound', from: CUSTOMER_NUMBER, to: CALLER_ID, body: 'no date', date_created: 'yesterday, roughly' });
        expect(undated.dateCreated).toBe('2026-12-09T13:00:00.000Z');

        // SESSION has been idle for over an hour; OTHER_SESSION signed in half an hour ago.
        time = new Date('2026-12-09T13:30:00Z');
        timed.bind(OTHER_SESSION, ACCOUNT);
        time = new Date('2026-12-09T14:00:00Z');
        expect(timed.sweep({ maxIdleMs: 3600 * 1000 })).toBe(1);
        expect(timed.list(SESSION)).toHaveLength(0);
        expect(timed.accounts.has(SESSION)).toBe(false);
        expect(timed.accounts.has(OTHER_SESSION)).toBe(true);
    });
});
