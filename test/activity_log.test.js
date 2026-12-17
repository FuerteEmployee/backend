// Activity log: device description, record differences, route naming.
// Plain Node, no database:  node test/activity_log.test.js
'use strict';
const assert = require('assert');
const mongoose = require('mongoose');
const { parseUserAgent, parseClientInfo, parseClientGeo, describeDevice } = require('../src/utils/device_info');
const { diffRecords } = require('../src/utils/activity_diff');
const { classify } = require('../src/middleware/activity_log');

let passed = 0;
const failures = [];
function test(name, fn) {
    try { fn(); passed += 1; } catch (e) { failures.push(`${name}: ${e.message}`); }
}

// ── User-Agent ──────────────────────────────────────────────────────────────
test('Android app WebView keeps the real model and is marked as the app', () => {
    const d = parseUserAgent('Mozilla/5.0 (Linux; Android 14; TECNO KL4 Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36');
    assert.strictEqual(d.os, 'Android');
    assert.strictEqual(d.osVersion, '14');
    assert.strictEqual(d.model, 'TECNO KL4');
    assert.strictEqual(d.inApp, true);
    assert.strictEqual(d.browser, 'B.O.T app');
    assert.strictEqual(d.deviceType, 'phone');
});
test('Chrome on Android hides the model ("K"): no model invented', () => {
    const d = parseUserAgent('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36');
    assert.strictEqual(d.model, null);
    assert.strictEqual(d.browser, 'Chrome');
    assert.strictEqual(d.inApp, false);
});
test('iPhone Chrome', () => {
    const d = parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1');
    assert.deepStrictEqual([d.os, d.osVersion, d.model, d.browser], ['iOS', '27.2.1', 'iPhone', 'Chrome']);
});
test('iPhone Safari', () => {
    const d = parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1');
    assert.deepStrictEqual([d.os, d.browser], ['iOS', 'Safari']);
});
test('Windows Edge is Edge, not Chrome', () => {
    const d = parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0');
    assert.deepStrictEqual([d.os, d.osVersion, d.browser, d.deviceType], ['Windows', '10/11', 'Edge', 'computer']);
});
test('Mac Chrome', () => {
    const d = parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    assert.deepStrictEqual([d.os, d.osVersion, d.browser], ['macOS', '10.15.7', 'Chrome']);
});
test('empty or junk User-Agent gives nulls, never throws', () => {
    assert.strictEqual(parseUserAgent('').os, null);
    assert.strictEqual(parseUserAgent(undefined).os, null);
    assert.strictEqual(parseUserAgent('curl/8.0').browser, null);
});

// ── X-Client-Info / X-Client-Geo ────────────────────────────────────────────
test('client info: fields read and clipped, junk ignored', () => {
    const h = encodeURIComponent(JSON.stringify({ install: 'abc', app: 'android', v: '2.0.12', name: "Bharat's phone", model: 'KL4', maker: 'TECNO', os: 'android', osVer: '14', tz: 'Asia/Kolkata', extra: 'x'.repeat(5000).slice(0, 10) }));
    const c = parseClientInfo(h);
    assert.strictEqual(c.installId, 'abc');
    assert.strictEqual(c.deviceName, "Bharat's phone");
    assert.strictEqual(c.manufacturer, 'TECNO');
    assert.deepStrictEqual(parseClientInfo('%%%'), {});
    assert.deepStrictEqual(parseClientInfo(encodeURIComponent('[1,2]')), {});
    assert.deepStrictEqual(parseClientInfo('x'.repeat(3000)), {});
});
test('client info: control characters stripped', () => {
    const c = parseClientInfo(encodeURIComponent(JSON.stringify({ name: 'a\u0000b\nc' })));
    assert.strictEqual(c.deviceName, 'a b c');
});
test('geo: a fresh fix is kept, rounded', () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const g = parseClientGeo(`22.2915999,70.7931999,35,${now / 1000 - 60}`, now);
    assert.deepStrictEqual([g.status, g.lat, g.lng, g.accuracy], ['ok', 22.2916, 70.7932, 35]);
});
test('geo: denied, stale, impossible', () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    assert.deepStrictEqual(parseClientGeo('denied', now), { status: 'denied' });
    assert.strictEqual(parseClientGeo(`22,70,10,${now / 1000 - 2 * 86400}`, now), null);
    assert.strictEqual(parseClientGeo('95,70,10', now), null);
    assert.strictEqual(parseClientGeo('abc', now), null);
});
test('describeDevice: app details win over the User-Agent guess', () => {
    const d = describeDevice({
        ip: '103.178.154.10',
        userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        clientInfo: encodeURIComponent(JSON.stringify({ model: 'Redmi Note 9', osVer: '10' })),
    });
    assert.strictEqual(d.model, 'Redmi Note 9');
    assert.strictEqual(d.ip, '103.178.154.10');
    assert.strictEqual(d.geo, null);
});

