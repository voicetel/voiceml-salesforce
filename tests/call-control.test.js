import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { CallControlService } from '../server/call-control.js';
import { SessionStore, VENDOR_CALL_KEY } from '../server/session-store.js';
import { appConfig, CALLER_ID, sessionCredentials, testState } from './helpers.js';

const AGENT_CALL = 'CA11111111111111111111111111111111';
const CUSTOMER_CALL = 'CA22222222222222222222222222222222';
const CONFERENCE_SID = 'CF000000000000000000000000000001';

function fakeClient() {
    return {
        getCall: vi.fn(async (_session, sid) => {
            if (sid === AGENT_CALL) return { sid: AGENT_CALL, status: 'in-progress' };
            if (sid === CUSTOMER_CALL) return { sid: CUSTOMER_CALL, status: 'in-progress' };
            throw new Error('unknown call');
        }),
        listCalls: vi.fn(async () => ({ calls: [{ sid: CUSTOMER_CALL, status: 'in-progress' }] })),
        updateCall: vi.fn(async () => ({ sid: AGENT_CALL })),
        listConferences: vi.fn(async () => ({ conferences: [{ sid: CONFERENCE_SID, status: 'in-progress' }] })),
        createParticipant: vi.fn(async () => ({ sid: 'CA33333333333333333333333333333333' })),
        updateParticipant: vi.fn(async () => ({ sid: 'CA33333333333333333333333333333333' })),
        removeParticipant: vi.fn(async () => ({})),
    };
}

function controlConfig(overrides = {}) {
    return appConfig(overrides);
}

