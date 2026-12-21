import { createUtilityClient } from './utility-client.js';

const elements = {
    status: document.getElementById('utility-status'),
    error: document.getElementById('utility-error'),
    result: document.getElementById('utility-result'),
    calls: document.getElementById('calls'),
    destination: document.getElementById('destination'),
    refresh: document.getElementById('refresh'),
    diagnose: document.getElementById('diagnose'),
    testMic: document.getElementById('test-mic'),
    testOutput: document.getElementById('test-output'),
    dialAdditional: document.getElementById('dial-additional'),
    consult: document.getElementById('consult'),
    cancelConsult: document.getElementById('cancel-consult'),
    videoStart: document.getElementById('video-start'),
    videoStop: document.getElementById('video-stop'),
    videoStatus: document.getElementById('video-status'),
    callControlStatus: document.getElementById('call-control-status'),
    conferenceParticipant: document.getElementById('conference-participant'),
    transfer: document.getElementById('transfer'),
    startConference: document.getElementById('start-conference'),
    addParticipant: document.getElementById('add-participant'),
    holdParticipant: document.getElementById('hold-participant'),
    removeParticipant: document.getElementById('remove-participant'),
    videoPanel: document.getElementById('video-panel'),
    localVideo: document.getElementById('local-video'),
    remoteVideo: document.getElementById('remote-video'),
};
const client = createUtilityClient();
let state = null;
let activeConferenceId = null;
const mediaWorker = typeof SharedWorker === 'function'
    ? new SharedWorker('/utility-media-relay.js', { name: 'voiceml-utility-media' }) : null;
mediaWorker?.port.start();
const attachedTracks = [];

function clearVideo() {
    for (const track of attachedTracks.splice(0)) {
        track.stop?.();
    }
    for (const element of [elements.localVideo, elements.remoteVideo]) {
        element.srcObject = null;
    }
    elements.videoPanel.hidden = true;
}

function showVideo(tracks) {
    clearVideo();
    if (!mediaWorker) return;
    const hasTrack = Boolean(tracks?.localTrack || tracks?.remoteTrack);
    if (!hasTrack) return;
    if (tracks.localTrack) {
        attachedTracks.push(tracks.localTrack);
        elements.localVideo.srcObject = new MediaStream([tracks.localTrack]);
        elements.localVideo.play?.().catch?.(() => {});
    }
    if (tracks.remoteTrack) {
        attachedTracks.push(tracks.remoteTrack);
        elements.remoteVideo.srcObject = new MediaStream([tracks.remoteTrack]);
        elements.remoteVideo.play?.().catch?.(() => {});
    }
    elements.videoPanel.hidden = false;
}

mediaWorker?.port.addEventListener('message', (event) => {
    const message = event.data;
    if (message?.type === 'video-tracks') {
        showVideo(message);
    } else if (message?.type === 'video-stop') {
        clearVideo();
    }
});

function showError(error) {
    elements.error.textContent = error?.message || String(error || '');
}

