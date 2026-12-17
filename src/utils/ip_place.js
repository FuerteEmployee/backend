// City and network operator of an IP address, for the activity log.
//
// Looked up on this server in two offline databases (DB-IP Lite city, CC BY 4.0,
// "IP geolocation by DB-IP", https://db-ip.com; and an ASN database for the
// operator, e.g. "Reliance Jio" or "Bharti Airtel"). No address is sent to any
// outside service.
//
// The city database takes ~65 MB of memory while open, too much to keep inside
// the API process on a small server. So lookups run in a short-lived child
// process (ip_place_child.js) that opens the files, answers a batch and exits;
// its memory is returned as soon as it ends. Only one runs at a time.
//
// What it means: on office or home broadband the city is usually right. On
// mobile data it is often the operator's hub city (all Jio phones can read as
// one city), so the operator name is the more useful part there.
'use strict';
const path = require('path');
const { execFile } = require('child_process');
const net = require('net');
const { isLoopbackOrPrivate } = require('./client_ip');

const CHILD = path.join(__dirname, 'ip_place_child.js');
const MAX_BATCH = 100;
const TIMEOUT_MS = 20_000;

let running = null;

/** { ip: { city, region, country, network } } for the public addresses given. */
function lookupPlaces(ips) {
    const list = [...new Set((ips || []).map(String))]
        .filter((ip) => net.isIP(ip) && !isLoopbackOrPrivate(ip))
        .slice(0, MAX_BATCH);
    if (!list.length) return Promise.resolve({});
    const go = () => new Promise((resolve) => {
        execFile(process.execPath, [CHILD, ...list], { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout) => {
            if (err) {
                console.error('[ip-place] lookup failed:', err.message.split('\n')[0]);
                return resolve({});
            }
            try { resolve(JSON.parse(stdout) || {}); } catch { resolve({}); }
        });
    });
    // One child at a time: queue behind the one running.
    const next = (running || Promise.resolve()).then(go, go);
    running = next;
    return next;
}

module.exports = { lookupPlaces };
