# Directory Collectors

Two collectors feed the lead pipeline. Both are **env-configured** (no code edits
needed to retarget or tune), write **locally only** to `local-data/`, and run on a
schedule, via the standalone script, or via an authenticated endpoint.

| | Startup Council | Vegas Chamber |
|---|---|---|
| Method | Playwright, **public directory** | **Authorized GrowthZone API** |
| Why | public listings, no login needed | directory robots.txt forbids scraping & reserves data-mining rights — API is the authorized route (see `src/services/leadPipeline/growthzone.js`) |
| Auth | human-in-the-loop only (never automated) | API key issued by GrowthZone |
| Script | `startup-council-collector.mjs` | `vegas-chamber-collector.js` |
| Service | `startupCouncilCollectorService.js` | `vegasChamberCollectorService.js` |
| Queue / Worker / Job | `*CollectorQueue/Worker/Job.js` | same |
| Cron default | daily 06:00 | daily 07:00 |

## Running

```bash
# Standalone (writes to local-data/)
npm run collect:sc        # Startup Council — headless, public directory
npm run collect:sc:auth   # Startup Council — one-time headful login (you solve the CAPTCHA)
npm run collect:vc        # Vegas Chamber — authorized GrowthZone API

# Scheduled: a worker process runs the repeatable jobs automatically
node src/workers/startupCouncilCollectorWorker.js
node src/workers/vegasChamberCollectorWorker.js
```

## Endpoints

All require `Authorization: Bearer <access-token>` and are rate-limited.
`run` enqueues a BullMQ job — a worker must be running to process it.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/collectors/startup-council/run` | Queue a Startup Council collection run |
| POST | `/api/collectors/vegas-chamber/run` | Queue a Vegas Chamber collection run |
| GET  | `/api/collectors/:name/status` | Queue counts + recent runs (`name` = `startup-council` \| `vegas-chamber`) |

```bash
curl -X POST https://<host>/api/collectors/vegas-chamber/run \
  -H "Authorization: Bearer $TOKEN"
# -> 202 { success:true, data:{ collector:"vegas-chamber", status:"queued", jobId:"..." } }

curl https://<host>/api/collectors/startup-council/status -H "Authorization: Bearer $TOKEN"
```

## Environment variables

### Startup Council (Playwright, public directory)

| Var | Default | Notes |
|---|---|---|
| `HEADLESS` | `0` | `1` = self-running headless collection |
| `AUTH` | `0` | `1` = one-time **headful** login step; **you** solve login + CAPTCHA. Never automated. |
| `LOGIN_URL` | `https://startupcouncil.org/login` | |
| `DIRECTORY_URL` | `https://startupcouncil.org/search_results?` | |
| `MAX_PAGES` | `30` | page cap |
| `THROTTLE_MS` | `2200` | polite delay between pages |
| `LOGIN_TIMEOUT_MS` | `0` headless / `300000` headful | how long the auth step waits for you |
| `OUT_DIR` | `local-data/startup-council` | |
| `PROFILE_DIR` | `<OUT_DIR>/.chrome-profile` | persisted session from the auth step |
| `SC_CARD_SELECTOR` | `.member_results, [itemtype$="ListItem"]` | result-card selector |
| `SC_RESULTS_SELECTOR` | `.member_results` | used to detect newly loaded results |
| `SC_NEXT_SELECTOR` | load-more / next-page selectors | pagination control |
| `SC_CATEGORIES` | `startups,service-providers,investors` | profile categories to keep |

Service/schedule wrappers: `STARTUP_COUNCIL_OUT_DIR`, `STARTUP_COUNCIL_MAX_PAGES`,
`STARTUP_COUNCIL_THROTTLE_MS`, `STARTUP_COUNCIL_COLLECTOR_TIMEOUT_MS`,
`STARTUP_COUNCIL_COLLECTOR_CRON`.

> There is **no** username/password env by design. Login is human-in-the-loop in a
> visible browser; the script never types credentials and never bypasses a CAPTCHA
> or anti-bot wall (it stops instead). Confirm Startup Council's Terms of Use permit
> collecting the public directory before using the data.

### Vegas Chamber (authorized GrowthZone API)

| Var | Default | Notes |
|---|---|---|
| `CHAMBER_API_KEY` | — | **required**; issued by GrowthZone WebSupport |
| `CHAMBER_CUSTOMER_ID` | — | **required**; the association's Customer_ID |
| `CHAMBER_API_BASE` | `https://secure2.chambermaster.com/api` | |
| `CHAMBER_MEMBER_STATUS` | `2` | 2 = Active |
| `CHAMBER_PAGE_SIZE` | `100` | OData `$top` |
| `CHAMBER_MAX_PAGES` | `50` | |
| `CHAMBER_OUT_DIR` | `local-data/vegas-chamber` | |
| `VEGAS_CHAMBER_COLLECTOR_CRON` | `0 7 * * *` | |

The collector **no-ops cleanly** when `CHAMBER_API_KEY` / `CHAMBER_CUSTOMER_ID` are
unset. This is the authorized path; the directory is not scraped.

### Queue / workers

`REDIS_URL` (or `REDIS_HOST` / `REDIS_PORT`); set `RUN_WORKERS_IN_WEB=1` to run the
workers inside the web process in dev (otherwise use dedicated worker processes).
