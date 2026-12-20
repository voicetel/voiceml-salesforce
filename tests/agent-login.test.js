import { describe, expect, it, vi } from 'vitest';
import { commitAgentLogin } from '../src/agent-login.js';

function deferred() {
    let resolve;
    const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
    return { promise, resolve };
}

function makeContext() {
    const nextSession = {
        voiceml: { sessionToken: 'new-session', csrfToken: 'new-csrf' },
        softphone: { identity: 'new-agent', callerId: '+18025550191' },
    };
    const api = {
        session: null,
        setSession: vi.fn(function (session) { this.session = session; }),
        get hasSession() { return Boolean(this.session); },
    };
    const softphone = {
        startPending: false,
        device: null,
        ready: true,
        sessions: new Map(),
        configuration: { identity: 'old-agent' },
        start: vi.fn(async () => true),
        stop: vi.fn(async () => {}),
    };
    const sdk = {
        agent: { id: 'old-agent' },
        agentStatus: 'Online',
        getActiveCalls: vi.fn(() => ({ activeCalls: [] })),
        completeLogin: vi.fn(async () => true),
    };
    const candidateApi = {
        createRtcToken: vi.fn(async () => ({ token: 'candidate-token' })),
        logout: vi.fn(async () => {}),
    };
    const storage = {
        load: vi.fn(() => null),
        save: vi.fn(),
        clear: vi.fn(),
    };
    return {
        nextSession,
        api,
        softphone,
        sdk,
        candidateApi,
        candidateApiFactory: vi.fn(() => candidateApi),
        storage,
        connectEventStream: vi.fn(),
    };
}

