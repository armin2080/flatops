// ocr.js — the receipt extraction service.
//
// PIPELINE (two-stage, with a reconciliation repair pass):
//   1. Vision pass : transcribe the receipt as plain text, exactly as printed.
//   2. Text pass   : convert the transcription into the structured JSON schema.
//   3. Repair pass : if the resulting line totals don't match the printed grand
//                    total, re-ask with the exact discrepancy and keep whichever
//                    attempt reconciles (or is closest).
//
// Why two stages: a single "read the image and do the arithmetic" call forces one
// model to transcribe AND parse AND reconcile at once, which is where the
// expensive mistakes come from (quantity lines attached to the wrong product,
// VAT classes read as quantities, line totals recalculated instead of copied).
// Reading is a simple task; parsing text is reliable; and the repair pass turns a
// silent wrong total into a second attempt.

import { fetch } from 'sdk';

import { bytesToBase64 } from './base64.js';
import { completeChat as openaiChat } from './providers/openai.js';
import { completeChat as groqChat } from './providers/groq.js';
import { completeChat as academicChat } from './providers/academiccloud.js';
import { buildTranscribeMessages, buildParseMessages, buildExtractionMessages } from './prompt.js';
import { parseModelOutput } from '../receipts/parse.js';
import { normalizeExtraction, trimRedundantDeposit } from '../receipts/validate.js';
import { parseTranscriptionLines } from '../receipts/transcribe.js';
import { discrepancyCents } from '../receipts/reconcile.js';
import { toCandidate, bestCandidate, isReconciled } from '../receipts/candidates.js';

const CHAT = {
  openai: openaiChat,
  openai_compatible: openaiChat,
  groq: groqChat,
  academiccloud: academicChat,
};

function chatFor(settings) {
  const name = (settings.aiProvider || 'openai').toLowerCase();
  const fn = CHAT[name];
  if (!fn) {
    throw new Error(`Unknown AI provider "${name}". Supported: ${Object.keys(CHAT).join(', ')}.`);
  }
  return fn;
}

function signedDiscrepancy(result) {
  return discrepancyCents(result.totalCents, result.items, result.adjustments);
}

/**
 * Stage 1 — transcribe the receipt image to plain text. An optional `hint` is
 * appended when re-reading after a failed reconciliation.
 */
async function transcribe(chat, settings, imageBase64, mimeType, hint) {
  const text = await chat(fetch, settings, {
    messages: buildTranscribeMessages(imageBase64, mimeType, hint),
    maxTokens: 4096,
  });
  return String(text || '').trim();
}

/**
 * Stage 2a — deterministic parse of the transcription.
 *
 * Every amount on a receipt appears exactly once in the transcription, so we read
 * them out ourselves and pair names positionally. This is immune to the
 * name/amount row-shift that models make on ALDI-style receipts.
 */
function deterministicResult(transcription) {
  const parsed = parseTranscriptionLines(transcription);
  if (!parsed.printedTotalCents || parsed.items.length === 0) return null;

  const itemLines = parsed.items.map((i) => ({
    originalName: i.originalName,
    englishName: '',
    quantity: i.quantity ?? null,
    unit: '',
    unitPriceCents: i.unitPriceCents ?? null,
    lineTotalCents: i.lineTotalCents,
    category: i.category,
    // A line whose amount could not be matched to a product name is real money
    // but an unreliable label, so flag it for review in the Mini App.
    confidence: i.uncertain || i.unmatched ? 0.3 : 0.8,
    isUncertain: Boolean(i.uncertain || i.unmatched),
    isUnmatched: Boolean(i.unmatched),
  }));

  let adjustments = parsed.adjustments;
  const trimmed = trimRedundantDeposit(itemLines, adjustments, parsed.printedTotalCents);
  if (trimmed.removed) {
    adjustments = trimmed.adjustments;
    parsed.warnings.push(
      `Removed a deposit counted twice (${trimmed.removed.amountCents} cents) so the receipt matches its printed total.`,
    );
  }

  return {
    ok: true,
    store: parsed.store || '',
    date: parsed.date || '',
    currency: 'EUR',
    totalCents: parsed.printedTotalCents,
    items: itemLines,
    adjustments,
    warnings: parsed.warnings,
  };
}

/**
 * Stage 2b — model parse of the transcription (fallback, and source of the store
 * name, date and English translations).
 */
async function parseTranscription(chat, settings, transcription, extra) {
  const raw = await chat(fetch, settings, {
    messages: buildParseMessages(transcription, extra),
    maxTokens: 4096,
  });
  return normalizeExtraction(parseModelOutput(raw));
}

/**
 * Run the full extraction pipeline.
 *
 * @param {object} settings provider configuration (aiProvider, aiApiKey, aiModel, aiBaseUrl).
 * @param {Uint8Array} imageBytes raw image bytes.
 * @param {string} mimeType image mime type.
 * @returns normalised extraction result (see validate.js) plus `transcription`.
 */
