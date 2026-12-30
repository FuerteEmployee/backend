// READ-ONLY lists for the company's CRM (the CRM copies them into its own HRMS
// pages and Staff Performance report). Opened only by the CRM's own key
// (protectCrm, scripts/crm_key.js), always scoped to that key's company
// (req.adminId). Nothing is written here. Same key and guard as
// GET /api/lens/attendance. Monthly salary records are exposed read-only
// (GET /crm/salaries) because the company asked to see payroll in its CRM;
// bank details and salary structures are not.
const mongoose = require('mongoose');
const User = require('../models/User');
const Leave = require('../models/Leave');
const LeaveType = require('../models/LeaveType');
const Festival = require('../models/Festival');
const Shift = require('../models/Shift');
const Department = require('../models/Department');
const Branch = require('../models/Branch');
const Salary = require('../models/Salary');
const { istDateKey } = require('../utils/attendance_helpers');

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day: 31 Feb parses as 3 March, so it must read back as itself. */
const isDay = (v) => {
    if (!DAY.test(v)) return false;
    const d = new Date(`${v}T00:00:00+05:30`);
    return !Number.isNaN(d.getTime()) && istDateKey(d) === v;
};
const emailOf = (e) => (e || '').trim().toLowerCase() || null;

function sendError(res, err, where) {
    console.error(`[crm-sync] ${where}:`, err && err.message);
    return res.status(500).json({ message: 'Something went wrong. Please try again.' });
}

/** ?from=YYYY-MM-DD&to=YYYY-MM-DD (both optional, checked). */
function rangeOf(req, res) {
    const from = req.query.from ? String(req.query.from) : null;
    const to = req.query.to ? String(req.query.to) : null;
    if ((from && !isDay(from)) || (to && !isDay(to))) {
        res.status(400).json({ message: 'from / to must be a real date, YYYY-MM-DD' });
        return null;
    }
    return { from, to };
}

/**
 * GET /api/lens/crm/employees -- every employee of the company with their
 * department, branch, shift and joining date (names, not just ids), so the
 * CRM can match its staff by email and fill department / branch / joining.
 */
exports.employees = async (req, res) => {
    try {
        const admin = oid(req.adminId);
        const [people, departments, branches, shifts] = await Promise.all([
            User.find({ adminId: admin, role: { $in: ['employee', 'subadmin'] } })
                .select('name email role departmentId branchId shiftId joiningDate status updatedAt').lean(),
            Department.find({ adminId: admin }).select('name').lean(),
            Branch.find({ adminId: admin }).select('branchName city').lean(),
            Shift.find({ adminId: admin }).select('name').lean(),
        ]);
        const nameMap = (rows, key) => new Map(rows.map((r) => [String(r._id), r[key] || '']));
        const dep = nameMap(departments, 'name');
        const br = nameMap(branches, 'branchName');
        const sh = nameMap(shifts, 'name');
        res.json({
            rows: people.map((p) => ({
                employeeId: p._id,
                name: p.name || '',
                email: emailOf(p.email),
                role: p.role,
                active: p.status !== 'inactive',
                departmentId: p.departmentId || null,
                department: p.departmentId ? dep.get(String(p.departmentId)) || '' : '',
                branchId: p.branchId || null,
                branch: p.branchId ? br.get(String(p.branchId)) || '' : '',
                shiftId: p.shiftId || null,
                shift: p.shiftId ? sh.get(String(p.shiftId)) || '' : '',
                joiningDate: p.joiningDate || null,
                updatedAt: p.updatedAt,
            })),
            departments: departments.map((d) => ({ id: d._id, name: d.name })),
            branches: branches.map((b) => ({ id: b._id, name: b.branchName, city: b.city || '' })),
        });
    } catch (err) {
        sendError(res, err, 'employees');
    }
};

/**
 * GET /api/lens/crm/leaves?from=&to= -- leave requests overlapping the range
 * (any status, so the CRM can drop ones that were later rejected), with the
 * leave type and the employee's email.
 */
exports.leaves = async (req, res) => {
    try {
        const range = rangeOf(req, res);
        if (!range) return;
        const admin = oid(req.adminId);
        const q = { adminId: admin };
        if (range.from) q.endDate = { $gte: new Date(`${range.from}T00:00:00+05:30`) };
        if (range.to) q.startDate = { $lte: new Date(`${range.to}T23:59:59.999+05:30`) };
        const [rows, types] = await Promise.all([
            Leave.find(q).select('employeeId leaveTypeId startDate endDate duration dayPortion reason status updatedAt').lean(),
            LeaveType.find({ adminId: admin }).select('leaveName code totalDays isPaid').lean(),
        ]);
        const people = await User.find({ _id: { $in: rows.map((r) => r.employeeId) }, adminId: admin }).select('name email').lean();
        const byId = new Map(people.map((p) => [String(p._id), p]));
        res.json({
            types: types.map((t) => ({ id: t._id, name: t.leaveName, code: t.code, totalDays: t.totalDays, isPaid: t.isPaid !== false })),
            rows: rows.filter((r) => byId.has(String(r.employeeId))).map((r) => {
                const p = byId.get(String(r.employeeId));
                return {
                    leaveId: r._id,
                    employeeId: r.employeeId,
                    name: p.name || '',
                    email: emailOf(p.email),
                    leaveTypeId: r.leaveTypeId || null,
                    startDate: r.startDate,
                    endDate: r.endDate,
                    days: r.duration ?? null,
                    dayPortion: r.dayPortion || 'full',
                    reason: r.reason || '',
                    status: r.status,
                    updatedAt: r.updatedAt,
                };
            }),
        });
    } catch (err) {
        sendError(res, err, 'leaves');
    }
};

