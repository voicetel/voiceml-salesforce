import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SfdcConversationStore } from '../server/sfdc-conversation-store.js';
import { testState } from './helpers.js';

const CORRELATION = { entryId: 'e1', conversationIdentifier: 'conv-1', workItemId: 'work-1', direction: 'outbound-api' };

describe('Salesforce conversation correlation store', () => {
    let state;
    let store;
    let time;
    beforeEach(async () => {
        state = await testState();
        time = 1000;
        store = new SfdcConversationStore({ state, now: () => time });
    });
    afterEach(async () => {
        await state.close();
    });

    it('indexes a correlation three ways and drops it once it is stale', async () => {
        await store.correlate('SM1', CORRELATION);
        expect((await store.bySid('SM1')).entryId).toBe('e1');
        expect((await store.byConversationId('conv-1')).workItemId).toBe('work-1');
        expect((await store.byWorkItemId('work-1')).messageSid).toBe('SM1');

        time += 60 * 60 * 1000;
        expect(await store.prune()).toBe(0);
        // Touched again, so it lives on.
        await store.correlate('SM1', CORRELATION);
        time += 23 * 60 * 60 * 1000;
        expect(await store.prune()).toBe(0);

        time += 2 * 60 * 60 * 1000;
        // Past its time, every lookup forgets it whether or not the sweep has run.
        expect(await store.bySid('SM1')).toBeNull();
        expect(await store.byConversationId('conv-1')).toBeNull();
        expect(await store.byWorkItemId('work-1')).toBeNull();
        expect(await store.prune()).toBe(1);
        expect(await state.all('SELECT message_sid FROM correlations')).toEqual([]);
    });

    it('answers a conversation or work item with the message handled last', async () => {
        await store.correlate('SM1', CORRELATION);
        await store.correlate('SM2', { ...CORRELATION, entryId: 'e2' });
        expect((await store.byConversationId('conv-1')).messageSid).toBe('SM2');
        expect((await store.byWorkItemId('work-1')).messageSid).toBe('SM2');
        await store.correlate('SM1', { ...CORRELATION, agentWorkId: 'aw-1' });
        expect(await store.byWorkItemId('work-1')).toMatchObject({ messageSid: 'SM1', agentWorkId: 'aw-1' });
        expect(await store.byConversationId('none')).toBeNull();
        expect(await store.byWorkItemId('none')).toBeNull();
    });

    it('keeps every seen marker for a day, instead of a fixed number of them', async () => {
        await state.transaction(async () => {
            for (let index = 0; index < 10005; index += 1) {
                expect(await store.markSeen(`event-${index}`)).toBe(true);
            }
        });
        expect(await store.seen('event-0')).toBe(true);
        expect(await store.seen('event-10004')).toBe(true);
        expect(await store.markSeen('event-10004')).toBe(false);
        expect(await store.markSeen('')).toBe(false);
        time += 25 * 60 * 60 * 1000;
        expect(await store.seen('event-10004')).toBe(false);
        expect(await store.prune()).toBe(10005);
    });

    it('lets a work item be claimed once, until the claim is given up or expires', async () => {
        expect(await store.claimWorkItem('work-1')).toBe(true);
        expect(await store.claimWorkItem('work-1')).toBe(false);
        await store.setAgentWorkId('work-1', 'aw-1');
        await store.releaseWorkItem('work-1');
        expect(await store.claimWorkItem('work-1')).toBe(true);
        time += 25 * 60 * 60 * 1000;
        expect(await store.claimWorkItem('work-2')).toBe(true);
        expect(await store.prune()).toBeGreaterThanOrEqual(1);
        expect(await store.claimWorkItem('work-1')).toBe(true);
    });
});
