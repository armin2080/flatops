// integrations/models.js — list the models the configured provider actually
// exposes for the stored API key. Groq retires/renames models frequently, so
// the only reliable way to pick a valid model is to ask the API itself.

import { fetch } from 'sdk';
import { GROQ_DEFAULT_BASE_URL } from './providers/groq.js';
import { OPENAI_DEFAULT_BASE_URL } from './providers/openai.js';
import { ACADEMIC_CLOUD_DEFAULT_BASE_URL } from './providers/academiccloud.js';

const DEFAULT_BASE_URLS = {
  groq: GROQ_DEFAULT_BASE_URL,
  openai: OPENAI_DEFAULT_BASE_URL,
  openai_compatible: OPENAI_DEFAULT_BASE_URL,
  academiccloud: ACADEMIC_CLOUD_DEFAULT_BASE_URL,
};

/**
 * Fetch the list of active model ids from the provider's /models endpoint.
 */
export async function listModels(settings) {
  const provider = (settings.aiProvider || 'openai').toLowerCase();
  const base = (settings.aiBaseUrl || DEFAULT_BASE_URLS[provider] || OPENAI_DEFAULT_BASE_URL)
    .replace(/\/+$/, '');
  if (!settings.aiApiKey) {
    throw new Error('No AI provider key configured. Set it first with /setkey.');
  }

  const res = await fetch(`${base}/models`, {
    headers: { Authorization: `Bearer ${settings.aiApiKey}` },
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }

  const data = await res.json();
  const rows = Array.isArray(data) ? data : (data && data.data) || [];
  return rows
    .map((m) => (typeof m === 'string' ? m : m && m.id))
    .filter((id) => id && id !== 'undefined')
    .filter((id, i, arr) => arr.indexOf(id) === i)
    .sort();
}

// Re-exported so existing imports keep working; the implementation lives in the
// pure, unit-tested `vision.js`.
export { isLikelyVision } from './vision.js';
