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
- `recordingLocation` carries the Recording SID inside an unsigned connector URL (`/api/public/recordings/{RE…}/content`); it is an identifier Salesforce passes back, not a fetchable link. When Salesforce requests playback, the connector resolves the metadata and creates a short-lived grant. Media view grants are reused while they live, and each grant expires on its own. `/api/public/recordings/{grantId}/content` validates the HMAC/expiry and streams VoiceML audio, including `Range` and `Content-Range`.
- A grant that fetches from VoiceML carries the backend credential only inside the sealed state database. URLs contain neither the VoiceML API key nor the agent session token.

## Transcription flow

- VoiceML’s `TranscriptionEvent` callback is verified and `TranscriptionData` is parsed.
- `transcription-content` creates a final SCRT message with a stable `CallSid:Track:SequenceId` message ID.
- Interim events go to `realtimeConversationEvents`, avoiding duplicate final transcript rows.
- Transcripts are matched on the agent's own call leg, so `inbound_track` (audio received from that leg's participant) maps to `HUMAN_AGENT` and `outbound_track` to `END_USER`, unless the provider supplies a sender type.
- Callback retries are deduplicated against the agent's event log in the state database. A final transcript, a recording, a message or a receipt is written to that log before it is delivered, so an event that arrives while the agent is disconnected, or while the connector restarts, is delivered on reconnection. The newest 1,000 events are kept per agent.
- A reconnecting browser sends the number of the last event it received (`Last-Event-ID`) and gets exactly what followed it. A page that reloads sends nothing and gets what was never delivered to it.
- Interim events are delivered live and not kept: a partial transcript is of no use once the moment has passed.

## Messaging architecture

Messaging uses a separate control plane from voice:

- Immediate VoiceML `Messages.json` sends with explicit `From` enforce opt-out synchronously. The returned `MessageSid` drives the delivery lifecycle.
- `ConversationStore` groups contact threads and tracks delivery receipts, duplicate callbacks, pending receipts, and attachment metadata. It is kept in the state database, sealed, with the rest of the agent's state. It is not the system of record: VoiceML's message history is, and a sync rebuilds threads from it.
- `MediaService` validates uploads, stores bytes with random names, issues short-lived grants, and serves ranges. Remote media is fetched with tenant Basic auth and a non-JSON `Accept`; Salesforce attachments use OAuth and an allowlisted HTTPS host.
- `SfdcOAuthClient` implements RS256 JWT Bearer. Concurrent callers share one token request, each assertion carries a unique id, and the token is cached for the lifetime Salesforce reports. `SfdcMessagingClient` posts text/attachment interactions as a multipart body the runtime serialises itself, creates AgentWork once, and sends delivery acknowledgements only for `delivered`.
- `SfdcMessageBridge` maps VoiceML messages to Salesforce interactions and Pub/Sub agent messages back to VoiceML. Correlation includes MessageSid, conversation entry, conversationIdentifier, workItemId, and replay ID. It holds session tokens only and resolves credentials from the session store at use time; a Salesforce reply is sent from the most recently active live session, or none while sessions from several VoiceML accounts are live unless `SFDC_VOICEML_ACCOUNT_SID` names one. The work an event owes Salesforce is recorded in the state database in the same commit as the event, before VoiceML is acknowledged, and then runs with retries. A job survives a restart, a duplicate delivery joins the job already recorded, and an interaction is marked done only once it has succeeded. Replies keep their order: one that is waiting for a retry holds the place of those behind it.
- `TurnCredentialService` generates short-lived TURN credentials server-side from Cloudflare TURN keys (`generate-ice-servers`), cached until shortly before expiry. Generated entries are merged after the public Google/Cloudflare STUN defaults, deduplicated by URL, and returned only with an authenticated agent session. A failing provider contributes nothing and is retried after a backoff, so calling falls back to STUN.
- `SfdcPubSubClient` loads the topic/schema, subscribes with the configured receive limit, tops its flow-control window back up after each batch, and resumes after the last replay id when it resubscribes with backoff. It unwraps the CloudEvent envelope's `Payload` and decodes it whether it arrives as bytes or as a nested record, and closes on shutdown. Each event is settled as soon as the bridge has recorded it, and the replay id up to which every event has settled is written to `SFDC_PUB_SUB_REPLAY_FILE`; a restart resumes after it, and Pub/Sub is not asked for a recorded reply again. A reply that is still being retried, or that waits for an agent to sign in, is held in the state database and sent from there. A stored position Salesforce refuses (Salesforce documents `INVALID_ARGUMENT` with a replay-id error code for a corrupted id or one outside retention) is cleared from disk and the subscription resumes at the latest event. If the replay directory is not writable at startup, that is logged once and the subscription continues without restart recovery.

`sent`, `failed`, `delivered`, and `undelivered` are delivery states, not inbound content. A delivery receipt is acknowledged only after Salesforce accepts the acknowledgement. Failures are not reported back to Salesforce: work that keeps failing after its retries is logged and dropped. Read receipts are never synthesized for SMS.

## Durable state

Everything the connector must remember across a restart is kept in one SQLite file, `STATE_DATABASE_PATH` (`data/connector.sqlite` by default), through Node's built-in `node:sqlite`:

| What | Kept until |
| --- | --- |
| Agent sessions, and the Voice Calls each one created | `SESSION_TTL_SECONDS` |
| Recording, playback and media grants | Their own lifetime: `RECORDING_LINK_TTL_SECONDS` or `MEDIA_LINK_TTL_SECONDS` |
| Each agent's event log, and how far the agent has been read | The session ends; the newest 1,000 events per agent |
| Work owed to Salesforce, including replies waiting for an agent | Done, or one day |
| MessageSid to Salesforce conversation, entry and work item, and what has been carried out | One day after it was last used |
| Message threads, and receipts that arrived before their message | The session ends |
| Opt-out state per account | One day; VoiceML enforces it on every send regardless |
| Upload records | `MEDIA_RETENTION_SECONDS`, as long as the files |

- Every stored value is sealed with AES-256-GCM under `STATE_ENCRYPTION_KEY`. The file holds the tenant API key of every signed-in agent, transcript text and message bodies, and none of it is readable without the key. Tokens are looked up by their hash.
- A committed write is on disk before it is reported (write-ahead logging with `synchronous FULL`), so a restart, a crash included, loses nothing that was acknowledged.
- Expiry is a timestamp on each row. Reads ignore expired rows; the maintenance sweep (`MAINTENANCE_INTERVAL_MS`) deletes them, so nothing depends on when it runs.
- One connector process opens the file at a time. The connector is a single-replica service: a second replica would need a networked database and a way to reach the replica holding an agent's stream. The SQL is written to move if a deployment ever needs that: text and integer columns, explicit keys, JSON kept in a text column.
- `STATE_ENCRYPTION_KEY` cannot be changed in place. With a different key the connector refuses to start and says so. To change it, move the state file aside: every agent then signs in again, and what was stored is gone.
- Node 22.13 or newer is required. Node 22 prints a one-time notice that `node:sqlite` is experimental.

## Security boundaries

- VoiceML REST API keys are validated by the backend and held only in the session store, sealed in the state database. They are not written to browser storage or Salesforce metadata.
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
