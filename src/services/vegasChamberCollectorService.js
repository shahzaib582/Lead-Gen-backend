const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');
const {
  fetchChamberMembers,
  normalizeChamberMember,
  ChamberApiError,
} = require('./leadPipeline/growthzone');

const OUT_DIR =
  process.env.CHAMBER_OUT_DIR || path.join(__dirname, '../../local-data/vegas-chamber');

const csv = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\s+/g, ' ').trim()}"`;

// Pulls the Chamber member directory via the official GrowthZone API and writes
// the results LOCALLY (CSV + NDJSON). Never writes to Supabase. No-ops cleanly
// when the API key / Customer_ID are not configured.
async function runVegasChamberCollector(opts = {}) {
  const apiKey = process.env.CHAMBER_API_KEY && String(process.env.CHAMBER_API_KEY).trim();
  const customerId =
    process.env.CHAMBER_CUSTOMER_ID && String(process.env.CHAMBER_CUSTOMER_ID).trim();
  if (!apiKey || !customerId) {
    logger.warn('[VegasChamberCollector] skipped: CHAMBER_API_KEY / CHAMBER_CUSTOMER_ID not set');
    return { ok: false, skipped: true, reason: 'not_configured' };
  }

  const status = Number(opts.status ?? process.env.CHAMBER_MEMBER_STATUS ?? 2);
  const top = Number(process.env.CHAMBER_PAGE_SIZE || 100);
  const maxPages = Number(process.env.CHAMBER_MAX_PAGES || 50);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const rows = [];
  const seen = new Set();
  const startedAt = Date.now();

  try {
    for (let page = 0; page < maxPages; page += 1) {
      const { members } = await fetchChamberMembers({
        customerId,
        apiKey,
        status,
        top,
        skip: page * top,
      });
      if (!members.length) break;
      for (const m of members) {
        const lead = normalizeChamberMember(m);
        const key = lead.source_ref || lead.email || lead.name;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        rows.push(lead);
      }
      if (members.length < top) break; // last page
    }
  } catch (err) {
    if (err instanceof ChamberApiError) {
      logger.error('[VegasChamberCollector] API error', {
        kind: err.kind,
        status: err.status,
        collected: rows.length,
      });
      return { ok: false, error: err.kind, status: err.status, rows: rows.length };
    }
    throw err;
  }

  const head = ['name', 'source_ref', 'slug', 'email', 'phone', 'website', 'city', 'state', 'status', 'source'];
  fs.writeFileSync(
    path.join(OUT_DIR, 'vegas-chamber-leads.ndjson'),
    rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
  );
  fs.writeFileSync(
    path.join(OUT_DIR, 'vegas-chamber-leads.csv'),
    [head.join(','), ...rows.map((r) => head.map((h) => csv(r[h])).join(','))].join('\n') + '\n'
  );

  const summary = { ok: true, rows: rows.length, outDir: OUT_DIR, durationMs: Date.now() - startedAt };
  logger.info('[VegasChamberCollector] completed', summary);
  return summary;
}

module.exports = { runVegasChamberCollector, OUT_DIR };
