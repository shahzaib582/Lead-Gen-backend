/**
 * Provider-agnostic chat client.
 *
 * Exposes an OpenAI-compatible surface — `aiChat.chat.completions.create({ model, max_tokens, messages })`
 * returning `{ choices: [{ message: { content } }] }` — so existing call sites work unchanged,
 * but routes the request to either OpenAI or Anthropic (Claude).
 *
 * Provider selection (first match wins):
 *   1. AI_PROVIDER = "openai" | "anthropic"               (explicit override)
 *   2. a key that looks like an Anthropic key (sk-ant-…)  -> anthropic
 *        — found in ANTHROPIC_API_KEY, or in the OPENAI_API_KEY slot itself
 *   3. otherwise                                          -> openai
 *
 * This lets the backend keep a single key slot (OPENAI_API_KEY): paste an `sk-ant-…`
 * key there and it transparently uses Claude; paste an `sk-…`/`sk-proj-…` key and it uses OpenAI.
 *
 * Model mapping for Claude: pass-through if the request model already starts with "claude",
 * else ANTHROPIC_MODEL (default "claude-opus-5-5"). OpenAI requests use the model as given.
 */

const logger = require('../utils/logger');

let _openai = null;
let _anthropic = null;

function resolveConfig() {
  const explicit = String(process.env.AI_PROVIDER || '').trim().toLowerCase();
  const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();
  const anthropicKeyExplicit = String(process.env.ANTHROPIC_API_KEY || '').trim();
  const looksAnthropic = (k) => /^sk-ant-/.test(k);

  // An Anthropic key may live in its own env var, or be pasted into the OPENAI_API_KEY slot.
  const anthropicKey = anthropicKeyExplicit || (looksAnthropic(openaiKey) ? openaiKey : '');

  let provider = explicit === 'openai' || explicit === 'anthropic' ? explicit : '';
  if (!provider) provider = anthropicKey ? 'anthropic' : 'openai';

  return { provider, openaiKey, anthropicKey };
}

function getProvider() {
  return resolveConfig().provider;
}

function getOpenAI(openaiKey) {
  if (!_openai) {
    const OpenAI = require('openai');
    _openai = new OpenAI({ apiKey: openaiKey });
  }
  return _openai;
}

function getAnthropic(anthropicKey) {
  if (!_anthropic) {
    const Anthropic = require('@anthropic-ai/sdk');
    _anthropic = new Anthropic({ apiKey: anthropicKey });
  }
  return _anthropic;
}

function toText(content) {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

async function anthropicCreate({ model, max_tokens, messages }, anthropicKey) {
  const client = getAnthropic(anthropicKey);

  // Anthropic takes `system` as a top-level param, not a message role.
  const systemText = (messages || [])
    .filter((m) => m.role === 'system')
    .map((m) => toText(m.content))
    .join('\n\n')
    .trim();

  const convo = (messages || [])
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: toText(m.content),
    }));

  const claudeModel =
    (model && String(model).startsWith('claude') && model) ||
    String(process.env.ANTHROPIC_MODEL || '').trim() ||
    'claude-opus-5-5';

  const req = {
    model: claudeModel,
    max_tokens: max_tokens || 1024,
    messages: convo,
  };
  if (systemText) req.system = systemText;

  // Keep bulk copy generation fast/cheap; effort is the depth control on current models.
  const effort = String(process.env.ANTHROPIC_EFFORT || 'low').trim();
  if (effort) req.output_config = { effort };

  const resp = await client.messages.create(req);

  if (resp.stop_reason === 'refusal') {
    const category = resp.stop_details?.category || 'unspecified';
    throw new Error(`Anthropic declined the request (refusal: ${category}).`);
  }

  const text = (resp.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();

  return {
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: resp.stop_reason }],
    model: resp.model,
    usage: resp.usage,
    _provider: 'anthropic',
  };
}

async function create(params) {
  const { provider, openaiKey, anthropicKey } = resolveConfig();

  if (provider === 'anthropic') {
    if (!anthropicKey) {
      throw new Error('AI provider is "anthropic" but no Anthropic API key is configured (ANTHROPIC_API_KEY or an sk-ant- key in OPENAI_API_KEY).');
    }
    return anthropicCreate(params, anthropicKey);
  }

  if (!openaiKey) {
    throw new Error('AI provider is "openai" but OPENAI_API_KEY is not configured.');
  }
  return getOpenAI(openaiKey).chat.completions.create(params);
}

// Log the active provider once at load so operators can see which engine is in use.
try {
  logger.info(`[aiChatClient] AI provider: ${getProvider()}`);
} catch {
  // logging is best-effort
}

module.exports = {
  chat: { completions: { create } },
  getProvider,
};
