// validate.js — structural validation and normalisation of AI extraction.
//
// The provider returns arbitrary text; we never trust it. This module turns the
// parsed JSON into a strictly normalised, cents-based structure, preserving the
// original German product name, keeping a separate English translation, marking
// uncertain fields for human review, and separating unit price from line total.

import { parseMoneyToCents, normalizeCurrency } from '../money.js';
import { normalizeCategory, categorizeItem } from '../analytics/categories.js';

const KNOWN_UNITS = new Set([
  'kg', 'g', 'l', 'ml', 'cl', 'stück', 'stk', 'st', 'pcs', 'pack', 'x', 'flasche',
  'dose', 'kasten', 'bund', 'beutel', 'glas', 'tube', 'rolle', 'paar', 'päckchen',
]);

const KIND_WORDS = {
  pfand: ['pfand', 'deposit', 'flaschenpfand', 'leergut', 'einweg'],
  discount: ['discount', 'rabatt', 'reduction', 'ermäßigung', 'abzug', 'bonus', 'coupon', 'gutschein'],
  refund: ['refund', 'rückerstattung', 'erstattung', 'retoure', 'gutschrift'],
};

function normalizeConfidence(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(1, value));
}

function normalizeQuantity(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const s = String(value).trim().replace(',', '.');
  if (s === '') return null;
  // "2 x 1,5 l" style: take the first number that looks like a quantity.
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = parseFloat(m[0]);
  return Number.isFinite(n) ? n : null;
}

function normalizeUnit(value) {
  if (typeof value !== 'string') return '';
  const u = value.trim().toLowerCase();
  if (!u) return '';
  // Normalise common abbreviations.
  if (u === 'st' || u === 'stk' || u === 'pcs' || u === 'stück') return 'Stück';
  return u;
}

// Numeric token that tolerates the OCR confusions dot-matrix receipts produce:
// "0" is regularly extracted as ")" and sometimes "O"/"o", "1" as "l"/"I"/"|".
// Applied ONLY to numeric groups — never to product names, where those letters
// are legitimate.
const PRICE_TOKEN = '[.,]?[0-9)Oil|]+(?:[.,][0-9)Oil|]+)?';

// German receipts print a product name on one row and its quantity/weight on an
// adjacent row: "2 x 0,99 €", "2x 1,79", "0,946 kg x 1,29 €/kg", "2 Stk x 0,89".
// A model may emit that row as a separate "item". Detect it so it is never
// confused with a real product.
const QUANTITY_CONTINUATION_RE = new RegExp(
  '^\\s*(\\d+(?:[.,]\\d+)?)\\s*' +           // amount: 2 or 0,946
  '(?:[a-zA-ZäöüÄÖÜß]+\\s*)?' +              // optional unit word: kg / g / l / Stk
  '[x×·*]\\s*' +                             // the multiplier sign
  `(${PRICE_TOKEN})?\\s*` +                  // optional unit price
  '(?:€|EUR)?\\s*' +                         // optional currency
  '(?:/\\s*(?:kg|g|l|ml|stk|st)\\.?)?\\s*$', // optional "/kg"
  'i',
);

function parseQuantityContinuation(name) {
  if (typeof name !== 'string') return null;
  const m = name.trim().match(QUANTITY_CONTINUATION_RE);
  if (!m) return null;
  const quantity = parseFloat(String(m[1]).replace(',', '.'));
  if (!Number.isFinite(quantity)) return null;
  const unitPriceCents = m[2] ? parseMoneyToCents(m[2]) : null;
  return { quantity, unitPriceCents };
}

/**
 * Handle "count continuation" lines — quantity/weight rows such as "2 x 0,99 €"
 * or "0,946 kg x 1,29 €/kg".
 *
 * These lines are INFORMATIONAL: the product row's own printed total already
 * includes them. Merging them blindly is dangerous because German receipts put
 * them either ABOVE or BELOW the product they belong to (ALDI prints them above),
 * so a naive "attach to the previous item" corrupts a correct line total — this
 * was a real source of large errors.
 *
 * Safe rule: attach the count line to a neighbour only when the arithmetic
 * matches that neighbour's printed total (quantity × unit price == total). If no
 * neighbour matches, drop the line — dropping never changes the total.
 */
