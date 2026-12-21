// Same-origin control channel for the Salesforce console utility. The utility
// never creates another Device or sees credentials: it asks the connector page
// that already owns the registered Device to run commands and report state.
export function createUtilityBridge({ sdk, softphone, channel = globalThis.BroadcastChannel ? new BroadcastChannel('voiceml-utility') : null }) {
    if (!channel) {
        return { close() {} };
    }
    const calls = () => sdk.getActiveCalls().activeCalls;
    const findCall = (callId) => calls().find((call) => call.callId === callId) || null;
    let mediaPort = null;
    if (typeof globalThis.SharedWorker === 'function') {
        try {
            const worker = new SharedWorker('/utility-media-relay.js', { name: 'voiceml-utility-media' });
            mediaPort = worker.port;
            mediaPort.start();
        } catch {
            mediaPort = null;
        }
    }
    const relay = (payload, transfer = []) => {
        try {
            mediaPort?.postMessage({ type: 'relay', payload, transfer });
        } catch {
            // Video relay is optional; the call controls still work without it.
        }
    };
    const relayVideo = (call) => {
        if (!mediaPort || !call) return;
        const media = sdk.getMedia(call);
        const localTrack = media.localVideo?.getVideoTracks?.()[0]?.clone?.() || null;
        const remoteTrack = media.remoteVideo?.getVideoTracks?.()[0]?.clone?.() || null;
        const transfer = [localTrack, remoteTrack].filter(Boolean);
        relay({ type: 'video-tracks', callId: call.callId, localTrack, remoteTrack }, transfer);
    };
    const stopVideoRelay = () => relay({ type: 'video-stop' });
    softphone.on?.('ended', stopVideoRelay);
    softphone.on?.('hardware-hangup', stopVideoRelay);
    const activeCall = () => calls().find((call) => call.state === 'connected' && !call.callInfo.isOnHold) || calls()[0] || null;
    const publicCall = (call) => ({
        callId: call.callId,
        callType: call.callType,
        phoneNumber: call.phoneNumber,
        state: call.state,
        isMuted: Boolean(call.callInfo?.isMuted),
        isOnHold: Boolean(call.callInfo?.isOnHold),
        holdEnabled: Boolean(call.callInfo?.holdEnabled),
        conferenceEnabled: Boolean(call.callInfo?.conferenceEnabled),
    });
    const actions = {
        async state() {
            if (calls().length === 0) {
                stopVideoRelay();
            }
            const capabilities = await sdk.getRtcCapabilities();
            return {
                ready: Boolean(sdk.ready),
                capabilities,
                calls: calls().map(publicCall),
            };
        },
        diagnostics: () => sdk.getAudioDiagnostics({ testInput: false, testOutput: false }),
        'test-microphone': (args) => sdk.testMicrophone({ durationMs: args?.durationMs }),
        'test-output': (args) => sdk.testOutput({ deviceId: args?.deviceId }),
        'hold-call': (args) => {
            const call = findCall(args?.callId);
            if (!call) throw new Error('Call not found');
            return sdk.hold(call);
        },
        'resume-call': (args) => {
            const call = findCall(args?.callId);
            if (!call) throw new Error('Call not found');
            return sdk.resume(call);
        },
        swap: (args) => {
            const target = findCall(args?.callId);
            if (!target) throw new Error('Call not found');
            const other = calls().find((call) => call.callId !== target.callId && call.state === 'connected') || target;
            return sdk.swap(other, target);
        },
        'dial-additional': (args) => sdk.dial({ phoneNumber: args?.destination, type: 'PhoneNumber' }),
        consult: (args) => {
            const original = findCall(args?.callId) || activeCall();
            if (!original) throw new Error('No active call to consult');
            return sdk.consult(original, { phoneNumber: args?.destination });
        },
        'cancel-consult': async (args) => {
            const call = findCall(args?.callId) || calls().find((item) => item.callType === 'Consult');
            if (!call) throw new Error('Consultation call not found');
            return sdk.cancelConsult(call);
        },
        'start-video': async (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call for video');
            const result = await sdk.startVideo(call);
            if (result?.status === 'supported') {
                relayVideo(call);
            }
            return result;
        },
        'stop-video': async (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call for video');
            const result = await sdk.stopVideo(call);
            stopVideoRelay();
            return result;
        },
        transfer: (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call to transfer');
            return sdk.transferCall(call, args?.destination, { blind: args?.blind !== false });
        },
        conference: (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call for conference');
            return sdk.startConference(call);
        },
        'add-participant': (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call for conference');
            return sdk.addConferenceParticipant(call, args?.destination, { muted: args?.muted === true });
        },
        'update-participant': (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call for conference');
            return sdk.updateConferenceParticipant(call, args?.participantCallSid, {
                hold: args?.hold, muted: args?.muted,
            });
        },
        'remove-participant': (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call for conference');
            return sdk.removeConferenceParticipant(call, args?.participantCallSid);
        },
        supervise: (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call to supervise');
            return sdk.superviseCall(call, {
                mode: args?.mode, supervisorIdentity: args?.supervisorIdentity,
            });
        },
        'send-text': (args) => softphone.sendText(args?.to, args?.text, args?.id ? { id: args.id } : {}),
        'mark-read': (args) => softphone.markTextRead(args),
        media: (args) => {
            const call = findCall(args?.callId) || activeCall();
            if (!call) throw new Error('No active call');
            const media = sdk.getMedia(call);
            return { callId: call.callId, videoTracks: media.videoTracks };
        },
    };
    const listener = async (event) => {
        const message = event.data;
        if (message?.type !== 'UTILITY_REQUEST' || !message.requestId || typeof message.action !== 'string') {
            return;
        }
        const action = actions[message.action];
        const response = { type: 'UTILITY_RESPONSE', requestId: message.requestId, ok: true };
        try {
            if (!action) {
                throw new Error('Unknown utility action');
            }
            response.result = await action(message.args || {});
        } catch (error) {
            response.ok = false;
            response.error = error?.message || 'Utility action failed';
            response.code = error?.code || null;
        }
        channel.postMessage(response);
    };
    channel.addEventListener('message', listener);
    return {
        close() {
            stopVideoRelay();
            channel.removeEventListener('message', listener);
            channel.close?.();
            mediaPort?.close?.();
        },
    };
}