// ── Differences ─────────────────────────────────────────────────────────────
const id = new mongoose.Types.ObjectId();
test('diff: changed punch time is listed with both values', () => {
    const c = diffRecords(
        { _id: id, punchIn: new Date('2026-12-15T04:02:00Z'), status: 'late', updatedAt: new Date(1) },
        { _id: id, punchIn: new Date('2026-12-15T03:58:00Z'), status: 'present', updatedAt: new Date(2) },
    );
    assert.deepStrictEqual(c.map((x) => x.field), ['punchIn', 'status']);
    assert.strictEqual(c[0].from, '2026-12-15T04:02:00.000Z');
    assert.strictEqual(c[0].to, '2026-12-15T03:58:00.000Z');
});
test('diff: nested settings paths', () => {
    const c = diffRecords({ attendance: { lateGrace: 5, workDays: ['M', 'T'] } }, { attendance: { lateGrace: 10, workDays: ['M', 'T'] } });
    assert.deepStrictEqual(c, [{ field: 'attendance.lateGrace', from: '5', to: '10' }]);
});
test('diff: secrets never copied; bank account masked; photos not copied', () => {
    const c = diffRecords(
        { otp: '123456', activeToken: 'a', bankDetails: { accountNumber: '111122223333' }, punchInPhoto: 'https://x/1.jpg' },
        { otp: '654321', activeToken: 'b', bankDetails: { accountNumber: '999988887777' }, punchInPhoto: 'https://x/2.jpg' },
    );
    assert.ok(!c.some((x) => x.field === 'otp' || x.field === 'activeToken'));
    const bank = c.find((x) => x.field === 'bankDetails.accountNumber');
    assert.deepStrictEqual([bank.from, bank.to], ['••••3333', '••••7777']);
    const photo = c.find((x) => x.field === 'punchInPhoto');
    assert.deepStrictEqual([photo.from, photo.to], ['(file)', '(new file)']);
});
test('diff: unchanged and empty-to-empty are not listed', () => {
    assert.deepStrictEqual(diffRecords({ a: 1, b: null, c: [] }, { a: 1, b: undefined, c: [] }), []);
});
test('diff: a delete lists what the record held', () => {
    const c = diffRecords({ _id: id, name: 'Morning', startTime: '09:30' }, null);
    assert.deepStrictEqual(c, [{ field: 'name', from: 'Morning', to: null }, { field: 'startTime', from: '09:30', to: null }]);
});
test('diff: long values are cut', () => {
    const c = diffRecords({ remarks: 'a' }, { remarks: 'x'.repeat(1000) });
    assert.ok(c[0].to.length <= 200);
});

// ── Naming routes ───────────────────────────────────────────────────────────
const oid = '6a6996d3835fb1fb12e33587';
test('route names', () => {
    let c = classify('PUT', `/attendance/${oid}`);
    assert.deepStrictEqual([c.action, c.label, c.id, c.model], ['attendance.edit', 'Edited attendance day', oid, 'Attendance']);
    c = classify('PUT', '/attendance/mark-absent');
    assert.deepStrictEqual([c.action, c.label], ['attendance.mark_absent', 'Marked absent']);
    c = classify('PATCH', `/regularizations/${oid}/approve`);
    assert.deepStrictEqual([c.action, c.label, c.alsoAttendance], ['attendance.approve', 'Approved punch correction', true]);
    c = classify('PUT', '/settings');
    assert.deepStrictEqual([c.action, c.label, c.by], ['settings.edit', 'Edited company settings', 'settings']);
    c = classify('DELETE', `/users/employees/${oid}`);
    assert.deepStrictEqual([c.action, c.label], ['employees.delete', 'Deleted employee']);
    c = classify('PUT', `/devices/pins/${oid}`);
    assert.deepStrictEqual([c.label, c.model, c.by], ['Edited machine PIN', 'User', 'pathEmployee']);
    c = classify('POST', '/users/logout');
    assert.strictEqual(c.action, 'auth.logout');
    c = classify('POST', '/something/new');
    assert.strictEqual(c.area, 'other');
});

console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length) { failures.forEach((f) => console.log('FAIL', f)); process.exit(1); }
