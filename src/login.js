import { ConnectorApi } from './api-client.js';
import { saveConnectorSession } from './session.js';

const form = document.getElementById('login-form');
const errorElement = document.getElementById('login-error');
const submit = form.querySelector('button[type="submit"]');
const api = new ConnectorApi();

// Accepts an optional JSON array of ICE servers for the softphone. Anything that
// is not a small list of stun:/turn: entries is refused rather than passed to WebRTC.
function parseIceServers(value) {
    const text = value.trim();
    if (!text) {
        return undefined;
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error('ICE servers must be a JSON array.');
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 10) {
        throw new Error('ICE servers must be a JSON array with 1 to 10 entries.');
    }
    const urlsOf = (entry) => [entry.urls].flat();
    for (const entry of parsed) {
        const valid = entry && typeof entry === 'object' && urlsOf(entry).length > 0
            && urlsOf(entry).every((url) => typeof url === 'string' && /^(stuns?|turns?):/.test(url));
        if (!valid) {
            throw new Error('Each ICE server needs a "urls" value starting with stun: or turn:.');
        }
    }
    return parsed.map((entry) => ({
        urls: entry.urls,
        ...(entry.username ? { username: String(entry.username) } : {}),
        ...(entry.credential ? { credential: String(entry.credential) } : {}),
    }));
}

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorElement.textContent = '';
    submit.disabled = true;
    submit.textContent = 'Connecting…';
    const values = Object.fromEntries(new FormData(form).entries());
    let iceServers;
    try {
        iceServers = parseIceServers(values.iceServers);
    } catch (error) {
        errorElement.textContent = error.message;
        submit.disabled = false;
        submit.textContent = 'Connect';
        return;
    }
    try {
        const voiceml = await api.createSession({
            accountSid: values.accountSid.trim(),
            apiKey: values.apiKey,
            baseUrl: values.baseUrl.trim().replace(/\/$/, ''),
        });
        // Left empty, the field means the deployment's own ICE servers, which the
        // session carries along with any TURN credentials.
        const softphoneIceServers = iceServers || (voiceml.iceServers?.length ? voiceml.iceServers : undefined);
        const session = {
            voiceml,
            softphone: {
                sipUsername: values.sipUsername.trim(),
                sipPassword: values.sipPassword,
                sipDomain: values.sipDomain.trim().replace(/^sip:/, '').replace(/\/$/, ''),
                wssServer: values.wssServer.trim(),
                callerId: values.callerId.trim(),
                contactName: `${values.sipUsername.trim().replace(/[^A-Za-z0-9]/g, '')}-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
                instanceId: crypto.randomUUID(),
                ...(softphoneIceServers ? { iceServers: softphoneIceServers } : {}),
            },
        };
        saveConnectorSession(session);
        document.getElementById('webhook-url').value = voiceml.webhookUrl;
        document.getElementById('callback-details').hidden = false;
        form.elements.apiKey.value = '';
        form.elements.sipPassword.value = '';
        new BroadcastChannel('voiceml-salesforce').postMessage({ type: 'LOGIN_COMPLETE', session });
        submit.textContent = 'Connected';
        if (window.parent === window) {
            window.location.assign('./');
        }
    } catch (error) {
        errorElement.textContent = error.message;
        submit.disabled = false;
        submit.textContent = 'Connect';
    }
});
