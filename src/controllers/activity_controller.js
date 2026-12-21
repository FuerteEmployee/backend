// Activity log pages: who changed what, from which device and network.
// The rows are written by middleware/activity_log.js.
'use strict';
const mongoose = require('mongoose');
const ActivityLog = require('../models/ActivityLog');
const Settings = require('../models/Settings');
const { lookupPlaces } = require('../utils/ip_place');
const { istStartOfDay, istEndOfDay } = require('../utils/attendance_helpers');

const isId = (v) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v) && /^[a-f0-9]{24}$/i.test(v);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The company whose log is read: an admin's own; a super admin may pick one. */
function tenantOf(req) {
    if (req.currentUser.role === 'superadmin' && isId(req.query.adminId)) return new mongoose.Types.ObjectId(req.query.adminId);
    return new mongoose.Types.ObjectId(String(req.adminId));
}

function dayOrNull(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const d = new Date(`${s}T12:00:00+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
}

function buildFilter(req) {
    const q = req.query || {};
    const filter = { adminId: tenantOf(req) };
    const from = dayOrNull(q.from);
    const to = dayOrNull(q.to);
    if (from || to) {
        filter.createdAt = {};
        if (from) filter.createdAt.$gte = istStartOfDay(from);
        if (to) filter.createdAt.$lte = istEndOfDay(to);
    }
    if (isId(q.actorId)) filter['actor.userId'] = new mongoose.Types.ObjectId(q.actorId);
    if (typeof q.area === 'string' && q.area && q.area.length <= 30) filter.area = q.area;
    if (q.kind === 'signin') filter.area = 'sign-in';
    if (q.kind === 'changes') filter.area = { $ne: 'sign-in' };
    if (q.result === 'ok') filter.ok = true;
    if (q.result === 'failed') filter.ok = false;
    if (typeof q.installId === 'string' && q.installId && q.installId.length <= 64) filter['device.installId'] = q.installId;
    if (typeof q.ip === 'string' && q.ip && q.ip.length <= 64) filter['device.ip'] = q.ip;
    if (isId(q.employeeId)) filter['target.employeeId'] = q.employeeId;
    if (typeof q.search === 'string' && q.search.trim()) {
        const re = new RegExp(escapeRe(q.search.trim().slice(0, 60)), 'i');
        filter.$or = [{ label: re }, { 'target.name': re }, { 'target.employeeName': re }, { 'actor.name': re }, { 'device.ip': re }];
    }
    return filter;
}

/** Fill in city and operator for addresses not looked up yet. */
async function resolvePlaces(rows) {
    const ips = [...new Set(rows.filter((r) => r.device?.ip && !r.place?.resolved).map((r) => r.device.ip))];
    if (!ips.length) return rows;
    const found = await lookupPlaces(ips);
    await Promise.all(ips.map((ip) => {
        const p = found[ip] || {};
        const place = { resolved: true, city: p.city || null, region: p.region || null, country: p.country || null, network: p.network || null };
        for (const r of rows) if (r.device?.ip === ip) r.place = place;
        // Only rows of addresses the lookup could judge (a failed lookup stays
        // unresolved and is tried again next time).
        if (!(ip in found)) return null;
        return ActivityLog.updateMany({ 'device.ip': ip, 'place.resolved': { $ne: true } }, { $set: { place } }).catch(() => null);
    }));
    return rows;
}

// GET /api/activity
exports.listActivity = async (req, res) => {
    try {
        const filter = buildFilter(req);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const [rows, total, people] = await Promise.all([
            ActivityLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            ActivityLog.countDocuments(filter),
            ActivityLog.aggregate([
                { $match: { adminId: filter.adminId } },
                { $group: { _id: '$actor.userId', name: { $last: '$actor.name' }, role: { $last: '$actor.role' }, count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 100 },
            ]),
        ]);
        await resolvePlaces(rows);
        res.json({ rows, total, page, limit, people: people.map((p) => ({ userId: p._id, name: p.name, role: p.role, count: p.count })) });
    } catch (err) {
        console.error('[activity] list', err.message);
        res.status(500).json({ message: 'Could not load the activity log. Please try again.' });
    }
};

// GET /api/activity/devices: every device that signed in or made a change.
exports.listDevices = async (req, res) => {
    try {
        const adminId = tenantOf(req);
        const since = new Date(Date.now() - Math.min(Math.max(parseInt(req.query.days, 10) || 90, 1), 730) * 86400_000);
        const groups = await ActivityLog.aggregate([
            { $match: { adminId, createdAt: { $gte: since } } },
            { $sort: { createdAt: 1 } },
            {
                $group: {
                    // An install id when the app sent one; otherwise the browser's
                    // own description, which is the best a plain browser offers.
                    _id: { actor: '$actor.userId', device: { $ifNull: ['$device.installId', '$device.userAgent'] } },
                    actorName: { $last: '$actor.name' },
                    actorRole: { $last: '$actor.role' },
                    firstSeen: { $first: '$createdAt' },
                    lastSeen: { $last: '$createdAt' },
                    signIns: { $sum: { $cond: [{ $eq: ['$action', 'auth.login'] }, 1, 0] } },
                    failedSignIns: { $sum: { $cond: [{ $eq: ['$action', 'auth.login_failed'] }, 1, 0] } },
                    changes: { $sum: { $cond: [{ $and: [{ $ne: ['$area', 'sign-in'] }, '$ok'] }, 1, 0] } },
                    ips: { $addToSet: '$device.ip' },
                    device: { $last: '$device' },
                    place: { $last: '$place' },
                },
            },
            { $sort: { lastSeen: -1 } },
            { $limit: 300 },
        ]);
        const ips = [...new Set(groups.flatMap((g) => g.ips || []).filter(Boolean))];
        const found = await lookupPlaces(ips);
        const devices = groups.map((g) => ({
            actorId: g._id.actor,
            actorName: g.actorName,
            actorRole: g.actorRole,
            installId: g.device?.installId || null,
            firstSeen: g.firstSeen,
            lastSeen: g.lastSeen,
            signIns: g.signIns,
            failedSignIns: g.failedSignIns,
            changes: g.changes,
            device: g.device,
            networks: (g.ips || []).filter(Boolean).slice(0, 20).map((ip) => ({ ip, ...(found[ip] || {}) })),
        }));
        res.json({ devices, since });
    } catch (err) {
        console.error('[activity] devices', err.message);
        res.status(500).json({ message: 'Could not load the devices. Please try again.' });
    }
};

// GET /api/activity/config: whether the panel should ask for the device's location.
exports.getConfig = async (req, res) => {
    try {
        const s = await Settings.findOne({ adminId: req.adminId }).select('audit').lean();
        res.json({ askLocation: s?.audit?.askAdminLocation === true });
    } catch (err) {
        res.json({ askLocation: false });
    }
};

// PUT /api/activity/config  { askLocation: boolean }  (company owner only)
exports.updateConfig = async (req, res) => {
    try {
        const v = req.body?.askLocation;
        if (typeof v !== 'boolean') return res.status(400).json({ message: 'askLocation must be true or false.' });
        await Settings.updateOne({ adminId: req.adminId }, { $set: { 'audit.askAdminLocation': v } }, { upsert: true });
        res.json({ askLocation: v });
    } catch (err) {
        console.error('[activity] config', err.message);
        res.status(500).json({ message: 'Could not save. Please try again.' });
    }
};
