const { Queue } = require('bullmq');
const connection = require('./connection');

const VEGAS_CHAMBER_COLLECTOR_REPEAT_JOB_ID = 'vegas-chamber-collector-repeatable';

const vegasChamberCollectorQueue = new Queue('vegas-chamber-collector-queue', {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 120000 },
    removeOnComplete: 20,
    removeOnFail: 20,
  },
});

module.exports = vegasChamberCollectorQueue;
module.exports.VEGAS_CHAMBER_COLLECTOR_REPEAT_JOB_ID = VEGAS_CHAMBER_COLLECTOR_REPEAT_JOB_ID;
