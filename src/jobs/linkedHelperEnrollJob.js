const linkedHelperEnrollQueue = require('../queues/linkedHelperEnrollQueue');
const LINKED_HELPER_ENROLL_REPEAT_JOB_ID =
  linkedHelperEnrollQueue.LINKED_HELPER_ENROLL_REPEAT_JOB_ID;
const logger = require('../utils/logger');

// How often to scan for template-ready leads to enroll to Linked Helper. Default: every 2 minutes.
const REPEAT_CRON = process.env.LINKED_HELPER_ENROLL_CRON || '*/2 * * * *';

async function ensureLinkedHelperEnrollRepeatable() {
  const repeatableJobs = await linkedHelperEnrollQueue.getRepeatableJobs();
  for (const job of repeatableJobs) {
    if (job.id === LINKED_HELPER_ENROLL_REPEAT_JOB_ID || job.name === 'scan-ready-enrollments') {
      await linkedHelperEnrollQueue.removeRepeatableByKey(job.key);
    }
  }

  await linkedHelperEnrollQueue.add(
    'scan-ready-enrollments',
    {},
    {
      repeat: { pattern: REPEAT_CRON },
      jobId: LINKED_HELPER_ENROLL_REPEAT_JOB_ID,
    }
  );

  logger.info('[LinkedHelperEnrollScheduler] Repeatable job registered', { cron: REPEAT_CRON });
}

module.exports = { ensureLinkedHelperEnrollRepeatable, REPEAT_CRON };
