// Confidential details a company admin can hide from a sub-admin.
//
// A sub-admin may be trusted with every page and still not be meant to read
// what people earn, their bank account, or their PAN/Aadhaar. The admin ticks
// up to three groups on the Users page (`User.hideConfidential`):
//
//   pay   salaries, payslips, advances and loans, GPS-off penalty amounts,
//         the payroll totals on the dashboard
//   bank  bank account details
//   ids   PAN and Aadhaar numbers and their photos
//
// It is enforced on the SERVER, on every answer the sub-admin receives
// (middleware/confidential_mask.js), not just drawn as stars by the website:
// hiding a figure in the page while the API still sends it would hide nothing
// from anyone who opens the browser's network tab. Values become the string
// MASK, so a screen that forgot about this shows stars, never the number.
//
// Writes are guarded too (stripHiddenWrites): a sub-admin who cannot read a
// salary must not be able to change it, and the employee form sends back what
// it was given, so without the guard saving any employee would try to store
// "******" as their salary.
//
// Only sub-admins. Admins, super admins and employees (who see only their own
// records) are never masked.

const MASK = '******';

function hiddenGroups(user) {
    if (!user || user.role !== 'subadmin') return null;
    const h = user.hideConfidential || {};
    const groups = { pay: h.pay === true, bank: h.bank === true, ids: h.ids === true };
    return groups.pay || groups.bank || groups.ids ? groups : null;
}

// What the Users page may store. Anything else is refused by the caller.
function sanitizeHideConfidential(input) {
    if (input === undefined) return undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    return { pay: input.pay === true, bank: input.bank === true, ids: input.ids === true };
}

// Routes whose numbers are money unless they are known to be a count or a
// period. Everything on them is masked except the keys below, so a new money
// field added to a payslip later is hidden without anyone remembering to list
// it. A count masked by mistake is the safe direction.
const PAY_ROUTES = [
    /^\/api\/salary(\/|$|\?)/,
    /^\/api\/advance-salary(\/|$|\?)/,
    /^\/api\/tracking\/gps-penalties(\/|$|\?)/,
];
const isPayRoute = (url) => PAY_ROUTES.some((re) => re.test(url || ''));

// Numbers that are never money.
const KEEP_NUMBERS = new Set([
    'month', 'year', 'payableDays', 'totalDaysInWindow', '__v',
    'page', 'pages', 'limit', 'totalPages', 'count', 'minutes', 'days', 'graceMinutes',
    'generated', 'created', 'updated', 'skipped', 'failed', 'processed',
]);
// Subtrees that only hold day counts.
const KEEP_SUBTREES = new Set(['buckets']);

// Anywhere in any answer: these keys are pay. `salary` only when it is a
// number or an object, never the dashboard's `salary: true` ("this card is
// visible").
const PAY_VALUE_KEYS = new Set([
    'salary', 'baseSalary', 'grossSalary', 'netSalary', 'totalSalary', 'approvedAmount',
    'monthlySalary', 'estimatedEarnings',
]);
const PAY_SUBTREE_KEYS = new Set(['salary', 'salaryComponents', 'salaryDistribution', 'breakdown']);

const BANK_SUBTREE_KEYS = new Set(['bankDetails']);
const BANK_VALUE_KEYS = new Set(['accountNumber', 'ifsc', 'ifscCode', 'nameAsPerBank']);

const ID_VALUE_KEYS = new Set(['panNo', 'aadhaarNo']);
const ID_PHOTO_KEYS = new Set(['panCardUrls', 'aadhaarCardUrls']);

// "₹25,000", "₹ 1,250.50", "Rs. 500", "Rs 500", "INR 500"
const MONEY_IN_TEXT = /(₹|\bRs\.?|\bINR)\s?-?[\d,]+(\.\d+)?/gi;
const maskMoneyText = (s) => s.replace(MONEY_IN_TEXT, `₹${MASK}`);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const filled = (v) => v !== null && v !== undefined && v !== '';

