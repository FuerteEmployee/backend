// Hides what a company admin chose to keep from a sub-admin (salary, bank,
// PAN/Aadhaar) in every API answer that sub-admin receives. The rules are in
// utils/confidential.js.
//
// Mounted once in app.js before the routers. It decides at SEND time, because
// `protect` (which loads the signed-in user into req.currentUser) runs inside
// each router, after this middleware has been passed.
const { hiddenGroups, isPayRoute, maskBody } = require('../utils/confidential');

// Settings are read and written back whole by the Settings page: masking a
// number there would save the stars over the real value.
const SKIP = [/^\/api\/settings(\/|$|\?)/];

function confidentialMask(req, res, next) {
    const url = req.originalUrl || req.url || '';
    if (!url.startsWith('/api/') || SKIP.some((re) => re.test(url))) return next();
    const original = res.json.bind(res);
    res.json = (body) => {
        const groups = hiddenGroups(req.currentUser);
        if (!groups || body === null || typeof body !== 'object') return original(body);
        let plain;
        try {
            // Mongoose documents, ObjectIds and Dates become what the client
            // would have received anyway.
            plain = JSON.parse(JSON.stringify(body));
        } catch {
            return original(body);
        }
        return original(maskBody(plain, groups, { payRoute: isPayRoute(url) }));
    };
    next();
}

module.exports = { confidentialMask };
