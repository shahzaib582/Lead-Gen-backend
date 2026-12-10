// scripts/collectors/startup-council-collector.mjs
//
// Collector for the PUBLIC member directory of startupcouncil.org.
//
//  • HEADLESS (self-running): HEADLESS=1 — collects the public directory with no
//    login and no CAPTCHA. This is what the scheduled worker uses.
//  • HEADFUL (human-in-the-loop): default — opens a real Chrome window; if you are
//    not already signed in it WAITS for YOU to log in and solve the CAPTCHA. This
//    script NEVER bypasses or solves a CAPTCHA.
//  • Writes results LOCALLY only (CSV + NDJSON + raw HTML) under local-data/. It
//    does NOT write to Supabase/prod — ingestion is a separate, reviewed step.
//  • Polite: throttled, page-capped, stops on a real anti-bot challenge (no evasion).
//
//  Standalone run:
//    node scripts/collectors/startup-council-collector.mjs            # headful
//    HEADLESS=1 node scripts/collectors/startup-council-collector.mjs # self-running
//
//  ToS: you are responsible for confirming Startup Council's Terms of Use permit
//  collecting the public directory before using the data for outreach.

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const AUTH           = process.env.AUTH === '1' || String(process.env.AUTH).toLowerCase() === 'true';
const HEADLESS       = process.env.HEADLESS === '1' || String(process.env.HEADLESS).toLowerCase() === 'true';
// AUTH (login + CAPTCHA) ALWAYS runs HEADFUL so a human can solve it. Collection honors
// HEADLESS. The session from an AUTH run is saved to the persistent profile and reused
// by later headless runs — so the whole process is headless except the CAPTCHA step.
const runHeadless    = AUTH ? false : HEADLESS;
const OUT_DIR        = process.env.OUT_DIR       || path.join(REPO_ROOT, 'local-data', 'startup-council');
const PROFILE_DIR    = process.env.PROFILE_DIR   || path.join(OUT_DIR, '.chrome-profile');
const LOGIN_URL      = process.env.LOGIN_URL     || 'https://startupcouncil.org/login';
const DIRECTORY_URL  = process.env.DIRECTORY_URL || 'https://startupcouncil.org/search_results?';
const MAX_PAGES      = Number(process.env.MAX_PAGES || 30);
const THROTTLE_MS    = Number(process.env.THROTTLE_MS || 2200);
// AUTH/headful waits for a human; headless collection never waits.
const LOGIN_TIMEOUT  = Number(process.env.LOGIN_TIMEOUT_MS ?? (runHeadless ? 0 : 300000));

// --- Site-shape config (env-overridable; defaults match startupcouncil.org) ---
// All collection knobs are env-driven so the same script can target a different
// directory layout without code changes. NOTE: there is deliberately NO username/
// password env — login (when used) stays human-in-the-loop in a visible browser,
// and this script never automates credentials or solves a CAPTCHA.
const CARD_SELECTOR     = process.env.SC_CARD_SELECTOR    || '.member_results, [itemtype$="ListItem"]';
const RESULTS_SELECTOR  = process.env.SC_RESULTS_SELECTOR || '.member_results';
const NEXT_SELECTOR     = process.env.SC_NEXT_SELECTOR
  || '#loadMorePost, .clickToLoadMoreBtn, a:has-text("View More Results"), a:has-text("Next"), button:has-text("Next")';
const CATEGORY_WHITELIST = (process.env.SC_CATEGORIES || 'startups,service-providers,investors')
  .split(',').map((s) => s.trim()).filter(Boolean);

fs.mkdirSync(OUT_DIR, { recursive: true });

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const csv = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\s+/g, ' ').trim()}"`;

async function dismissPopups(page) {
  const sels = [
    '[aria-label="Close" i]', 'button[aria-label*="close" i]', '.modal-close', '.popup-close',
    '.close-button', 'button.close', 'a.close', '[class*="modal" i] [class*="close" i]',
    'button:has-text("No thanks")',
  ];
  for (let i = 0; i < 2; i++) {
    try { await page.keyboard.press('Escape'); } catch {}
    await page.waitForTimeout(250);
    let clicked = false;
    for (const frame of page.frames()) {
      for (const sel of sels) {
        const loc = frame.locator(sel).first();
        if (await loc.count().catch(() => 0) && await loc.isVisible().catch(() => false)) {
          await loc.click({ timeout: 1200 }).catch(() => {});
          clicked = true; break;
        }
      }
      if (clicked) break;
    }
    if (!clicked) break;
    await page.waitForTimeout(400);
  }
}

