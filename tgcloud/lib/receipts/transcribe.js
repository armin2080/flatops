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

  // The store name and the address are leading rows with no amount. Everything
  // before the first row that carries an amount (or a count row) is a header and
  // is dropped silently — it must never be handed a product's price.
  let headerEnd = 0;
  while (headerEnd < rows.length
    && rows[headerEnd].kind === 'item'
    && rows[headerEnd].totalCents === null) {
    headerEnd += 1;
  }

  const items = [];
  const adjustments = [];

  const pushLine = (name, totalCents, quantity, unitPriceCents, flags = {}) => {
    if (isPfandLine(name)) {
      adjustments.push({ kind: 'pfand', label: cleanName(name) || 'Pfand', amountCents: totalCents });
      return;
    }
    items.push({
      originalName: name,
      quantity: quantity ?? null,
      unitPriceCents: unitPriceCents ?? null,
      lineTotalCents: totalCents,
      category: categorizeItem(name, '') || 'other',
      uncertain: Boolean(flags.uncertain),
      unmatched: Boolean(flags.unmatched),
    });
  };

  // Pass 2 — deposits. A deposit row often prints the PER-UNIT deposit
  // ("PFANDWERT 0,25") while the line total lives on the adjacent count row
  // ("3 x 0,25 €  0,75 €"). Only adopt the count row when its unit price equals
  // the deposit's amount, so a coincidence cannot rewrite a real price.
  const consumed = new Set();
  for (let i = headerEnd; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item' || r.totalCents === null || !isPfandLine(r.name)) continue;
    for (const j of [i - 1, i + 1]) {
      const c = rows[j];
      if (!c || c.kind !== 'count' || consumed.has(j) || !c.totalCents) continue;
      if (c.quantity == null || c.quantity < 2) continue;
      if (c.unitPriceCents !== r.totalCents) continue;
      r.totalCents = c.totalCents;
      consumed.add(j);
      break;
    }
  }

  // Emit the deposits resolved in pass 2. They are money on the receipt, and
  // positional pairing deliberately excludes them so the product lists stay
  // aligned.
  for (let i = headerEnd; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item' || !r.totalCents || !isPfandLine(r.name)) continue;
    pushLine(r.name, r.totalCents);
  }

  // Pass 3 — pair NAMES with AMOUNTS positionally.
  //
  // Both are printed in row order, so the nth product name belongs with the nth
  // amount. This is robust where pairing by adjacency is not: a vision model
  // frequently shifts every name up by one row, and then "the amount on this
  // row" belongs to the product on the row above.
  //
  // A count row's amount is dropped when the following name row repeats the same
  // amount — that is one price printed twice, not two charges.
  const names = [];
  for (let i = headerEnd; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'item') continue;
    if (!r.name || isNonChargeLine(r.name)) continue;
    // Deposits are adjustments, not products: excluding them keeps the name and
    // amount lists aligned so positional pairing is valid.
    if (isPfandLine(r.name)) continue;
    names.push(r);
  }

  const amounts = [];
  for (let i = headerEnd; i < rows.length; i++) {
    const r = rows[i];
    if (consumed.has(i)) continue;

    if (r.kind === 'count') {
      if (!r.totalCents) continue;
      const next = rows[i + 1];
      const repeatedNextRow = next && next.kind === 'item' && next.totalCents === r.totalCents;
      if (repeatedNextRow) {
        consumed.add(i);
        continue;
      }
      amounts.push({ cents: r.totalCents, count: r });
      continue;
    }

    // Skip deposits: their money is handled as an adjustment, never as a product.
    if (isPfandLine(r.name)) continue;
    if (!r.totalCents) continue;
    amounts.push({ cents: r.totalCents, count: null });
  }

  // Positional pairing is only meaningful when the two lists line up. If the
  // reading is too damaged for that, fall back to emitting every remaining amount
  // as an "Unmatched line" — money is never dropped either way.
  if (names.length === amounts.length && names.length > 0) {
    for (let i = 0; i < names.length; i++) {
      const nameRow = names[i];
      const amount = amounts[i];
      pushLine(
        nameRow.name,
        amount.cents,
        amount.count ? amount.count.quantity : nameRow.quantity,
        amount.count ? amount.count.unitPriceCents : nameRow.unitPriceCents,
      );
    }
  } else {
    for (const nameRow of names) {
      if (!nameRow.totalCents) {
        warnings.push(`Ignored a line with no amount: "${nameRow.name}".`);
        continue;
      }
      pushLine(nameRow.name, nameRow.totalCents, nameRow.quantity, nameRow.unitPriceCents);
    }
    for (const amount of amounts) {
      // Named rows were emitted above with their own amount, so only amounts that
      // came from a count row still need surfacing. Their own money must never be
      // dropped just because pairing failed.
      if (!amount.count) continue;
      const label = describeCountRow({ totalCents: amount.cents });
      warnings.push(
        `A printed amount (${amount.cents} cents) could not be matched to a product name — added as "${label}", please rename it.`,
      );
      pushLine(label, amount.cents, null, null, { unmatched: true, uncertain: true });
    }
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
