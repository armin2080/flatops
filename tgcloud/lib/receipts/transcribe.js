// transcribe.js — deterministic parser for a plain-text receipt transcription.
//
// WHY: asking a model to pair each printed amount with the right product name is
// unreliable on ALDI-style receipts, where the name and the amount sit on
// different rows (a count row above the name). Repeatedly the model shifted every
// name up by one row, which produced large, hard-to-spot errors.
//
// A transcription, however, contains every amount exactly once, in order. So we
// read the amounts straight out of the text ourselves and only ask the model for
// the reading (transcription). Names are paired positionally and verified against
// the printed total. Nothing is invented and nothing is recomputed.
//
// Pure module — no `sdk`.

import { parseMoneyToCents } from '../money.js';
import { isNonChargeLine, isPfandLine } from './validate.js';
import { categorizeItem } from '../analytics/categories.js';

// Money-like token that tolerates the OCR confusions dot-matrix receipts cause:
// "0" extracted as ")" / "O" / "o", "1" as "l" / "I" / "|". The integer part may
// be missing entirely — transcriptions frequently yield ",99" instead of "0,99",
// which must still be read as a price.
const MONEY = '[0-9)Oil|]*[.,][0-9)Oil|]{1,2}';

// A trailing amount, optionally followed by "€" and the VAT-class digit.
const TRAILING_AMOUNT_RE = new RegExp(`(${MONEY})\\s*(?:€|EUR)?\\s*([0-9])?\\s*$`, 'i');

// A count/weight row: "2 x 0,99 €", "3 x ),25 €", "0,946 kg x 1,29 €/kg".
const COUNT_ROW_RE = new RegExp(
  '^\\s*(\\d+(?:[.,]\\d+)?)\\s*' +
  '(?:[a-zA-ZäöüÄÖÜß]+\\s*)?' +
  '[x×·*]\\s*' +
  `(${MONEY})?\\s*` +
  '(?:€|EUR)?\\s*' +
  '(?:/\\s*(?:kg|g|l|ml|stk|st)\\.?)?\\s*$',
  'i',
);

// Trailing numeric junk left on a name after the amount is removed.
const TRAILING_JUNK_RE = /[\s.,€)Oil|0-9-]+$/;

// A line that contains real words (at least three consecutive letters).
const HAS_WORD_RE = /[a-zA-ZäöüÄÖÜß]{3,}/;

// A line that carries a bare currency amount but names no product, e.g. "EUR 30,35".
const CURRENCY_ONLY_RE = /^(eur|chf|usd|gbp|€)$/i;

function readAmount(token) {
  return parseMoneyToCents(token);
}

function cleanName(text) {
  let s = String(text || '').trim();
  s = s.replace(TRAILING_JUNK_RE, '').trim();
  s = s.replace(/[;:,\-–]+$/, '').trim();
  return s;
}

/**
 * Parse a receipt transcription into items and adjustments.
 *
 * @param {string} text the transcription (one printed row per line).
 * @returns {{
 *   items: Array<{originalName, quantity, unitPriceCents, lineTotalCents, category}>,
 *   adjustments: Array<{kind, label, amountCents}>,
 *   printedTotalCents: number|null,
 *   warnings: string[],
 * }}
 */
