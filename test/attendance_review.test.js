// ─────────────────────────────────────────────────────────────────────────────
// Attendance, timezone & geofence review tests
//
// Plain Node 20, no framework.  Run with:
//   TZ=UTC          node test/attendance_review.test.js
//   TZ=Asia/Kolkata node test/attendance_review.test.js
//   TZ=America/New_York node test/attendance_review.test.js
//
// All assertions must PASS in all three — the point of the IST fix is that the
// host timezone no longer matters.
//
// Dependencies: none beyond what the backend already has.
// ─────────────────────────────────────────────────────────────────────────────

const assert = require('node:assert/strict');

// ── Utility: isolate the modules that don't need Mongoose ────────────────────
// shiftTimeOnDate, gradeDay, etc. are pure functions that take plain objects.
// We can require them directly without a running database.

const {
    shiftTimeOnDate,
    gradeDay,
    allSessions,
    isDayOpen,
    computeWorkedMs,
    computeSessionWorkMs,
    computeSessionGrossMs,
    syncRootPunchOut,
    requiredWorkMs,
    DAY_MS,
} = require('../src/utils/shift_status');

const {
    istTimeOnDate,
    istMinutesOfDay,
    istSecondsOfMinute,
    istHHMM,
    istDateKey,
    istStartOfDay,
    isLatePunchIn,
} = require('../src/utils/attendance_helpers');

const {
    evaluateExit,
    GEOFENCE_CONFIRMATIONS,
    MIN_CONFIRMATION_SPAN_MS,
    GEOFENCE_UNAMBIGUOUS_FACTOR,
    GEOFENCE_PENDING_STALE_MS,
    MIN_FIXES,
    MIN_SPAN_MS,
    MIN_DISTINCT,
    GRACE_MS,
    MAX_FIX_AGE_MS,
    WINDOW_MS,
} = require('../src/utils/geofence_window');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`  PASS  ${name}`);
    } catch (e) {
        failed++;
        console.error(`  FAIL  ${name}`);
        console.error(`    ${e.message}`);
    }
}

function section(label) {
    console.log(`\n-- ${label} --`);
}

// ═════════════════════════════════════════════════════════════════════════════
//  §1  shiftTimeOnDate / istTimeOnDate — timezone invariance
// ═════════════════════════════════════════════════════════════════════════════

section('shiftTimeOnDate / istTimeOnDate — timezone invariance');

// A reference date well inside an IST day: 2026-09-10 12:00 IST = 06:30 UTC
const REF_IST_NOON = new Date(Date.UTC(2026, 8, 10, 6, 30, 0)); // 2026-09-10 12:00 IST

test('"7:45" on 2026-09-10 -> 2026-09-10 07:45 IST regardless of TZ', () => {
    const ms = shiftTimeOnDate('7:45', REF_IST_NOON);
    const expected = Date.UTC(2026, 8, 10, 2, 15, 0); // 07:45 IST = 02:15 UTC
    assert.equal(ms, expected, `got ${new Date(ms).toISOString()}, expected ${new Date(expected).toISOString()}`);
});

test('"00:00" on 2026-09-10 -> IST midnight (2026-09-09 18:30 UTC)', () => {
    const ms = shiftTimeOnDate('00:00', REF_IST_NOON);
    const expected = Date.UTC(2026, 8, 9, 18, 30, 0); // 00:00 IST = previous day 18:30 UTC
    assert.equal(ms, expected);
});

test('"23:59" on 2026-09-10 -> 2026-09-10 23:59 IST', () => {
    const ms = shiftTimeOnDate('23:59', REF_IST_NOON);
    const expected = Date.UTC(2026, 8, 10, 18, 29, 0); // 23:59 IST = 18:29 UTC
    assert.equal(ms, expected);
});

test('istTimeOnDate agrees with shiftTimeOnDate (returns Date, not ms)', () => {
    const ms = shiftTimeOnDate('7:45', REF_IST_NOON);
    const dt = istTimeOnDate('7:45', REF_IST_NOON);
    assert.equal(dt.getTime(), ms);
});

test('istTimeOnDate with extra minutes adds correctly', () => {
    const dt = istTimeOnDate('7:45', REF_IST_NOON, 15);
    const expected = Date.UTC(2026, 8, 10, 2, 30, 0); // 08:00 IST = 02:30 UTC
    assert.equal(dt.getTime(), expected);
});

// Near-boundary reference: 2026-09-10 18:45 UTC = 2026-09-11 00:15 IST
const REF_NEAR_BOUNDARY = new Date(Date.UTC(2026, 8, 10, 18, 45, 0));

test('"7:45" near IST day boundary -> resolves on the IST day (Sep 11)', () => {
    const ms = shiftTimeOnDate('7:45', REF_NEAR_BOUNDARY);
    const expected = Date.UTC(2026, 8, 11, 2, 15, 0);
    assert.equal(ms, expected, `got ${new Date(ms).toISOString()}, expected ${new Date(expected).toISOString()}`);
});

test('"00:00" near IST day boundary -> IST midnight of Sep 11', () => {
    const ms = shiftTimeOnDate('00:00', REF_NEAR_BOUNDARY);
    const expected = Date.UTC(2026, 8, 10, 18, 30, 0); // Sep 11 00:00 IST = Sep 10 18:30 UTC
    assert.equal(ms, expected);
});

// ── Overnight shifts ────────────────────────────────────────────────────────

section('Overnight shifts');

test('overnight shift end < start detected correctly by shiftWindow', () => {
    const ref = REF_IST_NOON;
    const startMs = shiftTimeOnDate('22:00', ref);
    let endMs = shiftTimeOnDate('06:00', ref);
    assert.ok(endMs < startMs, 'end < start for overnight shift');
    endMs += DAY_MS;
    assert.ok(endMs > startMs, 'after +24h, end > start');
    assert.equal(endMs - startMs, 8 * 60 * 60 * 1000, '22:00-06:00 = 8 hours');
});

// ═════════════════════════════════════════════════════════════════════════════
//  §2  istDateKey / istStartOfDay / istMinutesOfDay
// ═════════════════════════════════════════════════════════════════════════════

section('IST date utilities');

test('istDateKey at 18:45 UTC (00:15 IST next day) -> next day key', () => {
    const d = new Date(Date.UTC(2026, 8, 10, 18, 45, 0));
    assert.equal(istDateKey(d), '2026-09-11');
});

test('istDateKey at 18:29 UTC (23:59 IST same day) -> same day key', () => {
    const d = new Date(Date.UTC(2026, 8, 10, 18, 29, 0));
    assert.equal(istDateKey(d), '2026-09-10');
});

test('istStartOfDay for Sep 10 IST noon -> Sep 9 18:30 UTC', () => {
    const d = istStartOfDay(REF_IST_NOON);
    assert.equal(d.getTime(), Date.UTC(2026, 8, 9, 18, 30, 0));
});

test('istMinutesOfDay at IST midnight = 0', () => {
    const istMidnight = new Date(Date.UTC(2026, 8, 9, 18, 30, 0));
    assert.equal(istMinutesOfDay(istMidnight), 0);
});

test('istMinutesOfDay at 07:45 IST = 465', () => {
    const d = new Date(Date.UTC(2026, 8, 10, 2, 15, 0)); // 07:45 IST
    assert.equal(istMinutesOfDay(d), 465);
});

test('istHHMM at 07:45 IST = "07:45"', () => {
    const d = new Date(Date.UTC(2026, 8, 10, 2, 15, 0));
    assert.equal(istHHMM(d), '07:45');
});

// ═════════════════════════════════════════════════════════════════════════════
//  §3  gradeDay
// ═════════════════════════════════════════════════════════════════════════════

section('gradeDay');

const SHIFT_9_18 = { startTime: '9:00', endTime: '18:00' };
const SETTINGS = { attendance: { minLunch: 30, lateGrace: 15 } };

function mkAttendance(punchIn, punchOut) {
    return {
        date: new Date(Date.UTC(2026, 8, 9, 18, 30, 0)), // IST midnight Sep 10
        punchIn: punchIn ? new Date(punchIn) : null,
        punchOut: punchOut ? new Date(punchOut) : null,
        shifts: [],
    };
}

test('open day -> null (not graded)', () => {
    const att = mkAttendance(Date.UTC(2026, 8, 10, 3, 30), null); // 09:00 IST
    assert.equal(gradeDay(att, SHIFT_9_18, SETTINGS), null);
});

test('no punch at all, closed -> absent', () => {
    const att = mkAttendance(null, null);
    att.punchOut = new Date(); // force closed
    assert.equal(gradeDay(att, SHIFT_9_18, SETTINGS), 'absent');
});

test('punch-in + zero worked time -> needs_review (not absent)', () => {
    const t = Date.UTC(2026, 8, 10, 3, 30);
    const att = mkAttendance(t, t);
    const grade = gradeDay(att, SHIFT_9_18, SETTINGS);
    assert.equal(grade, 'needs_review', `expected needs_review, got ${grade}`);
});

test('full shift -> present', () => {
    const pIn = Date.UTC(2026, 8, 10, 3, 30);  // 09:00 IST
    const pOut = Date.UTC(2026, 8, 10, 12, 30); // 18:00 IST
    const att = mkAttendance(pIn, pOut);
    assert.equal(gradeDay(att, SHIFT_9_18, SETTINGS), 'present');
});

// Ayush, 12 Oct 2026: 09:00-18:00, lunch from punches, 5 + 5 min grace. In at
// 09:04, lunch 12:30-12:55, out at 18:44 = 8h30m counted. Without a stated
// full day the bar was the whole span less grace (8h50m), so any real break
// made the day a half day.
{
    const AYUSH = { startTime: '09:00', endTime: '18:00', halfDayLatePunchInMin: 5, halfDayEarlyPunchOutMin: 5, lunch: { mode: 'from_punches', maxMins: 160 } };
    const ist = (h, m) => new Date(Date.UTC(2026, 8, 10, h - 5, m - 30));
    const day = (inH, inM, outH, outM, lunch) => ({
        ...mkAttendance(ist(inH, inM), ist(outH, outM)),
        lunchInTime: lunch ? ist(...lunch[0]) : null,
        lunchOutTime: lunch ? ist(...lunch[1]) : null,
    });
    test('full day hours: no setting keeps the old bar (8h50m)', () => {
        assert.equal(requiredWorkMs(AYUSH, SETTINGS, ist(9, 0)), (9 * 60 - 10) * 60000);
        assert.equal(gradeDay(day(9, 4, 18, 44, [[12, 30], [12, 55]]), AYUSH, SETTINGS), 'half-day');
    });
    test('full day hours: 8h set -> bar 7h50m, 12 Oct is a full day', () => {
        const s = { ...AYUSH, fullDayMins: 480 };
        assert.equal(requiredWorkMs(s, SETTINGS, ist(9, 0)), (8 * 60 - 10) * 60000);
        assert.equal(gradeDay(day(9, 4, 18, 44, [[12, 30], [12, 55]]), s, SETTINGS), 'present');
        assert.equal(gradeDay(day(9, 16, 17, 30, null), s, SETTINGS), 'present');     // 13 Oct, 8h14m
        assert.equal(gradeDay(day(9, 0, 16, 45, null), s, SETTINGS), 'half-day');    // 7h45m
        assert.equal(gradeDay(day(9, 5, 17, 25, [[13, 0], [13, 30]]), s, SETTINGS), 'present');  // 7h50m exactly
        assert.equal(gradeDay(day(9, 5, 17, 24, [[13, 0], [13, 30]]), s, SETTINGS), 'half-day'); // 7h49m
    });
}

test('short day -> half-day', () => {
    const pIn = Date.UTC(2026, 8, 10, 3, 30);
    const pOut = Date.UTC(2026, 8, 10, 7, 30); // 13:00 IST
    const att = mkAttendance(pIn, pOut);
    assert.equal(gradeDay(att, SHIFT_9_18, SETTINGS), 'half-day');
});

test('no shift -> needs_review', () => {
    const pIn = Date.UTC(2026, 8, 10, 3, 30);
    const pOut = Date.UTC(2026, 8, 10, 12, 30);
    const att = mkAttendance(pIn, pOut);
    assert.equal(gradeDay(att, null, SETTINGS), 'needs_review');
});

// ═════════════════════════════════════════════════════════════════════════════
//  §3b  Work performed entirely outside the shift window
//
//  Regression cover for a real 2026-09-16 row: punch-in 18:31 against an
//  09:30-18:30 shift, auto-closed 19:23:08.  The end clamp pulled punch-out
//  back to 18:30 while punch-in stayed at 18:31, so the subtraction went
//  negative, floored to zero, and 52 real minutes were stored as a plain
//  half-day with nothing to show the time had ever existed.
// ═════════════════════════════════════════════════════════════════════════════

section('post-shift session (clamp to zero)');

const SHIFT_0930_1830 = { startTime: '09:30', endTime: '18:30' };

// IST midnight on 16 Sep 2026, and the two real punch instants of that row.
const SEP16_IST_MIDNIGHT = Date.UTC(2026, 8, 15, 18, 30, 0);
const TIRTH_IN = Date.UTC(2026, 8, 16, 13, 1, 0);    // 18:31:00 IST
const TIRTH_OUT = Date.UTC(2026, 8, 16, 13, 53, 8);  // 19:23:08 IST

function mkPostShiftDay() {
    const session = { punchIn: new Date(TIRTH_IN), punchOut: new Date(TIRTH_OUT) };
    return {
        date: new Date(SEP16_IST_MIDNIGHT),
        punchIn: new Date(TIRTH_IN),
        punchOut: new Date(TIRTH_OUT),
        shifts: [session],
    };
}

test('clamped session credits zero (the clamp still applies)', () => {
    const att = mkPostShiftDay();
    const ms = computeSessionWorkMs(att.shifts[0], att, SHIFT_0930_1830);
    assert.equal(ms, 0, `expected 0 credited, got ${ms}`);
});

test('gross keeps the 52 minutes the clamp discards', () => {
    const att = mkPostShiftDay();
    const gross = computeSessionGrossMs(att.shifts[0]);
    assert.equal(gross, TIRTH_OUT - TIRTH_IN);
    assert.equal(gross, 3128000); // 52 min 8 s
});

test('post-shift-only day grades needs_review, never half-day or absent', () => {
    const att = mkPostShiftDay();
    const grade = gradeDay(att, SHIFT_0930_1830, SETTINGS);
    assert.equal(grade, 'needs_review', `expected needs_review, got ${grade}`);
});

test('a normal in-shift day is unaffected by the gross field', () => {
    // Guards against "fixing" the clamp by removing it: a full 09:30-18:30 day
    // must still grade present and still credit the clamped figure.
    const pIn = Date.UTC(2026, 8, 16, 4, 0);   // 09:30 IST
    const pOut = Date.UTC(2026, 8, 16, 13, 0); // 18:30 IST
    const att = {
        date: new Date(SEP16_IST_MIDNIGHT),
        punchIn: new Date(pIn),
        punchOut: new Date(pOut),
        shifts: [{ punchIn: new Date(pIn), punchOut: new Date(pOut) }],
    };
    assert.equal(computeSessionWorkMs(att.shifts[0], att, SHIFT_0930_1830), pOut - pIn);
    assert.equal(computeSessionGrossMs(att.shifts[0]), pOut - pIn);
    assert.equal(gradeDay(att, SHIFT_0930_1830, SETTINGS), 'present');
});

// ═════════════════════════════════════════════════════════════════════════════
//  §3c  syncRootPunchOut
//
//  The root punchOut is what the nightly close job, the on-duty stat and the
//  punch-in guard read to decide whether a day is finished.  Punch-in clears it
//  for every new session, so a close that does not put it back leaves the day
//  permanently open.  The rule it replaces keyed on session index 0.
// ═════════════════════════════════════════════════════════════════════════════

section('syncRootPunchOut');

// An IST wall-clock time on 16 Sep 2026, as a UTC instant. Written as plain
// arithmetic off IST midnight rather than hour/minute subtraction, because the
// 5:30 offset borrows across the hour and the obvious version gets it wrong.
const T = (h, m) => Date.UTC(2026, 8, 16, 0, 0, 0) + (h * 60 + m - 330) * 60 * 1000;

function mkMultiSession(sessions) {
    return {
        date: new Date(SEP16_IST_MIDNIGHT),
        punchIn: new Date(sessions[0].punchIn),
        punchOut: null, // punch-in cleared it when the latest session opened
        shifts: sessions,
    };
}

test('mirrors from a closed session that is NOT index 0', () => {
    const att = mkMultiSession([
        { punchIn: new Date(T(10, 0)), punchOut: new Date(T(14, 41)) },
        { punchIn: new Date(T(18, 14)), punchOut: new Date(T(18, 58)) },
    ]);
    syncRootPunchOut(att);
    assert.equal(att.punchOut.getTime(), T(18, 58), 'root should follow the final session');
});

test('uses timestamps, not array order', () => {
    // shifts[] is not stored chronologically — a real row carried 15:30
    // sessions ahead of 11:37 ones. Index-based logic picks the wrong session.
    const att = mkMultiSession([
        { punchIn: new Date(T(15, 0)), punchOut: new Date(T(18, 0)) },
        { punchIn: new Date(T(10, 0)), punchOut: new Date(T(12, 0)) },
        { punchIn: new Date(T(12, 30)), punchOut: new Date(T(14, 0)) },
    ]);
    syncRootPunchOut(att);
    assert.equal(att.punchOut.getTime(), T(18, 0), 'latest punchOut wins regardless of position');
});

