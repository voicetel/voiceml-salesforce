import { ConnectorApi } from './api-client.js';
import { clearConnectorSession, loadConnectorSession, saveConnectorSession } from './session.js';

function supersededError() {
    const error = new Error('Agent sign-in was superseded by a newer operation');
    error.name = 'SupersededError';
    return error;
}

// Coordinates a browser login as one transaction. A replacement login is
// rejected while any connector session/Device/call exists; this preserves call
// ownership and the old callback stream. A first login is not committed to the
// shared API, storage or event stream until its candidate Device registers.
export async function commitAgentLogin({
    nextSession,
    api,
    softphone,
    sdk,
    connectEventStream,
    candidateApiFactory = (session) => new ConnectorApi({ session }),
    storage = {
        load: loadConnectorSession,
        save: saveConnectorSession,
        clear: clearConnectorSession,
    },
}) {
    if (!nextSession?.voiceml?.sessionToken || !nextSession?.voiceml?.csrfToken || !nextSession?.softphone?.identity) {
        throw new Error('The agent login session is incomplete');
    }
    const candidateApi = candidateApiFactory(nextSession.voiceml);
    // LOGIN_COMPLETE is broadcast: another tab may have committed this same
    // server session. Never revoke it from this tab; it expires normally.

    const previousBrowserSession = storage.load();
    if (api.hasSession || previousBrowserSession || softphone.startPending || softphone.device || softphone.sessions.size > 0
        || sdk.getActiveCalls().activeCalls.length > 0) {
        throw new Error('Log out of the current agent session before signing in again');
    }

    const previous = {
        apiSession: api.session,
        browserSession: previousBrowserSession,
        configuration: softphone.configuration,
        agent: sdk.agent,
        agentStatus: sdk.agentStatus,
    };
    let started = false;
    let commitAttempted = false;
    try {
        const startedResult = await softphone.start(nextSession.softphone, {
            tokenProvider: () => candidateApi.createRtcToken(),
            deferActivation: true,
        });
        if (startedResult === false) {
            throw supersededError();
        }
        started = true;
        const registered = typeof softphone.registered === 'boolean' ? softphone.registered : softphone.ready;
        if (!registered) {
            throw new Error('Candidate VoiceML Device is not registered');
        }
        commitAttempted = true;
        api.setSession(nextSession.voiceml);
        storage.save(nextSession);
        connectEventStream(nextSession.voiceml);
        const completed = await sdk.completeLogin({ skipStart: true });
        if (completed !== true) {
            throw new Error('The agent session could not be initialized');
        }
        return true;
    } catch (error) {
        const rollbackErrors = [];
        const attempt = async (callback) => {
            try {
                await callback();
                return true;
            } catch (rollbackError) {
                rollbackErrors.push(rollbackError);
                return false;
            }
        };
        if (started) {
            const stopped = await attempt(() => softphone.stop());
            if (stopped && commitAttempted) {
                await attempt(() => api.setSession(previous.apiSession));
                await attempt(() => { softphone.configuration = previous.configuration; });
                await attempt(() => { sdk.agent = previous.agent; });
                await attempt(() => { sdk.agentStatus = previous.agentStatus; });
                await attempt(() => {
                    if (previous.browserSession) {
                        storage.save(previous.browserSession);
                    } else {
                        storage.clear();
                    }
                });
                await attempt(() => connectEventStream(previous.apiSession));
            } else if (stopped) {
                softphone.configuration = previous.configuration;
            }
            // If stop fails after commit, leave the candidate session in place
            // rather than pairing a live Device with the previous credentials.
        } else if (error.name !== 'SupersededError') {
            softphone.configuration = previous.configuration;
        }
        if (rollbackErrors.length > 0) {
            error.rollbackErrors = rollbackErrors;
        }
        throw error;
    }
}
