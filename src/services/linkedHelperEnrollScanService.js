const supabase = require('../config/supabase');
const logger = require('../utils/logger');
const { enrollLeads } = require('./linkedHelperService');

// The enroll endpoint handles up to 10 leads per call; keep batches at that size.
const BATCH = 10;

/**
 * Scan for template-ready leads and enroll them to Linked Helper automatically — no human action.
 *
 * Scope is deliberately narrow and additive to the mail pipeline (it never touches it):
 *   - only campaigns that have a Linked Helper webhook configured (the opt-in signal),
 *   - only while that campaign is status='active' AND run_mode='auto',
 *   - only leads with status='template_generated' and a saved mail_template,
 *   - only leads with no existing enrollment row (never auto-retries accepted/rejected/in-flight).
 *
 * enrollLeads holds a durable unique claim per profile, so overlapping scans cannot double-send.
 *
 * @returns {Promise<{ campaigns: number, enrolled: number }>}
 */
async function scanAndEnrollReadyLeads() {
  const { data: configs, error: cfgErr } = await supabase
    .from('linked_helper_campaigns')
    .select('user_id, campaign_id');

  if (cfgErr) {
    logger.error('[LinkedHelperEnroll] Webhook-config scan failed', { error: cfgErr.message });
    return { campaigns: 0, enrolled: 0 };
  }
  if (!configs || configs.length === 0) return { campaigns: 0, enrolled: 0 };

  let campaignsProcessed = 0;
  let enrolledTotal = 0;

  for (const cfg of configs) {
    const userId = cfg.user_id;
    const campaignId = cfg.campaign_id;

    const { data: campaign } = await supabase
      .from('campaigns')
      .select('id, status, run_mode')
      .eq('id', campaignId)
      .eq('user_id', userId)
      .maybeSingle();

    if (!campaign || campaign.status !== 'active' || campaign.run_mode !== 'auto') continue;

    const { data: readyLeads } = await supabase
      .from('campaign_leads')
      .select('id')
      .eq('campaign_id', campaignId)
      .eq('user_id', userId)
      .eq('status', 'template_generated')
      .not('mail_template', 'is', null);

    if (!readyLeads || readyLeads.length === 0) continue;

    const { data: existing } = await supabase
      .from('linked_helper_enrollments')
      .select('campaign_lead_id')
      .eq('campaign_id', campaignId)
      .eq('user_id', userId);

    const alreadyHandled = new Set((existing || []).map((row) => row.campaign_lead_id));
    const todo = readyLeads.filter((lead) => !alreadyHandled.has(lead.id));
    if (todo.length === 0) continue;

    campaignsProcessed += 1;

    for (let i = 0; i < todo.length; i += BATCH) {
      const chunk = todo.slice(i, i + BATCH).map((lead) => ({ campaign_lead_id: lead.id }));
      try {
        const result = await enrollLeads(userId, campaignId, chunk);
        const accepted = (result?.results || []).filter((r) => r.status === 'accepted').length;
        enrolledTotal += accepted;
        logger.info('[LinkedHelperEnroll] Auto-enrolled batch', {
          campaignId,
          requested: chunk.length,
          accepted,
        });
      } catch (err) {
        logger.warn('[LinkedHelperEnroll] Batch enroll failed', {
          campaignId,
          error: err.message,
        });
      }
    }
  }

  if (campaignsProcessed > 0) {
    logger.info('[LinkedHelperEnroll] Scan complete', {
      campaigns: campaignsProcessed,
      enrolled: enrolledTotal,
    });
  }
  return { campaigns: campaignsProcessed, enrolled: enrolledTotal };
}

module.exports = { scanAndEnrollReadyLeads };
