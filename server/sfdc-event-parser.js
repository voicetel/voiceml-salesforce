// CloudEvent payloads arrive either as a JSON string or as bytes holding one.
function decode(value) {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
    }
    return value;
}

function parseNested(value) {
    if (value === undefined || value === null || value === '') {
        return {};
    }
    if (typeof value !== 'string') {
        return value;
    }
    try {
        return JSON.parse(value);
    } catch {
        throw new Error('Salesforce event payload is not JSON');
    }
}

export function normalizeSfdcEvent({ replayId, payload }) {
    const outer = parseNested(decode(payload));
    const entry = parseNested(decode(outer.payload ?? outer.entryPayload ?? outer.Payload));
    const abstract = entry.abstractMessage || {};
    const content = abstract.staticContent || {};
    return {
        replayId: replayId?.toString(),
        conversationIdentifier: outer.conversationIdentifier,
        channelAddressIdentifier: outer.channelAddressIdentifier,
        recipient: outer.recipient?.subject,
        workItemId: outer.workItemId,
        identifier: entry.identifier || abstract.id,
        entryType: entry.entryType,
        messageType: abstract.messageType,
        formatType: content.formatType,
        text: content.text || '',
        attachments: (content.attachments || []).map((attachment) => ({
            name: attachment.name,
            url: attachment.url,
            mimeType: attachment.mimeType || attachment.contentType,
        })),
    };
}
