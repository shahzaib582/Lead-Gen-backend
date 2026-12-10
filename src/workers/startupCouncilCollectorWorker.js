const { Worker } = require('bullmq');
const connection = require('../queues/connection');
const logger = require('../utils/logger');
const { runStartupCouncilCollector } = require('../services/startupCouncilCollectorService');
const { ensureStartupCouncilCollectorRepeatable } = require('../jobs/startupCouncilCollectorJob');

const worker = new Worker('startup-council-collector-queue', async () => runStartupCouncilCollector(), {
  connection,
  concurrency: 1,
  lockDuration: 600000,
});

worker.on('failed', (job, err) =>
  logger.error('[StartupCouncilCollectorWorker] Job failed', { jobId: job?.id, error: err.message })
);
worker.on('error', (err) =>
  logger.error('[StartupCouncilCollectorWorker] Worker error', { error: err.message })
);

async function start() {
  await ensureStartupCouncilCollectorRepeatable();
}

module.exports = { worker, start };

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