function render() {
    const ready = Boolean(state?.ready);
    elements.status.textContent = ready
        ? 'Connected to the VoiceML connector.'
        : 'Waiting for the VoiceML connector to sign in and register.';
    for (const button of [elements.dialAdditional, elements.consult]) {
        button.disabled = !ready || state.calls.filter((call) => call.state === 'connected').length === 0;
    }
    const hasCall = Boolean(state?.calls?.some((call) => call.state === 'connected'));
    elements.cancelConsult.disabled = !hasCall || !state.calls.some((call) => call.callType === 'Consult');
    const videoSupported = state?.capabilities?.meeting?.video?.status === 'supported';
    elements.videoStart.disabled = !hasCall || !videoSupported;
    elements.videoStop.disabled = !hasCall || !videoSupported;
    elements.videoStatus.textContent = videoSupported
        ? 'Camera video can be added to an open call.'
        : state?.capabilities?.meeting?.video?.reason || 'Video is not supported by this browser or transport.';
    const callControl = state?.capabilities?.callControl || {};
    elements.transfer.disabled = !hasCall || !callControl.transfer;
    elements.startConference.disabled = !hasCall || !callControl.conference;
    elements.addParticipant.disabled = !hasCall || !callControl.conference || !activeConferenceId;
    elements.holdParticipant.disabled = !hasCall || !callControl.conference || !activeConferenceId || !elements.conferenceParticipant.value.trim();
    elements.removeParticipant.disabled = !hasCall || !callControl.conference || !activeConferenceId || !elements.conferenceParticipant.value.trim();
    elements.callControlStatus.textContent = !hasCall
        ? 'Connect a call first.'
        : !callControl.transfer && !callControl.conference
            ? 'Transfer and conference are disabled until the provider prerequisites pass live validation.'
            : `${callControl.transfer ? 'Transfer' : ''}${callControl.transfer && callControl.conference ? ' · ' : ''}${callControl.conference ? 'Conference' : ''} enabled${activeConferenceId ? ` · conference ${activeConferenceId}` : ''}.`;
    elements.calls.replaceChildren();
    if (!state?.calls?.length) {
        elements.calls.textContent = 'No active calls.';
        return;
    }
    for (const call of state.calls) {
        const row = document.createElement('div');
        row.className = 'hint';
        row.textContent = `${call.callType} · ${call.phoneNumber || 'unknown'} · ${call.state}${call.isOnHold ? ' (held)' : ''}${call.isMuted ? ' (muted)' : ''}`;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = call.isOnHold ? 'Resume' : 'Hold';
        button.disabled = !call.holdEnabled;
        button.addEventListener('click', () => run(call.isOnHold ? 'resume-call' : 'hold-call', { callId: call.callId }));
        row.append(' ', button);
        if (call.state === 'connected') {
            const swap = document.createElement('button');
            swap.type = 'button';
            swap.textContent = 'Make active';
            swap.addEventListener('click', () => run('swap', { callId: call.callId }));
            row.append(' ', swap);
        }
        elements.calls.append(row);
    }
}

async function refresh() {
    state = await client.request('state');
    render();
}

async function run(action, args = {}) {
    elements.error.textContent = '';
    try {
        const result = await client.request(action, args);
        elements.result.textContent = JSON.stringify(result, null, 2);
        await refresh();
        return result;
    } catch (error) {
        showError(error);
        return null;
    }
}

elements.refresh.addEventListener('click', () => refresh().catch(showError));
elements.diagnose.addEventListener('click', () => run('diagnostics'));
elements.testMic.addEventListener('click', () => run('test-microphone', { durationMs: 1000 }));
elements.testOutput.addEventListener('click', () => run('test-output'));
elements.dialAdditional.addEventListener('click', () => run('dial-additional', { destination: elements.destination.value.trim() }));
elements.consult.addEventListener('click', () => run('consult', { destination: elements.destination.value.trim() }));
elements.cancelConsult.addEventListener('click', () => run('cancel-consult'));
elements.videoStart.addEventListener('click', () => run('start-video'));
elements.videoStop.addEventListener('click', () => run('stop-video'));
elements.transfer.addEventListener('click', () => run('transfer', { destination: elements.destination.value.trim(), blind: true }));
elements.startConference.addEventListener('click', async () => {
    const result = await run('conference');
    activeConferenceId = result?.conferenceSid || result?.conferenceName || null;
    render();
});
elements.addParticipant.addEventListener('click', () => run('add-participant', { destination: elements.destination.value.trim() }));
elements.holdParticipant.addEventListener('click', () => run('update-participant', {
    participantCallSid: elements.conferenceParticipant.value.trim(), hold: true,
}));
elements.removeParticipant.addEventListener('click', () => run('remove-participant', {
    participantCallSid: elements.conferenceParticipant.value.trim(),
}));
elements.conferenceParticipant.addEventListener('input', render);
refresh().catch(showError);
const timer = setInterval(() => { if (!document.hidden) refresh().catch(() => {}); }, 4000);
window.addEventListener('pagehide', () => {
    clearInterval(timer);
    clearVideo();
    client.close();
    mediaWorker?.port.close?.();
});
