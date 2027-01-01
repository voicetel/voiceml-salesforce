# Architecture and identifier mapping

## Control planes

The integration keeps these planes separate:

1. **Salesforce connector protocol.** `VoiceMLConnector` extends Salesforce’s `VendorConnector`; `VoiceMLTelephonyConnector` extends `TelephonyConnector`. The npm package `@salesforce/scv-connector-base` is used unchanged. It validates the DTO classes and translates Salesforce commands/events to and from the adapter.
2. **Browser RTC and media.** `VoiceMLRtcSoftphone` in `src/softphone/voiceml-rtc-softphone.js` adapts the official `@voicetel.com/voiceml-rtc` `Device`/`Call` API. The SDK owns registration, SIP-over-WSS signalling, WebRTC peer connections and media recovery, hold negotiation, DTMF transport, and remote-audio playback. CI [verifies the current npm release](verification.md#browser-and-ci-checks).
3. **Connector backend and VoiceML resources.** Express is a control/resource backend, not a SIP signalling or WebRTC media proxy. For RTC it provides server-only `VOICEML_AGENTS` authentication/configuration, sealed agent sessions, short-lived RTC JWT minting and refresh, TURN credentials, and authenticated configuration. It also retains the Salesforce SCV/SCRT routes, VoiceML REST recording/message routes, signed callbacks, playback/media grants, and the existing messaging services. Browser RTC signalling and media go directly through the official SDK to VoiceML.
4. **Salesforce SCRT.** `ScvClient` signs RS256 JWTs with the org’s telephony-integration private key and calls `/telephony/v1`. Voice Calls, recordings, and transcripts are not created by simply mirroring VoiceML REST calls; SCRT is a separate required control plane.

The demo connector’s simulated vendor SDK, global tenant state, fake contacts, simulator routes, and open Socket.IO hub are not used.

## RTC authentication, token, and browser-session boundary

The browser login has six fields: `accountSid`, REST `apiKey`, `baseUrl`, `identity`, `agentAccessKey`, and `callerId`. The session-creation request uses the first five; `callerId` remains public tab-scoped call configuration and is supplied as the outgoing `From` parameter. The REST API key field is optional when the authenticated agent has a server-managed `apiKey` in `VOICEML_AGENTS`; otherwise it is required. The backend uses the configured key in preference to a browser-supplied value, then clears the form and never persists either secret in browser storage.

The login does not ask for `signingKeySid`, `signingKeySecret`, or `outgoingApplicationSid`. The signing secret is never sent to the browser; the signing-key SID and outgoing application are fixed server-side and appear inside the signed JWT where the SDK requires them. Those values come only from the required server-side `VOICEML_AGENTS` JSON object, keyed by identity. Each entry has this shape (replace every illustrative value):

```json
{
  "agent_1": {
    "accountSid": "AC<32-hex-digits>",
    "signingKeySid": "SK<32-hex-digits>",
    "signingKeySecret": "replace-with-agent-1-signing-secret",
    "outgoingApplicationSid": "AP<32-hex-digits>",
    "accessKeySha256": "<64-hex-digits>"
  }
}
```

Every identity requires all five entry fields. Signing keys and access-key hashes must be distinct per identity. The outgoing TwiML application is therefore server-fixed, not chosen by the browser. The same JSON can live in a file named by `VOICEML_AGENTS_FILE`, which `npm run agents` creates, validates and rotates (see the README's provisioning section).

Two optional fields fix where the agent's Device registers:

| Field | Meaning |
| --- | --- |
| `sipDomain` | SIP registration domain (host name). Without it the SDK uses `<lowercase-account-sid>.vml.voice.tel`, which VoiceML resolves to the account's registration-enabled domain. |
| `sipServer` | `wss://` edge, no credentials/query/fragment. Required when `sipDomain` is not `<label>.vml.voice.tel`; otherwise the SDK uses `wss://<domain>:8443`. |

They are validated at startup, sealed into the session at sign-in, and returned with each token as `sip: { domain, server }`. The adapter passes them to `new Device(token, { sip })`. The access token is presented to that edge, so the values come only from server configuration, never from the login form, a URL or `postMessage`. A Device stays bound to the edge it registered with: changing either field makes the next token mint fail with `AGENT_CONFIGURATION_CHANGED`, so the agent signs in again. When `SOFTPHONE_WSS_ORIGINS` restricts sockets, every configured agent edge is added to `connect-src`.

For each agent, generate a separate high-entropy raw access key and give it only to that agent:

```bash
openssl rand -hex 32
printf '%s' '<random-key>' | sha256sum
```

Store only the resulting 64-hex digest as `accessKeySha256`; never store the raw key in `VOICEML_AGENTS`, browser storage, logs, or source control. Do not use a human password. At login the server looks up `identity`, requires the entered `accountSid` to match the entry, hashes the supplied `agentAccessKey` with SHA-256, and timing-safe compares the digest with `accessKeySha256`. The actual impersonation boundary is this agent access-key check **plus** the server-side identity/account/signing-key/application binding; distinct SK keys alone are not sufficient.

The sealed server-side session stores the REST key, signing secret and `accessKeySha256`, along with the server-fixed signing/application configuration. `SessionStore`’s public return never exposes the REST key, signing secret or access-key hash (and does not expose the signing/application configuration). The REST key and raw agent access key are cleared from the login form.

After sign-in, the browser calls:

```text
POST /api/voiceml/token
Authorization: Bearer <agent-session-token>
X-CSRF-Token: <agent-csrf-token>
```

The response has `Cache-Control: no-store` and this JSON shape:

```json
{
  "token": "<short-lived RTC JWT>",
  "expiresAt": "<ISO timestamp>",
  "identity": "agent_1",
  "accountSid": "AC<32-hex-digits>",
  "sip": { "domain": "tenant.vml.voice.tel", "server": "wss://edge.example.com:8443" },
  "iceServers": []
}
```

`sip` is present only when the agent's entry sets `sipDomain` or `sipServer`.

All `/api` responses use `no-store`. The backend mints the JWT with the session’s identity and the server-fixed outgoing TwiML application. `VOICEML_TOKEN_TTL_SECONDS` defaults to **3600** seconds, must be at least **120** seconds, and may not exceed **86400** seconds (24 hours). The SDK’s `tokenWillExpire` event causes the adapter to request a fresh token and call `Device.updateToken()`. The refresh lead is derived from each token’s actual `expiresAt` (half the remaining lifetime, capped at 60 seconds by default), and transient fetch failures use per-Device exponential backoff capped at 30 seconds; authentication/authorization failures are not retried.

Every token mint rechecks the current `VOICEML_AGENTS` binding against the sealed session. Removing the entry or rotating its account, signing key/secret, outgoing application, or access-key hash causes reauthentication after the updated configuration is loaded; an existing session cannot continue minting tokens under stale authority. This check does not revoke an already-issued JWT or active call: immediate invalidation requires revoking the signing key at VoiceML and ending active calls.

Browser storage version 2 (`voiceml-salesforce.session.v2`) keeps only expiring connector session handles and public call configuration: the session and CSRF handles, account/base URL, expiry, event/webhook URLs, identity, and caller ID. It does **not** keep the REST key, raw agent access key, signing material, RTC tokens, or TURN/ICE credentials. RTC tokens and TURN credentials are fetched from the authenticated backend when needed; REST/agent access keys are cleared after login, and RTC signing material remains server-side. Loading the connector removes legacy v1 credential storage; v1 is not read or migrated.

Replacement logins are rejected while any connector session, pending start, Device or active call exists, so a new server session cannot take over Voice Call ownership or strand the old callback stream. The standalone UI provides **Sign out** for an intentional switch. First-login commit is transactional across the candidate Device, shared API session, browser storage and SSE stream, with rollback on failure. Standalone login registers before redirecting; iframe login waits for a request-ID-matched acknowledgement, and duplicate pending messages receive explicit failures. Candidates must be registered before commit, and registration-time expiry refreshes through the same candidate token provider; refresh failure, including a queued asynchronous `updateToken()` error, aborts the candidate. Incoming calls are rejected until the outer transaction activates the Device after the Salesforce agent state is initialized. iframe acknowledgement waits are bounded to 60 seconds with listener/timer cleanup and late-result suppression. Logout is a shared promise: Device stop and server revocation start without awaiting either, local API/storage/agent cleanup happens immediately, and their combined wait is bounded to 10 seconds before init/login require a fresh session. Permanent Device authentication errors cancel and latch pending token retry backoff so later expiry notices cannot retry them. Stale init results are computed from current session/readiness, so logout cannot leave `showLogin: false`. RTC start/stop operations carry generations: late token or registration continuations become no-ops, a newer start supersedes an older pending one, and stop invalidates pending work before destroying the Device. Terminal Call settlement is deferred one microtask because SDK local media failures emit `disconnect` before `error`, preserving the actual failure for accept callers and Salesforce.

## Account binding of incoming calls

VoiceML names the account of every leg it offers a client in `X-Twilio-AccountSid`, which the SDK exposes as `Call.parameters.AccountSid`. The token response tells the adapter which account its Device belongs to. An incoming call whose `AccountSid` names a different account (compared case-insensitively) is rejected with SIP `603` before it reaches Salesforce, and the adapter emits an `error` with code `ACCOUNT_MISMATCH`. A matching `AccountSid` is passed on with the `incoming` event and sent with the inbound Voice Call creation; the backend refuses (`403 ACCOUNT_MISMATCH`) any claimed `accountSid` that is not the session's own. A leg with no `AccountSid` is accepted as before. `AccountSid` identifies the account a leg belongs to; it says nothing about who the caller is (`From`).

## Tab ownership and orphaned Voice Calls

**One Device per identity per browser.** Before minting a token, `start()` takes the Web Lock `voiceml-salesforce.device.<identity>` and keeps it while the Device lives; `stop()`, logout and SDK `destroyed` release it. The lock belongs to the adapter, not to one `start()`: a start superseded in the same tab hands it to its successor, and only the newest start releases it when it fails. A tab that cannot take the lock does not register. It throws `DEVICE_ACTIVE_ELSEWHERE`, emits `blocked`, and shows that the agent is active elsewhere. If it holds a saved session (for example a duplicated tab), `VoiceMLSdk.init()` waits on the lock and, once it frees, registers and reports a successful login. A fresh sign-in in a blocked tab fails and rolls back instead. Logout and a newer init cancel the wait. Web Locks are per storage partition: Salesforce console tabs of one org share it, but a standalone connector tab, another profile or another machine do not. Browsers without the API run without the guard.

**Reloads.** The connector does not use SDK call handoff to restore calls after a reload or close. It sets `closeProtection: true` to request a browser confirmation while a call is in progress. Whether the browser shows the prompt depends on its policies.

**Explicit Device handoff (internal, not enabled).** `softphone.handoffDevice()` and the internal `sdk.handoffDevice()` method implement the SDK's `device.handoffCall()` flow for an authorized same-agent session. The target credential is minted through the existing authenticated token provider and checked for the same identity and, when known, account. The source is unregistered before the target registers; the target is committed only after the SDK takeover succeeds, while the source's isolated old dialog is retired when it closes. Handoff is restricted to a single active call on the source Device so retiring it cannot end unrelated calls. A selected microphone is refused because the SDK handoff method has no per-call options parameter; the target receives the current ICE list at construction, and target text handlers and in-flight token refreshes are preserved. There is no second connector tab lock and no intentional period with two registered Devices. The SDK's per-Device Contact locks remain with their respective Devices until the old dialog is retired and the source is destroyed; that Contact handoff and cleanup must be validated live. The reconnect credential remains inside the SDK's handoff operation and is not written to adapter state, logs, events or browser storage. A successful handoff keeps the same local session and Salesforce `PhoneCall`; a changed provider Call SID or party is published as `CALL_UPDATED`, not as a new call or a duplicate connect/hangup. Provider SID registrations are serialized with per-call sequence numbers and ordered prior aliases; pending registrations are completed when the Voice Call link appears, cross-call conflicts and unverified historical aliases are rejected, stale registration responses cannot move a link backward, and an older async reconnect cannot publish over a newer SID. Transcription callbacks carry durable Voice Call key and tenant context so delivery can continue after the original browser record is gone. The handed-off Call keeps the ICE list used at target construction; a refresh during takeover updates the adapter for subsequent calls only. Unsupported source/target capabilities return a typed unsupported error and change nothing. No native command or console utility button is exposed while the live checks below remain unrecorded. Public RTC capabilities report `deviceHandoff` as disabled with the live-verification reason, even though the internal synthetic-test gate remains available.

**Unexpected tab closure is separate.** Explicit handoff is not reload or crash recovery. Closing or reloading a tab still follows `closeProtection`, call termination and the orphaned Voice Call cleanup described below; it does not automatically transfer the call to another tab. The source/target behavior during an unexpected closure must be measured and documented independently before handoff is enabled.

**Orphaned Voice Calls.** A tab that dies mid-call cannot mark its Salesforce Voice Call inactive. The backend therefore records every Voice Call it creates in `active_voice_calls`, keyed by agent (account + identity) rather than session, with the tenant it was created in. A `PATCH` with `isActiveCall: false` removes it, and rows expire after a day. Once a tab's Device holds the lock and is registered, and **before** it accepts calls, `VoiceMLSdk` calls `POST /api/scv/voice-calls/close-orphans`, listing the Voice Calls it still tracks in `keep`. The backend closes (`isActiveCall: false`, `endTime`) each of the agent's remaining rows that:

- was created by this same session but is not in `keep` (the reloaded tab's own call), or
- was created by another session that has **no open event stream**, meaning that tab is gone (closed, reloaded, logged out or expired).

A call created after the request started is skipped. Within the first minute after a connector start, only this session's own untracked calls are eligible. Failed updates leave the entry eligible for a later attempt until it expires. The browser waits at most 5 seconds before activating. This procedure updates Salesforce records only. VoiceML controls what happens to the customer leg when the agent disconnects.

## Identifier model

| Identifier | Owner | Example/form | Use |
| --- | --- | --- | --- |
| Salesforce `voiceCallId` | Salesforce | `0LQ…` | SCRT Voice Call update path |
| SCV `vendorCallKey` | This connector | `scv-<uuid>` | SCRT transcript and realtime-event paths; `PhoneCall.callId`; outgoing `VendorCallKey` parameter |
| VoiceML Call SID | VoiceML | `CA` + 32 lower-case hex | Actual `Call.parameters.CallSid`; recording resources and callback correlation |
| Local adapter session ID | This connector | random UUID | Only accept/decline/hangup, mute and DTMF call controls; not a provider Call SID |
| Recording SID | VoiceML | `RE` + 32 lower-case hex | Recording metadata and signed playback |
| RTC access token | Connector backend | short-lived JWT | Official SDK authentication; returned with `no-store`, never persisted in v2 browser storage |
| Agent session token | Connector backend | random 256-bit | Bearer authentication for connector APIs |
| Event stream token | Connector backend | random 256-bit | Per-agent SSE subscription |
| Webhook ID | Connector backend | random 256-bit | Per-agent VoiceML callback endpoint |
| Recording grant ID | Connector backend | random 256-bit | Short-lived public playback URL |

Outgoing `Device.connect()` supplies the case-sensitive application parameters `To`, `From`, and `VendorCallKey`. The server-fixed TwiML application must deliberately consume those exact names. In particular, **`From` is not an automatic caller-ID setting**: the application must use it explicitly if that is the intended caller ID, and must use `To` and `VendorCallKey` for routing/correlation as appropriate.

The adapter reads the actual `Call.parameters.CallSid` when the SDK exposes it after connect, ringing, or accept. An outgoing Call SID can initially be `null`; the local adapter session ID still permits call controls while the provider identifier is pending. A later `identified` event binds the real Call SID to the Salesforce call record. There is no browser-side SHA256, dialog-hash, or other local Call-SID derivation in the current architecture.

A far-end `REFER` transfer adopts the same public `Call` onto a new dialog and raises `reconnecting`, then `reconnected`. The connector represents the new party on the same Salesforce Voice Call and connected `PhoneCall`: on `reconnected`, the adapter re-reads `Call.parameters.CallSid` and `Call.parameters.From`, updates the provider Call SID (registering a replacement when present and clearing the old SID when a direct extension target has none), replaces the customer contact and the direction-appropriate `fromContact`/`toContact` with the new party, and publishes `CALL_UPDATED` with the updated `PhoneCall`. It never creates a second Voice Call or publishes a second `CALL_CONNECTED`/`HANGUP`. A refused transfer restores the previous `parameters`, so the adapter sees unchanged values and publishes nothing. The SCRT Voice Call's initial `from`, `to` and `participants` are not mutable through the connector's allowed Voice Call update fields and remain the original call metadata.

## Outbound flow

1. Salesforce sends `DIAL` to the base SDK.
2. The adapter validates E.164 and the capability-gated call capacity (one call unless the SDK transport supports multi-call).
3. It creates the SCRT Voice Call with `initiationMethod=Outbound` and a new `vendorCallKey`.
4. It refreshes authenticated ICE configuration, obtains/uses the short-lived RTC token, and calls the official SDK’s `Device.connect()` with `To`, `From`, and `VendorCallKey`. The token runs the server-fixed outgoing TwiML application; the application must handle the case-sensitive parameters deliberately, including explicit caller-ID handling for `From`.
5. The adapter tracks the returned `Call` under a local session ID. It captures the real `Call.parameters.CallSid` when available after connect/ringing/accept; that value may initially be `null`. Provider events use the real Call SID once identified, while local controls continue to use the adapter session ID.
6. SDK `accept`, `disconnect`, `cancel`, `reject`, and `error` events drive the adapter’s connected/ended state. Hangup marks the SCRT Voice Call inactive with `endTime` and interaction duration, then starts after-call work.

Only the SDK's two hangup reasons are published. A call the network fails before anyone answers (busy, no answer, declined by the network) ends with `error`; every other end, including an agent cancelling their own ringing call, ends with `ended`. Provider text is kept off the wire.

The official SDK owns registration recovery. Its `registered`/`unregistered` events update adapter readiness and report registration loss to Salesforce; there is no connector-owned registration health or reconnect stack. A standalone tab, meaning the connector opened outside Salesforce, has no contact center: the SCRT tenant is absent, every SCRT call is skipped, and adapter events stay local.

The base SDK publishes command-originated `CALL_CONNECTED`/`HANGUP`; the adapter suppresses the corresponding duplicate provider event. Network-originated events are published by the adapter.

## Inbound flow

1. The official SDK emits `incoming` with a `Call`; the adapter reads its actual `From`, `To`, and `CallSid` parameters and creates a local control session.
2. The adapter creates the SCRT Voice Call with `initiationMethod=Inbound`, then publishes `CALL_STARTED`.
3. Salesforce accept/decline invokes the SDK `Call.accept()`/`Call.reject()` operation for an initial call. With one connected call and `callWaiting` available, the adapter can offer a waiting call. Otherwise an additional inbound call is declined with `486` before creating a Voice Call.
4. A far-end termination publishes `HANGUP` and completes the SCRT record.

## Call controls, media, ICE, and CSP

- **Mute:** the adapter delegates to `Call.mute()` and updates the Salesforce call DTO.
- **Hold/resume:** Connected calls advertise `holdEnabled: true`. The adapter awaits `Call.hold(true)` or `Call.hold(false)` and checks `Call.isOnHold()` before updating `callInfo.isOnHold` and returning Salesforce’s `HoldToggleResult`. Failed or overlapping changes preserve the last confirmed state. Hangup clears hold and invalidates pending results.
- **DTMF:** only `0-9`, `*`, `#`, and lowercase `w` (a pause) are accepted. `A-D` are not accepted. The SDK’s `sendDigits()` returns `void`; invalid input is rejected by the adapter, while delivery/transport failures arrive on the Call `error` event rather than as a delivery promise result.
- **Microphone and audio:** microphone selection is remembered by the adapter and applied per call through `rtcConstraints` on connect/accept. It does not call the SDK’s immediate input-selection API during hidden Salesforce iframe initialization, avoiding an early microphone prompt. The SDK owns remote audio and media recovery; speaker selection uses the SDK audio helpers.
- **Codecs:** the adapter preserves Opus-first ordering with `codecPreferences: ['opus', 'pcmu']`. The answering side still negotiates the final codec.
- **ICE defaults:** the SDK exports exactly two default STUN entries, `stun:stun.l.google.com:19302` and `stun:stun.cloudflare.com:3478`. `src/ice-servers.js` re-exports `DEFAULT_ICE_SERVERS` from the SDK rather than maintaining a local list. `ICE_SERVERS` adds deployment entries, and the backend can add short-lived TURN credentials.
- **ICE refresh:** authenticated token/config responses carry the current ICE list. The adapter passes refreshed TURN/ICE lists per call using `rtcConfiguration` on both dial and accept, so credentials are not limited to the list captured at login.
- **CSP:** Express allows `data:` in `media-src` for the SDK’s generated sounds. `connect-src` includes the configured VoiceML HTTPS origins from `VOICEML_ALLOWED_BASE_URLS` (including the origins used for SDK EndpointEvents), the connector origin, and WSS. `SOFTPHONE_WSS_ORIGINS` restricts the WSS origins; an empty setting permits `wss:` broadly and should be tightened in production.

## Recording flow

- Recording controls use VoiceML REST with the **actual** Call SID captured from the SDK. If an outgoing Call SID is still `null`, recording control waits for/rejects until that identifier is available; it is not synthesized locally.
- For a TwiML/FreeSWITCH-owned call, recording controls use `POST /Calls/{CallSid}/Recordings` and `/Recordings/Twilio.CURRENT` where that call layer supports them.
- Optional SIP-domain recording REST helpers remain available at `/api/voiceml/sip-domains/{domainSid}/recording`. They are administrative helpers for a separate VoiceML deployment feature, **not** part of browser RTC signalling and not evidence of direct-device Call-SID derivation. Recording/callback correlation and live behavior must be validated against the actual VoiceML/TwiML application and call path.
- A recording callback is verified with VoiceML’s HMAC signature, normalized, deduplicated, and delivered to the agent over SSE. Its durable job updates `recordingLocation` and `totalRecordingDuration` through SCRT, including after the browser session has ended, when the call was linked to the agent route.
- The server records each completed callback in a durable per-recording job and writes `recordingLocation` to SCRT with retries. The location is a short-lived HMAC-signed connector grant (`/api/public/recordings/{grantId}/content?expires=…&signature=…`), not an unsigned Recording SID. Duplicate callbacks join the existing job, and a newer recording supersedes an older unsent one. `/api/public/recordings/{grantId}/content` validates the HMAC/expiry and streams VoiceML audio with an idle timeout, including `Range` and `Content-Range`.
- A grant that fetches from VoiceML carries the backend credential only inside the sealed state database. URLs contain neither the VoiceML API key nor the agent session token.

## Transcription flow

- VoiceML’s `TranscriptionEvent` callback is verified and `TranscriptionData` is parsed.
- `transcription-content` creates a final SCRT message with a stable `CallSid:Track:SequenceId` message ID.
- Interim events go to `realtimeConversationEvents`, avoiding duplicate final transcript rows.
- Transcripts are matched on the agent's own call leg, so `inbound_track` (audio received from that leg's participant) maps to `HUMAN_AGENT` and `outbound_track` to `END_USER`, unless the provider supplies a sender type.
- A final transcript, recording, message or receipt is written to the durable agent route's event log before the connector attempts browser delivery. The log keeps at most 1,000 events per route and deduplicates callbacks while the original entry is retained.
- On reconnect, `Last-Event-ID` lets the browser request retained events after its last received ID. A fresh page has no cursor and starts from the position last written by the server. The server does not have an acknowledgement that the browser's handler or the subsequent Salesforce request succeeded. Callbacks sent while the server is unavailable depend on provider retries.
- Interim events are delivered live and not kept: a partial transcript is of no use once the moment has passed.
- Call-SID/callback correlation is only as reliable as the live VoiceML/TwiML configuration; automated adapter tests do not prove a particular tenant’s recording or transcription behavior.

## Messaging architecture

Messaging uses a separate control plane from voice:

- Immediate VoiceML `Messages.json` sends with explicit `From` enforce opt-out synchronously. The returned `MessageSid` drives the delivery lifecycle.
- `ConversationStore` groups contact threads and tracks delivery receipts, duplicate callbacks, pending receipts, and attachment metadata. It is kept in the state database, sealed, with the rest of the agent's state. It is not the system of record: VoiceML's message history is, and a sync rebuilds threads from it.
- `MediaService` validates uploads, stores bytes with random names, issues short-lived grants, and serves ranges. Remote media is fetched with tenant Basic auth and a non-JSON `Accept`; Salesforce attachments use OAuth and an allowlisted HTTPS host.
- `SfdcOAuthClient` implements RS256 JWT Bearer. Concurrent callers share one token request, each assertion carries a unique id, and the token is cached for the lifetime Salesforce reports. `SfdcMessagingClient` posts text/attachment interactions as a multipart body the runtime serialises itself, creates AgentWork once, and sends delivery acknowledgements only for `delivered`.
- `SfdcMessageBridge` maps VoiceML messages to Salesforce interactions and Pub/Sub agent messages back to VoiceML. Correlation includes MessageSid, conversation entry, conversationIdentifier, workItemId, and replay ID. It holds session tokens only and resolves credentials from the session store at use time; a Salesforce reply is sent from the most recently active live session, or none while sessions from several VoiceML accounts are live unless `SFDC_VOICEML_ACCOUNT_SID` names one. The work an event owes Salesforce is recorded in the state database in the same commit as the event, before VoiceML is acknowledged, and then runs with retries. A job survives a restart, a duplicate delivery joins the job already recorded, and an interaction is marked done only once it has succeeded. Replies keep their order: one that is waiting for a retry holds the place of those behind it.
- `TurnCredentialService` generates short-lived TURN credentials server-side from Cloudflare TURN keys (`generate-ice-servers`), cached until shortly before expiry. Generated entries are merged after the SDK’s two public Google/Cloudflare STUN defaults, deduplicated by URL, and returned only with an authenticated agent session or RTC token response. A failing provider contributes nothing and is retried after a backoff, so calling falls back to STUN. The adapter supplies the refreshed list per call through `rtcConfiguration`.
- `SfdcPubSubClient` loads the topic/schema, subscribes with the configured receive limit, tops its flow-control window back up after each batch, and resumes after the last replay id when it resubscribes with backoff. It unwraps the CloudEvent envelope's `Payload` and decodes it whether it arrives as bytes or as a nested record, and closes on shutdown. Each event is settled as soon as the bridge has recorded it, and the replay id up to which every event has settled is written to `SFDC_PUB_SUB_REPLAY_FILE`; a restart resumes after it, and Pub/Sub is not asked for a recorded reply again. A reply that is still being retried, or that waits for an agent to sign in, is held in the state database and sent from there. A stored position Salesforce refuses (Salesforce documents `INVALID_ARGUMENT` with a replay-id error code for a corrupted id or one outside retention) is cleared from disk and the subscription resumes at the latest event. If the replay directory is not writable at startup, that is logged once and the subscription continues without restart recovery.

`sent`, `failed`, `delivered`, and `undelivered` are delivery states, not inbound content. Only `delivered` triggers an acknowledgement to Salesforce. The bridge can drop work at queue capacity or after retry exhaustion; see [background forwarding](messaging.md#background-forwarding). Read receipts are never synthesized for SMS.

## Durable callback routes and job recovery

Each account + agent identity gets a durable callback route (`callback_routes`) with a stable webhook ID and event stream key. Re-signing in reuses that route and updates the sealed tenant credentials; logout, session expiry and restart do not invalidate a signed callback while `CALLBACK_ROUTE_TTL_SECONDS` remains. The browser's event-stream token is still session-scoped, while the event log is keyed by the durable route stream. Events arriving while no browser stream is open are retained (newest 1,000) and delivered on the next connection. Expired routes and their logs are swept.

The Salesforce messaging bridge keeps exhausted or queue-full forwarding jobs as `failed` rows with a sealed error code/status (never message bodies). `GET /api/admin/jobs` lists safe metadata and counts for an operator bearer token (`OPERATOR_API_TOKEN`); `POST /api/admin/jobs/:id/replay` transitions only a failed job back to queued, so repeated clicks cannot duplicate an in-flight HTTP request. Replay still relies on the existing per-effect `seen` markers; ambiguous upstream outcomes remain an operator concern.

## Durable state

Everything the connector must remember across a restart is kept in one SQLite file, `STATE_DATABASE_PATH` (`data/connector.sqlite` by default), through Node's built-in `node:sqlite`:

| What | Kept until |
| --- | --- |
| Agent sessions, and the Voice Calls each one created | `SESSION_TTL_SECONDS` |
| Recording, playback and media grants | Their own lifetime: `RECORDING_LINK_TTL_SECONDS` or `MEDIA_LINK_TTL_SECONDS` |
| Each agent's event log, and each browser session's replay cursor | The durable route expires; the newest 1,000 events per agent |
| Work owed to Salesforce, including replies waiting for an agent | Done, or one day; failed rows remain seven days for operator replay |
| MessageSid to Salesforce conversation, entry and work item, and what has been carried out | One day after it was last used |
| Message threads, and receipts that arrived before their message | `THREAD_RETENTION_SECONDS` after a message was last handled (90 days), or when the agent's callback route expires. A conversation list reads only the agent's 2,000 most recently handled messages |
| Voice Call to VoiceML Call SID links (`call_links`) and per-recording jobs (`recording_jobs`) | Seven days. Holds IDs, the non-secret SCRT tenant and recording metadata; recording jobs are deduplicated and retried |
| Prepared Salesforce replies and accepted VoiceML resources (`outbound_replies`) | Seven days; sealed recovery data prevents a retry from sending an accepted reply twice |
| Opt-out state per account | One day; VoiceML enforces it on every send regardless |
| Upload records | `MEDIA_RETENTION_SECONDS`, as long as the files |
| Each agent's Salesforce Voice Calls still marked active (`active_voice_calls`, by account + identity, across sessions) | Closed, or one day. Holds Voice Call IDs and the non-secret SCRT tenant, so it is not sealed |

- Every stored value is sealed with AES-256-GCM under `STATE_ENCRYPTION_KEY`. The file holds the tenant REST API key, RTC signing secret, `accessKeySha256`, server-fixed signing/application configuration, transcript text and message bodies of every signed-in agent, and none of it is readable without the key. Tokens are looked up by their hash. This server-side sealed state is distinct from the minimal v2 browser session storage described above; public session returns exclude the REST key, signing secret and access-key hash.
- SQLite uses WAL with `synchronous=FULL` to protect committed writes across restarts. That durability does not guarantee that work was queued, delivered to Salesforce or deduplicated after an upstream request with an unknown outcome.
- Expiry is a timestamp on each row. Reads ignore expired rows; the maintenance sweep (`MAINTENANCE_INTERVAL_MS`) deletes them, so nothing depends on when it runs.
- One connector process opens the file at a time. The connector is a single-replica service: a second replica would need a networked database and a way to reach the replica holding an agent's stream. The SQL is written to move if a deployment ever needs that: text and integer columns, explicit keys, JSON kept in a text column.
- Schema changes are applied once, in order, at startup. The current schema adds durable agent routes, per-session replay cursors, recording jobs, outbound-reply recovery, and bounded thread/pending-receipt retention. A connector older than the file's schema refuses to open it, so to roll back after upgrading, restore the state file from before the upgrade (agents sign in again).
- `STATE_ENCRYPTION_KEY` cannot be changed in place. With a different key the connector refuses to start and says so. To change it, move the state file aside: every agent then signs in again, and what was stored is gone.
- Node 22.13 or newer is required. Node 22 prints a one-time notice that `node:sqlite` is experimental.

## Security boundaries

- VoiceML REST API keys and RTC signing secrets are validated/used by the backend and held only in sealed server-side configuration/session state. Raw agent access keys are accepted only for the login check, cleared from the form, and never persisted; only their SHA-256 hashes are configured and sealed. None of these values is written to browser storage, Salesforce metadata, or the browser bundle. RTC tokens and TURN credentials are returned only to authenticated sessions and are not persisted in v2 browser storage.
- `VOICEML_AGENTS` is required for agent sign-in and binds each identity to its account, distinct signing key, outgoing application and access-key hash. It may also hold a server-managed REST `apiKey`, making the browser field optional. Login requires the account match and a SHA-256/timing-safe agent-access-key check. Token minting and API authentication recheck the complete current binding. A changed `VOICEML_AGENTS_FILE` is reloaded without restarting; invalid snapshots fail closed, and removal or rotation revokes the agent's sessions, route, grants and prepared replies. Distinct SK keys alone do not prevent impersonation.
- `POST /api/voiceml/token` requires both bearer and CSRF authentication and sends `Cache-Control: no-store`; all `/api` responses use `no-store`. Sessions and grants expire; logout revokes them. Carrier media links already handed to a carrier are the exception: they expire on their own.
- Sign-in is limited to the VoiceML accounts in `VOICEML_ALLOWED_ACCOUNT_SIDS` when it is set, is rate-limited per client address, and is capped by `SESSION_MAX_ACTIVE`. The account is checked before any credential is used.
- `SCV_SCRT_BASE_URL`, `SCV_ORG_ID` and `SCV_CALL_CENTER_NAME` pin the Salesforce side on the server. When set they replace whatever the browser sends, so a session cannot direct the telephony-integration key elsewhere. Without `SCV_ORG_ID` or `SCV_ALLOWED_ORG_IDS` every SCRT route answers `503 SCRT_NOT_CONFIGURED`.
- A session may update or transcribe only Voice Calls it created itself, and updates are limited to the fields the connector sends.
- Attachments shown in a thread are derived from the media URLs, never from attachment records a caller supplies: only an upload the media service stored itself is served from disk, and only from inside `MEDIA_STORAGE_DIR`. Media served on the connector's origin carries a sandboxing CSP, renders inline only for passive image/audio/video types, and otherwise downloads.
- SCRT private keys never enter the browser. JWTs are generated per request with the org as issuer and Contact Center internal name as subject.
- VoiceML callbacks require the Twilio-compatible HMAC signature over the exact external URL and sorted form parameters.
- Recording playback uses an independent HMAC secret and a separate expiring grant.
- Express sets a Salesforce `frame-ancestors` policy, `nosniff`, no-referrer, cross-origin resource policy, and microphone permissions policy. Its CSP includes `data:` sounds, configured VoiceML HTTPS EndpointEvents origins, and WSS; the org still needs matching CSP/iframe microphone configuration.
