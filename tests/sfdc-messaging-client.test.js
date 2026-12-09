import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SfdcMessagingClient } from '../server/sfdc-messaging-client.js';

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Salesforce Interaction API client', () => {
    let fetchImpl;
    let client;
    let servers;

    beforeEach(() => {
        servers = [];
        fetchImpl = vi.fn(async () => jsonResponse({ success: true }));
        client = new SfdcMessagingClient({
            oauth: { fetch: fetchImpl, accessToken: vi.fn(async () => 'sf-token'), invalidate: vi.fn() },
            scrtBaseUrl: 'https://example.my.salesforce-scrt.com',
            orgId: '00D000000000000AAA',
            authorizationContext: 'VoiceMLCustomChannel',
            now: () => 1760000000000,
        });
    });

    afterEach(async () => {
        for (const server of servers) {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    // Parses the body the way fetch would: by serialising and reading it back.
    async function sentForm(call = 0) {
        const [url, options] = fetchImpl.mock.calls[call];
        return { url, options, form: await new Response(options.body).formData() };
    }

    it('posts text interactions as multipart with the real timestamp and correlation ID', async () => {
        await client.sendText({
            channelAddressIdentifier: '+18025550191',
            endUserClientIdentifier: '+16315550100',
            text: 'Hello',
            entryId: 'entry-1',
        });
        const { url, options, form } = await sentForm();
        expect(url.toString()).toBe('https://example.my.salesforce-scrt.com/api/v1/interactions');
        expect(options.method).toBe('POST');
        expect(options.headers.Authorization).toBe('Bearer sf-token');
        expect(options.headers.OrgId).toBe('00D000000000000AAA');
        expect(options.headers.AuthorizationContext).toBe('VoiceMLCustomChannel');
        expect(options.headers.RequestId).toBeTruthy();
        // A manual Content-Type would overwrite the multipart boundary.
        expect(options.headers['Content-Type']).toBeUndefined();
        expect(options.body).toBeInstanceOf(FormData);
        expect(JSON.parse(await form.get('json').text())).toMatchObject({
            to: '+18025550191',
            from: '+16315550100',
            interactions: [{
                timestamp: 1760000000000,
                interactionType: 'EntryInteraction',
                payload: { id: 'entry-1', abstractMessage: { staticContent: { formatType: 'Text', text: 'Hello' } } },
            }],
        });
    });

    it('uploads attachment bytes with attachmentIndex and contentLength', async () => {
        await client.sendAttachment({
            channelAddressIdentifier: '+18025550191',
            endUserClientIdentifier: '+16315550100',
            text: 'caption',
            entryId: 'entry-2',
            attachment: { buffer: Buffer.from('abc'), filename: 'note.txt', contentType: 'text/plain' },
        });
        const { form } = await sentForm();
        expect(JSON.parse(await form.get('json').text())).toMatchObject({
            interactions: [{ interactionType: 'AttachmentInteraction', attachmentIndex: 0, contentLength: 3 }],
        });
        const file = form.get('attachments');
        expect(file).toBeInstanceOf(File);
        expect(file.name).toBe('note.txt');
        expect(file.type).toBe('text/plain');
        expect(await file.text()).toBe('abc');
    });

    it('sends a well-formed multipart body over a real fetch', async () => {
        let received;
        let resolveReceived;
        const done = new Promise((resolve) => { resolveReceived = resolve; });
        const server = createServer((request, response) => {
            const chunks = [];
            request.on('data', (chunk) => chunks.push(chunk));
            request.on('end', () => {
                received = { contentType: request.headers['content-type'], body: Buffer.concat(chunks).toString('latin1') };
                resolveReceived();
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end('{"success":true}');
            });
        });
        servers.push(server);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const real = new SfdcMessagingClient({
            oauth: { fetch: (url, init) => fetch(url, init), accessToken: async () => 'sf-token' },
            scrtBaseUrl: `http://127.0.0.1:${server.address().port}`,
            orgId: '00D000000000000AAA',
            authorizationContext: 'VoiceMLCustomChannel',
        });
        const { status } = await real.sendAttachment({
            channelAddressIdentifier: '+18025550191',
            endUserClientIdentifier: '+16315550100',
            text: 'caption',
            entryId: 'entry-2',
            attachment: { buffer: Buffer.from('abc'), filename: 'note.txt', contentType: 'text/plain' },
        });
        await done;
        expect(status).toBe(200);
        expect(received.contentType).toMatch(/^multipart\/form-data; boundary=/);
        expect(received.body).toContain('name="json"');
        expect(received.body).toContain('Content-Type: application/json');
        expect(received.body).toContain('"interactionType":"AttachmentInteraction"');
        expect(received.body).toContain('"contentLength":3');
        expect(received.body).toContain('filename="note.txt"');
        expect(received.body).toContain('Content-Type: text/plain');
        expect(received.body).toContain('\r\nabc\r\n');
        expect(received.body).not.toContain('[object FormData]');
    });

    it('creates AgentWork and delivery acknowledgements with distinct semantics', async () => {
        await client.createAgentWork({ userId: '005000000000000AAA', workItemId: 'work-1', conversationIdentifier: 'conv-1' });
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({
            userId: '005000000000000AAA',
            workItemId: 'work-1',
            capacityWeight: 1,
            routingContext: { conversationIdentifier: 'conv-1', routingType: 'Initial' },
        });
        await client.sendDeliveryAcknowledgement({
            conversationIdentifier: 'conv-1',
            endUserClientIdentifier: '+16315550100',
            entryId: 'entry-1',
        });
        const acknowledgement = JSON.parse(fetchImpl.mock.calls[1][1].body);
        expect(acknowledgement.sender.subject).toBe('+16315550100');
        expect(acknowledgement.acknowledgements[0].acknowledgementType).toBe('delivery');
        expect(acknowledgement.acknowledgements[0].acknowledgedConversationEntryIdentifier).toBe('entry-1');
    });

    it('drops the cached token when Salesforce refuses it', async () => {
        fetchImpl.mockResolvedValue(jsonResponse({ message: 'Session expired' }, 401));
        await expect(client.sendText({
            channelAddressIdentifier: '+18025550191',
            endUserClientIdentifier: '+16315550100',
            text: 'Hello',
        })).rejects.toMatchObject({ status: 401 });
        expect(client.oauth.invalidate).toHaveBeenCalledOnce();
    });
});
