const express = require('express');
const { body, param, query } = require('express-validator');
const validate = require('../middleware/validateRequest');
const service = require('../services/linkedHelperService');
const { successResponse } = require('../utils/response');

// Parent campaign router enforces authentication and rate limits.
const router = express.Router({ mergeParams: true });
router.use(param('id').isUUID(), validate);
const handle = (fn) => async (req, res, next) => {
  try {
    successResponse(res, 200, undefined, await fn(req));
  } catch (err) {
    next(err);
  }
};
router.get(
  '/configuration',
  handle((req) => service.configuration(req.user.id, req.params.id))
);
router.put(
  '/configuration',
  body('webhook_url').isString().trim().isLength({ min: 1, max: 2048 }),
  validate,
  handle((req) => service.configure(req.user.id, req.params.id, req.body.webhook_url))
);
router.post(
  '/enroll',
  body('leads').isArray({ min: 1, max: 10 }),
  body('leads.*.campaign_lead_id').isUUID(),
  body('leads.*.retry_rejected').optional().isBoolean({ strict: true }),
  body('leads.*.message').optional().isString().trim().isLength({ min: 1, max: 8000 }),
  validate,
  handle((req) => service.enrollLeads(req.user.id, req.params.id, req.body.leads))
);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get(
  '/enrollments',
  query('page').optional().isInt({ min: 1, max: 100000 }).toInt(),
  query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
  validate,
  handle((req) =>
    service.listEnrollments(req.user.id, req.params.id, req.query.page || 1, req.query.limit || 20)
  )
);
router.get(
  '/lead-statuses',
  query('campaign_lead_ids')
    .isString()
    .trim()
    .custom((raw) => {
      const ids = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return ids.length >= 1 && ids.length <= 50 && ids.every((id) => UUID_RE.test(id));
    })
    .withMessage('campaign_lead_ids must be 1 to 50 comma-separated UUIDs.'),
  validate,
  handle((req) => {
    const ids = req.query.campaign_lead_ids
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return service.leadStatuses(req.user.id, req.params.id, ids);
  })
);
module.exports = router;
