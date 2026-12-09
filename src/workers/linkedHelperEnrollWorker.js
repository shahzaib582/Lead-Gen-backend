const { Worker } = require('bullmq');
const connection = require('../queues/connection');
const logger = require('../utils/logger');
const { scanAndEnrollReadyLeads } = require('../services/linkedHelperEnrollScanService');
const { ensureLinkedHelperEnrollRepeatable } = require('../jobs/linkedHelperEnrollJob');

const worker = new Worker('linked-helper-enroll-queue', async () => scanAndEnrollReadyLeads(), {
  connection,
  concurrency: 1,
  lockDuration: 600000,
});

worker.on('failed', (job, err) =>
  logger.error('[LinkedHelperEnrollWorker] Job failed', { jobId: job?.id, error: err.message })
);
worker.on('error', (err) =>
  logger.error('[LinkedHelperEnrollWorker] Worker error', { error: err.message })
);

async function start() {
  await ensureLinkedHelperEnrollRepeatable();
}

module.exports = { worker, start };

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