describe('application-level transfer and conference', () => {
    it('validates destinations and rejects unknown targets', async () => {
        const service = new CallControlService({ voicemlClient: fakeClient(), config: controlConfig() });
        expect(service.validateTarget('+18025550100', { accountSid: 'AC11111111111111111111111111111111' })).toEqual({ kind: 'number', number: '+18025550100' });
        expect(service.validateTarget('client:agent1', { accountSid: 'AC11111111111111111111111111111111' })).toEqual({ kind: 'client', identity: 'agent1' });
        expect(() => service.validateTarget('not-a-number', {})).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_DESTINATION' }));
        expect(() => service.validateTarget('client:missing', {})).toThrow(expect.objectContaining({ status: 403, code: 'IDENTITY_NOT_ALLOWED' }));
    });

    it('redirects the customer leg for a blind transfer and escapes TwiML', async () => {
        const client = fakeClient();
        const service = new CallControlService({ voicemlClient: client, config: controlConfig() });
        const result = await service.transfer({ accountSid: 'AC11111111111111111111111111111111' }, {
            agentCallSid: AGENT_CALL,
            to: '+18025550100',
            callerId: CALLER_ID,
        });
        expect(result).toMatchObject({ transferred: true, customerCallSid: CUSTOMER_CALL, agentCallSid: AGENT_CALL });
        expect(client.updateCall).toHaveBeenCalledWith(expect.anything(), CUSTOMER_CALL, {
            Twiml: `<Response><Dial callerId="${CALLER_ID}"><Number>+18025550100</Number></Dial></Response>`,
        });
        expect(client.updateCall).toHaveBeenCalledWith(expect.anything(), AGENT_CALL, { Status: 'completed' });
    });

    it('uses an inbound parent leg as the customer leg and redirects client targets', async () => {
        const client = fakeClient();
        client.getCall.mockImplementation(async (_session, sid) => sid === AGENT_CALL
            ? { sid: AGENT_CALL, ParentCallSid: CUSTOMER_CALL }
            : { sid: CUSTOMER_CALL });
        const service = new CallControlService({ voicemlClient: client, config: controlConfig() });
        await service.transfer({ accountSid: 'AC11111111111111111111111111111111' }, {
            agentCallSid: AGENT_CALL,
            to: 'client:agent1',
        });
        expect(client.listCalls).not.toHaveBeenCalled();
        expect(client.updateCall).toHaveBeenCalledWith(expect.anything(), CUSTOMER_CALL, {
            Twiml: '<Response><Dial><Client>agent1</Client></Dial></Response>',
        });
    });

    it('creates a deterministic conference, adds participants and controls them', async () => {
        const client = fakeClient();
        const service = new CallControlService({ voicemlClient: client, config: controlConfig() });
        const session = { accountSid: 'AC11111111111111111111111111111111' };
        const conference = await service.conference(session, { agentCallSid: AGENT_CALL, vendorCallKey: 'scv-1' });
        expect(conference.conferenceName).toMatch(/^vml-[0-9a-f]{24}$/);
        expect(conference.conferenceSid).toBe(CONFERENCE_SID);
        expect(client.updateCall).toHaveBeenCalledTimes(2);
        expect(client.updateCall.mock.calls[0][2].Twiml).toContain(conference.conferenceName);
        await service.addParticipant(session, { conferenceId: conference.conferenceName, to: '+18025550101', from: CALLER_ID });
        expect(client.createParticipant).toHaveBeenCalledWith(expect.anything(), CONFERENCE_SID, {
            To: '+18025550101', From: CALLER_ID, Beep: 'false',
        });
        // Participant hold passes through (verified with a started,
        // two-participant conference on 2027-01-02; the platform refuses it
        // only while the conference has a single participant — see P5 in
        // docs/transfer-conference-design.md).
        await service.updateParticipant(session, { conferenceId: CONFERENCE_SID, callSid: 'CA33333333333333333333333333333333', hold: true, muted: true });
        expect(client.updateParticipant).toHaveBeenCalledWith(expect.anything(), CONFERENCE_SID, 'CA33333333333333333333333333333333', { Hold: 'true', Muted: 'true' });
        await service.removeParticipant(session, { conferenceId: CONFERENCE_SID, callSid: 'CA33333333333333333333333333333333' });
        expect(client.removeParticipant).toHaveBeenCalledOnce();
        const supervised = await service.supervise(session, { conferenceId: CONFERENCE_SID, mode: 'listen', supervisorIdentity: 'agent1', from: CALLER_ID });
        expect(supervised).toMatchObject({ mode: 'listen', supervisorIdentity: 'agent1' });
        expect(client.createParticipant).toHaveBeenLastCalledWith(expect.anything(), CONFERENCE_SID, expect.objectContaining({ To: 'client:agent1', Muted: 'true' }));
    });

    it('returns a conflict when the counterpart leg cannot be found', async () => {
        const client = fakeClient();
        client.listCalls.mockResolvedValue({ calls: [] });
        const service = new CallControlService({ voicemlClient: client, config: controlConfig() });
        await expect(service.transfer({ accountSid: 'AC11111111111111111111111111111111' }, { agentCallSid: AGENT_CALL, to: '+18025550100' }))
            .rejects.toMatchObject({ status: 409, code: 'CALL_LEG_NOT_FOUND' });
        expect(client.updateCall).not.toHaveBeenCalled();
    });

    it('propagates the platform refusal when hold hits an unstarted conference', async () => {
        // Twilio-parity behavior (callBroadcast#928): a single-participant
        // conference is not started and the platform refuses participant Hold
        // with 400 "Participant is not in the conference". The service must
        // forward the hold and let that error through untouched, so the HTTP
        // layer can surface it instead of masking it as a connector failure.
        const client = fakeClient();
        client.updateParticipant.mockRejectedValue(Object.assign(new Error('Participant is not in the conference'), {
            status: 400, code: 400, body: { message: 'Participant is not in the conference', code: 400 },
        }));
        const service = new CallControlService({ voicemlClient: client, config: controlConfig() });
        await expect(service.updateParticipant({ accountSid: 'AC11111111111111111111111111111111' }, {
            conferenceId: CONFERENCE_SID, callSid: 'CA33333333333333333333333333333333', hold: true,
        })).rejects.toMatchObject({ status: 400, message: 'Participant is not in the conference', code: 400 });
        expect(client.updateParticipant).toHaveBeenCalledWith(expect.anything(), CONFERENCE_SID, 'CA33333333333333333333333333333333', { Hold: 'true' });
    });
});

