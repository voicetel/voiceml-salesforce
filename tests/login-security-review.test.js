import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    commitAgentLogin: vi.fn(),
    createSession: vi.fn(),
    createRtcToken: vi.fn(),
}));

vi.mock('../src/agent-login.js', () => ({ commitAgentLogin: mocks.commitAgentLogin }));
vi.mock('../src/api-client.js', () => ({
    ConnectorApi: class {
        createSession(credentials) { return mocks.createSession(credentials); }
        createRtcToken() { return mocks.createRtcToken(); }
    },
}));
vi.mock('../src/softphone/voiceml-rtc-softphone.js', () => ({
    VoiceMLRtcSoftphone: class {
        constructor(options) { this.options = options; }
    },
}));
vi.mock('../src/voiceml-sdk.js', () => ({
    VoiceMLSdk: class {
        constructor(options) { this.options = options; }
    },
}));
vi.mock('../src/event-stream.js', () => ({
    VoiceMLEventStream: class {
        constructor(options) { this.options = options; }
        start() {}
        close() {}
    },
}));

class FakeBroadcastChannel {
    static instances = [];
    constructor(name) {
        this.name = name;
        this.listeners = new Set();
        this.sent = [];
        this.close = vi.fn();
        FakeBroadcastChannel.instances.push(this);
    }
    addEventListener(type, listener) {
        if (type === 'message') this.listeners.add(listener);
    }
    removeEventListener(type, listener) {
        if (type === 'message') this.listeners.delete(listener);
    }
    postMessage(message) {
        this.sent.push(message);
    }
    emit(data) {
        for (const listener of this.listeners) listener({ data });
    }
}

const credentials = {
    accountSid: 'AC11111111111111111111111111111111',
    apiKey: '',
    baseUrl: 'https://voiceml.voicetel.com',
    identity: 'agent1',
    agentAccessKey: 'agent-secret',
    callerId: '+18025550191',
};

const genericError = 'Unable to connect. Check your details and try again.';

function voicemlSession() {
    return {
        sessionToken: 'session-token',
        csrfToken: 'csrf-token',
        identity: 'agent1',
        webhookUrl: 'https://connector.example.com/api/public/voiceml/events/webhook',
        eventsUrl: 'https://connector.example.com/api/public/events/stream',
    };
}

async function loadLogin({ standalone = true, values = credentials } = {}) {
    vi.resetModules();
    FakeBroadcastChannel.instances = [];
    const submit = { disabled: false, textContent: 'Connect' };
    const form = {
        elements: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value }])),
        querySelector: vi.fn(() => submit),
        addEventListener: vi.fn((type, listener) => { form.submit = listener; }),
    };
    const error = { textContent: '' };
    const webhook = { value: '' };
    const details = { hidden: true };
    const elements = new Map([
        ['login-form', form],
        ['login-error', error],
        ['webhook-url', webhook],
        ['callback-details', details],
    ]);
    const window = {
        location: { assign: vi.fn() },
    };
    window.parent = standalone ? window : {};
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', { getElementById: (id) => elements.get(id) });
    vi.stubGlobal('FormData', class {
        entries() { return Object.entries(values); }
    });
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    vi.stubGlobal('crypto', { randomUUID: () => 'request-1' });
    await import('../src/login.js');
    return { form, submit, error, webhook, details, window };
}

async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('login security review', () => {
    beforeEach(() => {
        mocks.commitAgentLogin.mockReset().mockResolvedValue(true);
        mocks.createSession.mockReset();
        mocks.createRtcToken.mockReset();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    it('omits a blank REST key and clears only passwords after a generic failed login', async () => {
        mocks.createSession.mockRejectedValue(new Error('VoiceML account AC11111111111111111111111111111111 was not found'));
        const { form, submit, error, window } = await loadLogin();
        await form.submit({ preventDefault: vi.fn() });

        expect(mocks.createSession).toHaveBeenCalledOnce();
        expect(mocks.createSession.mock.calls[0][0]).not.toHaveProperty('apiKey');
        expect(error.textContent).toBe(genericError);
        expect(error.textContent).not.toContain('not found');
        expect(form.elements.apiKey.value).toBe('');
        expect(form.elements.agentAccessKey.value).toBe('');
        expect(form.elements.accountSid.value).toBe(credentials.accountSid);
        expect(form.elements.baseUrl.value).toBe(credentials.baseUrl);
        expect(form.elements.identity.value).toBe(credentials.identity);
        expect(form.elements.callerId.value).toBe(credentials.callerId);
        expect(submit.disabled).toBe(false);
        expect(submit.textContent).toBe('Connect');
        expect(window.location.assign).not.toHaveBeenCalled();
    });

    it('still sends a non-empty REST key for deployments without server-managed credentials', async () => {
        mocks.createSession.mockRejectedValue(new Error('VoiceML API key is invalid'));
        const values = { ...credentials, apiKey: 'rest-secret' };
        const { form, error } = await loadLogin({ values });
        await form.submit({ preventDefault: vi.fn() });

        expect(mocks.createSession.mock.calls[0][0].apiKey).toBe('rest-secret');
        expect(error.textContent).toBe(genericError);
        expect(form.elements.apiKey.value).toBe('');
        expect(form.elements.agentAccessKey.value).toBe('');
    });

    it('does not display credential details from an iframe failure acknowledgement', async () => {
        mocks.createSession.mockResolvedValue(voicemlSession());
        const { form, error } = await loadLogin({ standalone: false });
        const submitting = form.submit({ preventDefault: vi.fn() });
        await flush();
        const channel = FakeBroadcastChannel.instances[0];
        channel.emit({
            type: 'LOGIN_RESULT',
            requestId: 'request-1',
            success: false,
            error: 'VoiceML account or REST API key does not exist',
        });
        await submitting;

        expect(error.textContent).toBe(genericError);
        expect(form.elements.apiKey.value).toBe('');
        expect(form.elements.agentAccessKey.value).toBe('');
        expect(channel.close).toHaveBeenCalledOnce();
    });

    it('makes the REST key optional in the login form', () => {
        const html = readFileSync(new URL('../login.html', import.meta.url), 'utf8');
        const input = html.match(/<input name="apiKey"[^>]*>/)?.[0];
        expect(input).toBeDefined();
        expect(input).not.toMatch(/\srequired(?:\s|\/>|>)/);
        expect(html).toContain('REST API key (optional)');
        expect(html).toContain('Leave blank if the server manages the REST API key for this agent.');
    });
});
