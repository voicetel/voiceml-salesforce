import { ConnectorApi } from './api-client.js';
import { loadConnectorSession } from './session.js';

const session = loadConnectorSession();
const api = new ConnectorApi({ session: session?.voiceml });
const elements = {
    list: document.getElementById('conversation-list'),
    contact: document.getElementById('thread-contact'),
    status: document.getElementById('thread-status'),
    messages: document.getElementById('thread-messages'),
    form: document.getElementById('send-form'),
    to: document.getElementById('message-to'),
    from: document.getElementById('message-from'),
    body: document.getElementById('message-body'),
    file: document.getElementById('message-file'),
    send: document.getElementById('send-button'),
    error: document.getElementById('send-error'),
    refresh: document.getElementById('refresh'),
    create: document.getElementById('new-conversation'),
    webhook: document.getElementById('webhook-url'),
    copy: document.getElementById('copy-webhook'),
    syncStatus: document.getElementById('sync-status'),
    fileLimit: document.getElementById('file-limit'),
};

const state = {
    conversations: [],
    contact: null,
    // Where loading older history continues, or null once it reached the oldest message.
    olderCursor: null,
    // Where an unfinished catch-up on new messages continues.
    gapCursor: null,
    synced: false,
    refreshTimer: null,
};

function timeLabel(value) {
    const timestamp = Date.parse(value || '');
    return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : '';
}

function selectedConversation() {
    return state.conversations.find((conversation) => conversation.contact === state.contact) || null;
}

function renderConversationList() {
    elements.list.replaceChildren();
    if (state.conversations.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'No messages yet. Start a conversation below.';
        elements.list.append(empty);
        return;
    }
    for (const conversation of state.conversations) {
        const last = conversation.messages.at(-1);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `conversation-item${state.contact === conversation.contact ? ' active' : ''}`;
        button.setAttribute('role', 'listitem');
        button.setAttribute('aria-label', `Conversation with ${conversation.contact}`);
        const contact = document.createElement('strong');
        contact.textContent = conversation.contact;
        const preview = document.createElement('span');
        preview.className = 'preview';
        preview.textContent = last?.body || (last?.numMedia ? `${last.numMedia} attachment${last.numMedia === 1 ? '' : 's'}` : 'No messages');
        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = `${last?.direction === 'inbound' ? 'Inbound' : last?.status || ''} ${timeLabel(last?.dateUpdated)}`;
        button.append(contact, preview, meta);
        button.addEventListener('click', () => {
            state.contact = conversation.contact;
            renderConversationList();
            renderThread();
        });
        elements.list.append(button);
    }
}

function appendText(parent, className, text) {
    const element = document.createElement('span');
    element.className = className;
    element.textContent = text;
    parent.append(element);
    return element;
}

function renderAttachment(attachment) {
    const container = document.createElement('div');
    container.className = 'message-attachments';
    if (!attachment.allowed || !attachment.url) {
        appendText(container, 'attachment-unavailable', `${attachment.filename} (${attachment.contentType}) — download unavailable`);
        return container;
    }
    if (attachment.contentType.startsWith('image/')) {
        const image = document.createElement('img');
        image.className = 'attachment-image';
        image.src = attachment.url;
        image.alt = attachment.filename;
        image.loading = 'lazy';
        container.append(image);
    } else {
        const link = document.createElement('a');
        link.className = 'attachment-link';
        link.href = attachment.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `${attachment.filename} (${attachment.contentType})`;
        container.append(link);
    }
    return container;
}

function renderMessage(message) {
    const article = document.createElement('article');
    article.className = `message ${message.direction} ${message.status}`;
    article.dataset.sid = message.sid;
    if (message.body) {
        appendText(article, 'message-body', message.body);
    }
    for (const attachment of message.media || []) {
        article.append(renderAttachment(attachment));
    }
    const meta = document.createElement('div');
    meta.className = 'message-meta';
    appendText(meta, 'message-direction', message.direction === 'inbound' ? 'Received' : 'Sent');
    appendText(meta, 'message-status', message.status);
    appendText(meta, 'message-time', timeLabel(message.dateUpdated));
    if (message.errorCode) {
        appendText(meta, 'message-error', `Error ${message.errorCode}${message.errorMessage ? `: ${message.errorMessage}` : ''}`);
    }
    if (message.optOutType) {
        appendText(meta, 'opt-out-label', message.optOutType);
    }
    article.append(meta);
    return article;
}

function renderThread() {
    const conversation = selectedConversation();
    elements.messages.replaceChildren();
    if (!conversation) {
        elements.contact.textContent = state.contact || 'New conversation';
        elements.status.textContent = 'Enter a destination and send your first message.';
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'No messages in this conversation.';
        elements.messages.append(empty);
        return;
    }
    elements.contact.textContent = conversation.contact;
    const latest = conversation.messages.at(-1);
    elements.status.textContent = latest ? `${latest.status} · ${timeLabel(latest.dateUpdated)}` : 'No messages';
    for (const message of conversation.messages) {
        elements.messages.append(renderMessage(message));
    }
    elements.messages.scrollTop = elements.messages.scrollHeight;
}