// Every number in a subtree, except the keep-list; money in text too.
function maskPaySubtree(value, key) {
    if (typeof value === 'number') return KEEP_NUMBERS.has(key) ? value : MASK;
    if (typeof value === 'string') return maskMoneyText(value);
    if (Array.isArray(value)) return value.map((v) => maskPaySubtree(v, key));
    if (isPlainObject(value)) {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = KEEP_SUBTREES.has(k) ? v : maskPaySubtree(v, k);
        }
        return out;
    }
    return value;
}

function maskStringsDeep(value) {
    if (typeof value === 'string') return value ? MASK : value;
    if (typeof value === 'number') return MASK;
    if (Array.isArray(value)) return value.map(maskStringsDeep);
    if (isPlainObject(value)) {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = maskStringsDeep(v);
        return out;
    }
    return value;
}

// `body` must already be plain JSON (see the middleware). `payRoute` turns on
// the whole-answer money rule.
function maskBody(body, groups, { payRoute = false } = {}) {
    if (!groups) return body;
    const walk = (value, key) => {
        if (Array.isArray(value)) return value.map((v) => walk(v, key));
        if (!isPlainObject(value)) {
            if (groups.pay && payRoute) {
                if (typeof value === 'number') return KEEP_NUMBERS.has(key) ? value : MASK;
                if (typeof value === 'string') return maskMoneyText(value);
            }
            return value;
        }
        const out = {};
        let photosHidden = false;
        for (const [k, v] of Object.entries(value)) {
            if (groups.pay) {
                if (PAY_SUBTREE_KEYS.has(k) && (isPlainObject(v) || Array.isArray(v))) { out[k] = maskPaySubtree(v, k); continue; }
                if (PAY_VALUE_KEYS.has(k) && typeof v === 'number') { out[k] = MASK; continue; }
                if (payRoute && KEEP_SUBTREES.has(k)) { out[k] = v; continue; }
            }
            if (groups.bank) {
                if (BANK_SUBTREE_KEYS.has(k) && isPlainObject(v)) { out[k] = maskStringsDeep(v); continue; }
                if (BANK_VALUE_KEYS.has(k) && filled(v) && typeof v !== 'object') { out[k] = MASK; continue; }
            }
            if (groups.ids) {
                if (ID_VALUE_KEYS.has(k) && filled(v) && typeof v !== 'object') { out[k] = MASK; continue; }
                if (ID_PHOTO_KEYS.has(k) && Array.isArray(v)) {
                    if (v.length) photosHidden = true;
                    out[k] = [];
                    continue;
                }
            }
            out[k] = walk(v, k);
        }
        if (photosHidden) out.idPhotosHidden = true;
        return out;
    };
    return walk(body, null);
}

// Fields a sub-admin may not write while the group is hidden. Applied to the
// employee create/update body (top-level and dotted keys).
function stripHiddenWrites(body, groups) {
    const removed = [];
    if (!groups || !body || typeof body !== 'object') return removed;
    const roots = new Set();
    if (groups.pay) ['salary', 'salaryComponents'].forEach((k) => roots.add(k));
    if (groups.bank) roots.add('bankDetails');
    if (groups.ids) ['panNo', 'aadhaarNo', 'panCardUrls', 'aadhaarCardUrls'].forEach((k) => roots.add(k));
    for (const key of Object.keys(body)) {
        if (roots.has(key.split('.')[0])) {
            delete body[key];
            removed.push(key);
        }
    }
    return removed;
}

// A value the website got as MASK and sent back unchanged. Used where a field
// is not in the strip list but could still echo a mask (it must never be
// written to the database as data).
const isMasked = (v) => typeof v === 'string' && v.includes('*');

module.exports = {
    MASK,
    hiddenGroups,
    sanitizeHideConfidential,
    isPayRoute,
    maskBody,
    stripHiddenWrites,
    isMasked,
};