describe('call control HTTP routes', () => {
    let state;
    let sessionStore;
    let session;
    let server;
    let baseUrl;
    let client;

    beforeEach(async () => {
        state = await testState();
        sessionStore = new SessionStore({ state });
        session = await sessionStore.create(sessionCredentials());
        const stored = await sessionStore.getByToken(session.sessionToken);
        await sessionStore.own(stored, VENDOR_CALL_KEY, 'scv-1');
        client = fakeClient();
        const app = createApp({
            config: controlConfig(),
            state,
            sessionStore,
            voicemlClient: client,
            scvClient: {},
            fetchImpl: vi.fn(),
        });
        server = await new Promise((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await state.close();
    });

    const request = (path, options = {}) => fetch(`${baseUrl}${path}`, {
        ...options,
        headers: {
            Authorization: `Bearer ${session.sessionToken}`,
            'X-CSRF-Token': session.csrfToken,
            'Content-Type': 'application/json',
            ...options.headers,
        },
    });

    it('requires registered call ownership, then allows transfer and conference routes', async () => {
        const unregistered = await request(`/api/voiceml/calls/${AGENT_CALL}/transfer`, { method: 'POST', body: JSON.stringify({ to: '+18025550100', vendorCallKey: 'scv-1' }) });
        expect(unregistered.status).toBe(404);
        const registered = await request(`/api/voiceml/calls/${AGENT_CALL}/register`, { method: 'POST', body: JSON.stringify({ vendorCallKey: 'scv-1' }) });
        expect(registered.status).toBe(200);
        const transfer = await request(`/api/voiceml/calls/${AGENT_CALL}/transfer`, { method: 'POST', body: JSON.stringify({ to: '+18025550100', vendorCallKey: 'scv-1' }) });
        expect(transfer.status).toBe(200);
        expect(await transfer.json()).toMatchObject({ transferred: true });

        const conference = await request(`/api/voiceml/calls/${AGENT_CALL}/conference`, { method: 'POST', body: JSON.stringify({ vendorCallKey: 'scv-1' }) });
        expect(conference.status).toBe(200);
        const conf = await conference.json();
        const participant = await request(`/api/voiceml/conferences/${encodeURIComponent(conf.conferenceName)}/participants`, {
            method: 'POST', body: JSON.stringify({ to: '+18025550101' }),
        });
        expect(participant.status).toBe(201);
        const foreign = await request('/api/voiceml/conferences/CF99999999999999999999999999999999/participants', {
            method: 'POST', body: JSON.stringify({ to: '+18025550101' }),
        });
        expect(foreign.status).toBe(404);
    });

    it('returns the platform refusal body when participant hold fails', async () => {
        // The single-participant conference 400 (callBroadcast#928 parity
        // behavior) must reach the API caller with its status, message and
        // upstream body, not as a generic 500.
        client.updateParticipant.mockRejectedValue(Object.assign(new Error('Participant is not in the conference'), {
            status: 400, code: 400, body: { message: 'Participant is not in the conference', code: 400 },
        }));
        const registered = await request(`/api/voiceml/calls/${AGENT_CALL}/register`, { method: 'POST', body: JSON.stringify({ vendorCallKey: 'scv-1' }) });
        expect(registered.status).toBe(200);
        const conference = await request(`/api/voiceml/calls/${AGENT_CALL}/conference`, { method: 'POST', body: JSON.stringify({ vendorCallKey: 'scv-1' }) });
        expect(conference.status).toBe(200);
        const conf = await conference.json();
        const hold = await request(`/api/voiceml/conferences/${encodeURIComponent(conf.conferenceName)}/participants/CA33333333333333333333333333333333`, {
            method: 'POST', body: JSON.stringify({ hold: true }),
        });
        expect(hold.status).toBe(400);
        expect(await hold.json()).toEqual({
            message: 'Participant is not in the conference',
            code: 400,
            details: { message: 'Participant is not in the conference', code: 400 },
        });
    });
});
