const { enqueueStartupCouncilCollector } = require('../jobs/startupCouncilCollectorJob');
const { enqueueVegasChamberCollector } = require('../jobs/vegasChamberCollectorJob');
const startupCouncilCollectorQueue = require('../queues/startupCouncilCollectorQueue');
const vegasChamberCollectorQueue = require('../queues/vegasChamberCollectorQueue');
const { successResponse } = require('../utils/response');

const QUEUES = {
  'startup-council': startupCouncilCollectorQueue,
  'vegas-chamber': vegasChamberCollectorQueue,
};

// POST /api/collectors/startup-council/run — queue a public-directory collection run.
async function runStartupCouncil(req, res, next) {
  try {
    const queued = await enqueueStartupCouncilCollector();
    return successResponse(res, 202, 'Startup Council collection queued.', {
      collector: 'startup-council',
      status: 'queued',
      ...queued,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/collectors/vegas-chamber/run — queue an authorized GrowthZone API run.
async function runVegasChamber(req, res, next) {
  try {
    const queued = await enqueueVegasChamberCollector();
    return successResponse(res, 202, 'Vegas Chamber collection queued.', {
      collector: 'vegas-chamber',
      status: 'queued',
      ...queued,
    });
  } catch (err) {
    next(err);
  }
}

function summarizeJob(job, state) {
  if (!job) return null;
  return {
    id: job.id,
    name: job.name,
    state,
    attemptsMade: job.attemptsMade,
    finishedOn: job.finishedOn || null,
    processedOn: job.processedOn || null,
    result: job.returnvalue ?? null,
    failedReason: job.failedReason || null,
  };
}

// GET /api/collectors/:name/status — queue counts + a few recent runs.
async function status(req, res, next) {
  try {
    const queue = QUEUES[req.params.name];
    const [counts, completed, failed] = await Promise.all([
      queue.getJobCounts('active', 'waiting', 'completed', 'failed', 'delayed'),
      queue.getJobs(['completed'], 0, 4),
      queue.getJobs(['failed'], 0, 4),
    ]);

    const recent = [
      ...completed.map((j) => summarizeJob(j, 'completed')),
      ...failed.map((j) => summarizeJob(j, 'failed')),
    ]
      .filter(Boolean)
      .sort((a, b) => (b.finishedOn || 0) - (a.finishedOn || 0))
      .slice(0, 5);

    return successResponse(res, 200, undefined, {
      collector: req.params.name,
      counts,
      recent,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = { runStartupCouncil, runVegasChamber, status };
