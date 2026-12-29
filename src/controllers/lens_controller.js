// ─────────────────────────────────────────────────────────────────────────────
// Face kiosk (BOTLens).
//
// The kiosk only RECOGNISES. Everything it used to keep for itself now lives
// here: the faces (FaceProfile), who it is (LensKiosk), and what a sighting
// means -- a sighting is a tap, stored and read exactly like a fingerprint
// machine's (utils/tap_ingest.js), in one day timeline with the app's punches.
// The kiosk shows the answer this file sends back, so the kiosk and the
// attendance record can no longer disagree.
//
// Four kinds of caller:
//   · the admin signing in on a kiosk (their own token) -- creates the kiosk
//     and gets the kiosk's key;
//   · the kiosk itself (its key, protectLens) -- faces, employees, taps;
//   · the admin panel (panelOnly) -- lists and switches off kiosks and faces;
//   · the company's CRM (its read-only key, protectCrm) -- the day sheet only.
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const PunchLog = require('../models/PunchLog');
const Settings = require('../models/Settings');
const FaceProfile = require('../models/FaceProfile');
const LensKiosk = require('../models/LensKiosk');
const { cloudinary } = require('../config/cloudinary');
const { decrypt: decryptSecret } = require('../utils/reversible_crypto');
const { recordTap } = require('../utils/tap_ingest');
const { debounceMs } = require('../utils/punch_reconcile');
const { withEmployeeLock } = require('../utils/employee_lock');
const { istDateKey, istStartOfDay, istHHMM } = require('../utils/attendance_helpers');

const KIOSK_KEY_DAYS = 180;
const ENROLL_GRANT_MINUTES = 15;
const MAX_KIOSKS_PER_COMPANY = 20;

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const isId = (v) => mongoose.isValidObjectId(v);
// Fewer scan angles than this and a face is shown as needing a rescan: the old
// kiosk's imported faces have 1, a full 360-degree scan has 7.
const GOOD_FACE_ANGLES = 4;
const faceAngles = (adminId, extra = {}) => FaceProfile.aggregate([
    { $match: { adminId: oid(adminId), ...extra } },
    { $project: { employeeId: 1, thumbnailUrl: 1, updatedAt: 1, createdAt: 1, kioskId: 1, createdBy: 1, angles: { $size: { $ifNull: ['$embeddings', []] } } } },
]);
// Employees that count: of this company, not switched off.
const activeEmployee = (adminId) => ({ adminId: oid(adminId), role: 'employee', status: { $ne: 'inactive' } });

/**
 * The faces "version" kiosks compare to decide whether to reload faces: how
 * many faces of ACTIVE employees there are, plus the newest change. It used to
 * be the newest change only, so removing a face that was not the newest (or
 * switching an employee off) left it unchanged and every kiosk kept matching
 * that person until it restarted; and /me and /faces computed it over
 * different sets, so they could disagree for good and a kiosk reloaded faces
 * on every frame. Both now use this one function.
 */
function versionOf(faces) {
    const latest = faces.reduce((m, f) => Math.max(m, new Date(f.updatedAt).getTime()), 0);
    return faces.length ? `${faces.length}-${new Date(latest).toISOString()}` : null;
}

async function activeFacesSummary(adminId) {
    const people = await User.find(activeEmployee(adminId)).select('_id').lean();
    const faces = await FaceProfile.find({ adminId: oid(adminId), employeeId: { $in: people.map((p) => p._id) } })
        .select('updatedAt').lean();
    return versionOf(faces);
}

function sendError(res, err, where) {
    if (err && err.name === 'ValidationError') {
        const first = Object.values(err.errors || {})[0];
        return res.status(400).json({ message: first?.message || 'Some details are not valid.' });
    }
    console.error(`[lens] ${where}:`, err && err.message);
    return res.status(500).json({ message: 'Something went wrong. Please try again.' });
}