export async function extractReceipt(settings, imageBytes, mimeType) {
  const chat = chatFor(settings);
  const mime = mimeType || 'image/jpeg';
  const imageBase64 = bytesToBase64(imageBytes);

  const candidates = [];
  const addCandidate = (result, source) => {
    const c = toCandidate(result, source);
    if (c) candidates.push(c);
  };

  // --- Attempt 1: read the image, then parse the text deterministically ------
  let transcription = await readImage(chat, settings, imageBase64, mime);
  if (transcription) {
    addCandidate(deterministicResult(transcription), 'deterministic');
  }

  // If the deterministic parse already reconciles exactly, we are done: the
  // money came straight out of the printed text, so there is nothing to guess.
  if (!candidates.some(isReconciled)) {
    // --- Attempt 2: let the model structure the same transcription -----------
    if (transcription) {
      const model = await parseSafely(chat, settings, transcription);
      addCandidate(model, 'model');
    }

    // --- Attempt 3: re-READ the image with the discrepancy as a hint ---------
    // A dropped or misread line cannot be recovered from the text, so this is the
    // only repair that can help. Bounded to one extra reading to keep latency sane.
    const bestSoFar = bestCandidate(candidates);
    const off = bestSoFar ? bestSoFar.off : null;
    if (off !== 0) {
      const hint = off == null
        ? 'Read the receipt again very carefully, one printed row per line. Do not skip any row.'
        : `Your previous reading did not add up to the printed total. Re-read the receipt very carefully and reproduce EVERY printed row, including short rows in the middle of the receipt. Do not merge a product name with a quantity or price row.`;
      const reread = await readImage(chat, settings, imageBase64, mime, hint);
      if (reread) {
        addCandidate(deterministicResult(reread), 'deterministic-reread');
        // Only re-parse with the model if we have no model candidate at all
        // (i.e. the first parse failed). This keeps the worst case at three model
        // calls, which fits comfortably inside the invocation time limit.
        if (!candidates.some((c) => c.source.startsWith('model'))) {
          const model2 = await parseSafely(chat, settings, reread);
          addCandidate(model2, 'model-reread');
        }
        // Keep the reading that produced the best candidate for the transcript.
        const better = bestCandidate(candidates);
        if (better && better.source.endsWith('reread')) transcription = reread;
      }
    }
  }

  const winner = bestCandidate(candidates);
  if (!winner) {
    // Last resort: single-shot image -> JSON, so a provider quirk cannot break
    // uploads entirely.
    const rawText = await chat(fetch, settings, {
      messages: (() => {
        const messages = buildExtractionMessages();
        messages[messages.length - 1].content.push({
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${imageBase64}` },
        });
        return messages;
      })(),
      jsonMode: false,
      maxTokens: 4096,
    });
    const result = normalizeExtraction(parseModelOutput(rawText));
    if (!result.ok) throw new Error(result.errors?.[0] || 'Receipt extraction failed.');
    return { ...result, transcription: transcription || '' };
  }

  let best = winner.result;

  // Borrow store/date/translations from any successful model parse without
  // touching the money.
  const meta = candidates.find((c) => c.source.startsWith('model'));
  if (meta) {
    if (!best.store) best.store = meta.result.store || '';
    if (!best.date) best.date = meta.result.date || '';
    const translations = new Map(
      meta.result.items.map((i) => [i.originalName.trim().toLowerCase(), i.englishName]),
    );
    for (const it of best.items) {
      if (!it.englishName) {
        const en = translations.get(it.originalName.trim().toLowerCase());
        if (en) it.englishName = en;
      }
    }
  }

  if (winner.off !== 0) {
    best.warnings = [
      ...(best.warnings || []),
      `The lines are ${fmt(winner.off)} away from the printed total; check for a missing or misread line.`,
    ];
  }

  return { ...best, transcription };
}

/**
 * Read the receipt image into plain text. Returns '' when the provider produced
 * nothing usable (the caller then falls back to a single-shot extraction).
 */
async function readImage(chat, settings, imageBase64, mimeType, hint) {
  try {
    const text = await transcribe(chat, settings, imageBase64, mimeType, hint);
    return text && text.length >= 20 ? text : '';
  } catch (err) {
    console.warn('transcription failed', err && err.message ? err.message : err);
    return '';
  }
}

async function parseSafely(chat, settings, transcription) {
  try {
    return await parseTranscription(chat, settings, transcription);
  } catch (err) {
    console.warn('model parse failed', err && err.message ? err.message : err);
    return null;
  }
}


function fmt(cents) {
  const v = Math.round(cents || 0);
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')} €`;
}
