const crypto = require('crypto');

// The CRM's read-only key (models/CrmKey.js): "crm_" + 64 hex characters.
const KEY_RE = /^crm_[0-9a-f]{64}$/;

const newCrmKey = () => `crm_${crypto.randomBytes(32).toString('hex')}`;
const isCrmKey = (v) => typeof v === 'string' && KEY_RE.test(v);
const hashCrmKey = (key) => crypto.createHash('sha256').update(key).digest('hex');

module.exports = { newCrmKey, isCrmKey, hashCrmKey };