describe('transactional agent login', () => {
    it('rejects a replacement login during an active call without touching the old session', async () => {
        const context = makeContext();
        context.sdk.getActiveCalls.mockReturnValue({ activeCalls: [{ callId: 'active' }] });
        await expect(commitAgentLogin(context)).rejects.toThrow('Log out');
        expect(context.softphone.start).not.toHaveBeenCalled();
        expect(context.softphone.stop).not.toHaveBeenCalled();
        expect(context.api.setSession).not.toHaveBeenCalled();
        expect(context.storage.save).not.toHaveBeenCalled();
        expect(context.connectEventStream).not.toHaveBeenCalled();
        expect(context.candidateApi.logout).not.toHaveBeenCalled();
    });

    it('rejects a standalone login when browser storage already holds a session', async () => {
        const context = makeContext();
        context.storage.load.mockReturnValue({ voiceml: { sessionToken: 'saved-session' } });
        await expect(commitAgentLogin(context)).rejects.toThrow('Log out');
        expect(context.softphone.start).not.toHaveBeenCalled();
        expect(context.api.setSession).not.toHaveBeenCalled();
        expect(context.storage.save).not.toHaveBeenCalled();
        expect(context.connectEventStream).not.toHaveBeenCalled();
    });

    it('rejects a replacement login while a Device or start operation exists', async () => {
        const context = makeContext();
        context.softphone.device = { identity: 'old-agent' };
        await expect(commitAgentLogin(context)).rejects.toThrow('Log out');
        expect(context.softphone.start).not.toHaveBeenCalled();
        expect(context.softphone.stop).not.toHaveBeenCalled();
        expect(context.candidateApi.logout).not.toHaveBeenCalled();
    });

    it('does not commit API, storage or event stream before the candidate registers', async () => {
        const context = makeContext();
        const pending = deferred();
        context.softphone.start.mockReturnValue(pending.promise);
        const loggingIn = commitAgentLogin(context);
        await Promise.resolve();
        expect(context.softphone.start).toHaveBeenCalledOnce();
        expect(context.api.session).toBeNull();
        expect(context.storage.save).not.toHaveBeenCalled();
        expect(context.connectEventStream).not.toHaveBeenCalled();
        const options = context.softphone.start.mock.calls[0][1];
        await expect(options.tokenProvider()).resolves.toEqual({ token: 'candidate-token' });
        expect(context.candidateApi.createRtcToken).toHaveBeenCalledOnce();
        pending.resolve(true);
        await expect(loggingIn).resolves.toBe(true);
        expect(context.api.session).toBe(context.nextSession.voiceml);
        expect(context.storage.save).toHaveBeenCalledWith(context.nextSession);
        expect(context.connectEventStream).toHaveBeenCalledWith(context.nextSession.voiceml);
        expect(context.sdk.completeLogin).toHaveBeenCalledWith({ skipStart: true });
        expect(context.candidateApi.logout).not.toHaveBeenCalled();
    });

    it('leaves the previous session untouched when candidate registration fails', async () => {
        const context = makeContext();
        const previousConfiguration = context.softphone.configuration;
        context.softphone.start.mockImplementation(async () => {
            context.softphone.configuration = context.nextSession.softphone;
            throw new Error('registration refused');
        });
        await expect(commitAgentLogin(context)).rejects.toThrow('registration refused');
        expect(context.softphone.configuration).toBe(previousConfiguration);
        expect(context.api.setSession).not.toHaveBeenCalled();
        expect(context.storage.save).not.toHaveBeenCalled();
        expect(context.connectEventStream).not.toHaveBeenCalled();
        expect(context.softphone.stop).not.toHaveBeenCalled();
        expect(context.candidateApi.logout).not.toHaveBeenCalled();
    });

    it('rejects an unregistered candidate without committing it', async () => {
        const context = makeContext();
        context.softphone.ready = false;
        await expect(commitAgentLogin(context)).rejects.toThrow('Candidate VoiceML Device is not registered');
        expect(context.softphone.stop).toHaveBeenCalledOnce();
        expect(context.api.setSession).not.toHaveBeenCalled();
        expect(context.storage.save).not.toHaveBeenCalled();
        expect(context.connectEventStream).not.toHaveBeenCalled();
    });

    it('rolls back the Device, API, storage, agent and stream when commit fails', async () => {
        const context = makeContext();
        const previousAgent = context.sdk.agent;
        context.storage.save.mockImplementation(() => { throw new Error('storage full'); });
        await expect(commitAgentLogin(context)).rejects.toThrow('storage full');
        expect(context.softphone.stop).toHaveBeenCalledOnce();
        expect(context.api.session).toBeNull();
        expect(context.softphone.configuration).toEqual({ identity: 'old-agent' });
        expect(context.sdk.agent).toBe(previousAgent);
        expect(context.storage.clear).toHaveBeenCalledOnce();
        expect(context.connectEventStream).toHaveBeenLastCalledWith(null);
        expect(context.candidateApi.logout).not.toHaveBeenCalled();
    });

    it('cleans up the candidate without committing or overwriting a newer configuration when start is superseded', async () => {
        const context = makeContext();
        context.softphone.start.mockImplementation(async () => {
            context.softphone.configuration = { identity: 'newest-agent' };
            return false;
        });
        await expect(commitAgentLogin(context)).rejects.toMatchObject({ name: 'SupersededError' });
        expect(context.softphone.configuration).toEqual({ identity: 'newest-agent' });
        expect(context.softphone.stop).not.toHaveBeenCalled();
        expect(context.api.setSession).not.toHaveBeenCalled();
        expect(context.storage.save).not.toHaveBeenCalled();
        expect(context.candidateApi.logout).not.toHaveBeenCalled();
    });

    it('keeps the candidate session if its Device cannot be stopped during rollback', async () => {
        const context = makeContext();
        context.storage.save.mockImplementation(() => { throw new Error('storage full'); });
        context.softphone.stop.mockRejectedValue(new Error('stop failed'));
        await expect(commitAgentLogin(context)).rejects.toMatchObject({
            message: 'storage full',
            rollbackErrors: [expect.objectContaining({ message: 'stop failed' })],
        });
        expect(context.api.session).toBe(context.nextSession.voiceml);
        expect(context.storage.clear).not.toHaveBeenCalled();
        expect(context.connectEventStream).not.toHaveBeenCalled();
        expect(context.candidateApi.logout).not.toHaveBeenCalled();
    });
});
