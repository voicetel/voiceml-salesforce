# SMS and MMS integration guide

This connector supports immediate SMS/MMS through VoiceML’s Twilio-compatible Messages resource and an optional Salesforce BYO CCaaS messaging bridge. Voice calling and Voice Call records are intentionally separate from messaging conversations and AgentWork.

## Agent experience in Salesforce

Use the native Salesforce Messaging conversation UI for agents. The `/messages` page is useful for standalone development and testing; it is not required in a Salesforce rollout. In Salesforce, agents accept conversations from Omni-Channel, read and reply in the conversation workspace, and see delivery acknowledgements there when configured.

### RTC extension messaging

The connector wires `Device.messages` into the same Salesforce conversation model:

- The connector runtime installs `device.messages.setHandler()` before registration. Inbound SDK texts are posted to `POST /api/rtc/messages/inbound` with the agent session; the handler resolves only after the event, thread and any Salesforce forwarding job commit. A handler rejection leaves the text with the platform for redelivery.
- Each conversation stores `transport: 'rtc'` and its `replyAddress` (the SDK `message.from`) alongside the Salesforce correlation. The reply path chooses the transport from that stored binding, never from a Salesforce-provided callback URL.
- A Salesforce reply to an RTC conversation is sent as an SSE `rtc-message-send` command to the live connector stream. The browser calls `device.messages.send(to, text, { id: commandId })` and returns `POST /api/rtc/messages/:commandId/result`; the server waits up to `RTC_MESSAGE_TIMEOUT_MS` before failing the job for operator replay.
- `device.messages.receipt` events post `POST /api/rtc/messages/receipt`. `sent`, `delivered`, `read` and `failed` update the same thread entry; only `delivered` produces the existing Salesforce delivery acknowledgement for an outbound interaction. Carrier SMS read receipts are never synthesized.
- No attachments are sent over the RTC text path yet; an RTC reply with a Salesforce attachment fails with `RTC_ATTACHMENTS_UNSUPPORTED` and remains visible as a failed job. RTC and REST SMS/MMS both enforce STOP/START/HELP; RTC commands are sent only to the browser session that owns the Device.

Assign one ingress path per address: do not point a VoiceML number webhook and an RTC extension at the same Salesforce conversation address. The channel address for RTC messages uses `CHANNEL_ADDRESS_IDENTIFIER` when messaging is enabled (otherwise the agent identity is used only in the local thread). Live validation of the native Salesforce Messaging workspace and both transports remains on the verification checklist.

## Message flow

### Outbound agent message

1. The agent submits E.164 `To` and `From`, optional text, and an optional attachment.
2. The backend validates content, attachment type/size, and the opt-out pair.
3. An uploaded attachment is written with a random server-generated name and exposed through a signed public URL.
4. VoiceML receives `POST /2010-04-01/Accounts/{AccountSid}/Messages.json` with repeated `MediaUrl` values and an explicit per-agent `StatusCallback`.
5. The returned `MessageSid` is stored with the contact, direction, delivery state, attachment metadata, and any Salesforce conversation/work-item correlation.
6. Delivery receipts update that existing MessageSid; no duplicate message is created.
7. A receipt arriving before the REST response is buffered and applied when the message is first stored.

`Body` is optional only when at least one `MediaUrl` is present. `ValidityPeriod` defaults to 36,000 seconds when omitted; the connector accepts only 1–36,000 when supplied.

### Inbound message

1. VoiceML’s signed webhook is verified over the exact external URL and sorted form parameters.
2. `MessageSid`, `From`, `To`, `Body`, `NumMedia`, `NumSegments`, and every `MediaUrlN`/`MediaContentTypeN` are normalized in arrival order.
3. The message is deduplicated by `MessageSid`, stored, and emitted to the agent’s SSE stream.
4. When Salesforce messaging is enabled, text is posted as an `EntryInteraction`; each attachment is downloaded with tenant Basic auth using a non-JSON `Accept` and posted separately as an `AttachmentInteraction` with actual bytes and `contentLength`.
5. The response’s `conversationIdentifier` and first `workItemIds[0]` are stored. Partner-owned routing creates AgentWork once per work item.

### Background forwarding

The connector returns `204` after committing the message and its event, along with a forwarding job if the bridge is enabled and has space. It attempts to push the event to any connected agent. A failed database commit leaves the callback to VoiceML's retry. Forwarding to Salesforce then runs in the background:

- Transient failures (network errors, 401, 408, 429 and 5xx) are retried with backoff, up to six attempts about a minute apart at most; anything else is logged and dropped. Work nobody completes within a day is forgotten.
- Each interaction is marked done after success. A retry skips interactions already marked done. Stable Salesforce entry/acknowledgement ids and idempotency keys coalesce retries after an ambiguous provider outcome; a crash can still require operator verification with the provider.
- A duplicate delivery of a message that is still queued or running joins the existing work.
- The bridge allows 500 unexpired jobs across inbound messages, delivery acknowledgements and Salesforce replies. When full it retains the new job as a failed, operator-replayable row rather than silently dropping it. Recorded jobs resume after a connector restart.
- Logging out does not discard the customer's inbound work. It is rekeyed to the durable agent route and can use that route's sealed credential after sign-out; an expired or revoked route leaves the job failed for operator recovery rather than sending with stale credentials. Salesforce replies wait for a valid sender.

