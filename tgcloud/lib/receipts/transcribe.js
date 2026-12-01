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
  const takeAdjacentCount = (index, need) => {
    for (const j of [index - 1, index + 1]) {
      const c = rows[j];
      if (!c || c.kind !== 'count' || consumed.has(j) || c.totalCents === null) continue;
      if (need && !need(c)) continue;
      consumed.add(j);
      return c;
    }
    return null;
  };

  // The store name and the address are the first couple of lines. They never
  // carry an amount, and they must never be given one: pairing them with a
  // count row would steal a real product's price.
  const headerEnd = Math.min(2, rows.length);

  // Pass 2a — an item that already carries an amount may still be showing the
  // PER-UNIT price, with the line total on the adjacent count row. That is how
  // ALDI prints deposits: "3 x 0,25 €  0,75 €" above "PFANDWERT 0,25".
  // Only replace when the item's amount equals that row's unit price, so a
  // coincidence can never rewrite a real product price.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item' || r.totalCents === null) continue;
    const count = takeAdjacentCount(i, (c) =>
      c.quantity != null && c.quantity >= 2 && c.unitPriceCents === r.totalCents);
    if (!count) continue;
    r.totalCents = count.totalCents;
    r.quantity = count.quantity;
    r.unitPriceCents = count.unitPriceCents;
  }

  // Pass 2b — an item with no amount of its own takes one from an adjacent
  // unconsumed count row.
  for (let i = headerEnd; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item' || r.totalCents !== null) continue;
    const count = takeAdjacentCount(i);
    if (!count) continue;
    r.totalCents = count.totalCents;
    r.quantity = count.quantity;
    r.unitPriceCents = count.unitPriceCents;
  }

  // Pass 3 — build the result.
  const items = [];
  const adjustments = [];

  const pushLine = (name, totalCents, quantity, unitPriceCents, flags = {}) => {
    if (isPfandLine(name)) {
      adjustments.push({ kind: 'pfand', label: cleanName(name) || 'Pfand', amountCents: totalCents });
      return;
    }
    let qty = quantity ?? null;
    let unit = unitPriceCents ?? null;
    if (qty === null) {
      const match = rows.find((c, j) => c.kind === 'count' && !consumed.has(j)
        && c.totalCents === totalCents && c.quantity);
      if (match) {
        qty = match.quantity;
        unit = match.unitPriceCents;
        consumed.add(rows.indexOf(match));
      }
    }
    items.push({
      originalName: name,
      quantity: qty,
      unitPriceCents: unit,
      lineTotalCents: totalCents,
      category: categorizeItem(name, '') || 'other',
      uncertain: Boolean(flags.uncertain),
      unmatched: Boolean(flags.unmatched),
    });
  };

  // Silencing the header and the small print keeps the warning list for real
  // problems.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item') continue;

    if (r.totalCents === null || r.totalCents === 0) {
      const decorative = i < headerEnd || isNonChargeLine(r.name);
      if (!decorative) {
        warnings.push(`Ignored a line with no amount: "${r.name}".`);
      }
      continue;
    }
    pushLine(r.name, r.totalCents, r.quantity, r.unitPriceCents);
  }

  // Pass 4 — AMOUNT CONSERVATION. A count/quantity row whose amount no item
  // claimed is still printed money on the receipt: dropping it silently is what
  // made totals wrong.
  //
  // But first rule out a redundancy: when the adjacent product already carries
  // exactly this amount, the receipt simply repeated the price on both rows and
  // emitting it again would double-count.
  for (let j = 0; j < rows.length; j++) {
    const c = rows[j];
    if (c.kind !== 'count' || consumed.has(j) || !c.totalCents) continue;

    const prev = rows[j - 1];
    const next = rows[j + 1];
    const redundant = [prev, next].some((n) =>
      n && n.kind === 'item' && n.totalCents === c.totalCents);

    if (redundant) {
      consumed.add(j);
      continue;
    }

    const label = describeCountRow(c);
    warnings.push(
      `A printed amount (${c.totalCents} cents) could not be matched to a product name — added as "${label}", please rename it.`,
    );
    pushLine(label, c.totalCents, c.quantity, c.unitPriceCents, { unmatched: true, uncertain: true });
    consumed.add(j);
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
 * A readable placeholder for a printed amount that could not be paired with a
 * product name.
 *
 * The label must show the amount that is actually being added. Naming it after
 * qty × unit price produces a self-contradictory label when the transcription
 * misread one of them (e.g. a line worth 2,58 labelled "2 x 0.29"), which makes
 * the receipt impossible to reason about.
 */
function describeCountRow(countRow) {
  const cents = countRow.totalCents;
  if (Number.isFinite(cents) && cents > 0) {
    return `Unmatched line (${(cents / 100).toFixed(2)})`;
  }
  return 'Unmatched line';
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
