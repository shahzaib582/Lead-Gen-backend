const startupCouncilCollectorQueue = require('../queues/startupCouncilCollectorQueue');
const STARTUP_COUNCIL_COLLECTOR_REPEAT_JOB_ID =
  startupCouncilCollectorQueue.STARTUP_COUNCIL_COLLECTOR_REPEAT_JOB_ID;
const logger = require('../utils/logger');

// How often to collect the public Startup Council directory. Default: daily at 06:00.
const REPEAT_CRON = process.env.STARTUP_COUNCIL_COLLECTOR_CRON || '0 6 * * *';

async function ensureStartupCouncilCollectorRepeatable() {
  const repeatableJobs = await startupCouncilCollectorQueue.getRepeatableJobs();
  for (const job of repeatableJobs) {
    if (job.id === STARTUP_COUNCIL_COLLECTOR_REPEAT_JOB_ID || job.name === 'collect-directory') {
      await startupCouncilCollectorQueue.removeRepeatableByKey(job.key);
    }
  }

  await startupCouncilCollectorQueue.add(
    'collect-directory',
    {},
    {
      repeat: { pattern: REPEAT_CRON },
      jobId: STARTUP_COUNCIL_COLLECTOR_REPEAT_JOB_ID,
    }
  );

  logger.info('[StartupCouncilCollectorScheduler] Repeatable job registered', { cron: REPEAT_CRON });
}

// Enqueue a one-off collection run (used by the manual-trigger endpoint).
// The worker runs the same public-directory collector regardless of job data.
async function enqueueStartupCouncilCollector(data = {}) {
  const job = await startupCouncilCollectorQueue.add('collect-directory', data, {
    removeOnComplete: 20,
    removeOnFail: 20,
  });
  logger.info('[StartupCouncilCollector] manual run enqueued', { jobId: job.id });
  return { jobId: job.id, queue: 'startup-council-collector-queue' };
}

module.exports = {
  ensureStartupCouncilCollectorRepeatable,
  enqueueStartupCouncilCollector,
  REPEAT_CRON,
};
