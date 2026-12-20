# Salesforce setup

## 1. Create the telephony-integration certificate

Generate a private key and self-signed X.509 certificate for the non-production org:

```bash
openssl genrsa -out scv-private-key.pem 2048
openssl req -new -x509 \
  -key scv-private-key.pem \
  -out scv-public-certificate.pem \
  -days 825 \
  -subj "/CN=VoiceML Service Cloud Voice"
```

- Set `SCV_PRIVATE_KEY_FILE` to the private key’s secret-mounted path. Never put it in the client bundle, SFDX metadata, or git.
- Put the **public certificate** contents in `config/contact-center.xml` in place of `REPLACE_WITH_PUBLIC_CERTIFICATE_PEM` when importing the Contact Center.
- Restrict `SCV_ALLOWED_ORG_IDS` to the intended org IDs.
- Use a different key pair and recording-link secret for production.

## 2. Set the connector URLs

`force-app/main/default/ConversationVendorInformation/voiceML.ConversationVendorInformation-meta.xml` defaults to local development:

```text
connectorUrl    = https://127.0.0.1:8080
customLoginUrl  = https://127.0.0.1:8080/login.html
```

Before deploying to a shared org, replace both with the externally reachable HTTPS origin. Keep `/login.html` on the same origin as the connector. `clientAuthMode=Custom` matches the per-agent login page; `serverAuthMode=None` means SCRT calls are signed by this connector backend rather than Salesforce OAuth.

Optional partner capabilities are disabled because this slice does not include their required Apex integrations. Do not enable them in the XML until real implementations exist. Hold and resume use VoiceML RTC SDK 0.4.2 (hold was added in 0.4.1; 0.4.2 fixes holds the platform never received) on connected calls and require no additional XML settings.

## 3. Create or select a Dev Hub/org

Install the current Salesforce CLI (`sf`) and authorize the Dev Hub. For a scratch org:

```bash
sf org create scratch \
  --definition-file config/project-scratch-def.json \
  --alias voiceml-scv \
  --set-default
```

Validate metadata without deploying:

```bash
sf project deploy validate \
  --source-dir force-app \
  --target-org voiceml-scv
```

Deploy after validation:

```bash
sf project deploy start \
  --source-dir force-app \
  --target-org voiceml-scv
```

`sourceApiVersion` is 64.0. Move it only to a version supported by both the org and the installed CLI. `ConversationVendorInformation` is sensitive to stale CLI/API versions.

## 4. Import the Contact Center

1. Insert the public certificate into `config/contact-center.xml`.
2. Ensure `reqVendorInfoApiName` is `voiceML`, or the namespace-qualified equivalent if a managed namespace is introduced.
3. Import the XML through Salesforce’s Contact Center setup.
4. Assign the required Service Cloud Voice and Omni-Channel permission sets and create the presence statuses/routing configuration required by the org.

The template sets `VoiceML_Contact_Center` as the internal name. That exact value becomes the SCRT JWT subject and must also be used by the running connector configuration supplied by Salesforce.

## 5. Configure browser and network access

- Add the connector HTTPS origin to the org’s relevant CSP Trusted Sites/remote-site settings.
- Allow the official `@voicetel.com/voiceml-rtc` SDK’s WSS signalling and WebRTC media/ICE traffic. The browser, not Express, carries SIP signalling and WebRTC media. Set `SOFTPHONE_WSS_ORIGINS` to the required `wss://` origins; leaving it empty permits any `wss:` origin and is not recommended for production.
- Allow the configured VoiceML HTTPS origins in `VOICEML_ALLOWED_BASE_URLS` for REST and the SDK’s EndpointEvents requests. Express’s CSP also permits `data:` sounds for the SDK and the configured WSS origins; do not remove those sources when tightening the policy.
- Allow microphone access for the Salesforce iframe/connector origin. Browser iframe permission policy alone is not sufficient; the hosting Salesforce page must also delegate microphone. Microphone selection is deferred to per-call `rtcConstraints`, so initialization should not prompt from a hidden iframe.
- Do not disable the connector SDK’s Salesforce origin checks. Host the connector on the URL declared in `ConversationVendorInfo`.
- The SDK’s default ICE list is re-exported from the official package and contains two STUN entries: Google `stun:stun.l.google.com:19302` and Cloudflare `stun:stun.cloudflare.com:3478`. `ICE_SERVERS` supplements that list. If agents require TURN, configure Cloudflare TURN (`TURN_CLOUDFLARE_KEY_ID`/`TURN_CLOUDFLARE_API_TOKEN`) or another server-side ICE entry; there is no login-form ICE/TURN credential field. Refreshed lists are passed per call with `rtcConfiguration`. STUN alone does not cover restrictive NAT/firewall environments.