test('carries the closing location across with the time', () => {
    const att = mkMultiSession([
        { punchIn: new Date(T(10, 0)), punchOut: new Date(T(12, 0)), punchOutDistance: 12 },
        {
            punchIn: new Date(T(14, 0)),
            punchOut: new Date(T(18, 58)),
            punchOutDistance: 689,
            punchOutLocation: '22.29641, 70.79854',
            punchOutCoordinates: { lat: 22.296411, lng: 70.7985376 },
        },
    ]);
    syncRootPunchOut(att);
    assert.equal(att.punchOutDistance, 689);
    assert.equal(att.punchOutLocation, '22.29641, 70.79854');
    assert.equal(att.punchOutCoordinates.lat, 22.296411);
});

test('leaves the root alone while a session is still open', () => {
    const att = mkMultiSession([
        { punchIn: new Date(T(10, 0)), punchOut: new Date(T(12, 0)) },
        { punchIn: new Date(T(15, 0)), punchOut: null },
    ]);
    syncRootPunchOut(att);
    assert.equal(att.punchOut, null, 'an open day must not read as finished');
});

test('no shifts[] is a no-op (the root IS the session)', () => {
    const att = {
        date: new Date(SEP16_IST_MIDNIGHT),
        punchIn: new Date(T(10, 0)),
        punchOut: new Date(T(18, 0)),
        shifts: [],
    };
    syncRootPunchOut(att);
    assert.equal(att.punchOut.getTime(), T(18, 0), 'must not disturb a legacy single-session row');
});

// ═════════════════════════════════════════════════════════════════════════════
//  §4  isLatePunchIn
// ═════════════════════════════════════════════════════════════════════════════

// The half-day late-arrival cutoff, as the live punch path computes it.
//
// This is the rule that decides whether arriving very late costs half a day's
// pay, and for a long time it silently never fired: the punch-in handler built
// the cutoff with `setHours`, which resolves in the HOST timezone, and
// production runs on a UTC box. A 09:30 shift produced a 15:00 IST cutoff, so
// 87 of 303 rows on tenants that had configured the rule were stored `present`
// when they should have been `half-day` — one of them a 14:13 arrival.
section('half-day late-arrival cutoff');

test('the cutoff is IST, not host-local', () => {
    // 09:30 shift, half-day if more than 60 minutes late => 10:30 IST.
    const punchIn = new Date(Date.UTC(2026, 8, 17, 6, 0)); // 11:30 IST, two hours late
    const cutoff = istTimeOnDate('09:30', punchIn, 60);
    assert.equal(istHHMM(cutoff), '10:30');
    assert.ok(punchIn > cutoff, 'an 11:30 IST arrival must be past a 10:30 cutoff');
});

test('the old setHours form disagrees — which is the bug', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 17, 6, 0)); // 11:30 IST
    const legacy = new Date(punchIn);
    legacy.setHours(9, 30 + 60, 0, 0);
    // Under TZ=UTC this lands at 16:00 IST and the rule never fires. Under
    // TZ=Asia/Kolkata it happens to be right — which is exactly why the defect
    // was invisible in local testing and live in production.
    if (new Date().getTimezoneOffset() === 0) {
        assert.ok(punchIn < legacy, 'precondition: on a UTC host the legacy cutoff really is too late');
        assert.notEqual(istHHMM(legacy), istHHMM(istTimeOnDate('09:30', punchIn, 60)));
    }
});

test('an on-time arrival is still not half-day', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 17, 4, 5)); // 09:35 IST
    const cutoff = istTimeOnDate('09:30', punchIn, 60);
    assert.ok(punchIn < cutoff);
});

test('no rule configured means no cutoff to breach', () => {
    // halfDayLatePunchInMin unset — the caller guards on it, but the helper
    // must not invent a cutoff from a missing shift time either.
    assert.equal(istTimeOnDate(undefined, new Date(), 60), null);
});

section('isLatePunchIn');

const SHIFT_0745 = { startTime: '7:45' };
const SETTINGS_15 = { attendance: { lateGrace: 15 } };
// Cutoff = 07:45 + 15 = 08:00 IST = 02:30 UTC

test('punch at 07:59:59 IST -> NOT late', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 10, 2, 29, 59)); // 07:59:59 IST
    assert.equal(isLatePunchIn(punchIn, SHIFT_0745, SETTINGS_15), false);
});

test('punch at 08:00:00 IST -> NOT late (grace boundary is inclusive)', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 10, 2, 30, 0)); // 08:00:00 IST
    assert.equal(isLatePunchIn(punchIn, SHIFT_0745, SETTINGS_15), false);
});

// Seconds are ignored (owner, 2026-12-17): the app shows minutes only, so an
// arrival the employee sees as "08:00" must not be Late. Late starts at 08:01:00.
test('punch at 08:00:01 IST -> NOT late (seconds ignored)', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 10, 2, 30, 1)); // 08:00:01 IST
    assert.equal(isLatePunchIn(punchIn, SHIFT_0745, SETTINGS_15), false);
});

test('punch at 08:00:59 IST -> NOT late (still the 08:00 minute)', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 10, 2, 30, 59, 999)); // 08:00:59.999 IST
    assert.equal(isLatePunchIn(punchIn, SHIFT_0745, SETTINGS_15), false);
});

test('punch at 08:01:00 IST -> LATE', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 10, 2, 31, 0)); // 08:01:00 IST
    assert.equal(isLatePunchIn(punchIn, SHIFT_0745, SETTINGS_15), true);
});

test('Fuerte Morning 09:30 + 5 min: 09:35:46 on time, 09:36:00 late (shift grace)', () => {
    const MORNING = { startTime: '09:30', endTime: '18:30', halfDayLatePunchInMin: 5, halfDayEarlyPunchOutMin: 5 };
    const at = (h, m, s) => new Date(Date.UTC(2026, 11, 15, h - 5, m - 30, s)); // IST -> UTC
    assert.equal(isLatePunchIn(at(9, 35, 0), MORNING, SETTINGS_15), false);
    assert.equal(isLatePunchIn(at(9, 35, 46), MORNING, SETTINGS_15), false);
    assert.equal(isLatePunchIn(at(9, 36, 0), MORNING, SETTINGS_15), true);
});

test('half-day-late line also ignores seconds: 10:30:40 on the line, 10:31 over', () => {
    const { isHalfDayLateArrival } = require('../src/utils/attendance_helpers');
    const S = { startTime: '09:30', endTime: '18:30', halfDayLateAfterMin: 60 };
    const at = (h, m, s) => new Date(Date.UTC(2026, 11, 15, h - 5, m - 30, s));
    assert.equal(isHalfDayLateArrival(at(10, 30, 40), S), false);
    assert.equal(isHalfDayLateArrival(at(10, 31, 0), S), true);
});

test('company cut-off (no shift grace) ignores seconds: 09:35:30 not late, 09:36 late', () => {
    const { determineHalfDayStatus: grade } = require('../src/utils/attendance_helpers');
    const SET = { attendance: { halfDayRules: { method: 'timeBased', cutoffTime: '09:35' } } };
    const at = (h, m, s) => new Date(Date.UTC(2026, 11, 15, h - 5, m - 30, s));
    const day = (pin) => ({ punchIn: pin, punchOut: at(18, 30, 0), totalWorkMs: 8 * 3600e3, shift: null });
    assert.equal(grade(day(at(9, 35, 30)), SET).status, 'present');
    assert.equal(grade(day(at(9, 36, 0)), SET).status, 'half-day');
});

test('punch at 07:30 IST (early) -> NOT late', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 10, 2, 0, 0));
    assert.equal(isLatePunchIn(punchIn, SHIFT_0745, SETTINGS_15), false);
});

test('no shift -> NOT late (safe default)', () => {
    const punchIn = new Date(Date.UTC(2026, 8, 10, 10, 0, 0));
    assert.equal(isLatePunchIn(punchIn, null, SETTINGS_15), false);
});

// ═════════════════════════════════════════════════════════════════════════════
//  §5  Geofence evaluateExit — state machine
// ═════════════════════════════════════════════════════════════════════════════

section('Geofence evaluateExit');

const BRANCH = {
    _id: 'branch1',
    branchName: 'Office',
    latitude: 19.076,
    longitude: 72.8777,
    geoFenceEnabled: true,
    radius: 100,
};

const METRES_TO_DEG_LAT = 1 / 111111;

function makeFixesAtDistance(count, distanceM, { spanMs = 120000, accuracyM = 10, now } = {}) {
    const fixes = [];
    const startMs = now.getTime() - spanMs;
    const step = spanMs / (count - 1 || 1);
    const baseLat = BRANCH.latitude + (distanceM * METRES_TO_DEG_LAT);
    for (let i = 0; i < count; i++) {
        fixes.push({
            latitude: baseLat + (i * 20 * METRES_TO_DEG_LAT),
            longitude: BRANCH.longitude,
            accuracy: accuracyM,
            timestamp: new Date(startMs + i * step),
        });
    }
    return fixes;
}

function makeFixesInside(count, { spanMs = 120000, accuracyM = 10, now } = {}) {
    const fixes = [];
    const startMs = now.getTime() - spanMs;
    const step = spanMs / (count - 1 || 1);
    for (let i = 0; i < count; i++) {
        fixes.push({
            latitude: BRANCH.latitude + (i * 8 * METRES_TO_DEG_LAT),
            longitude: BRANCH.longitude + (i * 18 * METRES_TO_DEG_LAT),
            accuracy: accuracyM,
            timestamp: new Date(startMs + i * step),
        });
    }
    return fixes;
}

test('inside the fence -> decision=inside', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = makeFixesInside(6, { now, spanMs: 120000 });
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'inside');
    assert.equal(r.outside, false);
});

// 2026-10-01, OPPO CPH2495: readings alternating between the desk and 800 m-9 km away,
// each claiming ~10 m accuracy. Three far ones among the five newest put the medoid
// outside and closed a day at the desk. Mixed inside/outside evidence must abstain.
test('jumping phone: desk fixes interleaved with far phantoms -> abstained (mixed_positions)', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const at = (sAgo, northM, eastM = 0) => ({
        latitude: BRANCH.latitude + northM * METRES_TO_DEG_LAT,
        longitude: BRANCH.longitude + eastM * METRES_TO_DEG_LAT,
        accuracy: 12,
        timestamp: new Date(now.getTime() - sAgo * 1000),
    });
    const fixes = [at(300, 25), at(240, 30, 5), at(200, 9450), at(150, 28, 9), at(100, 935), at(60, 33, 2), at(30, 812, 40), at(0, 820, 60)];
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.outside, false);
    assert.equal(r.decision, 'abstained');
    assert.ok(['mixed_positions', 'implausible_jump'].includes(r.reason), r.reason);
});

test('all-outside readings that jump faster than travel -> abstained (implausible_jump)', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const at = (sAgo, northM) => ({ latitude: BRANCH.latitude + northM * METRES_TO_DEG_LAT, longitude: BRANCH.longitude, accuracy: 10, timestamp: new Date(now.getTime() - sAgo * 1000) });
    const fixes = [at(150, 600), at(120, 620), at(90, 9600), at(60, 640), at(30, 660), at(0, 680)];
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'abstained');
    assert.equal(r.reason, 'implausible_jump');
});

test('a real walk-out (all newest fixes outside, walking speed) still punches out', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const at = (sAgo, northM) => ({ latitude: BRANCH.latitude + northM * METRES_TO_DEG_LAT, longitude: BRANCH.longitude, accuracy: 8, timestamp: new Date(now.getTime() - sAgo * 1000) });
    // 30 m from the desk, then walking out at ~1.5 m/s, then driving at ~10 m/s
    const fixes = [at(600, 30), at(570, 32), at(300, 400), at(240, 490), at(180, 580), at(120, 1180), at(60, 1780), at(0, 2380)];
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'punched_out', `${r.reason}: ${r.narrative}`);
});

// ── Health check helpers (jobs/health_check.js) ───────────────────────────────
const health = require('../src/jobs/health_check');

test('health: phone mostly inside after an auto punch-out -> looks like a wrong exit', () => {
    const now = new Date();
    const at = (sAfter, northM, acc = 10) => ({ latitude: BRANCH.latitude + northM * METRES_TO_DEG_LAT, longitude: BRANCH.longitude, accuracy: acc, timestamp: new Date(now.getTime() + sAfter * 1000) });
    const s = health.insideAfterExit({ fixes: [at(30, 25), at(60, 820), at(90, 30), at(120, 28), at(150, 940)], branch: BRANCH, radiusM: 100 });
    assert.equal(s.trusted, 5);
    assert.equal(s.inside, 3);
    assert.equal(health.looksLikeWrongExit(s), true);
});

test('health: phone far away after an auto punch-out -> a real exit, not flagged', () => {
    const now = new Date();
    const at = (sAfter, northM) => ({ latitude: BRANCH.latitude + northM * METRES_TO_DEG_LAT, longitude: BRANCH.longitude, accuracy: 8, timestamp: new Date(now.getTime() + sAfter * 1000) });
    const s = health.insideAfterExit({ fixes: [at(30, 600), at(60, 900), at(90, 1300), at(120, 1800)], branch: BRANCH, radiusM: 100 });
    assert.equal(health.looksLikeWrongExit(s), false);
});

test('health: too few accurate readings after a punch-out -> not flagged', () => {
    const now = new Date();
    const at = (sAfter, northM, acc) => ({ latitude: BRANCH.latitude + northM * METRES_TO_DEG_LAT, longitude: BRANCH.longitude, accuracy: acc, timestamp: new Date(now.getTime() + sAfter * 1000) });
    const s = health.insideAfterExit({ fixes: [at(30, 20, 10), at(60, 25, 150), at(90, 22, 200)], branch: BRANCH, radiusM: 100 });
    assert.equal(health.looksLikeWrongExit(s), false);
});

test('health: gaps are counted only inside on-duty intervals', () => {
    const t0 = Date.UTC(2026, 9, 1, 4, 0, 0);
    const ts = [0, 5, 30, 35, 90, 95].map((m) => new Date(t0 + m * 60000)); // gaps of 25 and 55 min
    assert.equal(health.findGaps(ts, 15 * 60000).length, 2);
    assert.equal(health.findGaps(ts, 15 * 60000, [[t0, t0 + 40 * 60000]]).length, 1);
});

test('health: impossible jumps are counted, walking and driving are not', () => {
    const t0 = Date.now();
    const at = (s, northM) => ({ latitude: BRANCH.latitude + northM * METRES_TO_DEG_LAT, longitude: BRANCH.longitude, timestamp: new Date(t0 + s * 1000) });
    assert.equal(health.countJumps([at(0, 0), at(60, 90), at(120, 700), at(180, 1300)]), 0); // 1.5 and 10 m/s
    assert.equal(health.countJumps([at(0, 30), at(60, 9450), at(120, 30)]), 2); // there and back
});

test('health: expected refusals are not app errors; real failures are', () => {
    assert.equal(health.isRealError({ message: 'You punched in 11s ago. Wait at least 60s before punching out.', statusCode: 400 }), false);
    assert.equal(health.isRealError({ message: 'Already punched out today', statusCode: 400 }), false);
    assert.equal(health.isRealError({ message: 'Session expired', statusCode: 401 }), false);
    assert.equal(health.isRealError({ message: 'Network Error', statusCode: null }), true);
    assert.equal(health.isRealError({ message: 'Something went wrong on our side. Try again.', statusCode: 500 }), true);
    assert.equal(health.errorKey('punched in 11s ago'), health.errorKey('punched in 15s ago'));
});

test('outside but too few fixes -> abstained', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = makeFixesAtDistance(3, 500, { now, spanMs: 120000 });
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'abstained');
    assert.equal(r.reason, 'too_few_fixes');
});

test('marginal exit (under 3x threshold) -> outside=true', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = makeFixesAtDistance(6, 250, { now, spanMs: 150000 });
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.outside, true);
    assert.equal(r.decision, 'punched_out');
});

test('unambiguous exit (> 3x threshold) -> outside=true', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = makeFixesAtDistance(6, 900, { now, spanMs: 120000 });
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.outside, true);
    assert.equal(r.decision, 'punched_out');
});

test('within_buffer -> abstained (between radius and threshold)', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = [];
    const startMs = now.getTime() - 120000;
    for (let i = 0; i < 6; i++) {
        fixes.push({
            latitude: BRANCH.latitude + (130 * METRES_TO_DEG_LAT),
            longitude: BRANCH.longitude + (i * 16 * METRES_TO_DEG_LAT),
            accuracy: 10,
            timestamp: new Date(startMs + i * 20000),
        });
    }
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'abstained');
    assert.equal(r.reason, 'within_buffer');
});

test('grace period -> suppressed', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 10000); // only 10s ago
    const fixes = makeFixesAtDistance(6, 900, { now, spanMs: 120000 });
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'suppressed');
    assert.equal(r.reason, 'grace_period');
});

test('on lunch -> suppressed', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = makeFixesAtDistance(6, 900, { now, spanMs: 120000 });
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt, onLunch: true });
    assert.equal(r.decision, 'suppressed');
    assert.equal(r.reason, 'on_lunch');
});

test('repeated coordinates -> abstained', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = [];
    const startMs = now.getTime() - 120000;
    for (let i = 0; i < 6; i++) {
        fixes.push({
            latitude: BRANCH.latitude + 0.01, // far outside
            longitude: BRANCH.longitude,
            accuracy: 10,
            timestamp: new Date(startMs + i * 20000),
        });
    }
    const r = evaluateExit({ fixes, branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'abstained');
});

test('no fixes at all -> abstained (no_fixes)', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const r = evaluateExit({ fixes: [], branches: [BRANCH], now, punchInAt });
    assert.equal(r.decision, 'abstained');
    assert.equal(r.reason, 'no_fixes');
});

