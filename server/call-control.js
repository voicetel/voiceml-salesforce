import { createHash } from 'node:crypto';
import { HttpError } from './http.js';

const E164 = /^\+[1-9]\d{1,14}$/;

function xml(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;');
}

function targetForm(target) {
    return target.kind === 'client' ? `client:${target.identity}` : target.number;
}

// Application-level blind transfer, conference and participant control over
// Twilio-compatible VoiceML REST/TwiML. Kept behind explicit deployment flags
// until the provider prerequisites in docs/transfer-conference-design.md pass
// against a live account.
export class CallControlService {
    constructor({ voicemlClient, config, logger = console } = {}) {
        this.voicemlClient = voicemlClient;
        this.config = config;
        this.logger = logger;
        this.enabled = {
            transfer: Boolean(config.voicemlTransferEnabled),
            conference: Boolean(config.voicemlConferenceEnabled),
            supervisor: Boolean(config.voicemlSupervisorEnabled),
        };
    }

    require(feature) {
        if (!this.enabled[feature]) {
            throw new HttpError(503, `${feature} call control is disabled until live VoiceML validation`, { code: 'CALL_CONTROL_DISABLED' });
        }
    }

    validateTarget(value, session = null) {
        if (typeof value !== 'string' || !value.trim()) {
            throw new HttpError(400, 'A transfer destination is required', { code: 'INVALID_DESTINATION' });
        }
        const trimmed = value.trim();
        if (E164.test(trimmed)) {
            return { kind: 'number', number: trimmed };
        }
        const identity = trimmed.startsWith('client:') ? trimmed.slice('client:'.length) : null;
        if (identity && /^[A-Za-z0-9_]{1,121}$/.test(identity)) {
            const agent = this.config.voicemlAgents?.get?.(identity);
            if (!agent) {
                throw new HttpError(403, 'The transfer identity is not configured for this deployment', { code: 'IDENTITY_NOT_ALLOWED' });
            }
            if (session?.accountSid && agent.accountSid && session.accountSid.toLowerCase() !== agent.accountSid.toLowerCase()) {
                throw new HttpError(400, 'The transfer target is on a different VoiceML account', { code: 'ACCOUNT_MISMATCH' });
            }
            return { kind: 'client', identity };
        }
        throw new HttpError(400, 'Destination must be an E.164 number or client:<identity>', { code: 'INVALID_DESTINATION' });
    }