function mergeQuantityContinuations(items, warnings) {
  const out = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const cont = parseQuantityContinuation(it.originalName);

    if (!cont) {
      out.push(it);
      continue;
    }

    const prev = out[out.length - 1];
    const next = items[i + 1];

    // Rank a candidate neighbour: 3 = has no total and needs the data,
    // 2 = the arithmetic agrees with its printed total, 1 = quantity only (no
    // monetary effect), -1 = contradicts it.
    const score = (cand) => {
      if (!cand) return -1;
      if (cand.lineTotalCents === 0) return 3;
      if (cont.unitPriceCents != null) {
        const expected = Math.round(cont.quantity * cont.unitPriceCents);
        return Math.abs(expected - cand.lineTotalCents) <= 1 ? 2 : -1;
      }
      return 1;
    };

    const prevScore = score(prev);
    const nextScore = score(next);
    const target = prevScore >= nextScore && prevScore > 0 ? prev : nextScore > 0 ? next : null;

    if (target) {
      if (target.quantity == null) target.quantity = cont.quantity;
      if (target.unitPriceCents == null && cont.unitPriceCents != null) {
        target.unitPriceCents = cont.unitPriceCents;
      }
      if (target.lineTotalCents === 0) {
        if (cont.unitPriceCents != null) {
          target.lineTotalCents = Math.round(cont.quantity * cont.unitPriceCents);
        } else if (it.lineTotalCents > 0) {
          target.lineTotalCents = it.lineTotalCents;
        }
      }
      warnings.push(`Attached a count line ("${it.originalName.trim()}") to "${target.originalName}".`);
    } else {
      warnings.push(`Ignored a quantity line ("${it.originalName.trim()}") — it is already included in a product total.`);
    }
    // The count line itself is never a product.
  }

  return out;
}

// A count row glued onto the end of a product name, e.g.
// "ZWIEBELN ROT 2 x 0,29 €". The numeric group tolerates OCR digit noise.
const EMBEDDED_COUNT_RE = new RegExp(
  '^(.*?)\\s+' +
  '(\\d+(?:[.,]\\d+)?)\\s*' +
  '(?:[a-zA-ZäöüÄÖÜß]+\\s*)?' +
  '[x×·*]\\s*' +
  `(${PRICE_TOKEN})\\s*` +
  '(?:€|EUR)?\\s*$',
  'i',
);

/**
 * Split a product name that has a count row glued onto its end, but only when
 * the arithmetic agrees with the printed total (so a product genuinely named
 * with numbers is left alone).
 */
function splitEmbeddedCount(items, warnings) {
  for (const it of items) {
    if (typeof it.originalName !== 'string') continue;
    const m = it.originalName.match(EMBEDDED_COUNT_RE);
    if (!m) continue;

    const name = m[1].trim();
    const qty = parseFloat(String(m[2]).replace(',', '.'));
    const price = parseMoneyToCents(m[3]);
    if (!name || !Number.isFinite(qty) || price == null) continue;
    if (Math.abs(Math.round(qty * price) - it.lineTotalCents) > 1) continue;

    it.originalName = name;
    it.quantity = qty;
    it.unitPriceCents = price;
    warnings.push(`Separated a count from the product name: "${name}" ×${qty}.`);
  }
  return items;
}

// Product names that still carry the printed price/quantity columns, e.g.
// "KARTOFFELCHIPS GESALZE 1,98 € 1" or "BANANEN 1,22". Strip those columns so the
// name is a name. The trailing single digit is the VAT class.
const TRAILING_COLUMNS_RE = /^(.*?)\s+\d+[.,]\d{2}\s*€?\s*[12]?$/;

function stripTrailingColumns(items) {
  for (const it of items) {
    if (typeof it.originalName !== 'string') continue;
    const m = it.originalName.match(TRAILING_COLUMNS_RE);
    if (m && m[1] && m[1].trim().length >= 2) {
      it.originalName = m[1].trim();
    }
  }
  return items;
}

/**
 * Keep quantity/unit price internally consistent with the printed total. Only
 * affects display metadata — never the money, because lineTotalCents is always
 * copied verbatim.
 */
