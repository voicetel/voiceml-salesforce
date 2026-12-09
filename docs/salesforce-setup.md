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

Optional partner capabilities are disabled because this slice does not include their required Apex integrations. Do not enable them in the XML until real implementations exist.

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
- Permit the VoiceML SIP WSS endpoint (normally `wss://<tenant-label>.vml.voice.tel:8443`) and VoiceML REST/callback hosts from the connector host and agents.
- Allow microphone access for the Salesforce iframe/connector origin. Browser iframe permission policy alone is not sufficient; the hosting Salesforce page must also delegate microphone.
- Do not disable the connector SDK’s Salesforce origin checks. Host the connector on the URL declared in `ConversationVendorInfo`.
- If agents require TURN, configure Cloudflare TURN (`TURN_CLOUDFLARE_KEY_ID`/`TURN_CLOUDFLARE_API_TOKEN`) so the connector generates short-lived credentials server-side, or enter a static ICE entry in the login form's **ICE / TURN servers** field. STUN alone does not cover restrictive NAT/firewall environments.

## 6. Provision each agent

For every Salesforce agent:

1. Create a distinct VoiceML SIP credential and map it through the domain’s **Auth/Registrations** credential-list mapping.
2. Give the agent their own SIP username/password, SIP domain, WSS URL, caller ID, VoiceML account SID, and tenant API key.
3. Do not use the portal’s shared tenant-wide SIP identity for multiple agents; competing registrations will steal inbound calls from one another.
4. Enable the desired recording mode on the SIP domain for direct device calls (`record-from-answer-dual` is suitable for two-track recording) or configure recording in the FreeSWITCH/TwiML workflow.
5. After login, use the displayed per-agent callback URL for the relevant VoiceML application’s recording/transcription callbacks. `<Start><Transcription>` uses `StatusCallbackUrl`; recording uses `RecordingStatusCallback`.

The current slice does not automate administrative SIP activation-code creation. This is an onboarding task for the next milestone.

## 7. Optional: enable BYO CCaaS messaging

Voice metadata alone does not configure messaging. Before setting `SFDC_MESSAGING_ENABLED=true`:

1. Create a `ConversationChannelDefinition` with `VendorType=BringYourOwnContactCenter`, a `MessagingChannel` with `MessageType=Custom`, and the corresponding `ContactCenterChannel`.
2. Map the channel definition’s `DeveloperName` to `SFDC_AUTHORIZATION_CONTEXT` and its `CustomPlatformEvent` to `SFDC_PUB_SUB_TOPIC` (normally `/event/<name>`).
3. Set `CHANNEL_ADDRESS_IDENTIFIER` to the VoiceML sender number.
4. Configure the Connected App and OAuth fields (`SFDC_CONSUMER_KEY`, `SFDC_SUBJECT`, `SFDC_PRIVATE_KEY_FILE`, `SFDC_AUDIENCE`, `SFDC_AUTH_ENDPOINT`), the org IDs (`SFDC_ORG_ID`, `SFDC_SCRT_INSTANCE_URL`, `SFDC_INSTANCE_URL`), and the VoiceML sender/callback configuration.
5. For partner-owned routing, set `ROUTING_OWNER=Partner`, `AUTO_CREATE_AGENT_WORK=true`, `USER_ID`, and `CAPACITY_WEIGHT`; AgentWork is created once per work item.

See [Messaging guide](messaging.md) for the complete payload model, attachment handling, STOP/START behavior, and live verification checklist. VoiceML signs its StatusCallbacks, so delivery-receipt verification is a live check, not a platform dependency.

## 8. Verify before enabling users

Run the [live verification checklist](verification.md) with a scratch org and the dedicated VoiceML test-number inventory. Confirm media in both directions and verify recording/transcript state on the Salesforce Voice Call, not just in browser logs. Do not roll out to a production contact center until those checks pass. Give the connector a persistent `STATE_DATABASE_PATH` and a `STATE_ENCRYPTION_KEY` from your secret manager before that rollout: without them it refuses to start.
