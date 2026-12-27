const AttendanceEvent = require('../models/AttendanceEvent');
const { istDateKey } = require('./attendance_helpers');

// Missing stays missing. Number(null) is 0, which stored a punch with no
// location as being at 0,0 and "0 m from the branch".
const finiteOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * Record one punch in the append-only event log.
 *
 * Deliberately fire-and-forget and deliberately NOT awaited by callers: the
 * punch is the thing that matters, and a logging failure must never turn a
 * successful punch into an error the employee sees. A dropped evidence row
 * costs an admin some context; a failed punch costs someone their day.
 *
 * Never throws. The catch is the contract.
 */
function logAttendanceEvent({
    adminId,
    employeeId,
    type,
    at,
    source = 'app',
    sessionNumber = 1,
    lat = null,
    lng = null,
    accuracy = null,
    distanceFromBranch = null,
    locationBasis = null,
    closeReason = null,
}) {
    try {
        if (!adminId || !employeeId || !type) return;

        const when = at ? new Date(at) : new Date();
        if (Number.isNaN(when.getTime())) return;

        // Normalise accuracy here so no caller can accidentally persist 0 as
        // "perfect" — 0 is what the shipped app sends for "unreported".
        const accN = Number(accuracy);
        const acc = Number.isFinite(accN) && accN > 0 ? accN : null;

        AttendanceEvent.create({
            adminId,
            employeeId,
            dayKey: istDateKey(when),
            type,
            source,
            at: when,
            sessionNumber,
            lat: finiteOrNull(lat),
            lng: finiteOrNull(lng),
            accuracy: acc,
            distanceFromBranch: finiteOrNull(distanceFromBranch),
            locationBasis,
            closeReason,
        }).catch((err) => {
            console.error('[attendance-event] write failed:', err.message);
        });
    } catch (err) {
        // Synchronous failure (bad input) — still must not reach the caller.
        console.error('[attendance-event] logger threw:', err.message);
    }
}

module.exports = { logAttendanceEvent };
