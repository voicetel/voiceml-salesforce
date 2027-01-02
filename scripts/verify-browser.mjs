import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { openState } from '../server/state-db.js';

const staging = process.argv.includes('--staging');
const fields = ['accountSid', 'apiKey', 'baseUrl', 'identity', 'agentAccessKey', 'callerId'];
const secret = () => randomBytes(32).toString('hex');

function stagingConfig() {
    const { VERIFY_ORIGIN, VERIFY_AGENT_JSON } = process.env;
    if (!VERIFY_ORIGIN || !VERIFY_AGENT_JSON) throw new Error('Set VERIFY_ORIGIN and VERIFY_AGENT_JSON');
    const url = new URL(VERIFY_ORIGIN);
    assert(url.protocol === 'https:' && url.origin === VERIFY_ORIGIN, 'Expected a bare HTTPS staging origin');
    const agent = JSON.parse(VERIFY_AGENT_JSON);
    assert(fields.every(key => typeof agent[key] === 'string' && agent[key].trim()), 'Missing agent fields');
    return { origin: url.origin, agent };
}

async function localConfig() {
    const agent = {
        accountSid: `AC${'1'.repeat(32)}`, apiKey: secret(), baseUrl: 'https://voiceml.voicetel.com',
        identity: 'browser_test', agentAccessKey: secret(), callerId: '+18025550191',
    };
    const config = loadConfig({
        VOICEML_AGENTS: JSON.stringify({ [agent.identity]: {
            accountSid: agent.accountSid, signingKeySid: `SK${'2'.repeat(32)}`, signingKeySecret: secret(),
            outgoingApplicationSid: `AP${'3'.repeat(32)}`,
            accessKeySha256: createHash('sha256').update(agent.agentAccessKey).digest('hex'),
        } }),
        RECORDING_LINK_SECRET: secret(), STATE_ENCRYPTION_KEY: secret(),
    });
    const state = await openState({ filePath: ':memory:', encryptionKey: config.stateEncryptionKey });
    const app = createApp({ config, state, fetchImpl: async url => {
        assert(new URL(url).pathname.endsWith('/IncomingPhoneNumbers.json'));
        return Response.json({ incoming_phone_numbers: [] });
    } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
    return { origin: config.publicBaseUrl, agent, serverConfig: config, async close() {
        server.close();
        server.closeAllConnections();
        await state.close();
    } };
}

// Run the bundled Device and sip.js against an in-browser registrar. No
// connection leaves Chromium, even for SDK telemetry or an unexpected URL.
async function isolate(page, origin) {
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
        ? route.continue() : route.abort());
    await page.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        if (!message.toString().startsWith('REGISTER ')) return;
        const headers = message.toString().split('\r\n')
            .filter(line => /^(Via|From|To|Call-ID|CSeq|Contact|Expires):/i.test(line))
            .map(line => /^To:/i.test(line) ? `${line};tag=local` : line);
        socket.send(['SIP/2.0 200 OK', ...headers, 'Content-Length: 0', '', ''].join('\r\n'));
    }));
}

async function verifyFrames(page, { origin, agent, serverConfig }) {
    // Simulate the two sibling frames under a Salesforce origin allowed by CSP.
    const host = 'https://fixture.lightning.force.com/';
    const embedded = 'https://connector.test';
    serverConfig.publicBaseUrl = embedded;
    await page.route(`${embedded}/**`, async route => {
        const { pathname, search } = new URL(route.request().url());
        // route.fetch buffers the whole response; don't proxy an endless stream.
        if (pathname.startsWith('/api/public/events/')) return route.fulfill({ status: 204 });
        const response = await route.fetch({ url: `${origin}${pathname}${search}`, maxRedirects: 0 });
        await route.fulfill({ response });
    });
    await page.route(host, route => route.fulfill({
        contentType: 'text/html',
        body: `<iframe id="connector" src="${embedded}/"></iframe><iframe id="login" src="${embedded}/login.html"></iframe>`,
    }));
    await page.goto(host);
    const login = page.frameLocator('#login');
    const connector = page.frameLocator('#connector');
    await connector.getByText('VoiceML connector is waiting for sign-in.').waitFor();
    for (const field of fields) await login.locator(`[name="${field}"]`).fill(agent[field]);
    await login.locator('button[type=submit]').click();
    await login.getByRole('button', { name: 'Connected', exact: true }).waitFor();
    await connector.getByText('VoiceML connected to Salesforce.').waitFor();
    for (const key of ['apiKey', 'agentAccessKey']) assert.equal(await login.locator(`[name="${key}"]`).inputValue(), '');
    console.log('PASS: embedded login acknowledgement and credential clearing (simulated parent)');
}

