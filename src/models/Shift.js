const mongoose = require('mongoose');

const ShiftSchema = new mongoose.Schema({
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true },
    // 'HH:mm' IST wall-clock. An end at or before the start ends the NEXT day
    // (an overnight shift, e.g. 22:00-06:00). Validated in shift_controller.
    startTime: { type: String, required: true }, // e.g., '09:00'
    endTime: { type: String, required: true },   // e.g., '18:00'
    halfDayLatePunchInMin: { type: Number, default: 0, min: 0 },
    halfDayEarlyPunchOutMin: { type: Number, default: 0, min: 0 },
    // A punch-in MORE than this many minutes after the shift start is a Half
    // Day outright, whatever hours follow. 0 = off. Separate from the late grace
    // above, which only decides the Late badge.
    halfDayLateAfterMin: { type: Number, default: 0, min: 0 },
    // Net hours below which a day is a Half Day, for this shift. 0 = off: the bar
    // is then built from the shift's span, lunch and grace (requiredWorkMs).
    // When set it replaces that bar, so arriving late is shown as Late but only
    // a short day costs half a day's pay.
    halfDayMinHours: { type: Number, default: 0, min: 0, max: 24 },
    // Hours needed for a Full Day, in minutes, before the two graces above are
    // taken off. null = worked out from the shift (span - scheduled lunch). Set
    // it when the shift's lunch is taken from punches: that mode schedules no
    // lunch, so the bar would otherwise be the whole span and any real break
    // made the day a half day (Ayush, 12 Oct: 9h14m at work, graded half).
    fullDayMins: { type: Number, default: null, min: 0 },
    // Flexible hours. Off (the default) keeps every rule as it was: only time
    // inside startTime-endTime is counted. On: every minute between punch-in
    // and punch-out counts, nobody is marked Late, punch-in stays open after
    // endTime, and the day is graded on hours alone (the bar above), never on
    // the company Half-Day Rules cut-off. startTime/endTime then only describe
    // the usual hours: which day a punch is filed under and when a forgotten
    // punch-out is closed. Ayush, Oct 2026: arrives 09:30, stays to 18:30 to
    // make up the time, and everything after 18:00 was thrown away.
    flexibleHours: { type: Boolean, default: false },
    // Count time after the shift ends (Fuerte, 30 Nov 2026). Off by default,
    // so every shift counts exactly as before. On: a session is credited from
    // the shift START (an early arrival is still not counted) to the real
    // punch-out, so 09:00-18:36 on a 09:30-18:30 shift counts 09:30-18:36.
    // Unlike flexibleHours, Late marking, the Full Day bar and the shift times
    // are unchanged. A session the 04:00 job closed still stops at the end.
    // Ignored when flexibleHours is on (that already counts everything).
    countAfterEnd: { type: Boolean, default: false },
    // Pay overtime to people on this shift (the company's Settings > Attendance
    // overtime rule). On by default, so every shift pays exactly as before.
    // Switch it off for a flexible shift whose long days only make up time:
    // with every minute counted, 06:30-22:00 six days a week could add ~169 h
    // of overtime a month under the 45 h/week cap.
    countOvertime: { type: Boolean, default: true },
    // Extra days paid for working a weekly off or holiday, on top of the paid
    // rest day itself (utils/off_day_pay.js). 1 = a worked Sunday pays 2 days.
    offDayWorkExtra: { type: Number, default: 1, min: 0, max: 3 },
    // Per-shift working-days override. null/unset = no override, falls back to
    // the employee's own weeklyHolidays, then the tenant-wide
    // settings.attendance.workDays default (see isWeeklyOff).
    workDays: { type: [String], default: null },

    // ── Unpaid lunch break ──────────────────────────────────────────────────
    //
    // How much of the day is NOT paid for. This used to be a single tenant-wide
    // `Settings.attendance.minLunch`, applied as `max(punched, minLunch)` -- so
    // a 30-minute break was deducted from EVERY employee whether or not one was
    // taken. Observed 2026-09-17: two employees who never punched a lunch at
    // all were each docked 30 minutes, and the sessions in the UI visibly did
    // not add up to the total hours beside them.
    //
    // A break is a shift-level policy, not a company-level one: a night crew
    // and a front-desk shift legitimately differ. `mode: 'inherit'` is the
    // default so every existing shift keeps behaving exactly as before, and a
    // tenant that never opens this screen sees no change.
    lunch: {
        // inherit        -- tenant settings.attendance.minLunch, legacy rule.
        // none           -- never deduct anything.
        // fixed_window   -- a scheduled window (e.g. 13:00-14:00). Only the
        //                   part that OVERLAPS actual presence is deducted, so
        //                   an employee who was not at work then loses nothing.
        // fixed_duration -- always exactly `durationMins`, punched or not.
        // from_punches   -- exactly what was punched, 0 if nothing was, with an
        //                   optional floor/cap. This is the honest one: it
        //                   cannot dock a break that was never taken.
        mode: {
            type: String,
            enum: ['inherit', 'none', 'fixed_window', 'fixed_duration', 'from_punches'],
            default: 'inherit',
        },
        // fixed_window only. 'HH:mm', resolved in IST against the punch's date.
        startTime: { type: String, default: null },
        endTime: { type: String, default: null },
        // fixed_duration only.
        durationMins: { type: Number, default: null, min: 0 },
        // from_punches only. `minMins` applies ONLY when a lunch was actually
        // punched -- it turns a mis-tap into a sensible minimum without
        // inventing a break for someone who took none. `maxMins` caps an
        // overrun so a forgotten lunch-out cannot eat the whole afternoon.
        minMins: { type: Number, default: null, min: 0 },
        maxMins: { type: Number, default: null, min: 0 },
    },
}, { timestamps: true });

ShiftSchema.index({ adminId: 1, name: 1 });

module.exports = mongoose.model('Shift', ShiftSchema);
