// Startup Council profile enrichment: the directory LISTING has no email/LinkedIn,
// but each member's PUBLIC profile page does. This pass visits each profile_url,
// scrapes email + LinkedIn (+ website→domain), and updates the matching leads_data
// row (by metadata->>'slug', source='startup_council').
//
//   DRY-RUN by default — prints what it found and would update, writes nothing.
//   Pass --commit to update leads_data. --limit N to process the first N.
//
//   Scraped emails land emailStatus='unverified' (found publicly, not deliverability-
//   verified) so downstream outreach still gates on verification.
//
//   Usage:
//     node scripts/collectors/startup-council-enrich-profiles.js            # dry run
//     node scripts/collectors/startup-council-enrich-profiles.js --limit 5  # dry run, 5
//     node scripts/collectors/startup-council-enrich-profiles.js --commit   # update prod

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const { chromium } = require('playwright');
const supabase = require('../../src/config/supabase');
const logger = require('../../src/utils/logger');

const SOURCE = 'startup_council';
const COMMIT = process.argv.includes('--commit');
const RETRY_MISSING = process.argv.includes('--retry-missing');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg !== -1 ? Number(process.argv[limitArg + 1]) : Infinity;
const THROTTLE_MS = Number(process.env.SC_PROFILE_THROTTLE_MS || 1500);
const HEADLESS = process.env.HEADLESS !== '0';

const IN_DIR =
  process.env.STARTUP_COUNCIL_OUT_DIR || path.join(__dirname, '../../local-data/startup-council');
const IN_FILE = path.join(IN_DIR, 'startup-council-leads.ndjson');
const OUT_FILE = path.join(IN_DIR, 'startup-council-leads.enriched.ndjson');

const BOILER =
  /startupcouncil\.org|startupevents\.org|startupinvestorsdirectory\.com|scottfox\.com|cloudflare|googletagmanager|gstatic|google\.com|schema\.org|w3\.org|sentry|wixpress/i;