test('no branches -> suppressed (no_branch)', () => {
    const now = new Date();
    const punchInAt = new Date(now.getTime() - 3600000);
    const fixes = makeFixesAtDistance(6, 900, { now, spanMs: 120000 });
    const r = evaluateExit({ fixes, branches: [], now, punchInAt });
    assert.equal(r.decision, 'suppressed');
    assert.equal(r.reason, 'no_branch');
});

// ═════════════════════════════════════════════════════════════════════════════
//  Feature toggles
// ═════════════════════════════════════════════════════════════════════════════

const { resolveFeatureToggles, FEATURE_TOGGLE_DEFAULTS } = require('../src/utils/feature_toggles');

test('feature toggles: a tenant with nothing stored gets every shipped feature except the two paid add-ons', () => {
    const t = resolveFeatureToggles(undefined);
    for (const key of ['leads', 'expenses', 'advanceSalary', 'announcements', 'biometricDevices', 'assets']) {
        assert.equal(t[key], true, `${key} should default on`);
    }
    // Live GPS tracking is a paid add-on (owner, 31 Oct): off until the super
    // admin switches it on for a company that bought it.
    assert.equal(t.tracking, false, 'tracking should default off');
    // Auto punch-out on leaving the branch likewise (owner, 31 Oct).
    assert.equal(t.geofenceAutoPunchOut, false, 'auto punch-out should default off');
});

test('feature toggles: stored choices win, from a Map or a lean() object', () => {
    assert.equal(resolveFeatureToggles(new Map([['assets', false]])).assets, false);
    assert.equal(resolveFeatureToggles({ leads: false }).leads, false);
    assert.equal(resolveFeatureToggles({ leads: false }).tracking, false);
    assert.equal(resolveFeatureToggles({ tracking: true }).tracking, true, 'switched on by the super admin');
    assert.equal(resolveFeatureToggles(new Map([['tracking', true]])).tracking, true);
    assert.equal(resolveFeatureToggles({ geofenceAutoPunchOut: true }).geofenceAutoPunchOut, true, 'switched on by the super admin');
});

test('feature toggles: unknown or non-boolean stored values are ignored', () => {
    const t = resolveFeatureToggles({ bogus: true, tracking: 'no' });
    assert.equal('bogus' in t, false);
    assert.equal(t.tracking, FEATURE_TOGGLE_DEFAULTS.tracking);
});

// ═════════════════════════════════════════════════════════════════════════════
//  Working day — which day a punch is filed under (night shifts)
// ═════════════════════════════════════════════════════════════════════════════

section('working day');

const { workDayKey, lateOutDayStart } = require('../src/utils/working_day');
const { istDateKey: dayKeyOf } = require('../src/utils/attendance_helpers');

/** An IST wall-clock instant, independent of the host timezone. */
const istAt = (y, mo, d, h, mi = 0) => new Date(Date.UTC(y, mo - 1, d, h, mi) - IST_OFFSET_MS);

const NIGHT = { startTime: '22:00', endTime: '06:00' };
const DAYSHIFT = { startTime: '09:30', endTime: '18:30' };

test('working day: a day shift is always filed under the calendar day', () => {
    assert.equal(workDayKey(DAYSHIFT, istAt(2026, 9, 10, 9, 25)), '2026-09-10');
    assert.equal(workDayKey(DAYSHIFT, istAt(2026, 9, 10, 23, 50)), '2026-09-10');
    assert.equal(workDayKey(DAYSHIFT, istAt(2026, 9, 11, 0, 30)), '2026-09-11');
    assert.equal(workDayKey(null, istAt(2026, 9, 11, 0, 30)), '2026-09-11');
});

test('working day: a night shift after midnight belongs to the night it started', () => {
    assert.equal(workDayKey(NIGHT, istAt(2026, 9, 10, 21, 50)), '2026-09-10'); // early arrival
    assert.equal(workDayKey(NIGHT, istAt(2026, 9, 11, 0, 30)), '2026-09-10');  // late arrival
    assert.equal(workDayKey(NIGHT, istAt(2026, 9, 11, 5, 59)), '2026-09-10');
    assert.equal(workDayKey(NIGHT, istAt(2026, 9, 11, 21, 55)), '2026-09-11'); // next night
});

test('working day: a punch-out just after a night shift ends reaches back to that night', () => {
    assert.equal(lateOutDayStart(NIGHT, istAt(2026, 9, 11, 5, 0)), null);      // still inside
    assert.equal(dayKeyOf(lateOutDayStart(NIGHT, istAt(2026, 9, 11, 6, 30))), '2026-09-10');
    assert.equal(dayKeyOf(lateOutDayStart(NIGHT, istAt(2026, 9, 11, 11, 59))), '2026-09-10');
    assert.equal(lateOutDayStart(NIGHT, istAt(2026, 9, 11, 12, 30)), null);    // past the 6h margin
    assert.equal(lateOutDayStart(DAYSHIFT, istAt(2026, 9, 11, 1, 0)), null);   // day shifts never carry
});

test('working day: the late punch-out margin never reaches into the next night', () => {
    // An 18-hour 12:00-06:00 shift: 06:00 + 6h lands exactly on the next start.
    const LONG = { startTime: '12:00', endTime: '06:00' };
    assert.equal(dayKeyOf(lateOutDayStart(LONG, istAt(2026, 9, 11, 11, 59))), '2026-09-10');
    assert.equal(workDayKey(LONG, istAt(2026, 9, 11, 12, 0)), '2026-09-11');
    assert.equal(lateOutDayStart(LONG, istAt(2026, 9, 11, 12, 1)), null);
});

// ═════════════════════════════════════════════════════════════════════════════
//  Payroll engine — IST day boundaries and the day-sum invariant
// ═════════════════════════════════════════════════════════════════════════════

section('payroll engine');

const payroll = require('../src/utils/payroll_engine');

// August 2026: 31 days, Sundays 2/9/16/23/30. Tenant works Mon-Sat.
const PAY_SETTINGS = { payroll: { enabled: true }, attendance: { workDays: ['M', 'T', 'W', 'Th', 'F', 'Sa'] } };
const AUG_31 = new Date(2026, 7, 31, 12); // a completed-month asOfDate (local calendar date)
const istMidnightOf = (y, mo, d) => new Date(Date.UTC(y, mo - 1, d) - IST_OFFSET_MS);
const presentOn = (days) => days.map((d) => ({ date: istMidnightOf(2026, 8, d), status: 'present' }));
const workingDaysAug = [];
for (let d = 1; d <= 31; d++) if (new Date(2026, 7, d).getDay() !== 0) workingDaysAug.push(d);

test('payroll: a leave stored at IST midnight lands on its own day, on any host', () => {
    const lt = { L: { isPaid: true } };
    // 1 Sep IST midnight is 31 Aug 18:30 UTC; read with host getters on a UTC
    // host this used to become 31 Aug.
    const istStored = payroll.buildLeaveMap([{ status: 'approved', leaveTypeId: 'L', startDate: istMidnightOf(2026, 9, 1), endDate: istMidnightOf(2026, 9, 1) }], lt, 2026, 9);
    assert.deepEqual([...istStored.keys()], ['2026-09-01']);
    const utcStored = payroll.buildLeaveMap([{ status: 'approved', leaveTypeId: 'L', startDate: new Date(Date.UTC(2026, 8, 1)), endDate: new Date(Date.UTC(2026, 8, 1)) }], lt, 2026, 9);
    assert.deepEqual([...utcStored.keys()], ['2026-09-01']);
});

test('payroll: the pay window starts on the joining day however it was stored', () => {
    for (const joiningDate of [new Date(Date.UTC(2026, 7, 12)), istMidnightOf(2026, 8, 12)]) {
        const r = payroll.runEngine({ emp: { salary: 30000, joiningDate }, settings: PAY_SETTINGS, year: 2026, month: 8, attendanceRecords: presentOn(workingDaysAug.filter((d) => d >= 12)), asOfDate: AUG_31 });
        assert.equal(r.totalDaysInWindow, 20);
        assert.equal(r.counts.present, 17);
        assert.equal(r.payableDays, 20);
    }
});

test('payroll: a month that ends before the joining date has an empty window', () => {
    const r = payroll.runEngine({ emp: { salary: 30000, joiningDate: new Date(Date.UTC(2026, 8, 3)) }, settings: PAY_SETTINGS, year: 2026, month: 8, attendanceRecords: [], asOfDate: AUG_31 });
    assert.equal(r.totalDaysInWindow, 0);
    assert.equal(r.invariantSum, 0);
    assert.equal(r.payableDays, 0);
});

test('payroll: "today" defaults to the IST day, not the host day', () => {
    // 00:30 IST on 1 Sep is still 31 Aug on a UTC host.
    const FIXED = istAt(2026, 9, 1, 0, 30).getTime();
    const RealDate = Date;
    global.Date = class extends RealDate {
        constructor(...a) { if (a.length === 0) super(FIXED); else super(...a); }
        static now() { return FIXED; }
    };
    try {
        const r = payroll.classifyMonth({ emp: {}, year: 2026, month: 9, attendanceByKey: new Map(), festivalSet: new Set(), leaveByKey: new Map(), workDays: PAY_SETTINGS.attendance.workDays });
        assert.equal(r.isCurrentMonth, true);
        assert.equal(r.windowEnd, 1);
    } finally {
        global.Date = RealDate;
    }
});

test('payroll: every day lands in one bucket; a needs_review day blocks the run', () => {
    const recs = presentOn(workingDaysAug.filter((d) => d !== 19));
    recs.push({ date: istMidnightOf(2026, 8, 19), status: 'needs_review' });
    const r = payroll.runEngine({ emp: { salary: 30000 }, settings: PAY_SETTINGS, year: 2026, month: 8, attendanceRecords: recs, asOfDate: AUG_31 });
    assert.equal(r.invariantSum, 31);
    assert.equal(r.counts.needsReview, 1);
    assert.equal(r.payableDays, 30); // 25 present + 5 Sundays; the review day pays 0 pending a decision
    const v = payroll.validateSalary({ counts: r.counts, windowEnd: r.totalDaysInWindow, baseSalary: 30000, netSalary: 30000 });
    assert.equal(v.ok, false);
    assert.match(v.errors.join(' '), /1 attendance day\(s\) need checking/);
});

test('payroll: a paid half-day leave tops up a half-day attended, and pays half on an absent day', () => {
    const recs = presentOn(workingDaysAug.filter((d) => d !== 18 && d !== 20));
    recs.push({ date: istMidnightOf(2026, 8, 18), status: 'half-day' });
    const leaves = [
        { status: 'approved', leaveTypeId: 'L', startDate: new Date(Date.UTC(2026, 7, 18)), endDate: new Date(Date.UTC(2026, 7, 18)), dayPortion: 'first_half' },
        { status: 'approved', leaveTypeId: 'L', startDate: new Date(Date.UTC(2026, 7, 20)), endDate: new Date(Date.UTC(2026, 7, 20)), dayPortion: 'second_half' },
    ];
    const r = payroll.runEngine({ emp: { salary: 30000 }, settings: PAY_SETTINGS, year: 2026, month: 8, attendanceRecords: recs, leaves, leaveTypesById: { L: { isPaid: true } }, asOfDate: AUG_31 });
    assert.equal(r.counts.halfDay, 1);
    assert.equal(r.counts.paidLeave, 1);
    // 24 present + 18th (0.5 + 0.5) + 20th (0.5) + 5 Sundays
    assert.equal(r.payableDays, 30.5);
});

