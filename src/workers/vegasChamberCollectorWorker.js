const { Worker } = require('bullmq');
const connection = require('../queues/connection');
const logger = require('../utils/logger');
const { runVegasChamberCollector } = require('../services/vegasChamberCollectorService');
const { ensureVegasChamberCollectorRepeatable } = require('../jobs/vegasChamberCollectorJob');

const worker = new Worker('vegas-chamber-collector-queue', async () => runVegasChamberCollector(), {
  connection,
  concurrency: 1,
  lockDuration: 600000,
});

worker.on('failed', (job, err) =>
  logger.error('[VegasChamberCollectorWorker] Job failed', { jobId: job?.id, error: err.message })
);
worker.on('error', (err) =>
  logger.error('[VegasChamberCollectorWorker] Worker error', { error: err.message })
);

async function start() {
  await ensureVegasChamberCollectorRepeatable();
}

module.exports = { worker, start };

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