async function refresh() {
    if (!api.hasSession) return;
    // The sidebar always lists every thread; the selected one is only highlighted.
    state.conversations = (await api.listConversations()).conversations;
    if (!state.contact && state.conversations.length) {
        state.contact = state.conversations[0].contact;
    }
    renderConversationList();
    renderThread();
}

function applySync(result) {
    state.conversations = result.conversations;
    if (!state.contact && state.conversations.length) {
        state.contact = state.conversations[0].contact;
    }
    renderConversationList();
    renderThread();
}

// VoiceML lists history newest first. The first sync walks back a bounded
// number of pages; each Refresh then picks up what is new since and continues
// one more step into older history until it reaches the oldest message.
async function synchronize() {
    if (!api.hasSession) return;
    elements.refresh.disabled = true;
    elements.syncStatus.textContent = 'Syncing…';
    try {
        const latest = await api.syncMessages({ stopWhenKnown: state.synced });
        let fetched = latest.fetched;
        if (!state.synced) {
            state.olderCursor = latest.next;
            state.synced = true;
        } else if (!latest.caughtUp) {
            // More arrived than one walk covers: finish that stretch next time.
            state.gapCursor = latest.next;
        }
        applySync(latest);
        if (state.gapCursor && latest.caughtUp) {
            const gap = await api.syncMessages({ cursor: state.gapCursor, stopWhenKnown: true });
            state.gapCursor = gap.caughtUp ? null : gap.next;
            fetched += gap.fetched;
            applySync(gap);
        }
        if (state.olderCursor && latest.caughtUp && !state.gapCursor) {
            const older = await api.syncMessages({ cursor: state.olderCursor });
            state.olderCursor = older.next;
            fetched += older.fetched;
            applySync(older);
        }
        elements.syncStatus.textContent = state.olderCursor || state.gapCursor
            ? `Synced ${fetched} messages. More history remains; press Refresh to continue.`
            : `Up to date with VoiceML (${fetched} messages checked).`;
    } finally {
        elements.refresh.disabled = false;
    }
}

async function sendMessage(event) {
    event.preventDefault();
    if (!api.hasSession) return;
    elements.error.textContent = '';
    const to = elements.to.value.trim();
    const from = elements.from.value.trim();
    const body = elements.body.value;
    const file = elements.file.files[0];
    if (!body && !file) {
        elements.error.textContent = 'Enter a message or choose an attachment.';
        return;
    }
    elements.send.disabled = true;
    elements.send.textContent = file ? 'Uploading…' : 'Sending…';
    try {
        const media = file ? [await api.uploadMedia(file)] : [];
        const message = await api.sendMessage({
            To: to,
            From: from,
            Body: body,
            MediaUrl: media.map((item) => item.source_url),
        });
        state.contact = message.contact;
        elements.body.value = '';
        elements.file.value = '';
        await refresh();
    } catch (error) {
        elements.error.textContent = error.code === 21610 || error.body?.code === 21610
            ? 'This recipient has opted out. Send is blocked (21610).'
            : error.message;
    } finally {
        elements.send.disabled = false;
        elements.send.textContent = 'Send';
    }
}

elements.form.addEventListener('submit', sendMessage);
elements.refresh.addEventListener('click', () => synchronize().catch((error) => {
    elements.error.textContent = error.message;
}));
elements.create.addEventListener('click', () => {
    state.contact = null;
    renderConversationList();
    renderThread();
    elements.to.focus();
});
elements.copy.addEventListener('click', async () => {
    if (!elements.webhook.value) return;
    await navigator.clipboard.writeText(elements.webhook.value);
    elements.copy.textContent = 'Copied';
    setTimeout(() => { elements.copy.textContent = 'Copy'; }, 1500);
});

// The upload limit is a deployment setting; show the real one, not a fixed
// figure. Configuration is served only with a session, never publicly.
if (api.hasSession) {
    api.config()
        .then(({ mediaMaxBytes }) => {
            elements.fileLimit.textContent = `Up to ${Math.round((mediaMaxBytes / 1048576) * 10) / 10} MB. JPEG, PNG, GIF, PDF, text, MP3/WAV, MP4, or vCard.`;
        })
        .catch(() => {});
}

if (!session) {
    elements.error.textContent = 'Sign in before using messages.';
    elements.send.disabled = true;
    elements.refresh.disabled = true;
} else {
    elements.from.value = session.softphone.callerId || '';
    elements.webhook.value = session.voiceml.webhookUrl || '';
    refresh().catch((error) => { elements.error.textContent = error.message; });
    synchronize().catch((error) => { elements.error.textContent = error.message; });
    new BroadcastChannel('voiceml-salesforce').addEventListener('message', (event) => {
        if (event.data?.type === 'LOGIN_COMPLETE') {
            window.location.reload();
        }
    });
    const source = new EventSource(session.voiceml.eventsUrl);
    source.addEventListener('voiceml', (event) => {
        let data;
        try {
            data = JSON.parse(event.data);
        } catch {
            return;
        }
        if (['message', 'message-status'].includes(data?.type)) {
            clearTimeout(state.refreshTimer);
            state.refreshTimer = setTimeout(() => {
                refresh().catch((error) => { elements.error.textContent = error.message; });
            }, 200);
        }
    });
}