// ── Kiosk set-up (the admin, on the kiosk) ──────────────────────────────────

/**
 * POST /api/lens/kiosks  (admin's own token)
 * Body: { name }. Creates the kiosk and returns its key. The kiosk keeps only
 * the key and forgets the admin's sign-in.
 */
exports.createKiosk = async (req, res) => {
    try {
        const adminId = oid(req.adminId);
        // Signing in again on a tablet (a cleared browser, a private window)
        // used to add a new kiosk every time. Now the admin picks the existing
        // one (kioskId), and typing an existing kiosk's name reuses it too.
        let kiosk = null;
        let created = false;
        if (req.body?.kioskId !== undefined) {
            if (!isId(req.body.kioskId)) return res.status(400).json({ message: 'Unknown kiosk.' });
            kiosk = await LensKiosk.findOne({ _id: oid(req.body.kioskId), adminId, revokedAt: null });
            if (!kiosk) return res.status(404).json({ message: 'That kiosk is switched off or no longer exists. Give this one a name instead.' });
        } else {
            const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
            if (!name || name.length > 60) {
                return res.status(400).json({ message: 'Give this kiosk a name of up to 60 letters, for example "Reception".' });
            }
            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            kiosk = await LensKiosk.findOne({ adminId, revokedAt: null, name: new RegExp(`^${escaped}$`, 'i') });
            if (!kiosk) {
                const active = await LensKiosk.countDocuments({ adminId, revokedAt: null });
                if (active >= MAX_KIOSKS_PER_COMPANY) {
                    return res.status(409).json({ message: `Your company already has ${MAX_KIOSKS_PER_COMPANY} kiosks. Pick one of them, or switch one off first.` });
                }
                kiosk = await LensKiosk.create({ adminId, name, createdBy: req.userId });
                created = true;
            }
        }
        if (!created) await LensKiosk.updateOne({ _id: kiosk._id }, { $set: { lastSeenAt: new Date() } });
        const key = jwt.sign(
            { scope: 'lens', kioskId: String(kiosk._id), adminId: String(req.adminId) },
            process.env.JWT_SECRET,
            { expiresIn: `${KIOSK_KEY_DAYS}d` },
        );
        res.status(created ? 201 : 200).json({ key, kiosk: { _id: kiosk._id, name: kiosk.name }, reused: !created, expiresInDays: KIOSK_KEY_DAYS });
    } catch (err) {
        sendError(res, err, 'createKiosk');
    }
};

/** GET /api/lens/kiosks -- this company's kiosks that are on, for the sign-in step on a tablet. */
exports.listKiosksForSetup = async (req, res) => {
    try {
        const kiosks = await LensKiosk.find({ adminId: oid(req.adminId), revokedAt: null })
            .sort({ lastSeenAt: -1, createdAt: -1 }).select('name lastSeenAt createdAt').lean();
        res.json(kiosks.map((k) => ({ _id: k._id, name: k.name, lastSeenAt: k.lastSeenAt || null, createdAt: k.createdAt })));
    } catch (err) {
        sendError(res, err, 'listKiosksForSetup');
    }
};

// ── The kiosk itself (its key) ──────────────────────────────────────────────

/** GET /api/lens/me -- who this kiosk is, and whether its faces changed. */
exports.me = async (req, res) => {
    try {
        const [latest, settings] = await Promise.all([
            activeFacesSummary(req.adminId),
            Settings.findOne({ adminId: oid(req.adminId) }).select('attendance.punchDebounceSeconds').lean(),
        ]);
        res.json({
            company: { _id: req.adminId, name: req.kioskAdmin?.companyName || req.kioskAdmin?.name || '' },
            kiosk: { _id: req.kioskId, name: req.kiosk?.name || '' },
            facesVersion: latest,
            today: istDateKey(new Date()),
            serverTime: new Date().toISOString(),
            repeatSeconds: Math.round(debounceMs(settings) / 1000),
        });
    } catch (err) {
        sendError(res, err, 'me');
    }
};

