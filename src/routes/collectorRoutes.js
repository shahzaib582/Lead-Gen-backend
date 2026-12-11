const express = require('express');
const { param } = require('express-validator');
const { authenticate } = require('../middleware/authenticate');
const { campaignLimiter } = require('../config/rateLimits');
const validateRequest = require('../middleware/validateRequest');
const collectorsController = require('../controllers/collectorsController');

const router = express.Router();

// Authenticated + rate-limited, like the other operational routes.
router.use(authenticate);
router.use(campaignLimiter);

// Trigger a collection run (enqueues the existing BullMQ job; a worker must be running).
router.post('/startup-council/run', collectorsController.runStartupCouncil);
router.post('/vegas-chamber/run', collectorsController.runVegasChamber);

// Queue status + recent runs for either collector.
router.get(
  '/:name/status',
  param('name').isIn(['startup-council', 'vegas-chamber']),
  validateRequest,
  collectorsController.status
);

module.exports = router;
