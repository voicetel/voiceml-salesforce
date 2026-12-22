import { commitAgentLogin } from './agent-login.js';
import { ConnectorApi } from './api-client.js';
import { VoiceMLEventStream } from './event-stream.js';
import { VoiceMLRtcSoftphone } from './softphone/voiceml-rtc-softphone.js';
import { VoiceMLSdk } from './voiceml-sdk.js';
import { waitForLoginResult } from './login-result.js';

const form = document.getElementById('login-form');
const errorElement = document.getElementById('login-error');
const submit = form.querySelector('button[type="submit"]');
const api = new ConnectorApi();
const LOGIN_ERROR_MESSAGE = 'Unable to connect. Check your details and try again.';

function clearPasswordFields() {
    form.elements.apiKey.value = '';
    form.elements.agentAccessKey.value = '';
}

function finishLogin(voiceml) {
    document.getElementById('webhook-url').value = voiceml.webhookUrl;
    document.getElementById('callback-details').hidden = false;
    clearPasswordFields();
    submit.textContent = 'Connected';
}

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorElement.textContent = '';
    submit.disabled = true;
    submit.textContent = 'Connecting…';
    const values = Object.fromEntries(new FormData(form).entries());
    let channel = null;
    try {
        const voiceml = await api.createSession({
            accountSid: values.accountSid.trim(),
            ...(values.apiKey?.trim() ? { apiKey: values.apiKey } : {}),
            baseUrl: values.baseUrl.trim().replace(/\/$/, ''),
            identity: values.identity.trim(),
            agentAccessKey: values.agentAccessKey,
        });
        const session = {
            voiceml,
            softphone: {
                identity: voiceml.identity,
                callerId: values.callerId.trim(),
            },
        };

        if (window.parent === window) {
            // A standalone login registers its candidate in this page before any
            // redirect. Storage/API/SSE are committed by the transaction only
            // after registration succeeds; failure leaves the login form here.
            const softphone = new VoiceMLRtcSoftphone({
                tokenProvider: () => api.createRtcToken(),
                textMessageHandler: (message) => api.rtcInboundMessage(message),
            });
            const sdk = new VoiceMLSdk({
                api,
                softphone,
                publish: () => {},
                publishFailure: () => {},
            });
            let eventStream = null;
            const connectEventStream = (current) => {
                eventStream?.close();
                eventStream = null;
                if (current?.eventsUrl) {
                    eventStream = new VoiceMLEventStream({ url: current.eventsUrl, softphone });
                    eventStream.start();
                }
            };
            await commitAgentLogin({
                nextSession: session,
                api,
                softphone,
                sdk,
                connectEventStream,
            });
            finishLogin(voiceml);
            window.location.assign('./');
            return;
        }

        // Salesforce hosts the login in an iframe. The connector runtime commits
        // the session and answers with an acknowledgement; this page never saves
        // or reports success before that answer.
        channel = new BroadcastChannel('voiceml-salesforce');
        const requestId = crypto.randomUUID();
        const resultPromise = waitForLoginResult(channel, requestId);
        channel.postMessage({ type: 'LOGIN_COMPLETE', session, requestId });
        const result = await resultPromise;
        if (!result.success) {
            throw new Error(result.error || 'The connector could not register this agent');
        }
        finishLogin(voiceml);
        channel.close();
    } catch {
        channel?.close();
        clearPasswordFields();
        values.apiKey = '';
        values.agentAccessKey = '';
        errorElement.textContent = LOGIN_ERROR_MESSAGE;
        submit.disabled = false;
        submit.textContent = 'Connect';
    }
});
