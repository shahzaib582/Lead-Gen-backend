const db = require('../config/supabase');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const client = require('./linkedHelperClient');

async function owner(userId, campaignId, columns = 'id') {
  const { data, error } = await db
    .from('campaigns')
    .select(columns)
    .eq('id', campaignId)
    .eq('user_id', userId)
    .single();
  if (error || !data) throw new AppError('Campaign not found.', 404);
  return data;
}
// Same precedence as email sending: campaign sender fields win, then the account profile.
async function senderFor(userId, campaign) {
  const { data } = await db
    .from('users')
    .select('name,address,contact')
    .eq('id', userId)
    .maybeSingle();
  const pick = (...values) => values.map((v) => String(v ?? '').trim()).find(Boolean) || null;
  return {
    sender_display_name: pick(campaign.sender_display_name, data?.name),
    sender_address: pick(campaign.sender_address, data?.address),
    sender_phone: pick(campaign.sender_phone, data?.contact),
  };
}
function check(error) {
  if (error) throw new AppError('Linked Helper storage operation failed.', 500);
}
async function configuration(userId, campaignId) {
  await owner(userId, campaignId);
  const { data, error } = await db
    .from('linked_helper_campaigns')
    .select('campaign_id,updated_at')
    .eq('campaign_id', campaignId)
    .eq('user_id', userId)
    .maybeSingle();
  check(error);
  return { configured: !!data, updated_at: data?.updated_at || null };
}
async function configure(userId, campaignId, webhook) {
  await owner(userId, campaignId);
  const encrypted = client.encrypt(client.validateWebhook(webhook));
  const { error } = await db.from('linked_helper_campaigns').upsert(
    {
      campaign_id: campaignId,
      user_id: userId,
      webhook_encrypted: encrypted,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'campaign_id' }
  );
  check(error);
  return { configured: true };
}
async function enrollLeads(userId, campaignId, leads) {
  const campaign = await owner(
    userId,
    campaignId,
    'id,sender_display_name,sender_address,sender_phone'
  );
  const { data: config, error: configError } = await db
    .from('linked_helper_campaigns')
    .select('webhook_encrypted')
    .eq('campaign_id', campaignId)
    .eq('user_id', userId)
    .maybeSingle();
  check(configError);
  if (!config) throw new AppError('Configure the Linked Helper campaign webhook first.', 409);
  const webhook = client.validateWebhook(client.decrypt(config.webhook_encrypted));
  const ids = leads.map((l) => l.campaign_lead_id);
  const { data: rows, error } = await db
    .from('campaign_leads')
    .select('id,lead_data_id,mail_template')
    .eq('campaign_id', campaignId)
    .eq('user_id', userId)
    .in('id', ids);
  check(error);
  if (rows.length !== new Set(ids).size || ids.some((id) => !rows.some((row) => row.id === id)))
    throw new AppError('One or more campaign leads were not found.', 404);
  const { data: profiles, error: profileError } = await db
    .from('leads_data')
    .select('id,linkedin')
    .in(
      'id',
      rows.map((l) => l.lead_data_id)
    );
  check(profileError);
  // A lead without its own message is sent the body of its (possibly edited) email instead.
  const needsMailText = leads.some((lead) => !String(lead.message ?? '').trim());
  const sender = needsMailText ? await senderFor(userId, campaign) : null;
  // Ownership is batch-validated above; invalid profile URLs are isolated per lead.
  const prepared = leads.map((lead) => {
    const row = rows.find((r) => r.id === lead.campaign_lead_id);
    const profile = profiles.find((p) => String(p.id) === String(row.lead_data_id));
    const message =
      String(lead.message ?? '').trim() ||
      client.messageFromMailTemplate(row.mail_template, sender);
    const subject = client.subjectFromMailTemplate(row.mail_template);
    try {
      return { ...lead, message, subject, profile_url: client.profileUrl(profile?.linkedin) };
    } catch (err) {
      if (err.statusCode !== 400) throw err;
      return { ...lead, invalid: true };
    }
  });
  const results = [];
  const seenProfiles = new Set();
  let rateLimited = null;
  for (const lead of prepared) {
    if (lead.invalid) {
      results.push({
        campaign_lead_id: lead.campaign_lead_id,
        status: 'invalid',
        message: 'Add a valid LinkedIn profile URL before retrying.',
      });
      continue;
    }
    if (!lead.message) {
      // Nothing to send: no claim and no provider request, so the lead can be enrolled later.
      results.push({
        campaign_lead_id: lead.campaign_lead_id,
        status: 'missing_message',
        message: 'Generate or edit this lead’s email, or write a LinkedIn message, then try again.',
      });
      continue;
    }
    if (rateLimited) {
      results.push({
        campaign_lead_id: lead.campaign_lead_id,
        status: 'rate_limited',
        http_status: 429,
        ...(rateLimited.retry_after_seconds != null
          ? { retry_after_seconds: rateLimited.retry_after_seconds }
          : {}),
        message: rateLimited.message,
      });
      continue;
    }
    if (seenProfiles.has(lead.profile_url)) {
      results.push({ campaign_lead_id: lead.campaign_lead_id, status: 'already_submitted' });
      continue;
    }
    seenProfiles.add(lead.profile_url);
    // Durable unique claim prevents concurrent requests and repeated button clicks from enrolling twice.
    let { data: claim, error: claimError } = await db
      .from('linked_helper_enrollments')
      .insert({
        campaign_id: campaignId,
        user_id: userId,
        campaign_lead_id: lead.campaign_lead_id,
        profile_url: lead.profile_url,
        status: 'submitting',
      })
      .select('id')
      .single();
    if (claimError?.code === '23505' && lead.retry_rejected === true) {
      // Atomic compare-and-set: concurrent retries cannot both take a rejected claim.
      const retry = await db
        .from('linked_helper_enrollments')
        .update({
          status: 'submitting',
          http_status: null,
          campaign_lead_id: lead.campaign_lead_id,
          updated_at: new Date().toISOString(),
        })
        .eq('campaign_id', campaignId)
        .eq('user_id', userId)
        .eq('profile_url', lead.profile_url)
        .eq('status', 'rejected')
        .select('id')
        .maybeSingle();
      check(retry.error);
      if (retry.data) {
        claim = retry.data;
        claimError = null;
      }
    }
    if (claimError?.code === '23505') {
      results.push({ campaign_lead_id: lead.campaign_lead_id, status: 'already_submitted' });
      continue;
    }
    check(claimError);
    const outcome = await client.enroll(webhook, lead.profile_url, lead.message, undefined, {
      subject: lead.subject,
    });
    const { error: updateError } = await db
      .from('linked_helper_enrollments')
      .update({
        status: outcome.status,
        http_status: outcome.http_status ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', claim.id)
      .eq('user_id', userId);
    if (updateError) {
      logger.error('Linked Helper enrollment status persistence failed', {
        campaignId,
        campaignLeadId: lead.campaign_lead_id,
        error: updateError.message || updateError.code || 'storage_error',
      });
      results.push({
        campaign_lead_id: lead.campaign_lead_id,
        status: 'uncertain',
        http_status: outcome.http_status ?? null,
        message: 'Enrollment status could not be saved; check Linked Helper before retrying.',
      });
      continue;
    }
    if (outcome.rate_limited) {
      const retrySeconds = outcome.retry_after_seconds;
      const message =
        retrySeconds != null
          ? `Linked Helper rate limit reached (HTTP 429). Wait ${retrySeconds}s before retrying.`
          : 'Linked Helper rate limit reached (HTTP 429). Wait before retrying.';
      rateLimited = { retry_after_seconds: retrySeconds ?? null, message };
      results.push({
        campaign_lead_id: lead.campaign_lead_id,
        status: 'rate_limited',
        http_status: 429,
        ...(retrySeconds != null ? { retry_after_seconds: retrySeconds } : {}),
        message,
      });
      continue;
    }
    results.push({
      campaign_lead_id: lead.campaign_lead_id,
      status: outcome.status,
      http_status: outcome.http_status ?? null,
    });
  }
  return { results };
}
async function listEnrollments(userId, campaignId, page, limit) {
  await owner(userId, campaignId);
  const { data, error, count } = await db
    .from('linked_helper_enrollments')
    .select('id,campaign_lead_id,status,http_status,created_at,updated_at', { count: 'exact' })
    .eq('campaign_id', campaignId)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .range((page - 1) * limit, page * limit - 1);
  check(error);
  return { enrollments: data, total: count, page, limit };
}
async function leadStatuses(userId, campaignId, campaignLeadIds) {
  await owner(userId, campaignId);
  const uniqueIds = [...new Set(campaignLeadIds)];
  if (!uniqueIds.length) return { statuses: {} };
  const { data: rows, error } = await db
    .from('campaign_leads')
    .select('id,lead_data_id')
    .eq('campaign_id', campaignId)
    .eq('user_id', userId)
    .in('id', uniqueIds);
  check(error);
  const leadDataIds = [...new Set((rows || []).map((r) => r.lead_data_id).filter(Boolean))];
  let profiles = [];
  if (leadDataIds.length) {
    const { data: profileRows, error: profileError } = await db
      .from('leads_data')
      .select('id,linkedin')
      .in('id', leadDataIds);
    check(profileError);
    profiles = profileRows || [];
  }
  const normalizedByLeadId = new Map();
  const normalizedUrls = new Set();
  for (const row of rows || []) {
    const profile = profiles.find((p) => String(p.id) === String(row.lead_data_id));
    try {
      const normalized = client.profileUrl(profile?.linkedin);
      normalizedByLeadId.set(row.id, normalized);
      normalizedUrls.add(normalized);
    } catch {
      normalizedByLeadId.set(row.id, null);
    }
  }
  const { data: byLeadRows, error: byLeadErr } = await db
    .from('linked_helper_enrollments')
    .select('campaign_id,campaign_lead_id,profile_url,status,http_status,updated_at')
    .eq('user_id', userId)
    .eq('campaign_id', campaignId)
    .in('campaign_lead_id', uniqueIds);
  check(byLeadErr);
  let byProfileRows = [];
  if (normalizedUrls.size) {
    const { data: profileEnrollments, error: byProfileErr } = await db
      .from('linked_helper_enrollments')
      .select('campaign_id,campaign_lead_id,profile_url,status,http_status,updated_at')
      .eq('user_id', userId)
      .in('profile_url', [...normalizedUrls]);
    check(byProfileErr);
    byProfileRows = profileEnrollments || [];
  }
  const statuses = {};
  for (const row of rows || []) {
    const profileUrl = normalizedByLeadId.get(row.id);
    const current =
      (byLeadRows || []).find((e) => e.campaign_lead_id === row.id) ||
      (profileUrl
        ? byProfileRows.find((e) => e.campaign_id === campaignId && e.profile_url === profileUrl)
        : null) ||
      null;
    const enrolledInOtherCampaign = Boolean(
      profileUrl &&
      byProfileRows.some(
        (e) =>
          e.campaign_id !== campaignId && e.profile_url === profileUrl && e.status !== 'rejected'
      )
    );
    statuses[row.id] = {
      status: current?.status || null,
      http_status: current?.http_status ?? null,
      enrolled_in_other_campaign: enrolledInOtherCampaign,
    };
  }
  return { statuses };
}
async function connectionSummary(userId) {
  const { count, error } = await db
    .from('linked_helper_campaigns')
    .select('campaign_id', { count: 'exact', head: true })
    .eq('user_id', userId);
  check(error);
  return { configured_campaigns: count || 0, workflow_status: 'unverified' };
}
module.exports = {
  connectionSummary,
  configuration,
  configure,
  enrollLeads,
  listEnrollments,
  leadStatuses,
};
