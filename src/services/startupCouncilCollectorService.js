const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const logger = require('../utils/logger');

const SCRIPT = path.join(__dirname, '../../scripts/collectors/startup-council-collector.mjs');
const OUT_DIR =
  process.env.STARTUP_COUNCIL_OUT_DIR || path.join(__dirname, '../../local-data/startup-council');

function countCsvRows(csvPath) {
  try {
    const txt = fs.readFileSync(csvPath, 'utf8').trim();
    return txt ? Math.max(0, txt.split('\n').length - 1) : 0; // minus header
  } catch {
    return 0;
  }
}

// Runs the Playwright collector (headless, public directory) as a child process.
// Writes results LOCALLY only (never Supabase). Resolves with a summary.
async function runStartupCouncilCollector(opts = {}) {
  const timeoutMs = Number(process.env.STARTUP_COUNCIL_COLLECTOR_TIMEOUT_MS || 180000);
  const env = {
    ...process.env,
    HEADLESS: '1',
    LOGIN_TIMEOUT_MS: '0',
    OUT_DIR,
    MAX_PAGES: String(opts.maxPages ?? process.env.STARTUP_COUNCIL_MAX_PAGES ?? 30),
    THROTTLE_MS: String(opts.throttleMs ?? process.env.STARTUP_COUNCIL_THROTTLE_MS ?? 2200),
  };

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const killer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);

    child.on('close', (code) => {
      clearTimeout(killer);
      const rows = countCsvRows(path.join(OUT_DIR, 'startup-council-leads.csv'));
      const summary = {
        ok: code === 0,
        exitCode: code,
        rows,
        outDir: OUT_DIR,
        durationMs: Date.now() - startedAt,
      };
      if (code === 0) logger.info('[StartupCouncilCollector] completed', summary);
      else logger.error('[StartupCouncilCollector] failed', { ...summary, stderr: stderr.slice(-500) });
      resolve(summary);
    });
    child.on('error', (e) => {
      clearTimeout(killer);
      logger.error('[StartupCouncilCollector] spawn error', { error: e.message });
      resolve({ ok: false, error: e.message, outDir: OUT_DIR });
    });
  });
}

module.exports = { runStartupCouncilCollector, OUT_DIR };
