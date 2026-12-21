# Third-party notices

This project consumes Salesforce's Service Cloud Voice connector SDK as an unmodified npm dependency and adapts the public integration patterns in the repositories below. Browser calling uses the official VoiceML RTC SDK; Salesforce and VoiceTel are separate parties, and Salesforce is not affiliated with and does not endorse VoiceML or VoiceTel.

| Project | Official repository | Version / license and local notice |
| --- | --- | --- |
| Salesforce Base Connector SDK | https://github.com/salesforce/scv-connector-base | BSD-3-Clause; see `licenses/salesforce-scv-connector-base.txt` and the upstream `TERMSOFUSE.txt` |
| Service Cloud Voice Partner Telephony Quickstart | https://github.com/salesforce/scv-partner-telephony-quickstart | BSD-3-Clause; see `licenses/salesforce-scv-quickstart.txt` |
| Salesforce Voice and Messaging Demo Connector | https://github.com/salesforce-misc/byo-demo-connector | Apache-2.0 at the repository root and BSD-3-Clause source headers; see `licenses/salesforce-byo-demo-apache-2.0.txt` and `licenses/salesforce-byo-demo-bsd-3.0.txt` |
| VoiceML RTC SDK (`@voicetel.com/voiceml-rtc`) | https://github.com/voicetel/voiceml-rtc-sdk | npm `latest` (see `package-lock.json` for the default install); MIT with the Commons Clause restriction; see [`licenses/voiceml-rtc-sdk.txt`](licenses/voiceml-rtc-sdk.txt), the upstream `LICENSE`, and https://voicetel.com/legal/ |
| SIP.js (`sip.js`) | https://github.com/onsip/SIP.js | **0.21.2 exactly**, the VoiceML RTC SDK's required peer dependency; MIT; distributed through npm; see [`licenses/sip-js.txt`](licenses/sip-js.txt) and the upstream `LICENSE.md` |

The RTC SDK supplies the browser `Device`/`Call` API and its signalling/media implementation. The exact `sip.js` peer is retained for that SDK; this repository does not maintain a separate SIP registration, media, Call-SID derivation, or hold stack.

The VoiceML integration code does not include the demo telephony simulator, sample audio, generated Salesforce bundles, private keys, or sample credentials. The demo's inconsistent root/package license metadata is preserved here rather than resolved by assertion.
