const cron = require('node-cron');
const { runSubscriptionLifecycle } = require('./subscription_lifecycle');
const { runDeviceHealthCheck } = require('./device_health');
const { closeForgottenPunches } = require('./attendance_close');
const { runHealthCheck } = require('./health_check');

let started = false;

/**
 * Start in-process scheduled jobs. Only meaningful on a long-running host
 * (local / PM2 / EC2). On Vercel serverless there is no persistent process,
 * so the same jobs are triggered via the secured /api/cron endpoints instead.
 */
function startScheduler() {
    if (started) return; // guard against double-registration (e.g. hot reload)
    started = true;

    // Run daily at 02:00 server time.
    cron.schedule('0 2 * * *', () => {
        runSubscriptionLifecycle().catch((err) =>
            console.error('[scheduler] subscription lifecycle failed:', err.message),
        );
    });

    // Hourly, not daily: the point of this alert is that somebody can go and
    // plug the machine back in during the same working day. A daily 02:00 run
    // would report a Monday-morning outage on Tuesday, by which time a day of
    // attendance is already lost.
    cron.schedule('15 * * * *', () => {
        runDeviceHealthCheck().catch((err) =>
            console.error('[scheduler] device health check failed:', err.message),
        );
    });

    // 04:00 IST, fixed rather than configurable: this is a safety net, not a
    // policy. It closes YESTERDAY only -- running it against today would punch
    // out the entire night shift mid-shift.
    cron.schedule('0 4 * * *', () => {
        closeForgottenPunches().catch((err) =>
            console.error('[scheduler] forgotten-punch close failed:', err.message),
        );
    }, { timezone: process.env.TZ || 'Asia/Kolkata' });

    // Hourly at :45, read-only: scans real data for the problems real phones
    // found on staging (wrong auto punch-outs, silent trackers, duplicate days)
    // and lists them on Super admin -> Health. The run at 07:45 IST also scans
    // a day of location points for gaps and GPS jumps.
    cron.schedule('45 * * * *', () => {
        runHealthCheck().catch((err) =>
            console.error('[scheduler] health check failed:', err.message),
        );
    }, { timezone: process.env.TZ || 'Asia/Kolkata' });

    console.log('[scheduler] subscription lifecycle scheduled (daily 02:00)');
    console.log('[scheduler] forgotten-punch close scheduled (daily 04:00 IST)');
    console.log('[scheduler] device health check scheduled (hourly at :15)');
    console.log('[scheduler] health check scheduled (hourly at :45, deep scan 07:45 IST)');
}

/**
 * Which jobs this process runs, from its environment.
 *
 *   - scheduler on (the default): every job above.
 *   - DISABLE_SCHEDULER=true: none -- developer machines pointed at a shared
 *     database must never write from it.
 *   - DISABLE_SCHEDULER=true plus CLOSE_ONLY_AT=HH:MM (IST): ONLY the
 *     forgotten-punch close, at that time. For production's new server (api2):
 *     the frozen previous release still runs every nightly job for every
 *     company at 04:00 with its old grading, so the new server closes the days
 *     first (03:30) with the current rules. The old job then finds nothing open
 *     except the frozen company's own days, which this job skips. If this run
 *     fails, the old one still closes the day at 04:00, so nobody is left
 *     punched in. The other jobs stay on the old server so none runs twice.
 *
 * A malformed time runs nothing rather than a guessed one.
 */
function schedulerPlan(env = process.env) {
    if (String(env.DISABLE_SCHEDULER).toLowerCase() !== 'true') return { mode: 'all' };
    const raw = String(env.CLOSE_ONLY_AT ?? '').trim();
    if (!raw) return { mode: 'none' };
    const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
    const h = m ? Number(m[1]) : NaN;
    const min = m ? Number(m[2]) : NaN;
    if (!(h >= 0 && h <= 23 && min >= 0 && min <= 59)) return { mode: 'none', invalid: raw };
    return { mode: 'close-only', at: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`, cron: `${min} ${h} * * *` };
}

/** Register only the forgotten-punch close (see schedulerPlan). */
function startCloseOnly(plan) {
    if (started) return;
    started = true;
    cron.schedule(plan.cron, async () => {
        try {
            const r = await closeForgottenPunches();
            console.log(`[close-job] ${r.from}..${r.to}: examined=${r.examined} closed=${r.closed} skipped=${r.skipped} needsReview=${r.needsReview}`);
        } catch (err) {
            console.error('[close-job] forgotten-punch close failed:', err.message);
        }
    }, { timezone: 'Asia/Kolkata' }); // CLOSE_ONLY_AT is an IST time, whatever the host's TZ
    console.log(`[scheduler] close-only: forgotten-punch close at ${plan.at} IST; no other jobs`);
}

module.exports = { startScheduler, schedulerPlan, startCloseOnly };
