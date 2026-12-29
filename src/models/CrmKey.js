const mongoose = require('mongoose');

// A read-only key for one company's CRM. It opens exactly one route, the day
// attendance sheet (GET /api/lens/attendance, protectCrm), and nothing else:
// no punches, no faces, no admin panel.
//
// Deliberately NOT a LensKiosk: a kiosk key can record punches and read faces,
// and a tablet signing in reuses the most recently seen kiosk, which would be
// the CRM's. The key is random and only its hash is stored, so it cannot be
// read back from here. Created and switched off with scripts/crm_key.js.
const CrmKeySchema = new mongoose.Schema({
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    keyHash: { type: String, required: true, unique: true },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
}, { timestamps: true });

module.exports = mongoose.model('CrmKey', CrmKeySchema);
