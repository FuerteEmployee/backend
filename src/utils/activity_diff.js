// What changed between a record before and after a request, for the activity log.
// Pure. Unit tested in test/activity_log.test.js.
'use strict';

// Never copied into the log: secrets, and fields that change on every save.
const SKIP = /^(updatedAt|createdAt|__v|otp|otpExpiry|activeToken|password|botlensPasswordEnc|botlensPassword|derivedFields)(\.|$)/;
// Recorded as "changed" without the value: photos and documents are large and
// personal; the fact that one was replaced is what matters.
const VALUE_HIDDEN = /(photo|selfie|image|logo|document|cardurl|scan|thumbnail|vector|poster)/i;
// Shown as the last 4 characters only: enough to see that the account a salary
// goes to was changed, without copying the number into another collection.
const SENSITIVE = /^(bankDetails\.accountNumber|aadhaarNo|panNo)$/;

const MAX_DEPTH = 4;
const MAX_CHANGES = 60;
const MAX_VALUE = 200;

function isPlainObject(v) {
    return v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
        && !(v._bsontype) && !Buffer.isBuffer(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** A value as short readable text (dates as ISO, ids as hex). */
function show(v) {
    if (v === undefined || v === null || v === '') return null;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
    if (v && v._bsontype === 'ObjectId') return String(v);
    if (Buffer.isBuffer(v)) return `(${v.length} bytes)`;
    let s;
    if (typeof v === 'object') {
        try { s = JSON.stringify(v, (k, x) => (x && x._bsontype === 'ObjectId' ? String(x) : x)); } catch { s = String(v); }
    } else {
        s = String(v);
    }
    return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE - 1)}…` : s;
}

/** { 'a.b': value } for nested plain objects; arrays and leaves are kept whole. */
function flatten(obj, prefix = '', depth = 0, out = {}) {
    if (!isPlainObject(obj)) return out;
    for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (SKIP.test(path)) continue;
        if (isPlainObject(v) && depth < MAX_DEPTH && Object.keys(v).length) flatten(v, path, depth + 1, out);
        else out[path] = v;
    }
    return out;
}

/**
 * [{ field, from, to }] for every field whose value differs. `before` or
 * `after` may be null (a create or a delete): then only the record's main
 * fields are listed, not every default.
 */
function diffRecords(before, after) {
    const a = flatten(before || {});
    const b = flatten(after || {});
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    const changes = [];
    for (const field of keys) {
        if (field === '_id' || field === 'adminId') continue;
        const from = show(a[field]);
        const to = show(b[field]);
        if (from === to) continue;
        if (before && after && from === null && (to === null || to === '[]' || to === '{}')) continue;
        if (VALUE_HIDDEN.test(field)) changes.push({ field, from: from === null ? null : '(file)', to: to === null ? null : '(new file)' });
        else if (SENSITIVE.test(field)) changes.push({ field, from: from === null ? null : mask(from), to: to === null ? null : mask(to) });
        else changes.push({ field, from, to });
        if (changes.length >= MAX_CHANGES) break;
    }
    return changes;
}

function mask(s) {
    const t = String(s);
    return t.length <= 4 ? '••••' : `••••${t.slice(-4)}`;
}

module.exports = { diffRecords, flatten, show };
