// Child process for utils/ip_place.js: looks up the IPs given as arguments and
// prints { ip: { city, region, country, network } } as JSON, then exits.
'use strict';
const net = require('net');
const maxmind = require('maxmind');

async function open(file) {
    try { return await maxmind.open(require.resolve(file)); } catch { return null; }
}

(async () => {
    const ips = process.argv.slice(2).filter((ip) => net.isIP(ip));
    const need4 = ips.some((ip) => net.isIP(ip) === 4);
    const need6 = ips.some((ip) => net.isIP(ip) === 6);
    const city = {
        4: need4 ? await open('@ip-location-db/dbip-city-mmdb/dbip-city-ipv4.mmdb') : null,
        6: need6 ? await open('@ip-location-db/dbip-city-mmdb/dbip-city-ipv6.mmdb') : null,
    };
    const asn = {
        4: need4 ? await open('@ip-location-db/asn-mmdb/asn-ipv4.mmdb') : null,
        6: need6 ? await open('@ip-location-db/asn-mmdb/asn-ipv6.mmdb') : null,
    };
    const out = {};
    for (const ip of ips) {
        const f = net.isIP(ip);
        let c = null; let a = null;
        try { c = city[f] ? city[f].get(ip) : null; } catch { /* ignore */ }
        try { a = asn[f] ? asn[f].get(ip) : null; } catch { /* ignore */ }
        out[ip] = {
            city: c?.city || null,
            region: c?.state1 || null,
            country: c?.country_code || null,
            network: a?.autonomous_system_organization || null,
        };
    }
    process.stdout.write(JSON.stringify(out));
})().catch(() => { process.stdout.write('{}'); });