test('payroll: with no work at all, weekly offs are not paid', () => {
    const r = payroll.runEngine({ emp: { salary: 30000 }, settings: { ...PAY_SETTINGS, payroll: { enabled: true, sandwichRuleEnabled: false } }, year: 2026, month: 8, attendanceRecords: [], asOfDate: AUG_31 });
    assert.equal(r.counts.weeklyOff, 5);
    assert.equal(r.payableDays, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
//  "Forgot to punch in / out" ticket rules (utils/punch_correction.js)
// ═════════════════════════════════════════════════════════════════════════════

const pc = require('../src/utils/punch_correction');
// 26 Sep 2026 in IST, built without the host clock.
const pcAt = (y, mo, d, h, mi) => new Date(Date.UTC(y, mo - 1, d, h, mi) - 5.5 * 60 * 60 * 1000);
const DAY_SHIFT = { startTime: '09:30', endTime: '18:30' };
const NIGHT_SHIFT = { startTime: '22:00', endTime: '06:00' };
const dayRow = (fields) => ({ date: pcAt(2026, 9, 26, 0, 0), shifts: [], ...fields });

test('correction: fmt12 and dayFromKey read IST and refuse impossible dates', () => {
    assert.equal(pc.fmt12(pcAt(2026, 9, 26, 9, 30)), '9:30 AM');
    assert.equal(pc.fmt12(pcAt(2026, 9, 26, 0, 5)), '12:05 AM');
    assert.equal(pc.fmt12(pcAt(2026, 9, 26, 18, 0)), '6:00 PM');
    assert.equal(pc.dayFromKey('2026-02-31'), null);
    assert.equal(pc.dayFromKey('26-09-2026'), null);
    assert.equal(pc.dayFromKey('2026-09-26').getTime(), pcAt(2026, 9, 26, 0, 0).getTime());
});

test('correction: a night shift maps after-midnight times to the next morning', () => {
    assert.equal(pc.correctionInstant('2026-09-26', '09:30', DAY_SHIFT).getTime(), pcAt(2026, 9, 26, 9, 30).getTime());
    assert.equal(pc.correctionInstant('2026-09-26', '23:15', NIGHT_SHIFT).getTime(), pcAt(2026, 9, 26, 23, 15).getTime());
    assert.equal(pc.correctionInstant('2026-09-26', '05:30', NIGHT_SHIFT).getTime(), pcAt(2026, 9, 27, 5, 30).getTime());
    // Just before the start stays on the day (and is then refused as too early).
    assert.equal(pc.correctionInstant('2026-09-26', '21:45', NIGHT_SHIFT).getTime(), pcAt(2026, 9, 26, 21, 45).getTime());
    assert.equal(pc.correctionInstant('2026-09-26', '24:00', DAY_SHIFT), null);
    assert.equal(pc.correctionInstant('2026-09-26', '9:5', DAY_SHIFT), null);
});

test('correction: punch-in must be earlier than recorded and not before the shift', () => {
    const now = pcAt(2026, 9, 26, 12, 0);
    const att = dayRow({ punchIn: pcAt(2026, 9, 26, 10, 0) });
    const ask = (h, m, shift = DAY_SHIFT) => pc.correctionProblem({ field: 'punchIn', requested: pcAt(2026, 9, 26, h, m), attendance: att, shift, now });
    assert.equal(ask(9, 30), null);                       // the owner's case
    assert.match(ask(10, 0), /before your punch-in \(10:00 AM\)/);
    assert.match(ask(10, 15), /before your punch-in/);
    assert.match(ask(9, 0), /shift starts at 9:30 AM/);
    assert.equal(ask(6, 0, null), null);                  // no shift, no bound
    assert.match(pc.correctionProblem({ field: 'punchIn', requested: pcAt(2026, 9, 26, 9, 30), attendance: dayRow({}), shift: DAY_SHIFT, now }), /press Punch In first/);
    assert.match(pc.correctionProblem({ field: 'punchIn', requested: pcAt(2026, 9, 26, 9, 30), attendance: null, day: pcAt(2026, 9, 26, 0, 0), shift: DAY_SHIFT, now }), /press Punch In first/);
});

test('correction: never punched in -- allowed once the shift is over, with both times', () => {
    const day = pcAt(2026, 9, 26, 0, 0);
    const T = (h, m, d = 26) => pcAt(2026, 9, d, h, m);
    const ask = (inn, out, { now = T(19, 0), shift = DAY_SHIFT, attendance = null } = {}) =>
        pc.correctionProblem({ field: 'punchIn', requested: inn, requestedOut: out, attendance, day, shift, now });
    assert.equal(ask(T(9, 30), T(18, 30)), null);
    assert.equal(ask(T(9, 30), T(18, 30), { attendance: dayRow({ status: 'absent' }) }), null); // marked absent
    assert.equal(ask(T(9, 30), T(18, 30), { now: T(18, 30) }), null);                         // the very end
    assert.match(ask(T(9, 30), T(12, 0), { now: T(15, 0) }), /press Punch In first/);          // still running
    assert.match(ask(T(9, 30), null), /time you left/);
    assert.match(ask(T(9, 0), T(18, 30)), /shift starts at 9:30 AM/);
    assert.match(ask(T(9, 30), T(18, 45)), /shift ends at 6:30 PM/);
    assert.match(ask(T(14, 0), T(13, 0)), /must be after/);
    assert.equal(ask(T(9, 30), T(18, 45), { shift: { ...DAY_SHIFT, countAfterEnd: true } }), null);
    // Flexible, or no shift: Punch In stays open all day, so only once the day is over.
    for (const shift of [{ ...DAY_SHIFT, flexibleHours: true }, null]) {
        assert.match(ask(T(8, 0), T(18, 0), { shift }), /press Punch In first/);
        assert.equal(ask(T(8, 0), T(20, 0), { shift, now: T(10, 0, 27) }), null);
    }
    // A night shift is over the next morning.
    assert.match(ask(T(22, 0), T(5, 0, 27), { shift: NIGHT_SHIFT, now: T(5, 30, 27) }), /press Punch In first/);
    assert.equal(ask(T(22, 0), T(6, 0, 27), { shift: NIGHT_SHIFT, now: T(7, 0, 27) }), null);
    // A forgotten punch-out on such a day points at the right choice.
    assert.match(pc.correctionProblem({ field: 'punchOut', requested: T(18, 30), attendance: null, day, shift: DAY_SHIFT, now: T(19, 0) }), /Forgot to punch in/);
});

test('correction: punch-out after punch-in, not future, not past shift end', () => {
    const att = dayRow({ punchIn: pcAt(2026, 9, 26, 9, 30), punchOut: pcAt(2026, 9, 26, 20, 0) });
    const now = pcAt(2026, 9, 26, 21, 0);
    const ask = (h, m, a = att, n = now) => pc.correctionProblem({ field: 'punchOut', requested: pcAt(2026, 9, 26, h, m), attendance: a, shift: DAY_SHIFT, now: n });
    assert.equal(ask(18, 30), null);
    assert.match(ask(19, 0), /shift ends at 6:30 PM/);
    assert.match(ask(9, 0), /after you punched in \(9:30 AM\)/);
    assert.match(ask(18, 0, att, pcAt(2026, 9, 26, 17, 0)), /has not come yet/);
    const same = dayRow({ punchIn: pcAt(2026, 9, 26, 9, 30), punchOut: pcAt(2026, 9, 26, 18, 0) });
    assert.match(ask(18, 0, same), /already 6:00 PM/);
    const lunch = dayRow({ punchIn: pcAt(2026, 9, 26, 9, 30), lunchOutTime: pcAt(2026, 9, 26, 14, 0) });
    assert.match(ask(13, 30, lunch), /lunch break ended \(2:00 PM\)/);
});

test('correction: a night shift is bounded by its own occurrence', () => {
    const att = dayRow({ punchIn: pcAt(2026, 9, 26, 22, 40) });
    const now = pcAt(2026, 9, 27, 9, 0);
    const out = (d, h, m) => pc.correctionProblem({ field: 'punchOut', requested: pcAt(2026, 9, d, h, m), attendance: att, shift: NIGHT_SHIFT, now });
    assert.equal(out(27, 5, 30), null);
    assert.match(out(27, 6, 30), /shift ends at 6:00 AM/);
    const inn = pc.correctionProblem({ field: 'punchIn', requested: pcAt(2026, 9, 26, 22, 0), attendance: att, shift: NIGHT_SHIFT, now });
    assert.equal(inn, null);
    const early = pc.correctionProblem({ field: 'punchIn', requested: pcAt(2026, 9, 26, 21, 45), attendance: att, shift: NIGHT_SHIFT, now });
    assert.match(early, /shift starts at 10:00 PM/);
    // The approval day bound stretches past midnight only for a night shift.
    assert.ok(pc.correctionDayEnd(pcAt(2026, 9, 26, 0, 0), NIGHT_SHIFT, 0).getTime() === pcAt(2026, 9, 27, 6, 0).getTime());
    assert.ok(pc.correctionDayEnd(pcAt(2026, 9, 26, 0, 0), DAY_SHIFT, 0).getTime() < pcAt(2026, 9, 27, 0, 0).getTime());
});

test('correction: day window and the punch-out target session', () => {
    const now = pcAt(2026, 9, 26, 12, 0);
    assert.equal(pc.windowProblem(pcAt(2026, 9, 26, 0, 0), now, 7), null);
    assert.equal(pc.windowProblem(pcAt(2026, 9, 20, 0, 0), now, 7), null);
    assert.match(pc.windowProblem(pcAt(2026, 9, 19, 0, 0), now, 7), /last 7 days/);
    assert.match(pc.windowProblem(pcAt(2026, 9, 27, 0, 0), now, 7), /future/);
    const s1 = { punchIn: pcAt(2026, 9, 26, 9, 30), punchOut: pcAt(2026, 9, 26, 13, 0) };
    const s2 = { punchIn: pcAt(2026, 9, 26, 14, 0), punchOut: pcAt(2026, 9, 26, 18, 30), closeReason: 'shift_end' };
    assert.equal(pc.punchOutTarget({ shifts: [s2, s1] }), s2);
    assert.equal(pc.recordedPunchOut({ shifts: [s1, s2] }).getTime(), s2.punchOut.getTime());
    // A punch-out for a two-session day must be after the LAST session began.
    const att = dayRow({ punchIn: s1.punchIn, punchOut: s2.punchOut, shifts: [s1, s2] });
    assert.match(pc.correctionProblem({ field: 'punchOut', requested: pcAt(2026, 9, 26, 13, 30), attendance: att, shift: DAY_SHIFT, now: pcAt(2026, 9, 26, 20, 0) }), /after you punched in \(2:00 PM\)/);
});

// ═════════════════════════════════════════════════════════════════════════════
//  OTA update check: never offer a bundle older than the APK's own version
// ═════════════════════════════════════════════════════════════════════════════

section('ota version guard');

const { parseVersion, isOlderThanApk } = require('../src/utils/ota_version');

test('ota: versions are read numerically, ignoring a prefix and a suffix', () => {
    assert.deepEqual(parseVersion('1.9.6'), [1, 9, 6]);
    assert.deepEqual(parseVersion('v1.9.6'), [1, 9, 6]);
    assert.deepEqual(parseVersion('1.9.6-staging'), [1, 9, 6]);
    assert.equal(parseVersion('builtin'), null);
    assert.equal(parseVersion(undefined), null);
});

test('ota: a release older than the APK is not offered (the live 1.9.6 vs 1.9.5 downgrade)', () => {
    assert.equal(isOlderThanApk('1.9.5', '1.9.6'), true);
    assert.equal(isOlderThanApk('1.9.5', '1.9.6-staging'), true);
    assert.equal(isOlderThanApk('1.6.9', '1.9.0'), true);
});

test('ota: numeric, not alphabetical (1.10.0 is newer than 1.9.6)', () => {
    assert.equal(isOlderThanApk('1.9.6', '1.10.0'), true);
    assert.equal(isOlderThanApk('1.10.0', '1.9.6'), false);
});

test('ota: an equal or newer release is still offered, so a rollback to a bundle as new as the APK works', () => {
    assert.equal(isOlderThanApk('1.9.6', '1.9.6'), false);
    assert.equal(isOlderThanApk('1.9.6', '1.9.6-staging'), false);
    assert.equal(isOlderThanApk('1.9.7', '1.9.6'), false);
    assert.equal(isOlderThanApk('2.0', '1.9.6'), false);
});

test('ota: with nothing to compare, behaviour is unchanged (the release is offered)', () => {
    assert.equal(isOlderThanApk('1.9.5', undefined), false);
    assert.equal(isOlderThanApk('1.9.5', 'unknown'), false);
    assert.equal(isOlderThanApk('builtin', '1.9.6'), false);
});

// ═════════════════════════════════════════════════════════════════════════════
//  Biometric taps are stored on the SERVER's clock, whatever the terminal's says
// ═════════════════════════════════════════════════════════════════════════════

section('device clock -> server time');

const { observeServerOffset, toServerTime, recordClockSkew } = require('../src/utils/device_clock');
const { parseDeviceTimestamp } = require('../src/utils/attendance_helpers');

const MIN = 60 * 1000;
// An instant from an IST wall time on 2026-10-06.
const clockIst = (hh, mm, ss = 0) => new Date(Date.UTC(2026, 9, 6, hh, mm, ss) - IST_OFFSET_MS);
// What a terminal whose clock is `behindMin` minutes slow stamps for that instant.
const terminalStamp = (instant, behindMin) => new Date(instant.getTime() - behindMin * MIN);
// One ATTLOG batch arriving at `receivedAt`: learn from all of it (newest first,
// as pushData does), then convert each tap.
function deliver(device, stamps, receivedAt) {
    [...stamps].sort((a, b) => b - a).forEach((t) => observeServerOffset(device, t, receivedAt));
    return stamps.map((t) => toServerTime(device, t));
}

test('clock: UTC terminal, live tap -- machine shows 10:32, stored 16:02 (the server time)', () => {
    const device = {};
    // The terminal's text "10:32" is read as 10:32 IST, which is 5h30m early.
    const stamp = parseDeviceTimestamp('2026-10-06 10:32:00', clockIst(16, 2, 2), 0);
    const [stored] = deliver(device, [stamp], clockIst(16, 2, 2));
    assert.equal(istHHMM(stored), '16:02');
});

test('clock: UTC terminal, offline tap -- tapped 10:45, delivered 11:12 -- stored 10:45, not late', () => {
    const device = {};
    deliver(device, [terminalStamp(clockIst(9, 30), 330)], clockIst(9, 30, 1)); // a live tap earlier
    const [stored] = deliver(device, [terminalStamp(clockIst(10, 45), 330)], clockIst(11, 12));
    assert.equal(istHHMM(stored), '10:45');
});

test('clock: correct-clock terminal, offline tap -- still the time it was made', () => {
    const device = {};
    deliver(device, [clockIst(9, 30)], clockIst(9, 30, 1));
    const [stored] = deliver(device, [clockIst(10, 45)], clockIst(11, 12));
    assert.equal(istHHMM(stored), '10:45');
});

test('clock: a 20-tap backlog ending with a live tap keeps every tap at its own time', () => {
    const device = {};
    const taps = Array.from({ length: 20 }, (_, i) => terminalStamp(clockIst(9, 50 + Math.floor(i / 2)), 330));
    taps.push(terminalStamp(clockIst(11, 12), 330)); // tapped just after the wifi came back
    const stored = deliver(device, taps, clockIst(11, 12, 3));
    assert.equal(istHHMM(stored[0]), '09:50');
    assert.equal(istHHMM(stored[19]), '09:59');
    assert.equal(istHHMM(stored[20]), '11:12');
});

test('clock: a held-back burst never moves a learned offset (no "slow clock" from a backlog)', () => {
    const device = {};
    deliver(device, [clockIst(9, 0)], clockIst(9, 0, 1));
    const before = device.serverOffsetMs;
    const burst = Array.from({ length: 20 }, (_, i) => clockIst(9, 50 + Math.floor(i / 2)));
    const stored = deliver(device, burst, clockIst(11, 12));
    assert.equal(device.serverOffsetMs, before);
    assert.equal(istHHMM(stored[0]), '09:50');
});

test('clock: no tap is ever stored after it arrived', () => {
    const device = {};
    const stored = deliver(device, [clockIst(9, 50), clockIst(9, 58)], clockIst(11, 12));
    for (const s of stored) assert.ok(s.getTime() <= clockIst(11, 12).getTime());
});

test('clock: a clock put right (330 -> 0) is followed on the very next live tap', () => {
    const device = {};
    deliver(device, [terminalStamp(clockIst(9, 0), 330)], clockIst(9, 0));
    const [stored] = deliver(device, [clockIst(10, 0)], clockIst(10, 0, 1));
    assert.equal(istHHMM(stored), '10:00');
    assert.ok(Math.abs(device.serverOffsetMs) < MIN);
});

test('clock: a clock that fell behind (0 -> 330) is followed once live taps agree over 30 min', () => {
    const device = {};
    deliver(device, [clockIst(9, 0)], clockIst(9, 0));
    deliver(device, [terminalStamp(clockIst(10, 0), 330)], clockIst(10, 0));
    deliver(device, [terminalStamp(clockIst(10, 15), 330)], clockIst(10, 15));
    const [stored] = deliver(device, [terminalStamp(clockIst(10, 31), 330)], clockIst(10, 31));
    assert.equal(istHHMM(stored), '10:31');
});

test('clock: ...but three agreeing taps arriving together (a backlog) do not move it', () => {
    const device = {};
    deliver(device, [clockIst(9, 0)], clockIst(9, 0));
    const before = device.serverOffsetMs;
    deliver(device, [clockIst(9, 50), clockIst(9, 50, 30), clockIst(9, 51)], clockIst(11, 12));
    assert.equal(device.serverOffsetMs, before);
});

test('clock: an offset nothing has confirmed for 7 days is relearned', () => {
    const device = {};
    deliver(device, [terminalStamp(clockIst(9, 0), 330)], clockIst(9, 0));
    const weekLater = new Date(clockIst(9, 0).getTime() + 8 * 24 * 60 * MIN);
    observeServerOffset(device, new Date(weekLater.getTime() - 5 * MIN), weekLater);
    assert.ok(Math.abs(device.serverOffsetMs - 5 * MIN) < 1000);
});

test('clock: a manual Clock correction still wins over the learned offset', () => {
    const device = { clockOffsetMinutes: 330, serverOffsetMs: 0 };
    assert.equal(istHHMM(toServerTime(device, terminalStamp(clockIst(16, 2), 330))), '16:02');
});

test('clock: a NEW terminal whose first contact is an offline backlog keeps the taps at their own times', () => {
    const device = {};
    // Correct clock, nothing learned, taps from 10:00-11:30 delivered together at 14:00.
    const stored = deliver(device, [clockIst(10, 0), clockIst(10, 30), clockIst(11, 30)], clockIst(14, 0));
    assert.deepEqual(stored.map(istHHMM), ['10:00', '10:30', '11:30']);
    assert.equal(device.serverOffsetMs ?? null, null);
});

test('clock: ...a 2-hour backlog is not mistaken for a 2-hour clock offset', () => {
    const device = {};
    const stored = deliver(device, [clockIst(10, 0), clockIst(12, 0)], clockIst(14, 0));
    assert.deepEqual(stored.map(istHHMM), ['10:00', '12:00']);
});

test('clock: back online after 8 days, a week of taps stays on its own days', () => {
    const device = {};
    deliver(device, [clockIst(9, 0)], clockIst(9, 0, 1));
    const day = 24 * 60 * MIN;
    const taps = [1, 2, 6].map((d) => new Date(clockIst(9, 30).getTime() + d * day));
    const stored = deliver(device, taps, new Date(clockIst(9, 0).getTime() + 8 * day));
    stored.forEach((s, i) => assert.ok(Math.abs(s.getTime() - taps[i].getTime()) < MIN, `${s.toISOString()} vs ${taps[i].toISOString()}`));
});

test('clock: a NEW terminal left on UTC is still learned from its first live tap', () => {
    const device = {};
    const [stored] = deliver(device, [terminalStamp(clockIst(10, 0), 330)], clockIst(10, 0, 2));
    assert.equal(istHHMM(stored), '10:00');
});

test('clock: recordClockSkew (the clock alert) still records each tap', () => {
    const device = { clockSkewSamples: [] };
    recordClockSkew(device, terminalStamp(clockIst(16, 2), 330), clockIst(16, 2));
    assert.equal(device.clockSkewSamples[0].minutes, 330);
});

// ═════════════════════════════════════════════════════════════════════════════
//  Per-employee lock: a double tap must not run two read-then-write handlers at once
// ═════════════════════════════════════════════════════════════════════════════

section('employee lock');

const { withEmployeeLock, serialisePerUser, queuedKeys } = require('../src/utils/employee_lock');
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const asyncTests = [];
function atest(name, fn) { asyncTests.push({ name, fn }); }

atest('lock: two actions for one person never overlap, and run in arrival order', async () => {
    const log = [];
    let running = 0, peak = 0;
    const job = (id, ms) => () => withEmployeeLock('emp-1', async () => {
        running++; peak = Math.max(peak, running); log.push(`start ${id}`);
        await nap(ms); log.push(`end ${id}`); running--; return id;
    });
    const results = await Promise.all([job('A', 30)(), job('B', 5)(), job('C', 5)()]);
    assert.deepEqual(results, ['A', 'B', 'C']);
    assert.equal(peak, 1, 'two actions ran at the same time');
    assert.deepEqual(log, ['start A', 'end A', 'start B', 'end B', 'start C', 'end C']);
});

atest('lock: different people are not held up by each other', async () => {
    let running = 0, peak = 0;
    const job = (key) => withEmployeeLock(key, async () => { running++; peak = Math.max(peak, running); await nap(25); running--; });
    await Promise.all([job('emp-1'), job('emp-2'), job('emp-3')]);
    assert.equal(peak, 3);
});

atest('lock: an action that throws does not block the next one, and its error reaches its own caller', async () => {
    const first = withEmployeeLock('emp-err', async () => { throw new Error('boom'); });
    const second = withEmployeeLock('emp-err', async () => 'ran');
    await assert.rejects(first, /boom/);
    assert.equal(await second, 'ran');
});

atest('lock: the second of two identical creates sees the first one (the double-tap case)', async () => {
    const rows = [];
    const create = () => withEmployeeLock('emp-dup', async () => {
        const exists = rows.length > 0;          // the "read"
        await nap(10);                           // time between read and write
        if (exists) return 'already there';
        rows.push('row'); return 'created';      // the "write"
    });
    const out = await Promise.all([create(), create(), create()]);
    assert.deepEqual(out, ['created', 'already there', 'already there']);
    assert.equal(rows.length, 1);
});

atest('lock: the same three calls WITHOUT the lock make three rows (proves the test catches the bug)', async () => {
    const rows = [];
    const create = async () => { const exists = rows.length > 0; await nap(10); if (exists) return 'already there'; rows.push('row'); return 'created'; };
    await Promise.all([create(), create(), create()]);
    assert.equal(rows.length, 3);
});

atest('lock: a stuck action stops holding the queue after the safety limit', async () => {
    process.env.EMPLOYEE_LOCK_MAX_HOLD_MS = '40';
    delete require.cache[require.resolve('../src/utils/employee_lock')];
    const fresh = require('../src/utils/employee_lock');
    const stuck = fresh.withEmployeeLock('emp-stuck', () => nap(400));
    const t0 = Date.now();
    const next = fresh.withEmployeeLock('emp-stuck', async () => 'ran');
    assert.equal(await next, 'ran');
    assert.ok(Date.now() - t0 < 300, `next action waited ${Date.now() - t0} ms behind a stuck one`);
    await stuck;
    delete process.env.EMPLOYEE_LOCK_MAX_HOLD_MS;
    delete require.cache[require.resolve('../src/utils/employee_lock')];
});

atest('lock: nothing is left queued once everything has finished', async () => {
    await withEmployeeLock('emp-clean', async () => nap(5));
    await nap(20);
    assert.equal(queuedKeys(), 0);
});

atest('lock: an Express handler is wrapped per signed-in user, and a request with no user just runs', async () => {
    const calls = [];
    const wrapped = serialisePerUser(async (req) => { calls.push(req.userId || 'none'); await nap(5); return 'ok'; }, 'punch');
    assert.equal(await wrapped({ userId: 'u1' }, {}), 'ok');
    assert.equal(await wrapped({}, {}), 'ok');
    assert.deepEqual(calls, ['u1', 'none']);
});

// ═════════════════════════════════════════════════════════════════════════════
//  Frozen companies (FROZEN_TENANT_IDS): kept on the previous release
// ═════════════════════════════════════════════════════════════════════════════
section('frozen_tenants');
{
    const ft = require('../src/utils/frozen_tenants');
    const FROZEN = '6a2d11c3bee6693b7ae623ab', OTHER = '6a6990c0835fb1fb12e33268';
    const saved = process.env.FROZEN_TENANT_IDS;

    test('unset means nobody is frozen, and the job filter is empty', () => {
        delete process.env.FROZEN_TENANT_IDS;
        assert.equal(ft.isFrozenTenant(FROZEN), false);
        assert.deepEqual(ft.excludeFrozen(), {});
    });
    test('a listed tenant is frozen, another is not (spaces and blanks ignored)', () => {
        process.env.FROZEN_TENANT_IDS = ` ${FROZEN} , ,`;
        assert.equal(ft.isFrozenTenant(FROZEN), true);
        assert.equal(ft.isFrozenTenant(OTHER), false);
        assert.equal(ft.isFrozenTenant(null), false);
    });
    test('an admin is its own tenant; staff belong to adminId; a super admin is never frozen', () => {
        process.env.FROZEN_TENANT_IDS = FROZEN;
        assert.equal(ft.isFrozenUser({ role: 'admin', _id: FROZEN }), true);
        assert.equal(ft.isFrozenUser({ role: 'employee', _id: OTHER, adminId: FROZEN }), true);
        assert.equal(ft.isFrozenUser({ role: 'subadmin', _id: OTHER, adminId: FROZEN }), true);
        assert.equal(ft.isFrozenUser({ role: 'employee', _id: FROZEN, adminId: OTHER }), false);
        assert.equal(ft.isFrozenUser({ role: 'superadmin', _id: FROZEN }), false);
    });
    test('the job filter leaves exactly the frozen tenants out', () => {
        process.env.FROZEN_TENANT_IDS = FROZEN;
        const f = ft.excludeFrozen();
        assert.deepEqual(f.adminId.$nin.map(String), [FROZEN]);
    });
    test('the refusal is a 403 with code frozen_tenant', () => {
        let status = 0, body = null;
        const res = { status(s) { status = s; return res; }, json(b) { body = b; return res; } };
        ft.sendFrozen(res);
        assert.equal(status, 403);
        assert.equal(body.code, 'frozen_tenant');
    });
    if (saved === undefined) delete process.env.FROZEN_TENANT_IDS; else process.env.FROZEN_TENANT_IDS = saved;
}

// ═════════════════════════════════════════════════════════════════════════════
//  Machine taps recorded offline and sent later (utils/late_arrival.js)
// ═════════════════════════════════════════════════════════════════════════════
section('late_arrival');
{
    const { lateArrival } = require('../src/utils/late_arrival');
    const tap = new Date('2026-10-08T16:09:55+05:30');
    test('a tap that arrived 23 minutes later is flagged with its arrival time', () => {
        const got = new Date('2026-10-08T16:33:05+05:30');
        assert.equal(+lateArrival(tap, got), +got);
    });
    test('normal delivery (seconds, or under 2 minutes) is not flagged', () => {
        assert.equal(lateArrival(tap, new Date(+tap + 4000)), null);
        assert.equal(lateArrival(tap, new Date(+tap + 119000)), null);
    });
    test('unusable times are not flagged', () => {
        assert.equal(lateArrival(null, new Date()), null);
        assert.equal(lateArrival('garbage', new Date()), null);
    });
}

// ═════════════════════════════════════════════════════════════════════════════
//  OTA channels beside the frozen previous release (utils/ota_channels.js)
// ═════════════════════════════════════════════════════════════════════════════
section('ota_channels');
{
    const oc = require('../src/utils/ota_channels');
    const saved = process.env.OTA_CHANNEL_SET;
    test('unset: the usual production / pilot names', () => {
        delete process.env.OTA_CHANNEL_SET;
        assert.deepEqual(oc.channelNames(), { everyone: 'production', pilot: 'pilot' });
        assert.equal(oc.fromUi('production'), 'production');
    });
    test('v2: names the previous release never queries', () => {
        process.env.OTA_CHANNEL_SET = 'v2';
        const n = oc.channelNames();
        assert.deepEqual(n, { everyone: 'v2', pilot: 'v2-pilot' });
        assert.ok(!['production', 'pilot'].includes(n.everyone) && !['production', 'pilot'].includes(n.pilot));
        assert.equal(oc.fromUi('production'), 'v2');
        assert.equal(oc.fromUi('pilot'), 'v2-pilot');
        assert.equal(oc.fromUi('anything'), null);
    });
    test('the screen always sees production / pilot', () => {
        assert.equal(oc.toUi('v2'), 'production');
        assert.equal(oc.toUi('v2-pilot'), 'pilot');
        assert.equal(oc.toUi('pilot'), 'pilot');
    });
    if (saved === undefined) delete process.env.OTA_CHANNEL_SET; else process.env.OTA_CHANNEL_SET = saved;
}

// ═════════════════════════════════════════════════════════════════════════════
//  One day, three channels (utils/day_timeline.js)
// ═════════════════════════════════════════════════════════════════════════════
section('day_timeline');
{
    const { buildDay } = require('../src/utils/day_timeline');
    const at = (hhmm) => new Date(`2026-10-09T${hhmm}:00+05:30`);
    const tap = (hhmm, source = 'biometric') => ({ kind: 'tap', at: at(hhmm), source });
    const fx = (hhmm, action) => ({ kind: 'fixed', at: at(hhmm), action });
    const hm = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
    // Plain shape of a built day: sessions as "in-out", lunch, and the meaning of each event.
    const shape = (day) => ({
        sessions: day.sessions.map((s) => `${s.in === null ? '--' : hm(day.events[s.in].at)}-${s.out === null ? '--' : hm(day.events[s.out].at)}`),
        lunch: `${day.lunchIn === null ? '--' : hm(day.events[day.lunchIn].at)}-${day.lunchOut === null ? '--' : hm(day.events[day.lunchOut].at)}`,
        labels: day.labels,
    });
    const count = { mode: 'count' };
    const seq = (afterLast = 'ignore') => ({ mode: 'sequence', steps: ['punch-in', 'lunch-in', 'lunch-out', 'punch-out'], afterLast });

    test('machine only, unchanged: 1 tap = in, day open', () => {
        assert.deepEqual(shape(buildDay([tap('09:30')], count)), { sessions: ['09:30---'], lunch: '-----', labels: ['punch-in'] });
    });
    test('machine only, unchanged: 3 taps = first in, last out, middle seen', () => {
        assert.deepEqual(shape(buildDay([tap('09:30'), tap('13:00'), tap('18:30')], count)),
            { sessions: ['09:30-18:30'], lunch: '-----', labels: ['punch-in', null, 'punch-out'] });
    });
    test('machine only, unchanged: exactly 4 taps = in / lunch / lunch / out', () => {
        assert.deepEqual(shape(buildDay([tap('18:30'), tap('09:30'), tap('14:00'), tap('13:00')], count)),
            { sessions: ['09:30-18:30'], lunch: '13:00-14:00', labels: ['punch-in', 'lunch-in', 'lunch-out', 'punch-out'] });
    });
    test('phone in 09:30, machine 18:30: the machine tap is the punch-out (was: day left open)', () => {
        assert.deepEqual(shape(buildDay([fx('09:30', 'punch-in'), tap('18:30')], count)),
            { sessions: ['09:30-18:30'], lunch: '-----', labels: ['punch-in', 'punch-out'] });
    });
    test('machine 09:30, face 13:00, face 14:00, phone out 18:30: four events, lunch from the face', () => {
        assert.deepEqual(shape(buildDay([tap('09:30'), tap('13:00', 'lens'), tap('14:00', 'lens'), fx('18:30', 'punch-out')], count)),
            { sessions: ['09:30-18:30'], lunch: '13:00-14:00', labels: ['punch-in', 'lunch-in', 'lunch-out', 'punch-out'] });
    });
    test('machine 16:05, late machine 16:09, phone out 16:31: one session to 16:31, 16:09 only seen', () => {
        assert.deepEqual(shape(buildDay([tap('16:05'), fx('16:31', 'punch-out'), tap('16:09')], count)),
            { sessions: ['16:05-16:31'], lunch: '-----', labels: ['punch-in', null, 'punch-out'] });
    });
    test('...and the same day under the sequence rule: 16:09 is lunch start, never a new punch-in', () => {
        const day = shape(buildDay([tap('16:05'), fx('16:31', 'punch-out'), tap('16:09')], seq('toggle')));
        assert.deepEqual(day.sessions, ['16:05-16:31']);
        assert.ok(!day.labels.slice(1).includes('punch-in'));
    });
    test('phone in, phone Start Lunch 13:00, face 13:45: the face sighting ends lunch', () => {
        assert.deepEqual(shape(buildDay([fx('09:30', 'punch-in'), fx('13:00', 'lunch-in'), tap('13:45', 'lens')], count)),
            { sessions: ['09:30---'], lunch: '13:00-13:45', labels: ['punch-in', 'lunch-in', 'lunch-out'] });
    });
    test('...then a machine tap at 18:30 closes the day', () => {
        assert.deepEqual(shape(buildDay([fx('09:30', 'punch-in'), fx('13:00', 'lunch-in'), tap('13:45', 'lens'), tap('18:30')], count)),
            { sessions: ['09:30-18:30'], lunch: '13:00-13:45', labels: ['punch-in', 'lunch-in', 'lunch-out', 'punch-out'] });
    });
    test('phone in 09:30, machine 13:00 and 14:00 (3 events): lunch not guessed yet, 14:00 provisional out', () => {
        assert.deepEqual(shape(buildDay([fx('09:30', 'punch-in'), tap('13:00'), tap('14:00')], count)),
            { sessions: ['09:30-14:00'], lunch: '-----', labels: ['punch-in', null, 'punch-out'] });
    });
    test('...and a fourth event at 18:30 turns the middle two into lunch', () => {
        assert.deepEqual(shape(buildDay([fx('09:30', 'punch-in'), tap('13:00'), tap('14:00'), tap('18:30')], count)),
            { sessions: ['09:30-18:30'], lunch: '13:00-14:00', labels: ['punch-in', 'lunch-in', 'lunch-out', 'punch-out'] });
    });
    test('a machine tap that arrived late but happened before the app punch-in: the app start wins', () => {
        assert.deepEqual(shape(buildDay([tap('09:10'), fx('09:30', 'punch-in'), fx('13:00', 'lunch-in'), fx('14:00', 'lunch-out')], count)),
            { sessions: ['09:30---'], lunch: '13:00-14:00', labels: [null, 'punch-in', 'lunch-in', 'lunch-out'] });
    });
    test('app sessions S1 and S2 kept, a later tap closes S2', () => {
        const day = shape(buildDay([fx('09:00', 'punch-in'), fx('12:00', 'punch-out'), fx('14:00', 'punch-in'), tap('18:00')], count));
        assert.deepEqual(day.sessions, ['09:00-12:00', '14:00-18:00']);
        assert.equal(day.labels[3], 'punch-out');
    });
    test('a tap after the app closed the day is only seen (no session it could belong to)', () => {
        const day = shape(buildDay([fx('09:00', 'punch-in'), fx('18:00', 'punch-out'), tap('18:05')], count));
        assert.deepEqual(day.sessions, ['09:00-18:00']);
        assert.equal(day.labels[2], null);
    });
    test('machine in/out, then phone punch-in again: two sessions, the machine pair kept', () => {
        assert.deepEqual(shape(buildDay([tap('09:00'), tap('13:00'), fx('14:00', 'punch-in')], count)).sessions, ['09:00-13:00', '14:00---']);
    });
    test('...and a machine tap at 18:00 closes the second session', () => {
        assert.deepEqual(shape(buildDay([tap('09:00'), tap('13:00'), fx('14:00', 'punch-in'), tap('18:00')], count)).sessions,
            ['09:00-13:00', '14:00-18:00']);
    });
    test('after the phone punch-out, two machine taps are a new session; one is only seen', () => {
        assert.deepEqual(shape(buildDay([fx('09:00', 'punch-in'), fx('13:00', 'punch-out'), tap('14:00'), tap('18:00')], count)).sessions,
            ['09:00-13:00', '14:00-18:00']);
        assert.deepEqual(shape(buildDay([fx('09:00', 'punch-in'), fx('13:00', 'punch-out'), tap('13:05')], count)).sessions,
            ['09:00-13:00']);
    });
    test('fixed events are never dropped or relabelled', () => {
        const events = [tap('08:00'), fx('09:00', 'punch-in'), tap('10:00'), fx('11:00', 'lunch-in'), tap('11:30'), fx('12:00', 'lunch-out'), tap('17:00'), fx('18:00', 'punch-out')];
        const day = buildDay(events, count);
        day.events.forEach((e, i) => { if (e.kind === 'fixed') assert.equal(day.labels[i], e.action); });
    });
    test('sequence rule: 2 taps = in, lunch start (the company asked for that order)', () => {
        assert.deepEqual(shape(buildDay([tap('09:30'), tap('13:00')], seq())).labels, ['punch-in', 'lunch-in']);
    });
    test('sequence rule: a lunch started on the phone is not asked for again by the machine', () => {
        assert.deepEqual(shape(buildDay([tap('09:30'), fx('13:00', 'lunch-in'), tap('14:00'), tap('18:30')], seq())).labels,
            ['punch-in', 'lunch-in', 'lunch-out', 'punch-out']);
    });
    test('sequence rule, afterLast ignore: a 5th tap is seen', () => {
        assert.deepEqual(shape(buildDay([tap('09:30'), tap('13:00'), tap('14:00'), tap('18:30'), tap('19:00')], seq())).labels.slice(4), [null]);
    });
    test('sequence rule, afterLast toggle: taps 5 and 6 are a second shift', () => {
        const day = shape(buildDay([tap('09:30'), tap('13:00'), tap('14:00'), tap('18:30'), tap('20:00'), tap('23:00')], seq('toggle')));
        assert.deepEqual(day.sessions, ['09:30-18:30', '20:00-23:00']);
    });
    test('order of arrival never matters, only tap time', () => {
        const a = [fx('09:30', 'punch-in'), tap('13:00'), tap('14:00'), tap('18:30')];
        const b = [tap('18:30'), tap('13:00'), fx('09:30', 'punch-in'), tap('14:00')];
        assert.deepEqual(shape(buildDay(a, count)), shape(buildDay(b, count)));
    });
    test('empty day builds nothing', () => {
        assert.deepEqual(shape(buildDay([], count)), { sessions: [], lunch: '-----', labels: [] });
    });
}

section('Notice board: questions, audience, popups');
{
    const { readAnnouncementInput, readAnswer, inAudience, isPendingFor, questionChangeRefusal } = require('../src/controllers/announcement_controller')._test;
    const NOW = new Date('2026-10-10T06:00:00Z');
    const base = { title: 'Movie', content: 'Sunday 6 pm' };
    test('a plain notice gets no question, no popup, everyone', () => {
        const { data } = readAnnouncementInput(base, false, NOW);
        assert.equal(data.question.kind, 'none');
        assert.deepEqual(data.display, { popup: false, markAsRead: false });
        assert.equal(data.audience.mode, 'all');
    });
    test('yes/no stores Yes and No whatever was sent', () => {
        const { data } = readAnnouncementInput({ ...base, question: { kind: 'yes_no', options: ['x'] } }, false, NOW);
        assert.deepEqual(data.question.options, ['Yes', 'No']);
    });
    test('pick-one needs two distinct choices', () => {
        assert.ok(readAnnouncementInput({ ...base, question: { kind: 'single', options: ['A', ' '] } }, false, NOW).error);
        assert.ok(readAnnouncementInput({ ...base, question: { kind: 'single', options: ['A', 'a'] } }, false, NOW).error);
        assert.deepEqual(readAnnouncementInput({ ...base, question: { kind: 'multiple', options: [' A ', 'B'] } }, false, NOW).data.question.options, ['A', 'B']);
    });
    test('number: whole numbers, min defaults to 0, min <= max', () => {
        const q = readAnnouncementInput({ ...base, question: { kind: 'number', max: 9, unit: 'passes' } }, false, NOW).data.question;
        assert.equal(q.min, 0); assert.equal(q.max, 9); assert.equal(q.unit, 'passes');
        assert.ok(readAnnouncementInput({ ...base, question: { kind: 'number', min: 5, max: 2 } }, false, NOW).error);
        assert.ok(readAnnouncementInput({ ...base, question: { kind: 'number', max: 2.5 } }, false, NOW).error);
    });
    test('a new notice cannot close in the past; an edit can close it now', () => {
        assert.ok(readAnnouncementInput({ ...base, closesAt: '2026-10-09T00:00:00Z' }, false, NOW).error);
        assert.ok(readAnnouncementInput({ closesAt: '2026-10-09T00:00:00Z' }, true, NOW).data.closesAt);
    });
    test('audience needs at least one valid id unless everyone', () => {
        assert.ok(readAnnouncementInput({ ...base, audience: { mode: 'branches', ids: [] } }, false, NOW).error);
        assert.ok(readAnnouncementInput({ ...base, audience: { mode: 'branches', ids: ['nope'] } }, false, NOW).error);
        assert.ok(readAnnouncementInput({ ...base, audience: { mode: 'branches', ids: [{ $ne: null }] } }, false, NOW).error);
    });
    test('answers are checked against the question', () => {
        const yn = { kind: 'yes_no', options: ['Yes', 'No'] };
        assert.deepEqual(readAnswer(yn, { choices: [0] }).data, { choices: [0] });
        assert.ok(readAnswer(yn, { choices: [0, 1] }).error);
        assert.ok(readAnswer(yn, { choices: [2] }).error);
        assert.deepEqual(readAnswer({ kind: 'multiple', options: ['a', 'b', 'c'] }, { choices: [2, 0, 2] }).data, { choices: [0, 2] });
        const num = { kind: 'number', min: 0, max: 9 };
        assert.deepEqual(readAnswer(num, { number: 4 }).data, { number: 4 });
        assert.ok(readAnswer(num, { number: 10 }).error);
        assert.ok(readAnswer(num, { number: -1 }).error);
        assert.ok(readAnswer(num, { number: 1.5 }).error);
    });
    test('audience: branch (primary or extra), department, shift, hand-picked', () => {
        const u = { _id: 'e1', branchId: 'b1', branchIds: ['b2'], departmentId: 'd1', shiftId: 's1' };
        assert.ok(inAudience({ audience: { mode: 'branches', ids: ['b2'] } }, u));
        assert.ok(!inAudience({ audience: { mode: 'branches', ids: ['b9'] } }, u));
        assert.ok(inAudience({ audience: { mode: 'departments', ids: ['d1'] } }, u));
        assert.ok(inAudience({ audience: { mode: 'shifts', ids: ['s1'] } }, u));
        assert.ok(inAudience({ audience: { mode: 'employees', ids: ['e1'] } }, u));
        assert.ok(inAudience({}, u));
    });
    test('popup: only when ticked, until answered / read / seen', () => {
        const created = new Date(NOW.getTime() - 864e5);
        const plain = { createdAt: created, display: { popup: true }, question: { kind: 'none' } };
        assert.ok(isPendingFor(plain, null, NOW));
        assert.ok(!isPendingFor(plain, { seenAt: NOW }, NOW));
        assert.ok(!isPendingFor({ ...plain, display: { popup: false } }, null, NOW));
        const ack = { ...plain, display: { popup: true, markAsRead: true } };
        assert.ok(isPendingFor(ack, { seenAt: NOW }, NOW));
        assert.ok(!isPendingFor(ack, { seenAt: NOW, readAt: NOW }, NOW));
        const poll = { ...plain, question: { kind: 'yes_no' } };
        assert.ok(isPendingFor(poll, { seenAt: NOW }, NOW));
        assert.ok(!isPendingFor(poll, { answeredAt: NOW }, NOW));
        assert.ok(!isPendingFor({ ...poll, closesAt: new Date(NOW.getTime() - 1000) }, null, NOW), 'a closed poll stops asking');
        assert.ok(!isPendingFor({ ...plain, createdAt: new Date(NOW.getTime() - 40 * 864e5) }, null, NOW), 'old popups stop');
    });
    test('after answers, choices can be added at the end but not changed', () => {
        const old = { kind: 'single', options: ['A', 'B'] };
        assert.equal(questionChangeRefusal(old, { kind: 'single', options: ['A', 'B', 'C'] }, 3), null);
        assert.ok(questionChangeRefusal(old, { kind: 'single', options: ['B', 'A'] }, 3));
        assert.ok(questionChangeRefusal(old, { kind: 'number' }, 1));
        assert.equal(questionChangeRefusal(old, { kind: 'number' }, 0), null);
    });
}

// ═════════════════════════════════════════════════════════════════════════════
//  Summary
// ═════════════════════════════════════════════════════════════════════════════

// The lock tests are asynchronous, so they run here, one after another, before the totals.
// ── Per-shift minimum hours (halfDayMinHours): Late is a flag, Half Day is hours ──
const { determineHalfDayStatus: gradeHalf } = require('../src/utils/attendance_helpers');
const MIN6_SHIFT = { startTime: '09:30', endTime: '18:30', halfDayLatePunchInMin: 10, halfDayEarlyPunchOutMin: 5, halfDayMinHours: 6, lunch: { mode: 'inherit' } };
const MIN6_SETTINGS = { attendance: { minLunch: 60 } };
const mkMin6Day = (inH, inM, outH, outM) => {
    const pIn = new Date(T(inH, inM)), pOut = new Date(T(outH, outM));
    return { date: new Date(SEP16_IST_MIDNIGHT), punchIn: pIn, punchOut: pOut, shifts: [{ punchIn: pIn, punchOut: pOut }] };
};

test('halfDayMinHours: 09:46 arrival working 7h44m is Late but a Full Day', () => {
    const att = mkMin6Day(9, 46, 18, 30);
    assert.equal(isLatePunchIn(att.punchIn, MIN6_SHIFT, MIN6_SETTINGS), true);
    assert.equal(gradeDay(att, MIN6_SHIFT, MIN6_SETTINGS), 'present');
    const r = gradeHalf({ punchIn: att.punchIn, punchOut: att.punchOut, totalWorkMs: computeWorkedMs(att, MIN6_SHIFT, MIN6_SETTINGS), shift: MIN6_SHIFT }, MIN6_SETTINGS);
    assert.equal(r.status, 'present');
});

test('halfDayMinHours: 09:40 is on time, 09:41 is late (10 min grace)', () => {
    assert.equal(isLatePunchIn(new Date(T(9, 40)), MIN6_SHIFT, MIN6_SETTINGS), false);
    assert.equal(isLatePunchIn(new Date(T(9, 41)), MIN6_SHIFT, MIN6_SETTINGS), true);
});

test('halfDayMinHours: under 6 net hours is a Half Day, and still Late', () => {
    const att = mkMin6Day(9, 46, 15, 30); // 5h44m - 1h lunch = 4h44m
    assert.equal(gradeDay(att, MIN6_SHIFT, MIN6_SETTINGS), 'half-day');
    assert.equal(requiredWorkMs(MIN6_SHIFT, MIN6_SETTINGS, att.punchIn), 6 * 3600000);
});

const LATE1H_SHIFT = { ...MIN6_SHIFT, halfDayLateAfterMin: 60 };

test('halfDayLateAfterMin: 1h00m exactly is still on the line, 1h01m is a Half Day', () => {
    const { isHalfDayLateArrival } = require('../src/utils/attendance_helpers');
    assert.equal(isHalfDayLateArrival(new Date(T(10, 30)), LATE1H_SHIFT), false);
    assert.equal(isHalfDayLateArrival(new Date(T(10, 31)), LATE1H_SHIFT), true);
    assert.equal(isHalfDayLateArrival(new Date(T(10, 31)), MIN6_SHIFT), false); // rule off
});

test('halfDayLateAfterMin: 10:45 arrival is a Half Day even with a full day of hours', () => {
    const att = mkMin6Day(10, 45, 18, 30); // 7h45m - 1h = 6h45m, over the 6h bar
    assert.equal(gradeDay(att, LATE1H_SHIFT, MIN6_SETTINGS), 'half-day');
    const r = gradeHalf({ punchIn: att.punchIn, punchOut: att.punchOut, totalWorkMs: computeWorkedMs(att, LATE1H_SHIFT, MIN6_SETTINGS), shift: LATE1H_SHIFT }, MIN6_SETTINGS);
    assert.equal(r.status, 'half-day');
    assert.match(r.remarksAppend, /Late arrival over 60 min/);
    assert.equal(isLatePunchIn(att.punchIn, LATE1H_SHIFT, MIN6_SETTINGS), true);
});

test('halfDayLateAfterMin: 10:00 arrival with full hours stays Present (Late only)', () => {
    const att = mkMin6Day(10, 0, 18, 30);
    assert.equal(gradeDay(att, LATE1H_SHIFT, MIN6_SETTINGS), 'present');
});

test('halfDayMinHours off (0) leaves the span-based bar untouched', () => {
    const shift = { ...MIN6_SHIFT, halfDayMinHours: 0, halfDayLatePunchInMin: 5 };
    assert.equal(requiredWorkMs(shift, MIN6_SETTINGS, new Date(T(9, 46))), 7 * 3600000 + 50 * 60000);
});

// ── Flexible hours (Shift.flexibleHours): count every minute, no Late ─────────
section('flexible hours');
{
    const { isFlexibleShift, isHalfDayLateArrival } = require('../src/utils/attendance_helpers');
    const { isAfterShiftEnd } = require('../src/utils/shift_status');
    const { correctionProblem } = require('../src/utils/punch_correction');
    // Ayush's shift in production, and Fuerte's company rules.
    const FIXED = { startTime: '09:00', endTime: '18:00', halfDayLatePunchInMin: 5, halfDayEarlyPunchOutMin: 5, fullDayMins: 480, lunch: { mode: 'from_punches', minMins: 0, maxMins: 160 } };
    const FLEX = { ...FIXED, flexibleHours: true };
    const CO = { attendance: { minLunch: 60, lateGrace: 15, earlyGrace: 5, halfDayRules: { method: 'both', bothLogic: 'or', cutoffTime: '09:35', minHours: 8, deductLunch: true } } };
    const H = (ms) => Math.round(ms / 60000);
    const day = (sessions, lunch) => {
        const s = sessions.map(([a, b, c, d]) => ({ punchIn: new Date(T(a, b)), punchOut: new Date(T(c, d)) }));
        return {
            date: new Date(SEP16_IST_MIDNIGHT), punchIn: s[0].punchIn, punchOut: s[s.length - 1].punchOut, shifts: s,
            lunchInTime: lunch ? new Date(T(lunch[0], lunch[1])) : null, lunchOutTime: lunch ? new Date(T(lunch[2], lunch[3])) : null,
        };
    };
    const grade = (att, shift) => {
        const worked = computeWorkedMs(att, shift, CO);
        const r = gradeHalf({ punchIn: att.punchIn, punchOut: att.punchOut, totalWorkMs: worked, lunchInTime: att.lunchInTime, lunchOutTime: att.lunchOutTime, shift }, CO);
        const g = gradeDay(att, shift, CO);
        return { mins: H(worked), status: g === 'half-day' ? 'half-day' : r.status, remarks: r.remarksAppend };
    };

    test('only a real true switches it on (absent, false and "true" stay off)', () => {
        assert.equal(isFlexibleShift(FLEX), true);
        assert.equal(isFlexibleShift(FIXED), false);
        assert.equal(isFlexibleShift({ ...FIXED, flexibleHours: false }), false);
        assert.equal(isFlexibleShift({ ...FIXED, flexibleHours: 'true' }), false);
        assert.equal(isFlexibleShift(null), false);
    });

    test('19 Oct (in 09:34, out 19:18, 1h34m lunch): Half Day on the fixed shift, Full Day on flexible', () => {
        const att = day([[9, 34, 19, 18]], [12, 34, 14, 8]);
        const fixed = grade(att, FIXED);
        assert.equal(fixed.mins, 6 * 60 + 52); // 09:34-18:00 minus lunch
        assert.equal(fixed.status, 'half-day');
        const flex = grade(att, FLEX);
        assert.equal(flex.mins, 8 * 60 + 10); // 09:34-19:18 minus lunch
        assert.equal(flex.status, 'present');
    });

    test('time before the start counts too, across several sessions', () => {
        const att = day([[7, 0, 9, 0], [10, 0, 16, 0]]);
        assert.equal(grade(att, FIXED).mins, 6 * 60); // 07:00-09:00 dropped
        assert.equal(grade(att, FLEX).mins, 8 * 60);
        assert.equal(computeSessionWorkMs(att.shifts[0], att, FLEX), 2 * 3600000);
        assert.equal(computeSessionWorkMs(att.shifts[0], att, FIXED), 0);
    });

    test('nobody on it is Late; the fixed shift still marks 09:30 late', () => {
        assert.equal(isLatePunchIn(new Date(T(9, 30)), FIXED, CO), true);
        assert.equal(isLatePunchIn(new Date(T(9, 30)), FLEX, CO), false);
        assert.equal(isLatePunchIn(new Date(T(13, 0)), FLEX, CO), false);
    });

    test('the Full Day bar is the same number with or without it', () => {
        assert.equal(requiredWorkMs(FLEX, CO, new Date(T(9, 0))), requiredWorkMs(FIXED, CO, new Date(T(9, 0))));
        assert.equal(H(requiredWorkMs(FLEX, CO, new Date(T(9, 0)))), 470); // 480 - 5 - 5
    });

    test('short hours are still a Half Day, with no late/early remark', () => {
        const r = grade(day([[9, 40, 15, 0]]), FLEX);
        assert.equal(r.status, 'half-day');
        assert.match(r.remarks, /Short hours for shift/);
        assert.doesNotMatch(r.remarks, /Late punch-in|Early punch-out/);
    });

    test('company Half-Day Rules cut-off (09:35) does not apply, even with no shift grace', () => {
        const noGraceFixed = { ...FIXED, halfDayLatePunchInMin: 0, halfDayEarlyPunchOutMin: 0, endTime: '19:00' };
        const noGraceFlex = { ...noGraceFixed, flexibleHours: true };
        const att = day([[10, 0, 19, 0]]); // 9h, no lunch punched
        assert.equal(grade(att, noGraceFixed).status, 'half-day'); // company: after 09:35
        assert.equal(grade(att, noGraceFlex).status, 'present');
    });

    test('"Half Day if later than" (halfDayLateAfterMin) is ignored on flexible', () => {
        const late = day([[11, 0, 19, 30]]);
        assert.equal(isHalfDayLateArrival(late.punchIn, { ...FIXED, halfDayLateAfterMin: 60 }), true);
        assert.equal(isHalfDayLateArrival(late.punchIn, { ...FLEX, halfDayLateAfterMin: 60 }), false);
        assert.equal(grade(late, { ...FLEX, halfDayLateAfterMin: 60 }).status, 'present');
    });

    test('lunch rules still apply: a fixed-length lunch is still deducted', () => {
        const flexFixedLunch = { ...FLEX, lunch: { mode: 'fixed_duration', durationMins: 60 } };
        assert.equal(grade(day([[9, 0, 19, 0]]), flexFixedLunch).mins, 9 * 60);
    });

    test('punch-in stays open after the usual end time', () => {
        assert.equal(isAfterShiftEnd(FIXED, new Date(T(19, 0))), true);
        assert.equal(isAfterShiftEnd(FLEX, new Date(T(19, 0))), false);
    });

    test('forgot-to-punch requests are bounded by the day, not the shift times', () => {
        const att = day([[9, 30, 18, 0]]);
        const now = new Date(T(23, 0));
        const outAt = (shift, h, m) => correctionProblem({ field: 'punchOut', requested: new Date(T(h, m)), attendance: att, shift, now });
        const inAt = (shift, h, m) => correctionProblem({ field: 'punchIn', requested: new Date(T(h, m)), attendance: att, shift, now });
        assert.match(outAt(FIXED, 19, 30), /shift ends/);
        assert.equal(outAt(FLEX, 19, 30), null);
        assert.match(inAt(FIXED, 8, 0), /shift starts/);
        assert.equal(inAt(FLEX, 8, 0), null);
        assert.ok(inAt(FLEX, 9, 45), 'still has to be before the recorded punch-in');
        // Past midnight: allowed until the nightly close (04:00), like the punch-out itself.
        const ask = (h, m) => correctionProblem({ field: 'punchOut', requested: new Date(T(h, m)), attendance: att, shift: FLEX, now: new Date(T(30, 0)) });
        assert.equal(ask(24 + 1, 0), null);
        assert.match(ask(24 + 5, 0), /same day/);
        assert.match(correctionProblem({ field: 'punchOut', requested: new Date(T(24 + 1, 0)), attendance: att, shift: FIXED, now: new Date(T(30, 0)) }), /shift ends/);
    });

    // ── Edge cases, written before the code (TDD, 31 Oct) ──────────────────
    test('bad data: a session that ends before it starts is never extra pay on flexible', () => {
        // Punch-out stored earlier than the punch-in (seen in real rows). The
        // fixed rule clamps it to nothing; flexible must not read it as a
        // 15-hour "past midnight" session.
        const att = day([[18, 0, 9, 0]]);
        assert.equal(computeSessionWorkMs(att.shifts[0], att, FIXED), 0);
        assert.equal(computeSessionWorkMs(att.shifts[0], att, FLEX), computeSessionWorkMs(att.shifts[0], att, FIXED));
        assert.equal(computeWorkedMs(att, FLEX, CO), computeWorkedMs(att, FIXED, CO));
    });

    const NIGHT = { startTime: '22:00', endTime: '06:00', halfDayLatePunchInMin: 5, halfDayEarlyPunchOutMin: 5, fullDayMins: 480, lunch: { mode: 'none' } };
    const NIGHT_FLEX = { ...NIGHT, flexibleHours: true };
    const nightDay = () => {
        const pIn = new Date(T(21, 30)), pOut = new Date(T(24 + 7, 30)); // 21:30 to 07:30 next morning
        return { date: new Date(SEP16_IST_MIDNIGHT), punchIn: pIn, punchOut: pOut, shifts: [{ punchIn: pIn, punchOut: pOut }] };
    };

    test('night shift: flexible counts 21:30 to 07:30 in full, the fixed rule only 22:00 to 06:00', () => {
        assert.equal(H(computeWorkedMs(nightDay(), NIGHT, CO)), 8 * 60);
        assert.equal(H(computeWorkedMs(nightDay(), NIGHT_FLEX, CO)), 10 * 60);
        assert.equal(isLatePunchIn(new Date(T(22, 30)), NIGHT_FLEX, CO), false);
    });

    test('night shift: forgot-to-punch-out at 07:30 the next morning is allowed on flexible', () => {
        const att = { ...nightDay(), punchOut: null, shifts: [{ punchIn: new Date(T(21, 30)), punchOut: null }] };
        const ask = (shift, h, m) => correctionProblem({ field: 'punchOut', requested: new Date(T(h, m)), attendance: att, shift, now: new Date(T(24 + 20, 0)) });
        assert.match(ask(NIGHT, 24 + 7, 30), /shift ends/);
        assert.equal(ask(NIGHT_FLEX, 24 + 7, 30), null);
        // Still bounded: the next afternoon is not this night's punch-out.
        assert.match(ask(NIGHT_FLEX, 24 + 15, 0), /same day/);
    });

    // ── Fixes from the break-it report (31 Oct), tests written first ────────
    test('break #1: a forgotten punch-out closed by the system counts only the shift hours on flexible', () => {
        const sys = day([[0, 5, 18, 0]]);
        sys.shifts[0].closeReason = 'shift_end';
        assert.equal(H(computeWorkedMs(sys, FLEX, CO)), 9 * 60); // 09:00-18:00, like the fixed rule
        assert.equal(H(computeSessionWorkMs(sys.shifts[0], sys, FLEX)), 9 * 60);
        const real = day([[0, 5, 18, 0]]);
        real.shifts[0].closeReason = 'manual'; // punched out by the person: every minute counts
        assert.equal(H(computeWorkedMs(real, FLEX, CO)), 17 * 60 + 55);
    });

    test('break #2: just after midnight, a flexible day shift\'s open day is still yesterday', () => {
        const { flexibleCarryDayStart } = require('../src/utils/working_day');
        const yesterdayStart = SEP16_IST_MIDNIGHT - DAY_MS;
        assert.equal(flexibleCarryDayStart(FLEX, new Date(T(1, 0)))?.getTime(), yesterdayStart);
        assert.equal(flexibleCarryDayStart(FLEX, new Date(T(4, 30))), null, 'after 04:00 it is a new day');
        assert.equal(flexibleCarryDayStart(FIXED, new Date(T(1, 0))), null, 'fixed shifts unchanged');
        assert.equal(flexibleCarryDayStart(NIGHT_FLEX, new Date(T(1, 0))), null, 'night shifts keep their own rule');
        assert.equal(flexibleCarryDayStart({ ...FLEX, startTime: '02:00', endTime: '11:00' }, new Date(T(3, 0))), null, 'not once today\'s shift has started');
    });

    test('break #3: overlapping sessions are counted once, on every shift', () => {
        const ov = day([[9, 0, 19, 0], [10, 0, 20, 0]]);
        assert.equal(H(computeWorkedMs(ov, FIXED, CO)), 9 * 60);  // was 17 h
        assert.equal(H(computeWorkedMs(ov, FLEX, CO)), 11 * 60);  // was 20 h
        const inside = day([[9, 0, 18, 0], [12, 0, 13, 0]]);
        assert.equal(H(computeWorkedMs(inside, FIXED, CO)), 9 * 60);
        const apart = day([[9, 0, 13, 0], [14, 0, 18, 0]]); // the normal case is untouched
        assert.equal(H(computeWorkedMs(apart, FIXED, CO)), 8 * 60);
        assert.equal(H(computeWorkedMs(apart, FLEX, CO)), 8 * 60);
    });

    test('break #3: a lunch window is deducted once even when sessions overlap', () => {
        const shift = { ...FIXED, lunch: { mode: 'fixed_window', startTime: '13:00', endTime: '14:00' } };
        assert.equal(H(computeWorkedMs(day([[9, 0, 18, 0], [10, 0, 18, 0]]), shift, CO)), 8 * 60);
        assert.equal(H(computeWorkedMs(day([[9, 0, 18, 0]]), shift, CO)), 8 * 60);
    });

    test('mid-day switch: closing a day on a flexible shift clears an earlier Late mark', () => {
        const { dropLateOnFlexible } = require('../src/utils/shift_status');
        const a = { status: 'late', wasLate: true };
        dropLateOnFlexible(a, FLEX);
        assert.deepEqual(a, { status: 'present', wasLate: false });
        const b = { status: 'late', wasLate: true };
        dropLateOnFlexible(b, FIXED);
        assert.deepEqual(b, { status: 'late', wasLate: true }, 'fixed shifts keep it');
        const c = { status: 'half-day', wasLate: true };
        dropLateOnFlexible(c, FLEX);
        assert.deepEqual(c, { status: 'half-day', wasLate: false });
    });
}

section('lunch taken outside, and hourly pay');
{
    const { workedMsForPay } = require('../src/utils/shift_status');
    // Offixnest (Nov 2026): 09:00-20:30, a fixed 45 min lunch for everyone. Staff
    // without a tiffin punch out, eat outside and punch back in.
    const OFFIX = { startTime: '09:00', endTime: '20:30', flexibleHours: true, fullDayMins: 570, lunch: { mode: 'fixed_duration', durationMins: 45 } };
    const FIXED45 = { ...OFFIX, flexibleHours: false };
    const CO = { attendance: { minLunch: 30 } };
    const H = (ms) => Math.round(ms / 60000);
    const day = (sessions, lunch) => {
        const s = sessions.map(([a, b, c, d]) => ({ punchIn: new Date(T(a, b)), punchOut: new Date(T(c, d)) }));
        return {
            date: new Date(SEP16_IST_MIDNIGHT), punchIn: s[0].punchIn, punchOut: s[s.length - 1].punchOut, shifts: s,
            lunchInTime: lunch ? new Date(T(lunch[0], lunch[1])) : null, lunchOutTime: lunch ? new Date(T(lunch[2], lunch[3])) : null,
        };
    };

    test('one session, no punched lunch: the fixed 45 min is deducted (unchanged)', () => {
        assert.equal(H(computeWorkedMs(day([[9, 0, 20, 30]]), OFFIX, CO)), 11 * 60 + 30 - 45);
        assert.equal(H(computeWorkedMs(day([[9, 0, 20, 30]]), FIXED45, CO)), 11 * 60 + 30 - 45);
    });

    test('punched out 60 min for lunch: nothing more is deducted (was 45 min on top)', () => {
        const att = day([[9, 0, 13, 0], [14, 0, 20, 30]]);
        assert.equal(H(computeWorkedMs(att, OFFIX, CO)), 10 * 60 + 30);
        assert.equal(H(computeWorkedMs(att, FIXED45, CO)), 10 * 60 + 30);
    });

    test('punched out only 30 min: the other 15 min of the 45 are deducted', () => {
        const att = day([[9, 0, 13, 0], [13, 30, 20, 30]]);
        assert.equal(H(computeWorkedMs(att, OFFIX, CO)), 11 * 60 - 15);
    });

    test('company minimum (inherit): time already away counts toward it', () => {
        const SH = { startTime: '09:00', endTime: '18:00' };
        assert.equal(H(computeWorkedMs(day([[9, 0, 13, 0], [13, 45, 18, 0]]), SH, CO)), 8 * 60 + 15);   // away 45 >= 30
        assert.equal(H(computeWorkedMs(day([[9, 0, 13, 0], [13, 10, 18, 0]]), SH, CO)), 8 * 60 + 50 - 20); // away 10, 20 more
        assert.equal(H(computeWorkedMs(day([[9, 0, 18, 0]], [13, 0, 13, 40]), SH, CO)), 9 * 60 - 40);   // punched lunch, unchanged
    });

    test('hourly pay counts the hours the day was credited, not punch-in to last punch-out', () => {
        const days = [
            day([[9, 0, 13, 0], [14, 0, 20, 30]]),           // 10h30
            day([[9, 0, 20, 30]]),                            // 10h45 (45 min lunch)
            { ...day([[9, 0, 9, 1]]), shifts: [{ punchIn: new Date(T(9, 0)) }], punchOut: null }, // still open: 0
        ];
        assert.equal(H(workedMsForPay(days, OFFIX, CO)), 10 * 60 + 30 + 10 * 60 + 45);
        assert.equal(workedMsForPay([], OFFIX, CO), 0);
    });
}

section('GPS-off penalty');
{
    const { gpsOffIncidents, worstPerDay } = require('../src/utils/gps_penalty');
    const ev = (type, h, m) => ({ type, at: new Date(T(h, m)) });
    const ses = (a, b, c, d) => ({ punchIn: new Date(T(a, b)), punchOut: c === null ? null : new Date(T(c, d)) });
    const M = (i) => i.map((x) => x.minutes);

    test('off 13:00, on 13:30 inside the day: one 30-minute incident', () => {
        const r = gpsOffIncidents([ev('gps_off', 13, 0), ev('gps_on', 13, 30)], [ses(9, 0, 18, 0)], { graceMinutes: 10 });
        assert.deepEqual(M(r), [30]);
        assert.equal(r[0].offAt.getTime(), T(13, 0));
    });

    test('shorter than the grace is ignored', () => {
        assert.deepEqual(gpsOffIncidents([ev('gps_off', 13, 0), ev('gps_on', 13, 9)], [ses(9, 0, 18, 0)], { graceMinutes: 10 }), []);
    });

    test('only the on-duty part counts: off at lunch while punched out is not a penalty', () => {
        const days = [ses(9, 0, 13, 0), ses(14, 0, 18, 0)];
        assert.deepEqual(gpsOffIncidents([ev('gps_off', 13, 5), ev('gps_on', 13, 55)], days, { graceMinutes: 10 }), []);
        // Off 12:50 to 14:20: 10 min before the punch-out and 20 after the punch-in.
        assert.deepEqual(M(gpsOffIncidents([ev('gps_off', 12, 50), ev('gps_on', 14, 20)], days, { graceMinutes: 10 })), [10, 20]);
    });

    test('off after punch-out is not a penalty; already off at punch-in counts from the punch-in', () => {
        assert.deepEqual(gpsOffIncidents([ev('gps_off', 18, 30), ev('gps_on', 21, 0)], [ses(9, 0, 18, 0)], { graceMinutes: 10 }), []);
        assert.deepEqual(M(gpsOffIncidents([ev('gps_off', 8, 0), ev('gps_on', 9, 40)], [ses(9, 0, 18, 0)], { graceMinutes: 10 })), [40]);
    });

    test('never switched back on: counts until punch-out; still on duty and still off: not yet', () => {
        assert.deepEqual(M(gpsOffIncidents([ev('gps_off', 16, 0)], [ses(9, 0, 18, 0)], { graceMinutes: 10 })), [120]);
        assert.deepEqual(gpsOffIncidents([ev('gps_off', 16, 0)], [ses(9, 0, null)], { graceMinutes: 10 }), []);
    });

    test('repeated off reports keep the first; an on without an off is ignored', () => {
        const r = gpsOffIncidents([ev('gps_on', 10, 0), ev('gps_off', 11, 0), ev('gps_off', 11, 20), ev('gps_on', 11, 45)], [ses(9, 0, 18, 0)], { graceMinutes: 10 });
        assert.deepEqual(M(r), [45]);
    });

    test('events out of order are sorted by their own time', () => {
        assert.deepEqual(M(gpsOffIncidents([ev('gps_on', 13, 30), ev('gps_off', 13, 0)], [ses(9, 0, 18, 0)], { graceMinutes: 10 })), [30]);
    });

    test('several in one day: one penalty, the longest', () => {
        const r = gpsOffIncidents([ev('gps_off', 10, 0), ev('gps_on', 10, 20), ev('gps_off', 15, 0), ev('gps_on', 15, 50)], [ses(9, 0, 18, 0)], { graceMinutes: 10 });
        const d = worstPerDay(r);
        assert.equal(d.length, 1);
        assert.equal(d[0].minutes, 50);
        assert.equal(d[0].dayKey, istDateKey(new Date(T(15, 0))));
    });
}

// ── Count time after shift end (Shift.countAfterEnd): start fenced, end real ──
section('count time after shift end');
{
    const { countsAfterShiftEnd } = require('../src/utils/attendance_helpers');
    const { correctionProblem } = require('../src/utils/punch_correction');
    // Fuerte's two shifts in production (30 Nov 2026).
    const MORNING = { startTime: '09:30', endTime: '18:30', halfDayLatePunchInMin: 5, halfDayEarlyPunchOutMin: 5, lunch: { mode: 'fixed_duration', durationMins: 60 } };
    const KRINA = { startTime: '09:30', endTime: '18:00', halfDayLatePunchInMin: 5, halfDayEarlyPunchOutMin: 5, lunch: { mode: 'fixed_duration', durationMins: 30 } };
    const AE = (s) => ({ ...s, countAfterEnd: true });
    const CO = { attendance: { minLunch: 60, lateGrace: 15, earlyGrace: 5, halfDayRules: { method: 'both', bothLogic: 'or', cutoffTime: '09:35', minHours: 8, deductLunch: true } } };
    const H = (ms) => Math.round(ms / 60000);
    const day = (sessions, extra = {}) => {
        const s = sessions.map(([a, b, c, d]) => ({ punchIn: new Date(T(a, b)), punchOut: new Date(T(c, d)), ...extra }));
        return { date: new Date(SEP16_IST_MIDNIGHT), punchIn: s[0].punchIn, punchOut: s[s.length - 1].punchOut, shifts: s };
    };
    const mins = (att, shift) => H(computeWorkedMs(att, shift, CO));

    test('only a real true switches it on, and never together with flexible hours', () => {
        assert.equal(countsAfterShiftEnd(AE(MORNING)), true);
        assert.equal(countsAfterShiftEnd(MORNING), false);
        assert.equal(countsAfterShiftEnd({ ...MORNING, countAfterEnd: 'true' }), false);
        assert.equal(countsAfterShiftEnd({ ...AE(MORNING), flexibleHours: true }), false);
        assert.equal(countsAfterShiftEnd(null), false);
    });

    test('in 09:00, out 18:36 on Morning: counted from 09:30 to 18:36 (8h06m), the fixed rule caps at 8h', () => {
        const att = day([[9, 0, 18, 36]]);
        assert.equal(mins(att, MORNING), 8 * 60);
        assert.equal(mins(att, AE(MORNING)), 8 * 60 + 6);
    });

    test('Krina 28 Nov (09:23-18:37 on krinamam): 8h37m instead of 8h', () => {
        const att = day([[9, 23, 18, 37]]);
        assert.equal(mins(att, KRINA), 8 * 60);
        assert.equal(mins(att, AE(KRINA)), 8 * 60 + 37);
    });

    test('arriving early still earns nothing; leaving at the end is unchanged', () => {
        assert.equal(mins(day([[7, 0, 18, 30]]), AE(MORNING)), 8 * 60);
        assert.equal(mins(day([[9, 30, 17, 0]]), AE(MORNING)), mins(day([[9, 30, 17, 0]]), MORNING));
    });

    test('Late is still marked from the shift start', () => {
        for (const [h, m] of [[9, 30], [9, 40], [11, 0]]) {
            assert.equal(isLatePunchIn(new Date(T(h, m)), AE(MORNING), CO), isLatePunchIn(new Date(T(h, m)), MORNING, CO));
        }
        assert.equal(isLatePunchIn(new Date(T(11, 0)), AE(MORNING), CO), true);
    });

    test('Full Day bar unchanged; staying late can make up a late arrival', () => {
        assert.equal(requiredWorkMs(AE(MORNING), CO, new Date(T(12, 0))), requiredWorkMs(MORNING, CO, new Date(T(12, 0))));
        const att = day([[10, 30, 19, 30]]); // 10:30-19:30 minus 1 h lunch = 8 h
        assert.equal(gradeDay(att, MORNING, CO), 'half-day'); // 7 h counted
        assert.equal(gradeDay(att, AE(MORNING), CO), 'present');
    });

    test('a session the 04:00 job closed still stops at the shift end', () => {
        const att = day([[9, 30, 20, 0]], { closeReason: 'shift_end' });
        assert.equal(mins(att, AE(MORNING)), 8 * 60);
    });

    test('bad data (punch-out stored before punch-in) is never extra time', () => {
        const att = { date: new Date(SEP16_IST_MIDNIGHT), punchIn: new Date(T(18, 0)), punchOut: new Date(T(9, 0)), shifts: [{ punchIn: new Date(T(18, 0)), punchOut: new Date(T(9, 0)) }] };
        assert.ok(computeWorkedMs(att, AE(MORNING), CO) <= computeWorkedMs(att, MORNING, CO));
    });

    test('forgot-to-punch-out: 19:00 allowed when time after the end counts, refused otherwise; next day refused', () => {
        const att = { date: new Date(SEP16_IST_MIDNIGHT), punchIn: new Date(T(9, 30)), shifts: [{ punchIn: new Date(T(9, 30)) }] };
        const now = new Date(T(23, 59) + 2 * 24 * 3600000);
        const ask = (h, m, shift) => correctionProblem({ field: 'punchOut', requested: new Date(T(h, m)), attendance: att, shift, now });
        assert.equal(ask(19, 0, AE(MORNING)), null);
        assert.match(ask(19, 0, MORNING), /shift ends/);
        assert.equal(ask(18, 0, AE(MORNING)), null);
        assert.match(String(ask(24 + 1, 0, AE(MORNING))), /same day/);
    });
}

section('Blank (black) punch selfie is refused');
{
    const jpegjs = require('jpeg-js');
    const { isBlankPhoto } = require('../src/utils/blank_photo');
    // Builds a 320x240 JPEG data URL; paint(x, y) returns grey level 0..255.
    const photo = (paint) => {
        const w = 320, h = 240, data = Buffer.alloc(w * h * 4);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const v = paint(x, y), i = (y * w + x) * 4;
            data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
        }
        return 'data:image/jpeg;base64,' + jpegjs.encode({ data, width: w, height: h }, 60).data.toString('base64');
    };
    test('all-black frame (camera not started) is blank', () => {
        assert.equal(isBlankPhoto(photo(() => 0)), true);
    });
    test('near-black sensor noise is still blank', () => {
        assert.equal(isBlankPhoto(photo((x, y) => (x * 7 + y * 13) % 9)), true);
    });
    test('dark room with a lit face/light is NOT blank', () => {
        assert.equal(isBlankPhoto(photo((x, y) => (x > 120 && x < 200 && y > 60 && y < 160 ? 60 : 4))), false);
    });
    test('ordinary photo is NOT blank', () => {
        assert.equal(isBlankPhoto(photo((x, y) => 80 + ((x + y) % 120))), false);
    });
    test('non-JPEG or unreadable photo is let through, never refused on a guess', () => {
        assert.equal(isBlankPhoto('data:image/png;base64,iVBORw0KGgo='), false);
        assert.equal(isBlankPhoto('data:image/jpeg;base64,AAAA'), false);
        assert.equal(isBlankPhoto(null), false);
    });
}


// ── Close-only scheduler (CLOSE_ONLY_AT): the new server closes forgotten ──
// punch-outs before the frozen server's 04:00 job, and runs nothing else.
{
    const { schedulerPlan } = require('../src/jobs/scheduler');
    test('scheduler on: every job, CLOSE_ONLY_AT ignored', () => {
        assert.deepEqual(schedulerPlan({}), { mode: 'all' });
        assert.deepEqual(schedulerPlan({ DISABLE_SCHEDULER: 'false', CLOSE_ONLY_AT: '03:30' }), { mode: 'all' });
    });
    test('scheduler off and no CLOSE_ONLY_AT: nothing (developer machines)', () => {
        assert.deepEqual(schedulerPlan({ DISABLE_SCHEDULER: 'true' }), { mode: 'none' });
        assert.deepEqual(schedulerPlan({ DISABLE_SCHEDULER: 'TRUE', CLOSE_ONLY_AT: '  ' }), { mode: 'none' });
    });
    test('scheduler off + CLOSE_ONLY_AT=03:30: only the close job, at 03:30 IST', () => {
        assert.deepEqual(schedulerPlan({ DISABLE_SCHEDULER: 'true', CLOSE_ONLY_AT: '03:30' }), { mode: 'close-only', at: '03:30', cron: '30 3 * * *' });
        assert.deepEqual(schedulerPlan({ DISABLE_SCHEDULER: 'true', CLOSE_ONLY_AT: '3:05' }), { mode: 'close-only', at: '03:05', cron: '5 3 * * *' });
    });
    test('a bad CLOSE_ONLY_AT runs nothing and says so, never a guessed time', () => {
        for (const bad of ['25:00', '03:60', '0330', 'soon', '03:30:00', '-1:10']) {
            assert.deepEqual(schedulerPlan({ DISABLE_SCHEDULER: 'true', CLOSE_ONLY_AT: bad }), { mode: 'none', invalid: bad }, bad);
        }
    });
}
// ── Weekly off changed from a date: earlier days keep the old pattern ───────
// Fuerte, 18 Dec 2026: Vijay moved from Sunday off to Friday off. A month
// recalculated after the change must still treat 1-17 Dec by the Sunday rule.
{
    const { weeklyHolidaysOn, isWeeklyOff } = require('../src/utils/attendance_helpers');
    const SUN = [{ day: 'Sunday', weeks: [] }];
    const FRI = [{ day: 'Friday', weeks: [] }];
    const vijay = { weeklyHolidays: FRI, weeklyHolidaysHistory: [{ until: '2026-12-18', weeklyHolidays: SUN }] };
    const offOn = (u, key) => {
        const [y, m, d] = key.split('-').map(Number);
        const dayName = new Date(y, m - 1, d, 12).toLocaleDateString('en-US', { weekday: 'long' });
        return isWeeklyOff(dayName, d, weeklyHolidaysOn(u, key), ['M', 'T', 'W', 'Th', 'F', 'Sa'], ['M', 'T', 'W', 'Th', 'F', 'Sa']);
    };
    test('weekly off history: days before the change use the old pattern', () => {
        assert.equal(offOn(vijay, '2026-12-13'), true);   // Sunday, old off day
        assert.equal(offOn(vijay, '2026-12-11'), false);  // Friday, still a working day then
        assert.equal(offOn(vijay, '2026-12-17'), false);  // Thursday, last day of the old rule
        assert.equal(offOn(vijay, '2026-11-01'), true);   // a Sunday in an earlier month
    });
    test('weekly off history: from the change date the new pattern applies', () => {
        assert.equal(offOn(vijay, '2026-12-18'), true);   // Friday, first day of the new rule
        assert.equal(offOn(vijay, '2026-12-20'), false);  // Sunday is now a working day
        assert.equal(offOn(vijay, '2027-01-01'), true);   // a Friday next year
    });
    test('weekly off history: no history means the current pattern everywhere (unchanged behaviour)', () => {
        const u = { weeklyHolidays: FRI };
        assert.equal(weeklyHolidaysOn(u, '2020-01-01'), FRI);
        assert.equal(weeklyHolidaysOn({ weeklyHolidays: FRI, weeklyHolidaysHistory: [] }, '2020-01-01'), FRI);
        assert.deepEqual(weeklyHolidaysOn({}, '2026-12-01'), []);
        assert.deepEqual(weeklyHolidaysOn(null, '2026-12-01'), []);
    });
    test('weekly off history: several changes, each day takes the earliest period that covers it', () => {
        const u = {
            weeklyHolidays: [{ day: 'Monday', weeks: [] }],
            weeklyHolidaysHistory: [
                { until: '2027-02-01', weeklyHolidays: FRI },   // 18 Dec .. 31 Jan
                { until: '2026-12-18', weeklyHolidays: SUN },   // before 18 Dec (order in the array does not matter)
            ],
        };
        assert.equal(weeklyHolidaysOn(u, '2026-12-17'), SUN);
        assert.equal(weeklyHolidaysOn(u, '2026-12-18'), FRI);
        assert.equal(weeklyHolidaysOn(u, '2027-01-31'), FRI);
        assert.equal(weeklyHolidaysOn(u, '2027-02-01')[0].day, 'Monday');
    });
    test('weekly off history: an empty old pattern falls back to the shift work days, as an empty current one does', () => {
        const u = { weeklyHolidays: FRI, weeklyHolidaysHistory: [{ until: '2026-12-18', weeklyHolidays: [] }] };
        assert.equal(offOn(u, '2026-12-13'), true);   // Sunday not in the shift's work days
        assert.equal(offOn(u, '2026-12-11'), false);
    });
    test('weekly off history: a malformed date or entry never changes the answer', () => {
        assert.equal(weeklyHolidaysOn(vijay, '13/12/2026'), FRI);
        assert.equal(weeklyHolidaysOn(vijay, undefined), FRI);
        const bad = { weeklyHolidays: FRI, weeklyHolidaysHistory: [null, { until: 'soon', weeklyHolidays: SUN }, { weeklyHolidays: SUN }] };
        assert.equal(weeklyHolidaysOn(bad, '2026-12-13'), FRI);
    });
}
// ── One day checked for payroll (employee page month view) ─────────────────
// Fuerte's Morning shift as of 20 Dec 2026.
{
    const { expectedGrade, dayFlags, payWeight } = require('../src/utils/day_audit');
    const { determineHalfDayStatus: dhs } = require('../src/utils/attendance_helpers');
    const at = (hm, day = '2026-12-18') => new Date(`${day}T${hm}:00+05:30`);
    const MORNING = {
        name: 'Morning', startTime: '09:30', endTime: '18:30',
        lunch: { mode: 'from_punches', minMins: 0, maxMins: 120 },
        fullDayMins: 480, halfDayLatePunchInMin: 5, halfDayEarlyPunchOutMin: 5, halfDayLateAfterMin: 5,
        countAfterEnd: true,
    };
    const day = (inHm, outHm, extra = {}) => ({
        date: at('00:00'), punchIn: at(inHm), punchOut: outHm ? at(outHm) : null,
        shifts: [{ punchIn: at(inHm), punchOut: outHm ? at(outHm) : null }], status: 'present', ...extra,
    });

    test('day audit: a normal full day is present and agrees with the stored row', () => {
        const rec = day('09:30', '18:30');
        const e = expectedGrade(rec, MORNING, {});
        assert.equal(e.status, 'present');
        assert.equal(e.requiredMs, (480 - 10) * 60000);
        assert.ok(!dayFlags(rec, [], e).includes('rules_differ'));
    });
    test('day audit: an arrival past the half-day line is a half day, and says why', () => {
        const e = expectedGrade(day('10:30', '18:40'), MORNING, {});
        assert.equal(e.status, 'half-day');
        assert.ok(e.reasons.some((r) => /Late arrival over 5 min/.test(r)), e.reasons.join(' / '));
    });
    test('day audit: a short day stored as late (full pay) is flagged as differing from the rules', () => {
        const rec = day('09:31', '15:00', { status: 'late' });
        const e = expectedGrade(rec, MORNING, {});
        assert.equal(e.status, 'half-day');
        assert.ok(dayFlags(rec, [], e).includes('rules_differ'));
    });
    test('day audit: an open day has no verdict and is marked open', () => {
        const rec = day('09:30', null);
        assert.equal(expectedGrade(rec, MORNING, {}), null);
        assert.ok(dayFlags(rec, [], null).includes('open'));
    });
    test('day audit: no shift means the day cannot be measured', () => {
        assert.equal(expectedGrade(day('09:30', '18:30'), null, {}).status, 'needs_review');
    });
    test('day audit: who closed or changed the day is read from sessions, corrections and events', () => {
        const rec = day('09:30', '14:30');
        rec.shifts[0].closeReason = 'auto_geofence';
        rec.corrections = [{ field: 'punchIn', from: at('10:00'), to: at('09:30') }];
        const f = dayFlags(rec, [
            { type: 'punch-in', source: 'admin', closeReason: null },
            { type: 'punch-out', source: 'system', closeReason: 'shift_end' },
        ], null);
        for (const k of ['auto_exit', 'corrected', 'admin_edit', 'closed_at_shift_end']) assert.ok(f.includes(k), k);
    });
    test('day audit: pay weight of each status', () => {
        assert.equal(payWeight('late'), 1);
        assert.equal(payWeight('wfh'), 1);
        assert.equal(payWeight('half-day'), 0.5);
        assert.equal(payWeight('absent'), 0);
        assert.equal(payWeight(undefined), null);
    });
    test('short-hours remark never reads "60m" (3h 59m 40s is 3h 59m)', () => {
        const r = dhs({
            punchIn: at('09:30'), punchOut: at('13:30'), totalWorkMs: (4 * 60 - 1) * 60000 + 40000,
            shift: { ...MORNING, halfDayLateAfterMin: 0 },
        }, {});
        assert.ok(/Short hours for shift \(3h 59m of 7h 50m\)/.test(r.remarksAppend), r.remarksAppend);
    });
}
// -- Punch location: is this person at their branch? (utils/punch_location.js) --
{
    const P = require('../src/utils/punch_location');
    const OFFICE = { latitude: 22.3190421, longitude: 70.7671113, radius: 100 };
    const north = (m) => ({ lat: OFFICE.latitude + m / 111195, lng: OFFICE.longitude });
    const NOW = new Date('2026-12-22T04:04:35Z');
    const at = (m, secondsAgo, o = {}) => ({ latitude: north(m).lat, longitude: north(m).lng, accuracy: 12, timestamp: new Date(NOW - secondsAgo * 1000), cached: false, ...o });
    const inside = (m, accuracy, branches = [OFFICE]) => P.readingInside({ ...north(m), accuracy, branches, fallbackRadius: 3000 })?.via ?? null;
    const trail = (points, windowMs = P.TRAIL_ARRIVE_MS, reading = null) => P.trailInside({ trail: points, reading, branches: [OFFICE], fallbackRadius: 3000, now: NOW, windowMs });
    const sent = (m, accuracy = 10, secondsAgo = 0) => ({ ...north(m), accuracy, fixAt: new Date(NOW - secondsAgo * 1000).toISOString() });

    test('punch location: inside the radius is accepted whatever the accuracy says', () => {
        assert.equal(inside(99, null), 'radius');
        assert.equal(inside(20, 140), 'radius');
    });
    test('punch location: 107 m +/- 12 m reaches a 100 m radius; 130 m +/- 12 m does not', () => {
        assert.equal(inside(107, 12), 'accuracy');
        assert.equal(inside(130, 12), null);
    });
    test('punch location: the error allowance is 25 m at most, however vague the reading', () => {
        assert.equal(P.ALLOWANCE_MAX_M, 25);
        assert.equal(inside(124, 150), 'accuracy');
        assert.equal(inside(126, 150), null);
        assert.equal(inside(925600, 150), null);
        const small = { ...OFFICE, radius: 40 };
        assert.equal(inside(64, 150, [small]), 'accuracy');
        assert.equal(inside(66, 150, [small]), null);
    });
    test('punch location: unknown accuracy earns no allowance', () => {
        for (const a of [null, undefined, 0, -5, NaN, 'junk']) assert.equal(inside(107, a), null, String(a));
    });
    test('punch location: with two branches, the one they are inside counts, not the nearest centre', () => {
        const big = { latitude: north(400).lat, longitude: OFFICE.longitude, radius: 350 };
        assert.equal(inside(150, null, [OFFICE, big]), 'radius');
    });
    test('punch location: the tracker inside moments ago is accepted, the newest reading wins', () => {
        const hit = trail([at(20, 100), at(35, 20), at(140, 5)]);
        assert.equal(Math.round(hit.distance), 35);
        assert.equal(hit.via, 'trail');
    });
    test('punch location: an old, cached, weak, unknown-accuracy or future tracker reading is not evidence', () => {
        assert.equal(trail([at(20, 181)]), null);
        assert.equal(trail([at(20, 10, { cached: true })]), null);
        assert.equal(trail([at(20, 10, { accuracy: 60 })]), null);
        assert.equal(trail([at(20, 10, { accuracy: null })]), null);
        assert.equal(trail([at(20, -120)]), null);
        assert.equal(trail([]), null);
        assert.equal(trail(null), null);
    });
    test('punch location: leaving allows five minutes, arriving three; the tracker gets no allowance', () => {
        assert.ok(trail([at(20, 280)], P.TRAIL_LEAVE_MS));
        assert.equal(trail([at(20, 280)]), null);
        assert.equal(trail([at(107, 10)]), null);
    });
    test('punch location: inside minutes ago, but a good reading now is well past the fence: they walked off', () => {
        assert.equal(trail([at(60, 283)], P.TRAIL_LEAVE_MS, sent(232)), null);
        assert.equal(trail([at(20, 120)], P.TRAIL_ARRIVE_MS, sent(300)), null);
        // The tracker's own later reading says the same when the phone sent none.
        assert.equal(trail([at(300, 40), at(20, 170)]), null);
    });
    test('punch location: at the gate (within the exit buffer), or on a weak reading, the tracker still speaks for them', () => {
        assert.ok(trail([at(70, 280)], P.TRAIL_LEAVE_MS, sent(140)));
        assert.ok(trail([at(20, 120)], P.TRAIL_ARRIVE_MS, sent(400, 90)));
        assert.ok(trail([at(20, 120)], P.TRAIL_ARRIVE_MS, sent(400, null)));
    });
    test('punch location: a position nobody could have walked to in the time is the phone jumping, not a person leaving', () => {
        assert.ok(trail([at(20, 5)], P.TRAIL_ARRIVE_MS, sent(274, 8)));
        // Parth's phone, 1 Oct: at the desk, then 814 m or 939 m "to within 8 m".
        for (const gap of [30, 80, 150, 175]) assert.ok(trail([at(30, gap)], P.TRAIL_ARRIVE_MS, sent(814, 8)), `${gap} s`);
        assert.ok(trail([at(939, 70), at(20, 170)]));
    });
    test('punch location: the tracker reading is the newer of the two: they have come in since', () => {
        assert.ok(trail([at(40, 20)], P.TRAIL_ARRIVE_MS, sent(300, 10, 110)));
        // A reading time that is missing, nonsense or in the future counts as now.
        for (const fixAt of [undefined, null, 'junk', {}, new Date(+NOW + 36e5).toISOString()]) {
            assert.equal(trail([at(20, 120)], P.TRAIL_ARRIVE_MS, { ...sent(300), fixAt }), null, String(fixAt));
        }
    });
}
(async () => {
    for (const t of asyncTests) {
        try {
            await t.fn();
            passed++;
            console.log(`  PASS  ${t.name}`);
        } catch (e) {
            failed++;
            console.error(`  FAIL  ${t.name}`);
            console.error(`    ${e.message}`);
        }
    }
    console.log(`\n============================================`);
    console.log(`  ${passed} passed, ${failed} failed (TZ=${process.env.TZ || 'system default'})`);
    console.log(`============================================`);

    process.exitCode = failed > 0 ? 1 : 0;
})();
