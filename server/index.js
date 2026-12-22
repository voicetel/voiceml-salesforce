import { existsSync } from 'node:fs';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { openState } from './state-db.js';

if (existsSync('.env')) {
    process.loadEnvFile('.env');
}

let config;
let state;
let app;
try {
    config = loadConfig();
    // Everything the connector must remember across a restart lives in this
    // one file: sessions, grants, event logs, queued work and correlations.
    state = await openState({ filePath: config.stateDatabasePath, encryptionKey: config.stateEncryptionKey });
    app = createApp({ config, state });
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
    // An event counts as handled, and its replay position is stored, once the
    // bridge has recorded it: the record outlives a restart.
    app.locals.sfdcPubSubClient.start((event, settle) => app.locals.sfdcMessageBridge.acceptSfdcEvent(event, { onSettled: settle }))
        .catch((error) => {
            console.error(`Salesforce Pub/Sub startup failed: ${error.message}`);
            process.exitCode = 1;
        });
}

// Nothing outlives what references it; this drops what has gone stale.
function maintain() {
    Promise.resolve()
        .then(() => app.locals.maintenance())
        .catch((error) => {
            console.error(`Maintenance sweep failed: ${error.message}`);
        });
}

maintain();
const maintenance = setInterval(maintain, config.maintenanceIntervalMs);
maintenance.unref();

async function shutdown(signal) {
    console.log(`${signal} received; stopping VoiceML Salesforce connector`);
    clearInterval(maintenance);
    // Forced only if a step below refuses to finish.
    const forced = setTimeout(() => {
        console.error('Forced shutdown after graceful-stop timeout');
        process.exitCode = 1;
        process.exit();
    }, 10000);
    forced.unref();
    app.locals.rtcMessageRouter?.stop();
    app.locals.sfdcMessageBridge?.stop();
    app.locals.recordingSync?.stop();
    // Work in flight gets a moment to finish and be recorded as done.
    await app.locals.sfdcMessageBridge?.settle();
    if (app.locals.sfdcPubSubClient) {
        try {
            await app.locals.sfdcPubSubClient.stop();
        } catch (error) {
            console.error(`Salesforce Pub/Sub shutdown failed: ${error.message}`);
        }
    }
    // Closing each stream records how far its agent had been read, so a restart
    // sends that agent exactly what was missed. Open streams would otherwise
    // hold server.close() open until the forced timeout.
    try {
        await app.locals.eventHub.closeAll();
    } catch (error) {
        console.error(`Event stream shutdown failed: ${error.message}`);
    }
    // Requests still in flight are left to finish.
    server.closeIdleConnections();
    await new Promise((resolve) => {
        server.close((error) => {
            if (error) {
                process.exitCode = 1;
            }
            resolve();
        });
    });
    try {
        await state.close();
    } catch (error) {
        console.error(`State database shutdown failed: ${error.message}`);
    }
    clearTimeout(forced);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => shutdown(signal));
}
