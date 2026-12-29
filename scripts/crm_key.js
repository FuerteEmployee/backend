// The CRM's read-only attendance key for one company (models/CrmKey.js).
// Run from the backend folder of the server whose database you mean:
//   node scripts/crm_key.js create <admin phone> "<name>"   prints the key ONCE
//   node scripts/crm_key.js list   <admin phone>
//   node scripts/crm_key.js revoke <key id>                 stops it at once
require('dns').setServers(['8.8.8.8', '1.1.1.1']);
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const User = require('../src/models/User');
const CrmKey = require('../src/models/CrmKey');
const { newCrmKey, hashCrmKey } = require('../src/utils/crm_key');
const { isFrozenTenant } = require('../src/utils/frozen_tenants');

(async () => {
    const [cmd, arg, name] = process.argv.slice(2);
    if (!['create', 'list', 'revoke'].includes(cmd) || !arg) throw new Error('Usage: create <admin phone> "<name>" | list <admin phone> | revoke <key id>');
    await mongoose.connect(process.env.MONGO_URI);
    if (cmd === 'revoke') {
        const k = await CrmKey.findOneAndUpdate({ _id: arg, revokedAt: null }, { $set: { revokedAt: new Date() } }, { new: true });
        console.log(k ? `Switched off: ${k.name} (${k._id})` : 'No active key with that id.');
        return;
    }
    const admin = await User.findOne({ phone: String(arg), role: 'admin' }).select('name companyName').lean();
    if (!admin) throw new Error('No company admin with that phone.');
    if (cmd === 'list') {
        const keys = await CrmKey.find({ adminId: admin._id }).select('-keyHash').sort({ createdAt: -1 }).lean();
        keys.forEach((k) => console.log(`${k._id}  ${k.name}  created ${k.createdAt.toISOString()}  last used ${k.lastUsedAt?.toISOString() || 'never'}  ${k.revokedAt ? 'OFF' : 'on'}`));
        console.log(`${keys.length} key(s) for ${admin.companyName || admin.name}`);
        return;
    }
    if (isFrozenTenant(admin._id)) throw new Error('This company is kept on the previous release.');
    if (!name || !name.trim()) throw new Error('Give the key a name, for example "Fuerte CRM".');
    const key = newCrmKey();
    const k = await CrmKey.create({ adminId: admin._id, name, keyHash: hashCrmKey(key) });
    console.log(`Company: ${admin.companyName || admin.name}\nKey id:  ${k._id}\nKey (shown once): ${key}`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());
