// Interns: people on a fixed-length placement (3 months, 6 months...), paid a
// stipend or nothing at all. Owner's rules (2026-12-21):
//   - they count toward the plan's employee seats like anyone else;
//   - some get a stipend, some do not: the stipend is the ordinary salary
//     field, and an intern on Rs 0 is UNPAID, so payroll makes no Rs 0 row
//     for them every month;
//   - when the internship ends the admin is TOLD (dashboard, employee list and
//     page); the account is not switched off by itself.
// Pure: no database, no clock of its own (today's IST date key is passed in).

const DAY_MS = 24 * 3600 * 1000;
// Dashboard warns this many days before the last day.
const ENDING_SOON_DAYS = 14;
// Longest internship accepted, counted from the joining date.
const MAX_INTERNSHIP_DAYS = 3 * 366;

const isDateKey = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
    && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

const keyToMs = (k) => Date.parse(`${k}T00:00:00Z`);
const daysBetween = (fromKey, toKey) => Math.round((keyToMs(toKey) - keyToMs(fromKey)) / DAY_MS);

const isIntern = (user) => user?.isIntern === true;
// An intern with no stipend: payroll leaves them out.
const isUnpaidIntern = (user) => isIntern(user) && !(Number(user?.salary) > 0);

// Where an intern stands today. `endKey` is the LAST day of the internship.
function internshipState(user, todayKey) {
    if (!isIntern(user)) return null;
    const endKey = isDateKey(user.internshipEndDate) ? user.internshipEndDate : null;
    if (!endKey) return { endKey: null, daysLeft: null, ended: false, endingSoon: false, unpaid: isUnpaidIntern(user) };
    const daysLeft = daysBetween(todayKey, endKey);
    return {
        endKey,
        daysLeft,
        ended: daysLeft < 0,
        endingSoon: daysLeft >= 0 && daysLeft <= ENDING_SOON_DAYS,
        unpaid: isUnpaidIntern(user),
    };
}

// The two fields as the employee form sends them. Returns { set, error }:
// `set` holds what to store. `current` is the stored employee (for an edit
// that sends only one of the fields) and `joiningKey` the joining date the
// record will have.
function readInternshipFields(body, current, joiningKey) {
    const set = {};
    const has = (k) => body && Object.prototype.hasOwnProperty.call(body, k);
    if (!has('isIntern') && !has('internshipEndDate')) return { set };

    let intern = current?.isIntern === true;
    if (has('isIntern')) {
        const v = body.isIntern;
        if (v === true || v === 'true') intern = true;
        else if (v === false || v === 'false' || v === null || v === '') intern = false;
        else return { error: 'Choose whether this person is an intern.' };
    }
    if (!intern) {
        set.isIntern = false;
        set.internshipEndDate = null;
        return { set };
    }
    const end = has('internshipEndDate') ? body.internshipEndDate : current?.internshipEndDate;
    if (!isDateKey(end)) return { error: 'Enter the last day of the internship.' };
    if (joiningKey && isDateKey(joiningKey)) {
        if (end < joiningKey) return { error: 'The internship cannot end before the joining date.' };
        if (daysBetween(joiningKey, end) > MAX_INTERNSHIP_DAYS) return { error: 'An internship can be at most 3 years long.' };
    }
    set.isIntern = true;
    set.internshipEndDate = end;
    return { set };
}

module.exports = {
    ENDING_SOON_DAYS,
    isDateKey,
    isIntern,
    isUnpaidIntern,
    internshipState,
    readInternshipFields,
};