async function verify(page, config) {
    const { origin, agent } = config;
    page.setDefaultTimeout(staging ? 60000 : 10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (!staging) await isolate(page, origin);
    const response = await page.goto(`${origin}/login.html`);
    assert(response.ok() && page.url() === `${origin}/login.html`, 'Unexpected login URL');
    assert(response.headers()['content-security-policy'], 'Missing CSP');
    assert.deepEqual(await page.locator('#login-form input[name]').evaluateAll(inputs => inputs.map(i => i.name)), fields);
    for (const field of fields) await page.locator(`[name="${field}"]`).fill(agent[field]);
    const submit = page.locator('button[type=submit]');
    assert.deepEqual(errors, []);
    const endpoint = path => res => res.url() === `${origin}/api/${path}`;
    if (!staging) {
        await page.locator('[name=agentAccessKey]').fill('wrong');
        const [denied] = await Promise.all([page.waitForResponse(endpoint('public/session')), submit.click()]);
        assert.equal(denied.status(), 403);
        await page.locator('#login-error').waitFor({ state: 'visible' });
        await page.locator('[name=agentAccessKey]').fill(agent.agentAccessKey);
        if (agent.apiKey) {
            await page.locator('[name=apiKey]').fill(agent.apiKey);
        }
        console.log('PASS: rejected invalid agent credentials');
    }
    const tokens = [];
    page.on('response', res => {
        if (endpoint('voiceml/token')(res)) tokens.push(res);
    });
    const [created] = await Promise.all([page.waitForResponse(endpoint('public/session')), submit.click()]);
    assert.equal(created.status(), 201);
    const session = await created.json();
    const headers = { Authorization: `Bearer ${session.sessionToken}`, 'X-CSRF-Token': session.csrfToken };
    const request = page.request;
    let revoked = false;
    try {
        assert.match(created.headers()['cache-control'], /no-store/);
        assert(!['apiKey', 'agentAccessKey', 'signingKeySecret', 'accessKeySha256'].some(key => key in session));
        await page.waitForURL(`${origin}/`);
        await page.locator('#dial:enabled').waitFor();
        const storage = await page.evaluate(() => JSON.stringify([globalThis.sessionStorage, globalThis.localStorage]));
        assert(tokens.length >= 2, 'Expected RTC token issuance before and after redirect');
        for (const res of tokens) {
            assert(res.ok());
            assert.match(res.headers()['cache-control'], /no-store/);
        }
        const { token } = await tokens.at(-1).json();
        assert(token && !storage.includes(token));
        assert(storage.includes('voiceml-salesforce.session.v2'));
        assert(!storage.includes(agent.apiKey) && !storage.includes(agent.agentAccessKey));
        assert(!/signingKeySecret|accessKeySha256|iceServers|voiceml-salesforce\.session\.v1/.test(storage));
        console.log('PASS: login, RTC registration, redirect, standalone readiness and browser storage');
        if (!staging) {
            // A duplicated tab carries the same session. It must not register
            // while the first tab holds the agent's Device, and must take over
            // once that tab is gone.
            const stored = await page.evaluate(() => globalThis.sessionStorage.getItem('voiceml-salesforce.session.v2'));
            const second = await page.context().newPage();
            second.setDefaultTimeout(10000);
            second.on('pageerror', error => errors.push(error.message));
            await isolate(second, origin);
            // Seed the duplicated session once, on a page that loads no connector.
            await second.goto(`${origin}/login.html`);
            await second.evaluate((value) => globalThis.sessionStorage.setItem('voiceml-salesforce.session.v2', value), stored);
            const blockedTokens = [];
            second.on('response', res => {
                if (endpoint('voiceml/token')(res)) blockedTokens.push(res);
            });
            await second.goto(`${origin}/`);
            await second.getByText('VoiceML is active in another tab').waitFor();
            assert.equal(blockedTokens.length, 0, 'A blocked tab must not mint an RTC token');
            assert(await second.locator('#dial').isDisabled());
            await page.close({ runBeforeUnload: false });
            await second.locator('#dial:enabled').waitFor();
            assert(blockedTokens.length >= 1, 'The tab that took over must register with a fresh token');
            page = second;
            console.log('PASS: one Device per identity across tabs, with takeover when the first tab closes');
        }
        // The console utility must control the already-registered Device and
        // never create a second Device or read browser credentials.
        const utility = await page.context().newPage();
        utility.setDefaultTimeout(staging ? 60000 : 10000);
        const utilityErrors = [];
        utility.on('pageerror', error => utilityErrors.push(error.message));
        if (!staging) await isolate(utility, origin);
        const utilityResponse = await utility.goto(`${origin}/utility`);
        assert(utilityResponse.ok() && utility.url() === `${origin}/utility`, 'Unexpected utility URL');
        await utility.getByText('Connected to the VoiceML connector.').waitFor();
        await utility.locator('#diagnose').click();
        await utility.waitForFunction(() => {
            const result = globalThis.document.getElementById('utility-result')?.textContent || '';
            return result.includes('"permission"');
        });
        assert.deepEqual(utilityErrors, []);
        await utility.close();
        console.log('PASS: console utility controls the existing Device without a second registration');
        if (!staging) {
            // The Hold participant control was disabled wholesale while
            // participant hold looked broken (PR #12) and re-enabled after the
            // two-participant reprobe (PR #13). Guard that logic: the button
            // must be enabled exactly when a call is connected, a conference
            // is active and a participant SID is entered, and clicking it must
            // dispatch update-participant with hold: true. An in-page fake
            // bridge on the utility BroadcastChannel drives the scenario
            // without a live call, and keeps it off the real bridge.
            const scenario = await page.context().newPage();
            scenario.setDefaultTimeout(10000);
            const scenarioErrors = [];
            scenario.on('pageerror', error => scenarioErrors.push(error.message));
            await isolate(scenario, origin);
            await scenario.addInitScript(() => {
                const instances = [];
                globalThis.BroadcastChannel = class ScenarioChannel {
                    constructor(name) {
                        this.name = name;
                        this.listeners = [];
                        instances.push(this);
                    }
                    addEventListener(type, listener) {
                        if (type === 'message') this.listeners.push(listener);
                    }
                    removeEventListener(type, listener) {
                        this.listeners = this.listeners.filter(known => known !== listener);
                    }
                    postMessage(message) {
                        for (const instance of instances) {
                            if (instance === this) continue;
                            for (const listener of instance.listeners) setTimeout(() => listener({ data: message }), 0);
                        }
                    }
                    close() {
                        const index = instances.indexOf(this);
                        if (index >= 0) instances.splice(index, 1);
                    }
                };
                const captured = [];
                const state = {
                    ready: true,
                    capabilities: { meeting: { video: { status: 'unsupported', reason: 'The scenario has no video.' } } },
                    calls: [{
                        callId: 'scenario-call', callType: 'inbound', phoneNumber: '+18025550100',
                        state: 'connected', isMuted: false, isOnHold: false, holdEnabled: true, conferenceEnabled: true,
                    }],
                };
                globalThis.__utilityScenario = { captured };
                const bridge = new globalThis.BroadcastChannel('voiceml-utility');
                bridge.addEventListener('message', (event) => {
                    const message = event.data;
                    if (message?.type !== 'UTILITY_REQUEST') return;
                    captured.push({ action: message.action, args: message.args });
                    const result = message.action === 'state'
                        ? JSON.parse(JSON.stringify(state))
                        : message.action === 'conference'
                            ? { conferenceName: 'vml-scenario-conference', conferenceSid: 'CF00000000000000000000000000000001' }
                            : {};
                    bridge.postMessage({ type: 'UTILITY_RESPONSE', requestId: message.requestId, ok: true, result });
                });
            });
            await scenario.goto(`${origin}/utility`);
            await scenario.getByText('Connected to the VoiceML connector.').waitFor();
            const hold = scenario.locator('#hold-participant');
            assert(await hold.isDisabled(), 'Hold participant must start disabled without an active conference');
            await scenario.locator('#conference-participant').fill('CA33333333333333333333333333333333');
            assert(await hold.isDisabled(), 'Hold participant must stay disabled until a conference is active');
            await scenario.locator('#start-conference').click();
            await scenario.locator('#hold-participant:enabled').waitFor();
            await hold.click();
            await scenario.waitForFunction(() => (globalThis.__utilityScenario?.captured || [])
                .some(entry => entry.action === 'update-participant'));
            const captured = await scenario.evaluate(() => globalThis.__utilityScenario.captured);
            const update = captured.find(entry => entry.action === 'update-participant');
            assert.deepEqual(update.args, { participantCallSid: 'CA33333333333333333333333333333333', hold: true });
            assert.deepEqual(scenarioErrors, []);
            await scenario.close();
            console.log('PASS: utility Hold participant enable logic and update-participant dispatch');
        }
        const [logout] = await Promise.all([page.waitForResponse(endpoint('session/logout')), page.locator('#logout').click()]);
        assert(logout.ok());
        await page.locator('#dial:disabled').waitFor();
        assert(await page.evaluate(() => !globalThis.sessionStorage.getItem('voiceml-salesforce.session.v2')));
        const status = await request.get(`${origin}/api/session`, { headers, maxRedirects: 0 });
        assert.equal(status.status(), 401);
        revoked = true;
        assert.deepEqual(errors, []);
        console.log('PASS: logout, session revocation and disabled dialing');
    } finally {
        if (!revoked) await request.post(`${origin}/api/session/logout`, { headers, maxRedirects: 0 });
    }
    if (!staging) await verifyFrames(page, config);
    assert.deepEqual(errors, []);
}

async function main() {
    if (staging) console.log('Checking VERIFY_ORIGIN and VERIFY_AGENT_JSON for a dedicated staging agent');
    const config = staging ? stagingConfig() : await localConfig();
    if (staging) console.log('Starting live standalone verification');
    let browser;
    try {
        browser = await chromium.launch();
        // One context, so a second tab shares the first's storage and Web Locks.
        const context = await browser.newContext();
        await verify(await context.newPage(), config);
    } finally {
        await browser?.close();
        await config.close?.();
    }
}

main().catch(error => {
    // Playwright diagnostics can contain form values and session URLs.
    console.error(staging ? 'Staging verification failed. Check configuration and the last completed step.' : error);
    process.exitCode = 1;
});
