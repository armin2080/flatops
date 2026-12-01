// integrations/probe.js — test whether a model can actually read a receipt photo.
//
// Model catalogues change constantly and not every "big" model accepts images.
// Rather than guessing, this makes ONE bounded request per model against a real
// stored receipt and reports what came back.
//
// Design constraints learned the hard way:
//   - one provider call per model, not the full pipeline (which is two calls), so
//     N models cost N calls rather than 2N;
//   - every call is bounded, and the whole run has a budget, because a hanging
//     model used to stall the bot indefinitely;
//   - a model that cannot read the image fails fast and clearly instead of being
//     retried.

import { api, db, fetch } from 'sdk';
import { desc, isNotNull } from 'sdk/db';

import { receipts } from '../../schema.js';
import { bytesToBase64 } from './base64.js';
import { completeChat } from './providers/openai.js';
import { completeChat as academicChat } from './providers/academiccloud.js';
import { completeChat as groqChat } from './providers/groq.js';
import { buildTranscribeMessages } from './prompt.js';
import { parseTranscriptionLines } from '../receipts/transcribe.js';
import { loadSettings } from '../security/config.js';
import { withTimeout } from './timeout.js';

// Hard ceiling for a single probe, and for the whole run. Together these keep a
// multi-model comparison inside one invocation's time budget.
const PER_MODEL_TIMEOUT_MS = 40000;
const TOTAL_BUDGET_MS = 100000;
const MAX_MODELS = 3;

const CHATTERS = {
  openai: completeChat,
  openai_compatible: completeChat,
  academiccloud: academicChat,
  groq: groqChat,
};

/**
 * The most recent receipt that still has an image reference.
 */
async function latestReceiptWithImage(receiptId) {
  const rows = await db.select().from(receipts)
    .where(isNotNull(receipts.fileId))
    .orderBy(desc(receipts.id))
    .limit(50)
    .all();
  if (receiptId) {
    return rows.find((r) => r.id === Number(receiptId)) || null;
  }
  return rows[0] || null;
}

/**
 * Probe one model with a single transcription request.
 *
 * Never throws: everything is reported in the returned object, so one failing
 * model cannot abort the comparison.
 */
export async function probeModel(model, receiptId) {
  const out = { model, ok: false };
  try {
    const receipt = await latestReceiptWithImage(receiptId);
    if (!receipt || !receipt.fileId) {
      return { ...out, error: 'No receipt with a stored image. Upload one first.' };
    }
    out.receiptId = receipt.id;

    const settings = await loadSettings();
    const bytes = await api.getFileContent(receipt.fileId);
    if (!bytes || bytes.length === 0) return { ...out, error: 'Could not download the image.' };

    const chat = CHATTERS[(settings.aiProvider || 'openai').toLowerCase()] || completeChat;
    const started = Date.now();

    const text = await withTimeout(
      chat(fetch, { ...settings, aiModel: model }, {
        messages: buildTranscribeMessages(bytesToBase64(bytes), receipt.mimeType || 'image/jpeg'),
        maxTokens: 4096,
      }),
      PER_MODEL_TIMEOUT_MS,
      `model ${model}`,
    );
    const elapsedMs = Date.now() - started;

    const transcription = String(text || '');
    // The decisive signals: did it produce print-like text, and could the parser
    // find products and a grand total in it?
    const parsed = parseTranscriptionLines(transcription);
    const readable = parsed.items.length > 0 && parsed.printedTotalCents != null;

    if (!readable) {
      return {
        ...out,
        elapsedMs,
        error: transcription.trim()
          ? 'Answered, but the reply was not a readable receipt — it probably cannot see the image.'
          : 'Empty reply — it probably cannot see the image.',
        sample: transcription.trim().slice(0, 120) || null,
      };
    }

    return {
      ...out,
      ok: true,
      elapsedMs,
      lines: transcription.split('\n').length,
      transcribedTotalCents: parsed.printedTotalCents,
      itemCount: parsed.items.length,
      sample: parsed.items.slice(0, 3).map((i) => i.originalName),
    };
  } catch (err) {
    return { ...out, error: String(err && err.message || err) };
  }
}

/**
 * Probe several models in sequence, respecting the total time budget.
 *
 * @param {string[]} models requested model ids (capped to MAX_MODELS).
 * @param {number} [receiptId] optional specific receipt to read.
 */
export async function probeModels(models, receiptId) {
  const list = (models || []).filter(Boolean).slice(0, MAX_MODELS);
  const results = [];
  const startedAt = Date.now();

  for (const model of list) {
    const spent = Date.now() - startedAt;
    if (spent >= TOTAL_BUDGET_MS) {
      results.push({
        model,
        ok: false,
        error: 'Skipped — the time budget for one message was already used up.',
      });
      continue;
    }

    // Give this model whatever is left of the budget, never more than its cap.
    const remaining = Math.min(PER_MODEL_TIMEOUT_MS, TOTAL_BUDGET_MS - spent);
    results.push(await withTimeout(
      probeModel(model, receiptId),
      remaining,
      `model ${model}`,
    ).catch((err) => ({ model, ok: false, error: String(err && err.message || err) })));
  }

  return results;
}

export { MAX_MODELS };
