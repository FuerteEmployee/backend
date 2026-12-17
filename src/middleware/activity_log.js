// Activity log: who changed what in the admin panel, from which device.
//
// Mounted once in app.js, before the routers. For every write (POST, PUT,
// PATCH, DELETE) made with an admin, sub-admin or super admin token it:
//   1. reads the record the request is about, before the handler runs;
//   2. lets the request run untouched;
//   3. after the answer has gone out, reads the record again and stores the
//      difference, the person, and the device and network it came from.
// Sign-in attempts on an admin's or sub-admin's phone number are logged too,
// including wrong codes: the sign-in code is shown on screen, so a sign-in from
// an unknown phone is the first sign of misuse.
//
// It must never break or slow down a request beyond one small read: every
// step is wrapped, and the write happens after the response is sent. A failure
// only loses that one log row, and says so in the server log.
'use strict';
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { describeDevice } = require('../utils/device_info');
const { diffRecords } = require('../utils/activity_diff');
const { clientIp } = require('../utils/client_ip');
const { istStartOfDay, istEndOfDay, istDateKey } = require('../utils/attendance_helpers');
const { isFrozenTenant } = require('../utils/frozen_tenants');

const PANEL_ROLES = new Set(['admin', 'subadmin', 'superadmin']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const OBJECT_ID = /^[a-f0-9]{24}$/i;

// Writes that are not changes a person made in the panel.
const IGNORED = [
    /^\/client\//, /^\/tracking\/update/, /^\/app\/update$/, /^\/app\/apk-release$/, /^\/cron\//,
    /^\/lens\/taps$/, /^\/device\/attendance\//, /^\/announcements\/(seen|[a-f0-9]{24}\/(read|respond))$/,
    /^\/users\/verify-add-employee$/, /^\/superadmin\/health\/run$/,
];

// What each part of the API is, in plain words, and which record it changes.
// `by` says how to find that record: the id in the path (default), the
// employee id in the path, the company's own settings, or the request body.
const ROUTES = [
    { re: /^\/attendance\/mark-absent$/, area: 'attendance', noun: 'attendance day', model: 'Attendance', by: 'markAbsent', verb: 'mark_absent', label: 'Marked absent' },
    { re: /^\/attendance\/(punch-in|punch-out|lunch-in|lunch-out)$/, area: 'attendance', noun: 'own punch' },
    { re: /^\/attendance\//, area: 'attendance', noun: 'attendance day', model: 'Attendance' },
    { re: /^\/regularizations\/[a-f0-9]{24}\/(approve|reject)$/, area: 'attendance', noun: 'punch correction', model: 'Regularization', alsoAttendance: true },
    { re: /^\/regularizations/, area: 'attendance', noun: 'punch correction', model: 'Regularization' },
    { re: /^\/geofence\/mode$/, area: 'attendance', noun: 'auto punch-out setting', model: 'Settings', by: 'settings', verb: 'edit' },
    { re: /^\/geofence\/revert\//, area: 'attendance', noun: 'auto punch-out', model: 'Attendance', verb: 'undo', label: 'Undid an auto punch-out' },
    { re: /^\/users\/admin-users/, area: 'sub-admins', noun: 'sub-admin', model: 'User' },
    { re: /^\/users\/employees\/[a-f0-9]{24}\/documents$/, area: 'employees', noun: 'ID documents', model: 'User', verb: 'upload' },
    { re: /^\/users\/employees/, area: 'employees', noun: 'employee', model: 'User' },
    { re: /^\/users\/profile$/, area: 'account', noun: 'own profile', model: 'User', by: 'self' },
    { re: /^\/users\/logout$/, area: 'sign-in', action: 'auth.logout', label: 'Signed out' },
    { re: /^\/shifts/, area: 'shifts', noun: 'shift', model: 'Shift' },
    { re: /^\/branches/, area: 'branches', noun: 'branch', model: 'Branch' },
    { re: /^\/departments/, area: 'departments', noun: 'department', model: 'Department' },
    { re: /^\/leave-types/, area: 'leaves', noun: 'leave type', model: 'LeaveType' },
    { re: /^\/leaves/, area: 'leaves', noun: 'leave', model: 'Leave' },
    { re: /^\/salary\/generate(-one)?$/, area: 'salary', noun: 'salary', verb: 'generate', label: 'Generated salary' },
    { re: /^\/salary/, area: 'salary', noun: 'salary', model: 'Salary' },
    { re: /^\/advance-salary/, area: 'salary', noun: 'advance / loan', model: 'AdvanceSalaryRequest' },
    { re: /^\/expenses\/group\//, area: 'expenses', noun: 'split expense' },
    { re: /^\/expenses/, area: 'expenses', noun: 'expense', model: 'Expense' },
    { re: /^\/tickets/, area: 'tickets', noun: 'ticket', model: 'Ticket' },
    { re: /^\/festivals/, area: 'holidays', noun: 'holiday', model: 'Festival' },
    { re: /^\/announcements/, area: 'notices', noun: 'notice', model: 'Announcement' },
    { re: /^\/asset-categories/, area: 'assets', noun: 'asset category', model: 'AssetCategory' },
    { re: /^\/assets/, area: 'assets', noun: 'asset', model: 'Asset' },
    { re: /^\/leads/, area: 'leads', noun: 'lead', model: 'Lead' },
    { re: /^\/devices\/pins\//, area: 'devices', noun: 'machine PIN', model: 'User', by: 'pathEmployee', verb: 'edit' },
    { re: /^\/devices/, area: 'devices', noun: 'biometric machine', model: 'Device' },
    { re: /^\/lens\/(admin\/)?faces\//, area: 'devices', noun: 'face', model: 'FaceProfile', by: 'pathEmployeeField' },
    { re: /^\/lens\/admin\/kiosks\//, area: 'devices', noun: 'face kiosk', model: 'LensKiosk' },
    { re: /^\/lens\//, area: 'devices', noun: 'face kiosk' },
    { re: /^\/tracking\/ping\//, area: 'tracking', noun: 'location ping', model: 'User', by: 'pathEmployee', verb: 'ping', label: 'Asked a phone for its location' },
    { re: /^\/tracking\/gps-penalties\//, area: 'tracking', noun: 'GPS-off penalty', model: 'GpsPenalty' },
    { re: /^\/settings/, area: 'settings', noun: 'company settings', model: 'Settings', by: 'settings' },
    { re: /^\/activity\/config$/, area: 'settings', noun: 'activity log setting', model: 'Settings', by: 'settings', verb: 'edit' },
    { re: /^\/superadmin\/tenants\/[a-f0-9]{24}\/feature-toggles$/, area: 'super admin', noun: 'company features', model: 'Subscription', by: 'tenantSubscription', verb: 'edit' },
    { re: /^\/superadmin\/tenants/, area: 'super admin', noun: 'company', model: 'User' },
    { re: /^\/superadmin\/plans/, area: 'super admin', noun: 'plan', model: 'Plan' },
    { re: /^\/superadmin\/invoices/, area: 'super admin', noun: 'invoice', model: 'Invoice' },
    { re: /^\/superadmin\/devices/, area: 'super admin', noun: 'biometric machine', model: 'Device' },
    { re: /^\/superadmin\//, area: 'super admin', noun: 'platform setting' },
    { re: /^\/app\//, area: 'super admin', noun: 'app release' },
];

const VERBS = {
    approve: ['approve', 'Approved'], reject: ['reject', 'Rejected'], repaid: ['repaid', 'Marked repaid'],
    pin: ['pin', 'Pinned / unpinned'], status: ['status', 'Changed the status of'], permanent: ['delete_permanent', 'Permanently deleted'],
    'clear-unresolved': ['clear', 'Cleared unknown taps on'],
};
const METHOD_VERBS = { POST: ['add', 'Added'], PUT: ['edit', 'Edited'], PATCH: ['edit', 'Edited'], DELETE: ['delete', 'Deleted'] };

function classify(method, path) {
    const route = ROUTES.find((r) => r.re.test(path)) || { area: 'other', noun: path.split('/')[1] || 'record' };
    const segments = path.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    const [verbKey, verbWord] = route.verb
        ? [route.verb, route.label || `${(METHOD_VERBS[method] || ['', 'Changed'])[1]} ${route.noun}`]
        : VERBS[last] || METHOD_VERBS[method] || ['change', 'Changed'];
    const label = route.label || (route.verb ? verbWord : `${verbWord} ${route.noun}`);
    const id = segments.find((s) => OBJECT_ID.test(s)) || null;
    return {
        ...route,
        action: route.action || `${route.area.replace(/[^a-z]+/g, '_')}.${verbKey}`,
        label: label.charAt(0).toUpperCase() + label.slice(1),
        id,
    };
}

const model = (name) => (name && mongoose.models[name]) || null;

/** The record a request is about: its query, or null when there is none. */
function recordQuery(c, req, tokenUser) {
    const M = model(c.model);
    if (!M) return null;
    const adminId = tokenUser.adminId;
    switch (c.by) {
        case 'settings': return { M, filter: { adminId } };
        case 'self': return { M, filter: { _id: tokenUser.userId } };
        case 'pathEmployee': return c.id ? { M, filter: { _id: c.id } } : null;
        case 'pathEmployeeField': return c.id ? { M, filter: { employeeId: c.id } } : null;
        case 'tenantSubscription': return c.id ? { M, filter: { adminId: c.id } } : null;
        case 'markAbsent': {
            const { employeeId, date } = req.body || {};
            const d = typeof date === 'string' ? new Date(date) : null;
            if (!employeeId || !OBJECT_ID.test(String(employeeId)) || !d || Number.isNaN(d.getTime())) return null;
            return { M, filter: { adminId, employeeId: String(employeeId), date: { $gte: istStartOfDay(d), $lte: istEndOfDay(d) } } };
        }
        default: return c.id ? { M, filter: { _id: c.id } } : null;
    }
}

async function readOne(q) {
    if (!q) return null;
    try { return await q.M.findOne(q.filter).lean(); } catch { return null; }
}

/** For a correction decision: the attendance day it changes. */
async function attendanceOfCorrection(reg) {
    const Att = model('Attendance');
    if (!reg || !Att) return null;
    if (reg.attendanceId) {
        const q = { M: Att, filter: { _id: reg.attendanceId } };
        return { q, doc: await readOne(q) };
    }
    const q = { M: Att, filter: { adminId: reg.adminId, employeeId: reg.employeeId, date: { $gte: istStartOfDay(reg.date), $lte: istEndOfDay(reg.date) } } };
    return { q, doc: await readOne(q) };
}

const normPhone = (p) => {
    const d = String(p ?? '').replace(/\D/g, '');
    return d.length >= 10 ? d.slice(-10) : null;
};

function tokenOf(req) {
    const h = req.headers.authorization;
    if (!h) return null;
    const t = h.startsWith('Bearer ') ? h.slice(7) : h;
    try {
        const d = jwt.verify(t, process.env.JWT_SECRET);
        return d && !d.scope ? d : null;
    } catch {
        return null;
    }
}

function deviceOf(req) {
    return describeDevice({
        ip: clientIp(req) || (req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || null,
        userAgent: req.headers['user-agent'],
        clientInfo: req.headers['x-client-info'],
        clientGeo: req.headers['x-client-geo'],
    });
}

/** Wrap res.json to keep the answer's id and refusal message (never its body). */
function captureAnswer(res) {
    const seen = { id: null, code: null, message: null };
    const original = res.json.bind(res);
    res.json = (body) => {
        try {
            if (body && typeof body === 'object') {
                const doc = body.data && typeof body.data === 'object' ? body.data : body;
                const id = doc._id || body._id || body.user?._id || body.employee?._id;
                if (id && OBJECT_ID.test(String(id))) seen.id = String(id);
                if (typeof body.code === 'string') seen.code = body.code.slice(0, 40);
                if (typeof body.message === 'string') seen.message = body.message.slice(0, 300);
            }
        } catch { /* never let logging touch the answer */ }
        return original(body);
    };
    return seen;
}

async function names(doc, modelName) {
    const target = { type: modelName || null, id: doc?._id ? String(doc._id) : null, name: null, employeeId: null, employeeName: null, date: null };
    if (!doc) return target;
    target.name = doc.name || doc.leaveName || doc.title || doc.categoryName || doc.serialNumber || doc.branchName || doc.departmentName || doc.shiftName || null;
    if (doc.date) { try { target.date = istDateKey(doc.date); } catch { /* ignore */ } }
    const empId = modelName === 'User' ? doc._id : (doc.employeeId || doc.userId || null);
    if (empId) {
        target.employeeId = String(empId);
        if (modelName === 'User') target.employeeName = doc.name || null;
        else {
            const U = model('User');
            const u = U ? await U.findById(empId).select('name').lean().catch(() => null) : null;
            target.employeeName = u?.name || null;
        }
    }
    if (typeof target.name === 'string') target.name = target.name.slice(0, 120);
    return target;
}

async function write(entry) {
    // A frozen company is promised that this code writes nothing for it.
    if (isFrozenTenant(entry.adminId)) return;
    const ActivityLog = model('ActivityLog') || require('../models/ActivityLog');
    await ActivityLog.create(entry);
}

// ── Sign-in attempts ────────────────────────────────────────────────────────
async function logSignIn(req, res, kind, answer, device) {
    const phone = normPhone(req.body?.phone);
    if (!phone) return;
    const U = model('User');
    const user = U ? await U.findOne({ phone }).select('name role adminId phone').lean() : null;
    if (!user || !PANEL_ROLES.has(user.role)) return;
    const ok = res.statusCode < 400;
    const action = kind === 'request'
        ? (ok ? 'auth.code_requested' : 'auth.code_refused')
        : (ok ? 'auth.login' : 'auth.login_failed');
    const label = { 'auth.code_requested': 'Asked for a sign-in code', 'auth.code_refused': 'Sign-in code refused', 'auth.login': 'Signed in', 'auth.login_failed': 'Sign-in failed' }[action];
    await write({
        adminId: user.role === 'subadmin' ? user.adminId : user._id,
        actor: { userId: user._id, name: user.name, role: user.role, phone: user.phone },
        action, label, area: 'sign-in', method: req.method, path: req.originalUrl.split('?')[0].slice(0, 200),
        status: res.statusCode, ok,
        message: ok ? null : (answer.code || answer.message),
        device,
    });
}

// ── The middleware ──────────────────────────────────────────────────────────
function activityLog(req, res, next) {
    if (!WRITE_METHODS.has(req.method) || !req.path.startsWith('/api/')) return next();
    const path = req.path.slice(4); // without /api
    if (IGNORED.some((re) => re.test(path))) return next();

    try {
        if (path === '/users/login-request' || path === '/users/verify-otp') {
            const answer = captureAnswer(res);
            const device = deviceOf(req);
            const kind = path === '/users/login-request' ? 'request' : 'verify';
            res.on('finish', () => {
                logSignIn(req, res, kind, answer, device).catch((e) => console.error('[activity-log] sign-in', e.message));
            });
            return next();
        }

        const tokenUser = tokenOf(req);
        if (!tokenUser || !PANEL_ROLES.has(tokenUser.role)) return next();

        const c = classify(req.method, path);
        const device = deviceOf(req);
        const answer = captureAnswer(res);
        const q = recordQuery(c, req, tokenUser);

        Promise.resolve()
            .then(async () => {
                const before = await readOne(q);
                const corr = c.alsoAttendance ? await attendanceOfCorrection(before) : null;
                return { before, corr };
            })
            .catch(() => ({ before: null, corr: null }))
            .then(({ before, corr }) => {
                res.on('finish', () => {
                    (async () => {
                        // The record of who acted is the database's, not the token's.
                        const actor = req.currentUser;
                        if (!actor || !PANEL_ROLES.has(actor.role)) return;
                        const ok = res.statusCode < 400;
                        let after = null;
                        let changes = [];
                        let target = await names(before, c.model);
                        if (ok) {
                            const afterQuery = q || (answer.id && model(c.model) ? { M: model(c.model), filter: { _id: answer.id } } : null);
                            after = req.method === 'DELETE' && c.by !== 'settings' ? null : await readOne(afterQuery);
                            changes = diffRecords(before, after);
                            if (!before && after) target = await names(after, c.model);
                            if (corr && corr.q) {
                                const attAfter = await readOne(corr.q);
                                changes = changes.concat(diffRecords(corr.doc, attAfter).map((x) => ({ ...x, field: `attendance.${x.field}` })));
                            }
                        } else {
                            // A refused request names its target only by id: its
                            // details may belong to another company.
                            target = { type: c.model || null, id: c.id, name: null, employeeId: null, employeeName: null, date: null };
                        }
                        // A super admin's change to a company is filed under that
                        // company (its owner can see what support changed), except
                        // a permanent delete, whose company no longer exists.
                        const onTenant = actor.role === 'superadmin' && /^\/superadmin\/tenants\/[a-f0-9]{24}/.test(path) && !/\/permanent$/.test(path);
                        const adminId = actor.role === 'superadmin' ? (onTenant ? c.id : actor._id) : (req.adminId || actor.adminId || actor._id);
                        await write({
                            adminId,
                            actor: { userId: actor._id, name: actor.name, role: actor.role, phone: actor.phone },
                            action: c.action,
                            label: c.label,
                            area: c.area,
                            method: req.method,
                            path: req.originalUrl.split('?')[0].slice(0, 200),
                            status: res.statusCode,
                            ok,
                            message: ok ? null : (answer.message || answer.code),
                            target,
                            changes: changes.slice(0, 80),
                            device,
                        });
                    })().catch((e) => console.error('[activity-log]', req.method, path, e.message));
                });
                next();
            });
    } catch (e) {
        console.error('[activity-log] setup', e.message);
        next();
    }
}

module.exports = { activityLog, classify };