export function parseTranscriptionLines(text) {
  const warnings = [];
  const lines = String(text || '').split(/\r?\n/);

  // Pass 1 — turn each line into a token: what it names (if anything) and what it
  // costs (if anything).
  const rows = [];
  let printedTotalCents = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let body = line;
    let amountCents = null;

    const m = body.match(TRAILING_AMOUNT_RE);
    if (m) {
      amountCents = readAmount(m[1]);
      if (amountCents !== null) body = body.slice(0, m.index).trim();
      else amountCents = null;
    }

    // The printed grand total is metadata, but we keep its value.
    if (amountCents !== null && /^\s*(zu\s*zahlen|summe|gesamt(betrag)?|endsumme|total)\b/i.test(body)) {
      printedTotalCents = amountCents;
      continue;
    }

    const countMatch = body.match(COUNT_ROW_RE);
    if (countMatch) {
      const qty = parseFloat(String(countMatch[1]).replace(',', '.'));
      const unit = countMatch[2] ? readAmount(countMatch[2]) : null;
      rows.push({ kind: 'count', quantity: Number.isFinite(qty) ? qty : null, unitPriceCents: unit, totalCents: amountCents });
      continue;
    }

    if (isNonChargeLine(body)) continue;

    const name = cleanName(body);
    const hasWord = HAS_WORD_RE.test(name);
    if (!hasWord) continue;
    if (CURRENCY_ONLY_RE.test(name)) continue;

    rows.push({ kind: 'item', name, totalCents: amountCents });
  }

  // Pass 2 — pair names that arrived without an amount with an adjacent count row
  // that carries one. Count rows are consumed so an amount is used at most once.
  const consumed = new Set();
  const takeAdjacentCount = (index) => {
    for (const j of [index - 1, index + 1]) {
      const c = rows[j];
      if (c && c.kind === 'count' && !consumed.has(j) && c.totalCents !== null) {
        consumed.add(j);
        return c;
      }
    }
    return null;
  };

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item' || r.totalCents !== null) continue;
    const count = takeAdjacentCount(i);
    if (!count) continue;
    r.totalCents = count.totalCents;
    r.quantity = count.quantity;
    r.unitPriceCents = count.unitPriceCents;
  }

  // Pass 2b — a deposit row often prints the PER-UNIT deposit ("PFANDWERT 0,25")
  // while the line total lives on the adjacent count row ("3 x 0,25 €  0,75 €").
  // When the item's amount equals that row's unit price, the count row holds the
  // real total. Narrowly scoped to multi-unit rows so a coincidence can't
  // rewrite a product price.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item' || r.totalCents === null || !isPfandLine(r.name)) continue;

    for (const j of [i - 1, i + 1]) {
      const c = rows[j];
      if (!c || c.kind !== 'count' || consumed.has(j)) continue;
      if (c.totalCents === null || c.quantity == null || c.quantity < 2) continue;
      if (c.unitPriceCents !== r.totalCents) continue;

      r.totalCents = c.totalCents;
      r.quantity = c.quantity;
      r.unitPriceCents = c.unitPriceCents;
      consumed.add(j);
      break;
    }
  }

  // Pass 3 — build the result. Anything still without an amount is dropped: it
  // cannot affect the total, and keeping it would only mislead the user.
  const items = [];
  const adjustments = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item') continue;

    if (r.totalCents === null || r.totalCents === 0) {
      warnings.push(`Ignored a line with no amount: "${r.name}".`);
      continue;
    }

    if (isPfandLine(r.name)) {
      const label = cleanName(r.name) || 'Pfand';
      adjustments.push({ kind: 'pfand', label, amountCents: r.totalCents });
      continue;
    }

    // A quantity may come from the paired count row, otherwise fall back to the
    // count row that shares this item's amount (the "2 x 0,99" printed above).
    let quantity = r.quantity ?? null;
    let unitPriceCents = r.unitPriceCents ?? null;
    if (quantity === null) {
      const match = rows.find((c, j) => c.kind === 'count' && j !== i
        && !consumed.has(j) && c.totalCents === r.totalCents && c.quantity);
      if (match) {
        quantity = match.quantity;
        unitPriceCents = match.unitPriceCents;
      }
    }

    items.push({
      originalName: r.name,
      quantity,
      unitPriceCents,
      lineTotalCents: r.totalCents,
      category: categorizeItem(r.name, '') || 'other',
    });
  }

  return {
    items,
    adjustments,
    printedTotalCents,
    store: detectStore(lines),
    date: detectDate(lines),
    warnings,
  };
}

/**
 * The first meaningful line of a German receipt is invariably the store name
 * ("ALDI", "REWE", "Netto Marken-Discount").
 */
function detectStore(lines) {
  for (const raw of lines) {
    const line = String(raw || '').trim();
    if (!line) continue;
    if (!HAS_WORD_RE.test(line)) continue;
    if (isNonChargeLine(line)) continue;
    if (TRAILING_AMOUNT_RE.test(line)) continue;
    if (/^\d/.test(line)) continue;
    return line.slice(0, 80);
  }
  return '';
}

/**
 * Find a DD.MM.YY(YY) date and normalise it to YYYY-MM-DD.
 */
function detectDate(lines) {
  const text = lines.join('\n');
  const m = text.match(/\b(\d{2})\.(\d{2})\.(\d{2,4})\b/);
  if (!m) return '';
  const day = m[1];
  const month = m[2];
  let year = m[3];
  if (year.length === 2) year = `20${year}`;
  return `${year}-${month}-${day}`;
}
