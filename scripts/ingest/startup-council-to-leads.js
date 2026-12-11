// Reviewed ingestion: Startup Council collector output -> Supabase `leads_data` (pool only).
//
//   DRY-RUN by default — prints what it WOULD do and writes nothing.
//   Pass --commit to actually insert. This is the deliberate "reviewed step"
//   the collectors intentionally leave out.
//
//   • Writes ONLY to leads_data (the lead pool). Never touches campaign_leads,
//     so nothing is enrolled into outreach by this script.
//   • Dedupes on the Startup Council `slug` (stored in metadata) so re-runs are safe.
//   • Listing data has no email, so rows land un-sendable (emailStatus=unverified,
//     email=null) and flagged metadata.ingest_status='pending_review'.
//
//   Usage:
//     node scripts/ingest/startup-council-to-leads.js            # dry run
//     node scripts/ingest/startup-council-to-leads.js --limit 5  # dry run, first 5
//     node scripts/ingest/startup-council-to-leads.js --commit    # write to leads_data

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const supabase = require('../../src/config/supabase');
const logger = require('../../src/utils/logger');

const SOURCE = 'startup_council';
const COMMIT = process.argv.includes('--commit');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg !== -1 ? Number(process.argv[limitArg + 1]) : Infinity;

const IN_DIR =
  process.env.STARTUP_COUNCIL_OUT_DIR ||
  path.join(__dirname, '../../local-data/startup-council');
const IN_FILE = path.join(IN_DIR, 'startup-council-leads.ndjson');

// Columns that may be absent on older schemas — dropped on an unknown-column error.
const OPTIONAL_COLUMNS = ['companyDescription', 'source', 'metadata', 'notes', 'emailSource'];

function readNdjson(file) {
  if (!fs.existsSync(file)) throw new Error(`Input not found: ${file} (run the collector first)`);
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function toLeadRow(r) {
  return {
    company: r.name || null,
    industry: r.category || null,
    city: r.city || null,
    state: r.region || null, // NOTE: region is source-reported and can be unreliable
    country: r.country || null,
    companyDescription: r.description || null,
    notes: r.specialties || null,
    email: null, // not available at listing level — never fabricated
    emailStatus: 'unverified',
    emailSource: SOURCE,
    source: SOURCE,
    dateAdded: new Date().toISOString().slice(0, 10),
    metadata: {
      source: SOURCE,
      source_ref: r.slug || null,
      slug: r.slug || null,
      profile_url: r.profile_url || null,
      category: r.category || null,
      specialties: r.specialties || null,
      location_text: r.location_text || null,
      ingest_status: 'pending_review',
      needs_enrichment: true,
    },
  };
}

function isUnknownColumnError(error) {
  const message = String(error?.message || '');
  return error?.code === 'PGRST204' || /could not find the ['"]?.+['"]? column/i.test(message);
}

// Load slugs already ingested from this source, to skip duplicates.
async function loadExistingSlugs() {
  const slugs = new Set();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('leads_data')
      .select('metadata')
      .eq('source', SOURCE)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`leads_data read failed: ${error.message}`);
    if (!data || !data.length) break;
    for (const row of data) {
      const slug = row.metadata && row.metadata.slug;
      if (slug) slugs.add(slug);
    }
    if (data.length < pageSize) break;
  }
  return slugs;
}

const BATCH_SIZE = Number(process.env.SC_INGEST_BATCH_SIZE || 500);

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Insert a batch of rows in a single request (one round-trip instead of one
// per row). Transparently retries the batch without optional columns if the
// schema is older.
async function insertBatch(rows) {
  let { error } = await supabase.from('leads_data').insert(rows);
  if (error && isUnknownColumnError(error)) {
    const trimmed = rows.map((row) => {
      const next = { ...row };
      for (const c of OPTIONAL_COLUMNS) delete next[c];
      return next;
    });
    ({ error } = await supabase.from('leads_data').insert(trimmed));
  }
  if (error) throw new Error(error.message);
}

async function main() {
  const records = readNdjson(IN_FILE);
  logger.info(`[sc-ingest] read ${records.length} records from ${IN_FILE}`);

  // In-file dedup by slug, then against what's already in leads_data.
  const bySlug = new Map();
  for (const r of records) {
    const key = r.slug || r.profile_url || r.name;
    if (key && !bySlug.has(key)) bySlug.set(key, r);
  }
  const existing = await loadExistingSlugs();

  const toInsert = [];
  let skippedExisting = 0;
  for (const r of bySlug.values()) {
    if (toInsert.length >= LIMIT) break;
    if (r.slug && existing.has(r.slug)) {
      skippedExisting += 1;
      continue;
    }
    toInsert.push(toLeadRow(r));
  }

  console.log('\n=== Startup Council -> leads_data ingestion ===');
  console.log(`mode              : ${COMMIT ? 'COMMIT (writing)' : 'DRY RUN (no writes)'}`);
  console.log(`records in file   : ${records.length}`);
  console.log(`unique by slug    : ${bySlug.size}`);
  console.log(`already in Supabase: ${skippedExisting}`);
  console.log(`to insert         : ${toInsert.length}`);
  console.log('target table      : leads_data (pool only — no campaign enrollment)');
  if (toInsert.length) {
    console.log('\nsample rows:');
    for (const row of toInsert.slice(0, 3)) {
      console.log(`  • ${row.company} | ${row.industry} | ${row.city || '—'}, ${row.state || '—'}, ${row.country || '—'}`);
    }
  }

  if (!COMMIT) {
    console.log('\nDRY RUN — nothing was written. Re-run with --commit to insert.\n');
    return { inserted: 0, skipped: skippedExisting, wouldInsert: toInsert.length };
  }

  let inserted = 0;
  let failed = 0;
  for (const batch of chunk(toInsert, BATCH_SIZE)) {
    try {
      await insertBatch(batch);
      inserted += batch.length;
    } catch (batchErr) {
      // A failed batch is usually one bad row — fall back to row-by-row so the
      // rest still land and we can report exactly which row failed.
      logger.warn(`[sc-ingest] batch insert failed (${batchErr.message}); retrying row-by-row`);
      for (const row of batch) {
        try {
          await insertBatch([row]);
          inserted += 1;
        } catch (rowErr) {
          failed += 1;
          logger.error(`[sc-ingest] insert failed for ${row.company}: ${rowErr.message}`);
        }
      }
    }
  }
  console.log(`\n✅ COMMIT done — inserted ${inserted}, skipped ${skippedExisting}, failed ${failed}\n`);
  return { inserted, skipped: skippedExisting, failed };
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error(`[sc-ingest] ${err.message}`);
    console.error(err);
    process.exit(1);
  });
