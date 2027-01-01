# RTC SDK integration matrix

The connector tracks npm's `latest` tag for `@voicetel.com/voiceml-rtc` and tests the current release in CI. This matrix maps each SDK surface to its Salesforce surface and gate. A capability reported unsupported by the SDK transport or browser stays hidden or returns a typed error; no fallback emulates it.

| RTC SDK surface | Connector wiring | Salesforce / console surface | Gate and status |
| --- | --- | --- | --- |
| `Device`, `Call`, register/reconnect, token refresh, ICE and media recovery | `VoiceMLRtcSoftphone` and `VoiceMLSdk` | Native Service Cloud Voice softphone and call records | Enabled; live audio/network validation remains on the checklist |
| `Call` far-end `REFER` transfer (`reconnecting` / `reconnected`) | `VoiceMLRtcSoftphone` re-syncs provider `CallSid` and `From`; `VoiceMLSdk.handleReconnected()` updates the same `PhoneCall` contact and emits `CALL_UPDATED` | Native connected call view updates in place on the same Voice Call | Automated fake-Call coverage including refusal and direct-extension targets; live REFER verification pending |
| `call.hold()` / `call.isOnHold()` | `softphone.hold()`, `sdk.hold()/resume()`, call-state sync | Native Hold/Resume and `HOLD_TOGGLE`; console utility per-call buttons | Connected calls; live hold-audio verification pending |
| `call.mute()` and mute state | `softphone.mute()`, `sdk.mute()/unmute()` | Native mute controls and `MUTE_TOGGLE` | Enabled |
| `device.capabilities.multiCall`, `connectAdditional()` | `softphone.dial({ additional: true })`, `sdk.dial()` when another connected call exists | Native second outbound call / console utility Add call | Requires SDK capability; unsupported transports keep the busy `486`/capacity behavior |
| `device.capabilities.callWaiting`, `answerWaiting()` | Adapter accepts a waiting call through `answerWaiting()` when another call is active | Native incoming call action when capacity allows a waiting call | Requires SDK capability; otherwise busy `486` |
| `device.capabilities.swap`, `swapCall()` | `softphone.swap()`, `sdk.swap(callToHold, callToResume)` | Native `SWAP_PARTICIPANTS` / `PARTICIPANTS_SWAPPED` and utility Make active | Requires SDK capability; hold state updates from confirmed call-state |
| `device.capabilities.consult` / `cancelConsult`, `device.consult()`, `device.cancelConsult()` | `softphone.consult()/cancelConsult()`, `sdk.consult()/cancelConsult()` | Console utility Consult / Cancel consult; completed transfer remains unsupported | Requires SDK capability; consult call uses `Consult` call type |
| `device.audio.runDiagnostics()`, `testMicrophone()`, `testOutput()` | `sdk.getAudioDiagnostics()`, `sdk.testMicrophone()`, `sdk.testOutput()` | Console utility diagnostics and self-test buttons | Initial diagnostics does not prompt; microphone test runs only on an explicit button click |
| `device.audio.hardwareControls.setHandlers()` | Adapter registers mute/hangup handlers while registered and clears them on stop/destroy | Routes to active call `mute()/unmute()` and `endCall()`, publishing matching events | Browser/device capability decides; unsupported browsers keep normal controls |
| `device.meeting.startVideo()/stopVideo()`, `call.getLocalStream()/getRemoteStream()` | `sdk.startVideo()/stopVideo()`, `sdk.getMedia()` | Console utility Start/Stop video and local/remote video elements via same-origin media relay | Requires SDK + browser/transport support; denied or failed negotiation leaves audio untouched |
| `device.messages.setHandler()/send()/markRead()/receipt` | Adapter installs handler before registration; `sdk.handleRtcMessageSend()` and `handleTextReceipt()` | RTC texts enter Salesforce Messaging through the same BYO CCaaS bridge and thread API | Handler persists through the authenticated API before resolving; conversation binds `transport:'rtc'` and reply address |
| `device.handoffCall()` | Not implemented or exposed | — | Disabled pending a complete same-agent design and live Salesforce/VoiceML checks for registration ownership, SID ordering and aliases, media isolation, token/ICE refresh, callback correlation, and unexpected tab closure |
| `device.handoffMedia()` | Not exposed as an agent command | — | Separate media-between-calls control; no agent surface is enabled |
| Application-level transfer and conference APIs | `sdk.transferCall()`, `sdk.startConference()`, `sdk.addParticipant()/conference()`, server `CallControlService` over VoiceML REST/TwiML | Native `addParticipant`/`conference` commands plus console utility transfer, conference and participant controls | Implemented; live provider prerequisites P1–P7 still need verification |
| `device.completeConsultTransfer()`, `startThreeWay()` | Not enabled | — | SDK reports unsupported on the default SIP transport; platform transfer/conference support or the gated application-level APIs above are required |
| `device.meeting.startScreenShare()`, `handoff()` | Not exposed | — | SDK reports unsupported |
| `call.sendMessage()`, `messageReceived` (application data inside a call) | Not used for agent SMS/MMS | — | Keep separate from `device.messages` extension texting and the REST SMS/MMS bridge |
| `device.blf`, `device.voicemail`, `device.presence` | Not exposed | — | Not wired into the connector; Omni-Channel remains the source of agent presence |
| `Meeting` / `MeetingSession` standalone rooms | Not exposed | — | Not wired into the connector; separate from `device.meeting` call video |

## Console utility shell

`force-app/main/default/lwc/voiceMlRtcUtility` is a deployable `lightning__UtilityBar` component that embeds the connector's `/utility` page. Configure its `connectorUrl` property in Lightning App Builder with the public HTTPS connector origin followed by `/utility`. The utility page uses same-origin `BroadcastChannel` control messages to the connector page that already owns the signed-in Device. It never signs in again, reads session storage, or registers a second Device. Video tracks are relayed only as cloned tracks through a same-origin `SharedWorker`; no credentials cross that channel.

The utility is intentionally a thin shell over connector APIs and is exercised by the automated browser check. Any new SDK surface should have a mapped method, a capability test, and a live checklist entry before its button is shown to agents.
