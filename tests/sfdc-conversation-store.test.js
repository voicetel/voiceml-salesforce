import { describe, expect, it } from 'vitest';
import { SfdcConversationStore } from '../server/sfdc-conversation-store.js';

describe('Salesforce conversation correlation store', () => {
    it('indexes a correlation three ways and drops it once it is stale', () => {
        let time = 1000;
        const store = new SfdcConversationStore({ now: () => time });
        store.correlate('SM1', { entryId: 'e1', conversationIdentifier: 'conv-1', workItemId: 'work-1', direction: 'outbound-api' });
        expect(store.bySid('SM1').entryId).toBe('e1');
        expect(store.byConversationId('conv-1').workItemId).toBe('work-1');
        expect(store.byWorkItemId('work-1').messageSid).toBe('SM1');

        time += 60 * 60 * 1000;
        expect(store.prune({ maxAgeMs: 24 * 60 * 60 * 1000 })).toBe(0);
        // Touched again, so it lives on.
        store.correlate('SM1', { entryId: 'e1', conversationIdentifier: 'conv-1', workItemId: 'work-1', direction: 'outbound-api' });
        time += 23 * 60 * 60 * 1000;
        expect(store.prune({ maxAgeMs: 24 * 60 * 60 * 1000 })).toBe(0);

        time += 2 * 60 * 60 * 1000;
        expect(store.prune({ maxAgeMs: 24 * 60 * 60 * 1000 })).toBe(3);
        expect(store.bySid('SM1')).toBeNull();
        expect(store.byConversation.size).toBe(0);
        expect(store.byWorkItem.size).toBe(0);
    });

    it('caps the seen-event set', () => {
        const store = new SfdcConversationStore();
        for (let index = 0; index < 10005; index += 1) {
            store.markSeen(`event-${index}`);
        }
        expect(store.seenEvents.size).toBe(10000);
        expect(store.seen('event-0')).toBe(false);
        expect(store.seen('event-10004')).toBe(true);
        expect(store.markSeen('event-10004')).toBe(false);
    });

    it('forgets seen markers once they are stale, on its own clock', () => {
        let time = 1000;
        const store = new SfdcConversationStore({ now: () => time });
        store.markSeen('event-1');
        expect(store.seenEvents.get('event-1')).toBe(1000);
        time += 25 * 60 * 60 * 1000;
        store.prune();
        expect(store.seen('event-1')).toBe(false);
    });
});
