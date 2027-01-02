// Live verification of the VoiceML provider prerequisites P1-P7 from
// docs/transfer-conference-design.md, using the test account credentials.
//
// Usage:
//   node scripts/verify-transfer-primitives.mjs [--live] [--to <+E164>] [--from <+E164>]
//
// Without --live, only read-only surface checks run (auth, list endpoints,
// query-parameter support). With --live, the script places a real call to
// --to (defaulting to TEST_ACCOUNT_NUMBER) that parks on <Pause>, then
// exercises leg lookup, redirect, conference move, participant control and
// recording on that call. Participant control and the conference recording
// run against a started conference: a second leg is dialed in via
// participants.create, because the platform does not treat a
// single-participant conference as started (callBroadcast#928). Two real
// call legs are placed and may incur charges.
//
// Credentials come from the environment (or an untracked .env in the repo
// root): TEST_ACCOUNT_SID, TEST_API_KEY, TEST_ACCOUNT_NUMBER, and optionally
// VOICEML_BASE_URL (default https://voiceml.voicetel.com) and
// TEST_STATUS_CALLBACK_URL for P6.
//
// Results are printed as PASS/FAIL/SKIP per prerequisite so they can be
// recorded verbatim in docs/verification.md. Nothing here enables an
// agent-facing capability; the connector's transfer/conference routes stay
// gated on the recorded results.
import { readFileSync, existsSync } from 'node:fs';

const results = [];
function record(id, status, detail) {
    results.push({ id, status, detail });
    console.log(`${status}: ${id} — ${detail}`);
}

