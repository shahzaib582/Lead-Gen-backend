// Hunter email verification for scraped Startup Council leads.
//
// The profile-enrichment pass stores emails as emailStatus='unverified' (found
// publicly, not deliverability-checked). This runs each through Hunter's
// email-verifier and updates emailStatus so outreach can gate on verified rows.
//
//   DRY-RUN by default. Pass --commit to write. --limit N to cap.
//   Consumes one Hunter verification credit per email.
//
//   Usage:
//     node scripts/ingest/startup-council-verify-emails.js            # dry run
//     node scripts/ingest/startup-council-verify-emails.js --limit 5  # dry run, 5
//     node scripts/ingest/startup-council-verify-emails.js --commit   # verify + write

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const supabase = require('../../src/config/supabase');
const logger = require('../../src/utils/logger');
const { verifyHunterEmail, HunterError } = require('../../src/services/leadPipeline/hunter');

const SOURCE = process.env.VERIFY_SOURCE || 'startup_council';
const COMMIT = process.argv.includes('--commit');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg !== -1 ? Number(process.argv[limitArg + 1]) : Infinity;
const THROTTLE_MS = Number(process.env.HUNTER_THROTTLE_MS || 400);
const API_KEY = process.env.HUNTER_API_KEY && String(process.env.HUNTER_API_KEY).trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Map Hunter's result to the emailStatus we store. 'unknown' is not downgraded
// below the existing 'unverified' — we just record what Hunter said.
function nextEmailStatus(hunterStatus) {
  if (hunterStatus === 'verified') return 'verified';
  if (hunterStatus === 'invalid') return 'invalid';
  if (hunterStatus === 'risky') return 'risky';
  return 'unverified';
}

async function loadRowsToVerify() {
  const rows = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('leads_data')
      .select('id, email, emailStatus, metadata')
      .eq('source', SOURCE)
      .eq('emailStatus', 'unverified')
      .not('email', 'is', null)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`leads_data read failed: ${error.message}`);
    if (!data || !data.length) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows;
}

async function main() {
  if (!API_KEY) {
    console.log('HUNTER_API_KEY not set — nothing to do.');
    return;
  }

  const rows = (await loadRowsToVerify()).slice(0, LIMIT);
  console.log(`\n=== Hunter verify: ${SOURCE} ===`);
  console.log(`mode     : ${COMMIT ? 'COMMIT (writing)' : 'DRY RUN (no writes)'}`);
  console.log(`to verify: ${rows.length} unverified emails`);
  console.log(`throttle : ${THROTTLE_MS}ms  (1 Hunter credit each)\n`);

  const tally = { verified: 0, invalid: 0, risky: 0, unverified: 0, errors: 0, updated: 0 };

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    try {
      const result = await verifyHunterEmail(row.email, API_KEY);
      const status = nextEmailStatus(result.status);
      tally[status] = (tally[status] || 0) + 1;
      console.log(`[${i + 1}/${rows.length}] ${row.email}  →  ${result.status} (score ${result.score ?? '—'})`);

      if (COMMIT) {
        const { error } = await supabase
          .from('leads_data')
          .update({
            emailStatus: status,
            metadata: {
              ...(row.metadata || {}),
              hunter_status: result.status,
              hunter_score: result.score ?? null,
              hunter_verified_at: new Date().toISOString(),
            },
          })
          .eq('id', row.id);
        if (error) throw new Error(error.message);
        tally.updated += 1;
      }
    } catch (err) {
      tally.errors += 1;
      if (err instanceof HunterError && (err.kind === 'authentication' || err.kind === 'rate_limit')) {
        logger.error(`[sc-verify] Hunter ${err.kind} (status ${err.status}) — stopping`);
        break;
      }
      logger.error(`[sc-verify] ${row.email}: ${err.message}`);
    }
    await sleep(THROTTLE_MS);
  }

  console.log('\n--- summary ---');
  console.log(`verified : ${tally.verified}`);
  console.log(`invalid  : ${tally.invalid}`);
  console.log(`risky    : ${tally.risky}`);
  console.log(`unverified (kept): ${tally.unverified}`);
  console.log(`errors   : ${tally.errors}`);
  if (COMMIT) console.log(`rows updated: ${tally.updated}`);
  else console.log('\nDRY RUN — nothing written. Re-run with --commit to update emailStatus.');
  return tally;
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error(`[sc-verify] ${err.message}`);
    console.error(err);
    process.exit(1);
  });