/**
 * GET /api/lens/employees -- names to register a face for. Id, name and
 * whether a face is already registered; nothing else (no phone, bank or PAN).
 */
exports.listEmployees = async (req, res) => {
    try {
        const [people, faces] = await Promise.all([
            User.find(activeEmployee(req.adminId)).select('name').sort({ name: 1 }).lean(),
            faceAngles(req.adminId),
        ]);
        const byEmp = new Map(faces.map((f) => [String(f.employeeId), f]));
        res.json(people.map((p) => {
            const f = byEmp.get(String(p._id));
            return {
                _id: p._id, name: p.name, hasFace: !!f, thumbnailUrl: f?.thumbnailUrl || null, faceUpdatedAt: f?.updatedAt || null,
                angles: f ? f.angles : 0, needsRescan: !!f && f.angles < GOOD_FACE_ANGLES,
            };
        }));
    } catch (err) {
        sendError(res, err, 'listEmployees');
    }
};

/**
 * GET /api/lens/faces -- every registered face of THIS company's active
 * employees, for matching. A face whose employee is switched off is left out,
 * so leaving the company stops recognition with no other step.
 */
exports.listFaces = async (req, res) => {
    try {
        const people = await User.find(activeEmployee(req.adminId)).select('name').lean();
        const names = new Map(people.map((p) => [String(p._id), p.name]));
        const faces = await FaceProfile.find({ adminId: oid(req.adminId), employeeId: { $in: people.map((p) => p._id) } })
            .select('employeeId embeddings modelVersion updatedAt')
            .lean();

        res.json({
            version: versionOf(faces),
            faces: faces.map((f) => ({
                employeeId: f.employeeId,
                name: names.get(String(f.employeeId)) || '',
                embeddings: f.embeddings,
                modelVersion: f.modelVersion,
            })),
        });
    } catch (err) {
        sendError(res, err, 'listFaces');
    }
};

// Wrong BOTLens passwords per kiosk: a shared tablet must not be a place to
// guess the admin's password at leisure. In memory, like the sign-in limits.
const grantFailures = new Map();
const GRANT_WINDOW_MS = 15 * 60 * 1000;
const GRANT_MAX_FAILURES = 5;

/**
 * POST /api/lens/enroll-grant  { email, password }
 * The admin proves they are at the kiosk before faces can be changed. Returns
 * a short grant (15 min) the kiosk sends with each face change, checked here.
 * Replaces a flag the kiosk page used to keep in the browser, which anyone
 * could set.
 */
exports.enrollGrant = async (req, res) => {
    try {
        const now = Date.now();
        const rec = grantFailures.get(req.kioskId);
        if (rec && now - rec.since < GRANT_WINDOW_MS && rec.count >= GRANT_MAX_FAILURES) {
            return res.status(429).json({ message: 'Too many wrong tries. Wait 15 minutes and try again.' });
        }
        const fail = () => {
            const r = rec && now - rec.since < GRANT_WINDOW_MS ? rec : { since: now, count: 0 };
            r.count += 1;
            grantFailures.set(req.kioskId, r);
            return res.status(401).json({ message: 'Incorrect email or password' });
        };

        const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        const admin = await User.findOne({ _id: oid(req.adminId), role: 'admin' }).select('botlensEmail botlensPasswordEnc').lean();
        if (!admin?.botlensEmail || !admin?.botlensPasswordEnc) {
            return res.status(403).json({ message: 'No BOTLens email and password are set for your company. Ask B.O.T support to set them.' });
        }
        if (!email || admin.botlensEmail.toLowerCase() !== email) return fail();
        const actual = decryptSecret(admin.botlensPasswordEnc) || '';
        const ok = actual.length === password.length
            && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(password));
        if (!ok) return fail();

        grantFailures.delete(req.kioskId);
        const grant = jwt.sign(
            { scope: 'lens-enroll', kioskId: req.kioskId, adminId: req.adminId },
            process.env.JWT_SECRET,
            { expiresIn: `${ENROLL_GRANT_MINUTES}m` },
        );
        res.json({ grant, expiresInSec: ENROLL_GRANT_MINUTES * 60 });
    } catch (err) {
        sendError(res, err, 'enrollGrant');
    }
};

