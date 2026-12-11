const { Queue } = require('bullmq');
const connection = require('./connection');

const STARTUP_COUNCIL_COLLECTOR_REPEAT_JOB_ID = 'startup-council-collector-repeatable';

const startupCouncilCollectorQueue = new Queue('startup-council-collector-queue', {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 120000 },
    removeOnComplete: 20,
    removeOnFail: 20,
  },
});

module.exports = startupCouncilCollectorQueue;
module.exports.STARTUP_COUNCIL_COLLECTOR_REPEAT_JOB_ID = STARTUP_COUNCIL_COLLECTOR_REPEAT_JOB_ID;
