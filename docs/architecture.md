# Architecture and identifier mapping

## Control planes

The integration has three independent planes:

1. **Salesforce connector protocol.** `VoiceMLConnector` extends Salesforce’s `VendorConnector`; `VoiceMLTelephonyConnector` extends `TelephonyConnector`. The npm package `@salesforce/scv-connector-base` is used unchanged. It validates the DTO classes and translates Salesforce commands/events to and from the adapter.
2. **VoiceML media and resources.** `SipSoftphone` registers an individual agent through SIP over WSS and creates WebRTC audio only on dial/answer. ICE servers reach the peer connection through sip.js's `peerConnectionConfiguration` factory option, and the SDK refreshes them from `GET /api/config` before start, dial and answer, so short-lived TURN credentials never outlive their hour inside an eight-hour session. The backend calls VoiceML REST with the agent’s tenant credential for recording resources and SIP-domain configuration.
3. **Salesforce SCRT.** `ScvClient` signs RS256 JWTs with the org’s telephony-integration private key and calls `/telephony/v1`. Voice Calls, recordings, and transcripts are not created by simply mirroring VoiceML REST calls; SCRT is a separate required control plane.

The demo connector’s simulated vendor SDK, global tenant state, fake contacts, simulator routes, and open Socket.IO hub are not used.

## Identifier model

| Identifier | Owner | Example/form | Use |
| --- | --- | --- | --- |
| Salesforce `voiceCallId` | Salesforce | `0LQ…` | SCRT Voice Call update path |
| SCV `vendorCallKey` | This connector | `scv-<uuid>` | SCRT transcript and realtime-event paths; `PhoneCall.callId` |
| VoiceML Call SID | VoiceML | `CA` + 32 lower-case hex | VoiceML recording resources and callback correlation |
| SIP.js session ID | Browser SIP.js | opaque local ID | Mute, hold, DTMF, accept/decline/hangup |
| SIP Call-ID | SIP dialog | SIP header | Correlates direct OpenSIPS device calls |
| Recording SID | VoiceML | `RE` + 32 lower-case hex | Recording metadata and signed playback |
| Agent session token | Connector backend | random 256-bit | Bearer authentication for connector APIs |
| Event stream token | Connector backend | random 256-bit | Per-agent SSE subscription |
| Webhook ID | Connector backend | random 256-bit | Per-agent VoiceML callback endpoint |
| Recording grant ID | Connector backend | random 256-bit | Short-lived public playback URL |

For direct OpenSIPS device calls, the browser derives the VoiceML Call SID as:

```text
"CA" + lowercase_hex(first_16_bytes(SHA256("opensips-call-record:" + SIP_Call_ID))
```

This mirrors VoiceML’s call-record receiver and allows recording/transcription callbacks to find the correct browser call even when the callback has no SIP.js session ID.

## Outbound flow

1. Salesforce sends `DIAL` to the base SDK.
2. The adapter validates E.164 and single-call capacity.
3. It creates the SCRT Voice Call with `initiationMethod=Outbound` and a new `vendorCallKey`.
4. It starts a SIP INVITE from the registered softphone and returns a ringing `CallResult`; the base SDK emits `CALL_STARTED`.
5. SIP session establishment derives/stores the VoiceML Call SID and emits `CALL_CONNECTED`.
6. Agent controls use the SIP.js session ID. Provider events use the VoiceML Call SID or SIP.js session as appropriate.
7. Hangup ends the SIP dialog and marks the SCRT Voice Call inactive with `endTime` and interaction duration. After-call work starts.

Only the SDK's two hangup reasons are published. A call the network fails before anyone answers (busy, no answer, declined by the network) ends with `error`; every other end, including an agent cancelling their own ringing call, ends with `ended`. The SIP text is kept off the wire.

The softphone also watches its registration. If it stays lost beyond a short grace period, or the transport does not come back, the softphone goes offline, the adapter reports it to Salesforce, and dialing is refused until the registration returns.