## 6. Provision each agent and the outgoing application

Configure the server before giving an agent login credentials. For every Salesforce agent:

1. **Create a server-only `VOICEML_AGENTS` entry.** Key the required JSON object by an identity containing 1–121 ASCII letters, digits, or underscores. Each value must contain `accountSid` (`AC…`), `signingKeySid` (`SK…`), `signingKeySecret`, `outgoingApplicationSid` (`AP…`), and `accessKeySha256` (64 hex). Use a distinct signing key and access key per identity; duplicate normalized access-key hashes are refused. For example (replace every illustrative value):

   ```dotenv
   VOICEML_AGENTS='{"agent_1":{"accountSid":"AC<32-hex-digits>","signingKeySid":"SK<32-hex-digits>","signingKeySecret":"replace-with-agent-1-signing-secret","outgoingApplicationSid":"AP<32-hex-digits>","accessKeySha256":"<64-hex-digits>"}}'
   VOICEML_TOKEN_TTL_SECONDS=3600
   ```

   Generate a separate high-entropy raw access key for the agent, give that raw value only to the agent, and store only its hash:

   ```bash
   openssl rand -hex 32
   printf '%s' '<random-key>' | sha256sum
   ```

   Never put the raw key in `VOICEML_AGENTS` or browser storage, and do not use a human password. At login the server looks up the identity, requires the account to match, SHA-256 hashes the supplied `agentAccessKey`, and timing-safe compares it with `accessKeySha256`. Distinct SK keys are required, but the actual impersonation boundary is this access-key check plus the server-side identity/account/key/application binding.

   Alternatively, manage the entries in a file with the CLI and point `VOICEML_AGENTS_FILE` at it. The CLI generates the access key, stores only its hash and validates every write:

   ```bash
   VOICEML_SIGNING_KEY_SECRET='<SK secret>' npm run agents -- add agent_1 --file data/agents.json \
     --account AC<32-hex> --signing-key SK<32-hex> --application AP<32-hex>
   ```

   To register an agent on a specific SIP domain rather than the account-derived `<account-sid>.vml.voice.tel`, add `--sip-domain` (and `--sip-server wss://…` for a domain outside `<label>.vml.voice.tel`), or the `sipDomain`/`sipServer` fields. Registration for the identity must be enabled on that domain in VoiceML.

2. **Give the agent exactly six login fields.** The form asks for `accountSid`, REST `apiKey`, `baseUrl`, `identity`, `agentAccessKey`, and `callerId`. Use an authorized E.164 caller ID. The session-creation request uses the first five; `callerId` remains public tab-scoped call configuration and is supplied as outgoing `From`. The REST API key is validated/used by the backend and cleared from the form; the raw agent access key is also cleared. Neither is persisted in browser storage. The sealed server-side session stores the REST key, signing secret and `accessKeySha256`, while `SessionStore`’s public return never exposes them.

   The login does not ask for `signingKeySid`, `signingKeySecret`, or `outgoingApplicationSid`. The signing secret is never sent to the browser; the signing-key SID and outgoing application are fixed by `VOICEML_AGENTS` and appear inside the signed JWT where the SDK requires them. Browser v2 storage contains only expiring connector session handles and public call configuration, not the REST key, agent access key, signing material, RTC tokens or TURN credentials. Legacy v1 credential storage is removed on load.

   Sign out before switching agents or renewing a session. Replacement logins are rejected while any session, pending start, Device or active call exists; this prevents a new server session from taking over Voice Call ownership or abandoning the old callback stream. First-login API/storage/SSE changes occur only after candidate registration and roll back on failure.

3. **Configure the server-fixed outgoing TwiML application.** Set the entry’s `outgoingApplicationSid` to the `AP…` application that the RTC token should run; the browser cannot select it. Outgoing `Device.connect()` supplies these **case-sensitive** parameters:

   ```text
   To=<E.164 destination>
   From=<configured caller ID>
   VendorCallKey=<scv-... correlation key>
   ```

   The application must deliberately read and use `To`, `From`, and `VendorCallKey` with exactly that capitalization. **`From` is not automatic caller ID**: explicitly apply it in the VoiceML/TwiML workflow if it is the intended caller ID. Validate the application’s routing and caller-ID behavior with a real test call.

