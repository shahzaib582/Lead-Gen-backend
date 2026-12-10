const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const { assertWebEnv, shouldRunWorkersInWeb } = require('./config/requiredEnv');

try {
  assertWebEnv();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const app = require('./app');
const logger = require('./utils/logger');

const PORT = Number(process.env.PORT) || 3000;

let mailTemplateWorker;
let campaignMailWorker;
let followUpSchedulerWorker;
let leadPipelineWorker;
let linkedHelperEnrollWorker;
let startupCouncilCollectorWorker;
let vegasChamberCollectorWorker;

if (shouldRunWorkersInWeb()) {
  mailTemplateWorker = require('./workers/mailTemplateWorker');
  campaignMailWorker = require('./workers/campaignMailWorker');
  followUpSchedulerWorker = require('./workers/followUpSchedulerWorker');
  leadPipelineWorker = require('./workers/leadPipelineWorker');
  linkedHelperEnrollWorker = require('./workers/linkedHelperEnrollWorker');
  // Opt-in (needs Playwright + Chrome on the host). Off by default for prod safety.
  if (process.env.STARTUP_COUNCIL_COLLECTOR_ENABLED === '1') {
    startupCouncilCollectorWorker = require('./workers/startupCouncilCollectorWorker');
  }
  // Opt-in (needs CHAMBER_API_KEY + CHAMBER_CUSTOMER_ID). Off by default.
  if (process.env.VEGAS_CHAMBER_COLLECTOR_ENABLED === '1') {
    vegasChamberCollectorWorker = require('./workers/vegasChamberCollectorWorker');
  }
}

const server = app.listen(PORT, () => {
  const env = process.env.NODE_ENV || 'development';
  logger.info(`Server running on port ${PORT} [${env}]`);
  logger.info(
    `Swagger UI: ${(process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '')}/api/docs`
  );

  if (mailTemplateWorker && campaignMailWorker && followUpSchedulerWorker && leadPipelineWorker) {
    mailTemplateWorker.start();
    campaignMailWorker.start().catch((err) => {
      logger.error('Failed to start campaign recovery', { error: err.message });
    });
    followUpSchedulerWorker.start().catch((err) => {
      logger.error('Failed to start follow-up scheduler', { error: err.message });
    });
    leadPipelineWorker.start().catch((err) => {
      logger.error('Failed to start lead pipeline cron', { error: err.message });
    });
    if (linkedHelperEnrollWorker) {
      linkedHelperEnrollWorker.start().catch((err) => {
        logger.error('Failed to start Linked Helper enroll scheduler', { error: err.message });
      });
    }
    if (startupCouncilCollectorWorker) {
      startupCouncilCollectorWorker.start().catch((err) => {
        logger.error('Failed to start Startup Council collector scheduler', { error: err.message });
      });
    }
    if (vegasChamberCollectorWorker) {
      vegasChamberCollectorWorker.start().catch((err) => {
        logger.error('Failed to start Vegas Chamber collector scheduler', { error: err.message });
      });
    }
    logger.info('BullMQ workers started in web process (RUN_WORKERS_IN_WEB or non-production)');
  } else {
    logger.info('BullMQ workers not started in web process — use dedicated worker dynos');
  }
});

process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());

async function shutdown() {
  server.close(async () => {
    if (mailTemplateWorker?.worker) {
      await mailTemplateWorker.worker.close();
    }
    if (campaignMailWorker?.worker) {
      await campaignMailWorker.worker.close();
    }
    if (followUpSchedulerWorker?.worker) {
      await followUpSchedulerWorker.worker.close();
    }
    if (leadPipelineWorker?.worker) {
      await leadPipelineWorker.worker.close();
    }
    if (linkedHelperEnrollWorker?.worker) {
      await linkedHelperEnrollWorker.worker.close();
    }
    if (startupCouncilCollectorWorker?.worker) {
      await startupCouncilCollectorWorker.worker.close();
    }
    if (vegasChamberCollectorWorker?.worker) {
      await vegasChamberCollectorWorker.worker.close();
    }
    process.exit(0);
  });
}

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection', { reason });
  server.close(() => process.exit(1));
});