A standalone tab, meaning the connector opened outside Salesforce, has no contact center: the SCRT tenant is absent, every SCRT call is skipped, and adapter events stay local.

The base SDK publishes command-originated `CALL_CONNECTED`/`HANGUP`; the adapter suppresses the corresponding duplicate provider event. Network-originated events are published by the adapter.

## Inbound flow

1. SIP.js `onInvite` creates a local session and derives the VoiceML Call SID.
2. The adapter creates the SCRT Voice Call with `initiationMethod=Inbound`, then publishes `CALL_STARTED`.
3. Salesforce accept/decline invokes the real SIP accept/reject operation.
4. A second initial INVITE is rejected with `486 Busy Here` and creates no second Voice Call.
5. A far-end termination publishes `HANGUP` and completes the SCRT record.

## Recording flow

- For a FreeSWITCH-owned call, recording controls use `POST /Calls/{CallSid}/Recordings` and `/Recordings/Twilio.CURRENT`.
- For a direct registered-device call, recording is enabled on the SIP domain (`/SIP/Domains/{DomainSid}/Recording`) because the call does not pass through FreeSWITCH.
- A recording callback is verified with VoiceML’s HMAC signature, normalized, deduplicated, and delivered to the agent over SSE. It updates `recordingLocation` and `totalRecordingDuration` through SCRT.
- `recordingLocation` carries the Recording SID inside an unsigned connector URL (`/api/public/recordings/{RE…}/content`); it is an identifier Salesforce passes back, not a fetchable link. When Salesforce requests playback, the connector resolves the metadata and creates a short-lived grant. Media view grants are reused while they live, and expired grants are pruned from the front of per-lifetime queues. `/api/public/recordings/{grantId}/content` validates the HMAC/expiry and streams VoiceML audio, including `Range` and `Content-Range`.
- Grants carry the backend credential only inside server memory. URLs contain neither the VoiceML API key nor the agent session token.

## Transcription flow

- VoiceML’s `TranscriptionEvent` callback is verified and `TranscriptionData` is parsed.
- `transcription-content` creates a final SCRT message with a stable `CallSid:Track:SequenceId` message ID.
- Interim events go to `realtimeConversationEvents`, avoiding duplicate final transcript rows.
- Transcripts are matched on the agent's own call leg, so `inbound_track` (audio received from that leg's participant) maps to `HUMAN_AGENT` and `outbound_track` to `END_USER`, unless the provider supplies a sender type.
- Callback retries are deduplicated in-process. Events received while the agent is disconnected are queued in-process (last 1000 per agent). A restart currently discards sessions and the queue; durable storage is a production milestone.

## Messaging architecture

Messaging uses a separate control plane from voice:

