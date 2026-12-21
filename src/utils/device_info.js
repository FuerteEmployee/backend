// What a request tells us about the device that sent it, for the activity log.
//
// Two sources, kept apart because one is trustworthy and one is not:
//   - the User-Agent header, which every browser sends (and anyone can fake);
//   - the X-Client-Info header our own app adds (install id, the phone's own
//     name and model from the operating system, screen, time zone). Also fakeable
//     by someone who writes their own client, so it is recorded as "what the
//     device said", next to the network address, which the server observes.
//
// Pure: no database, no network. Unit tested in test/activity_log.test.js.
'use strict';

const clip = (v, n = 80) => {
    if (v === undefined || v === null) return null;
    const s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return s ? s.slice(0, n) : null;
};

/**
 * OS, browser and device from a User-Agent string.
 *
 * Chrome on Android hides the phone model in its User-Agent since 2023 (it
 * sends "Android 10; K"), so `model` is often null for a browser; the app's
 * own X-Client-Info header and Chrome's client hints fill it in. The app's
 * WebView still sends the real model ("TECNO KL4 Build/...").
 */
function parseUserAgent(ua) {
    const s = String(ua || '');
    const out = { os: null, osVersion: null, browser: null, browserVersion: null, deviceType: null, model: null, inApp: false };
    if (!s) return out;

    let m;
    if ((m = s.match(/Android\s+([\d.]+)?;?\s*([^;)]*)/))) {
        out.os = 'Android';
        out.osVersion = m[1] || null;
        const model = (m[2] || '').replace(/\s*Build\/.*$/, '').trim();
        // "K" is Chrome's placeholder for a hidden model; "wv" marks a WebView.
        if (model && model !== 'K' && !/^wv$/i.test(model) && !/^[a-z]{2}(-[a-z]{2})?$/i.test(model)) out.model = model;
        out.deviceType = /Mobile/.test(s) ? 'phone' : 'tablet';
        if (/;\s*wv\)/.test(s) || /Version\/[\d.]+\s+Chrome/.test(s)) out.inApp = true;
    } else if ((m = s.match(/(iPhone|iPad|iPod).*?OS\s+([\d_]+)/))) {
        out.os = m[1] === 'iPad' ? 'iPadOS' : 'iOS';
        out.osVersion = m[2].replace(/_/g, '.');
        out.model = m[1];
        out.deviceType = m[1] === 'iPad' ? 'tablet' : 'phone';
    } else if ((m = s.match(/Windows NT\s+([\d.]+)/))) {
        out.os = 'Windows';
        // 10.0 covers both Windows 10 and 11: the browser no longer says which.
        out.osVersion = { '10.0': '10/11', '6.3': '8.1', '6.2': '8', '6.1': '7' }[m[1]] || m[1];
        out.deviceType = 'computer';
    } else if ((m = s.match(/Mac OS X\s+([\d_.]+)/))) {
        out.os = 'macOS';
        out.osVersion = m[1].replace(/_/g, '.');
        out.deviceType = 'computer';
    } else if (/CrOS/.test(s)) {
        out.os = 'ChromeOS';
        out.deviceType = 'computer';
    } else if (/Linux/.test(s)) {
        out.os = 'Linux';
        out.deviceType = 'computer';
    }

    // Order matters: Edge and Opera also say "Chrome", Chrome also says "Safari".
    const browsers = [
        ['Edge', /Edg(?:e|A|iOS)?\/([\d.]+)/],
        ['Opera', /(?:OPR|OPiOS)\/([\d.]+)/],
        ['Samsung Internet', /SamsungBrowser\/([\d.]+)/],
        ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/],
        ['Chrome', /(?:Chrome|CriOS)\/([\d.]+)/],
        ['Safari', /Version\/([\d.]+).*Safari/],
    ];
    for (const [name, re] of browsers) {
        const b = s.match(re);
        if (b) { out.browser = name; out.browserVersion = b[1]; break; }
    }
    if (out.inApp) out.browser = 'B.O.T app';
    return out;
}

/**
 * The X-Client-Info header our app sends: URI-encoded JSON, at most 2 KB.
 * Anything malformed is ignored rather than failing the request.
 */
function parseClientInfo(header) {
    if (!header || typeof header !== 'string' || header.length > 2048) return {};
    let raw;
    try { raw = JSON.parse(decodeURIComponent(header)); } catch { return {}; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return {
        installId: clip(raw.install, 64),
        app: clip(raw.app, 16),
        appVersion: clip(raw.v, 32),
        bundleVersion: clip(raw.bundle, 32),
        deviceName: clip(raw.name, 60),
        model: clip(raw.model, 60),
        manufacturer: clip(raw.maker, 40),
        os: clip(raw.os, 20),
        osVersion: clip(raw.osVer, 20),
        screen: clip(raw.scr, 20),
        timezone: clip(raw.tz, 40),
        language: clip(raw.lang, 20),
    };
}

/**
 * The X-Client-Geo header: "lat,lng,accuracyMetres,fixEpochSeconds", or
 * "denied" / "unavailable" when the admin's device would not give a position.
 */
function parseClientGeo(header, now = Date.now()) {
    if (!header || typeof header !== 'string' || header.length > 100) return null;
    const h = header.trim();
    if (h === 'denied' || h === 'unavailable') return { status: h };
    const [lat, lng, acc, at] = h.split(',').map(Number);
    if (![lat, lng].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    const fixAt = Number.isFinite(at) && at > 0 ? new Date(at * 1000) : null;
    // A position from more than a day ago (or the future) says little about now.
    if (fixAt && (fixAt.getTime() > now + 5 * 60_000 || now - fixAt.getTime() > 24 * 3600_000)) return null;
    return {
        status: 'ok',
        lat: Math.round(lat * 1e6) / 1e6,
        lng: Math.round(lng * 1e6) / 1e6,
        accuracy: Number.isFinite(acc) && acc >= 0 ? Math.round(acc) : null,
        at: fixAt,
    };
}

/** One "device" record for the log, combining both sources. */
function describeDevice({ ip, userAgent, clientInfo, clientGeo }) {
    const ua = parseUserAgent(userAgent);
    const ci = parseClientInfo(clientInfo);
    return {
        ip: clip(ip, 64),
        os: ci.os || ua.os,
        osVersion: ci.osVersion || ua.osVersion,
        browser: ua.browser,
        browserVersion: ua.browserVersion,
        deviceType: ua.deviceType,
        model: ci.model || ua.model,
        manufacturer: ci.manufacturer,
        deviceName: ci.deviceName,
        installId: ci.installId,
        app: ci.app,
        appVersion: ci.appVersion,
        bundleVersion: ci.bundleVersion,
        screen: ci.screen,
        timezone: ci.timezone,
        language: ci.language,
        userAgent: clip(userAgent, 400),
        geo: parseClientGeo(clientGeo),
    };
}

module.exports = { parseUserAgent, parseClientInfo, parseClientGeo, describeDevice };
