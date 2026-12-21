// node test/confidential.test.js
const assert = require('assert');
const c = require('../src/utils/confidential');
let n = 0;
const t = (name, fn) => { fn(); n++; };
const M = c.MASK;
const sub = (h) => ({ role: 'subadmin', hideConfidential: h });

t('only sub-admins with a group on are masked', () => {
    assert.strictEqual(c.hiddenGroups({ role: 'admin', hideConfidential: { pay: true } }), null);
    assert.strictEqual(c.hiddenGroups({ role: 'employee', hideConfidential: { pay: true } }), null);
    assert.strictEqual(c.hiddenGroups(sub({})), null);
    assert.strictEqual(c.hiddenGroups(sub({ pay: 'true' })), null);
    assert.deepStrictEqual(c.hiddenGroups(sub({ bank: true })), { pay: false, bank: true, ids: false });
});

t('sanitize keeps three real booleans', () => {
    assert.deepStrictEqual(c.sanitizeHideConfidential({ pay: true, bank: 1, ids: 'yes', x: true }), { pay: true, bank: false, ids: false });
    assert.strictEqual(c.sanitizeHideConfidential([]), null);
    assert.strictEqual(c.sanitizeHideConfidential(undefined), undefined);
});

const employee = {
    _id: 'e1', name: 'Asha', salary: 25000, phone: '9000000000',
    salaryComponents: { basic: { enabled: true, amount: 12000, percentage: 50, type: 'fixed' } },
    bankDetails: { accountNumber: '1234567890', ifsc: 'SBIN0001', bankName: 'SBI', nameAsPerBank: '' },
    panNo: 'ABCDE1234F', aadhaarNo: '', panCardUrls: ['https://x/pan.jpg'], aadhaarCardUrls: [],
    weeklyHolidays: ['Sunday'],
};

t('pay hides salary and components, leaves the rest', () => {
    const out = c.maskBody([employee], { pay: true, bank: false, ids: false })[0];
    assert.strictEqual(out.salary, M);
    assert.strictEqual(out.salaryComponents.basic.amount, M);
    assert.strictEqual(out.salaryComponents.basic.percentage, M);
    assert.strictEqual(out.salaryComponents.basic.enabled, true);
    assert.strictEqual(out.bankDetails.accountNumber, '1234567890');
    assert.strictEqual(out.panNo, 'ABCDE1234F');
    assert.strictEqual(out.name, 'Asha');
});

t('bank hides every filled bank field, keeps empty ones empty', () => {
    const out = c.maskBody(employee, { pay: false, bank: true, ids: false });
    assert.deepStrictEqual(out.bankDetails, { accountNumber: M, ifsc: M, bankName: M, nameAsPerBank: '' });
    assert.strictEqual(out.salary, 25000);
});

t('ids hides numbers and drops photos with a flag', () => {
    const out = c.maskBody(employee, { pay: false, bank: false, ids: true });
    assert.strictEqual(out.panNo, M);
    assert.strictEqual(out.aadhaarNo, '');
    assert.deepStrictEqual(out.panCardUrls, []);
    assert.strictEqual(out.idPhotosHidden, true);
});

t('dashboard: salary visibility flag stays, totals hidden', () => {
    const out = c.maskBody({ visible: { salary: true }, totalSalary: 90000, payslipCount: 4, salaryDistribution: [{ name: 'Dev', value: 50000 }] }, { pay: true });
    assert.strictEqual(out.visible.salary, true);
    assert.strictEqual(out.totalSalary, M);
    assert.strictEqual(out.payslipCount, 4);
    assert.deepStrictEqual(out.salaryDistribution, [{ name: 'Dev', value: M }]);
});

t('pay route: every number is money except counts and periods', () => {
    const row = { month: 12, year: 2026, payableDays: 17.5, totalDaysInWindow: 31, baseSalary: 25000, bonus: 0, deductions: 500,
        buckets: { present: 15, absent: 2 }, breakdown: { earnings: [{ name: 'Basic', amount: 12000, included: true }] },
        remarks: 'Advance ₹5,000 deducted; Rs. 200 fine', status: 'pending', employeeId: { name: 'Asha' } };
    const out = c.maskBody({ success: true, data: [row], count: 1 }, { pay: true }, { payRoute: true });
    const r = out.data[0];
    assert.strictEqual(out.count, 1);
    assert.strictEqual(r.month, 12); assert.strictEqual(r.year, 2026);
    assert.strictEqual(r.payableDays, 17.5); assert.strictEqual(r.totalDaysInWindow, 31);
    assert.deepStrictEqual(r.buckets, { present: 15, absent: 2 });
    assert.strictEqual(r.baseSalary, M); assert.strictEqual(r.bonus, M); assert.strictEqual(r.deductions, M);
    assert.strictEqual(r.breakdown.earnings[0].amount, M);
    assert.strictEqual(r.breakdown.earnings[0].name, 'Basic');
    assert.ok(!/\d/.test(r.remarks), r.remarks);
    assert.strictEqual(r.status, 'pending');
});

t('money in text is masked only on pay routes', () => {
    const body = { reason: 'Need ₹5000' };
    assert.strictEqual(c.maskBody(body, { pay: true }).reason, 'Need ₹5000');
    assert.ok(!/5000/.test(c.maskBody(body, { pay: true }, { payRoute: true }).reason));
});

t('route list', () => {
    assert.ok(c.isPayRoute('/api/salary/report?month=1'));
    assert.ok(c.isPayRoute('/api/advance-salary'));
    assert.ok(c.isPayRoute('/api/tracking/gps-penalties?month=1'));
    assert.ok(!c.isPayRoute('/api/salaryx'));
    assert.ok(!c.isPayRoute('/api/tracking/latest'));
});

t('writes of hidden groups are dropped, others kept', () => {
    const body = { name: 'A', salary: M, 'salaryComponents.basic.amount': 1, bankDetails: { ifsc: M }, 'bankDetails.ifsc': 'x', panNo: M, phone: '1' };
    c.stripHiddenWrites(body, { pay: true, bank: true, ids: false });
    assert.deepStrictEqual(Object.keys(body).sort(), ['name', 'panNo', 'phone']);
    const b2 = { salary: 1 };
    c.stripHiddenWrites(b2, null);
    assert.strictEqual(b2.salary, 1);
});

console.log(`confidential: ${n}/${n} passed`);