/** GET /api/lens/crm/holidays?from=&to= -- company holidays (Festivals). */
exports.holidays = async (req, res) => {
    try {
        const range = rangeOf(req, res);
        if (!range) return;
        const q = { adminId: oid(req.adminId) };
        if (range.from) q.endDate = { $gte: range.from };
        if (range.to) q.startDate = { $lte: range.to };
        const rows = await Festival.find(q).select('name startDate endDate type description updatedAt').lean();
        res.json({
            rows: rows.map((f) => ({
                holidayId: f._id,
                name: f.name,
                date: f.startDate,
                endDate: f.endDate || f.startDate,
                type: f.type || 'mandatory',
                description: f.description || '',
                updatedAt: f.updatedAt,
            })),
        });
    } catch (err) {
        sendError(res, err, 'holidays');
    }
};

/** GET /api/lens/crm/shifts -- the company's shifts (times, work days, half-day rules). */
exports.shifts = async (req, res) => {
    try {
        const rows = await Shift.find({ adminId: oid(req.adminId) })
            .select('name startTime endTime workDays flexibleHours fullDayMins halfDayMinHours halfDayLateAfterMin halfDayLatePunchInMin halfDayEarlyPunchOutMin updatedAt')
            .lean();
        res.json({
            rows: rows.map((s) => ({
                shiftId: s._id,
                name: s.name,
                startTime: s.startTime,
                endTime: s.endTime,
                workDays: Array.isArray(s.workDays) ? s.workDays : null,
                flexibleHours: !!s.flexibleHours,
                fullDayMins: s.fullDayMins ?? null,
                halfDayMinHours: s.halfDayMinHours ?? 0,
                lateAfterMin: s.halfDayLateAfterMin ?? 0,
                updatedAt: s.updatedAt,
            })),
        });
    } catch (err) {
        sendError(res, err, 'shifts');
    }
};

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * GET /api/lens/crm/salaries?from=YYYY-MM&to=YYYY-MM -- monthly salary records
 * (gross / net, earnings and deductions lines, day buckets, paid or not) with
 * the employee's email, for the CRM's payroll pages. Read-only.
 */
exports.salaries = async (req, res) => {
    try {
        const from = req.query.from ? String(req.query.from) : null;
        const to = req.query.to ? String(req.query.to) : null;
        if ((from && !MONTH.test(from)) || (to && !MONTH.test(to))) {
            return res.status(400).json({ message: 'from / to must be YYYY-MM' });
        }
        const admin = oid(req.adminId);
        const q = { adminId: admin };
        const part = (v) => ({ year: Number(v.slice(0, 4)), month: Number(v.slice(5)) });
        const range = [];
        if (from) { const f = part(from); range.push({ $or: [{ year: { $gt: f.year } }, { year: f.year, month: { $gte: f.month } }] }); }
        if (to) { const t = part(to); range.push({ $or: [{ year: { $lt: t.year } }, { year: t.year, month: { $lte: t.month } }] }); }
        if (range.length) q.$and = range;
        const rows = await Salary.find(q)
            .select('employeeId baseSalary bonus deductions month year totalSalary status paidAt breakdown employmentType remarks buckets payableDays totalDaysInWindow grossSalary netSalary needsReview updatedAt')
            .lean();
        const people = await User.find({ _id: { $in: rows.map((r) => r.employeeId) }, adminId: admin }).select('name email').lean();
        const byId = new Map(people.map((p) => [String(p._id), p]));
        const lines = (arr) => (Array.isArray(arr) ? arr : []).map((x) => ({ name: x.name || '', amount: Number(x.amount) || 0, included: x.included !== false }));
        res.json({
            rows: rows.filter((r) => byId.has(String(r.employeeId))).map((r) => {
                const p = byId.get(String(r.employeeId));
                return {
                    salaryId: r._id,
                    employeeId: r.employeeId,
                    name: p.name || '',
                    email: emailOf(p.email),
                    month: r.month,
                    year: r.year,
                    employmentType: r.employmentType || 'monthly',
                    baseSalary: r.baseSalary ?? 0,
                    bonus: r.bonus ?? 0,
                    deductions: r.deductions ?? 0,
                    grossSalary: r.grossSalary ?? null,
                    netSalary: r.netSalary ?? r.totalSalary ?? 0,
                    totalSalary: r.totalSalary ?? 0,
                    earningsLines: lines(r.breakdown?.earnings),
                    deductionLines: lines(r.breakdown?.deductions),
                    buckets: r.buckets || {},
                    payableDays: r.payableDays ?? null,
                    totalDays: r.totalDaysInWindow ?? null,
                    status: r.status,
                    needsReview: !!r.needsReview,
                    paidAt: r.paidAt || null,
                    remarks: r.remarks || '',
                    updatedAt: r.updatedAt,
                };
            }),
        });
    } catch (err) {
        sendError(res, err, 'salaries');
    }
};