/** Middleware: a valid enroll grant for THIS kiosk, in `x-enroll-grant`. */
exports.requireEnrollGrant = (req, res, next) => {
    try {
        const g = jwt.verify(String(req.headers['x-enroll-grant'] || ''), process.env.JWT_SECRET);
        if (g.scope === 'lens-enroll' && g.kioskId === req.kioskId && g.adminId === req.adminId) return next();
    } catch { /* falls through */ }
    return res.status(401).json({ code: 'enroll_grant_needed', message: 'Enter the BOTLens email and password again to change faces.' });
};

// One small picture of who is registered, so the admin can see it. 240 px,
// never the full scan.
async function uploadThumbnail(dataUrl) {
    if (typeof dataUrl !== 'string' || dataUrl.length > 1024 * 1024
        || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) return null;
    const result = await cloudinary.uploader.upload(dataUrl, {
        folder: 'lens/faces',
        resource_type: 'image',
        transformation: [{ width: 240, height: 240, crop: 'limit', quality: 'auto', fetch_format: 'auto' }],
    });
    return result.secure_url;
}

/**
 * PUT /api/lens/faces/:employeeId  (kiosk key + enroll grant)
 * Body: { embeddings: [[128 numbers], ...], thumbnail?: data URL }
 */
exports.saveFace = async (req, res) => {
    try {
        const { employeeId } = req.params;
        if (!isId(employeeId)) return res.status(400).json({ message: 'Pick an employee.' });
        const person = await User.findOne({ _id: oid(employeeId), ...activeEmployee(req.adminId) }).select('name').lean();
        if (!person) return res.status(404).json({ message: 'That employee is not in your company, or is switched off.' });

        const embeddings = req.body?.embeddings;
        const valid = Array.isArray(embeddings) && embeddings.length >= 1 && embeddings.length <= 12
            && embeddings.every((v) => Array.isArray(v) && v.length === 128 && v.every((x) => typeof x === 'number' && Number.isFinite(x)));
        if (!valid) return res.status(400).json({ message: 'The face scan did not come through. Scan again.' });

        let thumbnailUrl;
        try {
            thumbnailUrl = await uploadThumbnail(req.body?.thumbnail);
        } catch (e) {
            console.error('[lens] thumbnail upload failed:', e.message);
            thumbnailUrl = null; // the face still works without its picture
        }

        const set = {
            embeddings,
            modelVersion: typeof req.body?.modelVersion === 'string' ? req.body.modelVersion.slice(0, 40) : 'sface_2021dec',
            createdBy: req.kiosk?.createdBy || null,
            kioskId: oid(req.kioskId),
        };
        if (thumbnailUrl) set.thumbnailUrl = thumbnailUrl;

        const face = await FaceProfile.findOneAndUpdate(
            { adminId: oid(req.adminId), employeeId: oid(employeeId) },
            { $set: set },
            { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
        ).select('employeeId thumbnailUrl updatedAt').lean();
        res.json({ ok: true, employee: { _id: person._id, name: person.name }, face });
    } catch (err) {
        sendError(res, err, 'saveFace');
    }
};

/** DELETE /api/lens/faces/:employeeId  (kiosk key + enroll grant) */
exports.deleteFace = async (req, res) => {
    try {
        const { employeeId } = req.params;
        if (!isId(employeeId)) return res.status(400).json({ message: 'Pick an employee.' });
        const r = await FaceProfile.deleteOne({ adminId: oid(req.adminId), employeeId: oid(employeeId) });
        res.json({ ok: true, removed: r.deletedCount });
    } catch (err) {
        sendError(res, err, 'deleteFace');
    }
};

// Plain words for what a tap did, shown on the kiosk.
const DONE_WORDS = {
    'punch-in': 'punched in',
    'punch-out': 'punched out',
    'lunch-in': 'started lunch',
    'lunch-out': 'came back from lunch',
};

function tapMessage(action, at, day, reason, extra = {}) {
    const t = istHHMM(at);
    const next = extra.nextAt ? ` Next punch after ${istHHMM(extra.nextAt)}.` : '';
    if (reason === 'debounced') {
        return extra.lastTapTime ? `Already recorded at ${istHHMM(extra.lastTapTime)}.${next}` : 'Already recorded. Please wait a moment.';
    }
    if (reason === 'near_punch') {
        const did = DONE_WORDS[extra.nearAction] || 'punched';
        return `You already ${did} at ${istHHMM(extra.lastTapTime)}.${next}`;
    }
    if (reason === 'duplicate') return 'Already recorded.';
    switch (action) {
        case 'punch-in': return `Punched in at ${t}`;
        case 'punch-out': return `Punched out at ${t}`;
        case 'lunch-in': return `Lunch started at ${t}`;
        case 'lunch-out': return `Back from lunch at ${t}`;
        default:
            return day?.punchIn ? `Seen at ${t}. Punched in at ${istHHMM(day.punchIn)}.` : `Seen at ${t}`;
    }
}

/**
 * POST /api/lens/taps  (kiosk key)
 * Body: { employeeId, tapTime?, score? }
 *
 * A sighting is a tap. It is stored and the day rebuilt exactly as a
 * fingerprint machine's would be, and the answer -- what it meant, and the
 * day as it now stands -- is what the kiosk shows.
 *
 * `tapTime` is when the kiosk saw the face (its retry of the same sighting
 * sends the same time, so the unique tap index makes it count once). A time
 * that is not plausible -- in the future, or more than a day old -- is
 * replaced by now.
 */
exports.recordSighting = async (req, res) => {
    try {
        const { employeeId } = req.body || {};
        if (!isId(employeeId)) return res.status(400).json({ message: 'Unknown person.' });
        const person = await User.findOne({ _id: oid(employeeId), ...activeEmployee(req.adminId) }).select('name').lean();
        if (!person) return res.status(404).json({ message: 'This person is not an active employee of this company.' });

        const now = Date.now();
        const sent = req.body?.tapTime ? new Date(req.body.tapTime) : null;
        // Up to 7 days old: a kiosk's outbox can hold a sighting through a long
        // outage, and its real time matters (same limit as a machine's clock).
        const tapTime = sent && !Number.isNaN(sent.getTime()) && sent.getTime() <= now + 60 * 1000 && sent.getTime() >= now - 7 * 24 * 3600 * 1000
            ? sent
            : new Date(now);
        const score = Number.isFinite(Number(req.body?.score)) ? Math.max(0, Math.min(1, Number(req.body.score))) : null;

        const settings = await Settings.findOne({ adminId: oid(req.adminId) }).select('attendance').lean();
        const serialNumber = `LENS-${req.kioskId}`;
        const pin = String(employeeId);

        const outcome = await withEmployeeLock(`punch:${employeeId}`, () => recordTap({
            adminId: oid(req.adminId), employeeId: oid(employeeId), tapTime,
            source: 'lens', serialNumber, pin, settings, score,
        }));

        const [y, m, d] = outcome.dayKey.split('-').map(Number);
        const dayStart = istStartOfDay(new Date(Date.UTC(y, m - 1, d, 12)));
        const [day, mine] = await Promise.all([
            Attendance.findOne({ adminId: oid(req.adminId), employeeId: oid(employeeId), date: dayStart })
                .select('punchIn punchOut lunchInTime lunchOutTime shifts punchOutIsProvisional').lean(),
            PunchLog.findOne({ serialNumber, pin, deviceTime: tapTime }).select('derivedAction').lean(),
        ]);

        const action = outcome.recorded ? (mine?.derivedAction || null) : null;
        let retryAfterSec = 0;
        let nextAt = null;
        // Same window after another tap (`debounced`) or after a phone punch
        // (`near_punch`): the kiosk waits that long before sending this person again.
        if ((outcome.reason === 'debounced' || outcome.reason === 'near_punch') && outcome.lastTapTime) {
            nextAt = new Date(new Date(outcome.lastTapTime).getTime() + debounceMs(settings));
            retryAfterSec = Math.max(1, Math.ceil((nextAt.getTime() - now) / 1000));
        }
        const open = !!(day && day.punchIn && (!day.punchOut || day.punchOutIsProvisional));

        res.status(outcome.recorded ? 201 : 200).json({
            recorded: !!outcome.recorded,
            reason: outcome.reason || null,
            action,
            at: tapTime,
            employee: { _id: person._id, name: person.name },
            day: day ? {
                punchIn: day.punchIn || null,
                punchOut: day.punchOut || null,
                lunchInTime: day.lunchInTime || null,
                lunchOutTime: day.lunchOutTime || null,
                sessions: (day.shifts || []).length,
                onDuty: open,
            } : null,
            retryAfterSec,
            message: tapMessage(action, tapTime, day, outcome.recorded ? null : outcome.reason, {
                lastTapTime: outcome.lastTapTime, nearAction: outcome.nearAction, nextAt,
            }),
        });
    } catch (err) {
        sendError(res, err, 'recordSighting');
    }
};

/**
 * GET /api/lens/activity -- today's face-kiosk taps for this company, newest
 * first, for the kiosk's "recent" list. Read from the taps themselves, so it
 * shows what the server recorded, not what the kiosk assumed.
 */
exports.activity = async (req, res) => {
    try {
        const since = istStartOfDay(new Date());
        const taps = await PunchLog.find({ adminId: oid(req.adminId), source: 'lens', deviceTime: { $gte: since } })
            .sort({ deviceTime: -1 }).limit(50)
            .select('employeeId deviceTime derivedAction discarded discardReason')
            .lean();
        const people = await User.find({ _id: { $in: [...new Set(taps.map((t) => String(t.employeeId)))].map(oid) } }).select('name').lean();
        const names = new Map(people.map((p) => [String(p._id), p.name]));
        res.json(taps.map((t) => ({
            employeeId: t.employeeId,
            name: names.get(String(t.employeeId)) || '',
            at: t.deviceTime,
            action: t.discarded ? null : t.derivedAction,
            repeat: !!t.discarded,
        })));
    } catch (err) {
        sendError(res, err, 'activity');
    }
};

/**
 * GET /api/lens/on-duty -- who is at work right now, for the kiosk's "On duty"
 * list: everyone of this company with an open session today (or since a night
 * shift that started yesterday), from ANY channel -- phone, machine or camera.
 * The kiosk used to work this out from its last 50 face taps, so a phone
 * punch-out never removed anyone, and on a busy day the morning's punch-ins
 * fell out of the 50 and those people vanished.
 */
exports.onDuty = async (req, res) => {
    try {
        const today = istStartOfDay(new Date());
        const yesterday = new Date(today.getTime() - 24 * 3600 * 1000);
        const rows = await Attendance.find({ adminId: oid(req.adminId), date: { $gte: yesterday }, punchIn: { $ne: null }, punchOut: null })
            .select('employeeId punchIn shifts').lean();
        const people = await User.find({ _id: { $in: rows.map((r) => r.employeeId) }, ...activeEmployee(req.adminId) }).select('name').lean();
        const names = new Map(people.map((p) => [String(p._id), p.name]));
        const seen = new Set();
        const out = [];
        for (const r of rows) {
            const id = String(r.employeeId);
            if (!names.has(id) || seen.has(id)) continue;
            seen.add(id);
            const open = (r.shifts || []).filter((s) => s.punchIn && !s.punchOut).pop();
            out.push({ employeeId: r.employeeId, name: names.get(id), since: open?.punchIn || r.punchIn });
        }
        out.sort((a, b) => new Date(b.since) - new Date(a.since));
        res.json(out);
    } catch (err) {
        sendError(res, err, 'onDuty');
    }
};

// ── Admin panel ─────────────────────────────────────────────────────────────

/** GET /api/lens/admin/kiosks */
exports.adminListKiosks = async (req, res) => {
    try {
        const kiosks = await LensKiosk.find({ adminId: oid(req.adminId) }).sort({ revokedAt: 1, createdAt: -1 }).lean();
        const since = istStartOfDay(new Date());
        const [people, punches, faces] = await Promise.all([
            User.find({ _id: { $in: kiosks.map((k) => k.createdBy).filter(Boolean) } }).select('name').lean(),
            // Face punches counted today by each kiosk (a kiosk's taps carry serial LENS-<kioskId>).
            PunchLog.aggregate([
                { $match: { adminId: oid(req.adminId), source: 'lens', deviceTime: { $gte: since }, discarded: { $ne: true } } },
                { $group: { _id: '$serialNumber', n: { $sum: 1 } } },
            ]),
            FaceProfile.aggregate([
                { $match: { adminId: oid(req.adminId), kioskId: { $ne: null } } },
                { $group: { _id: '$kioskId', n: { $sum: 1 } } },
            ]),
        ]);
        const names = new Map(people.map((p) => [String(p._id), p.name]));
        const today = new Map(punches.map((x) => [String(x._id), x.n]));
        const registered = new Map(faces.map((x) => [String(x._id), x.n]));
        res.json(kiosks.map((k) => ({
            _id: k._id, name: k.name, createdAt: k.createdAt, lastSeenAt: k.lastSeenAt,
            revokedAt: k.revokedAt, createdBy: names.get(String(k.createdBy)) || null,
            punchesToday: today.get(`LENS-${k._id}`) || 0,
            facesRegistered: registered.get(String(k._id)) || 0,
        })));
    } catch (err) {
        sendError(res, err, 'adminListKiosks');
    }
};

/** DELETE /api/lens/admin/kiosks/:id -- switch a kiosk off. Its key stops at once. */
exports.adminRevokeKiosk = async (req, res) => {
    try {
        if (!isId(req.params.id)) return res.status(400).json({ message: 'Unknown kiosk.' });
        const k = await LensKiosk.findOneAndUpdate(
            { _id: oid(req.params.id), adminId: oid(req.adminId), revokedAt: null },
            { $set: { revokedAt: new Date() } },
            { new: true },
        ).lean();
        if (!k) return res.status(404).json({ message: 'That kiosk is not found, or is already switched off.' });
        res.json({ ok: true, kiosk: { _id: k._id, name: k.name, revokedAt: k.revokedAt } });
    } catch (err) {
        sendError(res, err, 'adminRevokeKiosk');
    }
};

/** GET /api/lens/admin/faces -- who is registered, when, from which kiosk. */
exports.adminListFaces = async (req, res) => {
    try {
        const faces = (await faceAngles(req.adminId)).sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
        const [people, kiosks] = await Promise.all([
            User.find({ _id: { $in: faces.map((f) => f.employeeId) } }).select('name status').lean(),
            LensKiosk.find({ _id: { $in: faces.map((f) => f.kioskId).filter(Boolean) } }).select('name').lean(),
        ]);
        const pmap = new Map(people.map((p) => [String(p._id), p]));
        const kmap = new Map(kiosks.map((k) => [String(k._id), k.name]));
        res.json(faces.map((f) => ({
            employeeId: f.employeeId,
            name: pmap.get(String(f.employeeId))?.name || '(removed employee)',
            active: pmap.get(String(f.employeeId))?.status !== 'inactive',
            thumbnailUrl: f.thumbnailUrl || null,
            registeredAt: f.createdAt,
            updatedAt: f.updatedAt,
            kiosk: kmap.get(String(f.kioskId)) || null,
            angles: f.angles,
            needsRescan: f.angles < GOOD_FACE_ANGLES,
        })));
    } catch (err) {
        sendError(res, err, 'adminListFaces');
    }
};

/** DELETE /api/lens/admin/faces/:employeeId -- remove someone's face. */
exports.adminDeleteFace = async (req, res) => {
    try {
        if (!isId(req.params.employeeId)) return res.status(400).json({ message: 'Unknown employee.' });
        const r = await FaceProfile.deleteOne({ adminId: oid(req.adminId), employeeId: oid(req.params.employeeId) });
        if (!r.deletedCount) return res.status(404).json({ message: 'No face is registered for that employee.' });
        res.json({ ok: true });
    } catch (err) {
        sendError(res, err, 'adminDeleteFace');
    }
};

/**
 * GET /api/lens/attendance?date=YYYY-MM-DD -- READ-ONLY day sheet for the CRM
 * sync (CRM shows BeOnTime punches in its HRMS pages). One row per employee
 * with a record that day: punch in/out, lunch, every shift, work time. Email
 * is included so the CRM can match its own staff. Nothing is written here.
 * Opened only by the CRM's own read-only key (protectCrm, scripts/crm_key.js).
 */
exports.attendanceDay = async (req, res) => {
    try {
        const date = String(req.query.date || istDateKey(new Date()));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: 'date must be YYYY-MM-DD' });
        const start = new Date(`${date}T00:00:00+05:30`);
        // 31 Feb parses as 3 March: the day must read back as itself.
        if (Number.isNaN(start.getTime()) || istDateKey(start) !== date) return res.status(400).json({ message: 'Invalid date' });
        const end = new Date(start.getTime() + 24 * 3600 * 1000);
        const rows = await Attendance.find({
            adminId: oid(req.adminId),
            $or: [{ dayKey: date }, { dayKey: null, date: { $gte: start, $lt: end } }],
        })
            .select('employeeId punchIn punchOut lunchInTime lunchOutTime shifts totalWorkMs status wasLate isWFH autoPunchOut punchOutIsProvisional updatedAt')
            .lean();
        const people = await User.find({ _id: { $in: rows.map((r) => r.employeeId) }, adminId: oid(req.adminId) }).select('name email').lean();
        const byId = new Map(people.map((p) => [String(p._id), p]));
        res.json({
            date,
            rows: rows.filter((r) => byId.has(String(r.employeeId))).map((r) => {
                const p = byId.get(String(r.employeeId));
                return {
                    employeeId: r.employeeId,
                    name: p.name || '',
                    email: (p.email || '').trim().toLowerCase() || null,
                    punchIn: r.punchIn || null,
                    punchOut: r.punchOut || null,
                    lunchIn: r.lunchInTime || null,
                    lunchOut: r.lunchOutTime || null,
                    shifts: (r.shifts || []).map((s) => ({ punchIn: s.punchIn || null, punchOut: s.punchOut || null, closeReason: s.closeReason || null })),
                    totalWorkMs: r.totalWorkMs || 0,
                    status: r.status,
                    wasLate: !!r.wasLate,
                    isWFH: !!r.isWFH,
                    autoPunchOut: !!r.autoPunchOut,
                    provisionalOut: !!r.punchOutIsProvisional,
                    updatedAt: r.updatedAt,
                };
            }),
        });
    } catch (err) {
        sendError(res, err, 'attendanceDay');
    }
};
