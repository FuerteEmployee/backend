const mongoose = require('mongoose');

// Who changed what in the admin panel, from which device and network.
//
// Written by middleware/activity_log.js after every change an admin, sub-admin
// or super admin makes (and every sign-in attempt on their phone numbers), so a
// company owner can see who edited an attendance day or a setting. Append-only:
// no route updates or deletes a row, except the IP place lookup filling in
// `place`. A record names people and values as they were at the time, so it
// stays readable after the employee is renamed or deleted.
const ChangeSchema = new mongoose.Schema({
    field: String,
    from: { type: String, default: null },
    to: { type: String, default: null },
}, { _id: false });

const ActivityLogSchema = new mongoose.Schema({
    // The company the change belongs to (for a super admin acting on a company,
    // that company).
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

    actor: {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        name: { type: String, default: null },
        role: { type: String, default: null },
        phone: { type: String, default: null },
    },

    // e.g. 'attendance.edit', 'settings.edit', 'auth.login', 'auth.login_failed'
    action: { type: String, required: true },
    label: { type: String, default: null },        // plain words: "Edited attendance"
    area: { type: String, default: null },         // attendance, settings, employees …
    method: { type: String, default: null },
    path: { type: String, default: null },
    status: { type: Number, default: null },        // HTTP answer; 4xx/5xx = refused/failed
    ok: { type: Boolean, default: true },
    message: { type: String, default: null },       // the refusal, when not ok

    target: {
        type: { type: String, default: null },      // Attendance, User, Shift …
        id: { type: String, default: null },
        name: { type: String, default: null },      // the record's own name
        employeeId: { type: String, default: null },
        employeeName: { type: String, default: null },
        date: { type: String, default: null },      // YYYY-MM-DD for day records
    },
    changes: { type: [ChangeSchema], default: [] },

    device: {
        ip: { type: String, default: null },
        os: String,
        osVersion: String,
        browser: String,
        browserVersion: String,
        deviceType: String,
        model: String,
        manufacturer: String,
        deviceName: String,
        installId: String,
        app: String,
        appVersion: String,
        bundleVersion: String,
        screen: String,
        timezone: String,
        language: String,
        userAgent: String,
        geo: {
            status: String,                         // ok | denied | unavailable
            lat: Number,
            lng: Number,
            accuracy: Number,
            at: Date,
        },
    },

    // City and network operator of device.ip, looked up on this server in an
    // offline database (utils/ip_place.js). Filled in later, not at write time.
    place: {
        resolved: { type: Boolean, default: false },
        city: String,
        region: String,
        country: String,
        network: String,
    },
}, { timestamps: { createdAt: true, updatedAt: false } });

// Two years: long enough to look back over a full financial year and a dispute
// after it.
ActivityLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 730 * 24 * 60 * 60 });
ActivityLogSchema.index({ adminId: 1, createdAt: -1 });
ActivityLogSchema.index({ adminId: 1, 'actor.userId': 1, createdAt: -1 });
ActivityLogSchema.index({ adminId: 1, 'device.installId': 1, createdAt: -1 });
ActivityLogSchema.index({ 'device.ip': 1, 'place.resolved': 1 });

module.exports = mongoose.model('ActivityLog', ActivityLogSchema);
