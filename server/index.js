import { existsSync } from 'node:fs';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

if (existsSync('.env')) {
    process.loadEnvFile('.env');
}

let config;
let app;
try {
    config = loadConfig();
    app = createApp({ config });
} catch (error) {
    console.error(`Configuration error: ${error.message}`);
    process.exit(1);
}

// SCRT stays off until the Salesforce org is pinned or allowlisted; say so at
// startup instead of leaving operators to discover a 503 on the first call.
if ((config.scvPrivateKey || config.scvPrivateKeyFile)
    && !config.scvOrgId
    && config.scvAllowedOrgIds.size === 0
    && !config.scvAllowInsecureDev) {
    console.error('Salesforce SCRT is disabled: set SCV_ORG_ID or SCV_ALLOWED_ORG_IDS so the telephony-integration key only signs for your org');
}

// A stray rejection is a bug to log, not a reason to drop every agent's session.
process.on('unhandledRejection', (reason) => {
    console.error(`Unhandled promise rejection: ${reason?.message || reason}`);
});

const server = app.listen(config.port, config.host, () => {
    console.log(`VoiceML Salesforce connector listening on http://${config.host}:${config.port}`);
});

if (app.locals.sfdcPubSubClient) {
    // An event counts as handled, and its replay position is stored, only once
    // the bridge has sent it or refused it for good.
    app.locals.sfdcPubSubClient.start((event, settle) => app.locals.sfdcMessageBridge.acceptSfdcEvent(event, { onSettled: settle }))
        .catch((error) => {
            console.error(`Salesforce Pub/Sub startup failed: ${error.message}`);
            process.exitCode = 1;
        });
}

// Sessions, pending events, correlations and uploaded files outlive nothing
// that references them; this drops what has gone stale.
function maintain() {
    try {
        Promise.resolve(app.locals.maintenance()).catch((error) => {
            console.error(`Maintenance sweep failed: ${error.message}`);
        });
    } catch (error) {
        console.error(`Maintenance sweep failed: ${error.message}`);
    }
}

maintain();
const maintenance = setInterval(maintain, config.maintenanceIntervalMs);
maintenance.unref();

function shutdown(signal) {
    console.log(`${signal} received; stopping VoiceML Salesforce connector`);
    clearInterval(maintenance);
    app.locals.sfdcMessageBridge?.stop();
    if (app.locals.sfdcPubSubClient) {
        app.locals.sfdcPubSubClient.stop().catch((error) => console.error(`Salesforce Pub/Sub shutdown failed: ${error.message}`));
    }
    // Open event streams would otherwise hold server.close() open until the
    // forced timeout; requests still in flight are left to finish.
    app.locals.eventHub.closeAll();
    server.close((error) => {
        process.exitCode = error ? 1 : 0;
    });
    server.closeIdleConnections();
    setTimeout(() => {
        console.error('Forced shutdown after graceful-stop timeout');
        process.exitCode = 1;
        process.exit();
    }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