No reply TwiML is generated by this connector.

### Agent replies from Salesforce

- The Pub/Sub subscription is driven by the subscriber: after each batch it requests enough events to top its window back up, without which the stream goes quiet after the first hundred events.
- When the stream ends or fails, the client resubscribes with backoff and resumes just after the last replay id it received. Replayed events are deduplicated by replay or entry ID.
- Pub/Sub settles an event only after the bridge has durably recorded it and the handler completes successfully. The stored replay position (`SFDC_PUB_SUB_REPLAY_FILE`) advances in order after successful settlement; failed or unfinished handlers are retried instead of being skipped. Recorded jobs resume from the state database after a restart. Exactly-once forwarding is not guaranteed. A stored position Salesforce refuses is cleared and the subscription resumes at the latest event; an unwritable replay file is reported at startup and the subscription continues without it.
- Replies keep their order: one that is waiting for a retry is not overtaken by the replies behind it.
- With no agent signed in, a reply waits in the state database and goes out when one signs in. A reply nobody can send within a day is forgotten.
- The access token is fetched for each connection attempt, never captured once.
- A reply is sent from the most recently active signed-in agent session. If sessions from several VoiceML accounts are live, replies are held until `SFDC_VOICEML_ACCOUNT_SID` names the account.
- Replies obey the connector's opt-out check and always use the connector's own callback URL; an event cannot redirect delivery receipts elsewhere.
- Every attachment is downloaded (with a size cap) and re-hosted before anything is sent, so a failure never sends a partial reply. When Salesforce sends no usable MIME type, the type is recognised from the file's bytes.

### Delivery receipts

`sent`, `failed`, `delivered`, and `undelivered` are distinct from inbound `received` and are normalized as `message-status` rather than as new inbound content.

Only `delivered` generates a Salesforce delivery acknowledgement, and only once Salesforce has accepted it. `sent`, `failed`, and `undelivered` never acknowledge delivery, and SMS never generates a read receipt. A carrier delivery failure is recorded on the message and shown to the agent; it is not reported back into Salesforce.

> VoiceML signs StatusCallbacks with the tenant API key, and the connector verifies that HMAC on every callback; never disable the connector’s signature check. Proving the signature on a live callback with a dedicated test number remains part of the production checklist.

## STOP, START, and HELP

Keyword matching is case-insensitive after trimming the whole body:

| Action | Keywords | Effect |
| --- | --- | --- |
| STOP | `STOP`, `UNSUBSCRIBE`, `END`, `QUIT`, `STOPALL`, `REVOKE`, `OPTOUT`, `CANCEL` | Block subsequent sends from the same number to that recipient |
| START | `START`, `UNSTOP`, `YES` | Re-enable that sender/recipient pair |
| HELP | `HELP`, `INFO` | No block-state change; the platform may send its own help reply when not blocked |

The keyword is still shown to the agent. The connector does not generate a second auto-reply and does not hide the keyword. A later blocked send returns HTTP 400 with code `21610` and message `Attempt to send to unsubscribed recipient`.

VoiceML remains authoritative for opt-out state. The connector's account-scoped state is only a cache for the current agent experience, shared by every agent of that account and kept for a day; use the platform's actual send result as the final authority.

## MMS attachments

### Agent upload

`POST /api/messages/media` accepts one multipart `file` per request. Default maximum is 1 MiB. Allowed types:

- `image/jpeg`, `image/png`, `image/gif`
- `application/pdf`
- `text/plain`
- `audio/mpeg`, `audio/x-wav`, `audio/wav`
- `video/mp4`
- `text/vcard`, `text/x-vcard`

Files are written with random server-generated names under `MEDIA_STORAGE_DIR` (`0700` directory, `0600` file). Original filenames are sanitized before being used for display. Do not place user-controlled paths in the storage path.

The returned `source_url` is a short-lived, signed, credential-free URL suitable for VoiceML’s media fetch. Use a public `PUBLIC_BASE_URL` that the carrier can reach; localhost links work only in local development.

### Inbound download

Inbound media metadata comes from `GET /Messages/{MessageSid}/Media.json`. Byte downloads use tenant Basic auth and `Accept: application/octet-stream`, not `*/*`, because VoiceML treats wildcard JSON-compatible Accept values as JSON. `SM` and `MM` message SIDs are supported.

### Salesforce attachment reply

For an agent-originated Salesforce attachment, the backend downloads through an allowlisted HTTPS Salesforce host with OAuth, re-hosts through the normal media grant service, and sends the resulting URL to VoiceML. Do not assume a Salesforce attachment URL is carrier-accessible. Downloads stop at a 5 MiB cap.

