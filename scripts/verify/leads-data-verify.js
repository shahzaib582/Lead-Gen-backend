// Verify the integrity of rows in Supabase `leads_data`.
//
// Checks each lead's NAME, EMAIL and LINKEDIN for correctness, and (optionally)
// cross-references against the locally-collected Vegas Chamber directory.
//
//   DRY-RUN / READ-ONLY by default: it reads leads_data, prints a report, and
//   writes NOTHING. It only writes when you pass BOTH --hunter and --commit.
//
//   Checks performed
//     name      : fullName present; firstName+lastName consistent with fullName;
//                 flags placeholder/single-letter last names (e.g. "Debbie C").
//     email     : present; syntactically valid; not duplicated across the table;
//                 local-part roughly matches the person's name (heuristic).
//     linkedin  : `linkedin` is a /in/ profile URL; `companyLinkedin` is a
//                 /company/ URL; flags http (not https) and malformed values.
//     hunter    : (--hunter) live deliverability check via Hunter; flags rows
//                 whose stored emailStatus disagrees with Hunter's verdict.
//     vc-xref   : (--vc) match to a Vegas Chamber member by email, else by
//                 normalized company name; report name/email/linkedin agreement.
//
//   Usage
//     node scripts/verify/leads-data-verify.js                      # audit, read-only
//     node scripts/verify/leads-data-verify.js --vc                 # + Vegas Chamber cross-check
//     node scripts/verify/leads-data-verify.js --source apollo      # only one source
//     node scripts/verify/leads-data-verify.js --limit 50           # cap rows
//     node scripts/verify/leads-data-verify.js --hunter             # + Hunter (dry run, spends credits)
//     node scripts/verify/leads-data-verify.js --hunter --commit    # + write Hunter results back
//     node scripts/verify/leads-data-verify.js --out report.csv     # also write a CSV of findings

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const supabase = require('../../src/config/supabase');
const { verifyHunterEmail, HunterError } = require('../../src/services/leadPipeline/hunter');

