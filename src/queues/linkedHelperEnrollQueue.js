const { Queue } = require('bullmq');
const connection = require('./connection');

const LINKED_HELPER_ENROLL_REPEAT_JOB_ID = 'linked-helper-enroll-repeatable';

const linkedHelperEnrollQueue = new Queue('linked-helper-enroll-queue', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 60000 },
    removeOnComplete: 50,
    removeOnFail: 20,
  },
});

module.exports = linkedHelperEnrollQueue;
module.exports.LINKED_HELPER_ENROLL_REPEAT_JOB_ID = LINKED_HELPER_ENROLL_REPEAT_JOB_ID;
