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
    apiKey: 'rest-secret',
    baseUrl: 'https://voiceml.voicetel.com',
    identity: 'agent1',
    agentAccessKey: 'agent-secret',
    callerId: '+18025550191',
};

function voicemlSession() {
    return {
        sessionToken: 'session-token',
        csrfToken: 'csrf-token',
        identity: 'agent1',
        webhookUrl: 'https://connector.example.com/api/public/voiceml/events/webhook',
        eventsUrl: 'https://connector.example.com/api/public/events/stream',
    };
}

async function loadLogin({ standalone }) {
    vi.resetModules();
    FakeBroadcastChannel.instances = [];
    const submit = { disabled: false, textContent: 'Connect' };
    const form = {
        elements: {
            apiKey: { value: credentials.apiKey },
            agentAccessKey: { value: credentials.agentAccessKey },
        },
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
        entries() { return Object.entries(credentials); }
    });
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    vi.stubGlobal('crypto', { randomUUID: () => 'request-1' });
    await import('../src/login.js');
    return { form, submit, error, webhook, details, window };
}

async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('browser login handoff', () => {
    beforeEach(() => {
        mocks.commitAgentLogin.mockReset();
        mocks.createSession.mockReset().mockResolvedValue(voicemlSession());
        mocks.createRtcToken.mockReset();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    it('registers a standalone candidate before redirecting or reporting success', async () => {
        let finishCommit;
        mocks.commitAgentLogin.mockImplementation(() => new Promise((resolve) => { finishCommit = resolve; }));
        const { form, submit, window } = await loadLogin({ standalone: true });
        const submitting = form.submit({ preventDefault: vi.fn() });
        await flush();
        expect(mocks.commitAgentLogin).toHaveBeenCalledOnce();
        expect(window.location.assign).not.toHaveBeenCalled();
        expect(submit.textContent).toBe('Connecting…');
        expect(form.elements.apiKey.value).toBe(credentials.apiKey);
        finishCommit(true);
        await submitting;
        expect(window.location.assign).toHaveBeenCalledWith('./');
        expect(submit.textContent).toBe('Connected');
        expect(form.elements.apiKey.value).toBe('');
        expect(form.elements.agentAccessKey.value).toBe('');
        expect(FakeBroadcastChannel.instances).toHaveLength(0);
    });

    it('keeps a standalone user on the form when candidate registration fails', async () => {
        mocks.commitAgentLogin.mockRejectedValue(new Error('registration refused'));
        const { form, submit, error, details, window } = await loadLogin({ standalone: true });
        await form.submit({ preventDefault: vi.fn() });
        expect(window.location.assign).not.toHaveBeenCalled();
        expect(error.textContent).toBe('Unable to connect. Check your details and try again.');
        expect(submit.disabled).toBe(false);
        expect(submit.textContent).toBe('Connect');
        expect(details.hidden).toBe(true);
        expect(form.elements.apiKey.value).toBe('');
        expect(form.elements.agentAccessKey.value).toBe('');
    });

    it('waits for the matching iframe acknowledgement before reporting success', async () => {
        const { form, submit, details, window } = await loadLogin({ standalone: false });
        const submitting = form.submit({ preventDefault: vi.fn() });
        await flush();
        const channel = FakeBroadcastChannel.instances[0];
        expect(channel.sent[0]).toMatchObject({ type: 'LOGIN_COMPLETE', requestId: 'request-1' });
        expect(mocks.commitAgentLogin).not.toHaveBeenCalled();
        expect(submit.textContent).toBe('Connecting…');
        expect(details.hidden).toBe(true);
        channel.emit({ type: 'LOGIN_RESULT', requestId: 'other-request', success: true });
        await flush();
        expect(submit.textContent).toBe('Connecting…');
        channel.emit({ type: 'LOGIN_RESULT', requestId: 'request-1', success: true });
        await submitting;
        expect(submit.textContent).toBe('Connected');
        expect(details.hidden).toBe(false);
        expect(form.elements.agentAccessKey.value).toBe('');
        expect(channel.close).toHaveBeenCalledOnce();
        expect(window.location.assign).not.toHaveBeenCalled();
    });

    it('shows an iframe failure acknowledgement instead of reporting success', async () => {
        const { form, submit, error, details } = await loadLogin({ standalone: false });
        const submitting = form.submit({ preventDefault: vi.fn() });
        await flush();
        const channel = FakeBroadcastChannel.instances[0];
        channel.emit({ type: 'LOGIN_RESULT', requestId: 'request-1', success: false, error: 'busy' });
        await submitting;
        expect(error.textContent).toBe('Unable to connect. Check your details and try again.');
        expect(submit.disabled).toBe(false);
        expect(submit.textContent).toBe('Connect');
        expect(details.hidden).toBe(true);
        expect(form.elements.apiKey.value).toBe('');
        expect(form.elements.agentAccessKey.value).toBe('');
        expect(channel.close).toHaveBeenCalledOnce();
    });
});
