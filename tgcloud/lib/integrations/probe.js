// integrations/probe.js — test whether a model can actually read a receipt photo.
//
// Model catalogues change constantly and not every "big" model accepts images.
// Rather than guessing, this reads a real stored receipt once with one model and
// reports what came back.
//
// Design constraints learned the hard way:
//   - ONE provider call per invocation. The runtime has no setTimeout (see
//     runtime.js), so a hung request cannot be timed out — it holds the whole
//     invocation until the platform ends it. Doing one model per message means a
//     hang costs one message, not the entire comparison;
//   - one transcription request, not the full pipeline (which is two calls);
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
import { withTimeout } from './runtime.js';

// Intended per-request ceiling — enforced under Node/tests, a no-op on Serverless
// (no setTimeout). Kept for documentation and local testing.
const PER_MODEL_TIMEOUT_MS = 40000;

// One model per message. Since a hang cannot be bounded on this runtime, this is
// the only lever that limits exposure: a stuck model costs one message.
const MAX_MODELS = 1;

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
 * Probe the requested models, one per invocation.
 *
 * Only the first model is run: a hung provider cannot be timed out on this
 * runtime, so exposing more than one call per update risks losing the whole
 * message. Callers should tell the user to repeat the command for the rest.
 *
 * @param {string[]} models requested model ids (only the first is used).
 * @param {number} [receiptId] optional specific receipt to read.
 */
export async function probeModels(models, receiptId) {
  const list = (models || []).filter(Boolean).slice(0, MAX_MODELS);
  if (list.length === 0) return [];

  const model = list[0];
  try {
    const result = await withTimeout(probeModel(model, receiptId), PER_MODEL_TIMEOUT_MS, `model ${model}`);
    return [result];
  } catch (err) {
    return [{ model, ok: false, error: String(err && err.message || err) }];
  }
}

export { MAX_MODELS };