function alignUnitPriceWithTotal(items) {
  for (const it of items) {
    if (it.quantity == null || it.quantity <= 0) continue;
    if (!Number.isInteger(it.quantity)) continue; // weighed goods: leave as printed
    if (it.unitPriceCents == null) continue;
    const expected = Math.round(it.quantity * it.unitPriceCents);
    if (Math.abs(expected - it.lineTotalCents) > 2) {
      it.unitPriceCents = Math.round(it.lineTotalCents / it.quantity);
    }
  }
  return items;
}

/**
 * Guard against a quantity that contradicts the printed total: if an item claims
 * a multiplier but its total equals the unit price, the "quantity" was almost
 * certainly the trailing VAT-class digit. Reset it to 1.
 */
function fixQuantityAgainstTotal(items, warnings) {
  for (const it of items) {
    if (
      it.quantity != null && it.quantity > 1 &&
      it.unitPriceCents != null && it.unitPriceCents > 0 &&
      it.lineTotalCents === it.unitPriceCents
    ) {
      warnings.push(`"${it.originalName}": reset quantity to 1 (total equals the unit price).`);
      it.quantity = 1;
    }
  }
  return items;
}

/**
 * Trim a redundant duplicate deposit when — and only when — doing so lands
 * exactly on the printed total.
 *
 * Deposits are legitimately repeated (two bottles, two 0,25 € charges), so they
 * must never be merged up front. But a transcription sometimes reports one extra
 * copy of the same deposit. That is detectable: the lines overshoot the printed
 * total by exactly that deposit's value, and another deposit of the same value
 * exists.
 *
 * This only ever runs when the receipt otherwise fails to reconcile, and only
 * accepts a change that makes the totals match exactly. It cannot silently alter
 * a receipt that already adds up.
 */
export function trimRedundantDeposit(items, adjustments, totalCents) {
  if (!Number.isFinite(totalCents) || totalCents <= 0) return { adjustments, removed: null };

  const sum = (list) => list.reduce((s, x) => s + Math.round(x.lineTotalCents ?? x.amountCents ?? 0), 0);
  const excess = sum(items) + sum(adjustments) - totalCents;
  if (excess <= 0) return { adjustments, removed: null };

  const index = adjustments.findIndex((a, i) =>
    a.kind === 'pfand' &&
    a.amountCents === excess &&
    adjustments.some((b, j) => j !== i && b.kind === 'pfand' && b.amountCents === a.amountCents),
  );
  if (index === -1) return { adjustments, removed: null };

  const removed = adjustments[index];
  return { adjustments: adjustments.filter((_, i) => i !== index), removed };
}

/**
 * Infer an adjustment kind from its label and signed amount.
 */
export function inferAdjustmentKind(kind, label, amountCents) {
  const hay = `${kind ?? ''} ${label ?? ''}`.toLowerCase();
  for (const k of ['pfand', 'refund', 'discount']) {
    if (KIND_WORDS[k].some((w) => hay.includes(w))) return k;
  }
  if (amountCents != null && amountCents < 0) return 'discount';
  return 'other';
}

// Informational lines printed on a receipt: VAT breakdown, totals, payment
// details, and product sub-descriptions. These are NEVER products and NEVER
// discounts — counting them is what makes a receipt fail to reconcile.
const NON_CHARGE_RE = /^\s*(mwst|mehrwertsteuer|ust\.?|umsatzsteuer|vat|tax|steuer|netto|brutto|summe|gesamt(betrag)?|zwischensumme|zu\s*zahlen|gegeben|r(ü|ue)ckgeld|wechselgeld|bar(betrag)?|ec[-\s]?karte|karten[a-zäöüß]*|kontaktlos|girocard|visa|mastercard|zahlung|trinkgeld|treuepunkte?|punktestand|sie\s*sparen|ersparnis|rabatt\s*gesamtzahl|betrag|serien|deine\s*sim|sim-?nummer|information(en)?\s*(zur|zu)|aktivierung|starter-?se|kund(?:en)?beleg|terminal|genehmigungs|datum|uhrzeit|pan\b|emv|vu-?nr|ta-?nr|beleg\s*aufbewahren|karte\b|k-u-n-d|bitte\s*beleg|se\s*&\s*co|ist\.?\s*id|ust\.?\s*id)/i;

