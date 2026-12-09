// Refuses to deploy Salesforce metadata that still names a development URL.
// Set ALLOW_DEV_CONNECTOR_URL=true to deploy it deliberately, for example to a
// scratch org.
import { readFileSync } from 'node:fs';

const file = new URL('../force-app/main/default/ConversationVendorInformation/voiceML.ConversationVendorInformation-meta.xml', import.meta.url);
const xml = readFileSync(file, 'utf8');
const urls = [...xml.matchAll(/<(connectorUrl|customLoginUrl)>([^<]+)<\/\1>/g)].map(([, , value]) => value.trim());
const isDevelopment = (url) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url);

if (urls.length === 0) {
    console.error('No connectorUrl or customLoginUrl found in the Salesforce metadata.');
    process.exit(1);
}
const development = urls.filter(isDevelopment);
if (development.length > 0 && process.env.ALLOW_DEV_CONNECTOR_URL !== 'true') {
    console.error(`Salesforce metadata still names a development URL: ${development.join(', ')}`);
    console.error('Set connectorUrl and customLoginUrl to the public HTTPS origin, or set ALLOW_DEV_CONNECTOR_URL=true to deploy it deliberately.');
    process.exit(1);
}
const insecure = urls.filter((url) => url.startsWith('http:') && !isDevelopment(url));
if (insecure.length > 0) {
    console.error(`Connector URLs must use HTTPS: ${insecure.join(', ')}`);
    process.exit(1);
}
console.log(`Salesforce metadata points at ${urls.join(' and ')}`);
