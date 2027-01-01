# Set up VoiceML for Salesforce Service Cloud Voice

**Goal:** Sign one test agent into a Salesforce console, place and receive a call, and find the completed Voice Call records in Salesforce. Start with a sandbox or scratch org and dedicated test numbers. Real calls can incur charges.

**Check your checkout.** This guide describes [v0.5.3](https://github.com/voicetel/voiceml-salesforce/tree/v0.5.3) and later, which support server-managed REST keys and reload the agent file automatically. Before upgrading from [v0.5.1](https://github.com/voicetel/voiceml-salesforce/tree/v0.5.1) or earlier, note that those builds require the REST key at login and read the agent file only at startup. Use `git describe --tags --always` to distinguish builds with the same package version.

| What do you want to do? | Start here |
| --- | --- |
| Try the software without accounts or phone calls | [1. Run the local checks](#1-run-the-local-checks) and stop there |
| Set up a new contact center | Follow steps 1–9 in order |
| Add someone to an existing contact center | [VoiceML prerequisites](#3-prepare-voiceml) → [agent CLI](#4-add-the-first-agent) → [Salesforce access](#8-give-the-agent-access) → [sign-in](#9-sign-in-and-test-calls) |
| Sign in as an agent | [Six login fields](#agent-sign-in-card) |
| Configure recording, transcription or SMS | [Optional services](#10-connect-optional-services) |
| Replace a key or remove an agent | [Maintain agent access](#11-maintain-agent-access) |
| Something failed | [Troubleshooting](#troubleshooting) |

**What runs where:** Salesforce embeds two pages from your connector host: `/` for call controls and `/login.html` for sign-in. The same host serves `/api` and signs requests to Salesforce’s telephony service (SCRT). The agent’s browser connects directly to VoiceML for signaling and audio. Uploading Salesforce metadata alone does not install the web service.

## 1. Run the local checks

Use **Bash** on Linux, macOS or WSL, with Git, Node.js **22.13 or newer**, npm and OpenSSL installed. Run commands from the repository root unless noted. Start in a private working directory outside any web root. If you already have a checkout, skip the first two commands.

```bash
git clone https://github.com/voicetel/voiceml-salesforce.git
cd voiceml-salesforce
node --version
npm --version
openssl version
npm ci
npx playwright install chromium --only-shell
npm run verify:latest
```

On a Linux runner missing browser libraries, use `npx playwright install --with-deps chromium --only-shell` with permission to install OS packages. `npm run check` covers lint, tests and build without the browser.

**Checkpoint:** `npm run verify:latest` prints the SDK version being tested and exits successfully after the embedded login check. It fetches the current SDK, builds `dist/` and uses simulated services. No `.env`, Salesforce login or VoiceML credentials are needed. This is the stopping point for an evaluation without live services.

### Gather these before continuing

| Owner | What to have ready |
| --- | --- |
| Salesforce admin | An org entitled to **Service Cloud Voice with Partner Telephony**, an admin with deployment and Contact Center access, and one licensed test user. A Dev Hub is needed only for a scratch org. |
| VoiceML admin | A test account, REST API key, one RTC identity, its own signing key and secret, an outgoing TwiML application, a registration-enabled domain and two test numbers. See [step 3](#3-prepare-voiceml). |
| Operator | A stable HTTPS origin such as `https://voice-stage.example.com`, a trusted TLS certificate, a reverse proxy, one Node process and persistent local storage. Agent browsers and VoiceML must reach that origin. |
| Test agent | A supported desktop browser, headset, microphone permission, access to the console app and a second device or tester to answer the test number. |

Use **one origin** throughout. Replace `https://voice-stage.example.com` everywhere with your own scheme and hostname, including a port only if required. Do not add a path, trailing slash or `/api`. Keep production credentials and customer numbers out of this exercise.

## 2. Choose the Salesforce org

Install the [Salesforce CLI](https://developer.salesforce.com/tools/salesforcecli) on the admin workstation. Run `sf --version` and choose **one** option below. Both use the local alias `voiceml-scv`. Choose a different alias throughout if that name is already in use. None of these commands changes the default target org.

**Option A — existing sandbox.** Sign in with the sandbox administrator. Use your sandbox’s My Domain login URL if your organization requires it.

```bash
sf org login web --instance-url https://test.salesforce.com --alias voiceml-scv
```

**Option B — new scratch org.** Sign in to your Dev Hub, then create the org. The [scratch definition](../config/project-scratch-def.json) requests `ServiceCloudVoicePartnerTelephony:5`. If Salesforce rejects the feature, check Dev Hub entitlements or use an enabled sandbox.

```bash
sf org login web --alias voiceml-hub
sf org create scratch --target-dev-hub voiceml-hub \
  --definition-file config/project-scratch-def.json --alias voiceml-scv
```

**For either option**, confirm the target before deploying anything:

```bash
sf data query --target-org voiceml-scv --query "SELECT Id, Name FROM Organization"
sf org open --target-org voiceml-scv
```

Record the organization ID (`00D…`) exactly as returned. Confirm the organization name and that **Setup** exposes the partner telephony and Omni-Channel settings. If they are missing, resolve licensing and administrator permissions first. Keep this org ID separate from the VoiceML account SID (`AC…`).

## 3. Prepare VoiceML

Ask the VoiceML administrator to complete these steps in the **same test account**. The repository’s agent CLI manages connector settings. It cannot create provider resources.

1. **Account and REST access:** collect the account SID (`AC…`) and REST base URL, normally `https://voiceml.voicetel.com`. Obtain an authorized REST API key. If the account restricts source IPs, allow the connector server’s public egress IP. Sign-in verifies the key by listing incoming phone numbers.
2. **Agent:** choose an identity such as `agent_1` (1–121 ASCII letters, digits or underscores). Enable registration for that identity on the account’s SIP domain. Make a separate signing key (`SK…`) for this agent and save its secret in a secret manager. The REST API key, signing secret and agent access key are three different credentials.
3. **Outgoing calls:** create or select a TwiML application (`AP…`) with a working voice handler. Configure the handler to read the three parameters below. The connector supplies values; your handler performs the dial. Confirm an authorized caller ID and restrict test destinations to approved numbers.
4. **Incoming calls:** route a dedicated inbound number (DID) to the registered RTC identity on the selected domain. Confirm which identity should ring. Assigning a Salesforce user to a Contact Center does not create a VoiceML inbound route.
5. **Test plan:** identify a second dedicated number that a tester can answer. Confirm your account allows calls between the test endpoints. Keep recording off until you have permission to record.

| Case-sensitive application parameter | What the handler must do |
| --- | --- |
| `To` | Validate the E.164 destination and route the outgoing call to it. |
| `From` | Check that this caller ID is authorized for the agent/account. Explicitly apply it as caller ID if intended. Passing `From` alone does not set the displayed caller ID. |
| `VendorCallKey` | Preserve the `scv-…` identifier for correlation. Keep it distinct from the provider Call SID (`CA…`) and Salesforce Voice Call ID (`0LQ…`). |

### Choose the registration target

| VoiceML setup | What to supply to `npm run agents` |
| --- | --- |
| Account default | Omit both SIP options. The SDK derives `<account-sid>.vml.voice.tel`. Confirm the account’s first registration-enabled domain is the intended one. |
| Specific managed domain | Supply `--sip-domain tenant.vml.voice.tel`, replacing the example with the assigned hostname. |
| Custom domain | Supply both `--sip-domain` with the bare hostname and `--sip-server` with the exact trusted `wss://` URL provided by VoiceML. An external domain requires an explicit server. |

The registration edge receives the RTC token. Verify the hostname, TLS certificate and account before using an override. Never take an edge address from the login form.

## 4. Add the first agent

Run this on the connector host as the service user or on a secured provisioning machine. The examples use `data/agents.json` relative to the repository root. If provisioning elsewhere, transfer the file securely and give only the service user read access. Keep the file outside `dist/` and `public/`.

Use a private terminal with session recording and shell tracing disabled. Paste the entire block, then enter each value without quotes at the prompt. The signing secret is hidden as you type. This example uses the account default domain.

```bash
(
umask 077
read -rp 'VoiceML account SID (AC…): ' ACCOUNT_SID
read -rp 'Signing key SID (SK…): ' SIGNING_SID
read -rp 'Outgoing application SID (AP…): ' APP_SID
read -rsp 'Signing key secret: ' SIGNING_SECRET
printf '\n'
printf '%s\n' "$SIGNING_SECRET" | npm run agents -- add agent_1 \
  --file data/agents.json --account "$ACCOUNT_SID" \
  --signing-key "$SIGNING_SID" --application "$APP_SID" \
  --signing-secret-stdin
)
```

**Save the access key now.** The CLI prints a new random `agentAccessKey` once. Deliver it privately to this agent using an approved password manager. The file contains only a hash of that access key, but **does contain the signing secret**. Do not share the file, post terminal output or commit it. Lost the printed key? [Rotate it](#11-maintain-agent-access).

If you need a **custom** registration target, run this additional command before starting the service. For a managed domain, omit the `--sip-server` line and the preceding backslash.

```bash
npm run agents -- set-sip agent_1 --file data/agents.json \
  --sip-domain tenant.example.com \
  --sip-server wss://edge.example.com:8443
```

Check the result without printing secrets:

```bash
npm run agents -- check --file data/agents.json
npm run agents -- list --file data/agents.json
```

**Checkpoint:** Expect `OK: 1 agent` on a new installation. `list` should show `agent_1` with the intended account, signing key, application and SIP target. `OK: 0 agents` can mean the path is wrong. These checks validate the file structure; registration tests come later.

## 5. Configure the connector host

### Create the Salesforce signing certificate

On a fresh **non-production** installation, generate the key pair once. If these files already exist, use the existing pair or plan a coordinated certificate change. The telephony certificate is separate from the HTTPS certificate served to browsers.

```bash
umask 077
mkdir -p .secrets
openssl genrsa -out .secrets/scv-private-key.pem 2048
openssl req -new -x509 -key .secrets/scv-private-key.pem \
  -out .secrets/scv-public-certificate.pem -days 365 \
  -subj "/CN=VoiceML SCV Staging"
openssl x509 -in .secrets/scv-public-certificate.pem -noout -subject -dates
```

Keep `scv-private-key.pem` on the server. Transfer **only** `scv-public-certificate.pem` to the Salesforce administrator for [step 7](#7-deploy-and-import-the-contact-center). Record the expiry date and schedule replacement before then.

### Create the environment file

For a fresh staging host, the following creates a private `.env` from the template and fills **only** the two random secrets. It refuses to overwrite an existing `.env`. For an existing installation, preserve both secrets and edit the configuration in place. Changing `STATE_ENCRYPTION_KEY` prevents the service from opening its database.

```bash
node --input-type=module <<'NODE'
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const text = readFileSync('.env.example', 'utf8')
  .replace(/^STATE_ENCRYPTION_KEY=.*$/m, `STATE_ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`)
  .replace(/^RECORDING_LINK_SECRET=.*$/m, `RECORDING_LINK_SECRET=${randomBytes(48).toString('base64')}`);
writeFileSync('.env', text, { flag: 'wx', mode: 0o600 });
NODE
```

Open `.env` privately. **Edit the existing lines** and uncomment `VOICEML_AGENTS_FILE`. Do not paste a second copy of the settings. Replace each example host and each `REPLACE_…` value.

```dotenv
HOST=127.0.0.1
PORT=3030
PUBLIC_BASE_URL=https://voice-stage.example.com
SCV_PRIVATE_KEY_FILE=.secrets/scv-private-key.pem
SCV_ORG_ID=REPLACE_WITH_SALESFORCE_ORG_ID
SCV_CALL_CENTER_NAME=VoiceML_Contact_Center
SCV_SCRT_BASE_URL=
SCV_ALLOW_INSECURE_DEV=false
VOICEML_AGENTS=
VOICEML_AGENTS_FILE=data/agents.json
CALLBACK_ROUTE_TTL_SECONDS=2592000
OPERATOR_API_TOKEN=
VOICEML_ALLOWED_ACCOUNT_SIDS=REPLACE_WITH_VOICEML_ACCOUNT_SID
VOICEML_ALLOWED_BASE_URLS=https://voiceml.voicetel.com
SOFTPHONE_WSS_ORIGINS=wss://REPLACE_WITH_ACTUAL_EDGE_HOST:8443
STATE_DATABASE_PATH=./data/connector.sqlite
MEDIA_STORAGE_DIR=./data/media
SFDC_MESSAGING_ENABLED=false
```

- **Salesforce:** `SCV_ORG_ID` pins the org. Leave `SCV_ALLOWED_ORG_IDS` empty for this single-org example, or include the same exact ID if using an allowlist. Salesforce supplies `scrtUrl` during initialization. Once confirmed, pin `SCV_SCRT_BASE_URL` to that HTTPS `*.salesforce-scrt.com` base URL. The server appends `/telephony/v1`; do not append it yourself. Your Lightning login URL is a different service.
- **Agents:** choose either the file above or inline `VOICEML_AGENTS` JSON. Setting both to nonempty values stops startup. The connector reloads valid file changes while running. Restart after changing the file path or inline environment settings. Service environment variables already set by the host can override `.env`.
- **WebSockets:** use the actual `wss://` origin, including the correct port, without a path. For a derived domain use `wss://<account-sid>.vml.voice.tel:8443` with the actual account SID. An empty list permits any `wss:` destination. With restrictions enabled the connector also adds explicitly configured agent edges.
- **Storage:** run a single connector process. Store the database, media and agent file on persistent storage. Use absolute paths for service managers or containers if their working directory differs. Protect the agent file and backups; keep the encryption key in a separate secret manager. Use independent secrets for each environment.

See the [environment reference](../README.md#configure-the-connector) for TTLs, session limits, proxy settings and additional ICE servers.

## 6. Start the service and check HTTPS

Use the build and dependencies from step 1 together. If you build on another host, use the same source revision and repeat step 1; npm may have published a newer SDK in the meantime. Run from the directory containing `.env`.

```bash
npm start
```

Leave it running. From a second terminal on the same host:

```bash
curl -fsS http://127.0.0.1:3030/api/health
```

**Checkpoint:** Expect `{"status":"ok"}`. This confirms the HTTP service is running. Sign-in, provider connectivity and Salesforce permissions still need testing.

### Publish the connector

1. Create DNS for your chosen host. Install a browser-trusted TLS certificate at the reverse proxy. Route the **entire origin** to `http://127.0.0.1:3030` when the proxy runs on the same host. Keep the Node listener private. A proxy in another container needs a reachable private service address.
2. Preserve the external host, scheme, request path and query string. Forward authorization, CSRF and callback signature headers, form bodies and `Range` requests unchanged. Disable caching for `/api/`. Disable response buffering and allow long-lived connections for `/api/public/events/` (server-sent events).
3. Configure `TRUST_PROXY` only for your actual proxy topology. `1` is appropriate for exactly one trusted hop with no direct access to Node and correctly overwritten forwarding headers. Redact callback paths, stream tokens, grants, auth headers and request bodies from proxy logs.
4. From an agent network, replace the example origin and check all three URLs:

```bash
ORIGIN=https://voice-stage.example.com
curl -fsS "$ORIGIN/api/health"
curl -fsS -o /dev/null -w '%{http_code}\n' "$ORIGIN/"
curl -fsS -o /dev/null -w '%{http_code}\n' "$ORIGIN/login.html"
```

Expect the health JSON and two `200` responses. Open `/login.html` in a browser and check for six fields. Resolve TLS warnings, unexpected redirects or missing assets before proceeding.

### Check connectivity from each location

| From | To | Why |
| --- | --- | --- |
| Agent browser | Connector HTTPS, VoiceML HTTPS and the configured WSS edge | Pages, API, events, EndpointEvents and registration |
| Agent browser | VoiceML media endpoints and STUN/TURN | Two-way audio; allow the ports and protocols supplied by your network/provider team |
| Connector host | VoiceML REST and Salesforce SCRT over HTTPS | Validate login, manage recordings and write Voice Calls |
| VoiceML | The connector’s public HTTPS callback path | Recording, transcription and messaging callbacks |

The SDK provides Google and Cloudflare STUN defaults. For restrictive networks, configure both `TURN_CLOUDFLARE_KEY_ID` and `TURN_CLOUDFLARE_API_TOKEN` or supply approved relays in `ICE_SERVERS`. Restart the service after changes. Test on the actual agent network, including a UDP-restricted connection if applicable.

### Optional: isolate registration before Salesforce setup

Open `https://voice-stage.example.com/login.html` directly. Use the [sign-in card](#agent-sign-in-card). Expect a redirect to `/`, **VoiceML softphone connected.** and an enabled Call button. No call is needed. **Sign out and close this tab** before using Salesforce. Standalone sessions skip Salesforce records and can register separately from embedded frames. The [staging browser check](verification.md#opt-in-staging-verification) can automate this with a dedicated test identity.

## 7. Deploy and import the Contact Center

On the admin workstation use the same code revision as the connector. There are two separate tasks: deploy the vendor definition with `sf`, then import the Contact Center XML in Salesforce Setup.

### Deploy the vendor definition

Edit [voiceML.ConversationVendorInformation-meta.xml](../force-app/main/default/ConversationVendorInformation/voiceML.ConversationVendorInformation-meta.xml). Replace only the two loopback URLs with your public origin and its login page:

```xml
<connectorUrl>https://voice-stage.example.com</connectorUrl>
<customLoginUrl>https://voice-stage.example.com/login.html</customLoginUrl>
```

Check that both origins match `PUBLIC_BASE_URL` exactly. Retain `clientAuthMode=Custom`, `serverAuthMode=None` and `developerName=voiceML`. Keep optional partner flags unchanged. No extra XML setting is required for hold/resume.

```bash
unset ALLOW_DEV_CONNECTOR_URL
npm run verify:metadata
sf project deploy start --dry-run --source-dir force-app --target-org voiceml-scv
```

**Checkpoint:** Confirm the preflight prints both intended URLs and the dry run succeeds against the expected org. The preflight checks the XML locally; it does not reach the org. For a formal validation job where required, use `sf project deploy validate --source-dir force-app --target-org voiceml-scv` and satisfy the org’s test requirements.

Deploy only after review:

```bash
sf project deploy start --source-dir force-app --target-org voiceml-scv
```

Wait for a successful deployment. If the command returns a job ID before completion, check `sf project deploy report --job-id YOUR_JOB_ID --target-org voiceml-scv`. The project targets API `64.0`. Keep environment-specific URL changes out of shared templates intended for other orgs.

### Prepare a private import copy

Put the public certificate from step 5 at `.secrets/scv-public-certificate.pem` on the admin workstation. This command inserts the PEM, including its header and footer, into a new copy of the [Contact Center template](../config/contact-center.xml). It checks for a valid public certificate and refuses to overwrite an existing output file.

```bash
node --input-type=module <<'NODE'
import { X509Certificate } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const cert = new X509Certificate(readFileSync('.secrets/scv-public-certificate.pem'));
const xml = readFileSync('config/contact-center.xml', 'utf8');
const marker = 'REPLACE_WITH_PUBLIC_CERTIFICATE_PEM';
if (!xml.includes(marker)) throw new Error('Check the Contact Center template');
writeFileSync('.secrets/contact-center.xml', xml.replace(marker, cert.toString().trim()),
  { flag: 'wx', mode: 0o600 });
NODE
```

Review `.secrets/contact-center.xml` before importing:

| XML item | Expected value |
| --- | --- |
| `reqVendorInfoApiName` | `voiceML`, matching the deployed developer name in this unnamespaced project |
| `reqInternalName` | `VoiceML_Contact_Center`, exactly matching `SCV_CALL_CENTER_NAME` and the signed request subject |
| `reqDisplayName` | `VoiceML Contact Center`, the name admins and agents recognize |
| `reqTelephonyIntegrationCertificate` | Public certificate only, beginning `-----BEGIN CERTIFICATE-----` |
| `reqLongDistPrefix` | Template default `+1`; review for your dialing plan. Use complete international numbers for testing. |

In Salesforce **Setup**, search Quick Find for **Contact Centers** under partner telephony. Choose the option to create/import a partner Contact Center, select the deployed VoiceML vendor if prompted and upload **`.secrets/contact-center.xml`**. Labels vary by Salesforce release. Open the resulting **VoiceML Contact Center** and confirm its internal name. If the center already exists, review that center’s settings and certificate before changing it; avoid a duplicate import.

## 8. Give the agent access

Use the **test user** for the final checks. An admin’s broader permissions can hide missing agent access.

1. **User:** in Setup → Users, open the agent. Assign the org’s applicable Service Cloud Voice partner telephony license and agent permission sets. Confirm access to the console app, Omni-Channel, Voice Call records and the test contacts.
2. **Contact Center:** open **VoiceML Contact Center** and add the test user through its user/membership controls. Verify the user appears in the member list. `userSyncingSupported` is disabled, so provisioning `agent_1` on the server does not add the Salesforce user.
3. **Omni-Channel:** enable Omni-Channel if needed. Create or select an available presence status for the voice service channel. Grant the user access to that status through a permission set or profile and assign a presence configuration with enough capacity for a call. Check queue membership and routing if the org uses queues.
4. **Console:** in Setup → App Manager, edit the Lightning console app used by the agent. Check its utility items for Omni-Channel and add **VoiceML RTC Utility** from the deployed `voiceMlRtcUtility` Lightning Web Component. Set the component's `connectorUrl` property to the public HTTPS origin followed by `/utility`. Confirm the agent has access to the utility bar option and the app's navigation includes the objects agents need. Save and reopen the console.
5. **Browser trust:** in Setup → Trusted URLs (formerly CSP Trusted Sites), allow the connector’s exact HTTPS origin for the applicable Lightning context and frame loading (`frame-src`). Review the browser console for blocked resources. Keep Salesforce origin checks enabled. The host page must delegate microphone access to the embedded connector; the agent must also grant browser and OS permission. Microphone capture begins on dial or answer.

**Checkpoint:** Sign in as the test user, open the console and expand Omni-Channel. The voice sign-in flow should open the custom login page and the assigned presence status should be available. If no voice controls appear, check licensing, membership, app access and presence settings before rotating keys.

## 9. Sign in and test calls

### Agent sign-in card

Open the assigned console and the VoiceML login in Omni-Channel. The form shows six fields. If the administrator configured `apiKey` in your server-side agent entry, leave the REST API key blank. You still need your agent access key. Never send credentials in a support ticket.

| Login label | Value |
| --- | --- |
| Account SID | The VoiceML `AC…` account used in step 4 |
| REST API key | Required only when the server does not supply it. A configured key takes precedence. |
| API base URL | Usually `https://voiceml.voicetel.com`; must match the server allowlist |
| Agent identity | Exact identity, for example `agent_1` |
| Agent access key | The raw key printed once by `npm run agents -- add` or `rotate-key` |
| Caller ID | The agent’s authorized number in E.164 format: `+`, country code and number, without spaces |

Select **Connect** once. Wait for **Connected**, then choose the available voice status. The two password fields clear after successful sign-in. If sign-in times out, check whether a session is already active before retrying. Sign out before switching identities. The signing secret, private key, application SID and access-key hash never belong in this form.

### First outbound and inbound calls

1. **Outbound:** open a test Contact with the dedicated destination number and click to dial. Allow microphone access. Ask the tester to confirm the displayed caller ID and answer. Verify each person can hear the other.
2. **Controls:** mute and unmute. Once connected, select **Hold** and ask the tester to confirm they cannot hear the agent. Hold music depends on provider settings. Select **Resume** and verify two-way speech. Repeat while muted; resuming should preserve mute.
3. **Finish:** hang up and complete after-call work. Find the Voice Call in Salesforce. Confirm there is one record for this call, with the correct participants, direction and end time. Check the VoiceML call log for the corresponding Call SID. An outbound SID may appear only after ringing or answer.
4. **Inbound:** call the assigned DID from the other test device. Confirm only the expected agent rings, answer, check both audio directions and have the remote party hang up. Verify a separate completed inbound Voice Call. Repeat and decline once to check the decline path.

If either call fails, record the UTC time, direction, browser version, connector version and sanitized error code. Keep provider and Salesforce record IDs in an approved internal system. Never attach raw network captures, keys, token-bearing URLs or customer audio.

## 10. Connect optional services

### Recording and transcription

Obtain recording consent and confirm retention rules first. In the embedded login page after sign-in, expand **VoiceML callback configuration**. Use the URL for that agent in the VoiceML application that owns the call. For the standalone session, the `/messages` page also shows its callback URL. The callback route is now stable for the agent's account and identity for `CALLBACK_ROUTE_TTL_SECONDS` (30 days by default), including across logout, session expiry and connector restarts; re-signing in refreshes the sealed tenant credential used to verify callbacks. Do not share one callback URL across different agents. Verify the VoiceML prerequisites in the [transfer and conference design](transfer-conference-design.md) before enabling transfer/conference controls for agents.

| VoiceML operation | Callback field |
| --- | --- |
| `<Start><Transcription>` | `statusCallbackUrl` |
| `<Dial>` recording | `recordingStatusCallback` |
| REST recording creation | `RecordingStatusCallback` |

The callback URL has the form `https://voice-stage.example.com/api/public/voiceml/events/<webhook-id>`. Treat it as sensitive. A route expires only when `CALLBACK_ROUTE_TTL_SECONDS` elapses without a sign-in or the connector's data is removed, so configure the agent's application once and avoid using one URL for multiple agents.

Place another authorized test call. Wait for finalization and verify playback, seeking, duration and final transcript entries in Salesforce. Correlate the actual `Call.parameters.CallSid` with the callback’s call leg. See [callback examples](../README.md#configure-recording-and-transcription-callbacks) for placement. Optional SIP-domain recording helpers are separate from browser signaling.

### SMS/MMS and Salesforce Messaging

Leave `SFDC_MESSAGING_ENABLED=false` until voice works. For Salesforce messaging, provision a `ConversationChannelDefinition` (`BringYourOwnContactCenter`), a custom `MessagingChannel` and the corresponding `ContactCenterChannel`. Configure the OAuth integration, map the definition’s developer name to `SFDC_AUTHORIZATION_CONTEXT`, its event to `SFDC_PUB_SUB_TOPIC`, and the sender number to `CHANNEL_ADDRESS_IDENTIFIER`. Follow the [messaging guide](messaging.md) for routing, media, delivery receipts and opt-out checks. Voice metadata does not deploy these resources.

## 11. Maintain agent access

Validate the updated file with `npm run agents -- check --file data/agents.json` before replacing the file on the connector host. Keep the file private and replace it atomically. The running service reloads valid changes without a restart. An invalid file can block requests with `503 AGENT_CONFIG_INVALID`. Verify sign-in for the affected agent and confirm that revoked access no longer works.

| Task | Action |
| --- | --- |
| Add an agent | Repeat steps 3–4 with a new identity and distinct signing key. Assign Salesforce access in step 8. |
| Lost or exposed access key | `npm run agents -- rotate-key agent_1 --file data/agents.json` prints a new key once. Deliver it privately. |
| Replace the signing key | Create the replacement in VoiceML. Use the command below. Verify sign-in and revoke the old key in VoiceML. |
| Change the SIP target | Repeat `set-sip` in step 4 with all required values. It replaces both previous SIP fields. |
| Return to account defaults | `npm run agents -- set-sip agent_1 --file data/agents.json --clear` |
| Offboard | `npm run agents -- remove agent_1 --file data/agents.json`; remove Salesforce membership, disable the VoiceML registration, revoke the signing key and review any shared REST access. |

```bash
(
read -rp 'New signing key SID: ' NEW_SID
read -rsp 'New signing secret: ' NEW_SECRET
printf '\n'
printf '%s\n' "$NEW_SECRET" | npm run agents -- set-signing-key agent_1 \
  --file data/agents.json --signing-key "$NEW_SID" --signing-secret-stdin
)
```

After a binding change, the next RTC token mint requires reauthentication. The default token lifetime is one hour; the connector session defaults to eight hours. Editing the file does not immediately revoke an issued token, invalidate every existing session or terminate an active call. For urgent revocation, disable provider access, end affected calls and follow your incident procedures.

### Inspect and replay failed Salesforce jobs

Set a high-entropy `OPERATOR_API_TOKEN` from your secret manager and restart the connector. Operators can inspect failed or queue-full forwarding jobs without exposing message bodies or credentials:

```bash
curl -fsS https://voice-stage.example.com/api/admin/jobs \
  -H "Authorization: Bearer $OPERATOR_API_TOKEN"
curl -fsS -X POST https://voice-stage.example.com/api/admin/jobs/INBOUND_JOB_ID/replay \
  -H "Authorization: Bearer $OPERATOR_API_TOKEN"
```

Replay only requeues a job that is in the failed state; a second replay while it is queued or running returns a conflict. Check the returned error code/status and the connector log before retrying an ambiguous provider send. The connector still treats Salesforce as the system of record and does not create a Salesforce-side notification for failed jobs.

### Use the Salesforce console utility

The deployed `voiceMlRtcUtility` LWC appears in the console utility bar after an administrator adds it to the agent app and sets `connectorUrl` to `https://voice-stage.example.com/utility`. It controls the same signed-in Device through the same-origin connector page and exposes capability-gated additional-call, waiting/swapping, consult, audio diagnostics, video and text controls. Confirm the connector origin is allowed as an iframe source in Salesforce Trusted URLs and allow microphone/camera delegation for the utility iframe. If the utility reports that it is waiting for the connector, ask the agent to sign in through Omni-Channel first; the utility never creates a second Device.

## Troubleshooting

Start at the first failed checkpoint. Retest that step before changing another service.

| Symptom | Check first |
| --- | --- |
| Service exits on startup | Check the working directory, file permissions, unfilled example secrets and whether both agent sources are set. For a database key error restore the original key; preserve the database. |
| Local health succeeds, external health fails | Check DNS, TLS chain, proxy upstream, host firewall and route for `/api/health`. |
| Metadata preflight reports `127.0.0.1` | Replace **both** URLs in the vendor definition. Keep the development override unset. |
| Salesforce cannot find the vendor | Confirm the org alias, successful deployment, partner telephony entitlement, CLI/API support and case-sensitive `voiceML` name. |
| Empty frame or login never acknowledged | Compare public and metadata origins, check CSP and blocked scripts, and confirm both frames are open in the same Salesforce console. Check for proxy-added `X-Frame-Options` or restrictive `frame-ancestors`. |
| `IDENTITY_NOT_ALLOWED` / `AGENT_ACCESS_DENIED` | Run `agents -- list` through npm as in step 4. Confirm the exact identity, account and latest **raw** access key. Check the service’s configured agent file and permissions. |
| `ACCOUNT_NOT_ALLOWED` or REST authentication fails | Check the `AC…` allowlist, REST base URL, account’s REST key and server egress policy. Do not substitute the signing secret. |
| Sign-in succeeds but registration fails | Verify the identity is enabled on the expected domain, the signing key belongs to the account, WSS is reachable and the certificate matches the edge. |
| “Active in another tab” | Close or sign out of the owning tab. A duplicate tab with a saved session can take over. A fresh login may need retrying. Separate browsers and standalone versus Salesforce contexts can still compete. |
| `SCRT_NOT_CONFIGURED`, `ORG_NOT_ALLOWED` or `INVALID_SCRT_URL` | Check the pinned org ID, allowlist and Salesforce-supplied SCRT URL. Restart after editing `.env`. |
| `SCV_KEY_NOT_CONFIGURED` or rejected Salesforce signature | Check the private key path, public certificate, exact internal name, org ID and server clock. The certificate imported into Salesforce must match the server key. |
| Standalone works but no Salesforce record | Standalone intentionally skips SCRT. Test from the Salesforce console and confirm `scrtUrl`, `organizationId` and `reqInternalName` are supplied. |
| Connected but silent or one-way audio | Check headset selection, OS/browser microphone grants, iframe delegation and ICE/TURN connectivity. Compare with a known working network. |
| Wrong number or caller ID | Check the E.164 values and the outgoing application’s exact `To` and `From` handling. |
| Recording or transcript missing | Compare call legs and callback URL. A `404` usually means the agent's callback route expired or never existed; re-sign in the agent to recreate/refresh it. For signature failures verify the exact externally visible URL and proxy behavior. Keep signature validation enabled. |

## Before enabling real users

- [ ] Repeat the [live verification checklist](verification.md#live-checklist) with two dedicated agents on representative networks. Record results for each enabled feature.
- [ ] Test token refresh, key rotation, registration recovery, restart, delayed callbacks and failure handling. Verify that a database and media backup can be restored with the correct keys in an isolated environment.
- [ ] Review the [current limitations](../README.md#current-limitations), especially single-process operation, callback-route lifetime and recovery after browser reload.
- [ ] Use separate production credentials, restrict origin and account lists, plan certificate renewal, and agree on monitoring and rollback. Keep the previous build and matching configuration available. For a failed pilot, take test agents offline, restore the prior routing and deployment, and recheck health before reopening access.

Local automation cannot prove that Salesforce, VoiceML and your network work together. Keep the rollout limited to test users until the applicable live checks pass.
