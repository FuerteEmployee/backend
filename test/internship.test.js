// node test/internship.test.js
const assert = require('assert');
const i = require('../src/utils/internship');
let n = 0; const t = (name, fn) => { fn(); n++; };

t('unpaid = intern with no stipend', () => {
    assert.strictEqual(i.isUnpaidIntern({ isIntern: true, salary: 0 }), true);
    assert.strictEqual(i.isUnpaidIntern({ isIntern: true }), true);
    assert.strictEqual(i.isUnpaidIntern({ isIntern: true, salary: 5000 }), false);
    assert.strictEqual(i.isUnpaidIntern({ isIntern: false, salary: 0 }), false);
    assert.strictEqual(i.isUnpaidIntern({ salary: 0 }), false);
});

t('state counts whole IST days to the last day', () => {
    const u = { isIntern: true, internshipEndDate: '2027-03-15', salary: 0 };
    assert.deepStrictEqual(i.internshipState(u, '2027-03-15'), { endKey: '2027-03-15', daysLeft: 0, ended: false, endingSoon: true, unpaid: true });
    assert.strictEqual(i.internshipState(u, '2027-03-16').ended, true);
    assert.strictEqual(i.internshipState(u, '2027-03-01').endingSoon, true);
    assert.strictEqual(i.internshipState(u, '2027-02-28').endingSoon, false);
    assert.strictEqual(i.internshipState(u, '2026-12-21').daysLeft, 84);
    assert.strictEqual(i.internshipState({ isIntern: false }, '2027-01-01'), null);
});

t('form fields: intern needs a valid last day, not before joining', () => {
    assert.deepStrictEqual(i.readInternshipFields({}, null, '2026-12-01'), { set: {} });
    assert.deepStrictEqual(i.readInternshipFields({ isIntern: true, internshipEndDate: '2027-05-31' }, null, '2026-12-01'), { set: { isIntern: true, internshipEndDate: '2027-05-31' } });
    assert.ok(i.readInternshipFields({ isIntern: true }, null, '2026-12-01').error);
    assert.ok(i.readInternshipFields({ isIntern: true, internshipEndDate: '2027-02-30' }, null, null).error);
    assert.ok(i.readInternshipFields({ isIntern: true, internshipEndDate: '2026-11-30' }, null, '2026-12-01').error);
    assert.ok(i.readInternshipFields({ isIntern: true, internshipEndDate: '2031-01-01' }, null, '2026-12-01').error);
    assert.ok(i.readInternshipFields({ isIntern: 'yes', internshipEndDate: '2027-01-01' }, null, null).error);
    assert.deepStrictEqual(i.readInternshipFields({ isIntern: 'true', internshipEndDate: '2027-01-01' }, null, null).set, { isIntern: true, internshipEndDate: '2027-01-01' });
});

t('turning intern off clears the date; an edit sending only the date keeps intern', () => {
    assert.deepStrictEqual(i.readInternshipFields({ isIntern: false, internshipEndDate: '2027-01-01' }, null, null).set, { isIntern: false, internshipEndDate: null });
    assert.deepStrictEqual(i.readInternshipFields({ internshipEndDate: '2027-06-30' }, { isIntern: true, internshipEndDate: '2027-03-15' }, '2026-12-01').set, { isIntern: true, internshipEndDate: '2027-06-30' });
    assert.deepStrictEqual(i.readInternshipFields({ internshipEndDate: '2027-06-30' }, { isIntern: false }, null).set, { isIntern: false, internshipEndDate: null });
});

console.log(`internship: ${n}/${n} passed`);
