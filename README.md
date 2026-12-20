# 📞 VoiceML for Salesforce Service Cloud Voice

**A self-hosted VoiceML partner-telephony and messaging connector for Salesforce, with official VoiceML RTC SDK WebRTC calling, Voice Call records, recording playback, transcription events, and SMS/MMS conversations.**

This repository connects Salesforce Omni-Channel and Service Cloud Messaging to VoiceML without Twilio Flex, TaskRouter, or Salesforce’s simulated telephony demo. Agents work in Salesforce’s standard softphone and messaging UIs, or the included standalone conversation UI. Browser voice signalling and WebRTC media are owned by the official `@voicetel.com/voiceml-rtc` 0.4.2 `Device`/`Call` SDK and travel directly between the agent’s browser and VoiceML; Express does not proxy SIP signalling or WebRTC media. SMS/MMS uses VoiceML’s Twilio-compatible Messages API and signed event callbacks.

![Version](https://img.shields.io/badge/version-0.3.0-blue)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-blue)
![License](https://img.shields.io/badge/license-MIT%20%2B%20Commons%20Clause-green)
![Tests](https://img.shields.io/badge/tests-run%20npm%20test-blue)
![Calling](https://img.shields.io/badge/calling-VoiceML%20RTC%20%2F%20WebRTC-blue)
![Messaging](https://img.shields.io/badge/messaging-SMS%20%2F%20MMS-blue)

> **Status:** initial vertical slice. The connector, backend, official RTC adapter, tests, production build, and Salesforce metadata are in place. **Live Salesforce-org, VoiceML/TwiML, PSTN, recording/callback, and network verification is still required before a production rollout.** See [Current limitations](#current-limitations) and [Verification](#verification).

## 📚 Table of Contents

- [🏗️ How it works](#how-it-works)
- [✨ Features](#what-is-implemented)
- [🚧 Current limitations](#current-limitations)
- [📋 Requirements](#requirements)
- [🏁 Quickstart: local development](#quickstart-local-development)
- [⚙️ Configure the connector](#configure-the-connector)
- [🔑 Provision VoiceML and each agent](#provision-voiceml-and-each-agent)
- [📞 Use the connector in Salesforce](#use-the-connector-in-salesforce)
- [🎙️ Configure recording and transcription callbacks](#configure-recording-and-transcription-callbacks)
- [💬 Configure SMS and MMS](#configure-sms-and-mms)
- [🔗 Configure Salesforce BYO CCaaS messaging](#configure-salesforce-byo-ccaas-messaging)
- [🚀 Deploy into Salesforce](#deploy-into-salesforce)
- [🛡️ Production operation](#production-operation)
- [🗺️ HTTP API reference](#http-api-reference)
- [🧪 Verification](#verification)
- [🔧 Troubleshooting](#troubleshooting)
- [📦 Repository layout](#repository-layout)
- [🛠️ Development roadmap](#development-roadmap)
- [📜 Third-party notices](#third-party-notices)
- [⚖️ License](#license)

<a id="how-it-works"></a>

## 🏗️ How it works

There are separate integration planes. Keeping them distinct is important: replacing Salesforce’s SCRT API with VoiceML REST calls, or replacing VoiceML media with Salesforce events, does not produce a working connector.

```text
 Salesforce Omni-Channel / Service Cloud Voice
         │ official @salesforce/scv-connector-base messages
         ▼
 VoiceML browser connector (this repository)
         │
         ├── official @voicetel.com/voiceml-rtc 0.4.2 Device/Call API
         │        SDK-owned WSS signalling + WebRTC audio (Opus-first)
         │        sip.js 0.21.2 is only the SDK's exact peer dependency
         │
         └── HTTPS, expiring agent session + CSRF token
                          │
                          ▼
              VoiceML connector backend
                    Node.js + Express
                     │            │
       AccountSid + API key      │ RS256 telephony-integration JWT
       over HTTP Basic           │ (private key stays server-side)
                     │            │
                     ▼            ▼
              VoiceML REST     Salesforce SCRT
              recordings/messages /telephony/v1
               │                    ▲
               │                    │
               └── signed recording/transcription callbacks
                    → per-agent SSE stream → Voice Call updates
```

- **Salesforce connector protocol:** the official `@salesforce/scv-connector-base` package is consumed **unmodified**.
- **Browser RTC/media plane:** `VoiceMLRtcSoftphone` adapts the official VoiceML RTC `Device`/`Call` API. The SDK owns registration, signalling, WebRTC media/recovery, DTMF transport, and remote audio. The repository-owned custom SIP registration/media/Call-SID derivation/hold stack has been removed; `sip.js` 0.21.2 remains only the SDK’s exact peer dependency.
- **Connector backend:** Express handles sealed agent sessions, short-lived RTC JWT minting/refresh, TURN credentials, Salesforce SCV/SCRT, VoiceML REST recordings/messages, callbacks and grants. It does **not** handle SIP signalling or WebRTC media.
- **Salesforce control plane:** the backend signs SCRT requests with the org’s telephony-integration private key and creates/updates Voice Calls, recording locations, and transcript messages.
- **State:** one sealed SQLite file holds what must survive a restart: agent sessions, grants, each agent's event log, queued Salesforce work and conversation correlation. None of it is kept only in memory. The sealed server session holds the REST key, signing secret and access-key hash; its public return exposes none of them. Browser v2 storage is deliberately much smaller and contains no REST key, agent access key, signing material, RTC tokens, or TURN credentials.

### Messaging control plane

SMS/MMS is deliberately separate from voice calls:

```text
 Agent conversation UI or Salesforce Messaging
         │ authenticated conversation APIs / Pub/Sub
         ▼
 VoiceML connector backend
         │ Messages REST + media grants
         ├──────────────────────────────► VoiceML Messages + delivery receipts
         │ OAuth JWT Bearer + Interaction API
         └──────────────────────────────► Salesforce conversations + AgentWork
```

- `Messages.json` is used for immediate explicit-`From` sends, which enforce opt-out `21610` synchronously.
- Inbound SMS/MMS webhooks and delivery receipts are normalized separately, stored, and pushed to the agent. Each event and the work it owes Salesforce are committed before VoiceML is acknowledged; the forwarding then runs in the background with bounded retries, so a Salesforce outage neither delays the agent nor fails the callback.
- Text interactions use `EntryInteraction`; each MMS attachment uses an `AttachmentInteraction` with real bytes and `contentLength`.
- Salesforce agent replies arrive through Pub/Sub, are deduplicated by replay/entry ID, and are sent back through VoiceML Messages. The subscription keeps its flow-control window full and resumes after the last replay id when the stream drops. A reply is settled as soon as the bridge has recorded it, and the replay id up to which every event has been settled is kept in `SFDC_PUB_SUB_REPLAY_FILE`, so a restart resumes there instead of at the live tip. A reply still being retried, or waiting for an agent to sign in, is held in the state file and sent from there. Salesforce attachments are downloaded with OAuth and re-hosted through the media grant service before being sent to the carrier. Replies use the connector's own callback URL, obey the opt-out check, and appear in the agent's thread.
- Delivery acknowledgements are sent only for `delivered`, never for `sent`, `failed`, or `undelivered`. SMS has no read receipt and none is synthesized.

### Identifier correlation

The connector keeps these identifiers separate and maps them explicitly:

| Identifier | Owner | Used for |
| --- | --- | --- |
| Salesforce `voiceCallId` (`0LQ…`) | Salesforce | SCRT Voice Call updates |
| SCV `vendorCallKey` (`scv-<uuid>`) | This connector | SCRT transcript/realtime-event paths, Salesforce `PhoneCall.callId`, and outgoing `VendorCallKey` |
| VoiceML Call SID (`CA` + 32 hex) | VoiceML | Actual `Call.parameters.CallSid`; recording resources and callback correlation |
| Local adapter session ID (random UUID) | This connector | Only accept/decline/hangup, mute and DTMF controls; never a provider Call SID |
| Recording SID (`RE` + 32 hex) | VoiceML | Recording metadata and playback grants |
| RTC access token | Connector backend | Short-lived official-SDK authentication; returned with `no-store` and not persisted in browser v2 storage |
| Agent session, event-stream, webhook, and playback-grant tokens | This connector | Scoped authentication for each independent flow |

Outgoing calls run the server-fixed TwiML application configured in the agent’s `VOICEML_AGENTS` entry. The adapter deliberately sends case-sensitive `To`, `From`, and `VendorCallKey` parameters. The application must consume those exact names; **`From` is not automatic caller ID** and must be applied explicitly by the VoiceML/TwiML workflow when it is the intended caller ID. The browser does not choose the application.

The adapter captures the actual `Call.parameters.CallSid` after connect/ringing/accept. An outgoing SID may initially be `null`; the local adapter session ID still controls the call while the provider identifier is pending, and an `identified` event binds the real SID later. There is no browser-side SHA256, dialog-hash, or other local Call-SID derivation in the current architecture. Recording and callback correlation therefore depends on the real provider Call SID and must be validated against the live VoiceML/TwiML call path.

<a id="what-is-implemented"></a>

## ✨ Features

### Salesforce connector

- Official `VendorConnector` and `TelephonyConnector` initialization and DTOs.
- Custom login, agent configuration, conservative capabilities, agent status, active-call DTOs, and logout.
- Outbound click-to-dial through the official RTC `Device.connect()` and inbound `Device` `incoming` Call handling.
- Answer, decline, hangup, after-call work, and far-end termination handling through the SDK `Call` API.
- Duplicate-event suppression between Salesforce commands and provider events.
- A second initial call is rejected with status `486` through the SDK rather than creating a second Voice Call.

### Official VoiceML RTC softphone

- `@voicetel.com/voiceml-rtc` **0.4.2** supplies the `Device`/`Call` API; `sip.js` **0.21.2** is only its exact peer dependency.
- The SDK owns registration, reconnects, WSS signalling, WebRTC media/recovery, DTMF transport, and remote-audio playback. Express is not a signalling or media proxy.
- Short-lived RTC JWTs are minted/refreshed by the authenticated backend; the adapter handles `tokenWillExpire` with `Device.updateToken()`.
- Microphone capture is deferred to dial/answer through per-call `rtcConstraints`, not hidden-iframe initialization. Microphone selection is remembered and applied per call.
- Mute/unmute delegates to `Call.mute()`; speaker selection uses the SDK audio helpers, and the SDK owns remote audio.
- **Hold/resume** uses `Call.hold(true)` and `Call.hold(false)` on connected calls. Salesforce and the standalone softphone display the state confirmed by `Call.isOnHold()`.
- DTMF allows only `0-9`, `*`, `#`, and lowercase `w`; `A-D` are removed. `sendDigits()` returns `void`, so delivery failures arrive on the Call `error` event rather than as a delivery promise result.
- Opus-first ordering is preserved with `codecPreferences: ['opus', 'pcmu']`.

### Voice Call records and after-call work

- SCRT Voice Call creation before outbound SDK connect and on inbound SDK `incoming` Call events.
- Correct outbound/inbound initiation method, from/to participants, start/end time, active state, and agent interaction duration.
- SCRT updates after normal completion, decline, far-end hangup, and outbound setup failure.
- Hangup reasons use only the SDK's two values: a call the network fails before anyone answers (busy, no answer) ends with `error`, every other end with `ended`. Free-form provider text is never published.

### Recording

- VoiceML recording start/pause/resume for call layers that support those live controls, using the actual Call SID captured from the SDK; an outgoing SID can initially be `null` and is never synthesized locally.
- Optional SIP-domain recording REST helpers remain for separate administrative deployments. They are not part of browser RTC signalling and do not establish direct-device Call-SID derivation or prove live recording behavior.
- Recording callback normalization and Voice Call `recordingLocation`/duration updates when the real provider Call SID can be correlated. Recording/callback correlation and live behavior still require VoiceML/TwiML validation.
- Short-lived signed playback grants with expiry, logout revocation, and HTTP Range forwarding for seeking.
- Playback URLs contain neither the tenant API key, signing secret, RTC token, nor the agent session token.

### Transcription and event delivery

- Twilio-compatible HMAC validation on VoiceML recording/transcription callbacks.
- Retry deduplication against the agent's event log, which keeps events received while an agent is disconnected and across a connector restart. A reconnecting browser resumes after the last event it received.
- Per-agent server-sent events (SSE) from the backend to the connector.
- Final utterances through SCRT `/messages`; interim events through `/realtimeConversationEvents`.
- Track mapping: events are matched on the agent's own call leg, where `inbound_track` is the audio received from the agent, so `inbound_track` → `HUMAN_AGENT` and `outbound_track` → `END_USER` unless a sender type is supplied.

### SMS and MMS messaging

- Outbound SMS and MMS through VoiceML Messages with explicit sender, optional text, and repeated `MediaUrl` attachments.
- A conversation UI at `/messages` with contact threads, inbound/outbound bubbles, status history, attachment previews/downloads, and STOP/START/HELP indicators.
- Local MMS upload with MIME/size validation, random storage names, and short-lived signed public media URLs; external hosting is not required.
- Inbound message and delivery-receipt normalization, duplicate suppression, pending-receipt handling, and history synchronization.
- STOP/START/HELP classification and opt-out enforcement with `21610` on subsequent sends; no duplicate auto-reply is generated by the connector.
- Media downloads use a non-JSON `Accept` header for byte streams; `SM` and `MM` message SIDs are accepted.
- Optional Salesforce BYO CCaaS bridge with OAuth JWT Bearer authentication, text and attachment interactions, AgentWork correlation, delivery acknowledgements, and Pub/Sub agent replies.
- Attachment re-hosting from Salesforce to connector-controlled signed URLs rather than assuming a Salesforce URL is carrier-accessible.
- A unit and local-integration suite (run `npm test` for the current count) that builds the voice adapter with its real defaults and drives the HTTP API against a local server.

### Durable state

- Agent sessions, recording and media grants, each agent's event log, queued Salesforce work, message threads and Salesforce correlation are kept in one SQLite file (`STATE_DATABASE_PATH`).
- Everything stored is sealed with AES-256-GCM under `STATE_ENCRYPTION_KEY`, including each signed-in agent’s tenant REST API key, RTC signing secret, `accessKeySha256`, server-fixed signing/application configuration, transcript text and message bodies. Public session returns exclude the REST key, signing secret and access-key hash.
- Each record expires on its own; a maintenance sweep removes what has expired.
- A connector restart loses nothing that was acknowledged. Signed-in agents stay signed in, links keep working, queued work resumes, and each agent's stream is sent what arrived meanwhile.

### Packaging and documentation

- SFDX `ConversationVendorInfo` metadata and scratch-org definition.
- Contact Center XML template.
- Architecture, Salesforce setup, and verification guides under [`docs/`](docs/).
- Unit and local HTTP integration tests with no production calls.

<a id="current-limitations"></a>

## 🚧 Current limitations

Read these before deploying:

- Transfer, ad hoc conference, supervisor listen/barge, MOS, HID controls, queue management, and WhatsApp/RCS are not implemented and are disabled in capabilities. [docs/transfer-conference-design.md](docs/transfer-conference-design.md) proposes an application-level design for transfer, conference and supervision, and lists the VoiceML behaviour to confirm first.
- VoiceML signs outbound Message StatusCallbacks with the tenant API key, and the connector verifies that HMAC on every callback; do not disable signature verification in the connector. A live delivery-receipt pass against a real number is still part of the production checklist.
- Hold music depends on the VoiceML platform configuration. Verify hold and resumed audio on the actual call route before rollout.
- Recording controls and callback correlation depend on the actual VoiceML/TwiML call path and the real Call SID. Optional SIP-domain recording REST helpers are not browser signalling and do not prove direct-device recording or transcription behavior; validate those workflows live.
- The connector runs as a **single replica**. Its state is one SQLite file that one process opens at a time. A deployment that needs several replicas behind one address would need a networked database and a way to reach the replica holding an agent's stream; that is not implemented.
- Failures are not reported back to Salesforce: work that keeps failing after its retries is logged and dropped, and a reply nobody can send within a day is forgotten.
- Events reach the browser **at least once**. A callback VoiceML retried, or a stream interrupted as it was written, can repeat an event. The connector's handlers are idempotent where it controls that (a recording update, a message upsert), and a final transcript carries a stable message ID.
- Interim transcript events are delivered live only. A partial result that arrives while the agent is disconnected is not kept.
- `STATE_ENCRYPTION_KEY` cannot be changed in place. The connector refuses to start with a different key. To change it, move the state file aside, which signs every agent out and discards what was stored.
- A lost state file costs what a restart used to: agents sign in again, and work that was queued is gone. Keep it on a persistent disk and back it up with the connector's configuration.
- Expired sessions with their threads, expired grants and correlations, queued work past a day and upload files past `MEDIA_RETENTION_SECONDS` are swept every 10 minutes. A carrier media link for an MMS already sent is not revoked by logout; it expires on its own.
- One registered Device per agent identity per browser is enforced with a Web Lock. A second tab for the same identity does not register; it shows that the agent is active elsewhere and, when it holds a saved session, takes over once the first tab closes, reloads or signs out. The lock is per browser storage partition: Salesforce tabs of one org share it, but a standalone connector tab, another browser profile or another machine does not, so do not sign in to the same identity in those places at once.
- A call does **not** survive a browser reload or tab close: the SDK cannot carry WebRTC media across a page load. The connector warns before a reload or close during a call (SDK `closeProtection`), and the next tab to register for the agent closes the Salesforce Voice Calls left marked active (see [Orphaned Voice Calls](docs/architecture.md#tab-ownership-and-orphaned-voice-calls)). The customer leg itself ends with the browser's media.
- `npm run agents` creates and rotates `VOICEML_AGENTS` entries and access keys in a `VOICEML_AGENTS_FILE`. Creating the VoiceML signing keys, TwiML applications and per-session callback URLs is still done in VoiceML; callback URLs embed a per-session webhook ID, so they cannot be set once per application.
- Agent-configuration removal or rotation blocks subsequent RTC token mints; it does **not** revoke an already-issued JWT or active call. When immediate invalidation is required, revoke the signing key at VoiceML and end active calls rather than relying on the connector's reauthentication check.
- TURN is not bundled. The official SDK’s re-exported default ICE list has exactly two STUN entries: Google `stun:stun.l.google.com:19302` and Cloudflare `stun:stun.cloudflare.com:3478`. `ICE_SERVERS` supplements them. For agents on restrictive networks, configure Cloudflare TURN below: the connector generates short-lived credentials server-side and hands them only to signed-in sessions. Refreshed lists are passed per call through `rtcConfiguration`; there is no login-form ICE/TURN field.
- Salesforce scratch-org validation, live VoiceML/TwiML parameter and caller-ID behavior, Call SID/callback correlation, and live Voice Call recording/transcript rendering require access to actual services and have not been run by `npm test`.

<a id="requirements"></a>

## 📋 Requirements

### Connector host

- Node.js **22.13 or newer** and npm. The state database uses the built-in `node:sqlite`, which Node 22 marks as experimental and reports once at startup.
- A persistent local disk for the state file and for uploaded media.
- HTTPS in every Salesforce deployment. HTTP is only for local development.
- A stable public connector origin, for example `https://salesforce-connector.example.com`.
- Outbound access from the connector host to VoiceML REST and Salesforce SCRT; outbound access from agent browsers to the official SDK’s VoiceML WSS, HTTPS EndpointEvents, STUN/TURN, and WebRTC media endpoints.

### VoiceML

- VoiceML account SID and tenant REST API key. The REST key is entered at login, validated/used by the backend, cleared from the form, and not persisted in browser storage.
- Required server-side `VOICEML_AGENTS` JSON, keyed by identity. Every entry contains `accountSid` (`AC…`), `signingKeySid` (`SK…`), `signingKeySecret`, `outgoingApplicationSid` (`AP…`), and `accessKeySha256` (64 hex), plus optional `sipDomain`/`sipServer`. Signing keys and access-key hashes must be distinct per identity. Set it inline or point `VOICEML_AGENTS_FILE` at a file written by `npm run agents`.
- A SIP domain with registration enabled for each agent identity. By default the SDK registers at `<account-sid>.vml.voice.tel`, which VoiceML resolves to the account's registration-enabled domain. To use a specific domain or edge, set `sipDomain` (and `sipServer`, a `wss://` URL, for any domain outside `<label>.vml.voice.tel`) on the agent's entry. These come only from server configuration because the access token is presented to that edge.
- A separate high-entropy random `agentAccessKey` for each agent, generated with `openssl rand -hex 32`. Give the raw key only to that agent; store only its SHA-256 hash in `VOICEML_AGENTS` (`printf '%s' '<random-key>' | sha256sum`). The server hashes the supplied key and timing-safe compares it, and also requires the account/identity/server-side key/application binding to match. Unique SK keys alone are not the impersonation boundary.
- A server-fixed outgoing TwiML application that deliberately handles case-sensitive `To`, `From`, and `VendorCallKey`; `From` must be explicitly applied if it is the intended caller ID. The login does not ask for the signing-key SID, signing-key secret, or outgoing application SID. The signing secret is never sent to the browser; the server-fixed SID and application appear inside the signed JWT where the SDK requires them.
- `VOICEML_TOKEN_TTL_SECONDS` (default `3600`, minimum `120`, maximum `86400`) and HTTPS VoiceML base URLs allowed by `VOICEML_ALLOWED_BASE_URLS`.
- Real E.164 numbers for testing. Use the platform’s dedicated test inventory; never invent 555-style destinations or use customer numbers.

### Salesforce

- A Salesforce org with **Service Cloud Voice Partner Telephony** enabled.
- Salesforce CLI (`sf`) and a Dev Hub for scratch-org/package work.
- Permission to configure Contact Centers, CSP/trusted sites, Omni-Channel, and agent permission sets.
- An RSA private key and corresponding X.509 public certificate for SCRT telephony-integration JWTs.

<a id="quickstart-local-development"></a>

## 🏁 Quickstart: local development

### 1. Install and verify the project

```bash
npm install
cp .env.example .env
npm run check
```

`npm run check` runs ESLint, the full test suite, and the production Vite build.

### 2. Generate development secrets

```bash
# Private key and self-signed public certificate for Salesforce SCRT.
mkdir -p .secrets
openssl genrsa -out .secrets/scv-private-key.pem 2048
openssl req -new -x509 \
  -key .secrets/scv-private-key.pem \
  -out .secrets/scv-public-certificate.pem \
  -days 365 \
  -subj "/CN=VoiceML SCV Development"

# Independent secret for recording playback grants.
openssl rand -base64 48

# Independent secret that seals the state database.
openssl rand -base64 32

# For each agent, generate a high-entropy raw access key.
# Give the raw key only to that agent; never put it in VOICEML_AGENTS.
openssl rand -hex 32

# Store only the raw key's SHA-256 hash as accessKeySha256.
printf '%s' '<random-key>' | sha256sum
```

Keep `.secrets/` outside source control and do not reuse the production key or recording secret in development. For a stronger deployment, store these in your secret manager rather than a home-directory file. `VOICEML_AGENTS` is server-only configuration: it contains the signing secret and the access-key hash, not the raw agent access key. Avoid putting raw access keys in shell history, logs, or browser storage.

### 3. Edit `.env`

A minimal local configuration looks like this:

```dotenv
HOST=127.0.0.1
PORT=3030
PUBLIC_BASE_URL=https://salesforce-connector.example.com

SCV_PRIVATE_KEY_FILE=/absolute/path/to/.secrets/scv-private-key.pem
SCV_ALLOWED_ORG_IDS=00D000000000000AAA
SCV_PROVIDER_NAME=voiceml

VOICEML_ALLOWED_BASE_URLS=https://voiceml.voicetel.com
# Required for agent sign-in. Replace every illustrative value; add each identity
# with a distinct signingKeySid and its own accessKeySha256. Never store the raw
# agent access key here. This JSON and its signing secret are server-only.
VOICEML_AGENTS='{"agent_1":{"accountSid":"AC<32-hex-digits>","signingKeySid":"SK<32-hex-digits>","signingKeySecret":"replace-with-agent-1-signing-secret","outgoingApplicationSid":"AP<32-hex-digits>","accessKeySha256":"<64-hex-digits>"}}'
VOICEML_TOKEN_TTL_SECONDS=3600
SOFTPHONE_WSS_ORIGINS=
RECORDING_LINK_SECRET=paste-the-openssl-random-value-here
RECORDING_LINK_TTL_SECONDS=300
SESSION_TTL_SECONDS=28800

STATE_DATABASE_PATH=./data/connector.sqlite
STATE_ENCRYPTION_KEY=paste-the-second-openssl-random-value-here

SCV_ALLOW_INSECURE_DEV=false
```

`PUBLIC_BASE_URL` must be the exact HTTPS origin Salesforce and VoiceML can reach. It affects callback signature validation and recording URLs; do not leave it as an internal address in production.

For each `VOICEML_AGENTS` entry, the raw random key given to the agent must hash to that entry’s `accessKeySha256`; the illustrative hash above is not a credential. The server looks up `identity`, requires the entered `accountSid` to match the entry, SHA-256 hashes `agentAccessKey`, and timing-safe compares the digest. The same entry fixes the signing key and outgoing TwiML application. Token minting rechecks the current binding: removing the entry or rotating its account, signing key/secret, application, or access-key hash causes reauthentication after the updated configuration is loaded.

### 4. Start the connector

```bash
npm run dev
```

This starts:

- Express on `http://127.0.0.1:3030` (API);
- Vite on `http://127.0.0.1:8080` (browser connector, proxying `/api` to Express).

Open `http://127.0.0.1:8080` for standalone development. The standalone buttons call the same adapter methods that Salesforce uses. A standalone tab has no Salesforce contact center, so SCRT Voice Call records are skipped there. Use **Sign out** before switching agents or renewing a session. Open `http://127.0.0.1:8080/messages` for SMS/MMS conversations, uploads, delivery status, and callback configuration.

For Salesforce, put both services behind one HTTPS origin and set that origin in `ConversationVendorInfo`. `npm run build && npm start` serves the built client and API together from Express, so no separate Vite process is needed.

### 5. Sign in

The login page has exactly six fields. The REST credential and the agent access key are different secrets and must not be interchanged.

| Field | What to enter | Storage behavior |
| --- | --- | --- |
| `accountSid` | VoiceML `AC…` tenant SID | Public account state; must match the identity’s server-side `VOICEML_AGENTS` entry and the account allowlist |
| `apiKey` | Tenant VoiceML **REST** API key | Validated and used by the backend; held in the sealed server-side session, cleared from the form, and never persisted in browser storage |
| `baseUrl` | Normally `https://voiceml.voicetel.com` | Must match `VOICEML_ALLOWED_BASE_URLS`; public session state |
| `identity` | Agent’s unique RTC identity (`1–121` letters, digits or underscores) | Must be a key in the required server-side `VOICEML_AGENTS` object; public session state |
| `agentAccessKey` | The agent’s high-entropy random access key, generated with `openssl rand -hex 32` | The server SHA-256 hashes it and timing-safe compares it with `accessKeySha256`; cleared from the form and never persisted in browser storage. Give the raw key only to the agent; store only its hash |
| `callerId` | Agent’s authorized E.164 caller ID | Public tab-scoped call configuration; sent as outgoing `From`, but is not automatic caller ID until the server-fixed TwiML application applies it |

The login does not ask for `signingKeySid`, `signingKeySecret`, or `outgoingApplicationSid`. The signing secret is never sent to the browser; the signing-key SID and outgoing application are fixed server-side and appear inside the signed JWT where the SDK requires them. Those values occur only in the server’s `VOICEML_AGENTS` configuration and sealed session/token flow; the outgoing application is therefore server-fixed. `VOICEML_TOKEN_TTL_SECONDS` defaults to `3600`, must be at least `120` seconds, and is capped at `86400`. Refresh lead follows each token’s actual expiry, and transient refresh failures use bounded exponential backoff.

A replacement `LOGIN_COMPLETE` message is rejected whenever a connector session, pending start, Device or active call already exists. Sign out before signing in again; this preserves Voice Call ownership and the existing callback stream. A first login is transactional: API session, browser storage and event stream change only after the candidate Device registers, and a failed start or commit rolls back without disturbing the previous session. Standalone login registers in place and redirects only after success. Incoming calls are rejected until the outer transaction activates the candidate, and registration-time token errors (including asynchronous `updateToken()` errors) abort it. An iframe login waits up to 60 seconds for a request-ID-matched `LOGIN_RESULT` acknowledgement and never saves or reports success itself; a second message received while login is pending receives an explicit failure response, and a missing acknowledgement re-enables the form with an outcome-unknown warning. Logout starts Device stop and server revocation without awaiting either, clears local API/storage/agent authority immediately, and bounds their combined wait to 10 seconds so a stalled operation cannot block later authentication. Permanent Device authentication errors cancel and latch pending token retry backoff.

After login:

- the backend validates the REST credential and agent access key, then creates a sealed server-side session containing the REST key, signing secret and `accessKeySha256` (plus the server-fixed signing/application configuration). `SessionStore`’s public return never exposes the REST key, signing secret or access-key hash;
- the REST API key and agent access key are cleared from the form. Neither they nor signing material, RTC tokens or TURN credentials are saved in browser storage;
- the browser requests short-lived RTC tokens from `POST /api/voiceml/token` with bearer+CSRF authentication; the response is `Cache-Control: no-store` JSON containing `{token,expiresAt,identity,accountSid,sip?,iceServers}`. API responses use `no-store` as well;
- token minting rechecks the current `VOICEML_AGENTS` binding. Removing the entry or rotating its account, signing key/secret, application or access-key hash requires reauthentication after the updated configuration is loaded;
- the official SDK registers the `Device` without requesting the microphone, and refreshes the token when `tokenWillExpire` fires;
- a VoiceML callback URL is displayed for recording/transcription configuration;
- microphone permission is requested only when a call is dialed or answered, using per-call `rtcConstraints`;
- browser storage v2 keeps only expiring connector session handles and public call configuration (account/base URL, expiry, event/webhook URLs, identity and caller ID). Legacy v1 credential storage is removed on load.

<a id="configure-the-connector"></a>

## ⚙️ Configure the connector

All settings are environment variables. `.env` is loaded only by `server/index.js`; never commit it.

| Variable | Default | Required / purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Express bind address |
| `PORT` | `3030` | Express port |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:3030` | **Set in production.** Public HTTPS origin used in callbacks and recording URLs |
| `DIST_DIRECTORY` | `dist` | Built browser assets served by Express |
| `TRUST_PROXY` | unset | Reverse-proxy hop count (`1`), address/CIDR list, or `true` (trust every proxy; only when the connector is unreachable except through the proxy), so sign-in limits see the real client address. Unset, the proxy's own address is used |
| `SOFTPHONE_WSS_ORIGINS` | empty | Comma-separated `wss://` origins the official RTC SDK may connect to, written into the page's Content-Security-Policy. Empty allows any `wss:` origin; restrict it in production |
| `SCV_PRIVATE_KEY` | — | Inline RSA private key alternative; prefer a file/secret mount |
| `SCV_PRIVATE_KEY_FILE` | — | **Required for SCRT.** Path to the RSA private key |
| `SCV_ALLOWED_ORG_IDS` | empty | Comma-separated Salesforce org allowlist. **SCRT calls are refused (`503 SCRT_NOT_CONFIGURED`) until this or `SCV_ORG_ID` is set** |
| `SCV_SCRT_BASE_URL`, `SCV_ORG_ID`, `SCV_CALL_CENTER_NAME` | unset | Fix the Salesforce side on the server. When set they replace whatever the browser sends, so no agent chooses where the SCV key is used |
| `SCV_PROVIDER_NAME` | `voiceml` | `Telephony-Provider-Name` header on SCRT calls |
| `VOICEML_ALLOWED_BASE_URLS` | `https://voiceml.voicetel.com` | Comma-separated allowlist of VoiceML HTTPS origins |
| `VOICEML_ALLOWED_ACCOUNT_SIDS` | empty | VoiceML accounts allowed to sign in. Empty allows any account that can reach the allowed hosts; set it in production |
| `VOICEML_AGENTS` | — | **Required for agent sign-in.** Server-only JSON object keyed by identity. Each value requires `accountSid` (`AC…`), `signingKeySid` (`SK…`), `signingKeySecret`, `outgoingApplicationSid` (`AP…`), and `accessKeySha256` (64 hex). Signing keys and access-key hashes must be distinct per identity. The server verifies the account and a SHA-256/timing-safe agent-access-key check, and fixes the signing key/application server-side; raw agent access keys are never stored here. Optional per-agent `sipDomain` (host) and `sipServer` (`wss://` URL, required for domains outside `<label>.vml.voice.tel`) fix the SIP registration target; changing them makes the agent sign in again |
| `VOICEML_AGENTS_FILE` | — | Path to a file holding the same JSON, as written by `npm run agents`. Set this or `VOICEML_AGENTS`, not both |
| `VOICEML_TOKEN_TTL_SECONDS` | `3600` | Short-lived RTC JWT lifetime in seconds; minimum `120`, maximum `86400` (24 hours). Refresh lead follows actual expiry, and transient failures use bounded backoff through the authenticated token endpoint |
| `RECORDING_LINK_SECRET` | — | **Required for recording playback.** Independent random secret of at least 32 characters; the example value is refused at startup |
| `RECORDING_LINK_TTL_SECONDS` | `300` | Playback grant lifetime in seconds |
| `MEDIA_STORAGE_DIR` | `data/media` | Local MMS upload directory, created `0700`; files `0600` |
| `MEDIA_MAX_BYTES` | `1048576` | Maximum bytes per uploaded attachment (1 MiB) |
| `MEDIA_LINK_TTL_SECONDS` | `86400` | Carrier-facing media grant lifetime (24 hours) |
| `MEDIA_RETENTION_SECONDS` | `604800` | Upload files older than this are deleted once their links have expired (7 days) |
| `MESSAGE_SYNC_MAX_PAGES` | `20` | Pages of message history one sync request may walk |
| `STATE_DATABASE_PATH` | `data/connector.sqlite` | **Required for operation.** One SQLite file holding agent sessions, grants, each agent's event log, queued Salesforce work and correlations across restarts. Keep it on a persistent disk; one connector process opens it at a time. Created `0600` inside a `0700` directory |
| `STATE_ENCRYPTION_KEY` | — | **Required.** Seals everything the state database holds, including each signed-in agent’s tenant REST API key, RTC signing secret and `accessKeySha256`. Independent random value of at least 32 characters (`openssl rand -base64 32`); the example value is refused at startup. With a different key the connector refuses to start until the state file is moved aside |
| `MAINTENANCE_INTERVAL_MS` | `600000` | How often expired sessions, grants, correlations, queued work and upload files are deleted (10 minutes). Reads already ignore expired records, so nothing depends on when this runs |
| `ICE_SERVERS` | SDK defaults: Google `stun:stun.l.google.com:19302` and Cloudflare `stun:stun.cloudflare.com:3478` | JSON array of additional ICE servers (for example a static TURN entry), supplementing rather than replacing the two defaults re-exported from `@voicetel.com/voiceml-rtc`. ICE servers, TURN credentials included, are returned only with a signed-in session or RTC token response, never publicly |
| `TURN_CLOUDFLARE_KEY_ID` / `TURN_CLOUDFLARE_API_TOKEN` | unset | Cloudflare TURN key. When both are set, the connector generates short-lived Cloudflare TURN credentials server-side |
| `TURN_CREDENTIAL_TTL_SECONDS` | `3600` | Lifetime requested for generated TURN credentials; cached server-side until shortly before expiry. The browser refreshes authenticated ICE configuration and the adapter passes the current list per call through `rtcConfiguration` on dial/accept, so an agent session (8 hours by default) does not rely on login-time credentials. A provider that fails is skipped (STUN still works) and retried after a backoff |
| `SESSION_TTL_SECONDS` | `28800` | Agent session lifetime (8 hours) |
| `SESSION_MAX_ACTIVE` | `1000` | Live agent sessions allowed at once |
| `SESSION_RATE_LIMIT_PER_MINUTE` | `30` | Sign-in attempts allowed per client address per minute |
| `REQUEST_TIMEOUT_MS` | `12000` | VoiceML/SCRT upstream timeout |
| `SCV_ALLOW_INSECURE_DEV` | `false` | Allows loopback HTTP SCRT only for local emulation. Never enable in production |

The page CSP allows `data:` in `media-src` for SDK-generated sounds. Its `connect-src` includes the connector origin, configured VoiceML HTTPS origins from `VOICEML_ALLOWED_BASE_URLS` (including EndpointEvents origins), and the WSS origins in `SOFTPHONE_WSS_ORIGINS` (or `wss:` when that setting is empty).

### Salesforce BYO CCaaS messaging variables

Leave `SFDC_MESSAGING_ENABLED=false` until all required values are configured.

| Variable | Purpose |
| --- | --- |
| `SFDC_MESSAGING_ENABLED` | Enables the Interaction bridge and Pub/Sub listener |
| `SFDC_CONSUMER_KEY` | Connected App consumer key for OAuth JWT Bearer |
| `SFDC_PRIVATE_KEY` / `SFDC_PRIVATE_KEY_FILE` | Private key used for the OAuth assertion; falls back to the SCV key settings |
| `SFDC_AUDIENCE` | OAuth audience; production or sandbox login URL |
| `SFDC_SUBJECT` | Integration username used as the JWT subject |
| `SFDC_AUTH_ENDPOINT` | OAuth token endpoint |
| `SFDC_SCRT_INSTANCE_URL` | Org SCRT origin for `/api/v1/interactions`, `/agentWork`, `/acknowledgement` |
| `SFDC_ORG_ID` | Salesforce org ID sent as `OrgId` |
| `SFDC_AUTHORIZATION_CONTEXT` | ConversationChannelDefinition DeveloperName |
| `CHANNEL_ADDRESS_IDENTIFIER` | VoiceML sender E.164 mapped to the Salesforce custom channel |
| `SFDC_INSTANCE_URL` | Salesforce core instance URL sent as Pub/Sub `instanceurl` |
| `SFDC_PUB_SUB_ENDPOINT` | Defaults to `api.pubsub.salesforce.com:7443` |
| `SFDC_PUB_SUB_TOPIC` | ConversationChannelDefinition `CustomPlatformEvent`, normally `/event/<name>` |
| `ROUTING_OWNER` | `Salesforce` or `Partner`; AgentWork is created only for `Partner` |
| `AUTO_CREATE_AGENT_WORK` | Creates AgentWork once per work item when `true` |
| `CAPACITY_WEIGHT` | AgentWork capacity weight |
| `USER_ID` | Salesforce user ID used for AgentWork creation |
| `SFDC_VOICEML_ACCOUNT_SID` | VoiceML account that sends Salesforce replies. Set it whenever agents from more than one VoiceML account can sign in to the same connector |
| `SF_PUB_SUB_EVENT_RECEIVE_LIMIT` | Pub/Sub receive batch size (100 by default) |
| `SFDC_PUB_SUB_REPLAY_FILE` | Where the replay id up to which every Salesforce event has been recorded is kept across restarts (`data/sfdc-pubsub-replay.json` by default). If Salesforce no longer retains that position, the connector logs it, clears the stored position and resumes at the latest event. If the directory is not writable, startup logs that replay will not persist and messaging continues without restart recovery |

Security notes:

- Do not put VoiceML REST API keys, raw agent access keys, RTC signing secrets, RTC tokens, TURN credentials, or the SCRT private key in Vite variables, static resources, SFDX metadata, browser storage, or the browser bundle. `VOICEML_AGENTS` is server-only configuration and contains the signing secret and access-key hash; never put the raw agent access key in it.
- Generate each agent access key with `openssl rand -hex 32`, give the raw value only to that agent, and store only `printf '%s' '<random-key>' | sha256sum` output as `accessKeySha256`. Do not use a human password or reuse a key between agents.
- Rotate `RECORDING_LINK_SECRET` independently of tenant credentials. Rotation invalidates outstanding playback links, which is normally desirable during an incident.
- Protect the state file and `STATE_ENCRYPTION_KEY` together. The file holds sealed copies of tenant API keys, RTC signing secrets, access-key hashes, transcript text and message bodies; it is useless without the key, and the key should live in your secret manager, not in a shell history or a repository. Include the file in backups: without it a restore signs every agent out and loses queued work.
- Set `SCV_ALLOWED_ORG_IDS` (or `SCV_ORG_ID`) even in a single-tenant deployment; SCRT stays off without one. The private key alone is not an authorization boundary for arbitrary orgs. Each agent session may update and transcribe only the Voice Calls it created, and an update may carry only the fields the connector sends (`isActiveCall`, `endTime`, `agentInteractionDuration`, `recordingLocation`, `totalRecordingDuration`).
- Know who can sign in. A valid REST credential is not sufficient: the identity must exist in `VOICEML_AGENTS`, the account must match, and the supplied agent access key must SHA-256/timing-safe match that entry’s hash. The server also binds the identity to its account, signing key and outgoing application. Distinct SK keys are required, but the actual impersonation boundary is this access-key check plus the server-side binding. Set `VOICEML_ALLOWED_ACCOUNT_SIDS`, `SCV_SCRT_BASE_URL`, `SCV_ORG_ID` and `SCV_CALL_CENTER_NAME` appropriately.
- RTC token minting rechecks the current `VOICEML_AGENTS` entry. Removing it or changing the account, signing key/secret, outgoing application or access-key hash causes reauthentication after the updated configuration is loaded; do not treat an existing session as authority to keep minting tokens.
- ICE servers, including any TURN credentials, are delivered only to a browser with a signed-in agent session or RTC token response; configuration is never served publicly. Use time-limited TURN credentials or restrict the TURN server by network policy, because a signed-in agent's browser necessarily holds them. They are not persisted in browser v2 storage.
- `POST /api/voiceml/token` requires bearer+CSRF and returns `Cache-Control: no-store` JSON `{token,expiresAt,identity,accountSid,sip?,iceServers}`. All `/api` responses use `no-store`; do not log or persist RTC tokens, REST keys, agent access keys or signing material.
- Configuration and source files are never served over HTTP: there is no public configuration endpoint, static serving only returns built browser assets, paths that look like configuration/source/manifests are refused, and a `DIST_DIRECTORY` containing configuration or source files makes the connector refuse to start.

<a id="provision-voiceml-and-each-agent"></a>

## 🔑 Provision VoiceML and each agent

Repeat this for every Salesforce agent; do not share an RTC identity, signing key, or raw agent access key between agents.

1. **Create the server-only `VOICEML_AGENTS` entry.** Key the JSON object by an identity of 1–121 ASCII letters, digits or underscores. Each value must contain `accountSid` (`AC…`), `signingKeySid` (`SK…`), `signingKeySecret`, `outgoingApplicationSid` (`AP…`), and `accessKeySha256` (64 hex). Use a distinct signing key per identity. Generate a separate raw access key with `openssl rand -hex 32`, give it only to that agent, and store only its hash using `printf '%s' '<random-key>' | sha256sum`. The server looks up the identity, requires the account to match, hashes the supplied key with SHA-256, and timing-safe compares it with the stored hash. Unique SK keys are required, but the actual boundary is this access-key check plus the server-side identity/account/key/application binding.

   The CLI does this for you against a `VOICEML_AGENTS_FILE`. It validates every write exactly as the connector does at startup, writes the file owner-only, and prints a new access key once:

   ```bash
   export VOICEML_SIGNING_KEY_SECRET='<the SK key secret>'   # or pass --signing-secret-stdin
   npm run agents -- add agent_1 --file data/agents.json \
     --account AC<32-hex> --signing-key SK<32-hex> --application AP<32-hex> \
     [--sip-domain tenant.vml.voice.tel] [--sip-server wss://edge.example.com:8443]
   npm run agents -- rotate-key agent_1 --file data/agents.json        # new access key; old sessions re-authenticate
   npm run agents -- set-signing-key agent_1 --file data/agents.json --signing-key SK<32-hex>
   npm run agents -- set-sip agent_1 --file data/agents.json --clear
   npm run agents -- list --file data/agents.json                       # no secrets printed
   npm run agents -- check --file data/agents.json
   ```

   Restart the connector after a change; it reads the file at startup.
2. **Issue the REST credential and the six login values.** VoiceML uses `Authorization: Basic base64(AccountSid:ApiKey)`; tenant source-CIDR policy must permit the connector host’s stable egress IP. Give the agent exactly `accountSid`, REST `apiKey`, `baseUrl`, `identity`, `agentAccessKey`, and `callerId`. The REST key is validated/used by the backend and cleared after login; the raw agent access key is also cleared. Neither is persisted in browser storage. Signing material and the outgoing application are never login fields.
3. **Configure the server-fixed outgoing TwiML application.** Set the entry’s `outgoingApplicationSid` to the `AP…` application run by the RTC token; the browser cannot choose it. The application must deliberately use the case-sensitive `To`, `From`, and `VendorCallKey` parameters supplied by `Device.connect()`. **`From` is not automatic caller ID**; apply it explicitly in the application/workflow when it is the intended caller ID.
4. **Enable registration for the identity on the account's SIP domain.** Without `sipDomain` the SDK registers at `<account-sid>.vml.voice.tel`, which VoiceML resolves to the account's first registration-enabled domain. With `sipDomain`/`sipServer` it registers there instead; the domain, its certificate, the token's account and the identity's registration authorization must all match. When `SOFTPHONE_WSS_ORIGINS` is set, every configured agent edge is added to the CSP automatically.
5. **Assign an authorized caller ID.** Use an account-owned or verified E.164 number and verify the application’s actual caller-ID behavior with a real test call.
6. **Set token, rotation, and network policy.** `VOICEML_TOKEN_TTL_SECONDS` defaults to `3600`, minimum `120`, and maximum `86400`. Token minting rechecks the current `VOICEML_AGENTS` binding; removing the entry or rotating its account, signing key/secret, application, or access-key hash causes reauthentication after the updated configuration is loaded. Allow the official SDK’s WSS and configured VoiceML HTTPS EndpointEvents origins through CSP/network policy. The SDK’s two default STUN entries are re-exported from the package; configure TURN server-side and let the adapter pass refreshed ICE lists per call via `rtcConfiguration`.
7. **Choose and validate the recording model for the actual call path.** FreeSWITCH/REST/TwiML-owned calls may support live recording/transcription controls. Optional SIP-domain recording REST helpers remain available for separate administrative deployments, but are not browser signalling and do not provide Call-SID derivation. Recording/callback correlation and live behavior require VoiceML/TwiML validation.
8. **Configure the agent’s callback URL** as described below.

<a id="use-the-connector-in-salesforce"></a>

## 📞 Use the connector in Salesforce

### Sign in and availability

1. Open the VoiceML contact-center softphone in Salesforce.
2. Complete the six-field VoiceML login if prompted: `accountSid`, REST `apiKey`, `baseUrl`, `identity`, `agentAccessKey`, and `callerId`. Signing material and the outgoing application come only from the server’s `VOICEML_AGENTS` entry.
3. Wait for the official SDK `Device` to report that it is registered.
4. Set the Salesforce presence status to the intended available state.

Hold and resume become available when the call connects. Transfer, conference and supervisor controls remain disabled.

### Outbound call

1. Open a Contact, Lead, Account, or phone-enabled record and click its number, or use the embedded dialpad.
2. Use a complete E.164 destination. If the record provides a separate prefix, the connector applies it before validating.
3. The connector creates the SCRT Voice Call first, then calls the official SDK’s `Device.connect()`. The token runs the server-fixed TwiML application with case-sensitive `To`, `From`, and `VendorCallKey`; the application must explicitly apply `From` if it is the intended caller ID.
4. Answer the real callee and verify audio in both directions. The adapter captures the actual `Call.parameters.CallSid` when available; an outgoing SID may initially be `null`.
5. During the call:
   - **Mute/Unmute** delegates to `Call.mute()` and disables/enables the agent’s outbound audio track.
   - **Hold** stops the agent’s outgoing audio. Select **Resume** to continue the call. The mute setting stays independent.
   - **Dialpad** sends only `0-9`, `*`, `#`, and lowercase `w`; `A-D` are rejected. Delivery failures arrive on the Call `error` event because `sendDigits()` returns `void`.
   - **Hang up** uses the SDK Call disconnect/reject operation and completes the Voice Call.
6. Finish after-call work in Salesforce.

A second initial call while one is active is refused with status `486` rather than silently merging.

### Inbound call

1. An official SDK `incoming` Call creates a ringing Voice Call using its actual provider parameters, including `Call.parameters.CallSid` when supplied; no local Call-SID derivation occurs.
2. Choose **Answer** to call `Call.accept()` and accept media, or **Decline** to call `Call.reject()`.
3. Far-end hangup also completes the Salesforce record and starts after-call work.

### Recording playback and transcripts

- Recording events update the Voice Call’s recording location and duration when they can be correlated using the real provider Call SID. Recording/callback correlation and live behavior still require VoiceML/TwiML validation.
- When Salesforce requests playback, the connector issues a short-lived signed URL. Seek operations are forwarded to VoiceML as HTTP Range requests.
- A `403` response after the grant expires is expected; replaying from the Voice Call should request a new link.
- Final utterances appear once per track. Partial events are sent through the realtime-event channel rather than inserted as duplicate final messages.

<a id="configure-recording-and-transcription-callbacks"></a>

## 🎙️ Configure recording and transcription callbacks

### Callback URL

After successful login, the page displays a URL of this form:

```text
https://<connector-host>/api/public/voiceml/events/<random-webhook-id>
```

Use it on the VoiceML application or TwiML workflow that owns the agent’s call:

- `<Start><Transcription>`: `statusCallbackUrl`
- `<Dial>` recording: `recordingStatusCallback`
- REST recording creation: `RecordingStatusCallback`

The outgoing application is fixed by the agent’s server-side `VOICEML_AGENTS` entry. Its TwiML/workflow must deliberately read the case-sensitive `To`, `From`, and `VendorCallKey` parameters and explicitly apply `From` when it is the intended caller ID; `From` is not automatic caller ID. The following is a callback-placement schematic, not a copy-paste caller-ID configuration—use VoiceML’s supported parameter syntax and a real test destination:

```xml
<Response>
  <Start>
    <Transcription
      track="both_tracks"
      statusCallbackUrl="https://salesforce-connector.example.com/api/public/voiceml/events/REPLACE_WITH_AGENT_WEBHOOK_ID" />
  </Start>
  <Dial
    record="record-from-answer-dual"
    recordingStatusCallback="https://salesforce-connector.example.com/api/public/voiceml/events/REPLACE_WITH_AGENT_WEBHOOK_ID">
    <!-- Map the destination and caller ID from To and From deliberately. -->
    <Number>REPLACE_WITH_TO_PARAMETER</Number>
  </Dial>
</Response>
```

The callback’s exact external URL matters. VoiceML’s signature covers that URL plus the sorted form parameters. If a reverse proxy changes the public host, scheme, or path, callback verification will fail.

### Optional SIP-domain recording REST helpers

Authenticated GET/POST helpers remain available for separately administered SIP-domain recording deployments:

```text
GET  /api/voiceml/sip-domains/{domainSid}/recording
POST /api/voiceml/sip-domains/{domainSid}/recording
```

Example update using the current agent session:

```bash
curl -X POST \
  "$CONNECTOR_ORIGIN/api/voiceml/sip-domains/$VOICEML_DOMAIN_SID/recording" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "X-CSRF-Token: $CSRF_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"mode":"record-from-answer-dual","trim":"trim-silence"}'
```

These helpers are **not** browser RTC signalling and do not establish direct-device Call-SID derivation or correlation for the current SDK call. `record-from-answer-dual` is only a starting point where that separate VoiceML feature supports two-track recording. Recording finalization, callback correlation, transcription, and other live behavior must be validated against the actual VoiceML/TwiML call path; offline transcription remains a separate milestone if required.

<a id="configure-sms-and-mms"></a>

## 💬 Configure SMS and MMS

See the full [Messaging guide](docs/messaging.md).

### VoiceML configuration

1. Configure the test number’s inbound SMS webhook to the callback URL displayed after login. Number, Application, and Messaging Service routing precedence remains VoiceML’s normal behavior.
2. Set every outbound message’s `StatusCallback` to that same per-agent URL; the connector does this automatically for UI sends.
3. Use the immediate explicit-`From` path. It enforces STOP/START correctly; the Messaging-Service-only branch does not provide the same check in the current platform implementation.
4. Allow the connector host’s stable egress IP in tenant source-CIDR policy and in VoiceML REST access rules.
5. For local UI development, open `/messages`, choose **New message**, and send text or an attachment. Body is optional when media is present.
6. Upload no more than 1 MiB per file by default. Allowed types are JPEG, PNG, GIF, PDF, plain text, MP3/WAV audio, MP4 video, and vCard. Change `MEDIA_MAX_BYTES` only after considering carrier limits.
7. Verify the actual callback signatures. A missing signature is a failure, not a successful callback.

Example outbound form sent by the backend (with a real test destination):

```text
To=+16315550100
From=+18025550191
Body=Photo caption
MediaUrl=https://salesforce-connector.example.com/api/public/recordings/<media-grant>/content?expires=...&signature=...
StatusCallback=https://salesforce-connector.example.com/api/public/voiceml/events/<agent-webhook-id>
ValidityPeriod=36000
```

Media URLs are repeated, not indexed. The connector stores the returned `MessageSid`, conversation entry, and Salesforce conversation/work item mappings.

### Agent messaging workflow

- **New message:** enter E.164 To/From, optional text, and an optional attachment.
- **Send:** the backend uploads the attachment if present, creates a signed carrier URL, sends through VoiceML, and inserts the message into the thread.
- **Inbound:** a signed VoiceML webhook creates the inbound message, any attachments, and a Salesforce interaction/AgentWork when enabled.
- **Delivery receipts:** queued/sent/delivered/failed/undelivered states update the existing MessageSid; a receipt arriving before the REST response is held until that message exists.
- **STOP/START:** the keyword appears in the thread and changes opt-out state. Later sends to a stopped recipient fail with 21610. START re-enables them. HELP does not change block state.
- **Attachments:** images preview inline; other types download through a fresh signed grant. Disallowed media hosts are not fetched or rendered.

<a id="configure-salesforce-byo-ccaas-messaging"></a>

## 🔗 Configure Salesforce BYO CCaaS messaging

This is optional and independent of the voice connector’s `ServiceCloudVoicePartner` metadata. It requires a Salesforce **ConversationChannelDefinition**, a `MessagingChannel` with `MessageType=Custom`, a corresponding `ContactCenterChannel`, and a Connected App for OAuth JWT Bearer.

1. Create or select the ConversationChannelDefinition and record:
   - `DeveloperName` → `SFDC_AUTHORIZATION_CONTEXT`
   - `CustomPlatformEvent` → `SFDC_PUB_SUB_TOPIC` (normally `/event/<value>`)
   - `CustomEventPayloadField` and `CustomEventTypeField` for the Pub/Sub parser
   - `RoutingOwner` → `ROUTING_OWNER` (`Partner` only when the connector should create AgentWork)
2. Set `CHANNEL_ADDRESS_IDENTIFIER` to the VoiceML E.164 sender number. Inbound `From` becomes the Salesforce end-user client identifier; do not use one global customer identity for every conversation.
3. Configure a Connected App for OAuth JWT Bearer and set:
   - `SFDC_CONSUMER_KEY`
   - `SFDC_SUBJECT` (the integration username)
   - `SFDC_PRIVATE_KEY_FILE` (or `SFDC_PRIVATE_KEY`)
   - `SFDC_AUDIENCE` and `SFDC_AUTH_ENDPOINT` for production or sandbox
4. Set the org endpoints:
   - `SFDC_SCRT_INSTANCE_URL=https://<org>.my.salesforce-scrt.com`
   - `SFDC_INSTANCE_URL=https://<org>.my.salesforce.com`
   - `SFDC_ORG_ID`
5. Set `SFDC_MESSAGING_ENABLED=true` only after all of the above are correct. On startup the backend subscribes to the configured Pub/Sub topic; shutdown closes it.
6. For partner-owned routing, set `ROUTING_OWNER=Partner`, `AUTO_CREATE_AGENT_WORK=true`, `USER_ID`, and `CAPACITY_WEIGHT`. AgentWork is created once per work item, not once per message.

A Salesforce reply is sent from the most recently active signed-in agent session. If sessions from several VoiceML accounts are live at once, the connector cannot know which one owns the Salesforce channel and holds replies until `SFDC_VOICEML_ACCOUNT_SID` names the account.

The bridge uses the following mappings:

| VoiceML / Salesforce field | Connector meaning |
| --- | --- |
| Inbound `To` | Salesforce channel address identifier |
| Inbound `From` | Salesforce end-user client identifier |
| `MessageSid` | Correlation for the Voice Call-free message lifecycle and delivery receipts |
| Interaction response `conversationIdentifier` | Salesforce conversation ID for subsequent messages |
| `workItemIds[0]` | AgentWork work item, created once |
| Local interaction UUID | Conversation entry used for delivery acknowledgement |
| Pub/Sub `replayId` / conversation entry ID | Replay and duplicate-send protection |

**Do not acknowledge delivery for `sent`, `failed`, or `undelivered`, and never synthesize a read receipt.** A receipt is counted as acknowledged only after Salesforce has accepted the acknowledgement. The connector does not report failed deliveries back to Salesforce: a reply that still cannot be sent after its retries is logged and dropped.

<a id="deploy-into-salesforce"></a>

## 🚀 Deploy into Salesforce

### 1. Create the Salesforce certificate

For a non-production org:

```bash
openssl genrsa -out scv-private-key.pem 2048
openssl req -new -x509 \
  -key scv-private-key.pem \
  -out scv-public-certificate.pem \
  -days 825 \
  -subj "/CN=VoiceML Service Cloud Voice"
```

- Configure `SCV_PRIVATE_KEY_FILE` with the private key’s secret-mounted path.
- Put the **public certificate** in `config/contact-center.xml`, replacing `REPLACE_WITH_PUBLIC_CERTIFICATE_PEM`.
- Use separate key pairs for production and non-production.

### 2. Set production connector URLs

Edit:

```text
force-app/main/default/ConversationVendorInformation/voiceML.ConversationVendorInformation-meta.xml
```

Replace the development URLs:

```xml
<connectorUrl>https://127.0.0.1:8080</connectorUrl>
<customLoginUrl>https://127.0.0.1:8080/login.html</customLoginUrl>
```

with the public HTTPS origin:

```xml
<connectorUrl>https://salesforce-connector.example.com</connectorUrl>
<customLoginUrl>https://salesforce-connector.example.com/login.html</customLoginUrl>
```

`clientAuthMode=Custom` matches the VoiceML login page. `serverAuthMode=None` means this backend, not Salesforce OAuth, signs SCRT calls. Optional partner capabilities remain false because this slice does not ship their required Apex implementations.

### 3. Create and validate a scratch org

```bash
sf org create scratch \
  --definition-file config/project-scratch-def.json \
  --alias voiceml-scv \
  --set-default

sf project deploy validate \
  --source-dir force-app \
  --target-org voiceml-scv
```

Deploy only after validation succeeds:

```bash
sf project deploy start \
  --source-dir force-app \
  --target-org voiceml-scv
```

`npm run sf:deploy` first checks that the metadata no longer names a development URL. To deploy it deliberately, for example to a scratch org, set `ALLOW_DEV_CONNECTOR_URL=true`.

The project uses `sourceApiVersion=64.0`. Use a version supported by the org and installed CLI; stale tooling can fail on `ConversationVendorInformation`.

### 4. Import and configure the Contact Center

1. Insert the public certificate into `config/contact-center.xml`.
2. Keep `reqVendorInfoApiName` as `voiceML`, or use the correct namespace-qualified value if a managed namespace is introduced.
3. Import the XML through Contact Center setup.
4. Assign the Service Cloud Voice and Omni-Channel permissions, presence statuses, queues/routing, and Contact Center membership required by the org.
5. Keep the internal name `VoiceML_Contact_Center` consistent with the running connector’s SCRT configuration. Salesforce uses it as the SCRT JWT subject.

### 5. Configure browser/network access

- Add the connector HTTPS origin to relevant CSP Trusted Sites/remote-site configuration.
- Allow the official RTC SDK’s WSS signalling, WebRTC media, STUN/TURN, VoiceML REST/callback traffic, and configured HTTPS EndpointEvents origins through the network firewall. Express does not carry SIP signalling or WebRTC media.
- Keep `data:` in `media-src` for SDK sounds, the VoiceML HTTPS origins in `VOICEML_ALLOWED_BASE_URLS` in `connect-src`, and restrict WSS with `SOFTPHONE_WSS_ORIGINS` rather than leaving the production default `wss:` broad.
- Allow microphone access in the browser and in Salesforce’s iframe delegation. The Express permissions policy alone is insufficient. Microphone selection is deferred to per-call `rtcConstraints`, avoiding hidden-iframe initialization prompts; the SDK owns remote audio.
- Do not broaden or patch the official connector SDK’s Salesforce origin checks.
- If agents need TURN, configure Cloudflare TURN or another relay server-side with `TURN_CLOUDFLARE_*`/`ICE_SERVERS`; there is no login-form ICE/TURN field. Refreshed lists are passed per call through `rtcConfiguration`.

<a id="production-operation"></a>

## 🛡️ Production operation

### Single-replica deployment

The connector is one process with one state file:

- run one replica. Do not point two processes at one `STATE_DATABASE_PATH`, and do not run rolling multi-replica deployments behind one address: a second replica could not reach the agent streams the first one holds;
- keep `STATE_DATABASE_PATH` and `MEDIA_STORAGE_DIR` on a persistent disk, and `STATE_ENCRYPTION_KEY` in your secret manager;
- use a process manager with bounded graceful shutdown.

On restart, signed-in agents stay signed in, recording and media links keep working, queued Salesforce work resumes, and each agent's stream is sent what arrived while the connector was down. Restart recovery is covered by automated tests; exercising it on a deployed connector is on the [verification checklist](docs/verification.md). RTC token minting still rechecks the current `VOICEML_AGENTS` binding, so configuration removal/rotation can require reauthentication.

### Reverse proxy

Terminate TLS and preserve the original public scheme/host/path. `PUBLIC_BASE_URL` must match the externally visible origin exactly. Callback signature errors and recording-link host mismatches are usually caused by a proxy rewriting this value.

Set `TRUST_PROXY` to the proxy's hop count or address range. Without it every agent shares the proxy's address for the sign-in rate limit.

### Shutdown

On `SIGTERM` or `SIGINT` the connector stops the Pub/Sub subscription, gives Salesforce work in flight up to two seconds to finish, closes every event stream, lets requests still in flight finish, closes the state database, and forces an exit only after 10 seconds.

### Secrets and logs

- Mount the SCRT private key, recording-link secret, state encryption key, and server-only `VOICEML_AGENTS` configuration through your secret manager. Store only each agent’s access-key hash, never the raw access key, in that configuration.
- Do not log request Authorization headers, REST API keys, raw agent access keys, signing secrets, RTC tokens, TURN credentials, or full callback query strings.
- Restrict access to connector host storage and logs. The state file and uploaded media live on that storage. The server intentionally avoids logging those secrets, but proxy/APM tooling can capture them independently.
- Set tenant source-CIDR rules to the connector host’s stable egress IP, not browser IPs.

### Health check

An unauthenticated, configuration-free health endpoint is available:

```bash
curl "$CONNECTOR_ORIGIN/api/health"
# {"status":"ok"}
```

It confirms the process is responding, not that VoiceML or Salesforce is reachable. Use authenticated login/call tests for deep readiness.

<a id="http-api-reference"></a>

## 🗺️ HTTP API reference

All responses are JSON except recording audio and the SSE stream. All `/api` responses use `Cache-Control: no-store`. Authenticated endpoints require both:

```text
Authorization: Bearer <agent-session-token>
X-CSRF-Token: <agent-csrf-token>
```

| Method and path | Authentication | Purpose |
| --- | --- | --- |
| `GET /api/health` | Public | Process health only |
| `GET /api/config` | Agent | Deployment configuration for the browser: ICE servers (with any TURN credentials) and the upload limit. Configuration is never public |
| `POST /api/public/session` | Login fields | Validate `accountSid`, REST `apiKey`, `baseUrl`, `identity`, and `agentAccessKey` against VoiceML and the server-only `VOICEML_AGENTS` binding; create an agent session. `callerId` is public tab call configuration, not a server credential |
| `GET /api/session` | Agent | Read public session metadata, event stream URL, callback URL, and current ICE servers; never returns REST/signing secrets or the access-key hash |
| `POST /api/voiceml/token` | Agent bearer+CSRF | Recheck the current `VOICEML_AGENTS` binding and mint/refresh a short-lived RTC JWT; returns `{token,expiresAt,identity,accountSid,sip?,iceServers}` with `no-store` |
| `POST /api/session/logout` | Agent | Revoke session and associated grants/stream |
| `GET /api/messages/conversations` | Agent | List contact threads, reusing media grants that are still live |
| `POST /api/messages/sync` | Agent | Walk history from the newest page (or from `cursor`, a previous response's `next`) for a bounded number of pages; `stopWhenKnown` stops at the first page that changed nothing |
| `POST /api/messages/media` | Agent multipart | Upload one MMS attachment for signed public delivery |
| `POST /api/messages` | Agent | Send SMS/MMS through VoiceML Messages |
| `GET /api/messages/{sid}` | Agent | Fetch one stored message and attachment metadata |
| `POST /api/scv/voice-calls` | Agent | Create an SCRT Voice Call. An optional `accountSid` (the incoming leg's `AccountSid`) must match the session's account, or `403 ACCOUNT_MISMATCH` |
| `POST /api/scv/voice-calls/close-orphans` | Agent | Close this agent's Voice Calls left active by a tab that is gone (this session's calls not listed in `keep`, or another session's with no open event stream); returns `{closed,failed}` |
| `PATCH /api/scv/voice-calls/{voiceCallId}` | Agent | Update SCRT Voice Call state, durations, or recording location |
| `POST /api/scv/voice-calls/{vendorCallKey}/messages` | Agent | Create a final transcript message |
| `POST /api/scv/voice-calls/{vendorCallKey}/realtime-transcripts` | Agent | Forward interim transcription events |
| `POST /api/voiceml/calls/{callSid}/recordings` | Agent | Start recording where supported |
| `GET /api/voiceml/calls/{callSid}/recordings` | Agent | List call recordings |
| `POST /api/voiceml/calls/{callSid}/recordings/Twilio.CURRENT` | Agent | Pause (`Status=paused`) or resume (`Status=in-progress`) |
| `POST /api/voiceml/recording-links` | Agent | Resolve recording metadata and create a signed playback grant |
| `GET /api/public/recordings/{grantId}/content` | Signed, expiring grant | Stream recording audio with Range support |
| `GET /api/voiceml/sip-domains/{domainSid}/recording` | Agent | Optional separate SIP-domain recording administration; not browser RTC signalling or Call-SID derivation |
| `POST /api/voiceml/sip-domains/{domainSid}/recording` | Agent | Update that optional recording mode/trim; live behavior requires VoiceML/TwiML validation |
| `GET /api/public/events/{streamId}` | Random stream token | Subscribe to the agent’s VoiceML SSE events; a reconnecting browser resumes after the last event it received |
| `POST /api/public/voiceml/events/{webhookId}` | VoiceML HMAC | Ingest recording, transcription, inbound-message, and delivery-receipt callbacks |

`POST /api/public/session` requires `accountSid`, REST `apiKey`, `baseUrl`, `identity`, and `agentAccessKey`; the login form’s sixth field, `callerId`, remains public tab-scoped call configuration and is supplied as outgoing `From`. The server looks up the identity in `VOICEML_AGENTS`, requires the account to match, and SHA-256/timing-safe verifies the access key against `accessKeySha256`. Session creation returns `sessionToken`, `csrfToken`, `eventsUrl`, `webhookUrl`, `accountSid`, `baseUrl`, `identity`, `expiresAt`, and `iceServers`. It never returns the REST key, raw agent access key, `accessKeySha256`, signing-key SID/secret, or outgoing application SID. The sealed server session stores the REST key, signing secret and access-key hash; `SessionStore`’s public return exposes none of them.

`POST /api/voiceml/token` remains bearer+CSRF protected and returns JSON `{token,expiresAt,identity,accountSid,sip?,iceServers}` with `Cache-Control: no-store`. `VOICEML_TOKEN_TTL_SECONDS` defaults to `3600`, minimum `120`, and maximum `86400`. Every mint rechecks the current `VOICEML_AGENTS` binding; removing the entry or rotating its account, signing key/secret, outgoing application, or access-key hash causes reauthentication after the updated configuration is loaded. The login does not ask for `signingKeySid`, `signingKeySecret`, or `outgoingApplicationSid`. The signing secret is never sent to the browser; the signing-key SID and outgoing application are fixed server-side and appear inside the signed JWT where the SDK requires them.

<a id="verification"></a>

## 🧪 Verification

### Automated checks

```bash
# Everything required before a commit:
npm run check

# Individual steps:
npm run lint
npm test
npm run build

# Coverage report:
npm run test:coverage
```

Run `npm test` for the current count. The suite covers RTC registration, call lifecycle, hold/resume, DTMF, token refresh, authentication, recording, callbacks, messaging, Salesforce integration and restart recovery. See [verification](docs/verification.md) for the full coverage list and browser checks.

### Required live checks

Use a scratch org and the dedicated real VoiceML test numbers. The detailed checklist is in [`docs/verification.md`](docs/verification.md). At minimum:

- deploy metadata and import a Contact Center;
- configure two agents with distinct `VOICEML_AGENTS` entries, signing keys, and high-entropy access keys; verify a wrong access key/account fails and removing or rotating the server binding requires reauthentication;
- confirm the browser has exactly the six login fields, never receives signing material or the outgoing application SID, and v2 storage contains no REST key, agent access key, signing material, RTC token, or TURN credential;
- verify token responses require bearer+CSRF, use `no-store`, and return `{token,expiresAt,identity,accountSid,sip?,iceServers}`;
- make outbound and inbound calls through the official SDK; verify the server-fixed TwiML application handles case-sensitive `To`, `From`, and `VendorCallKey`, explicitly applies `From` as caller ID, and the adapter captures the actual Call SID even when it is initially `null`;
- verify two-way audio, DTMF (`0-9`, `*`, `#`, lowercase `w` only), mute, decline, hold, resume and both hangup directions;
- confirm exactly one Voice Call and one terminal event per call;
- validate recording and callback correlation on the actual VoiceML/TwiML path, including seeking in Salesforce and expiring links; optional SIP-domain helpers are not browser signalling or proof of direct-device behavior;
- verify final transcripts once per track and duplicate callbacks do not duplicate them;
- verify callback replay during a disconnect, then restart the connector: agents stay signed in and receive what arrived meanwhile, subject to the current agent-binding check;
- send a text-only SMS and a media-only MMS, verify VoiceML `MessageSid` and status progression, and play the attachment through the signed grant;
- deliver the same inbound MMS twice and confirm one message, one Salesforce interaction, and one work item;
- verify STOP returns 21610 on the next send, START re-enables it, and HELP does not change block state;
- for BYO CCaaS, confirm text and attachment interactions, AgentWork creation once, agent reply through Pub/Sub, attachment re-hosting, and acknowledgement only for `delivered`;
- verify live `sent`, `failed`, `delivered`, and `undelivered` callbacks against the connector’s real HMAC validator (the platform signs them; this is now a live-verification item, not a platform fix).

<a id="troubleshooting"></a>

## 🔧 Troubleshooting

| Symptom | What to check |
| --- | --- |
| `401` when creating a session | VoiceML AccountSid/REST API key, tenant source-CIDR policy, `baseUrl` allowlist, and HTTPS origin. Agent-access failures are separately reported as `403 AGENT_ACCESS_DENIED` |
| `403 AGENT_ACCESS_DENIED` | The identity exists in `VOICEML_AGENTS`, its `accountSid` matches the login, and the raw `agentAccessKey` hashes to that entry’s `accessKeySha256`. Use a high-entropy key from `openssl rand -hex 32`, not a human password; check for accidental whitespace or reuse |
| `403 AGENT_CONFIGURATION_CHANGED` from the token endpoint | The agent's `VOICEML_AGENTS` entry changed after sign-in (account, signing key, application, access-key hash, `sipDomain` or `sipServer`). Sign in again |
| "VoiceML is active in another tab or window" | Another tab of this browser holds the agent's Device (Web Lock). Close it or sign out there; a tab with a saved session takes over automatically |
| An incoming call is refused with `ACCOUNT_MISMATCH` | VoiceML offered a leg whose `AccountSid` is not the agent's account. Check the SIP domain/registration mapping in VoiceML |
| A Salesforce Voice Call stays active after a tab closed mid-call | It is closed when the agent's next tab registers (within a minute of a connector restart, only that session's own calls). Check the connector log for `Could not close orphaned Voice Call` |
| `403 IDENTITY_NOT_ALLOWED` or `403 AGENT_CONFIGURATION_CHANGED` when minting/refreshing a token | The current `VOICEML_AGENTS` entry was removed or its account, signing key/secret, outgoing application, or access-key hash changed. Load the intended server configuration and sign in again; existing sessions do not bypass the recheck |
| Other `403`, `429` or `503` when creating a session | `VOICEML_ALLOWED_ACCOUNT_SIDS`, the per-address sign-in limit (`SESSION_RATE_LIMIT_PER_MINUTE`, and `TRUST_PROXY` behind a proxy), or `SESSION_MAX_ACTIVE` |
| The connector refuses to start | Malformed `VOICEML_AGENTS` JSON or entries (including missing fields, duplicate signing keys or access-key hashes, or a non-64-hex access-key hash), `VOICEML_TOKEN_TTL_SECONDS` below `120` or above `86400`, a placeholder/short `RECORDING_LINK_SECRET` or `STATE_ENCRYPTION_KEY`, malformed `ICE_SERVERS`, or a state file written by a newer connector; the message names the setting |
| Official SDK registration or token refresh fails | RTC token response and expiry, current `VOICEML_AGENTS` binding, WSS reachability and `SOFTPHONE_WSS_ORIGINS` CSP, firewall/NAT, and SDK error events. Do not look for browser signing secrets or a login-form outgoing application field |
| Inbound calls do not arrive | Official `Device` registration state, identity/application routing in VoiceML, WSS/CSP, and the second-call status `486` rule |
| Microphone is never requested | This is intentional until dial/answer. Selection is applied through per-call `rtcConstraints`; if it still fails then, check HTTPS, browser permission, the selected device, and Salesforce iframe microphone delegation |
| Call connects but there is no audio | SDK-owned remote-audio playback/autoplay, ICE/STUN reachability, refreshed per-call `rtcConfiguration` and TURN, negotiated codec (the adapter prefers Opus then PCMU), and media firewall policy |
| Hold or resume fails | Confirm the call is connected and the previous change has finished. Check whether VoiceML accepted the re-INVITE. The control retains the last confirmed state on failure |
| DTMF is rejected or not delivered | Use only `0-9`, `*`, `#`, and lowercase `w`; `A-D` are invalid. Since `sendDigits()` returns `void`, inspect the Call `error` event for delivery/transport failures rather than awaiting a delivery result |
| CSP or EndpointEvents errors | Keep `data:` in `media-src` for SDK sounds, configured VoiceML HTTPS origins from `VOICEML_ALLOWED_BASE_URLS` in `connect-src`, and the required WSS origins in `SOFTPHONE_WSS_ORIGINS` |
| `400`/`404` during recording control | Whether the actual `Call.parameters.CallSid` is available yet (outgoing it may initially be `null`), whether the owning VoiceML/TwiML layer supports the operation, and whether live callback correlation is configured. Optional SIP-domain helpers do not derive a Call SID |
| Recording playback returns `403` | Grant expiry, logout revocation, recording-link secret rotation, or `PUBLIC_BASE_URL` differing from the URL Salesforce used |
| Callback signature is invalid | Exact public scheme/host/path, the tenant REST API key used for HMAC, and proxy/body transformations |
| Duplicate Salesforce connect/hangup UI | Check for custom code publishing events outside the adapter; command-originated events belong to the base SDK, provider-originated events to the adapter |
| Metadata fails to deploy | Salesforce CLI version, `sourceApiVersion`, Partner Telephony enablement, and the vendor API name/namespace |
| The connector refuses to start: `STATE_ENCRYPTION_KEY` is not the key that sealed the state database | The key changed. Restore the previous key. Moving the state file aside starts empty: every agent signs in again and what was stored is gone |

<a id="repository-layout"></a>

## 📦 Repository layout

```text
src/
  connector.js              VendorConnector implementation
  telephony-connector.js    TelephonyConnector implementation
  voiceml-sdk.js            Call state machine and SCRT/VoiceML event mapping
  softphone/
    voiceml-rtc-softphone.js Official @voicetel.com/voiceml-rtc Device/Call adapter
    tab-lock.js             One registered Device per identity per browser (Web Locks)
  api-client.js             Browser → backend API client, including RTC token refresh
  ice-servers.js            Re-export of the official SDK's two STUN defaults (shared with the backend)
  event-stream.js           Per-agent SSE client
  messages.js               Standalone SMS/MMS conversation UI
  call-model.js             Salesforce PhoneCall construction and active-call DTOs
  config.js                 Salesforce/agent/destination normalization
  session.js                Minimal v2 public session persistence; legacy v1 removal
  main.js, login.js         Browser entry points and six-field login

server/
  app.js                    Express routes, agent access-key verification, no-store API headers and CSP
  access-token.js           Short-lived RTC JWT validation/minting
  index.js                  Process startup/shutdown
  config.js                 Environment configuration, including server-only VOICEML_AGENTS
  state-db.js               SQLite state database: schema, transactions, sealed values, expiry
  state-key.js              STATE_ENCRYPTION_KEY parsing
  session-store.js          Sealed expiring sessions/credentials, public-safe returns, ownership and recording grants
  job-store.js              Work owed to Salesforce, queued across restarts
  scv-client.js             Salesforce SCRT + RS256 JWT client
  voiceml-client.js         VoiceML REST client
  voiceml-events.js         Callback signature validation and normalization
  event-hub.js              Agent event logs and SSE delivery with resume
  conversation-store.js     Contact threads, opt-out, and delivery-receipt correlation
  media-service.js          MMS upload, media grants, and range serving
  sfdc-oauth-client.js      OAuth JWT Bearer for messaging
  sfdc-messaging-client.js  Interaction, AgentWork, acknowledgement, attachment APIs
  sfdc-message-bridge.js    VoiceML ↔ Salesforce message and attachment mapping
  sfdc-pubsub-client.js     Pub/Sub subscription and Avro decoding
  recording-links.js        Signed recording-link creation/verification
  http.js                   Upstream request/error helpers
  turn-credentials.js       Short-lived Cloudflare TURN credential generation, cached
  replay-store.js           Persisted Pub/Sub replay position
  sfdc-conversation-store.js Salesforce message/work correlation
  sfdc-event-parser.js      Pub/Sub CloudEvent payload normalization

force-app/                  Salesforce ConversationVendorInfo metadata
config/                     Scratch-org and Contact Center templates
docs/                       Architecture, setup, and verification guides
licenses/                   Upstream license notices
scripts/                    Salesforce metadata deploy guard, browser verification, VOICEML_AGENTS CLI
tests/                      Unit and local HTTP integration tests
```

<a id="development-roadmap"></a>

## 🛠️ Development roadmap

1. Run the complete scratch-org/PSTN checklist with real VoiceML test numbers, including the server-fixed TwiML parameters/caller ID, real Call-SID/callback correlation, agent access-key failure, and configuration-rotation reauthentication checks.
2. Exercise restart recovery on a deployed connector. Sessions, grants, event logs, callback jobs and correlation are durable and expire on their own; a second replica would need a networked database and cross-replica delivery, to be added when a deployment needs it.
3. `VOICEML_AGENTS` provisioning and access-key rotation are automated by `npm run agents`. Still manual: creating VoiceML signing keys and TwiML applications. Never automate raw access keys or signing secrets into browser configuration.
4. Validate any optional SIP-domain recording/transcription workflow separately, including offline transcription and call-record association if required; do not present it as browser RTC signalling or Call-SID derivation.
5. Implement transfer/conference/supervision following [docs/transfer-conference-design.md](docs/transfer-conference-design.md), only after the VoiceML prerequisites listed there pass live tests, then enable those SCV capabilities one at a time.
6. Live-test the tab guard, takeover and orphaned Voice Call closing in Salesforce (several console tabs, reload mid-call, tab closed mid-call, connector restart mid-call), and a custom `sipDomain`/`sipServer` registration.
7. Verify hold and resume across real agent networks, including reconnection while held.
8. Add operator guidance for sizing Cloudflare TURN usage on restricted agent networks (generation, per-call refresh and STUN fallback are implemented).
9. Complete the live messaging verification of signed StatusCallbacks. Salesforce conversation correlation and message/delivery status are durable, and Pub/Sub replay positions are kept in `SFDC_PUB_SUB_REPLAY_FILE`.

<a id="third-party-notices"></a>

## 📜 Third-party notices

Salesforce’s connector SDK and the official `@voicetel.com/voiceml-rtc` 0.4.2 SDK are used unmodified under their upstream terms; `sip.js` 0.21.2 remains the RTC SDK’s exact peer dependency. Salesforce does not endorse VoiceML or VoiceTel. Upstream notices and license texts are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`licenses/`](licenses/), including `licenses/voiceml-rtc-sdk.txt` and `licenses/sip-js.txt`. No demo private keys, sample credentials, generated Salesforce bundles, or sample audio are included.

Primary development and production infrastructure: [VoiceTel Communications](https://voicetel.com).

<a id="license"></a>

## ⚖️ License

This project is licensed under the [MIT License with the Commons Clause License Condition](LICENSE): you may use, copy, modify and distribute it freely, but you may not Sell it — including offering it to third parties, for a fee, as a hosted or supported product or service whose value derives substantially from this software. Third-party components remain under their own terms; see [Third-party notices](#third-party-notices).
