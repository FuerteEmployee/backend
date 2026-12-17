/**
 * Extra days paid for working on a weekly off or a holiday.
 *
 * The off day itself is already paid (it is a paid rest day), so with the
 * default of 1 a worked Sunday pays 2 days in total: the rest day plus the day
 * worked. It used to be fixed at 2 extra (3 days in total); the owner set it
 * to 1 on 2026-12-17 and made it a per-shift choice (Shift.offDayWorkExtra):
 *   0   = no extra, a worked Sunday pays the same as a Sunday at home
 *   1   = the day worked is paid once more (default)
 *   2   = paid twice more (the old rule)
 * Half steps are allowed; a half day worked earns half of it.
 */
const DEFAULT_OFF_DAY_WORK_EXTRA = 1;
const MAX_OFF_DAY_WORK_EXTRA = 3;

function offDayWorkExtra(shift) {
    const v = shift && typeof shift === 'object' ? shift.offDayWorkExtra : undefined;
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_OFF_DAY_WORK_EXTRA
        ? v
        : DEFAULT_OFF_DAY_WORK_EXTRA;
}

module.exports = { offDayWorkExtra, DEFAULT_OFF_DAY_WORK_EXTRA, MAX_OFF_DAY_WORK_EXTRA };
