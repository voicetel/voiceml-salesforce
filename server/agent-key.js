import { createHash } from 'node:crypto';

function digest(value) {
    return createHash('sha256').update(value || '').digest('hex');
}

// The durable identity of an agent, independent of any browser session.
export function agentKeyFrom(accountSid, identity) {
    return digest(`${String(accountSid || '').toLowerCase()}:${identity || ''}`);
}

export function agentKeyForSession(session) {
    return session?.agentKey || agentKeyFrom(session?.accountSid, session?.identity);
}

export function routeStreamKeyFrom(agentKey) {
    return digest(`route:${agentKey || ''}`);
}

// Changes to any server-side binding require a fresh agent login. The hash is
// stored only in sealed server-side route state and is never sent to browsers.
export function agentBindingHash(agent = {}) {
    return digest(JSON.stringify({
        accountSid: String(agent.accountSid || '').toLowerCase(),
        signingKeySid: String(agent.signingKeySid || '').toLowerCase(),
        signingKeySecret: agent.signingKeySecret || '',
        outgoingApplicationSid: String(agent.outgoingApplicationSid || '').toLowerCase(),
        accessKeySha256: String(agent.accessKeySha256 || '').toLowerCase(),
        sipDomain: String(agent.sipDomain || '').toLowerCase(),
        sipServer: agent.sipServer || '',
        apiKey: agent.apiKey || '',
    }));
}
