const express = require('express');
const router = express.Router();
const { protect, adminOnly, panelOnly } = require('../middleware/auth.middleware');
const { listActivity, listDevices, getConfig, updateConfig } = require('../controllers/activity_controller');

// The log is for the company owner (and the super admin), never sub-admins:
// they are among the people it records.
router.use(protect);
router.get('/config', panelOnly, getConfig); // the panel reads it to know whether to ask for location
router.put('/config', adminOnly, updateConfig);
router.get('/devices', adminOnly, listDevices);
router.get('/', adminOnly, listActivity);

module.exports = router;
