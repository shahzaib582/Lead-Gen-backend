const { it } = require('node:test');
const assert = require('node:assert/strict');
const loadService = require('./helpers/loadService.cjs');

// Minimal supabase stub: each from(table) resolves (awaited) to { data: tables[table] },
// and maybeSingle()/single() resolve to the first row. Filters are no-ops; tests shape the
// per-table rows so the service's own filtering (status, run_mode, exclude-existing) is exercised.
function dbMock(tables) {
  return {
    from(table) {
      const rows = tables[table] || [];
      const builder = {
        select: () => builder,
        eq: () => builder,
        not: () => builder,
        order: () => builder,
        maybeSingle: async () => ({ data: rows[0] ?? null }),
        single: async () => ({ data: rows[0] ?? null }),
        then: (resolve) => resolve({ data: rows }),
      };
      return builder;
    },
  };
}

const silentLogger = { info() {}, warn() {}, error() {} };

function load(tables, enrollImpl) {
  const calls = [];
  const service = loadService('src/services/linkedHelperEnrollScanService.js', {
    '../config/supabase': dbMock(tables),
    '../utils/logger': silentLogger,
    './linkedHelperService': {
      async enrollLeads(userId, campaignId, leads) {
        calls.push({ userId, campaignId, leads });
        return enrollImpl ? enrollImpl(leads) : { results: leads.map(() => ({ status: 'accepted' })) };
      },
    },
  });
  return { service, calls };
}

it('auto-enrolls template-ready leads for an active auto campaign with a webhook', async () => {
  const { service, calls } = load({
    linked_helper_campaigns: [{ user_id: 'u1', campaign_id: 'c1' }],
    campaigns: [{ id: 'c1', status: 'active', run_mode: 'auto' }],
    campaign_leads: [{ id: 'l1' }, { id: 'l2' }],
    linked_helper_enrollments: [],
  });
  const result = await service.scanAndEnrollReadyLeads();
  assert.equal(calls.length, 1, 'enrollLeads called once');
  assert.deepEqual(
    calls[0].leads,
    [{ campaign_lead_id: 'l1' }, { campaign_lead_id: 'l2' }],
    'both ready leads enrolled'
  );
  assert.deepEqual(result, { campaigns: 1, enrolled: 2 });
});

it('does nothing for a manual-run campaign (never auto-enrolls)', async () => {
  const { service, calls } = load({
    linked_helper_campaigns: [{ user_id: 'u1', campaign_id: 'c1' }],
    campaigns: [{ id: 'c1', status: 'active', run_mode: 'manual' }],
    campaign_leads: [{ id: 'l1' }],
    linked_helper_enrollments: [],
  });
  const result = await service.scanAndEnrollReadyLeads();
  assert.equal(calls.length, 0, 'enrollLeads not called for manual campaigns');
  assert.deepEqual(result, { campaigns: 0, enrolled: 0 });
});

it('does nothing for an inactive (paused) auto campaign', async () => {
  const { service, calls } = load({
    linked_helper_campaigns: [{ user_id: 'u1', campaign_id: 'c1' }],
    campaigns: [{ id: 'c1', status: 'paused', run_mode: 'auto' }],
    campaign_leads: [{ id: 'l1' }],
    linked_helper_enrollments: [],
  });
  await service.scanAndEnrollReadyLeads();
  assert.equal(calls.length, 0, 'enrollLeads not called when campaign is not active');
});

it('skips leads that already have an enrollment record (never double-sends or auto-retries)', async () => {
  const { service, calls } = load({
    linked_helper_campaigns: [{ user_id: 'u1', campaign_id: 'c1' }],
    campaigns: [{ id: 'c1', status: 'active', run_mode: 'auto' }],
    campaign_leads: [{ id: 'l1' }, { id: 'l2' }],
    linked_helper_enrollments: [{ campaign_lead_id: 'l1' }],
  });
  const result = await service.scanAndEnrollReadyLeads();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].leads, [{ campaign_lead_id: 'l2' }], 'only the un-enrolled lead goes');
  assert.deepEqual(result, { campaigns: 1, enrolled: 1 });
});

it('does nothing when no campaign has a webhook configured', async () => {
  const { service, calls } = load({
    linked_helper_campaigns: [],
    campaigns: [{ id: 'c1', status: 'active', run_mode: 'auto' }],
    campaign_leads: [{ id: 'l1' }],
    linked_helper_enrollments: [],
  });
  const result = await service.scanAndEnrollReadyLeads();
  assert.equal(calls.length, 0);
  assert.deepEqual(result, { campaigns: 0, enrolled: 0 });
});
