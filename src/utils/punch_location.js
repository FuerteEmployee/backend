// Is this person at their branch? Asked at the moment they tap a punch button.
//
// The distance rule used to be one comparison: the phone's single reading
// against the radius. Every reading has an error, though, and the phone reports
// how big it is. "107 m, give or take 12 m" against a 100 m radius does not say
// the person is outside, and refusing it is what people standing at the door
// experienced as "the app does not work" (Fuerte Rajkot, December 2026).
//
// So a reading outside the circle is only a refusal when nothing else we ALREADY
// hold puts the person inside. Nothing here waits, and nothing asks the phone
// for another reading.
//
//   radius    the reading is inside the circle (the old rule, unchanged)
//   accuracy  the reading's own error reaches the circle (25 m at most)
//   trail     the phone's background tracker had them inside moments ago, and
//             nothing since shows that they walked off
//
// Only punches read this. Auto punch-out keeps its own rules in
// geofence_window.js, where being unsure must keep somebody punched IN.

const { calculateDistance, exitBufferM, isTrustworthyFix } = require('./distance');

/** A number from the environment, 0 included. Blank or junk gives the default. */
function envNumber(name, fallback) {
    const raw = String(process.env[name] ?? '').trim();
    const n = Number(raw);
    return raw && Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * The most a reading's own error may add to the radius, in metres.
 *
 * The radius is the company's decision, so this stays small: enough for the
 * wobble of a phone at the door, not a bigger office. On the 71 real refusals
 * of December 2026, 25 m accepted as many as 35 m, and one fewer than 50 m.
 * 0 switches it off.
 */
const ALLOWANCE_MAX_M = envNumber('PUNCH_ACCURACY_ALLOWANCE_M', 25);

/** How recently the tracker must have seen them inside: arriving, and leaving. */
const TRAIL_ARRIVE_MS = envNumber('PUNCH_TRAIL_ARRIVE_S', 180) * 1000;
const TRAIL_LEAVE_MS = envNumber('PUNCH_TRAIL_LEAVE_S', 300) * 1000;

/** Nobody covers more ground than this on foot, in metres a second. */
const WALK_MPS = 3;

/** A phone clock may run slightly ahead; anything further ahead is not evidence. */
const CLOCK_SKEW_MS = 60 * 1000;

/**
 * How much a reading's own error may add to the radius. Never past the exit
 * buffer auto punch-out uses for the same branch either, or a punch could be
 * accepted at a distance that auto punch-out then treats as having left.
 *
 * Unknown accuracy (null, 0, junk) earns nothing: it is not good accuracy.
 */
function accuracyAllowance(accuracy, radius) {
    const acc = Number(accuracy);
    if (accuracy == null || !Number.isFinite(acc) || acc <= 0) return 0;
    return Math.min(acc, ALLOWANCE_MAX_M, exitBufferM(radius));
}

function radiusOf(branch, fallbackRadius) {
    return branch.radius != null && branch.radius > 0 ? branch.radius : fallbackRadius;
}

/**
 * The branch this point is furthest inside (or least outside). Not simply the
 * nearest one: with a small branch next to a large one, the nearest centre can
 * be the branch they are outside of.
 */
function bestBranch(lat, lng, branches, fallbackRadius) {
    let best = null;
    for (const b of branches || []) {
        if (!b || b.latitude == null || b.longitude == null) continue;
        const distance = calculateDistance(lat, lng, b.latitude, b.longitude);
        if (!Number.isFinite(distance)) continue;
        const radius = radiusOf(b, fallbackRadius);
        if (!best || distance - radius < best.distance - best.radius) best = { distance, radius };
    }
    return best;
}

/** Inside a fence by the reading itself, or by the reading's own error. */
function readingInside({ lat, lng, accuracy, branches, fallbackRadius }) {
    const hit = bestBranch(lat, lng, branches, fallbackRadius);
    if (!hit) return null;
    if (hit.distance <= hit.radius) return { ...hit, via: 'radius' };
    if (hit.distance - accuracyAllowance(accuracy, hit.radius) <= hit.radius) return { ...hit, via: 'accuracy' };
    return null;
}

/**
 * Have they walked off, from where the tracker had them inside to this later
 * reading? Only a good reading well past the fence says so, and only at a
 * walking pace. Faster than that is mostly the phone: some claim 10 m accuracy
 * while their position jumps 800 m and back. When unsure, believe the tracker,
 * which had them here minutes ago.
 */
function walkedOff(from, to, branches, fallbackRadius) {
    if (!isTrustworthyFix(to.accuracy)) return false;
    const hit = bestBranch(to.lat, to.lng, branches, fallbackRadius);
    if (!hit || hit.distance <= hit.radius + exitBufferM(hit.radius)) return false;
    const seconds = (to.t - from.t) / 1000;
    return seconds > 0 && calculateDistance(from.lat, from.lng, to.lat, to.lng) / seconds <= WALK_MPS;
}

/**
 * Where the tracker last had them inside, within `windowMs`. Null when it did
 * not, or when a later reading (the tracker's own, or the phone's one that came
 * with the punch) shows they have walked off since.
 *
 * Only good readings count (the same bar auto punch-out uses), a cached repeat
 * is not a new observation, and the plain radius applies: this is evidence for
 * an exception, so it gets no allowance of its own.
 */
function trailInside({ trail, reading, branches, fallbackRadius, now, windowMs }) {
    const nowMs = new Date(now).getTime();
    const good = (trail || [])
        .filter((p) => !p.cached && isTrustworthyFix(p.accuracy))
        .map((p) => ({ t: new Date(p.timestamp).getTime(), lat: p.latitude, lng: p.longitude, accuracy: p.accuracy }))
        .filter((p) => Number.isFinite(p.t) && p.t <= nowMs + CLOCK_SKEW_MS && nowMs - p.t <= windowMs)
        .sort((x, y) => y.t - x.t);

    let seen = null;
    for (const p of good) {
        const hit = bestBranch(p.lat, p.lng, branches, fallbackRadius);
        if (hit && hit.distance <= hit.radius) { seen = { ...hit, ...p, via: 'trail' }; break; }
    }
    if (!seen) return null;

    const later = good.filter((p) => p.t > seen.t);
    if (reading) {
        // When the phone took it. Missing or in the future means just now.
        const t = new Date(reading.fixAt ?? NaN).getTime();
        later.push({ lat: reading.lat, lng: reading.lng, accuracy: reading.accuracy, t: t <= nowMs ? t : nowMs });
    }
    return later.some((p) => walkedOff(seen, p, branches, fallbackRadius)) ? null : seen;
}

module.exports = {
    accuracyAllowance, bestBranch, readingInside, trailInside,
    ALLOWANCE_MAX_M, TRAIL_ARRIVE_MS, TRAIL_LEAVE_MS, CLOCK_SKEW_MS,
};