### Public grants

Media grants are random, short-lived, and HMAC-signed. They contain no tenant API key or agent session token. Full and byte-range responses are supported. A view grant is reused while it lives instead of being reissued on every list, and logout revokes it. A carrier link for an MMS already sent is not revoked by logout, because the carrier may fetch the attachment later; it expires on its own. Grants are kept in the state database, so they survive a connector restart.

Media a carrier or an end user supplied is served as a download unless its type is known to be passive (JPEG, PNG, GIF, MP3, WAV, MP4), so nothing they send renders as active content on the connector's own origin.

## Salesforce BYO CCaaS setup

### Required org configuration

- `ConversationChannelDefinition` with `VendorType=BringYourOwnContactCenter`.
- `MessagingChannel` with `MessageType=Custom` and the intended `ChannelAddressIdentifier`.
- `ContactCenterChannel` for that MessagingChannel.
- Connected App supporting OAuth JWT Bearer.
- Pub/Sub topic from the channel definition’s `CustomPlatformEvent`.

Set `SFDC_AUTHORIZATION_CONTEXT` to the channel definition’s DeveloperName, `SFDC_ORG_ID`, `SFDC_SCRT_INSTANCE_URL`, and `SFDC_INSTANCE_URL`. Configure `SFDC_CONSUMER_KEY`, `SFDC_SUBJECT`, `SFDC_PRIVATE_KEY_FILE`, `SFDC_AUDIENCE`, and `SFDC_AUTH_ENDPOINT` for the org type. Only then set `SFDC_MESSAGING_ENABLED=true`.

If agents from more than one VoiceML account can sign in to this connector, also set `SFDC_VOICEML_ACCOUNT_SID` to the account that owns the Salesforce channel. Without it, replies are held whenever sessions from several accounts are live.

### Routing

`ROUTING_OWNER=Salesforce` means Salesforce handles work routing and no AgentWork is created by this bridge. `ROUTING_OWNER=Partner` with `AUTO_CREATE_AGENT_WORK=true` creates one AgentWork per new work item using `USER_ID` and `CAPACITY_WEIGHT`.

### Event mapping

| External value | Salesforce mapping |
| --- | --- |
| VoiceML `To` | Channel address identifier |
| VoiceML `From` | End-user client identifier |
| VoiceML `MessageSid` | Message and delivery-status correlation |
| Local interaction UUID | Conversation entry for delivery acknowledgement |
| Interaction `conversationIdentifier` | Salesforce conversation reused for subsequent interactions |
| `workItemIds[0]` | AgentWork work item, created once |
| Pub/Sub replay ID and entry ID | Duplicate-send protection |

The bridge never reuses one global end-user identity for every recipient. Conversation/work-item correlation is per recipient and per conversation.

## Standalone messaging UI

Open `/messages` after signing in:

- **New message** starts a contact thread.
- **To/From** must be real E.164 numbers; From defaults to the agent’s authorized caller ID.
- **Message** is optional when an attachment is selected.
- **Attachment** uploads one file and returns a signed public URL before send.
- Inbound messages appear on the left, outbound messages on the right, with direction, status, time, and attachment state.
- `STOP`, `START`, and `HELP` appear as labels on the keyword message.
- Image attachments preview inline. Other file types download through fresh grants. Disallowed hosts show “download unavailable” rather than being fetched.
- VoiceML lists message history newest first, as Twilio does. Opening the page walks back up to 20 pages from the newest message. **Refresh** then picks up what is new, stopping at the first page with no changes, and continues one more step into older history until it reaches the oldest message. Live webhooks keep the thread current in between.
- The callback section exposes the inbound-message and delivery callback URL for the VoiceML number/Application configuration.

## Testing

Run `npm run check`. The messaging suite includes:

- SMS and media-only MMS form serialization.
- Local upload validation, grant signing, and range downloads.
- Inbound MMS normalization and duplicate suppression.
- Delivery receipts arriving before the REST response.
- STOP/START/HELP behavior and shared opt-out scope.
- Salesforce OAuth claims, token caching for the reported lifetime, one shared request between concurrent callers, and refresh after a refused token.
- Multipart interaction bodies, parsed back and also sent byte-exact through a real HTTP server.
- AgentWork creation once, a delivery acknowledgement only after Salesforce accepts it, and no read receipt.
- Salesforce attachment re-hosting with size caps and type sniffing, and replay deduplication.
- Restart recovery: a signed-in agent, its thread and opt-out state, its queued events, its upload links, and the Salesforce work it is owed all survive closing and reopening the state database, and nothing is sent twice.
- Pub/Sub topic and schema loading, bytes and nested-record payloads, flow-control top-ups, resume after a stream ends, backoff, and shutdown.

Live checks should use the dedicated real VoiceML test numbers. VoiceML signs StatusCallbacks with the tenant API key; verify actual `sent`, `failed`, `delivered`, and `undelivered` callbacks against the connector validator before closing the production checklist.
