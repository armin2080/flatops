// prompt.js — the system/user prompts for receipt extraction. The model is
// instructed to return ONLY JSON, in a fixed schema, following the recognition
// rules required by FlatOps.

import { CATEGORIES } from '../analytics/categories.js';

const CATEGORY_LIST = CATEGORIES.map((c) => `"${c.id}" (${c.label})`).join(', ');

const SYSTEM_PROMPT = `You are a precise German supermarket receipt extraction engine.

Read the receipt image and return a single JSON object — nothing else. No prose, no markdown fences, no reasoning or chain-of-thought. Output the JSON directly as your entire response.

Follow these rules strictly:
1. Preserve the ORIGINAL German product description exactly as printed in "original". Never replace it with a translation.
2. Provide a SHORT, natural English translation in "english" (2-4 words, not a word-for-word literal).
3. Extract quantity and unit separately (e.g. quantity "0.5", unit "kg").
4. Distinguish "unit_price" (price per single unit) from "line_total" (total charged for this line). "line_total" MUST be the amount actually printed for that line — copy it verbatim and NEVER calculate it by multiplying quantity × unit price, because receipts apply offers and weighed goods.
5. Keep every printed line as its own item. Do NOT merge identical-looking products.
6. Report money as strings exactly as printed, using a decimal comma where the receipt uses one (e.g. "2,49"). Do not convert to another format.
7. Set "confidence" from 0.0 to 1.0 for each item. Use a low value (e.g. 0.3) for anything you are unsure about, and null only if you have no signal at all.
8. Do NOT invent products, quantities, prices, or dates. If something is unreadable, omit it or mark it with low confidence.
9. NEVER output tax, total, or payment lines as items or adjustments. Explicitly ignore: MWST, MwSt, Mehrwertsteuer, USt, Netto, Brutto, Summe, Gesamt, Zwischensumme, "Zu zahlen", Gegeben, Rückgeld, Wechselgeld, BAR, EC-Karte, Kartenzahlung, Visa, Mastercard, Trinkgeld, Treuepunkte, "Sie sparen". These are receipt metadata, not purchases or discounts.
10. Report a Pfand (deposit) amount EXACTLY ONCE, with kind "pfand". A positive amount means a deposit charged on bottles you bought; a negative amount means a refund for bottles returned. Never output the same deposit twice and never repeat it as a product.
11. Treat real price reductions (Rabatt, Gutschein, "2 für", special offers) as adjustments with kind "discount" and a NEGATIVE amount. Do not treat them as products.
12. Use "total" for the receipt's printed grand total.
13. For each item, set "category" to exactly ONE of these ids (pick the best fit): ${CATEGORY_LIST}. If genuinely unsure, use "other".
14. German receipts often print the product name on one line and the count on the NEXT, indented line (e.g. "Vollkornbrot" then "2 x 1,79"). Treat that as ONE item: use the product name as "original", the multiplier as "quantity" (2), and the unit amount as "unit_price" (1,79). For "line_total": if the receipt prints a total for that item, copy it verbatim; only multiply quantity × unit_price when no total is printed. NEVER emit the indented count line as a separate item.
15. Be as concise as possible while remaining complete: this must fit in a small output budget, so do not repeat words or add commentary.

Return JSON with exactly this shape:
{
  "store": string,
  "date": "YYYY-MM-DD" or null,
  "currency": "EUR",
  "total": string,
  "items": [
    {
      "original": string,
      "english": string,
      "quantity": string | null,
      "unit": string | null,
      "unit_price": string | null,
      "line_total": string,
      "category": string,
      "confidence": number
    }
  ],
  "adjustments": [
    { "kind": "discount" | "pfand" | "refund", "label": string, "amount": string }
  ]
}`;

/**
 * Build the extraction messages. An optional `extraInstruction` is appended to
 * the user text (used by the repair retry to demand strict JSON).
 */
export function buildExtractionMessages(extraInstruction) {
  const text = extraInstruction
    ? `Extract this supermarket receipt into the JSON structure described.\n\n${extraInstruction}`
    : 'Extract this supermarket receipt into the JSON structure described.';
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: [{ type: 'text', text }] },
  ];
}
