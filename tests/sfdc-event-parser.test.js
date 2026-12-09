import { describe, expect, it } from 'vitest';
import { normalizeSfdcEvent } from '../server/sfdc-event-parser.js';

describe('Salesforce Pub/Sub event parser', () => {
    it('normalizes text and attachments from the nested Avro union JSON', () => {
        const payload = JSON.stringify({
            channelAddressIdentifier: '+18025550191',
            conversationIdentifier: 'conv-1',
            recipient: { subject: '+16315550100', role: 'EndUser' },
            payload: {
                identifier: 'entry-1',
                entryType: 'Message',
                abstractMessage: {
                    messageType: 'StaticContentMessage',
                    id: 'entry-1',
                    staticContent: {
                        formatType: 'Attachments',
                        attachments: [{ name: 'photo.jpg', url: 'https://example.my.salesforce.com/photo.jpg', mimeType: 'image/jpeg' }],
                    },
                },
            },
        });
        expect(normalizeSfdcEvent({ replayId: 42n, payload })).toMatchObject({
            replayId: '42',
            conversationIdentifier: 'conv-1',
            channelAddressIdentifier: '+18025550191',
            recipient: '+16315550100',
            identifier: 'entry-1',
            entryType: 'Message',
            messageType: 'StaticContentMessage',
            formatType: 'Attachments',
        });
        expect(normalizeSfdcEvent({ replayId: 42n, payload }).attachments[0]).toMatchObject({
            name: 'photo.jpg',
            mimeType: 'image/jpeg',
        });
    });

    it('parses static text and tolerates entryPayload naming', () => {
        const payload = JSON.stringify({
            conversationIdentifier: 'conv-2',
            entryPayload: {
                identifier: 'entry-2',
                entryType: 'Message',
                abstractMessage: {
                    messageType: 'StaticContentMessage',
                    id: 'entry-2',
                    staticContent: { formatType: 'Text', text: 'Agent reply' },
                },
            },
        });
        expect(normalizeSfdcEvent({ replayId: '7', payload })).toMatchObject({
            conversationIdentifier: 'conv-2',
            identifier: 'entry-2',
            text: 'Agent reply',
        });
    });

    it('decodes a bytes payload the way avro-js delivers it', () => {
        const payload = Buffer.from(JSON.stringify({
            conversationIdentifier: 'conv-3',
            recipient: { subject: '+16315550100' },
            payload: {
                identifier: 'entry-3',
                entryType: 'Message',
                abstractMessage: {
                    messageType: 'StaticContentMessage',
                    staticContent: { formatType: 'Text', text: 'Bytes reply' },
                },
            },
        }));
        expect(normalizeSfdcEvent({ replayId: 9n, payload })).toMatchObject({
            replayId: '9',
            conversationIdentifier: 'conv-3',
            recipient: '+16315550100',
            identifier: 'entry-3',
            entryType: 'Message',
            text: 'Bytes reply',
        });
    });

    it('never carries a callback URL taken from the event', () => {
        const event = normalizeSfdcEvent({
            replayId: '1',
            payload: JSON.stringify({
                statusCallback: 'https://attacker.example/collect',
                payload: { identifier: 'entry-1', entryType: 'Message' },
            }),
        });
        expect(event.identifier).toBe('entry-1');
        expect(event).not.toHaveProperty('statusCallback');
    });

    it('reports a payload that is not JSON instead of dropping it silently', () => {
        expect(() => normalizeSfdcEvent({ replayId: '1', payload: Buffer.from('not json') })).toThrow('not JSON');
        expect(() => normalizeSfdcEvent({ replayId: '1', payload: '{bad' })).toThrow('not JSON');
    });
});