// Deposit lines. They are real money (deposit paid on bottles you bought, or
// refunded when you return them) — but must be counted exactly ONCE.
// Match on a word START only: receipts print compounds like "PFANDWERT".
const PFAND_RE = /\b(pfand|leergut|einweg|mehrweg)/i;

// VAT summary table rows, e.g. "0 0,00% 9,99 0,00 9,99" or "1 7,00% 12,21 0,85".
const VAT_TABLE_RE = /^\s*\d\s+\d+[.,]\d{1,2}\s*%/;

/**
 * True when a line is receipt metadata (VAT/total/payment), not a real charge.
 */
export function isNonChargeLine(name) {
  if (typeof name !== 'string') return false;
  return NON_CHARGE_RE.test(name) || VAT_TABLE_RE.test(name);
}

/**
 * True when a line describes a Pfand (deposit) amount.
 */
export function isPfandLine(name) {
  return typeof name === 'string' && PFAND_RE.test(name);
}

/**
 * Reconcile deposit (Pfand) entries.
 *
 * IMPORTANT: deposits must NEVER be deduplicated by amount. A normal receipt has
 * several separate deposits of the same value — e.g. a 0,25 € deposit on a cola,
 * another 0,25 € on a different bottle, and 0,75 € for three beer bottles. Those
 * are three real charges. Collapsing equal amounts silently deletes money and was
 * the cause of a real €0,50 error.
 *
 * The genuine duplicate case is different: a model sometimes reports the same
 * deposits twice, once as product lines and once as adjustments. That is solved
 * by choosing ONE SOURCE, not by matching amounts:
 *   - if deposits appear as item lines, those are authoritative; adjustment
 *     entries for deposits are ignored (they describe the same bottles)
 *   - otherwise every deposit adjustment is kept and summed
 */
function reconcilePfand(fromItems, fromAdjustments, warnings) {
  if (fromItems.length > 0) {
    if (fromAdjustments.length > 0) {
      warnings.push(
        `Ignored ${fromAdjustments.length} deposit adjustment(s): the deposits are already listed as receipt lines.`,
      );
    }
    return fromItems;
  }
  return fromAdjustments;
}

function normalizeDate(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  // Accept ISO dates, or German DD.MM.YYYY.
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const [ , y, m, d ] = iso;
    return `${y}-${m}-${d}`;
  }
  const de = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (de) {
    const [ , d, m, y ] = de;
    return `${y}-${m}-${d}`;
  }
  return s;
}

/**
 * Normalise a parsed extraction object into a validated receipt structure.
 *
 * Always returns `{ ok, ... }`. On structural failure `ok` is false and
 * `errors` explains why. On success `ok` is true and includes `items`,
 * `adjustments`, `warnings`, and receipt metadata.
 */
