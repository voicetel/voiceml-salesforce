# 📞 VoiceML for Salesforce Service Cloud Voice

**A self-hosted VoiceML partner-telephony and messaging connector for Salesforce, with real SIP/WebRTC calling, Voice Call records, recording playback, transcription events, and SMS/MMS conversations.**

This repository connects Salesforce Omni-Channel and Service Cloud Messaging to VoiceML without Twilio Flex, TaskRouter, or Salesforce’s simulated telephony demo. Agents work in Salesforce’s standard softphone and messaging UIs, or the included standalone conversation UI. Voice audio travels directly between the agent’s browser and VoiceML over SIP over secure WebSocket (WSS) and WebRTC; SMS/MMS uses VoiceML’s Twilio-compatible Messages API and signed event callbacks.

![Version](https://img.shields.io/badge/version-0.1.0-blue)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-blue)
![License](https://img.shields.io/badge/license-MIT%20%2B%20Commons%20Clause-green)
![Tests](https://img.shields.io/badge/tests-254%20unit-brightgreen)
![Calling](https://img.shields.io/badge/calling-SIP%20%2F%20WebRTC-blue)
![Messaging](https://img.shields.io/badge/messaging-SMS%20%2F%20MMS-blue)

> **Status:** initial vertical slice. The connector, backend, SIP adapter, tests, production build, and Salesforce metadata are in place. Live Salesforce-org and PSTN verification is still required before a production rollout. See [Current limitations](#current-limitations) and [Verification](#verification).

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

There are three separate integration planes. Keeping them distinct is important: replacing Salesforce’s SCRT API with VoiceML REST calls, or replacing VoiceML media with Salesforce events, does not produce a working connector.

```text
 Salesforce Omni-Channel / Service Cloud Voice
         │ official @salesforce/scv-connector-base messages
         ▼
 VoiceML browser connector (this repository)
         │
         ├── SIP registration + calls over WSS ──► VoiceML SIP domain / OpenSIPS
         │        WebRTC audio (Opus-first platform policy)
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
              resources        /telephony/v1
               │                    ▲
               │                    │
               └── signed recording/transcription callbacks
                    → per-agent SSE stream → Voice Call updates
```

- **Salesforce connector protocol:** the official `@salesforce/scv-connector-base` package is consumed **unmodified**.
- **Media plane:** a per-agent SIP.js softphone registers with VoiceML and carries the real call audio.
- **VoiceML resource plane:** the backend calls VoiceML’s Twilio-compatible REST API for recording resources and SIP-domain configuration.
- **Salesforce control plane:** the backend signs SCRT requests with the org’s telephony-integration private key and creates/updates Voice Calls, recording locations, and transcript messages.
- **State:** one sealed SQLite file holds what must survive a restart: agent sessions, grants, each agent's event log, queued Salesforce work and conversation correlation. None of it is kept only in memory.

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
| SCV `vendorCallKey` (`scv-<uuid>`) | This connector | SCRT transcript/realtime-event paths and Salesforce `PhoneCall.callId` |
| VoiceML Call SID (`CA` + 32 hex) | VoiceML | Recording resources and callback correlation |
| SIP.js session ID | Browser SIP.js | Accept/decline/hangup, mute, hold, DTMF |
| SIP Call-ID | SIP dialog | Direct-device Call SID derivation |
| Recording SID (`RE` + 32 hex) | VoiceML | Recording metadata and playback grants |
| Agent session, event-stream, webhook, and playback-grant tokens | This connector | Scoped authentication for each independent flow |

For direct OpenSIPS device calls, the browser derives the VoiceML Call SID using the platform’s own rule:

```text
CA + lowercase_hex(first_16_bytes(SHA256("opensips-call-record:" + SIP_Call_ID)))
```

That allows a recording or transcription callback to find the correct call even though the callback has no browser SIP.js session ID.

<a id="what-is-implemented"></a>

## ✨ Features

### Salesforce connector

- Official `VendorConnector` and `TelephonyConnector` initialization and DTOs.
- Custom login, agent configuration, conservative capabilities, agent status, active-call DTOs, and logout.
- Outbound click-to-dial and inbound INVITE handling.
- Answer, decline, hangup, after-call work, and far-end termination handling.
- Duplicate-event suppression between Salesforce commands and provider events.
- A second initial INVITE is rejected with `486 Busy Here` rather than creating a second Voice Call.

### Real WebRTC softphone

- Individual SIP username/password registration per agent.
- Registration keepalives, bounded reconnects, and stable per-tab Contact identity.
- A registration health check: if the SIP registration stays lost beyond a short grace period, the softphone goes offline, Salesforce is told, and dialing is refused until it reconnects.
- Microphone capture on dial/answer, not hidden-iframe initialization.
- Mute/unmute through local audio-track control.
- Hold/resume through SDP re-INVITE, with completion/rejection handling.
- DTMF over RTP, with SIP INFO fallback.
- Remote-audio attachment and speaker/microphone device hooks.

### Voice Call records and after-call work

- SCRT Voice Call creation before outbound SIP dialing and on inbound INVITE.
- Correct outbound/inbound initiation method, from/to participants, start/end time, active state, and agent interaction duration.
- SCRT updates after normal completion, decline, far-end hangup, and outbound setup failure.
- Hangup reasons use only the SDK's two values: a call the network fails before anyone answers (busy, no answer) ends with `error`, every other end with `ended`. Free-form SIP text is never published.

### Recording

- VoiceML recording start/pause/resume for call layers that support those live controls.
- SIP-domain recording APIs for direct registered-device calls, which bypass FreeSWITCH.
- Recording callback normalization and Voice Call `recordingLocation`/duration updates.
- Short-lived signed playback grants with expiry, logout revocation, and HTTP Range forwarding for seeking.
- Playback URLs contain neither the tenant API key nor the agent session token.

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
- Everything stored is sealed with AES-256-GCM under `STATE_ENCRYPTION_KEY`, including the tenant API key of every signed-in agent, transcript text and message bodies.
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

- Transfer, ad hoc conference, supervisor listen/barge, MOS, HID controls, queue management, and WhatsApp/RCS are not implemented and are disabled in capabilities.
- VoiceML signs outbound Message StatusCallbacks with the tenant API key, and the connector verifies that HMAC on every callback; do not disable signature verification in the connector. A live delivery-receipt pass against a real number is still part of the production checklist.
- Direct registered-device calls bypass FreeSWITCH. Enable recording on the SIP domain; do not expect FreeSWITCH live recording/transcription controls to operate on those calls. Offline transcription for direct-device recordings remains to be implemented.
- The connector runs as a **single replica**. Its state is one SQLite file that one process opens at a time. A deployment that needs several replicas behind one address would need a networked database and a way to reach the replica holding an agent's stream; that is not implemented.
- Failures are not reported back to Salesforce: work that keeps failing after its retries is logged and dropped, and a reply nobody can send within a day is forgotten.
- Events reach the browser **at least once**. A callback VoiceML retried, or a stream interrupted as it was written, can repeat an event. The connector's handlers are idempotent where it controls that (a recording update, a message upsert), and a final transcript carries a stable message ID.
- Interim transcript events are delivered live only. A partial result that arrives while the agent is disconnected is not kept.
- `STATE_ENCRYPTION_KEY` cannot be changed in place. The connector refuses to start with a different key. To change it, move the state file aside, which signs every agent out and discards what was stored.
- A lost state file costs what a restart used to: agents sign in again, and work that was queued is gone. Keep it on a persistent disk and back it up with the connector's configuration.
- Expired sessions with their threads, expired grants and correlations, queued work past a day and upload files past `MEDIA_RETENTION_SECONDS` are swept every 10 minutes. A carrier media link for an MMS already sent is not revoked by logout; it expires on its own.
- Full call recovery after a browser reload is not complete. The agent's session survives a connector restart; the current instance returns valid active-call DTOs, and durable reconnection and replay require the live checklist and further work.
- Per-agent SIP identity/activation-code creation is an administrative onboarding step, not yet automated in this repository.
- TURN is not bundled. The default ICE list is public STUN from Google (five endpoints, `stun.l.google.com` through `stun4.l.google.com`) and Cloudflare (`stun.cloudflare.com:3478`). For agents on restrictive networks, configure Cloudflare TURN below: the connector generates short-lived credentials server-side and hands them only to signed-in sessions. A static TURN entry can also be supplied through `ICE_SERVERS` or entered on the login form.
- Salesforce scratch-org validation and live Voice Call recording/transcript rendering require access to an actual org and have not been run by `npm test`.

<a id="requirements"></a>

## 📋 Requirements

### Connector host

- Node.js **22.13 or newer** and npm. The state database uses the built-in `node:sqlite`, which Node 22 marks as experimental and reports once at startup.
- A persistent local disk for the state file and for uploaded media.
- HTTPS in every Salesforce deployment. HTTP is only for local development.
- A stable public connector origin, for example `https://salesforce-connector.example.com`.
- Outbound access to VoiceML REST, VoiceML SIP WSS, and Salesforce SCRT.

### VoiceML

- VoiceML account SID and tenant API key.
- One distinct, revocable SIP username/password **per agent**.
- A VoiceML SIP domain, normally `<tenant-label>.vml.voice.tel`, with each agent’s credential mapped through **Auth/Registrations**.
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
```

Keep `.secrets/` outside source control and do not reuse the production key or recording secret in development. For a stronger deployment, store these in your secret manager rather than a home-directory file.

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
RECORDING_LINK_SECRET=paste-the-openssl-random-value-here
RECORDING_LINK_TTL_SECONDS=300
SESSION_TTL_SECONDS=28800

STATE_DATABASE_PATH=./data/connector.sqlite
STATE_ENCRYPTION_KEY=paste-the-second-openssl-random-value-here

SCV_ALLOW_INSECURE_DEV=false
```

`PUBLIC_BASE_URL` must be the exact HTTPS origin Salesforce and VoiceML can reach. It affects callback signature validation and recording URLs; do not leave it as an internal address in production.

### 4. Start the connector

```bash
npm run dev
```

This starts:

- Express on `http://127.0.0.1:3030` (API);
- Vite on `http://127.0.0.1:8080` (browser connector, proxying `/api` to Express).

Open `http://127.0.0.1:8080` for standalone development. The standalone buttons call the same adapter methods that Salesforce uses. A standalone tab has no Salesforce contact center, so SCRT Voice Call records are skipped there. Open `http://127.0.0.1:8080/messages` for SMS/MMS conversations, uploads, delivery status, and callback configuration.

For Salesforce, put both services behind one HTTPS origin and set that origin in `ConversationVendorInfo`. `npm run build && npm start` serves the built client and API together from Express, so no separate Vite process is needed.

### 5. Sign in

The login page has two credential groups. They are different secrets and must not be interchanged.

| Field | What to enter | Storage behavior |
| --- | --- | --- |
| Account SID | VoiceML `AC…` tenant SID | Shown to the agent; not secret |
| API key | Tenant VoiceML REST key | Validated by the backend and held only in the expiring server-side session, sealed in the state database |
| API base URL | Normally `https://voiceml.voicetel.com` | Must match `VOICEML_ALLOWED_BASE_URLS` |
| SIP username | Agent’s individual SIP credential username | Tab-scoped softphone configuration |
| SIP password | Agent’s individual SIP credential password | Tab-scoped; never substitute the REST API key |
| SIP domain | Example: `your-tenant.vml.voice.tel` | Used for AOR, registrar, and destination URIs |
| Secure WebSocket URL | Example: `wss://your-tenant.vml.voice.tel:8443` | Must be `wss://`, not `ws://` |
| ICE / TURN servers | Optional JSON array, for example `[{"urls":"turn:turn.example.com:3478","username":"…","credential":"…"}]` | Tab-scoped softphone configuration |
| Caller ID | Agent’s authorized E.164 caller ID | Used for outbound call identity and SCRT agent contact |

After login:

- the API key and SIP password are cleared from the form;
- the connector registers the softphone without requesting the microphone;
- a VoiceML callback URL is displayed for recording/transcription configuration;
- microphone permission is requested only when a call is dialed or answered.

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
| `SOFTPHONE_WSS_ORIGINS` | empty | Comma-separated `wss://` origins the softphone may connect to, written into the page's Content-Security-Policy. Empty allows any `wss:` origin |
| `SCV_PRIVATE_KEY` | — | Inline RSA private key alternative; prefer a file/secret mount |
| `SCV_PRIVATE_KEY_FILE` | — | **Required for SCRT.** Path to the RSA private key |
| `SCV_ALLOWED_ORG_IDS` | empty | Comma-separated Salesforce org allowlist. **SCRT calls are refused (`503 SCRT_NOT_CONFIGURED`) until this or `SCV_ORG_ID` is set** |
| `SCV_SCRT_BASE_URL`, `SCV_ORG_ID`, `SCV_CALL_CENTER_NAME` | unset | Fix the Salesforce side on the server. When set they replace whatever the browser sends, so no agent chooses where the SCV key is used |
| `SCV_PROVIDER_NAME` | `voiceml` | `Telephony-Provider-Name` header on SCRT calls |
| `VOICEML_ALLOWED_BASE_URLS` | `https://voiceml.voicetel.com` | Comma-separated allowlist of VoiceML HTTPS origins |
| `VOICEML_ALLOWED_ACCOUNT_SIDS` | empty | VoiceML accounts allowed to sign in. Empty allows any account that can reach the allowed hosts; set it in production |
| `RECORDING_LINK_SECRET` | — | **Required for recording playback.** Independent random secret of at least 32 characters; the example value is refused at startup |
| `RECORDING_LINK_TTL_SECONDS` | `300` | Playback grant lifetime in seconds |
| `MEDIA_STORAGE_DIR` | `data/media` | Local MMS upload directory, created `0700`; files `0600` |
| `MEDIA_MAX_BYTES` | `1048576` | Maximum bytes per uploaded attachment (1 MiB) |
| `MEDIA_LINK_TTL_SECONDS` | `86400` | Carrier-facing media grant lifetime (24 hours) |
| `MEDIA_RETENTION_SECONDS` | `604800` | Upload files older than this are deleted once their links have expired (7 days) |
| `MESSAGE_SYNC_MAX_PAGES` | `20` | Pages of message history one sync request may walk |
| `STATE_DATABASE_PATH` | `data/connector.sqlite` | **Required for operation.** One SQLite file holding agent sessions, grants, each agent's event log, queued Salesforce work and correlations across restarts. Keep it on a persistent disk; one connector process opens it at a time. Created `0600` inside a `0700` directory |
| `STATE_ENCRYPTION_KEY` | — | **Required.** Seals everything the state database holds, the tenant API key of every signed-in agent included. Independent random value of at least 32 characters (`openssl rand -base64 32`); the example value is refused at startup. With a different key the connector refuses to start until the state file is moved aside |
| `MAINTENANCE_INTERVAL_MS` | `600000` | How often expired sessions, grants, correlations, queued work and upload files are deleted (10 minutes). Reads already ignore expired records, so nothing depends on when this runs |
| `ICE_SERVERS` | Google and Cloudflare public STUN | JSON array of additional ICE servers for the softphone (for example a static TURN entry), supplementing rather than replacing the default STUN servers. Configuration is never served publicly: ICE servers, TURN credentials included, are returned only with a signed-in session |
| `TURN_CLOUDFLARE_KEY_ID` / `TURN_CLOUDFLARE_API_TOKEN` | unset | Cloudflare TURN key. When both are set, the connector generates short-lived Cloudflare TURN credentials server-side |
| `TURN_CREDENTIAL_TTL_SECONDS` | `3600` | Lifetime requested for generated TURN credentials; cached server-side until shortly before expiry and refreshed in the browser before each call setup, so an agent session (8 hours by default) never dials with expired credentials. A provider that fails is skipped (STUN still works) and retried after a backoff |
| `SESSION_TTL_SECONDS` | `28800` | Agent session lifetime (8 hours) |
| `SESSION_MAX_ACTIVE` | `1000` | Live agent sessions allowed at once |
| `SESSION_RATE_LIMIT_PER_MINUTE` | `30` | Sign-in attempts allowed per client address per minute |
| `REQUEST_TIMEOUT_MS` | `12000` | VoiceML/SCRT upstream timeout |
| `SCV_ALLOW_INSECURE_DEV` | `false` | Allows loopback HTTP SCRT only for local emulation. Never enable in production |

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

- Do not put VoiceML API keys, SIP passwords, or the SCRT private key in Vite variables, static resources, SFDX metadata, or the browser bundle.
- Rotate `RECORDING_LINK_SECRET` independently of tenant credentials. Rotation invalidates outstanding playback links, which is normally desirable during an incident.
- Protect the state file and `STATE_ENCRYPTION_KEY` together. The file holds sealed copies of tenant API keys, transcript text and message bodies; it is useless without the key, and the key should live in your secret manager, not in a shell history or a repository. Include the file in backups: without it a restore signs every agent out and loses queued work.
- Set `SCV_ALLOWED_ORG_IDS` (or `SCV_ORG_ID`) even in a single-tenant deployment; SCRT stays off without one. The private key alone is not an authorization boundary for arbitrary orgs. Each agent session may update and transcribe only the Voice Calls it created, and an update may carry only the fields the connector sends (`isActiveCall`, `endTime`, `agentInteractionDuration`, `recordingLocation`, `totalRecordingDuration`).
- Know who can sign in. Anyone holding a VoiceML API key for an account that can reach the allowed hosts can create a session. Set `VOICEML_ALLOWED_ACCOUNT_SIDS` to the accounts that belong to this deployment, and `SCV_SCRT_BASE_URL`, `SCV_ORG_ID` and `SCV_CALL_CENTER_NAME` so the server fixes where the SCV key is used.
- ICE servers, including any TURN credentials, are delivered only to a browser with a signed-in agent session; configuration is never served publicly. Use time-limited TURN credentials or restrict the TURN server by network policy, because a signed-in agent's browser necessarily holds them.
- Configuration and source files are never served over HTTP: there is no public configuration endpoint, static serving only returns built browser assets, paths that look like configuration/source/manifests are refused, and a `DIST_DIRECTORY` containing configuration or source files makes the connector refuse to start.

<a id="provision-voiceml-and-each-agent"></a>

## 🔑 Provision VoiceML and each agent

Repeat this for every Salesforce agent; do not register multiple agents with the same SIP AOR.

1. **Create the agent’s SIP credential.** Use a unique username and a revocable password.
2. **Map it through Auth/Registrations.** A base credential-list mapping alone is not the registration association.
3. **Confirm the SIP domain and WSS endpoint.** Existing VoiceML browser clients use:
   - AOR: `sip:<username>@<tenant-label>.vml.voice.tel`
   - Registrar: `sip:<tenant-label>.vml.voice.tel`
   - WSS: `wss://<tenant-label>.vml.voice.tel:8443`
4. **Assign an authorized caller ID.** Use an account-owned or verified E.164 number.
5. **Issue the tenant REST credential server-side.** VoiceML uses `Authorization: Basic base64(AccountSid:ApiKey)`. Tenant source-CIDR policy must permit the connector host’s stable egress IP.
6. **Choose the recording model for the call path:**
   - FreeSWITCH/REST/TwiML-owned call: live recording/transcription controls may be used.
   - Direct registered-device call: enable SIP-domain recording; the call does not pass through FreeSWITCH.
7. **Configure the agent’s callback URL** as described below.

<a id="use-the-connector-in-salesforce"></a>

## 📞 Use the connector in Salesforce

### Sign in and availability

1. Open the VoiceML contact-center softphone in Salesforce.
2. Complete the VoiceML login if prompted.
3. Wait for the softphone to report that it is registered.
4. Set the Salesforce presence status to the intended available state.

The connector reports only the features it actually implements. Unsupported transfer/conference/supervisor controls are not advertised as working.

### Outbound call

1. Open a Contact, Lead, Account, or phone-enabled record and click its number, or use the embedded dialpad.
2. Use a complete E.164 destination. If the record provides a separate prefix, the connector applies it before validating.
3. The connector creates the SCRT Voice Call first, then starts the SIP INVITE.
4. Answer the real callee and verify audio in both directions.
5. During the call:
   - **Mute/Unmute** disables/enables the agent’s outbound audio track.
   - **Hold** sends a hold re-INVITE and suppresses local audio; **Resume** renegotiates and restores it.
   - **Dialpad** sends DTMF through the active call.
   - **Hang up** terminates the SIP dialog and completes the Voice Call.
6. Finish after-call work in Salesforce.

A second initial call while one is active is refused rather than silently merging.

### Inbound call

1. An inbound INVITE creates a ringing Voice Call with the derived VoiceML Call SID.
2. Choose **Answer** to accept media or **Decline** to reject the INVITE.
3. Far-end hangup also completes the Salesforce record and starts after-call work.

### Recording playback and transcripts

- Recording events update the Voice Call’s recording location and duration.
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

Example TwiML shape (replace the callback with the agent’s actual value and use a real test destination):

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
    <Number>+16315550100</Number>
  </Dial>
</Response>
```

The callback’s exact external URL matters. VoiceML’s signature covers that URL plus the sorted form parameters. If a reverse proxy changes the public host, scheme, or path, callback verification will fail.

### Direct-device recording

For a direct registered-device call, configure recording on the SIP domain rather than relying on the FreeSWITCH live-call controls. The connector exposes authenticated GET/POST helpers:

```text
GET  /api/voiceml/sip-domains/{DomainSid}/recording
POST /api/voiceml/sip-domains/{DomainSid}/recording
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

For two-track recording, `record-from-answer-dual` is the appropriate starting point. Recording finalization still depends on the VoiceML/OpenSIPS call-record path and a correctly configured callback. Offline transcription of those recordings is a separate remaining milestone.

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
- Allow VoiceML SIP WSS and REST/callback traffic through the network firewall.
- Allow microphone access in the browser and in Salesforce’s iframe delegation. The Express permissions policy alone is insufficient.
- Do not broaden or patch the official connector SDK’s Salesforce origin checks.
- If agents need TURN, configure Cloudflare TURN above, deploy your own relay, or enter a static ICE entry in the login form's **ICE / TURN servers** field.

<a id="production-operation"></a>

## 🛡️ Production operation

### Single-replica deployment

The connector is one process with one state file:

- run one replica. Do not point two processes at one `STATE_DATABASE_PATH`, and do not run rolling multi-replica deployments behind one address: a second replica could not reach the agent streams the first one holds;
- keep `STATE_DATABASE_PATH` and `MEDIA_STORAGE_DIR` on a persistent disk, and `STATE_ENCRYPTION_KEY` in your secret manager;
- use a process manager with bounded graceful shutdown.

On restart, signed-in agents stay signed in, recording and media links keep working, queued Salesforce work resumes, and each agent's stream is sent what arrived while the connector was down. Restart recovery is covered by automated tests; exercising it on a deployed connector is on the [verification checklist](verification.md).

### Reverse proxy

Terminate TLS and preserve the original public scheme/host/path. `PUBLIC_BASE_URL` must match the externally visible origin exactly. Callback signature errors and recording-link host mismatches are usually caused by a proxy rewriting this value.

Set `TRUST_PROXY` to the proxy's hop count or address range. Without it every agent shares the proxy's address for the sign-in rate limit.

### Shutdown

On `SIGTERM` or `SIGINT` the connector stops the Pub/Sub subscription, gives Salesforce work in flight up to two seconds to finish, closes every event stream, lets requests still in flight finish, closes the state database, and forces an exit only after 10 seconds.

### Secrets and logs

- Mount the SCRT private key, recording-link secret and state encryption key through your secret manager.
- Do not log request Authorization headers, VoiceML credentials, SIP passwords, or full callback query strings.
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

All responses are JSON except recording audio and the SSE stream. Authenticated endpoints require:

```text
Authorization: Bearer <agent-session-token>
X-CSRF-Token: <agent-csrf-token>
```

| Method and path | Authentication | Purpose |
| --- | --- | --- |
| `GET /api/health` | Public | Process health only |
| `GET /api/config` | Agent | Deployment configuration for the browser: ICE servers (with any TURN credentials) and the upload limit. Configuration is never public |
| `POST /api/public/session` | VoiceML credential | Validate credential and create an agent session |
| `GET /api/session` | Agent | Read session metadata, event stream URL, and callback URL |
| `POST /api/session/logout` | Agent | Revoke session and associated grants/stream |
| `GET /api/messages/conversations` | Agent | List contact threads, reusing media grants that are still live |
| `POST /api/messages/sync` | Agent | Walk history from the newest page (or from `cursor`, a previous response's `next`) for a bounded number of pages; `stopWhenKnown` stops at the first page that changed nothing |
| `POST /api/messages/media` | Agent multipart | Upload one MMS attachment for signed public delivery |
| `POST /api/messages` | Agent | Send SMS/MMS through VoiceML Messages |
| `GET /api/messages/{sid}` | Agent | Fetch one stored message and attachment metadata |
| `POST /api/scv/voice-calls` | Agent | Create an SCRT Voice Call |
| `PATCH /api/scv/voice-calls/{voiceCallId}` | Agent | Update SCRT Voice Call state, durations, or recording location |
| `POST /api/scv/voice-calls/{vendorCallKey}/messages` | Agent | Create a final transcript message |
| `POST /api/scv/voice-calls/{vendorCallKey}/realtime-transcripts` | Agent | Forward interim transcription events |
| `POST /api/voiceml/calls/{callSid}/recordings` | Agent | Start recording where supported |
| `GET /api/voiceml/calls/{callSid}/recordings` | Agent | List call recordings |
| `POST /api/voiceml/calls/{callSid}/recordings/Twilio.CURRENT` | Agent | Pause (`Status=paused`) or resume (`Status=in-progress`) |
| `POST /api/voiceml/recording-links` | Agent | Resolve recording metadata and create a signed playback grant |
| `GET /api/public/recordings/{grantId}/content` | Signed, expiring grant | Stream recording audio with Range support |
| `GET /api/voiceml/sip-domains/{domainSid}/recording` | Agent | Read direct-device recording configuration |
| `POST /api/voiceml/sip-domains/{domainSid}/recording` | Agent | Update direct-device recording mode/trim |
| `GET /api/public/events/{streamId}` | Random stream token | Subscribe to the agent’s VoiceML SSE events; a reconnecting browser resumes after the last event it received |
| `POST /api/public/voiceml/events/{webhookId}` | VoiceML HMAC | Ingest recording, transcription, inbound-message, and delivery-receipt callbacks |

Session creation returns `sessionToken`, `csrfToken`, `eventsUrl`, `webhookUrl`, `accountSid`, `baseUrl`, `expiresAt`, and `iceServers`. It never returns the VoiceML API key.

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

The suite covers call lifecycle and duplicate-event suppression, SIP session behavior, DTMF and hold, SCRT JWTs and payloads, VoiceML paths/forms, session expiry and CSRF, signed playback and Range streaming, callback validation/deduplication, the agent's event log and resume after a disconnect or a restart, SSE delivery, SMS/MMS send/upload/download, opt-out, delivery races, Salesforce OAuth, Interaction payloads, AgentWork, attachment re-hosting, Pub/Sub replay, the sealed state database and its transactions, and restart recovery at the store, bridge and HTTP level.

### Required live checks

Use a scratch org and the dedicated real VoiceML test numbers. The detailed checklist is in [`docs/verification.md`](docs/verification.md). At minimum:

- deploy metadata and import a Contact Center;
- register two distinct agents and make an outbound and inbound call;
- verify two-way audio, DTMF, mute, hold/resume, decline, and both hangup directions;
- confirm exactly one Voice Call and one terminal event per call;
- verify direct-device recording has both tracks, seeking works in Salesforce, and links expire correctly;
- verify final transcripts once per track and duplicate callbacks do not duplicate them;
- verify callback replay during a disconnect, then restart the connector: agents stay signed in and receive what arrived meanwhile;
- send a text-only SMS and a media-only MMS, verify VoiceML `MessageSid` and status progression, and play the attachment through the signed grant;
- deliver the same inbound MMS twice and confirm one message, one Salesforce interaction, and one work item;
- verify STOP returns 21610 on the next send, START re-enables it, and HELP does not change block state;
- for BYO CCaaS, confirm text and attachment interactions, AgentWork creation once, agent reply through Pub/Sub, attachment re-hosting, and acknowledgement only for `delivered`;
- verify live `sent`, `failed`, `delivered`, and `undelivered` callbacks against the connector’s real HMAC validator (the platform signs them; this is now a live-verification item, not a platform fix).

<a id="troubleshooting"></a>

## 🔧 Troubleshooting

| Symptom | What to check |
| --- | --- |
| `401` when creating a session | VoiceML AccountSid/API key, tenant source-CIDR policy, API base URL allowlist, and HTTPS origin |
| `403`, `429` or `503` when creating a session | `VOICEML_ALLOWED_ACCOUNT_SIDS`, the per-address sign-in limit (`SESSION_RATE_LIMIT_PER_MINUTE`, and `TRUST_PROXY` behind a proxy), or `SESSION_MAX_ACTIVE` |
| The connector refuses to start | A setting that would silently disable a limit, a placeholder or short `RECORDING_LINK_SECRET` or `STATE_ENCRYPTION_KEY`, malformed `ICE_SERVERS`, or a state file written by a newer connector; the message names the setting |
| SIP registration times out | WSS URL, SIP password, Auth/Registrations mapping, firewall/NAT, and whether another client already owns the same AOR |
| Inbound calls do not arrive | Registration state, competing registrations for the same identity, SIP-domain routing, and the second-call 486 rule |
| Microphone is never requested | This is intentional until dial/answer. If it still fails then, check HTTPS, browser permission, and Salesforce iframe microphone delegation |
| Call connects but there is no audio | Remote-audio playback/autoplay, ICE/STUN reachability, Opus support, and whether the network requires TURN |
| Hold fails or state becomes inconsistent | Re-INVITE support through the SIP path and whether a second re-INVITE is already pending |
| `400`/`404` during recording control | Whether the call is FreeSWITCH-owned or direct-device, and whether the derived VoiceML Call SID matches the call-record row |
| Recording playback returns `403` | Grant expiry, logout revocation, signing-secret rotation, or `PUBLIC_BASE_URL` differing from the URL Salesforce used |
| Callback signature is invalid | Exact public scheme/host/path, the tenant API key used for HMAC, and proxy/body transformations |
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
    sip-softphone.js        SIP.js registration, calls, media, controls
  api-client.js             Browser → backend API client
  ice-servers.js            Default Google/Cloudflare STUN servers (shared with the backend)
  event-stream.js           Per-agent SSE client
  messages.js               Standalone SMS/MMS conversation UI
  call-model.js             Salesforce PhoneCall construction and active-call DTOs
  config.js                 Salesforce/agent/destination normalization
  session.js                Tab-scoped session persistence
  main.js, login.js         Browser entry points

server/
  app.js                    Express routes and security headers
  index.js                  Process startup/shutdown
  config.js                 Environment configuration
  state-db.js               SQLite state database: schema, transactions, sealed values, expiry
  state-key.js              STATE_ENCRYPTION_KEY parsing
  session-store.js          Expiring sessions, what they created, and recording grants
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
scripts/                    Salesforce metadata deploy guard
tests/                      Unit and local HTTP integration tests
```

<a id="development-roadmap"></a>

## 🛠️ Development roadmap

1. Run the complete scratch-org/PSTN checklist with real VoiceML test numbers.
2. Exercise restart recovery on a deployed connector. Sessions, grants, event logs, callback jobs and correlation are durable and expire on their own; a second replica would need a networked database and cross-replica delivery, to be added when a deployment needs it.
3. Automate per-agent SIP provisioning and VoiceML application/callback management.
4. Add direct-device recording transcription and call-record association.
5. Implement transfer/conference/supervision only after live VoiceML behavior is captured and verified, then enable those SCV capabilities.
6. Add operator guidance for sizing Cloudflare TURN usage on restricted agent networks (generation, refresh and STUN fallback are implemented).
7. Complete the live messaging verification of signed StatusCallbacks. Salesforce conversation correlation and message/delivery status are durable, and Pub/Sub replay positions are kept in `SFDC_PUB_SUB_REPLAY_FILE`.

<a id="third-party-notices"></a>

## 📜 Third-party notices

Salesforce’s connector SDK is used unmodified under its upstream terms. Salesforce does not endorse VoiceML or VoiceTel. Upstream notices and license texts are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`licenses/`](licenses/). No demo private keys, sample credentials, generated Salesforce bundles, or sample audio are included.

Primary development and production infrastructure: [VoiceTel Communications](https://voicetel.com).

<a id="license"></a>

## ⚖️ License

This project is licensed under the [MIT License with the Commons Clause License Condition](LICENSE): you may use, copy, modify and distribute it freely, but you may not Sell it — including offering it to third parties, for a fee, as a hosted or supported product or service whose value derives substantially from this software. Third-party components remain under their own terms; see [Third-party notices](#third-party-notices).
