require("dotenv").config();
const dns = require("node:dns");
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const connectDB = require("./config/db");
const app = require("./app");
const { startScheduler, schedulerPlan, startCloseOnly } = require("./jobs/scheduler");

if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
        console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);

        // Load the face models now, so the first app punch with a registered
        // face is not the one that waits for them (utils/face_match.js).
        require("./utils/face_match").warmUp()
            .then(() => console.log("[face] punch face check ready"))
            .catch((err) => console.error("[face] face models not ready; punches by registered faces will be refused until they are:", err.message));

        // Connect to Database in background
        connectDB()
            .then(() => {
                // Long-running host (local / PM2 / EC2): run scheduled jobs in-process.
                // On Vercel serverless the same jobs run via /api/cron instead.
                //
                // DISABLE_SCHEDULER exists for developer machines pointed at a
                // SHARED database. These jobs write: closeForgottenPunches()
                // punches people out for yesterday. A laptop running against
                // staging would do that a second time, concurrently with the
                // real server and possibly from half-edited code. Set it in any
                // .env that is not the machine that owns the deployment.
                // CLOSE_ONLY_AT (with DISABLE_SCHEDULER) runs just the
                // forgotten-punch close; see schedulerPlan in jobs/scheduler.js.
                const plan = schedulerPlan(process.env);
                if (plan.mode === 'all') {
                    startScheduler();
                } else if (plan.mode === 'close-only') {
                    startCloseOnly(plan);
                } else {
                    if (plan.invalid) console.error(`[scheduler] CLOSE_ONLY_AT="${plan.invalid}" is not a time (HH:MM); the close job is NOT running`);
                    console.log('[scheduler] disabled via DISABLE_SCHEDULER -- no jobs registered');
                }
            })
            .catch(err => {
                console.error("Failed to connect to database:", err);
            });
    });
} else {
    // In Vercel, connect DB immediately
    connectDB().catch(err => console.error("DB connection error:", err));
}

module.exports = app;