export function normalizeExtraction(raw) {
  const warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['No structured receipt data was returned by the provider.'] };
  }

  const store = typeof raw.store === 'string' ? raw.store.trim() : '';
  const currency = normalizeCurrency(raw.currency);
  const date = normalizeDate(raw.date);
  const totalCents = parseMoneyToCents(raw.total ?? raw.total_amount ?? raw.grand_total ?? raw.sum);

  const rawItems = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.products) ? raw.products : [];

  let items = [];
  const pfandFromItems = [];
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const original = (typeof it.original === 'string' && it.original.trim()) ||
      (typeof it.name === 'string' && it.name.trim()) ||
      (typeof it.description === 'string' && it.description.trim()) ||
      '';
    if (!original) {
      warnings.push(`Line ${i + 1} could not be read (no product name).`);
      continue;
    }

    // VAT / total / payment lines are receipt metadata, not purchases.
    if (isNonChargeLine(original)) {
      warnings.push(`Ignored receipt metadata line "${original}".`);
      continue;
    }

    const english = (typeof it.english === 'string' && it.english.trim()) ||
      (typeof it.translation === 'string' && it.translation.trim()) || '';

    const lineTotalCents = parseMoneyToCents(it.line_total ?? it.total ?? it.price ?? it.amount);
    const unitPriceCents = parseMoneyToCents(it.unit_price ?? it.price_per_unit ?? it.unitPrice);
    const quantity = normalizeQuantity(it.quantity);
    const unit = normalizeUnit(it.unit);
    const confidence = normalizeConfidence(it.confidence);
    const isUncertain = confidence === null || confidence < 0.6;

    // A deposit is a real charge, but it belongs in adjustments so it is counted
    // exactly once and shown separately from products.
    if (isPfandLine(original)) {
      if (lineTotalCents !== null && lineTotalCents !== 0) {
        pfandFromItems.push({ kind: 'pfand', label: original, amountCents: lineTotalCents });
      }
      continue;
    }

    if (lineTotalCents === null) {
      warnings.push(`"${original}" has no recognised price — mark for review.`);
    }
    if (!english) {
      warnings.push(`"${original}" is missing an English translation.`);
    }

    items.push({
      originalName: original,
      englishName: english,
      quantity,
      unit,
      unitPriceCents,
      lineTotalCents: lineTotalCents === null ? 0 : lineTotalCents,
      category: normalizeCategory(it.category) || categorizeItem(original, english),
      confidence,
      isUncertain,
    });
  }

  // Neutralise quantity/weight rows (never products), split counts glued onto
  // product names, strip printed price columns, then reject a quantity that
  // contradicts the printed total.
  items = mergeQuantityContinuations(items, warnings);
  items = splitEmbeddedCount(items, warnings);
  items = stripTrailingColumns(items);
  items = fixQuantityAgainstTotal(items, warnings);
  items = alignUnitPriceWithTotal(items);

  const rawAdjustments = Array.isArray(raw.adjustments)
    ? raw.adjustments
    : Array.isArray(raw.discounts) || Array.isArray(raw.deposits)
      ? [...(raw.discounts || []), ...(raw.deposits || [])]
      : [];

  const pfandFromAdjustments = [];
  const otherAdjustments = [];
  for (let i = 0; i < rawAdjustments.length; i++) {
    const a = rawAdjustments[i] || {};
    const label = (typeof a.label === 'string' && a.label.trim()) ||
      (typeof a.name === 'string' && a.name.trim()) || '';

    // VAT / total / payment lines are never discounts.
    if (isNonChargeLine(label)) {
      warnings.push(`Ignored receipt metadata line "${label}".`);
      continue;
    }

    const amountCents = parseMoneyToCents(a.amount ?? a.value ?? a.total);
    if (amountCents === null || amountCents === 0) {
      warnings.push(`Adjustment "${label || i + 1}" has no recognised amount — mark for review.`);
      continue;
    }
    const kind = inferAdjustmentKind(a.kind, label, amountCents);
    const entry = { kind, label: label || kind, amountCents };
    if (kind === 'pfand') pfandFromAdjustments.push(entry);
    else otherAdjustments.push(entry);
  }

  // Deposits come from exactly one source, and equal amounts are kept (a receipt
  // genuinely has several 0,25 € deposits). See reconcilePfand().
  const pfand = reconcilePfand(pfandFromItems, pfandFromAdjustments, warnings);
  let finalAdjustments = [...pfand, ...otherAdjustments];

  // Last resort: if the lines overshoot the printed total by exactly one repeated
  // deposit, that deposit was reported twice. Safe because it only applies when a
  // duplicate exists and removing it lands exactly on the printed total.
  const trimmed = trimRedundantDeposit(items, finalAdjustments, totalCents);
  if (trimmed.removed) {
    finalAdjustments = trimmed.adjustments;
    warnings.push(
      `Removed a deposit counted twice (${trimmed.removed.amountCents} cents) so the receipt matches its printed total.`,
    );
  }

  if (totalCents === null) {
    warnings.push('The receipt grand total could not be recognised.');
  }
  if (items.length === 0) {
    warnings.push('No product lines were recognised on this receipt.');
  }

  return {
    ok: true,
    store,
    date,
    currency,
    totalCents: totalCents === null ? 0 : totalCents,
    items,
    adjustments: finalAdjustments,
    warnings,
  };
}
