import { initializeConnector } from '@salesforce/scv-connector-base';
import { commitAgentLogin } from './agent-login.js';
import { ConnectorApi } from './api-client.js';
import { VoiceMLConnector } from './connector.js';
import { VoiceMLEventStream } from './event-stream.js';
import { clearConnectorSession, loadConnectorSession } from './session.js';
import { VoiceMLRtcSoftphone } from './softphone/voiceml-rtc-softphone.js';
import { VoiceMLSdk } from './voiceml-sdk.js';
import { createUtilityBridge } from './utility-bridge.js';

const status = document.getElementById('status');
const standaloneControls = document.getElementById('standalone-controls');
const destination = document.getElementById('destination');
const dialButton = document.getElementById('dial');
const answerButton = document.getElementById('answer');
const muteButton = document.getElementById('mute');
const holdButton = document.getElementById('hold');
let pendingHoldCall = null;
const hangupButton = document.getElementById('hangup');
const logoutButton = document.getElementById('logout');
const isStandalone = window.parent === window;

function setStatus(error) {
    status.textContent = error?.message || String(error);
}

const session = loadConnectorSession();
const api = new ConnectorApi({ session: session?.voiceml });
const softphone = new VoiceMLRtcSoftphone({
    configuration: session?.softphone,
    tokenProvider: () => api.createRtcToken(),
    textMessageHandler: (message) => api.rtcInboundMessage(message),
});
// A standalone tab has no Salesforce channel to publish to. Keep adapter events
// local there instead of letting the SDK throw on every publish.
const sdk = new VoiceMLSdk({
    api,
    softphone,
    clearSession: () => clearConnectorSession(),
    ...(isStandalone ? { publish: () => {}, publishFailure: ({ error }) => setStatus(error) } : {}),
});
const connector = new VoiceMLConnector(sdk);
createUtilityBridge({ sdk, softphone });
let eventStream = null;
let loginPending = false;
initializeConnector(connector);

function connectEventStream(voiceml) {
    eventStream?.close();
    eventStream = null;
    if (voiceml?.eventsUrl) {
        eventStream = new VoiceMLEventStream({ url: voiceml.eventsUrl, softphone });
        eventStream.start();
    }
}

connectEventStream(session?.voiceml);

if (isStandalone) {
    // Salesforce drives init() through its channel in an iframe. A standalone tab
    // has no contact center, so SCRT Voice Call records are skipped there.
    loginPending = true;
    sdk.init().catch(setStatus).finally(() => {
        loginPending = false;
        updateControls();
    });
}

function currentCall() {
    return sdk.getActiveCalls().activeCalls[0] || null;
}

function updateControls() {
    const call = currentCall();
    if (softphone.blockedElsewhere && !sdk.ready) {
        standaloneControls.hidden = !isStandalone;
        status.textContent = 'VoiceML is active in another tab or window for this agent. This tab takes over when that one closes or signs out.';
    } else if (isStandalone) {
        standaloneControls.hidden = false;
        if (!sdk.initialized) {
            status.textContent = 'VoiceML connector loaded. Sign in to enable calling.';
        } else if (sdk.ready) {
            status.textContent = 'VoiceML softphone connected.';
        } else {
            status.textContent = 'VoiceML softphone is not registered. Calls are unavailable until it reconnects.';
        }
    } else {
        status.textContent = sdk.ready ? 'VoiceML connected to Salesforce.' : 'VoiceML connector is waiting for sign-in.';
    }
    answerButton.hidden = !call || call.state !== 'ringing' || call.callType.toLowerCase() !== 'inbound';
    for (const button of [muteButton, hangupButton]) {
        button.disabled = !call;
    }
    muteButton.textContent = call?.callInfo.isMuted ? 'Unmute' : 'Mute';
    holdButton.disabled = !call?.callInfo.holdEnabled || pendingHoldCall === call;
    holdButton.textContent = call?.callInfo.isOnHold ? 'Resume' : 'Hold';
    logoutButton.hidden = !api.hasSession;
    logoutButton.disabled = loginPending;
    dialButton.disabled = loginPending || Boolean(call) || !sdk.ready;
}

async function runAction(action) {
    try {
        await action();
    } catch (error) {
        updateControls();
        setStatus(error);
        return;
    }
    updateControls();
}

dialButton.addEventListener('click', () => runAction(async () => {
    await sdk.dial({ phoneNumber: destination.value, type: 'PhoneNumber' });
}));
answerButton.addEventListener('click', () => runAction(async () => {
    await sdk.acceptCall(currentCall());
}));
muteButton.addEventListener('click', () => runAction(async () => {
    const call = currentCall();
    if (call?.callInfo.isMuted) {
        await sdk.unmute(call);
    } else {
        await sdk.mute(call);
    }
}));
holdButton.addEventListener('click', () => runAction(async () => {
    const call = currentCall();
    if (!call?.callInfo.holdEnabled || pendingHoldCall === call) return;
    pendingHoldCall = call;
    updateControls();
    try {
        if (call.callInfo.isOnHold) await sdk.resume(call);
        else await sdk.hold(call);
    } finally {
        if (pendingHoldCall === call) pendingHoldCall = null;
    }
}));
hangupButton.addEventListener('click', () => runAction(async () => {
    await sdk.endCall(currentCall());
}));
logoutButton.addEventListener('click', () => runAction(async () => {
    await sdk.logout();
}));
for (const eventName of ['incoming', 'connected', 'ended', 'error', 'unregistered', 'registered', 'blocked']) {
    softphone.on(eventName, (event) => {
        if (eventName === 'error' && event.error?.message) {
            status.textContent = event.error.message;
        }
        updateControls();
    });
}

const channel = new BroadcastChannel('voiceml-salesforce');
channel.addEventListener('message', async (event) => {
    if (event.data?.type !== 'LOGIN_COMPLETE') {
        return;
    }
    const { requestId } = event.data;
    if (loginPending) {
        const error = new Error('Another agent login is already in progress; try again when it finishes');
        setStatus(error);
        sdk.loginFailed(error);
        channel.postMessage({ type: 'LOGIN_RESULT', requestId, success: false, error: error.message });
        return;
    }
    loginPending = true;
    updateControls();
    try {
        await commitAgentLogin({
            nextSession: event.data.session,
            api,
            softphone,
            sdk,
            connectEventStream,
        });
        channel.postMessage({ type: 'LOGIN_RESULT', requestId, success: true });
    } catch (error) {
        if (error.name !== 'SupersededError') {
            setStatus(error);
            sdk.loginFailed(error);
        }
        channel.postMessage({
            type: 'LOGIN_RESULT',
            requestId,
            success: false,
            error: error?.message || String(error),
        });
    } finally {
        loginPending = false;
        updateControls();
    }
});

updateControls();