function readNdjson(file) {
  if (!fs.existsSync(file)) throw new Error(`Input not found: ${file} (run the collector first)`);
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// Runs in the page context — extracts public contact fields.
/* global document */
function extractContactInPage(boilerSource) {
  const BOIL = new RegExp(boilerSource, 'i');
  const body = (document.body && document.body.innerText) || '';
  const emails = [...new Set(body.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [])]
    .map((e) => e.toLowerCase())
    .filter((e) => !BOIL.test(e) && !/\.(png|jpe?g|gif|webp|svg)$/i.test(e) && !/example\.com|@2x|noreply/i.test(e));
  const hrefs = [...document.querySelectorAll('a[href]')].map((a) => a.href);
  const linkedin = [...new Set(hrefs.filter((h) => /linkedin\.com\/(in|company)\//i.test(h)))];
  const website = [...new Set(
    hrefs.filter(
      (h) =>
        /^https?:\/\//i.test(h) &&
        !BOIL.test(h) &&
        !/linkedin|twitter|x\.com|facebook|instagram|youtube|t\.me|wa\.me|mailto:|tel:/i.test(h)
    )
  )];
  return {
    email: emails[0] || null,
    emailsAll: emails.slice(0, 3),
    linkedin: linkedin[0] || null,
    linkedinAll: linkedin.slice(0, 5),
    website: website[0] || null,
  };
}

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || null;
  } catch {
    return null;
  }
}

async function updateRowBySlug(slug, contact) {
  // Read existing row (id + metadata) so we merge metadata rather than clobber it.
  const { data: rows, error: readErr } = await supabase
    .from('leads_data')
    .select('id, metadata, email, linkedin, domain')
    .eq('source', SOURCE)
    .filter('metadata->>slug', 'eq', slug)
    .limit(1);
  if (readErr) throw new Error(`read ${slug}: ${readErr.message}`);
  if (!rows || !rows.length) return { status: 'not_found' };

  const row = rows[0];
  const updates = {};
  if (contact.email && !row.email) {
    updates.email = contact.email;
    updates.emailStatus = 'unverified';
    updates.emailSource = 'startup_council_profile';
  }
  if (contact.linkedin && !row.linkedin) updates.linkedin = contact.linkedin;
  const website = contact.website;
  const dom = website ? domainOf(website) : null;
  if (dom && !row.domain) updates.domain = dom;

  updates.metadata = {
    ...(row.metadata || {}),
    profile_fetched_at: new Date().toISOString(),
    scraped_email: contact.email || null,
    scraped_linkedin: contact.linkedinAll || [],
    scraped_website: website || null,
    needs_enrichment: !contact.email, // still needs enrichment only if no email found
  };

  if (Object.keys(updates).length === 1) {
    // only metadata changed (no new email/linkedin/domain)
  }

  const { error: upErr } = await supabase.from('leads_data').update(updates).eq('id', row.id);
  if (upErr) throw new Error(`update ${slug}: ${upErr.message}`);
  return { status: 'updated', setEmail: !!updates.email, setLinkedin: !!updates.linkedin };
}

// Slugs of startup_council rows that still have no email (for --retry-missing).
async function loadSlugsMissingEmail() {
  const slugs = new Set();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('leads_data')
      .select('metadata')
      .eq('source', SOURCE)
      .is('email', null)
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

async function main() {
  let records = readNdjson(IN_FILE).filter((r) => r.profile_url);
  if (RETRY_MISSING) {
    const missing = await loadSlugsMissingEmail();
    records = records.filter((r) => r.slug && missing.has(r.slug));
    console.log(`retry-missing: ${records.length} profiles still missing an email in prod`);
  }
  records = records.slice(0, LIMIT);
  console.log(`\n=== Startup Council profile enrichment ===`);
  console.log(`mode     : ${COMMIT ? 'COMMIT (updating leads_data)' : 'DRY RUN (no writes)'}`);
  console.log(`profiles : ${records.length}`);
  console.log(`throttle : ${THROTTLE_MS}ms\n`);

  const ctx = await chromium.launchPersistentContext(path.join(IN_DIR, '.chrome-profile'), {
    channel: 'chrome',
    headless: HEADLESS,
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();

  const enriched = [];
  let withEmail = 0;
  let withLinkedin = 0;
  let updated = 0;
  let notFound = 0;
  let errors = 0;

  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    try {
      await page.goto(r.profile_url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(1800);
      const contact = await page.evaluate(extractContactInPage, BOILER.source);
      if (contact.email) withEmail += 1;
      if (contact.linkedin) withLinkedin += 1;
      enriched.push({ ...r, ...contact });

      const tag = `[${i + 1}/${records.length}] ${r.name}`;
      console.log(`${tag}\n    email=${contact.email || '—'}  linkedin=${contact.linkedin || '—'}  site=${contact.website || '—'}`);

      if (COMMIT && r.slug) {
        const res = await updateRowBySlug(r.slug, contact);
        if (res.status === 'updated') updated += 1;
        else if (res.status === 'not_found') notFound += 1;
      }
    } catch (err) {
      errors += 1;
      logger.error(`[sc-enrich] ${r.profile_url}: ${err.message}`);
    }
    await page.waitForTimeout(THROTTLE_MS);
  }

  await ctx.close();

  fs.writeFileSync(OUT_FILE, enriched.map((e) => JSON.stringify(e)).join('\n') + (enriched.length ? '\n' : ''));

  console.log(`\n--- summary ---`);
  console.log(`profiles visited : ${records.length}`);
  console.log(`found email      : ${withEmail}`);
  console.log(`found linkedin   : ${withLinkedin}`);
  console.log(`errors           : ${errors}`);
  console.log(`enriched file    : ${OUT_FILE}`);
  if (COMMIT) {
    console.log(`prod rows updated: ${updated}  (not found: ${notFound})`);
  } else {
    console.log(`\nDRY RUN — leads_data not touched. Re-run with --commit to update prod.`);
  }
  return { withEmail, withLinkedin, updated, notFound, errors };
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error(`[sc-enrich] ${err.message}`);
    console.error(err);
    process.exit(1);
  });
