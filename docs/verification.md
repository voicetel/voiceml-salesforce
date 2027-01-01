# Verification and remaining work

Setting up a new environment? Follow the [Salesforce setup guide](salesforce-setup.md) before the live checks below.

> **Live verification is still required.** Automated tests use fakes and local HTTP servers; they do not prove VoiceML/TwiML application behavior, PSTN audio, Salesforce rendering, recording/callback correlation, agent-configuration rotation in a deployed service, or production network behavior. Do not enable users or claim a production-ready call path until the checklist below passes in a real org and VoiceML account.

## Automated verification

### Browser and CI checks

With Node 22.13+ and dependencies installed, run:

```bash
npx playwright install --with-deps chromium --only-shell
npm run verify:latest
```

On pushes, pull requests and a daily schedule, CI fetches `@voicetel.com/voiceml-rtc@latest` directly from npm, prints the resolved version and runs lint, Vitest, the production build and Chromium checks. Unit tests check the real SDK’s calling API and error codes as well as the connector’s behavior with fakes. Installation fails if npm cannot resolve the SDK and its peer dependencies. `npm ci` alone installs the committed lockfile snapshot; `npm run verify:latest` refreshes just the SDK in the working install without updating that snapshot. `npm run verify` tests whatever is already installed.

The browser test uses an in-memory database, disposable credentials, a simulated REST response and a WebSocket registrar inside Playwright. It checks rejected credentials, standalone registration through the bundled RTC SDK, the per-identity tab lock, redirect, browser storage, logout and server-side revocation. A simulated Salesforce parent loads both frames to verify the login acknowledgement and credential clearing. The embedded event stream is stubbed. No service credentials are required. `npm run check` still works without Chromium.

### Opt-in staging verification

Use a trusted, isolated staging deployment and a dedicated agent with no live traffic, queued replies or other active tabs. Signing in registers a real Device and can resume pending messaging work. The check does not initiate calls or messages.

1. Configure a GitHub `staging` environment restricted to `main`, with required reviewers. Set environment variable `VERIFY_ORIGIN` to the connector HTTPS origin without a trailing slash. Set environment secret `VERIFY_AGENT_JSON` to a JSON object with `accountSid`, `baseUrl`, `identity`, `agentAccessKey`, `callerId`, and `apiKey` when the REST key is not server-managed. Use test credentials and a dedicated test DID.
2. Run **Verify staging registration** manually on `main` in GitHub Actions. Alternatively inject those two variables from a secret manager and run `npm run verify:staging` locally. Keep Playwright debug logging disabled to avoid exposing credentials. The runner needs access to the staging origin and RTC network.
3. Confirm registration, readiness and logout passed. The test attempts server logout on failure after receiving a session. A killed run may leave a session until expiry. This tests the deployed standalone site; Salesforce rendering, audio, callbacks and messaging still need the checklist below.

Before Salesforce deployment, run `npm run verify:metadata` with `ALLOW_DEV_CONNECTOR_URL` unset to catch development URLs. This separate preflight intentionally fails on the repository's loopback template. Then validate against the target org.

### Unit and integration checks

Run from the repository root:

```bash
npm run lint
npm test
npm run build
# or all three:
npm run check
```

Coverage is available with:

```bash
npm run test:coverage
```

Run `npm test` for the current count and `npm run lint` for the current lint result. This guide deliberately does not hardcode a potentially stale test-count badge.

The suite covers:

- Salesforce call capabilities, confirmed hold/resume results, failed changes and hangup during hold.
- Outbound/inbound call lifecycle, far-end termination, busy rejection, wrap-up, and suppression of duplicate base-SDK events.
- Far-end `REFER` transfer: fake Call `reconnecting`/`reconnected` with changed or missing `CallSid` and changed `From` re-syncs the same connected Salesforce call and contact, registers the replacement provider SID and emits `CALL_UPDATED`; a refused transfer leaves the restored call unchanged; no second Voice Call or hangup is published.
- The official RTC adapter boundary: `Device` registration, token refresh, `Call` connect/accept/reject/disconnect/mute, DTMF validation, remote-audio ownership, `Call.hold()` and `Call.isOnHold()`.
- Transactional first-login commit/rollback, replacement-login rejection during sessions or active calls, private committed-identity protection, pending start/stop invalidation, concurrent-start suppression, and disconnect-then-error accept-failure ordering.
- Standalone registration-before-redirect, iframe request-ID acknowledgements and bounded timeout cleanup, explicit duplicate-login failure responses, logout/init serialization with bounded stop plus revocation and immediate local API/storage/agent cleanup, stale-init result handling, registered-candidate enforcement, activation-gated incoming calls, candidate-provider use for registration-time token expiry, queued asynchronous `updateToken()` failure handling, and permanent Device error retry cancellation/latching.
- Incoming `AccountSid` enforcement (603 rejection of another account's leg, backend `ACCOUNT_MISMATCH`), trusted per-agent `sipDomain`/`sipServer` validation, delivery with the token and to the `Device`, edge-change reauthentication, and CSP admission of configured edges.
- The per-identity tab lock against Node's Web Locks implementation (blocked second tab without a token mint, takeover after release, lock hand-off across a superseded start, release on failure and SDK destroy), `closeProtection`, takeover after waiting (including a lost race and cancellation on logout), and orphaned Voice Call closing (own untracked calls, `keep`, other sessions only without a live stream and after the restart grace, logged-out sessions, retry after failure, cleanup before activation with a bounded wait).
- The `npm run agents` CLI: one-time access keys stored only as hashes, secrets never from argv, owner-only atomic writes, refusal to write configurations the connector rejects, and no secrets in list output or JSON errors.
- Late binding of the actual `Call.parameters.CallSid` after connect/ringing/accept, including an initially null outgoing SID and provider-event lookup by real Call SID without relying on a local adapter session ID.
- Case-sensitive outgoing `To`/`From`/`VendorCallKey` parameters, per-call `rtcConfiguration` ICE refresh, deferred per-call `rtcConstraints` microphone selection, and Opus-first codec preferences.
- RTC access-token claims, expiry/TTL bounds, bearer+CSRF protection, `no-store` API/token responses, and sealed server-side credentials.
- `VOICEML_AGENTS` parsing and required entry fields, distinct signing-key and access-key-hash enforcement, identity/account matching, SHA-256 plus timing-safe agent-access-key verification, cross-identity raw-key rejection, public-session redaction, and configuration-change reauthentication at token minting.
- Session/API authentication tests for REST `apiKey` validation/use, raw `agentAccessKey` verification, ignored non-authoritative browser RTC configuration, and public-response redaction. The six-field form (with optional server-managed REST key) and cleared form controls are separate live-check items below.
- Browser v2 session serialization that excludes the REST key, agent access key, signing material, RTC tokens and TURN credentials, plus removal of legacy v1 credential storage on load.
- SCRT RS256 issuer/subject and endpoint/payload shapes, including removal of the internal `tenant` envelope from update/transcript bodies.
- VoiceML Basic auth, JSON paths, recording-control form bodies, WAV URLs, optional SIP-domain recording helpers, and base-URL restrictions.
- Agent sessions, CSRF checks, expiration, logout, and grant revocation.
- Signed recording-link creation, tamper/expiry rejection, public Range streaming, and absence of session tokens in playback URLs.
- VoiceML HMAC validation, callback normalization, retry deduplication, the agent's event log and resume by `Last-Event-ID`, and SSE delivery.
- SMS/MMS form serialization, upload validation, signed grants, and byte-range downloads.
- Inbound MMS normalization, duplicate suppression, pending delivery receipts, and history sync.
- STOP/START/HELP behavior and shared opt-out scope.
- Salesforce OAuth claims/token caching, text and attachment interaction payloads, AgentWork creation, delivery acknowledgement, attachment re-hosting, and Pub/Sub replay.
- The voice adapter built with its real defaults (no injected id generator or publishers), standalone readiness, and the SDK's status and hangup contracts.
- Multipart interaction bodies through a real HTTP server, CloudEvent payload decoding, Pub/Sub flow control and resume, and webhook acknowledgement before Salesforce forwarding.
- Sign-in allowlisting, rate limiting and session caps, server-side SCRT tenant pinning, media download disposition, grant reuse, date ordering, bounded history sync, and the maintenance sweep.
- The state database: sealed values that reject tampering and a changed key, transactions that commit as a whole or not at all, expiry, and a connector restart at the store, bridge and HTTP level.
- Durable callback routes (stable URL and route event log across logout and re-sign-in), failed-job retention/replay API, capability-gated multi-call controls, RTC text ingress/receipts/Salesforce reply routing, console utility bridge actions, and RTC diagnostics/video/hardware/text adapter boundaries.
- Internal same-agent Device handoff with synthetic Devices: registration transfer without dual registration, single-call source ownership enforcement and incoming-call refusal during handoff, selected-microphone gating, one local session/PhoneCall, sequence-ordered provider SID registration with pending-link completion, cross-call conflict rejection, durable old-SID aliases for recording and transcription, stale-update suppression, unsupported and cross-account refusal, rollback notification, repeated handoff, in-flight token refresh and construction-time ICE policy, target text handlers, stale source-dialog suppression and retired-device cleanup. Public RTC state reports handoff disabled pending live verification; no agent-facing handoff command or button is enabled by these tests.

These tests do **not** turn the optional SIP-domain recording helpers into browser signalling, and they do not prove that a tenant’s server-fixed TwiML application maps `From` to caller ID or that recording/transcription callbacks correlate correctly. Those remain live checks.

## Not yet verified live

The following require credentials and infrastructure outside this repository and have **not** been performed:

- Deployment into a Salesforce scratch org.
- Salesforce Contact Center initialization and custom login rendering with exactly the six current fields.
- Real official-SDK registration, PSTN audio in both directions, NAT/TURN behavior, EndpointEvents delivery, and browser CSP/microphone behavior.
- Real SCRT Voice Call creation/update, recording playback in the Voice Call UI, and transcription display.
- A real far-end `REFER` transfer against a VoiceML/TwiML-routed call, including a refused target and a direct-extension target, confirming provider Call SID re-registration, caller identity display and `CALL_UPDATED` behavior in Salesforce.
- A live outgoing TwiML application pass proving case-sensitive `To`, `From`, and `VendorCallKey` handling, explicit `From` caller-ID behavior, and real Call SID timing/correlation.
- Explicit paired-device handoff is implemented only behind synthetic tests and is **not enabled for agents**. It still needs live Salesforce/VoiceML evidence for registration transfer, call identity and callback correlation, media isolation, rollback, repeated handoff, token refresh, and unexpected tab closure.
- Deployed `VOICEML_AGENTS` removal/rotation behavior, including reauthentication after account, signing key/secret, outgoing application, or access-key-hash changes.
- A live pass proving VoiceML Message StatusCallback signatures against the connector validator (the platform signs them), required before delivery-receipt verification can pass.
- Salesforce MessagingChannel, ConversationChannelDefinition, Interaction API, AgentWork, and Pub/Sub delivery.
- Recording finalization and callback delivery for the actual VoiceML/TwiML call path, including any separately administered optional SIP-domain recording workflow.
- Production-scale load. Multi-replica deployment is unsupported.

## Live checklist

Use a scratch org and the platform’s dedicated real test numbers. Do not invent 555-style destinations and do not use production customer numbers.

### Setup and authentication

- [ ] Deploy metadata with `sf project deploy validate` followed by a successful deployment.
- [ ] Import the Contact Center with the correct public certificate and vendor API name.
- [ ] Configure two agents with distinct `VOICEML_AGENTS` identities and signing keys, matching account bindings, server-fixed outgoing application SIDs, and separate high-entropy raw access keys; store only each key’s SHA-256 hash and use two real test DIDs.
- [ ] Verify a wrong `agentAccessKey` or mismatched `accountSid` fails with `AGENT_ACCESS_DENIED`, and an unknown identity fails with `IDENTITY_NOT_ALLOWED`. Confirm distinct signing-key entries are enforced and unique SK keys are not being treated as the sole authentication boundary.
- [ ] Confirm the browser login shows `accountSid`, `baseUrl`, `identity`, `agentAccessKey`, `callerId` and REST `apiKey`. Test a blank REST field with and without a server-managed key. Only the configured agent should succeed. The signing secret stays on the server; the signed JWT carries the signing-key and outgoing application SIDs.
- [ ] Deploy `voiceMlRtcUtility` to the console app utility bar with `connectorUrl` set to `/utility`. Confirm it reaches the already signed-in connector, runs diagnostics without an early microphone prompt, does not register a second Device, and offers/withholds multi-call and video controls from the reported SDK capabilities.
- [ ] Verify the agent callback URL stays usable across logout, a new sign-in and a connector restart, and expires after `CALLBACK_ROUTE_TTL_SECONDS`. Confirm late signed recording/transcription callbacks correlate without an active browser session.
- [ ] With `OPERATOR_API_TOKEN` set, confirm `GET /api/admin/jobs` lists failed/queue-full jobs without message bodies or secrets, and replay is refused for non-failed jobs and does not duplicate an in-flight request. Confirm the endpoint is refused without the bearer token.
- [ ] Confirm the REST key and raw agent access key are cleared after login and neither they nor signing material, RTC tokens or TURN credentials appear in v2 browser storage. Confirm legacy v1 credential storage is removed on load and public session responses redact the REST key, raw agent access key, signing secret and `accessKeySha256`.
- [ ] Attempt a replacement login during an active call and during a pending start; confirm it is rejected without changing the current Device, API session, storage or callback stream. Sign out and verify a first login commits only after registration, while a failed registration/commit rolls back cleanly. Confirm standalone redirect occurs only after registration, iframe login waits for its request-ID acknowledgement, a duplicate pending message receives an explicit failure, and a missing acknowledgement times out and re-enables the form. Start logout during init and verify the newer operation waits for cleanup and requires a fresh session; stall the server logout request and Device stop independently and confirm local API/storage/agent cleanup still occurs, `initialized` becomes false, and init unblocks after the bounded wait. Schedule a transient token retry, emit a permanent Device authentication error, and confirm the timer is cancelled and later expiry notices do not retry. Emit an incoming call during candidate refresh and confirm it is rejected until outer activation. Open a second Salesforce console tab for the same agent and confirm it does not register and shows "active in another tab"; close the first tab and confirm a tab with a saved session (a duplicated tab) takes over and reports login, while a blocked fresh sign-in fails cleanly. Confirm a standalone tab and the Salesforce tabs do not share the lock (documented partition limit).
- [ ] Set `VOICEML_TOKEN_TTL_SECONDS` deliberately (default 3600, minimum 120, maximum 86400). Verify token responses require bearer+CSRF, use `Cache-Control: no-store`, and return `token`, `expiresAt`, `identity`, `accountSid`, `iceServers` and, when configured, `sip`. Verify other `/api` responses also use `no-store`. Confirm the refresh lead follows actual expiry and a transient token-endpoint failure recovers with backoff, while a 401/403 is not retried.
- [ ] Remove or rotate each server binding in a controlled deployment test—account, signing key/secret, outgoing application, and access-key hash—and confirm the next token mint requires reauthentication after the updated configuration is loaded.
- [ ] Configure the server-fixed outgoing `AP…` TwiML application and its recording/transcription callbacks. Confirm it deliberately uses case-sensitive `To`, `From`, and `VendorCallKey`, and explicitly applies `From` when it is the intended caller ID.
- [ ] Confirm the connector loads with no mixed-content, CSP, CORS, EndpointEvents, WSS, or microphone-permission errors; verify `data:` sounds and the configured VoiceML HTTPS/WSS origins are allowed.
- [ ] Verify the two SDK STUN defaults and any configured TURN entries, then place a call after an ICE/TURN refresh to confirm the new list is passed through per-call `rtcConfiguration`.

### Outbound

- [ ] Click-to-dial from a Salesforce contact creates one ringing Voice Call and one official-SDK Call running the server-fixed TwiML application.
- [ ] The application receives exactly `To`, `From`, and `VendorCallKey`; verify the destination, explicit caller ID, and correlation key on the VoiceML side.
- [ ] The outgoing Call SID may be null immediately after connect; confirm the adapter later captures the actual `Call.parameters.CallSid` after ringing/accept and does not synthesize one locally.
- [ ] Answering the real callee produces `CALL_CONNECTED` once and audio in both directions; remote audio is played by the SDK.
- [ ] Mute suppresses agent audio only; unmute restores it.
- [ ] Verify Hold becomes available on connection. Confirm the far end stops hearing the agent on hold, then verify two-way audio after resume. Repeat while muted and confirm resume preserves mute. Check both Salesforce and standalone controls.
- [ ] DTMF accepts only `0-9`, `*`, `#`, and lowercase `w`; confirm `A-D` are rejected and any delivery failure is observed on the Call `error` event because `sendDigits()` returns `void`.
- [ ] With call waiting unavailable, or the first call still ringing, verify a second incoming call is declined with `486` and creates no second Voice Call. With one connected call and call waiting available, verify the second call is offered. A third simultaneous inbound call should receive `486`.
- [ ] Agent and far-end hangup each produce one terminal event and one completed SCRT record with correct duration.

### Inbound

- [ ] An inbound DID call arrives through the official SDK and creates one Voice Call with the expected caller/called values and actual provider Call SID.
- [ ] Accept answers media through `Call.accept()`; decline rejects through `Call.reject()` without a duplicate hangup event.
- [ ] Microphone selection is applied only on dial/answer through per-call `rtcConstraints`; hidden-iframe initialization does not prompt early.
- [ ] Reload during a call: the browser asks for confirmation (`closeProtection`). After confirming, the call ends, and once the tab registers again the Salesforce Voice Call is marked inactive with an `endTime`. Repeat by closing the tab mid-call and signing in again in a new tab. Repeat with a connector restart mid-call and confirm a live call in another tab is **not** closed. Media recovery across a reload is not supported.
- [ ] Place and receive calls with a custom `sipDomain`/`sipServer` on one agent, with `SOFTPHONE_WSS_ORIGINS` set, and confirm registration, two-way audio and that the CSP admits the edge. Change the edge and confirm the agent is asked to sign in again.
- [ ] Confirm VoiceML sends `AccountSid` on incoming client legs, and that it matches the agent's account.
- [ ] With `device.capabilities.multiCall/callWaiting/swap/consult` supported, verify a second outbound call, a waiting inbound call, swap, and consult/cancel in both the console utility and Salesforce where controls are available. Confirm unsupported transports keep the capacity/`486` behavior.
- [ ] Verify audio diagnostics, microphone/speaker self-tests, Media Session mute/hangup, and video start/stop with remote video display from the utility. Confirm denied/failed video leaves audio intact and tracks stop on stop, hangup and logout.

### Explicit Device handoff (not enabled)

Use a dedicated test agent and the platform's dedicated real test numbers. Keep the agent-facing command and utility button hidden or disabled until every applicable item has sanitized evidence recorded here.

- [ ] With two Devices for the same identity and account, confirm the source unregisters before the target registers, there is no intentional dual registration or second connector tab lock, and the target becomes the sole registered Device after the takeover. Inspect the SDK Contact lock handoff and confirm the retired source Contact is released when the old dialog closes. Verify unsupported source/target capabilities remain hidden or return a typed unsupported result without changing the call. Confirm a second active call on the source Device and a selected-microphone configuration are refused without unregistering or creating a target.
- [ ] Hand off an open inbound and outbound call. Confirm the same Salesforce `voiceCallId`, `vendorCallKey` and local session remain active, with one call and no duplicate `CALL_CONNECTED` or `HANGUP`; confirm any provider Call SID/party change publishes `CALL_UPDATED` and recording/transcription callbacks correlate to both the replacement SID and retained old-SID aliases. Delay an older registration and confirm it cannot move the link backward or publish over a newer SID. Confirm pending registrations complete when the Voice Call link arrives, cross-call and unverified historical aliases are refused, and verified old-SID transcription remains deliverable after the browser record is gone.
- [ ] Confirm the old dialog is isolated with no dual audio, a refused target restores the source call and registration, a repeated handoff uses the new Device for subsequent controls, and an in-flight target token refresh completes before commit (or retries through the committed Device) without another registration or cross-account credential acceptance. Confirm target text handlers and receipts continue after handoff, and that ICE changes during takeover affect subsequent calls only while the handed-off Call retains its construction-time list.
- [ ] Inspect browser and connector logs, events and v2 browser storage: no RTC access token, reconnect/`connectToken` credential, TURN credential or agent session credential may appear.
- [ ] Separately record unexpected tab closure and reload during and after handoff, including source/target closure, `closeProtection`, call termination and orphaned Voice Call cleanup. Do not claim automatic media recovery or tab-to-tab handoff from this test.
- [ ] Record SDK version, browser, Salesforce org and VoiceML call-flow evidence here before exposing a native or console utility control. If any check is unavailable, leave the capability hidden or disabled.

### Far-end transfer

- [ ] Place an established outbound or inbound call through the official SDK. Have the far end send a `REFER` to a second test number or extension while the agent call is open. Confirm the call stays connected, `reconnecting` then `reconnected` are observed, the Salesforce call remains the same `voiceCallId`/connected `PhoneCall`, its displayed party/contact updates to the transfer target, and `CALL_UPDATED` is published once with no second `CALL_CONNECTED`, `HANGUP` or Voice Call.
- [ ] Confirm the new provider Call SID is registered for the same `vendorCallKey` and that subsequent recording/transcription callbacks and agent controls use it. For a transfer to a direct extension with no Call SID, confirm the old SID is cleared and controls still work through the local session.
- [ ] Repeat with a target that refuses the INVITE (for example busy or decline). Confirm the SDK raises the non-fatal error then `reconnected` with the previous `parameters`, the Salesforce call/contact stay on the original party, and no `CALL_UPDATED`, registration or duplicate hangup occurs.
- [ ] Record the SDK version, browser, platform call flow and sanitized evidence here before relying on far-end transfer behavior.

### Recording and transcription

- [ ] Start/pause/resume recording works only on a VoiceML/TwiML-owned call layer that supports it, using the real Call SID; an initially unavailable SID is handled accurately.
- [ ] Validate recording finalization, both tracks where applicable, and callback correlation against the actual server-fixed VoiceML/TwiML application. Do not infer this from the optional SIP-domain REST helpers or from a direct-device derivation.
- [ ] A duplicate VoiceML recording callback produces no duplicate SCRT update.
- [ ] Recording playback works in Salesforce, including seeking via HTTP Range, and fails after grant expiry.
- [ ] Playback URLs and Salesforce/browser logs contain no REST key, raw agent access key, signing material, RTC token, TURN credential, or agent session token.
- [ ] Final utterances appear once per track; partials do not become duplicate final messages.
- [ ] During a browser disconnect, verify replay of retained events after `Last-Event-ID`. Check what happens if the session expires or the newest 1,000 retained events no longer cover the disconnect.
- [ ] Restart the connector during a call: the agent stays signed in while its `VOICEML_AGENTS` binding remains unchanged, recording and transcript callbacks that arrive meanwhile are delivered on reconnect, and the Voice Call can still be completed. Validate the live call path rather than assuming restart recovery restores browser media.

### Messaging

- [ ] Send a text-only SMS and a media-only MMS, then verify `MessageSid`, delivery status, and attachment playback through a fresh signed grant.
- [ ] With an RTC extension text endpoint configured, send a text to the registered Device, verify one durable inbound thread/interaction, and reply from Salesforce confirming the reply uses `Device.messages.send()` on the bound RTC conversation rather than the REST path. Verify `sent`, `delivered`, `read` and `failed` receipts update the thread and only `delivered` acknowledges Salesforce delivery.
- [ ] Deliver the same inbound MMS twice and confirm one message, one interaction, and one work item.
- [ ] Verify STOP returns 21610 on the next send, START re-enables it, and HELP does not change opt-out state.
- [ ] Verify text and attachment interactions with real timestamps and correct byte lengths.
- [ ] Reply from Salesforce through Pub/Sub and confirm the agent’s attachment is downloaded with OAuth, re-hosted, and sent as a repeated `MediaUrl`.
- [ ] Confirm `sent`, `failed`, and `undelivered` do not produce acknowledgements; `delivered` produces exactly one, and SMS produces no read receipt.
- [ ] Verify actual `sent`, `failed`, `delivered`, and `undelivered` callbacks against the connector’s HMAC validator with a dedicated test number.
- [ ] Restart the connector while Salesforce is down; confirm a queued inbound message is forwarded when Salesforce returns, and a waiting reply is sent when an agent signs in. Exercise a full queue and an interrupted send separately; check operator logs for dropped jobs and check for repeated sends after ambiguous provider responses.

### Remaining production work

- [ ] Live check of restart recovery with agents signed in: verify unexpired sessions, durable callback routes, links, retained events, threads and queued jobs. Check replay and deduplication under normal restart conditions. SQLite recovery does not guarantee exactly-once delivery to external services.
- [ ] Exercise [agent provisioning and rotation](salesforce-setup.md#11-maintain-agent-access) with `npm run agents` on the deployed service. Confirm only the service user can read the file and verify the provider-side signing key, TwiML application and per-agent callback route configuration separately.
- [ ] Run the operator `GET /api/admin/jobs` and replay flow against a deliberately failed forwarding job; confirm failure metadata is safe and replay recovers the job without duplicate sends under normal provider responses.
- [ ] Validate any optional SIP-domain recording/transcription workflow separately, including offline transcription if that deployment requires it; it is not the browser RTC signalling architecture.
- [ ] Verify the P1–P7 VoiceML behaviors in [the transfer and conference design](transfer-conference-design.md) live. Exercise `POST /api/voiceml/calls/:callSid/transfer`, `/conference`, `/participants`, participant hold/mute/remove, and supervision; confirm TwiML redirects, leg lookup, callbacks, recording continuity and cleanup.
- [ ] Verify hold survives ICE recovery, a refused resume leaves the call held, and a hangup during hold ends the call exactly once.
- [ ] Enable Cloudflare TURN (`TURN_CLOUDFLARE_*`) where the target agent networks require it, and verify a call on a UDP-blocked network, including one placed after generated credentials would have expired (the per-call ICE refresh).
- [ ] Complete live messaging verification of the signed StatusCallbacks.
