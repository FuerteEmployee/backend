// One employee-day, checked the way a person checks it before payroll.
//
// Pure: no database, no clock of its own. The month view on the employee page
// (attendance_audit_controller.getEmployeeMonth) feeds it the stored row, the
// shift and the company settings, and gets back what today's rules say about
// the day and the plain facts an admin looks for: who closed it, whether a
// person changed it, why it is a half day.

const { computeWorkedMs, gradeDay, isDayOpen, requiredWorkMs, allSessions } = require('./shift_status');
const { determineHalfDayStatus } = require('./attendance_helpers');

/** How much of a day's pay a status carries. Null = not a pay verdict. */
function payWeight(status) {
    if (status === 'present' || status === 'late' || status === 'wfh') return 1;
    if (status === 'half-day') return 0.5;
    if (status === 'absent' || status === 'needs_review') return 0;
    return null;
}

/**
 * What the CURRENT rules make of a closed day: the same two checks a punch-out
 * runs (determineHalfDayStatus, then the hours-across-sessions downgrade of
 * gradeDay). Null for an open day or a day with no punch-in, which have no
 * verdict to compare.
 */
function expectedGrade(record, shift, settings) {
    if (!record || !record.punchIn || isDayOpen(record)) return null;
    if (!shift || typeof shift !== 'object') {
        return { status: 'needs_review', workedMs: null, requiredMs: null, reasons: ['No shift assigned, so the day cannot be measured'] };
    }
    const workedMs = computeWorkedMs(record, shift, settings);
    const ref = record.punchIn ? new Date(record.punchIn) : new Date(record.date);
    const requiredMs = requiredWorkMs(shift, settings, ref);

    const hd = determineHalfDayStatus({
        punchIn: record.punchIn,
        punchOut: record.punchOut,
        totalWorkMs: workedMs,
        lunchInTime: record.lunchInTime,
        lunchOutTime: record.lunchOutTime,
        isWFH: record.isWFH,
        shift,
    }, settings);
    let status = hd.status;
    const reasons = String(hd.remarksAppend || '')
        .split(/\s*\|\s*|;\s*/)
        .map((s) => s.trim())
        .filter(Boolean);

    const hours = gradeDay({ ...record, totalWorkMs: workedMs }, shift, settings);
    if (hours === 'needs_review') {
        status = 'needs_review';
        reasons.push('Punched in, but no working time could be measured');
    } else if (hours === 'half-day' && status !== 'half-day') {
        status = 'half-day';
        reasons.push('Short hours across sessions');
    }
    return { status, workedMs, requiredMs, reasons };
}

/** Sessions in time order, the root punch standing in when shifts[] is empty. */
function sessionsOf(record) {
    const list = allSessions(record).filter((s) => s && s.punchIn);
    return [...list].sort((a, b) => new Date(a.punchIn) - new Date(b.punchIn));
}

/**
 * The facts about one stored day that matter when checking pay.
 * `events` are that day's AttendanceEvent rows; `expected` is expectedGrade().
 */
function dayFlags(record, events = [], expected = null) {
    const flags = new Set();
    if (!record) return [];
    const sessions = sessionsOf(record);
    for (const s of sessions) {
        if (s.closeReason === 'auto_geofence') flags.add('auto_exit');
        if (s.closeReason === 'shift_end') flags.add('closed_at_shift_end');
        if (s.closeReason === 'regularized') flags.add('corrected');
        if (s.closeReason === 'admin' || s.punchInSource === 'admin' || s.punchOutSource === 'admin') flags.add('admin_edit');
        if (s.punchInReceivedAt || s.punchOutReceivedAt) flags.add('sent_late');
        if (['biometric', 'lens'].includes(s.punchInSource) || ['biometric', 'lens'].includes(s.punchOutSource)) flags.add('machine');
    }
    if (record.autoPunchOut) flags.add('auto_exit');
    if (Array.isArray(record.corrections) && record.corrections.length) flags.add('corrected');
    for (const e of events) {
        if (e.source === 'admin') flags.add('admin_edit');
        if (e.type === 'auto-punch-out' || e.closeReason === 'auto_geofence') flags.add('auto_exit');
        if (e.source === 'system' && e.closeReason === 'shift_end') flags.add('closed_at_shift_end');
    }
    if (record.source === 'biometric' || record.source === 'lens') flags.add('machine');
    if (record.isWFH) flags.add('wfh');
    if (record.wasLate || record.status === 'late') flags.add('late');
    if (record.status === 'needs_review') flags.add('needs_review');
    if (record.punchIn && isDayOpen(record)) flags.add('open');
    if (record.lunchInTime) flags.add('lunch_tapped');
    if (expected && payWeight(expected.status) !== null && payWeight(record.status) !== null
        && payWeight(expected.status) !== payWeight(record.status)) {
        flags.add('rules_differ');
    }
    return [...flags];
}

module.exports = { payWeight, expectedGrade, dayFlags, sessionsOf };
