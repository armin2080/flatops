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
 * Stage 1 — transcribe the receipt image to plain text.
 */
async function transcribe(chat, settings, imageBase64, mimeType) {
  const text = await chat(fetch, settings, {
    messages: buildTranscribeMessages(imageBase64, mimeType),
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
    confidence: 0.8,
    isUncertain: false,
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

  let transcription = '';
  try {
    transcription = await transcribe(chat, settings, imageBase64, mime);
  } catch (err) {
    console.warn('transcription failed, falling back to single-shot extraction', err && err.message ? err.message : err);
  }

  // If transcription produced nothing usable, fall back to a single-shot
  // image -> JSON call through the same provider, so a provider quirk doesn't
  // break uploads entirely.
  if (!transcription || transcription.length < 20) {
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
    return { ...result, transcription: '' };
  }

  // Prefer the deterministic parse: it cannot shift a name onto the wrong amount.
  const deterministic = deterministicResult(transcription);

  let best = null;
  if (deterministic && discrepancyCents(deterministic.totalCents, deterministic.items, deterministic.adjustments) === 0) {
    best = deterministic;
  }

  // Model parse: also supplies the store name, the date and English translations,
  // and is the fallback when the deterministic parse does not reconcile.
  let model = null;
  try {
    model = await parseTranscription(chat, settings, transcription);
  } catch (err) {
    console.warn('model parse failed', err && err.message ? err.message : err);
  }

  if (!best) {
    if (model && model.ok) best = model;
    else if (deterministic) best = deterministic;
    else throw new Error((model && model.errors?.[0]) || 'Receipt extraction failed.');
  }

  // If the deterministic parse reconciled, borrow the interesting metadata from
  // the model result (store, date, translations) without touching the money.
  if (best === deterministic && model && model.ok) {
    best.store = model.store || '';
    best.date = model.date || '';
    const translations = new Map(
      model.items.map((i) => [i.originalName.trim().toLowerCase(), i.englishName]),
    );
    for (const it of best.items) {
      const en = translations.get(it.originalName.trim().toLowerCase());
      if (en) it.englishName = en;
    }
  }

  // Repair pass: a non-zero discrepancy means a line was misread. Ask the model
  // again with the exact numbers; keep whichever attempt is closest.
  const diff = signedDiscrepancy(best);
  if (diff !== 0) {
    const hint = [
      `The line items must add up to the printed grand total of ${fmt(best.totalCents)}.`,
      `Your previous attempt added up to ${fmt(best.totalCents - diff)} (off by ${fmt(diff)}).`,
      'Re-check every product row: copy each printed line total verbatim, do not multiply quantities,',
      'do not treat the trailing VAT-class digit as a quantity, do not add quantity lines as separate items,',
      'and keep every Pfand line exactly once (equal amounts are separate deposits).',
    ].join(' ');
    try {
      const second = await parseTranscription(chat, settings, transcription, hint);
      if (second.ok && Math.abs(signedDiscrepancy(second)) < Math.abs(diff)) {
        best = second;
      }
    } catch (err) {
      console.warn('repair pass failed', err && err.message ? err.message : err);
    }
  }

  return { ...best, transcription };
}

function fmt(cents) {
  const v = Math.round(cents || 0);
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')} €`;
}