async function isLoggedIn(page) {
  const body = (await page.content()).toLowerCase();
  return /log\s*out|sign\s*out|my account|logout/.test(body);
}

// Stop rather than evade if we hit a REAL anti-bot challenge/interstitial.
async function hitAntiBotWall(page) {
  const title = (await page.title()).toLowerCase();
  const body = (await page.content()).toLowerCase();
  if (/just a moment|attention required|access denied/.test(title)) return true;
  if (/verify you are (?:a )?human|checking your browser|enable javascript and cookies to continue|cf-browser-verification/.test(body)) return true;
  return false;
}

(async () => {
  console.log(`▶ Launching Chrome (${runHeadless ? 'headless' : 'headful'})${AUTH ? ' — auth/login step' : ''}…`);
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chrome', headless: runHeadless, slowMo: runHeadless ? 0 : 150,
    viewport: { width: 1280, height: 900 },
  });
  const page = ctx.pages()[0] || await ctx.newPage();

  try {
    // ---- 1) Login (human solves CAPTCHA; skipped in headless) ----
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(2500);
    await dismissPopups(page);

    const loggedIn = await isLoggedIn(page);

    // AUTH mode: headful, human solves login + CAPTCHA, session saved, then exit (no collection).
    if (AUTH) {
      if (loggedIn) {
        console.log('✓ Already logged in — session is valid, nothing to do.');
      } else {
        console.log('\n==============================================================');
        console.log('  Log in and solve the "I\'m not a robot" CAPTCHA in the window.');
        console.log('  (This is the only headful step. I will NOT bypass the CAPTCHA.)');
        console.log('  Waiting up to', Math.round(LOGIN_TIMEOUT / 1000), 'seconds…');
        console.log('==============================================================\n');
        const start = Date.now();
        let ok = false;
        while (Date.now() - start < LOGIN_TIMEOUT) {
          await page.waitForTimeout(3000);
          await dismissPopups(page);
          if (await isLoggedIn(page)) { ok = true; break; }
        }
        console.log(ok
          ? '✅ Logged in — session saved to the profile. Scheduled HEADLESS runs will reuse it.'
          : '⚠ Login not completed in time — session NOT saved. Re-run the auth step.');
      }
      await ctx.close();
      return;
    }

    // Collection mode (headless on the schedule): just use whatever session exists.
    if (loggedIn) {
      console.log('✓ Logged in (saved session) — member-level collection.');
    } else {
      console.log('• Not logged in — collecting the PUBLIC directory only.');
      console.log('  (For member-only fields, first run the headful auth step: AUTH=1 … )');
    }

    // ---- 2) Collect directory pages (polite, capped, AJAX "load more") ----
    const seen = new Set();
    const rows = [];
    await page.goto(DIRECTORY_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(THROTTLE_MS);
    await dismissPopups(page);

    for (let p = 1; p <= MAX_PAGES; p++) {
      console.log(`\n— Page ${p} —  ${page.url()}`);
      fs.writeFileSync(path.join(OUT_DIR, `startup-council-raw-page-${p}.html`), await page.content());

      if (await hitAntiBotWall(page)) {
        console.log(`\n⛔ Genuine challenge page at ${p} — stopping (not evading). Raw HTML saved.`);
        break;
      }

      const pageRows = await page.evaluate(({ cardSelector, categories }) => {
        const abs = (u) => { try { return new URL(u, location.origin).href; } catch { return u || ''; } };
        const cl = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const metaC = (el, sel) => cl(el?.querySelector(sel)?.getAttribute('content'));
        const nn = (v) => (v && v.toUpperCase() !== 'N/A') ? v : '';
        const cards = Array.from(document.querySelectorAll(cardSelector));
        const out = [];
        const uniq = new Set();
        for (const card of cards) {
          const item = card.querySelector('[itemprop="item"][itemtype*="LocalBusiness" i]');
          if (!item) continue; // real member cards only
          const name = metaC(item, 'meta[itemprop="name"]') || metaC(card, 'meta[itemprop="name"]');
          const href = item.querySelector('link[itemprop="url"]')?.getAttribute('href')
                    || card.querySelector('a.search_view_listing_button')?.getAttribute('href') || '';
          const profile_url = abs(href);
          if (!profile_url || uniq.has(profile_url)) continue;
          uniq.add(profile_url);

          const addr = item.querySelector('[itemprop="address"]');
          const city = nn(metaC(addr, 'meta[itemprop="addressLocality"]'));
          let region = nn(metaC(addr, 'meta[itemprop="addressRegion"]'));
          const country = nn(metaC(addr, 'meta[itemprop="addressCountry"]'));
          const location_text = (Array.from(card.querySelectorAll('small'))
            .map((s) => cl(s.textContent))
            .find((t) => /^[A-Za-z .'-]+,\s*[A-Za-z0-9 ]{2,},\s*[A-Za-z]{2,}$/.test(t))) || '';
          if (!region && location_text) { const q = location_text.split(','); if (q.length >= 3) region = cl(q[1]); }

          const specialties = cl(card.querySelector('p.sub_category_in_results')?.textContent)
            .replace(/^\s*Specialt(?:y|ies)\s*:?\s*/i, '');
          const description = cl(card.querySelector('p.member-search-description')?.textContent)
            || metaC(item, 'meta[itemprop="description"]');

          let pathParts = [];
          try { pathParts = new URL(profile_url).pathname.split('/').filter(Boolean); } catch {}
          const category = pathParts[2] || '';
          if (!categories.includes(category)) continue;
          const slug = pathParts[pathParts.length - 1] || '';
          let urlCountry = (pathParts[0] || '').toUpperCase();
          if (urlCountry === 'UNITED-STATES') urlCountry = 'US';

          out.push({ name, profile_url, slug, category, specialties, description,
                     city, region, country: urlCountry || country, location_text });
        }
        return out;
      }, { cardSelector: CARD_SELECTOR, categories: CATEGORY_WHITELIST });

      let added = 0;
      for (const r of pageRows) {
        const key = r.profile_url || r.name;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        rows.push({ ...r, source: 'startup_council' });
        added++;
      }
      console.log(`  extracted ${pageRows.length} cards, ${added} new (total ${rows.length})`);

      if (p > 1 && added === 0) { console.log('  no new listings — stopping.'); break; }

      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
      await page.waitForTimeout(500);
      const next = page.locator(NEXT_SELECTOR).first();
      if (p < MAX_PAGES && await next.count() && await next.isVisible().catch(() => false)) {
        const before = await page.locator(RESULTS_SELECTOR).count().catch(() => 0);
        await next.scrollIntoViewIfNeeded().catch(() => {});
        await next.click().catch(() => {});
        await page.waitForFunction(
          (args) => document.querySelectorAll(args.sel).length > args.n,
          { sel: RESULTS_SELECTOR, n: before }, { timeout: 15000 }
        ).catch(() => {});
        await page.waitForTimeout(THROTTLE_MS);
        await dismissPopups(page);
      } else {
        console.log('  no further pages (or cap reached).');
        break;
      }
    }

    // ---- 3) Write LOCAL outputs (NO Supabase) ----
    fs.writeFileSync(
      path.join(OUT_DIR, 'startup-council-leads.ndjson'),
      rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
    );
    const head = ['name', 'profile_url', 'slug', 'category', 'specialties',
                  'city', 'region', 'country', 'location_text', 'description', 'source'];
    fs.writeFileSync(
      path.join(OUT_DIR, 'startup-council-leads.csv'),
      [head.join(','), ...rows.map((r) => head.map((h) => csv(r[h])).join(','))].join('\n') + '\n'
    );

    console.log(`\n✅ Done. ${rows.length} unique member listings saved LOCALLY (no Supabase / no prod):`);
    console.log(`   CSV : ${path.join(OUT_DIR, 'startup-council-leads.csv')}`);
    console.log(`   JSON: ${path.join(OUT_DIR, 'startup-council-leads.ndjson')}`);
    if (!runHeadless) { console.log('\nBrowser stays open 12s.'); await page.waitForTimeout(12000); }
  } catch (e) {
    console.error(`\n❌ Error: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await ctx.close();
  }
})();
