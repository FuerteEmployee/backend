const mongoose = require('mongoose');

const UserSchema = new mongoose.Schema({
    role: {
        type: String,
        enum: ['superadmin', 'admin', 'employee', 'subadmin'],
        required: true
    },
    adminId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        index: true,
        required: function() { return this.role === 'employee' || this.role === 'subadmin'; }
    },
    name: { type: String, required: true },
    phone: { type: String, required: true, unique: true },
    email: { type: String, sparse: true },
    
    // Admin specific account fields
    subscriptionPlan: { 
        type: String, 
        enum: ['free', 'basic', 'pro'], 
        default: 'free' 
    },
    subscriptionStartDate: { type: Date, default: Date.now },
    subscriptionEndDate: { type: Date },
    
    // Employee specific fields
    departmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Department' },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch' }, // primary branch (kept for backward compatibility)
    branchIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Branch' }], // all branches when multi-branch is enabled
    salary: { type: Number, default: 0 },
    shiftId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shift' }, // primary shift (used for attendance/lateness calculations)
    shiftIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Shift' }], // all shifts assigned, when multi-shift is enabled
    profileImage: { type: String },

    // PIN this employee is enrolled under on a physical biometric device (e.g.
    // the eSSL MB20+ID). Set by the admin to match whatever number the device
    // assigned during fingerprint/face enrollment, so pushed punch logs
    // (identified only by this PIN, not a name) can be matched back to a User.
    deviceUserId: { type: String, default: null },

    // Separate email+password pair assigned by the super admin, unrelated to
    // phone+OTP login. BOTLens (the camera console) requires re-entering these
    // before adding a new employee, so an unattended/borrowed admin session
    // can't be used by anyone else to register a fraudulent face. Password is
    // stored reversibly (encrypted, not hashed) — see utils/reversible_crypto —
    // so the super admin can view the current value, not just overwrite it.
    botlensEmail: { type: String, default: null },
    botlensPasswordEnc: { type: String, default: null },

    // Attendance Exceptions
    attendanceExceptions: {
        overrideGlobal: { type: Boolean, default: false },
        requireLocation: { type: Boolean, default: false },
        remotePunch: { type: Boolean, default: true }
    },

    // Never auto punch this employee out for leaving the branch.
    //
    // An EXPLICIT flag, because the alternative -- inferring "this person works
    // outdoors" from a job title -- cannot work here: there is no job-title
    // field on this schema at all, so any such text match silently evaluates
    // against undefined and exempts nobody. The consequence of getting it wrong
    // is the worst failure this feature has: a salesperson punched out the
    // moment they arrive at a customer, every single day.
    //
    // Department name is still consulted as a convenience (see isFieldRole in
    // utils/geofence_window.js), but this flag is the reliable mechanism and
    // the only one an admin can set deliberately.
    geofenceExempt: { type: Boolean, default: false },

    // Additional Personal Details
    gender: { type: String, enum: ['male', 'female', 'other'] },
    dob: { type: Date },
    joiningDate: { type: Date },
    employmentType: { type: String, enum: ['monthly', 'daily', 'hourly'], default: 'monthly' },
    // Interns (utils/internship.js): the stipend is `salary` (0 = unpaid, no
    // payslip made); `internshipEndDate` is the LAST day, IST 'YYYY-MM-DD'.
    isIntern: { type: Boolean, default: false },
    internshipEndDate: { type: String, default: null },
    leadDeletionPermission: { type: Boolean, default: false },
    
    address: { type: String },
    bloodGroup: { type: String },
    contactPersonName: { type: String },
    contactPersonMobile: { type: String },
    aadhaarNo: { type: String },
    panNo: { type: String },
    experience: { type: String },
    residentialAddress: { type: String },
    residentialPhone: { type: String },
    education: { type: String },

    bankDetails: {
        accountNumber: { type: String },
        bankName: { type: String },
        ifsc: { type: String },
        branchName: { type: String },
        nameAsPerBank: { type: String }
    },

    panCardUrls: [{ type: String }],      // uploaded PAN card scan(s), front/back
    aadhaarCardUrls: [{ type: String }],  // uploaded Aadhaar card scan(s), front/back

    // Customized Holiday Fields
    weeklyHolidays: [{
        day: { type: String, enum: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] },
        weeks: { type: [Number], default: [] } // Empty means all weeks, [1, 3] means 1st and 3rd week
    }],
    // Earlier weekly-off patterns, so a change made from a date does not
    // rewrite the days before it. Each entry applies to every day BEFORE
    // `until` (YYYY-MM-DD, IST). Read through attendance_helpers.weeklyHolidaysOn.
    weeklyHolidaysHistory: [{
        _id: false,
        until: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
        weeklyHolidays: [{
            _id: false,
            day: { type: String, enum: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] },
            weeks: { type: [Number], default: [] }
        }],
        changedAt: { type: Date },
        note: { type: String }
    }],

    // Salary Configuration
    salaryComponents: {
        tds: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        tdsCategory: { type: String }, // e.g., 92B, 92J
        basic: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        da: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        hra: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        ca: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        pf: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        esic: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        epf: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        tdsOnProfession: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        retention: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        pt: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        adminCharge: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
        bonus: { enabled: { type: Boolean, default: false }, percentage: { type: Number, default: 0 }, amount: { type: Number, default: 0 }, type: { type: String, enum: ['percentage', 'amount'], default: 'percentage' }, includeInTotal: { type: Boolean, default: true } },
    },
    
    // Per-employee payroll override. When overrideGlobal is true, any field set
    // here wins over the tenant Settings.payroll value; unset fields fall back
    // to the tenant config. Mirrors attendanceExceptions/weeklyHolidays pattern.
    payrollOverride: {
        overrideGlobal: { type: Boolean, default: false },
        dailyRateBasis: { type: String, enum: ['calendar', 'fixed30', 'fixed26', 'workingDay'] },
        sandwichRuleEnabled: { type: Boolean },
        bucketWeights: {
            present: { type: Number, min: 0, max: 1 },
            wfh: { type: Number, min: 0, max: 1 },
            halfDay: { type: Number, min: 0, max: 1 },
            paidLeave: { type: Number, min: 0, max: 1 },
            weeklyOff: { type: Number, min: 0, max: 1 },
            holiday: { type: Number, min: 0, max: 1 },
            absent: { type: Number, min: 0, max: 1 },
            unpaidLeave: { type: Number, min: 0, max: 1 },
        },
    },

    // Common fields
    status: {
        type: String,
        enum: ['active', 'inactive'],
        default: 'active'
    },
    // Optional admin-supplied reason shown to the user at login when status is 'inactive'.
    inactiveReason: { type: String, default: '' },
    isActive: { type: Boolean, default: true }, // For Admin tenant status
    // Admin-controlled live-location tracking. When true, this employee's
    // position is reported during an active shift. Defaults to false — the
    // admin opts each employee in from the Tracking page (employees are NOT
    // tracked unless explicitly enabled).
    trackingEnabled: { type: Boolean, default: false },
    // Admin tapped "Ping" on the Tracking page — the employee's own running
    // LocationTracker polls for this and, on seeing a newer timestamp than
    // the last one it already handled, takes an immediate GPS fix instead of
    // waiting for its normal interval.
    lastPingRequestedAt: { type: Date, default: null },
    permissions: { type: mongoose.Schema.Types.Mixed, default: null },
    // Sub-admins only: details the company admin keeps from them even on pages
    // they may open (utils/confidential.js). Set on the Users page.
    hideConfidential: {
        pay: { type: Boolean, default: false },
        bank: { type: Boolean, default: false },
        ids: { type: Boolean, default: false },
    },
    otp: { type: String },
    otpExpiry: { type: Date },
    activeToken: { type: String, default: null },
}, { timestamps: true });

UserSchema.index({ adminId: 1, role: 1 });

// A biometric PIN must identify exactly ONE employee within a company, because
// a pushed punch carries nothing but that PIN — two matches and the punch would
// be credited to an arbitrary one of them, silently corrupting both payrolls.
//
// This is a PARTIAL index, not a sparse one: for a compound index Mongo indexes
// a document when *any* key is present, and adminId always is, so every
// employee with deviceUserId: null would be indexed and collide under `unique`.
// partialFilterExpression is what actually excludes the unmapped ones.
// Controllers normalise blank input to null so empty strings can't collide either.
UserSchema.index(
    { adminId: 1, deviceUserId: 1 },
    { unique: true, partialFilterExpression: { deviceUserId: { $type: 'string' } } },
);

module.exports = mongoose.model('User', UserSchema);
