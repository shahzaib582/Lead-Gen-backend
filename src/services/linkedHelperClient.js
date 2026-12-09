const crypto = require('node:crypto');
const net = require('node:net');
const AppError = require('../utils/AppError');
const { parseMailTemplate } = require('../utils/parseMailTemplate');
const { finalizeOutboundBody } = require('../utils/senderSignature');

const MAX_MESSAGE_LENGTH = 8000;
const DEFAULT_ALLOWED_HOSTS = ['linkedhelper.com', 'linkedhelper.io'];

function key() {
  const value = process.env.LINKED_HELPER_ENCRYPTION_KEY || '';
  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw new AppError('Linked Helper encryption key must be configured (32 bytes, hex).', 503);
  }
  return Buffer.from(value, 'hex');
}
function allowedWebhookHosts() {
  const raw = String(process.env.LINKED_HELPER_ALLOWED_HOSTS || '').trim();
  if (!raw) return DEFAULT_ALLOWED_HOSTS;
  const hosts = raw
    .split(',')
    .map((entry) =>
      entry
        .trim()
        .toLowerCase()
        .replace(/^\.+|\.+$/g, '')
    )
    .filter(
      (host) =>
        host &&
        host !== 'localhost' &&
        host.includes('.') &&
        !net.isIP(host) &&
        /^[a-z0-9.-]+$/.test(host)
    );
  return hosts.length ? hosts : DEFAULT_ALLOWED_HOSTS;
}
function validateWebhook(value) {
  let url;
  try {
    url = new URL(typeof value === 'string' ? value.trim() : '');
  } catch {
    throw new AppError('Invalid Linked Helper webhook URL.', 400);
  }
  const hostname = url.hostname.toLowerCase();
  const allowed = allowedWebhookHosts();
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    hostname === 'localhost' ||
    net.isIP(hostname) ||
    !allowed.some((host) => hostname === host || hostname.endsWith(`.${host}`))
  ) {
    throw new AppError(
      `Webhook must use HTTPS on an allowed Linked Helper domain (${allowed.join(', ')}) without credentials or a custom port.`,
      400
    );
  }
  return url.href;
}
function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((v) => v.toString('base64')).join('.');
}
function decrypt(value) {
  const [iv, tag, data] = value.split('.').map((v) => Buffer.from(v, 'base64'));
  const cipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8');
}
function profileUrl(value) {
  let url;
  try {
    url = new URL(typeof value === 'string' ? value.trim() : '');
  } catch {
    throw new AppError('Lead needs a valid LinkedIn profile URL.', 400);
  }
  const hostname = url.hostname.toLowerCase();
  // Lead data commonly stores http:// profile links; the result is always rebuilt as https.
  if (url.protocol === 'http:' && !url.port) url.protocol = 'https:';
  const isStandard = /^\/in\/[^/]+\/?$/.test(url.pathname);
  const isSalesNav = /^\/sales\/(?:lead|people)\/[^/]+\/?$/.test(url.pathname);
  if (
    url.protocol !== 'https:' ||
    !['linkedin.com', 'www.linkedin.com'].includes(hostname) ||
    url.username ||
    url.password ||
    url.port ||
    (!isStandard && !isSalesNav)
  ) {
    throw new AppError('Lead needs a linkedin.com/in/ or Sales Navigator profile URL.', 400);
  }
  const cleanedPath = url.pathname.replace(/\/$/, '');
  return isStandard
    ? `https://www.linkedin.com${cleanedPath}/`
    : `https://www.linkedin.com${cleanedPath}`;
}
// LinkedIn message in the same format as the lead's outgoing email (including user edits): the
// body exactly as the mailer finalizes it, signature block included, minus the "Subject:" line.
function messageFromMailTemplate(template, sender = {}) {
  if (typeof template !== 'string' || !template.trim()) return '';
  const { body } = parseMailTemplate(template);
  if (!body) return '';
  return finalizeOutboundBody(body, sender).trim().slice(0, MAX_MESSAGE_LENGTH).trim();
}
// Per-lead subject line (from the mail template's "Subject:" line), for the InMail action: {cs_subject}.
function subjectFromMailTemplate(template) {
  if (typeof template !== 'string' || !template.trim()) return '';
  return parseMailTemplate(template).subject || '';
}
function parseRetryAfterSeconds(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Math.max(0, Number.parseInt(trimmed, 10)), 86400);
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    const diffSeconds = Math.ceil((timestamp - Date.now()) / 1000);
    return diffSeconds > 0 ? Math.min(diffSeconds, 86400) : 0;
  }
  return null;
}
async function enroll(webhook, profile, message, fetchImpl = fetch, extras = {}) {
  const customFields = [{ key: 'cs_source', value: 'lead-gen' }];
  if (message) customFields.push({ key: 'cs_message', value: message });
  // Optional per-lead fields consumed by LH action templates: {cs_subject} (InMail), {cs_followup}.
  if (extras && extras.subject)
    customFields.push({ key: 'cs_subject', value: String(extras.subject).slice(0, 255) });
  if (extras && extras.followup)
    customFields.push({ key: 'cs_followup', value: String(extras.followup).slice(0, MAX_MESSAGE_LENGTH) });
  try {
    const response = await fetchImpl(validateWebhook(webhook), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: { people: [{ externalId: profile, customFields }] } }),
    });
    // Never persist provider response bodies: they can contain credentials or personal data.
    await response.body?.cancel();
    if (response.ok) return { status: 'accepted', http_status: response.status };
    if (response.status === 429) {
      return {
        status: 'rejected',
        http_status: 429,
        rate_limited: true,
        retry_after_seconds: parseRetryAfterSeconds(response.headers),
      };
    }
    return {
      status:
        response.status >= 400 && response.status < 500 && response.status !== 408
          ? 'rejected'
          : 'uncertain',
      http_status: response.status,
    };
  } catch {
    // A timeout may happen after enrollment. Do not automatically resend.
    return { status: 'uncertain', http_status: null };
  }
}
module.exports = {
  allowedWebhookHosts,
  validateWebhook,
  encrypt,
  decrypt,
  profileUrl,
  messageFromMailTemplate,
  subjectFromMailTemplate,
  enroll,
};
