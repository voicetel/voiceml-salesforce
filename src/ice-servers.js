// Default ICE servers, shared by the connector backend and the browser
// softphone so the two can never drift apart.
//
// STUN is public and credential-free. The defaults are Google's five STUN
// endpoints (stun.l.google.com through stun4.l.google.com, UDP 19302) and
// Cloudflare's STUN endpoint.
//
// TURN always requires credentials, and Cloudflare does not publish static
// ones. Its TURN servers are added by the connector backend, which generates
// short-lived credentials server-side (Cloudflare TURN key credentials) and
// returns them only to an authenticated agent session. See
// server/turn-credentials.js.
const stun = (urls) => Object.freeze({ urls });

export const GOOGLE_STUN_SERVERS = Object.freeze([
    stun('stun:stun.l.google.com:19302'),
    stun('stun:stun1.l.google.com:19302'),
    stun('stun:stun2.l.google.com:19302'),
    stun('stun:stun3.l.google.com:19302'),
    stun('stun:stun4.l.google.com:19302'),
]);

export const CLOUDFLARE_STUN_SERVERS = Object.freeze([
    stun('stun:stun.cloudflare.com:3478'),
]);

export const DEFAULT_ICE_SERVERS = Object.freeze([
    ...GOOGLE_STUN_SERVERS,
    ...CLOUDFLARE_STUN_SERVERS,
]);
