// ocr.js — the receipt extraction service.
//
// PIPELINE
//   1. Read the image ONCE, as plain text.
//   2. Read the amounts out of that text deterministically
//      (`receipts/transcribe.js`) — the model never structures the receipt and
//      never does arithmetic.
//   3. Optionally translate the product names with a text-only call.
//
// Why the model is not allowed to produce money: every earlier attempt to let it
// structure the receipt reintroduced errors — line totals recomputed instead of
// copied, VAT-class digits read as quantities, charge lines dropped entirely. A
// transcription contains each printed amount exactly once, in order, so reading
// it ourselves is both more accurate and verifiable against the printed total.
//
// If the reading yields nothing usable (unreadable photo, non-receipt, gateway
// quirk) we fall back to a single-shot call so an upload never simply fails.

import { fetch } from 'sdk';

import { bytesToBase64 } from './base64.js';
import { completeChat as openaiChat } from './providers/openai.js';
import { completeChat as groqChat } from './providers/groq.js';
import { completeChat as academicChat } from './providers/academiccloud.js';
import {
  buildTranscribeMessages, buildExtractionMessages, buildTranslateMessages,
} from './prompt.js';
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

  // --- The one model call that matters: read the image as text ---------------
  const transcription = await readImage(chat, settings, imageBase64, mime);

  // --- Read the amounts OUT OF THAT TEXT ------------------------------------
  // This is the only source of money. The model never structures the receipt and
  // never does arithmetic, because every attempt to let it do so reintroduced
  // errors: recomputed line totals, VAT classes as quantities, dropped lines.
  let best = null;
  if (transcription) {
    best = deterministicResult(transcription);
  }

  if (!best || best.items.length === 0) {
    // The reading produced nothing usable (unreadable photo, non-receipt, or a
    // gateway quirk). Fall back to a single-shot call so uploads never just fail.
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

  // Optional English translations. A text-only call on the product NAMES: it can
  // never change an amount, and a failure only leaves the names in German.
  try {
    const translations = await requestTranslations(chat, settings, best.items.map((i) => i.originalName));
    for (const it of best.items) {
      const en = translations.get(it.originalName.trim().toLowerCase());
      if (en) it.englishName = en;
    }
  } catch (err) {
    console.warn('translation pass failed', err && err.message ? err.message : err);
  }

  const off = signedDiscrepancy(best);
  if (off !== 0) {
    best.warnings = [
      ...(best.warnings || []),
      `The lines are ${fmt(off)} away from the printed total; check for a missing or misread line.`,
    ];
  }

  return { ...best, transcription };
}

/**
 * Ask for English translations of the given product names. Text-only, so it
 * cannot influence any amount.
 */
async function requestTranslations(chat, settings, names) {
  const out = new Map();
  if (!names || names.length === 0) return out;

  const raw = await chat(fetch, settings, {
    messages: buildTranslateMessages(names),
    maxTokens: 1024,
  });
  const parsed = parseModelOutput(raw);
  const map = parsed && (parsed.translations || parsed);
  if (!map || typeof map !== 'object') return out;

  for (const [de, en] of Object.entries(map)) {
    if (typeof en === 'string' && en.trim()) {
      out.set(String(de).trim().toLowerCase(), en.trim());
    }
  }
  return out;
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

function fmt(cents) {
  const v = Math.round(cents || 0);
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')} €`;
}