function loadEnv() {
    const env = { ...process.env };
    if (existsSync(new URL('../.env', import.meta.url))) {
        for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
            const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
            if (match && env[match[1]] === undefined) {
                env[match[1]] = match[2].replace(/^["']|["']$/g, '');
            }
        }
    }
    return env;
}

const env = loadEnv();
const accountSid = env.TEST_ACCOUNT_SID;
const apiKey = env.TEST_API_KEY;
const testNumber = env.TEST_ACCOUNT_NUMBER;
const baseUrl = (env.VOICEML_BASE_URL || 'https://voiceml.voicetel.com').replace(/\/$/, '');
const callbackUrl = env.TEST_STATUS_CALLBACK_URL || null;
const live = process.argv.includes('--live');
const argTo = process.argv.indexOf('--to');
const argFrom = process.argv.indexOf('--from');
const toNumber = argTo >= 0 ? process.argv[argTo + 1] : testNumber;
const fromNumber = argFrom >= 0 ? process.argv[argFrom + 1] : testNumber;

if (!accountSid || !apiKey) {
    console.error('TEST_ACCOUNT_SID and TEST_API_KEY are required (environment or untracked .env).');
    process.exit(2);
}
if (live && !toNumber) {
    console.error('--live needs a destination: set TEST_ACCOUNT_NUMBER or pass --to <+E164>.');
    process.exit(2);
}

const auth = 'Basic ' + Buffer.from(`${accountSid}:${apiKey}`).toString('base64');

async function api(method, path, form = null) {
    const url = new URL(`${baseUrl}/2010-04-01/Accounts/${accountSid}${path}`);
    const init = { method, headers: { Authorization: auth, Accept: 'application/json' } };
    if (form) {
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = new URLSearchParams(form).toString();
    }
    const response = await fetch(url, init);
    let body = null;
    try { body = await response.json(); } catch { /* non-JSON error body */ }
    return { status: response.status, body };
}

const ok = (r) => r.status >= 200 && r.status < 300;
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readOnlyChecks() {
    // Surface for P1: call list with ParentCallSid filtering.
    const list = await api('GET', '/Calls.json?PageSize=5');
    if (!ok(list)) {
        record('AUTH/SURFACE', 'FAIL', `GET /Calls.json returned ${list.status}: ${JSON.stringify(list.body)?.slice(0, 200)}`);
        return false;
    }
    const calls = list.body?.Calls ?? list.body?.calls ?? [];
    record('AUTH/SURFACE', 'PASS', `GET /Calls.json returned ${Array.isArray(calls) ? calls.length : '?'} calls`);

    const filtered = await api('GET', '/Calls.json?ParentCallSid=CA00000000000000000000000000000000&PageSize=5');
    record('P1 (query support)', ok(filtered) ? 'PASS' : 'FAIL',
        `GET /Calls.json?ParentCallSid=… returned ${filtered.status}${ok(filtered) ? ' (filter accepted)' : ''}`);

    // Surface for P4: conference list with FriendlyName filtering.
    const conferences = await api('GET', '/Conferences.json?PageSize=5');
    record('P4 (query support)', ok(conferences) ? 'PASS' : 'FAIL',
        `GET /Conferences.json returned ${conferences.status}`);
    const byName = await api('GET', '/Conferences.json?FriendlyName=vml-nonexistent-probe&PageSize=5');
    record('P4 (FriendlyName filter)', ok(byName) ? 'PASS' : 'FAIL',
        `GET /Conferences.json?FriendlyName=… returned ${byName.status}`);
    return true;
}

const PARK_TWIML = '<Response><Pause length="45"/></Response>';
const SAY_TWIML = '<Response><Say>Transfer primitive verification leg.</Say><Pause length="30"/></Response>';

function conferenceTwiml(name) {
    return `<Response><Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="true" beep="false" record="record-from-start">${name}</Conference></Dial></Response>`;
}

async function liveChecks() {
    // Originate a parked call to have a live leg (uses inline Twiml= per P2's
    // update form; creation mirrors Calls · Create in the API collection).
    const create = await api('POST', '/Calls.json', {
        To: toNumber,
        From: fromNumber,
        Twiml: PARK_TWIML,
        ...(callbackUrl ? { StatusCallback: callbackUrl, StatusCallbackEvent: 'initiated ringing answered completed' } : {}),
    });
    if (!ok(create)) {
        record('LIVE originate', 'FAIL', `POST /Calls.json returned ${create.status}: ${JSON.stringify(create.body)?.slice(0, 300)}`);
        return;
    }
    const call = create.body;
    const callSid = call?.sid ?? call?.Sid ?? call?.CallSid ?? null;
    record('LIVE originate', 'PASS', `created ${callSid} (status ${call?.Status ?? call?.status})`);
    if (!callSid) return;
    let confRecordSid = null;

    try {
        // Wait for the call to be in progress.
        let fetched = null;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            await settle(1500);
            fetched = await api('GET', `/Calls/${callSid}.json`);
            const status = String(fetched.body?.status ?? fetched.body?.Status ?? '').toLowerCase();
            if (['in-progress', 'ringing'].includes(status) && status === 'in-progress') break;
            if (['completed', 'failed', 'busy', 'no-answer', 'canceled'].includes(status)) break;
        }
        const liveStatus = String(fetched?.body?.status ?? fetched?.body?.Status ?? '').toLowerCase();
        if (liveStatus !== 'in-progress') {
            record('LIVE answer', 'FAIL', `call ended in status ${liveStatus || 'unknown'}; remaining checks skipped`);
            return;
        }
        record('LIVE answer', 'PASS', `call ${callSid} in-progress`);

        // P1: leg model — what does the platform report for ParentCallSid on a
        // REST-originated call, and does filtering by it work with a real SID?
        const parent = fetched.body?.parent_call_sid ?? fetched.body?.ParentCallSid ?? null;
        const children = await api('GET', `/Calls.json?ParentCallSid=${callSid}&PageSize=20`);
        const childList = children.body?.Calls ?? children.body?.calls ?? [];
        record('P1 (leg lookup)', ok(children) ? 'PASS' : 'FAIL',
            `ParentCallSid=${JSON.stringify(parent)}; children of ${callSid}: ${Array.isArray(childList) ? childList.length : '?'} (a REST-originated call has no client leg; dial-plan legs must be checked on a connector-routed call)`);

        // P2: redirect the live leg to new inline TwiML.
        const redirect = await api('POST', `/Calls/${callSid}.json`, { Twiml: SAY_TWIML });
        record('P2 (redirect Twiml=)', ok(redirect) ? 'PASS' : 'FAIL',
            `POST /Calls/${callSid}.json Twiml=… returned ${redirect.status}${ok(redirect) ? '' : `: ${JSON.stringify(redirect.body)?.slice(0, 200)}`}`);

        // P7: recording on the redirected leg — start, list, fetch.
        const rec = await api('POST', `/Calls/${callSid}/Recordings.json`, { PlayBeep: 'false' });
        const recSid = rec.body?.sid ?? rec.body?.Sid ?? null;
        record('P7 (start recording)', ok(rec) ? 'PASS' : 'FAIL',
            `POST Recordings returned ${rec.status}${recSid ? ` (${recSid})` : `: ${JSON.stringify(rec.body)?.slice(0, 200)}`}`);
        if (recSid) {
            await settle(3000);
            const stop = await api('POST', `/Calls/${callSid}/Recordings/${recSid}.json`, { Status: 'stopped' });
            record('P7 (stop recording)', ok(stop) ? 'PASS' : 'FAIL', `stop returned ${stop.status}`);
        }
        const recList = await api('GET', `/Calls/${callSid}/Recordings.json`);
        record('P7 (list recordings)', ok(recList) ? 'PASS' : 'FAIL', `list returned ${recList.status}`);

        // P4/P5: move the live leg into a conference, then exercise participant
        // control on it.
        const confName = `vml-verify-${Date.now()}`;
        const toConf = await api('POST', `/Calls/${callSid}.json`, { Twiml: conferenceTwiml(confName) });
        record('P4 (conference redirect)', ok(toConf) ? 'PASS' : 'FAIL',
            `redirect to <Conference> returned ${toConf.status}${ok(toConf) ? '' : `: ${JSON.stringify(toConf.body)?.slice(0, 200)}`}`);
        if (ok(toConf)) {
            let confSid = null;
            for (let attempt = 0; attempt < 10 && !confSid; attempt += 1) {
                await settle(2000);
                const found = await api('GET', `/Conferences.json?FriendlyName=${encodeURIComponent(confName)}&PageSize=10`);
                const list = found.body?.Conferences ?? found.body?.conferences ?? [];
                const pick = (item) => item?.sid ?? item?.Sid ?? null;
                confSid = pick((Array.isArray(list) ? list : [])
                    .find((item) => String(item.status ?? item.Status ?? '').toLowerCase() !== 'completed'))
                    ?? pick((Array.isArray(list) ? list : [])[0]);
            }
            record('P4 (conference lookup)', confSid ? 'PASS' : 'FAIL',
                confSid ? `conference ${confSid} found by FriendlyName` : `no conference named ${confName} appeared within 20s`);
            if (confSid) {
                confRecordSid = confSid;
                const errText = (r) => r.status >= 400 ? `: ${JSON.stringify(r.body)?.slice(0, 300)}` : '';
                const partSidOf = (p) => p?.call_sid ?? p?.CallSid ?? p?.callSid ?? null;
                // The platform (like Twilio) does not treat a conference as
                // started while it has a single participant, and participant
                // Hold and record-from-start depend on that started state
                // (callBroadcast#928). Dial a second participant in first so
                // the checks below run against a started conference.
                const second = await api('POST', `/Conferences/${confSid}/Participants.json`, {
                    To: toNumber, From: fromNumber, Beep: 'false',
                });
                const secondSid = partSidOf(second.body);
                record('P5 (second participant)', ok(second) ? 'PASS' : 'FAIL',
                    `participants.create returned ${second.status}${secondSid ? ` (${secondSid})` : errText(second)}`);
                let partList = [];
                for (let attempt = 0; attempt < 15; attempt += 1) {
                    await settle(2000);
                    const parts = await api('GET', `/Conferences/${confSid}/Participants.json`);
                    const listed = parts.body?.Participants ?? parts.body?.participants ?? [];
                    partList = Array.isArray(listed) ? listed : [];
                    const secondPart = partList.find((p) => partSidOf(p) === secondSid);
                    if (partList.length >= 2 && String(secondPart?.status ?? secondPart?.Status ?? '').toLowerCase() === 'connected') break;
                }
                record('P5 (conference started)', partList.length >= 2 ? 'PASS' : 'FAIL',
                    `${partList.length} participant(s): ${partList.map((p) => `${partSidOf(p)} ${String(p?.status ?? p?.Status ?? '').toLowerCase()}`).join(', ') || 'none'}`);
                const firstPart = partList.find((p) => partSidOf(p) === callSid) ?? partList[0];
                const partSid = partSidOf(firstPart) ?? callSid;
                const hold = await api('POST', `/Conferences/${confSid}/Participants/${partSid}.json`, { Hold: 'true' });
                record('P5 (hold participant)', ok(hold) ? 'PASS' : 'FAIL', `Hold=true on the started conference returned ${hold.status}${errText(hold)}`);
                const heldFetch = await api('GET', `/Conferences/${confSid}/Participants/${partSid}.json`);
                const heldState = String(heldFetch.body?.hold ?? heldFetch.body?.Hold ?? '?');
                record('P5 (hold state)', heldState === 'true' ? 'PASS' : 'FAIL', `participant fetch after Hold=true shows hold=${heldState}`);
                const holdUrl = await api('POST', `/Conferences/${confSid}/Participants/${partSid}.json`, { Hold: 'true', HoldUrl: 'https://voiceml.voicetel.com/hold-music' });
                record('P5 (hold with HoldUrl)', ok(holdUrl) ? 'PASS' : 'FAIL', `Hold=true,HoldUrl=… returned ${holdUrl.status}${errText(holdUrl)}`);
                const mute = await api('POST', `/Conferences/${confSid}/Participants/${partSid}.json`, { Muted: 'true' });
                record('P5 (mute participant)', ok(mute) ? 'PASS' : 'FAIL', `Muted=true returned ${mute.status}${errText(mute)}`);
                const unhold = await api('POST', `/Conferences/${confSid}/Participants/${partSid}.json`, { Hold: 'false', Muted: 'true' });
                record('P5 (unhold/mute)', ok(unhold) ? 'PASS' : 'FAIL', `Hold=false,Muted=true returned ${unhold.status}${errText(unhold)}`);
                const kickSecond = secondSid
                    ? await api('DELETE', `/Conferences/${confSid}/Participants/${secondSid}.json`)
                    : await api('DELETE', `/Conferences/${confSid}/Participants/${partSid}.json`);
                record('P5 (remove participant)', ok(kickSecond) || kickSecond.status === 404 ? 'PASS' : 'FAIL',
                    `DELETE of the dialed-in participant returned ${kickSecond.status}`);
            }
        }

        // P6: status callbacks need a reachable HTTPS URL; only verifiable when
        // TEST_STATUS_CALLBACK_URL is set (recorded separately).
        record('P6 (status callbacks)', callbackUrl ? 'CHECK' : 'SKIP',
            callbackUrl ? `StatusCallback was set to ${callbackUrl}; inspect that endpoint for signed initiated/ringing/answered/completed events`
                : 'set TEST_STATUS_CALLBACK_URL to a reachable HTTPS endpoint and rerun to verify signed callbacks');

        // P3: <Dial> to PSTN and <Client> from redirected TwiML needs two live
        // endpoints; the redirect in P2 proves inline TwiML replacement, and
        // dial-out behavior must be checked on a connector-routed call.
        record('P3 (Dial from redirect)', 'SKIP',
            'requires a second answered leg (PSTN target or registered client); verify on a connector-routed call with the dedicated test numbers');
    } finally {
        // Best-effort teardown: end whatever is still live.
        const end = await api('POST', `/Calls/${callSid}.json`, { Status: 'completed' });
        record('TEARDOWN', ok(end) || end.status === 404 ? 'PASS' : 'FAIL', `terminate returned ${end.status}`);
    }

    // P7 (conference recording): record-from-start only produces a recording
    // once the conference actually started with two participants, and the
    // recording resource appears after the conference completes.
    if (confRecordSid) {
        let confStatus = 'unknown';
        for (let attempt = 0; attempt < 20; attempt += 1) {
            await settle(2000);
            const conf = await api('GET', `/Conferences/${confRecordSid}.json`);
            confStatus = String(conf.body?.status ?? conf.body?.Status ?? '').toLowerCase() || confStatus;
            if (confStatus === 'completed') break;
        }
        const recs = await api('GET', `/Conferences/${confRecordSid}/Recordings.json`);
        const listed = recs.body?.Recordings ?? recs.body?.recordings ?? [];
        const confRecs = Array.isArray(listed) ? listed : [];
        record('P7 (conference recording)', confRecs.length > 0 ? 'PASS' : 'FAIL',
            confRecs.length > 0
                ? `conference ${confRecordSid} (${confStatus}) produced ${confRecs.length} recording(s): ${confRecs.map((r) => `${r.sid ?? r.Sid} ${r.status ?? r.Status} ${r.duration ?? r.Duration ?? '?'}s`).join(', ')}`
                : `conference ${confRecordSid} ended (${confStatus}); GET Recordings.json returned ${recs.status} with 0 recordings despite record="record-from-start" and two connected participants`);
    }
}

const surfaceOk = await readOnlyChecks();
if (live && surfaceOk) {
    await liveChecks();
} else if (live) {
    record('LIVE', 'SKIP', 'read-only surface checks failed; live checks not attempted');
}

const failed = results.filter((r) => r.status === 'FAIL');
console.log(`\nSummary: ${results.filter((r) => r.status === 'PASS').length} pass, ${failed.length} fail, ${results.filter((r) => r.status === 'SKIP' || r.status === 'CHECK').length} skip/check`);
process.exit(failed.length > 0 ? 1 : 0);
