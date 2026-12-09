# Verification and remaining work

## Automated verification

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

The suite covers:

- Salesforce configuration and capability DTOs.
- Outbound/inbound call lifecycle, far-end termination, busy rejection, wrap-up, and suppression of duplicate base-SDK events.
- Real SIP adapter behavior: registration, outbound INVITE creation, incoming INVITE events, remote audio, hold re-INVITE completion, mute/hold interaction, DTMF, and termination method selection.
- Deterministic VoiceML Call SID correlation and provider-event lookup without a SIP.js session ID.
- SCRT RS256 issuer/subject and endpoint/payload shapes, including removal of the internal `tenant` envelope from update/transcript bodies.
- VoiceML Basic auth, JSON paths, recording-control form bodies, WAV URLs, SIP-domain recording, and base-URL restrictions.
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

## Not yet verified live

The following require credentials and infrastructure outside this repository and have **not** been performed:

- Deployment into a Salesforce scratch org.
- Salesforce Contact Center initialization and custom login rendering.
- Real SIP registration, PSTN audio in both directions, and NAT behavior.
- Real SCRT Voice Call creation/update, recording playback in the Voice Call UI, and transcription display.
- A live pass proving VoiceML Message StatusCallback signatures against the connector validator (the platform signs them), required before delivery-receipt verification can pass.
- Salesforce MessagingChannel, ConversationChannelDefinition, Interaction API, AgentWork, and Pub/Sub delivery.
- Direct registered-device recording finalization and callback delivery.
- Multi-replica behavior (the connector is single-replica) and production-scale load.

## Live checklist

Use a scratch org and the platform’s dedicated real test numbers. Do not invent 555-style destinations and do not use production customer numbers.

### Setup

- [ ] Deploy metadata with `sf project deploy validate` followed by a successful deployment.
- [ ] Import the Contact Center with the correct public certificate and vendor API name.
- [ ] Configure two agents with separate SIP identities and two real test DIDs.
- [ ] Enable recording on the test SIP domain/workflow and configure the per-agent callback URL.
- [ ] Confirm the connector loads with no mixed-content, CSP, CORS, or microphone-permission errors.

### Outbound

- [ ] Click-to-dial from a Salesforce contact creates one ringing Voice Call and one SIP dialog.
- [ ] Answering the real callee produces `CALL_CONNECTED` once and audio in both directions.
- [ ] Mute suppresses agent audio only; unmute restores it.
- [ ] Hold sends a successful re-INVITE and pauses media; resume restores it.
- [ ] DTMF arrives at the expected IVR digits.
- [ ] A second initial INVITE receives 486 and creates no second Voice Call.
- [ ] Agent and far-end hangup each produce one terminal event and one completed SCRT record with correct duration.

### Inbound

- [ ] An inbound DID call creates one Voice Call with the expected caller/called values.
- [ ] Accept answers media; decline rejects the INVITE without a duplicate hangup event.
- [ ] Salesforce replay after a page/connector reload does not duplicate or lose the active call.

### Recording and transcription

- [ ] Start/pause/resume recording works on a FreeSWITCH-owned call, or is rejected accurately when that layer does not own the call.
- [ ] A direct registered-device call is captured through SIP-domain recording, with both tracks present.
- [ ] A duplicate VoiceML recording callback produces no duplicate SCRT update.
- [ ] Recording playback works in Salesforce, including seeking via HTTP Range, and fails after grant expiry.
- [ ] Playback URLs and Salesforce/browser logs contain no tenant API key or agent session token.
- [ ] Final utterances appear once per track; partials do not become duplicate final messages.
- [ ] Events arriving during an agent disconnect replay in order, and a browser that reconnects receives exactly what followed the last event it had.
- [ ] Restart the connector during a call: the agent stays signed in, recording and transcript callbacks that arrive meanwhile are delivered on reconnect, and the Voice Call can still be completed.

### Messaging

- [ ] Send a text-only SMS and a media-only MMS, then verify `MessageSid`, delivery status, and attachment playback through a fresh signed grant.
- [ ] Deliver the same inbound MMS twice and confirm one message, one interaction, and one work item.
- [ ] Verify STOP returns 21610 on the next send, START re-enables it, and HELP does not change opt-out state.
- [ ] Verify text and attachment interactions with real timestamps and correct byte lengths.
- [ ] Reply from Salesforce through Pub/Sub and confirm the agent’s attachment is downloaded with OAuth, re-hosted, and sent as a repeated `MediaUrl`.
- [ ] Confirm `sent`, `failed`, and `undelivered` do not produce acknowledgements; `delivered` produces exactly one, and SMS produces no read receipt.
- [ ] Verify actual `sent`, `failed`, `delivered`, and `undelivered` callbacks against the connector’s HMAC validator with a dedicated test number.
- [ ] Restart the connector while Salesforce is down; confirm an inbound message is forwarded exactly once when Salesforce is back, and that a Salesforce reply that was waiting is sent when an agent signs in.

### Remaining production work

- [ ] Live check of restart recovery with agents signed in: sessions, recording and media links, threads, queued events and Salesforce forwarding survive a restart, and nothing is delivered twice. (Covered by automated tests; not yet exercised on a deployed connector.)
- [ ] Add administrative per-agent SIP provisioning and application callback management.
- [ ] Add offline transcription for direct-device recordings.
- [ ] Verify transfer/conference/supervision against real VoiceML behavior before enabling those capabilities.
- [ ] Enable Cloudflare TURN (`TURN_CLOUDFLARE_*`) where the target agent networks require it, and verify a call on a UDP-blocked network, including one placed after generated credentials would have expired (the ICE refresh).
- [ ] Complete live messaging verification of the signed StatusCallbacks.
