// Standalone runner for the Vegas Chamber (GrowthZone API) collector.
// Reads CHAMBER_API_KEY / CHAMBER_CUSTOMER_ID from .env, writes LOCALLY to local-data/.
//   node scripts/collectors/vegas-chamber-collector.js
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { runVegasChamberCollector } = require('../../src/services/vegasChamberCollectorService');

runVegasChamberCollector()
  .then((summary) => {
    console.log('[vegas-chamber]', JSON.stringify(summary, null, 2));
    process.exit(summary.ok || summary.skipped ? 0 : 1);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