4. **Configure token lifetime and rotation behavior.** `VOICEML_TOKEN_TTL_SECONDS` defaults to 3600, must be at least 120 seconds, and has a maximum of 86400 (24 hours). Refresh lead follows each token’s actual expiry, and transient refresh failures use bounded exponential backoff. `POST /api/voiceml/token` requires bearer+CSRF and returns `no-store` JSON `{token,expiresAt,identity,iceServers}`; all `/api` responses use `no-store`. Every mint rechecks the current `VOICEML_AGENTS` binding. Removing the entry or rotating its account, signing key/secret, outgoing application, or access-key hash causes reauthentication after the updated configuration is loaded. This blocks subsequent mints but does not revoke an already-issued JWT or active call; use VoiceML key revocation and call termination when immediate invalidation is required.

5. **Understand Call SID timing.** The adapter captures the actual `Call.parameters.CallSid` after connect/ringing/accept. An outgoing SID may initially be `null`; the local adapter session ID is only for call controls. Do not configure or troubleshoot the connector as though it derives a Call SID from a dialog identifier or a hash. Recording and callback correlation must use the real provider Call SID and must be validated live against the VoiceML/TwiML call path.

6. **Configure recording and callbacks for the actual call path.** After login, use the displayed per-agent callback URL for the relevant VoiceML application’s recording/transcription callbacks. `<Start><Transcription>` uses `StatusCallbackUrl`; recording uses `RecordingStatusCallback`. Start/pause/resume recording only where the owning VoiceML/TwiML layer supports it. Optional SIP-domain recording REST helpers still exist for separate administrative deployments, but they are not browser signalling and do not establish the current RTC call’s Call SID. Live recording, transcription, and callback behavior remains a VoiceML/TwiML verification item.

Administrative creation of `VOICEML_AGENTS` entries, RTC identities, signing keys, high-entropy access keys/hashes, TwiML applications, and callback configuration is an onboarding task; this repository does not yet automate that provisioning workflow.

## 7. Optional: enable BYO CCaaS messaging

Voice metadata alone does not configure messaging. Before setting `SFDC_MESSAGING_ENABLED=true`:

1. Create a `ConversationChannelDefinition` with `VendorType=BringYourOwnContactCenter`, a `MessagingChannel` with `MessageType=Custom`, and the corresponding `ContactCenterChannel`.
2. Map the channel definition’s `DeveloperName` to `SFDC_AUTHORIZATION_CONTEXT` and its `CustomPlatformEvent` to `SFDC_PUB_SUB_TOPIC` (normally `/event/<name>`).
3. Set `CHANNEL_ADDRESS_IDENTIFIER` to the VoiceML sender number.
4. Configure the Connected App and OAuth fields (`SFDC_CONSUMER_KEY`, `SFDC_SUBJECT`, `SFDC_PRIVATE_KEY_FILE`, `SFDC_AUDIENCE`, `SFDC_AUTH_ENDPOINT`), the org IDs (`SFDC_ORG_ID`, `SFDC_SCRT_INSTANCE_URL`, `SFDC_INSTANCE_URL`), and the VoiceML sender/callback configuration.
5. For partner-owned routing, set `ROUTING_OWNER=Partner`, `AUTO_CREATE_AGENT_WORK=true`, `USER_ID`, and `CAPACITY_WEIGHT`; AgentWork is created once per work item.

See [Messaging guide](messaging.md) for the complete payload model, attachment handling, STOP/START behavior, and live verification checklist. VoiceML signs its StatusCallbacks, so delivery-receipt verification is a live check, not a platform dependency.

## 8. Verify before enabling users

**Live verification is still required.** Run the [live verification checklist](verification.md) with a scratch org and the dedicated VoiceML test-number inventory. Confirm the six-field login and agent-access-key failure/rotation behavior, media in both directions, the server-fixed TwiML application’s exact parameter/caller-ID behavior, real Call SID correlation, and recording/transcript state on the Salesforce Voice Call—not just in browser logs. Do not roll out to a production contact center until those checks pass. Give the connector a persistent `STATE_DATABASE_PATH` and a `STATE_ENCRYPTION_KEY` from your secret manager before that rollout: without them it refuses to start.
