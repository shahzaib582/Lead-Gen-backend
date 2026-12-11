const vegasChamberCollectorQueue = require('../queues/vegasChamberCollectorQueue');
const VEGAS_CHAMBER_COLLECTOR_REPEAT_JOB_ID =
  vegasChamberCollectorQueue.VEGAS_CHAMBER_COLLECTOR_REPEAT_JOB_ID;
const logger = require('../utils/logger');

// How often to pull the Chamber member directory. Default: daily at 07:00.
const REPEAT_CRON = process.env.VEGAS_CHAMBER_COLLECTOR_CRON || '0 7 * * *';

async function ensureVegasChamberCollectorRepeatable() {
  const repeatableJobs = await vegasChamberCollectorQueue.getRepeatableJobs();
  for (const job of repeatableJobs) {
    if (job.id === VEGAS_CHAMBER_COLLECTOR_REPEAT_JOB_ID || job.name === 'collect-members') {
      await vegasChamberCollectorQueue.removeRepeatableByKey(job.key);
    }
  }

  await vegasChamberCollectorQueue.add(
    'collect-members',
    {},
    {
      repeat: { pattern: REPEAT_CRON },
      jobId: VEGAS_CHAMBER_COLLECTOR_REPEAT_JOB_ID,
    }
  );

  logger.info('[VegasChamberCollectorScheduler] Repeatable job registered', { cron: REPEAT_CRON });
}

// Enqueue a one-off collection run (used by the manual-trigger endpoint).
// The worker runs the authorized GrowthZone API collector regardless of job data.
async function enqueueVegasChamberCollector(data = {}) {
  const job = await vegasChamberCollectorQueue.add('collect-members', data, {
    removeOnComplete: 20,
    removeOnFail: 20,
  });
  logger.info('[VegasChamberCollector] manual run enqueued', { jobId: job.id });
  return { jobId: job.id, queue: 'vegas-chamber-collector-queue' };
}

module.exports = {
  ensureVegasChamberCollectorRepeatable,
  enqueueVegasChamberCollector,
  REPEAT_CRON,
};