// ---- args -----------------------------------------------------------------
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i !== -1 ? argv[i + 1] : d; };
const USE_HUNTER = has('--hunter');
const COMMIT = has('--commit');
const USE_VC = has('--vc');
const SOURCE = val('--source', null);
const LIMIT = Number(val('--limit', Infinity));
const OUT = val('--out', null);
const HUNTER_THROTTLE_MS = Number(process.env.HUNTER_THROTTLE_MS || 400);
const HUNTER_KEY = process.env.HUNTER_API_KEY && String(process.env.HUNTER_API_KEY).trim();
const VC_FILE = val('--vc-file',
  path.join(__dirname, '../../local-data/vegas-chamber/full-2026-12-12/listings.ndjson'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- helpers --------------------------------------------------------------
// Pragmatic email syntax check (not a full RFC 5322 parser): one @, a dotted
// domain, no spaces, no consecutive dots.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isEmail = (e) => typeof e === 'string' && EMAIL_RE.test(e) && !/\.\./.test(e);

const norm = (s) => (s || '')
  .toLowerCase()
  .replace(/\b(inc|llc|ltd|co|corp|company|the|group|services|service|&|and)\b/g, '')
  .replace(/[^a-z0-9]+/g, '')
  .trim();

const stripAccents = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const alpha = (s) => stripAccents(String(s || '')).toLowerCase().replace(/[^a-z]/g, '');

function linkedinKind(url) {
  if (!url) return 'empty';
  let u;
  try { u = new URL(url); } catch { return 'malformed'; }
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return 'not-linkedin';
  if (/^\/in\//i.test(u.pathname)) return 'profile';
  if (/^\/company\//i.test(u.pathname)) return 'company';
  if (/^\/(pub|profile)\//i.test(u.pathname)) return 'profile';
  return 'other-path';
}

// ---- load leads_data ------------------------------------------------------
async function loadLeads() {
  const rows = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    let q = supabase
      .from('leads_data')
      .select('id, fullName, firstName, lastName, email, emailStatus, linkedin, companyLinkedin, company, domain, source, metadata')
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (SOURCE) q = q.eq('source', SOURCE);
    const { data, error } = await q;
    if (error) throw new Error(`leads_data read failed: ${error.message}`);
    if (!data || !data.length) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows;
}

// ---- load Vegas Chamber data ----------------------------------------------
function loadVegasChamber() {
  if (!fs.existsSync(VC_FILE)) return null;
  const byEmail = new Map();
  const byCompany = new Map();
  const lines = fs.readFileSync(VC_FILE, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    const social = Array.isArray(r.SocialMedia) ? r.SocialMedia : [];
    const linkedin = social.map((s) => s.Url).find((u) => /linkedin\.com/i.test(u || '')) || null;
    const rec = {
      name: r.McReportName || null,
      displayName: r.DisplayName || null,
      emails: [r.Email, r.McEmail].filter(Boolean).map((e) => e.toLowerCase()),
      linkedin,
      website: r.Website || null,
    };
    for (const e of rec.emails) if (!byEmail.has(e)) byEmail.set(e, rec);
    const key = norm(r.DisplayName);
    if (key && !byCompany.has(key)) byCompany.set(key, rec);
  }
  return { byEmail, byCompany, count: lines.length };
}

// ---- per-row checks -------------------------------------------------------
function checkName(row) {
  const issues = [];
  const full = (row.fullName || '').trim();
  const fn = (row.firstName || '').trim();
  const ln = (row.lastName || '').trim();
  if (!full && !(fn || ln)) issues.push(['name', 'high', 'no name at all']);
  if (full && fn && ln) {
    const want = alpha(fn) + alpha(ln);
    const got = alpha(full);
    if (want && got && want !== got && !got.includes(alpha(fn))) {
      issues.push(['name', 'medium', `fullName "${full}" inconsistent with "${fn} ${ln}"`]);
    }
  }
  if (ln && ln.replace(/\./g, '').length <= 1) {
    issues.push(['name', 'low', `placeholder last name "${ln}" (truncated?)`]);
  }
  return issues;
}

function checkEmail(row, dupSet) {
  const issues = [];
  const e = (row.email || '').trim();
  if (!e) { issues.push(['email', 'high', 'email is blank']); return issues; }
  if (!isEmail(e)) { issues.push(['email', 'high', `invalid email syntax "${e}"`]); return issues; }
  if (dupSet.has(e.toLowerCase())) issues.push(['email', 'medium', `duplicate email "${e}" in table`]);
  // name/local-part sanity: if we have a name, expect some overlap with the local part
  const local = alpha(e.split('@')[0]);
  const fn = alpha(row.firstName), ln = alpha(row.lastName);
  if (local && (fn || ln) && fn.length >= 3 && ln.length >= 3) {
    const match = local.includes(fn) || local.includes(ln) || local.includes(fn.slice(0, 1) + ln) || local.includes(fn + ln.slice(0, 1));
    const role = /^(info|sales|contact|admin|office|hello|support|team|membership|gm|club\d*)$/.test(e.split('@')[0].toLowerCase());
    if (!match && !role) issues.push(['email', 'low', `email local-part "${e.split('@')[0]}" doesn't match name "${row.firstName} ${row.lastName}"`]);
  }
  return issues;
}

function checkLinkedin(row) {
  const issues = [];
  if (row.linkedin) {
    const k = linkedinKind(row.linkedin);
    if (k === 'malformed') issues.push(['linkedin', 'high', `malformed linkedin URL "${row.linkedin}"`]);
    else if (k === 'not-linkedin') issues.push(['linkedin', 'high', `linkedin field is not a linkedin.com URL: "${row.linkedin}"`]);
    else if (k === 'company') issues.push(['linkedin', 'medium', 'personal linkedin holds a /company/ URL']);
    else if (/^http:/i.test(row.linkedin)) issues.push(['linkedin', 'low', 'linkedin uses http (not https)']);
  }
  if (row.companyLinkedin) {
    const k = linkedinKind(row.companyLinkedin);
    if (k === 'malformed') issues.push(['companyLinkedin', 'high', `malformed companyLinkedin URL "${row.companyLinkedin}"`]);
    else if (k === 'not-linkedin') issues.push(['companyLinkedin', 'high', `companyLinkedin is not a linkedin.com URL: "${row.companyLinkedin}"`]);
    else if (k === 'profile') issues.push(['companyLinkedin', 'medium', 'companyLinkedin holds an /in/ (personal) URL']);
  }
  return issues;
}

function crossCheckVC(row, vc) {
  // returns { matched, matchBy, issues[] } or null if no VC match
  const email = (row.email || '').toLowerCase();
  let rec = email && vc.byEmail.get(email);
  let by = rec ? 'email' : null;
  if (!rec) { rec = vc.byCompany.get(norm(row.company)); by = rec ? 'company' : null; }
  if (!rec) return null;
  const issues = [];
  if (by === 'company' && rec.emails.length && email && !rec.emails.includes(email)) {
    issues.push(['vc-email', 'medium', `email "${row.email}" differs from Vegas Chamber "${rec.emails.join(', ')}"`]);
  }
  if (rec.name && row.fullName) {
    const a = alpha(rec.name), b = alpha(row.fullName);
    if (a && b && !a.includes(b) && !b.includes(a)) {
      issues.push(['vc-name', 'low', `name "${row.fullName}" differs from Vegas Chamber contact "${rec.name}"`]);
    }
  }
  if (rec.linkedin && !row.linkedin) issues.push(['vc-linkedin', 'low', `Vegas Chamber has a linkedin (${rec.linkedin}) but leads_data row has none`]);
  return { matched: true, matchBy: by, issues };
}

// ---- main -----------------------------------------------------------------
async function main() {
  const rows = (await loadLeads()).slice(0, LIMIT);
  const vc = USE_VC ? loadVegasChamber() : null;

  console.log('\n=== leads_data verification ===');
  console.log(`mode       : ${USE_HUNTER && COMMIT ? 'HUNTER + COMMIT (writes emailStatus)' : USE_HUNTER ? 'HUNTER (dry run, spends credits, no writes)' : 'READ-ONLY audit (no writes)'}`);
  console.log(`rows        : ${rows.length}${SOURCE ? ` (source=${SOURCE})` : ''}`);
  console.log(`vc x-check  : ${USE_VC ? (vc ? `on (${vc.count} Vegas Chamber members)` : 'requested but VC file not found: ' + VC_FILE) : 'off'}`);
  console.log('');

  // duplicate email detection (second+ occurrence flagged)
  const emailCounts = new Map();
  for (const r of rows) { const e = (r.email || '').toLowerCase(); if (e) emailCounts.set(e, (emailCounts.get(e) || 0) + 1); }
  const dupSet = new Set([...emailCounts].filter(([, n]) => n > 1).map(([e]) => e));

  const findings = [];
  const add = (row, field, severity, msg) => findings.push({ id: row.id, source: row.source, company: row.company, name: row.fullName, email: row.email, field, severity, issue: msg });

  let vcMatched = 0;
  for (const row of rows) {
    for (const [f, s, m] of checkName(row)) add(row, f, s, m);
    for (const [f, s, m] of checkEmail(row, dupSet)) add(row, f, s, m);
    for (const [f, s, m] of checkLinkedin(row)) add(row, f, s, m);
    if (vc) {
      const x = crossCheckVC(row, vc);
      if (x) { vcMatched += 1; for (const [f, s, m] of x.issues) add(row, f, s, m); }
    }
  }

  // ---- Hunter live verification (optional) --------------------------------
  const hunterTally = { verified: 0, invalid: 0, risky: 0, unverified: 0, errors: 0, updated: 0, mismatches: 0 };
  if (USE_HUNTER) {
    if (!HUNTER_KEY) {
      console.log('⚠️  --hunter given but HUNTER_API_KEY not set — skipping live verification.\n');
    } else {
      // Resumable: skip rows already Hunter-checked within RECHECK_DAYS (metadata.hunter_verified_at).
      const RECHECK_DAYS = Number(val('--recheck-days', 7));
      const cutoff = Date.now() - RECHECK_DAYS * 86400000;
      const fresh = (r) => { const t = r.metadata && r.metadata.hunter_verified_at; return t && Date.parse(t) >= cutoff; };
      const all = rows.filter((r) => isEmail((r.email || '').trim()));
      const toVerify = all.filter((r) => !fresh(r));
      hunterTally.skipped = all.length - toVerify.length;
      console.log(`Hunter: ${toVerify.length} to verify, ${hunterTally.skipped} already fresh (<${RECHECK_DAYS}d). Throttle ${HUNTER_THROTTLE_MS}ms, 1 credit each.\n`);
      for (let i = 0; i < toVerify.length; i += 1) {
        const row = toVerify[i];
        let res = null;
        // Retry the SAME email with exponential backoff on rate-limit (429), instead of aborting.
        for (let attempt = 0; attempt < 6 && !res; attempt += 1) {
          try {
            res = await verifyHunterEmail(row.email, HUNTER_KEY);
          } catch (err) {
            if (err instanceof HunterError && err.kind === 'rate_limit') {
              const wait = Math.min(60000, 5000 * (attempt + 1));
              process.stdout.write(`\r[${i + 1}/${toVerify.length}] rate-limited, waiting ${wait / 1000}s...   `);
              await sleep(wait);
              continue;
            }
            if (err instanceof HunterError && err.kind === 'authentication') {
              console.log(`\nHunter authentication error (status ${err.status}) — stopping.`);
              i = toVerify.length; break;
            }
            hunterTally.errors += 1; break; // other error: skip this email
          }
        }
        if (!res) { hunterTally.errors += 1; await sleep(HUNTER_THROTTLE_MS); continue; }
        const status = ['verified', 'invalid', 'risky'].includes(res.status) ? res.status : 'unverified';
        hunterTally[status] = (hunterTally[status] || 0) + 1;
        const stored = row.emailStatus || 'unverified';
        const disagrees = stored !== status && !(stored === 'unverified' && status === 'unverified');
        if (disagrees) {
          hunterTally.mismatches += 1;
          add(row, 'hunter', status === 'invalid' ? 'high' : 'medium',
            `stored emailStatus="${stored}" but Hunter says "${res.status}" (score ${res.score ?? '—'})`);
        }
        process.stdout.write(`\r[${i + 1}/${toVerify.length}] ${res.status.padEnd(10)}        `);
        if (COMMIT) {
          const { error } = await supabase.from('leads_data').update({
            emailStatus: status,
            metadata: { ...(row.metadata || {}), hunter_status: res.status, hunter_score: res.score ?? null, hunter_verified_at: new Date().toISOString() },
          }).eq('id', row.id);
          if (error) { hunterTally.errors += 1; } else { hunterTally.updated += 1; }
        }
        await sleep(HUNTER_THROTTLE_MS);
      }
      console.log('\n');
    }
  }

  // ---- report -------------------------------------------------------------
  const bySev = { high: 0, medium: 0, low: 0 };
  const byField = {};
  for (const f of findings) { bySev[f.severity] = (bySev[f.severity] || 0) + 1; byField[f.field] = (byField[f.field] || 0) + 1; }

  console.log('--- findings by severity ---');
  console.log(`high   : ${bySev.high || 0}`);
  console.log(`medium : ${bySev.medium || 0}`);
  console.log(`low    : ${bySev.low || 0}`);
  console.log('\n--- findings by field ---');
  for (const [f, n] of Object.entries(byField).sort((a, b) => b[1] - a[1])) console.log(`${f.padEnd(16)}: ${n}`);
  if (vc) console.log(`\nVegas Chamber matches: ${vcMatched} of ${rows.length} rows`);
  if (USE_HUNTER && HUNTER_KEY) {
    console.log('\n--- Hunter ---');
    console.log(`verified ${hunterTally.verified} | invalid ${hunterTally.invalid} | risky ${hunterTally.risky} | unverified ${hunterTally.unverified} | errors ${hunterTally.errors} | skipped(fresh) ${hunterTally.skipped || 0}`);
    console.log(`disagreements with stored emailStatus: ${hunterTally.mismatches}${COMMIT ? ` | rows updated: ${hunterTally.updated}` : ' (no writes — add --commit to persist)'}`);
  }

  const high = findings.filter((f) => f.severity === 'high');
  if (high.length) {
    console.log('\n--- HIGH-severity findings (first 25) ---');
    for (const f of high.slice(0, 25)) console.log(`  #${f.id} [${f.field}] ${f.company || ''} — ${f.issue}`);
  }

  if (OUT) {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['id', 'source', 'severity', 'field', 'company', 'name', 'email', 'issue'];
    const csv = [header.join(',')].concat(findings.map((f) => [f.id, f.source, f.severity, f.field, f.company, f.name, f.email, f.issue].map(esc).join(',')));
    fs.writeFileSync(OUT, csv.join('\n'));
    console.log(`\nWrote ${findings.length} findings to ${OUT}`);
  }
  console.log('');
  return { rows: rows.length, findings: findings.length, bySev };
}

main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