    #callerId(callerId) {
        if (callerId === undefined || callerId === null || callerId === '') return null;
        if (typeof callerId !== 'string' || !E164.test(callerId)) {
            throw new HttpError(400, 'callerId must be an E.164 number', { code: 'INVALID_CALLER_ID' });
        }
        return callerId;
    }

    #transferTwiml(target, callerId) {
        const caller = callerId ? ` callerId="${xml(callerId)}"` : '';
        const destination = target.kind === 'client'
            ? `<Client>${xml(target.identity)}</Client>`
            : `<Number>${xml(target.number)}</Number>`;
        return `<Response><Dial${caller}>${destination}</Dial></Response>`;
    }

    #conferenceTwiml(name) {
        return `<Response><Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="true" beep="false">${xml(name)}</Conference></Dial></Response>`;
    }

    async #counterpart(session, agentCallSid) {
        const agent = await this.voicemlClient.getCall(session, agentCallSid);
        if (agent?.ParentCallSid) {
            const customer = await this.voicemlClient.getCall(session, agent.ParentCallSid);
            return { agent, customer };
        }
        const list = await this.voicemlClient.listCalls(session, { ParentCallSid: agentCallSid, PageSize: 20 });
        const customer = (list?.calls || []).find((call) => call.sid && call.sid !== agentCallSid
            && !['completed', 'canceled'].includes(String(call.status || '').toLowerCase()));
        if (!customer) {
            throw new HttpError(409, 'Could not find the customer leg for this call', { code: 'CALL_LEG_NOT_FOUND' });
        }
        return { agent, customer };
    }

    conferenceName(vendorCallKey) {
        if (typeof vendorCallKey !== 'string' || !vendorCallKey) {
            throw new HttpError(400, 'vendorCallKey is required', { code: 'INVALID_PARAMETER' });
        }
        return `vml-${createHash('sha256').update(vendorCallKey).digest('hex').slice(0, 24)}`;
    }

    async transfer(session, { agentCallSid, to, callerId }) {
        this.require('transfer');
        const target = this.validateTarget(to, session);
        const caller = this.#callerId(callerId);
        const { agent, customer } = await this.#counterpart(session, agentCallSid);
        const twiml = this.#transferTwiml(target, caller);
        await this.voicemlClient.updateCall(session, customer.sid, { Twiml: twiml });
        let agentHangupPending = false;
        if (agent.sid !== customer.sid) {
            try {
                await this.voicemlClient.updateCall(session, agent.sid, { Status: 'completed' });
            } catch (error) {
                agentHangupPending = true;
                this.logger.error?.(`Transfer redirected the customer leg but could not complete the agent leg: ${error.message}`);
            }
        }
        return {
            transferred: true,
            target: target.kind === 'client' ? `client:${target.identity}` : target.number,
            customerCallSid: customer.sid,
            agentCallSid: agent.sid,
            agentHangupPending,
        };
    }

    async conference(session, { agentCallSid, vendorCallKey }) {
        this.require('conference');
        const name = this.conferenceName(vendorCallKey);
        const { agent, customer } = await this.#counterpart(session, agentCallSid);
        const twiml = this.#conferenceTwiml(name);
        await this.voicemlClient.updateCall(session, customer.sid, { Twiml: twiml });
        if (agent.sid !== customer.sid) {
            await this.voicemlClient.updateCall(session, agent.sid, { Twiml: twiml });
        }
        let conferenceSid = null;
        try {
            const found = await this.voicemlClient.listConferences(session, { FriendlyName: name });
            conferenceSid = (found?.conferences || []).find((item) => String(item.status || '').toLowerCase() !== 'completed')?.sid || null;
        } catch {
            // The conference may be created asynchronously; callers can use the name.
        }
        return { conferenceName: name, conferenceSid, customerCallSid: customer.sid, agentCallSid: agent.sid };
    }

    async #resolveConference(session, conferenceId) {
        if (typeof conferenceId !== 'string' || !conferenceId) {
            throw new HttpError(400, 'conferenceId is required', { code: 'INVALID_PARAMETER' });
        }
        if (/^CF[0-9a-fA-F]{32}$/.test(conferenceId)) return conferenceId;
        const found = await this.voicemlClient.listConferences(session, { FriendlyName: conferenceId });
        const sid = (found?.conferences || []).find((item) => String(item.status || '').toLowerCase() !== 'completed')?.sid;
        if (!sid) {
            throw new HttpError(404, 'Conference not found', { code: 'CONFERENCE_NOT_FOUND' });
        }
        return sid;
    }

    async addParticipant(session, { conferenceId, to, from, muted = false }) {
        this.require('conference');
        const target = this.validateTarget(to, session);
        const caller = this.#callerId(from);
        const conferenceSid = await this.#resolveConference(session, conferenceId);
        const result = await this.voicemlClient.createParticipant(session, conferenceSid, {
            To: targetForm(target),
            ...(caller ? { From: caller } : {}),
            ...(muted ? { Muted: 'true' } : {}),
            Beep: 'false',
        });
        return { conferenceSid, participant: result, target: targetForm(target) };
    }

    async updateParticipant(session, { conferenceId, callSid, hold, muted }) {
        this.require('conference');
        const form = {};
        if (hold !== undefined) form.Hold = hold ? 'true' : 'false';
        if (muted !== undefined) form.Muted = muted ? 'true' : 'false';
        if (Object.keys(form).length === 0) {
            throw new HttpError(400, 'hold or muted is required', { code: 'INVALID_PARAMETER' });
        }
        const conferenceSid = await this.#resolveConference(session, conferenceId);
        const result = await this.voicemlClient.updateParticipant(session, conferenceSid, callSid, form);
        return { conferenceSid, participant: result };
    }

    async removeParticipant(session, { conferenceId, callSid }) {
        this.require('conference');
        const conferenceSid = await this.#resolveConference(session, conferenceId);
        await this.voicemlClient.removeParticipant(session, conferenceSid, callSid);
        return { conferenceSid, removed: true };
    }

    async supervise(session, { conferenceId, mode, supervisorIdentity, from }) {
        this.require('supervisor');
        this.require('conference');
        if (!['listen', 'barge'].includes(mode)) {
            throw new HttpError(400, 'mode must be listen or barge', { code: 'INVALID_PARAMETER' });
        }
        const target = this.validateTarget(`client:${supervisorIdentity}`, session);
        const caller = this.#callerId(from);
        const conferenceSid = await this.#resolveConference(session, conferenceId);
        const result = await this.voicemlClient.createParticipant(session, conferenceSid, {
            To: targetForm(target),
            ...(caller ? { From: caller } : {}),
            Muted: mode === 'listen' ? 'true' : 'false',
            Beep: 'false',
        });
        return { conferenceSid, mode, supervisorIdentity, participant: result };
    }
}
