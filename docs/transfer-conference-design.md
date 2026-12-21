# Design: transfer, conference and supervision

**Status: implemented; live provider confirmation still required.** `CallControlService`, the authenticated transfer/conference/participant/supervision routes, the `addParticipant`/`conference` connector wiring and the console utility controls implement the application-level design below. Every blocking prerequisite below still needs to pass against VoiceML before reliance on these controls. The native `swap` control is capability-gated separately where the RTC transport does not support it. The SDK's default transport still reports `completeConsultTransfer`/`startThreeWay` unsupported; those paths use these application-level APIs.

## Principle: the call graph lives on the platform, not in the browser

The RTC SDK gives the browser one `Call` per leg. Its multi-call APIs support call waiting, additional calls, consult and swap when the transport supports them; the connector now exposes those capability-gated controls (see [the integration matrix](rtc-sdk-integration.md)). The default transport reports transfer completion and three-way mixing as unsupported. The proposed transfer and conference design is **application-level**: the backend changes what the platform does with the customer's leg using REST and TwiML.

The browser never redirects calls itself. It asks the connector backend, which:

1. authenticates the agent session and checks it **owns** the call (`session_owned`, as recording control already does);
2. resolves the **customer leg** from the agent leg;
3. issues the REST change with the session's own account credentials;
4. reports the outcome, and Salesforce state changes only after the platform accepted it.

## Prerequisites to confirm with VoiceML (blocking)

None of these is assumed; each needs a live test on the dedicated test numbers before any code is enabled.

| # | Needed | Twilio-compatible form to test |
| --- | --- | --- |
| P1 | Find the other leg of a client call | `GET /Calls.json?ParentCallSid=<agent CallSid>` (outbound: the PSTN leg is a child of the client leg) and the `ParentCallSid` of the client leg (inbound: the client leg is a child of the PSTN leg) |
| P2 | Redirect a live leg to new TwiML | `POST /Calls/{CallSid}.json` with `Twiml=` or `Url=` |
| P3 | `<Dial>` to PSTN and to `<Client>` from redirected TwiML | `<Response><Dial callerId="…">+1…</Dial></Response>`, `<Dial><Client>agent2</Client></Dial>` |
| P4 | Conferences | `<Dial><Conference startConferenceOnEnter endConferenceOnExit>name</Conference></Dial>`, `GET /Conferences.json?FriendlyName=`, `POST /Conferences/{sid}/Participants.json` |
| P5 | Participant control | `POST /Conferences/{sid}/Participants/{CallSid}.json` with `Hold`/`HoldUrl`, `Muted`, `Coaching`/`CallSidToCoach` |
| P6 | Status callbacks for the new legs | `StatusCallback` on Participants and `<Dial action/statusCallback>`, signed like today's callbacks |
| P7 | Recording continuity | Whether a redirect ends the current recording, and how `<Conference record>` names the result |

If VoiceML exposes a different mechanism (for example a native transfer endpoint), the backend adapter changes; the browser contract and Salesforce mapping below do not.

## Backend API (new, authenticated, CSRF-protected)

All routes take the agent leg's `CallSid` the browser already has (`Call.parameters.CallSid`) and refuse calls the session does not own.

| Route | Effect |
| --- | --- |
| `POST /api/voiceml/calls/:callSid/transfer` `{ to, blind: true }` | Redirect the customer leg to `<Dial>` the target (E.164 or `client:<identity>` from `VOICEML_AGENTS`). The agent leg ends. |
| `POST /api/voiceml/calls/:callSid/conference` | Move customer and agent legs into a conference named after the `vendorCallKey`; returns the conference SID. |
| `POST /api/voiceml/conferences/:sid/participants` `{ to }` | Dial a third party into the conference (warm transfer / add caller). |
| `POST /api/voiceml/conferences/:sid/participants/:callSid` `{ hold?, muted? }` | Hold/mute one participant (used for consult and swap). |
| `DELETE /api/voiceml/conferences/:sid/participants/:callSid` | Remove a participant (agent leaves after a warm transfer). |
| `POST /api/voiceml/calls/:callSid/supervise` `{ mode: 'listen' \| 'barge' }` | Supervisor joins the conference muted (`listen`) or unmuted (`barge`); requires conference mode for every supervised call. |

Rules:

- **Targets are validated server-side**: E.164, or a `client:` identity that exists in `VOICEML_AGENTS` for the same account. Never arbitrary SIP URIs.
- **TwiML is generated server-side** from a fixed template with XML escaping; the browser never supplies TwiML or URLs.
- Conference names are derived (`vml-<vendorCallKey>`), never browser-chosen, so one agent cannot join another's conference.
- New legs' `CallSid`s are recorded in `session_owned` so later control and callbacks pass the ownership check.

## Salesforce mapping

| Salesforce entry point | Connector action | Events |
| --- | --- | --- |
| `addParticipant(contact, call, isBlindTransfer=true)` | `transfer` | `HANGUP` for the agent's call with transfer reason; new SCRT Voice Call for the target agent (`parentVoiceCallId` set, `callOrigin` transfer) |
| `addParticipant(contact, call, false)` | `conference` (if not already) then `participants` | `PARTICIPANT_ADDED`, then `PARTICIPANT_CONNECTED` from the participant status callback |
| `conference(calls)` | un-hold all participants | `HOLD_TOGGLE` with `isCallMerged: true` |
| `swap(call1, call2)` | toggle participant `hold` | `HOLD_TOGGLE` per participant |
| hold / resume in a conference | participant `hold` (with platform hold music) instead of `Call.hold()` | `HOLD_TOGGLE` |
| `superviseCall` / `supervisorBargeIn` / `supervisorDisconnect` | `supervise` / unmute / remove | `SUPERVISOR_CALL_CONNECTED`, `SUPERVISOR_BARGED_IN`, `SUPERVISOR_HANGUP` |

The adapter's multi-call model tracks conference participants as `PhoneCall`s under the owning record, with `isMultiParty` set. Blind transfer and merge/conference capabilities are exposed; capability-gated transport controls remain gated by the RTC SDK. Live verification of the P1–P7 prerequisites below remains the release condition for relying on these controls in production.

## Interaction with existing features

- **Hold:** `Call.hold()` (SDK 0.4.1+; use 0.4.2 or newer) is correct for a two-party call. Once a call is in a conference, hold is a participant operation; the adapter switches strategy when the record has a conference SID.
- **Recording:** recording control targets the agent leg today. In conference mode it must target the conference recording (P7); until confirmed, recording controls are disabled while conferenced.
- **Orphaned Voice Calls:** a transferred-away call is closed by the transfer itself; the new Voice Call belongs to the receiving agent's session, so the orphan sweep needs no change.
- **Account binding:** every REST call uses the session's own account; a target agent must be in the same account (`VOICEML_AGENTS[target].accountSid`).

## Suggested order of work

1. P1/P2 live tests; implement **blind transfer to PSTN** only (smallest surface, no conference state).
2. Blind transfer to another agent (`client:`), with the receiving agent's Voice Call linked by `parentVoiceCallId`.
3. P4–P6; conference, warm transfer, merge and swap.
4. Supervision on top of conference mode.

Each step adds contract tests with a fake VoiceML REST server (as `tests/voiceml-client.test.js` does) plus a live checklist entry in [verification.md](verification.md).
