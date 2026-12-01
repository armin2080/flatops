// providers/openai.js — OpenAI-compatible vision provider.
//
// Works with OpenAI, Azure OpenAI (set a custom base_url), OpenRouter, and many
// self-hosted vLLM/Ollama-compatible endpoints. `fetchImpl` is injected so this
// module stays free of `sdk` imports and remains unit-testable.

import { buildExtractionMessages } from '../prompt.js';
import { withTimeout } from '../runtime.js';

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

// Intended per-request ceiling. NOTE: the Telegram Serverless isolate has no
// setTimeout, so `withTimeout` cannot actually enforce this there — see
// `../runtime.js`. It is kept because it is a real bound when the modules run
// under Node (tests) and it documents the intent.
export const REQUEST_TIMEOUT_MS = 45000;

/**
 * Low-level OpenAI-compatible chat completion. Shared by the OpenAI and Groq
 * adapters; `includeJsonMode` toggles `response_format: { type: "json_object" }`,
 * which some providers (e.g. Groq's vision models) do not support.
 */
export async function callChatCompletion(fetchImpl, {
  apiKey, model, baseUrl, messages, includeJsonMode, maxTokens,
}) {
  if (!apiKey) {
    throw new Error('No AI provider key configured. Use /setkey from the admin account.');
  }

  const buildBody = (jsonMode) => {
    const body = { model, messages, temperature: 0 };
    if (jsonMode) body.response_format = { type: 'json_object' };
    // `max_tokens` is the param Groq (and classic OpenAI) honour. Groq's free tier
    // enforces a small output-tokens-per-minute budget, so a large value here gets
    // rejected with HTTP 429 ("reduce max_tokens"). We therefore cap it.
    if (maxTokens) body.max_tokens = maxTokens;
    return body;
  };

  const post = async (body) => {
    let res;
    try {
      // Bounded where the runtime allows it (Node/tests); a no-op on Serverless,
      // which has no timer — see ../runtime.js.
      res = await withTimeout(fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      }), REQUEST_TIMEOUT_MS, `model ${model}`);
    } catch (err) {
      throw new Error(`AI provider request failed: ${err && err.message ? err.message : err}`);
    }
    if (!res || !res.ok) {
      let detail = '';
      try {
        const text = await res.text();
        detail = text ? text.slice(0, 300) : '';
      } catch {
        /* ignore */
      }
      const err = new Error(`AI provider returned HTTP ${res ? res.status : 'unknown'}${detail ? `: ${detail}` : ''}`);
      err.status = res ? res.status : 0;
      throw err;
    }
    return res.json();
  };

  // Many OpenAI-compatible gateways (OpenRouter, Azure, Academic Cloud, vLLM,
  // Ollama) reject `response_format` or `max_tokens` on multimodal models with a
  // 400. Rather than fail the whole extraction, retry once without JSON mode.
  let data;
  try {
    data = await post(buildBody(includeJsonMode));
  } catch (err) {
    const retryable = err.status === 400 || err.status === 422;
    if (!retryable || !includeJsonMode) throw err;
    data = await post(buildBody(false));
  }

  const raw = data?.choices?.[0]?.message?.content;
  // Some gateways return content as an array of parts instead of a string.
  let content = '';
  if (typeof raw === 'string') {
    content = raw;
  } else if (Array.isArray(raw)) {
    content = raw
      .map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : ''))
      .join('');
  }
  if (!content.trim()) {
    throw new Error('AI provider returned an empty response.');
  }
  return content;
}

/**
 * OpenAI adapter entry point: builds the vision request and delegates to the
 * shared chat completion. Uses strict JSON mode.
 *
 * @param {Function} fetchImpl a fetch-like function.
 * @param {{aiApiKey:string, aiModel:string, aiBaseUrl?:string}} settings
 * @param {string} imageBase64 base64-encoded image bytes.
 * @param {string} mimeType image mime type (e.g. "image/jpeg").
 */
export async function extractReceiptText(fetchImpl, settings, imageBase64, mimeType, extraInstruction) {
  const apiKey = settings.aiApiKey;
  const model = settings.aiModel || 'gpt-4o-mini';
  const baseUrl = (settings.aiBaseUrl || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');

  const messages = buildExtractionMessages(extraInstruction);
  messages[messages.length - 1].content.push({
    type: 'image_url',
    image_url: { url: `data:${mimeType};base64,${imageBase64}` },
  });

  return callChatCompletion(fetchImpl, { apiKey, model, baseUrl, messages, includeJsonMode: true });
}

/**
 * Generic chat completion for the two-stage pipeline. Sends a caller-supplied
 * messages array (which may or may not contain an image part).
 */
export async function completeChat(fetchImpl, settings, { messages, jsonMode = false, maxTokens = null }) {
  const apiKey = settings.aiApiKey;
  const model = settings.aiModel || 'gpt-4o-mini';
  const baseUrl = (settings.aiBaseUrl || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
  return callChatCompletion(fetchImpl, { apiKey, model, baseUrl, messages, includeJsonMode: jsonMode, maxTokens });
}