- Immediate VoiceML `Messages.json` sends with explicit `From` enforce opt-out synchronously. The returned `MessageSid` drives the delivery lifecycle.
- `ConversationStore` groups contact threads and tracks delivery receipts, duplicate callbacks, pending receipts, and attachment metadata. It is an in-memory cache, not the durable system of record for a Salesforce channel.
- `MediaService` validates uploads, stores bytes with random names, issues short-lived grants, and serves ranges. Remote media is fetched with tenant Basic auth and a non-JSON `Accept`; Salesforce attachments use OAuth and an allowlisted HTTPS host.
- `SfdcOAuthClient` implements RS256 JWT Bearer. Concurrent callers share one token request, each assertion carries a unique id, and the token is cached for the lifetime Salesforce reports. `SfdcMessagingClient` posts text/attachment interactions as a multipart body the runtime serialises itself, creates AgentWork once, and sends delivery acknowledgements only for `delivered`.
- `SfdcMessageBridge` maps VoiceML messages to Salesforce interactions and Pub/Sub agent messages back to VoiceML. Correlation includes MessageSid, conversation entry, conversationIdentifier, workItemId, and replay ID. It holds session tokens only and resolves credentials from the session store at use time; a Salesforce reply is sent from the most recently active live session, or none while sessions from several VoiceML accounts are live unless `SFDC_VOICEML_ACCOUNT_SID` names one. Work runs on a bounded retry queue after the webhook has been acknowledged, and is deduplicated only once it has succeeded.
- `TurnCredentialService` generates short-lived TURN credentials server-side from Cloudflare TURN keys (`generate-ice-servers`), cached until shortly before expiry. Generated entries are merged after the public Google/Cloudflare STUN defaults, deduplicated by URL, and returned only with an authenticated agent session. A failing provider contributes nothing and is retried after a backoff, so calling falls back to STUN.
- `SfdcPubSubClient` loads the topic/schema, subscribes with the configured receive limit, tops its flow-control window back up after each batch, and resumes after the last replay id when it resubscribes with backoff. It unwraps the CloudEvent envelope's `Payload` and decodes it whether it arrives as bytes or as a nested record, and closes on shutdown. Events arriving before a VoiceML session exists are held in memory until a session is available. Each event is settled once the bridge has sent it or refused it for good; the replay id up to which every event has settled is written to `SFDC_PUB_SUB_REPLAY_FILE`, and a restart resumes after it, so events still in flight or waiting for a session are delivered again. A stored position Salesforce refuses (Salesforce documents `INVALID_ARGUMENT` with a replay-id error code for a corrupted id or one outside retention) is cleared from disk and the subscription resumes at the latest event. If the replay directory is not writable at startup, that is logged once and the subscription continues without restart recovery.

`sent`, `failed`, `delivered`, and `undelivered` are delivery states, not inbound content. A delivery receipt is acknowledged only after Salesforce accepts the acknowledgement. Failures are not reported back to Salesforce: work that keeps failing after its retries is logged and dropped. Read receipts are never synthesized for SMS.

## Security boundaries

- VoiceML REST API keys are validated by the backend and held only in the session store. They are not written to browser storage or Salesforce metadata.
- SIP passwords are different credentials and remain tab-scoped. Each agent needs an individual, revocable SIP identity.
- Authenticated APIs require both a bearer token and CSRF header. Sessions and grants expire; logout revokes both. Carrier media links already handed to a carrier are the exception: they expire on their own.
- Sign-in is limited to the VoiceML accounts in `VOICEML_ALLOWED_ACCOUNT_SIDS` when it is set, is rate-limited per client address, and is capped by `SESSION_MAX_ACTIVE`. The account is checked before any credential is used.
- `SCV_SCRT_BASE_URL`, `SCV_ORG_ID` and `SCV_CALL_CENTER_NAME` pin the Salesforce side on the server. When set they replace whatever the browser sends, so a session cannot direct the telephony-integration key elsewhere. Without `SCV_ORG_ID` or `SCV_ALLOWED_ORG_IDS` every SCRT route answers `503 SCRT_NOT_CONFIGURED`.
- A session may update or transcribe only Voice Calls it created itself, and updates are limited to the fields the connector sends.
- Attachments shown in a thread are derived from the media URLs, never from attachment records a caller supplies: only an upload the media service stored itself is served from disk, and only from inside `MEDIA_STORAGE_DIR`. Media served on the connector's origin carries a sandboxing CSP, renders inline only for passive image/audio/video types, and otherwise downloads.
- SCRT private keys never enter the browser. JWTs are generated per request with the org as issuer and Contact Center internal name as subject.
- VoiceML callbacks require the Twilio-compatible HMAC signature over the exact external URL and sorted form parameters.
- Recording playback uses an independent HMAC secret and a separate expiring grant.
- Express sets a Salesforce `frame-ancestors` policy, `nosniff`, no-referrer, cross-origin resource policy, and microphone permissions policy. The org still needs matching CSP/iframe microphone configuration.
