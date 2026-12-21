// The month of one employee, laid out for checking before payroll: every
// calendar day (worked, weekly off, holiday, leave, absent), what the stored
// row says and what today's rules say about it, who closed or changed it,
// every request they raised and every decision taken on it, and the salary.
//
// Read only. Panel roles with attendance.view; the salary part only for
// someone who may see salaries.

const mongoose = require('mongoose');
const Attendance = require('../models/Attendance');
const AttendanceEvent = require('../models/AttendanceEvent');
const User = require('../models/User');
const Settings = require('../models/Settings');
const Festival = require('../models/Festival');
const Leave = require('../models/Leave');
require('../models/LeaveType');
const Ticket = require('../models/Ticket');
const Regularization = require('../models/Regularization');
const Salary = require('../models/Salary');
const ActivityLog = require('../models/ActivityLog');
const { computeSalary } = require('./salary_controller');
const { classifyDay } = require('../utils/day_classification');
const {
    isWeeklyOff, weeklyHolidaysOn, istDateKey, istMonthRange, istCalendarDate,
} = require('../utils/attendance_helpers');
const { requiredWorkMs, scheduledLunchMs, resolveGraceMs } = require('../utils/shift_status');
const { expectedGrade, dayFlags, payWeight } = require('../utils/day_audit');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** YYYY-MM-DD keys of one calendar month, as plain strings (no timezone). */
function monthKeys(year, month) {
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const out = [];
    for (let d = 1; d <= days; d++) out.push(`${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
    return out;
}

/** Every key from a to b inclusive (calendar walk). */
function keysBetween(a, b) {
    const out = [];
    let k = a;
    for (let guard = 0; k <= b && guard < 400; guard++) {
        out.push(k);
        const [y, m, d] = k.split('-').map(Number);
        k = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    }
    return out;
}

const canSeeSalary = (user) => user?.role !== 'subadmin' || !!user?.permissions?.salary?.view;

exports.getEmployeeMonth = async (req, res) => {
    try {
        const { employeeId } = req.query;
        const year = Number(req.query.year);
        const month = Number(req.query.month);
        if (!employeeId || !mongoose.Types.ObjectId.isValid(String(employeeId))) {
            return res.status(400).json({ message: 'employeeId is not a valid id' });
        }
        if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
            return res.status(400).json({ message: 'year and month must be a real month' });
        }
        const adminId = new mongoose.Types.ObjectId(String(req.adminId));
        const empId = new mongoose.Types.ObjectId(String(employeeId));

        const emp = await User.findOne({ _id: empId, adminId, role: 'employee' })
            .select('name phone status joiningDate salary employmentType shiftId branchId departmentId weeklyHolidays weeklyHolidaysHistory salaryComponents payrollOverride')
            .populate('shiftId')
            .populate('branchId', 'branchName city')
            .lean();
        if (!emp) return res.status(404).json({ message: 'Employee not found' });

        const keys = monthKeys(year, month);
        const firstKey = keys[0];
        const lastKey = keys[keys.length - 1];
        const { start, end } = istMonthRange(year, month);
        const todayKey = istDateKey(new Date());
        const shift = emp.shiftId && typeof emp.shiftId === 'object' ? emp.shiftId : null;

        const [settings, records, events, festivals, leaves, tickets, regs, activity] = await Promise.all([
            Settings.findOne({ adminId }).lean(),
            Attendance.find({ adminId, employeeId: empId, date: { $gte: start, $lte: end } }).sort({ date: 1 }).lean(),
            AttendanceEvent.find({ adminId, employeeId: empId, dayKey: { $gte: firstKey, $lte: lastKey } }).sort({ at: 1 }).lean(),
            Festival.find({ adminId, startDate: { $lte: lastKey }, endDate: { $gte: firstKey } }).lean(),
            Leave.find({ adminId, employeeId: empId, startDate: { $lte: end }, endDate: { $gte: start } })
                .populate('leaveTypeId', 'leaveName').sort({ startDate: 1 }).lean(),
            Ticket.find({
                adminId, employeeId: empId,
                $or: [{ createdAt: { $gte: start, $lte: end } }, { 'correction.date': { $gte: start, $lte: end } }],
            }).sort({ createdAt: 1 }).lean(),
            Regularization.find({ adminId, employeeId: empId, date: { $gte: start, $lte: end } })
                .populate('reviewedBy', 'name role').populate('submittedBy', 'name role').sort({ date: 1 }).lean(),
            ActivityLog.find({
                adminId, ok: true, 'target.employeeId': String(empId),
                $or: [{ 'target.date': { $gte: firstKey, $lte: lastKey } }, { createdAt: { $gte: start, $lte: end } }],
            }).select('actor action label area createdAt target changes').sort({ createdAt: 1 }).limit(500).lean(),
        ]);

        // Days by key. A day with two rows is a data problem to show, not hide.
        const byDay = new Map();
        for (const r of records) {
            const k = r.dayKey || istDateKey(r.date);
            if (!byDay.has(k)) byDay.set(k, []);
            byDay.get(k).push(r);
        }
        const eventsByDay = new Map();
        for (const e of events) {
            if (!eventsByDay.has(e.dayKey)) eventsByDay.set(e.dayKey, []);
            eventsByDay.get(e.dayKey).push(e);
        }
        const holidayByDay = new Map();
        for (const f of festivals) {
            for (const k of keysBetween(f.startDate, f.endDate || f.startDate)) holidayByDay.set(k, f.name);
        }
        const leaveByDay = new Map();
        for (const l of leaves) {
            if (!l.startDate || !l.endDate || !['approved', 'pending'].includes(l.status)) continue;
            for (const k of keysBetween(istDateKey(l.startDate), istDateKey(l.endDate))) {
                // An approved leave wins over a pending one on the same day.
                if (!leaveByDay.has(k) || l.status === 'approved') leaveByDay.set(k, l);
            }
        }
        const activityByDay = new Map();
        for (const a of activity) {
            const k = a.target?.date;
            if (!k) continue;
            if (!activityByDay.has(k)) activityByDay.set(k, []);
            activityByDay.get(k).push(a);
        }
        const requestDays = new Set([
            ...regs.map((r) => istDateKey(r.date)),
            ...tickets.filter((t) => t.correction?.date).map((t) => istDateKey(t.correction.date)),
        ]);

        const joinKey = emp.joiningDate ? istDateKey(emp.joiningDate) : null;
        const shiftForRow = shift ? {
            _id: shift._id, name: shift.name, startTime: shift.startTime, endTime: shift.endTime,
            halfDayLatePunchInMin: shift.halfDayLatePunchInMin, halfDayEarlyPunchOutMin: shift.halfDayEarlyPunchOutMin,
            halfDayMinHours: shift.halfDayMinHours, halfDayLateAfterMin: shift.halfDayLateAfterMin,
            fullDayMins: shift.fullDayMins, flexibleHours: shift.flexibleHours, countAfterEnd: shift.countAfterEnd,
            lunch: shift.lunch, workDays: shift.workDays,
        } : null;

        const totals = {
            present: 0, late: 0, halfDay: 0, wfh: 0, absent: 0, leave: 0, leavePending: 0,
            weeklyOff: 0, holiday: 0, needsReview: 0, open: 0, notJoined: 0, upcoming: 0,
            workedOnOffDay: 0, autoExit: 0, closedAtShiftEnd: 0, adminEdit: 0, corrected: 0,
            rulesDiffer: 0, duplicate: 0, workedMs: 0,
        };

        const days = keys.map((key) => {
            const cal = istCalendarDate(new Date(`${key}T12:00:00+05:30`));
            const dayName = DAY_NAMES[cal.getDay()];
            const holiday = holidayByDay.get(key) || null;
            const off = isWeeklyOff(dayName, cal.getDate(), weeklyHolidaysOn(emp, key), settings?.attendance?.workDays, shift?.workDays);
            const leave = leaveByDay.get(key) || null;
            const rows = byDay.get(key) || [];
            const record = rows[0] || null;
            const dayEvents = eventsByDay.get(key) || [];

            let row = null;
            let expected = null;
            let flags = [];
            if (record) {
                const ref = record.punchIn ? new Date(record.punchIn) : new Date(record.date);
                const grace = shift ? resolveGraceMs(shift, settings) : null;
                row = {
                    ...record,
                    employeeId: { _id: emp._id, name: emp.name, phone: emp.phone, shiftId: shiftForRow, branchId: emp.branchId },
                    grading: shift ? {
                        requiredMs: requiredWorkMs(shift, settings, ref),
                        lunchMs: scheduledLunchMs(shift, settings, ref),
                        graceInMs: grace.inMs,
                        graceOutMs: grace.outMs,
                    } : null,
                };
                expected = expectedGrade(record, shift, settings);
                flags = dayFlags(record, dayEvents, expected);
                if (rows.length > 1) flags.push('duplicate');
                if ((holiday || off) && record.punchIn) flags.push('worked_on_off_day');
            }
            if (requestDays.has(key)) flags.push('request');

            // One word for the day, in the order payroll decides it.
            let kind;
            if (joinKey && key < joinKey) kind = 'not_joined';
            else if (record && record.punchIn) kind = 'worked';
            else if (record && record.status === 'absent') kind = 'absent';
            else if (leave && leave.status === 'approved') kind = 'leave';
            else if (holiday) kind = 'holiday';
            else if (off) kind = 'weekly_off';
            else if (key > todayKey) kind = 'upcoming';
            else if (key === todayKey) kind = 'today';
            else kind = 'absent';

            if (kind === 'worked') {
                const s = record.status;
                if (s === 'half-day') totals.halfDay++;
                else if (s === 'needs_review') totals.needsReview++;
                else if (s === 'wfh') totals.wfh++;
                else if (s === 'late') totals.late++;
                else if (s === 'absent') totals.absent++;
                else totals.present++;
                if (flags.includes('open') && key < todayKey) totals.open++;
                totals.workedMs += Number(record.totalWorkMs) || 0;
            } else if (kind === 'absent') totals.absent++;
            else if (kind === 'leave') totals.leave++;
            else if (kind === 'holiday') totals.holiday++;
            else if (kind === 'weekly_off') totals.weeklyOff++;
            else if (kind === 'not_joined') totals.notJoined++;
            else if (kind === 'upcoming') totals.upcoming++;
            if (kind === 'absent' && leave && leave.status === 'pending') totals.leavePending++;
            if (flags.includes('worked_on_off_day')) totals.workedOnOffDay++;
            if (flags.includes('auto_exit')) totals.autoExit++;
            if (flags.includes('closed_at_shift_end')) totals.closedAtShiftEnd++;
            if (flags.includes('admin_edit')) totals.adminEdit++;
            if (flags.includes('corrected')) totals.corrected++;
            if (flags.includes('rules_differ')) totals.rulesDiffer++;
            if (flags.includes('duplicate')) totals.duplicate++;

            return {
                dayKey: key,
                weekday: dayName,
                kind,
                holiday,
                weeklyOff: off,
                leave: leave ? {
                    _id: leave._id, status: leave.status, type: leave.leaveTypeId?.leaveName || null,
                    portion: leave.dayPortion || 'full', reason: leave.reason || null,
                } : null,
                record: row,
                extraRecords: rows.length > 1 ? rows.slice(1).map((r) => r._id) : [],
                expected,
                payNow: record ? payWeight(record.status) : null,
                payByRules: expected ? payWeight(expected.status) : null,
                flags,
                events: dayEvents.map((e) => ({ type: e.type, source: e.source, at: e.at, closeReason: e.closeReason, sessionNumber: e.sessionNumber })),
                adminActions: (activityByDay.get(key) || []).map((a) => ({
                    at: a.createdAt, by: a.actor?.name || null, role: a.actor?.role || null, label: a.label || a.action, changes: a.changes || [],
                })),
            };
        });

        // Salary: the stored row and what it comes to now, side by side.
        let salary = null;
        if (canSeeSalary(req.currentUser)) {
            const stored = await Salary.findOne({ adminId, employeeId: empId, month, year }).sort({ updatedAt: -1 }).lean();
            let now = null;
            try {
                const c = await computeSalary(String(adminId), emp, month, year);
                if (c) now = { payableDays: c.payableDays, netSalary: c.netSalary, grossSalary: c.grossSalary, buckets: c.buckets || null, remarks: c.remarks || null };
            } catch (e) {
                now = { error: e.message };
            }
            salary = {
                monthlySalary: emp.salary || 0,
                employmentType: emp.employmentType || 'monthly',
                stored: stored ? {
                    _id: stored._id, status: stored.status, payableDays: stored.payableDays, netSalary: stored.netSalary,
                    grossSalary: stored.grossSalary, totalSalary: stored.totalSalary, remarks: stored.remarks,
                    updatedAt: stored.updatedAt, paidAt: stored.paidAt, needsReview: stored.needsReview,
                } : null,
                now,
            };
        }

        res.json({
            employee: {
                _id: emp._id, name: emp.name, phone: emp.phone, status: emp.status, joiningDate: emp.joiningDate,
                shift: shiftForRow, branch: emp.branchId || null,
                weeklyOffs: emp.weeklyHolidays || [], weeklyOffHistory: emp.weeklyHolidaysHistory || [],
            },
            year, month, todayKey,
            rulesNote: 'Checked with the shift and company settings as they are now.',
            totals,
            days,
            requests: {
                tickets: tickets.map((t) => ({
                    _id: t._id, type: t.type, reason: t.reason, status: t.status, adminRemark: t.adminRemark || null,
                    createdAt: t.createdAt, updatedAt: t.updatedAt, regularizationId: t.regularizationId || null,
                    correction: t.correction?.field ? {
                        field: t.correction.field, dayKey: t.correction.date ? istDateKey(t.correction.date) : null,
                        requestedTime: t.correction.requestedTime, recordedTime: t.correction.recordedTime, appliedTime: t.correction.appliedTime,
                    } : null,
                })),
                corrections: regs.map((r) => ({
                    _id: r._id, dayKey: istDateKey(r.date), status: r.status, reason: r.reason || null, adminRemark: r.adminRemark || null,
                    requestedPunchIn: r.requestedPunchIn, requestedPunchOut: r.requestedPunchOut,
                    requestedLunchInTime: r.requestedLunchInTime, requestedLunchOutTime: r.requestedLunchOutTime,
                    originalPunchIn: r.originalPunchIn, originalPunchOut: r.originalPunchOut,
                    submittedBy: r.submittedBy ? { name: r.submittedBy.name, role: r.submittedBy.role } : null,
                    reviewedBy: r.reviewedBy ? { name: r.reviewedBy.name, role: r.reviewedBy.role } : null,
                    reviewedAt: r.reviewedAt || null, createdAt: r.createdAt, ticketId: r.ticketId || null,
                })),
                leaves: leaves.map((l) => ({
                    _id: l._id, status: l.status, type: l.leaveTypeId?.leaveName || null,
                    startKey: istDateKey(l.startDate), endKey: istDateKey(l.endDate), duration: l.duration,
                    portion: l.dayPortion || 'full', reason: l.reason || null, adminRemark: l.adminRemark || null,
                    createdAt: l.createdAt, updatedAt: l.updatedAt,
                })),
            },
            adminActions: activity.map((a) => ({
                at: a.createdAt, by: a.actor?.name || null, role: a.actor?.role || null, label: a.label || a.action,
                area: a.area, dayKey: a.target?.date || null, changes: a.changes || [],
            })),
            salary,
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// People who are NOT expected at work on one day, so the Attendance page can
// list them as "Weekly off" / "Holiday" / "On leave" instead of leaving them
// out (they are never counted as absent).
exports.getOffDay = async (req, res) => {
    try {
        const day = req.query.date ? new Date(req.query.date) : new Date();
        if (Number.isNaN(day.getTime())) return res.status(400).json({ message: 'date must be a date (YYYY-MM-DD)' });
        const { out, holiday } = await classifyDay(req.adminId, day);
        const strip = ({ weeklyHolidays, weeklyHolidaysHistory, ...e }) => e;
        res.json({
            weeklyOff: out.weeklyOff.map(strip),
            holiday: out.holiday.map(strip),
            holidayName: holiday || null,
            onLeave: out.onLeave.map(strip),
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};
