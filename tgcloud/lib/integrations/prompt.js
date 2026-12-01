// prompt.js — prompts for the two-stage receipt pipeline.
//
// Stage 1 (vision): transcribe the receipt as plain text, exactly as printed.
// Stage 2 (text):   convert that transcription into structured JSON.
//
// Splitting the job is markedly more reliable than asking a vision model to
// produce correct JSON and correct arithmetic in a single pass: transcription is
// a simple reading task, and parsing text is a task language models do well.

import { CATEGORIES } from '../analytics/categories.js';

const CATEGORY_LIST = CATEGORIES.map((c) => `"${c.id}" (${c.label})`).join(', ');

export const TRANSCRIBE_PROMPT = `Transcribe this German supermarket receipt EXACTLY as printed, row by row.

Rules:
- Output PLAIN TEXT only. One physical printed row per line, in the original order.
- Copy every character as printed, including dots, commas and asterisks.
- Include quantity lines exactly where they appear, on their own line (e.g. "2 x 0,99 €" or "0,946 kg x 1,29 €/kg").
- Include the trailing totals block (ZU ZAHLEN, SUMME, GESAMT, MWST, etc.).
- Include the store name and the date if printed.
- Do NOT summarise, translate, reorder, or add commentary.
- Do NOT invent lines. Write [?] for anything unreadable.
- No markdown, no code fences.

CRITICAL — do not merge rows:
- Each printed row stays its own line. NEVER put a product name and a quantity/price row on the same line, and NEVER move a price up or down to a different row.
- If a product name row has no price printed on it, transcribe it with no price. If the row above or below carries the quantity and amount, transcribe that row separately and leave it where it is.
- Preserve the left-to-right column order within each row, separated by spaces.
- Keep the exact row count: if the receipt has 20 rows, your output has 20 lines (plus nothing extra).

Example of correct output shape (note the separate rows):
2 x 0,99 €                     1,98 € 1
KARTOFFELCHIPS GESALZE
3 x 0,89 €                     2,67 € 2
BRINKHOFF PILSENER`;

/**
 * Stage 1 messages: the image plus the transcription instruction.
 *
 * `hint` is appended when the image is being re-read after its previous reading
 * did not reconcile with the printed total.
 */
export function buildTranscribeMessages(imageBase64, mimeType, hint) {
  const text = hint ? `${TRANSCRIBE_PROMPT}\n\nADDITIONAL INSTRUCTION: ${hint}` : TRANSCRIBE_PROMPT;
  return [
    {
      role: 'user',
      content: [
        { type: 'text', text },
        { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } },
      ],
    },
  ];
}

const PARSE_SYSTEM_PROMPT = `You convert a transcribed German supermarket receipt into JSON.

Return ONE JSON object — nothing else. No prose, no markdown, no reasoning.

Interpretation rules:
1. "original" = the German product description exactly as printed. Never translate it.
2. "english" = a SHORT natural English translation (2-4 words).
3. "line_total" = the total printed on that product row, copied verbatim. NEVER compute it by multiplying, because receipts apply offers and weighed goods.
4. A trailing single digit at the end of a product row (e.g. "KARTOFFELCHIPS GESALZE 1,98 1") is the VAT class (1 = 7%, 2 = 19%), NOT a quantity. Never treat it as a quantity.
5. A quantity/weight line such as "2 x 0,99 €" or "0,946 kg x 1,29 €/kg" may appear immediately BEFORE or AFTER the product row it belongs to. It is INFORMATIONAL: the product row's own printed total already includes it. Use it only to fill "quantity"/"unit_price" of that product; never create a separate item from it and never add it to the total.
5b. ALDI/Netto layout: the product NAME and its AMOUNT are often on DIFFERENT rows. A row like "2 x 0,99 €   1,98 €" carries the count and the amount; the product NAME is printed on the row immediately BELOW it. In that case the item's name is the row below and its "line_total" is the amount on the row above. Do not shift every name up by one row, and do not invent a product named "2 x 0,99 €".
5c. A row that is only a product name with no amount takes its amount from the adjacent count row. A row that has both a name and an amount is self-contained.
6. If the same product appears on several rows, keep each row as its own item. Do not merge them.
7. Money is a string exactly as printed with a decimal comma (e.g. "1,98").
8. "confidence" 0.0-1.0 per item; low (0.3) when unsure.
9. NEVER output tax/total/payment lines as items or adjustments: MWST, MwSt, Mehrwertsteuer, USt, Netto, Brutto, Summe, Gesamt, Zwischensumme, "Zu zahlen", Gegeben, Rückgeld, Wechselgeld, BAR, EC-Karte, Kartenzahlung, Visa, Mastercard, girocard, Genehmigungs-Nr, Terminal-ID, Trinkgeld, Treuepunkte, "Sie sparen". These are receipt metadata.
10. Pfand (deposit) is reported EXACTLY ONCE PER PRINTED DEPOSIT LINE, with kind "pfand". A receipt normally has SEVERAL deposits, often with identical amounts (e.g. 0,25 € for a cola and another 0,25 € for a different bottle). Output every one of them separately — NEVER merge deposits that happen to share the same amount. Positive = deposit charged on bottles bought; negative = refund for bottles returned.
11. Real price reductions (Rabatt, Gutschein, "2 für", special offers) are adjustments with kind "discount" and a NEGATIVE amount.
12. "total" = the printed grand total (the "ZU ZAHLEN" / "SUMME" amount).
13. "category" = exactly one of: ${CATEGORY_LIST}. Use "other" if unsure.
14. Be concise: fit within a small output budget.

Output shape:
{
  "store": string,
  "date": "YYYY-MM-DD" or null,
  "currency": "EUR",
  "total": string,
  "items": [
    { "original": string, "english": string, "quantity": string|null, "unit": string|null,
      "unit_price": string|null, "line_total": string, "category": string, "confidence": number }
  ],
  "adjustments": [ { "kind": "discount"|"pfand"|"refund", "label": string, "amount": string } ]
}`;

/**
 * Stage 2 messages: parse the transcription. No image is sent.
 *
 * @param {string} transcription raw receipt text from stage 1.
 * @param {string} [extra] optional corrective instruction (repair passes).
 */
export function buildParseMessages(transcription, extra) {
  const text = `Receipt transcription:\n"""\n${transcription}\n"""\n\n${
    extra ? `IMPORTANT: ${extra}\n\n` : ''
  }Return the JSON object now.`;
  return [
    { role: 'system', content: PARSE_SYSTEM_PROMPT },
    { role: 'user', content: [{ type: 'text', text }] },
  ];
}

/**
 * Legacy single-shot messages (image -> JSON), retained as a fallback for
 * models where the two-stage path is unavailable.
 */
const LEGACY_SYSTEM_PROMPT = `You are a precise German supermarket receipt extraction engine.

Read the receipt image and return a single JSON object — nothing else. No prose, no markdown fences, no reasoning. Output the JSON directly.

Rules:
1. "original" = the German product description exactly as printed; never translate it.
2. "english" = a SHORT natural English translation (2-4 words).
3. "line_total" = the total printed on that row, copied verbatim; never compute it.
4. A trailing digit at the end of a product row is the VAT class, not a quantity.
5. Quantity lines ("2 x 0,99 €", "0,946 kg x 1,29") are informational and belong to the product next to them; never emit them as separate items.
6. Money uses a decimal comma, e.g. "1,98".
7. Never invent data.
8. NEVER output MWST/Netto/Brutto/Summe/Zu zahlen/Gegeben/Rückgeld/EC-Karte/payment lines as items or adjustments.
9. Pfand is reported exactly once, in "adjustments", kind "pfand".
10. Discounts are adjustments with kind "discount" and a negative amount.
11. "total" = the printed grand total.
12. "category" = one of: ${CATEGORY_LIST}.

Shape:
{ "store": string, "date": "YYYY-MM-DD"|null, "currency": "EUR", "total": string,
  "items": [ { "original": string, "english": string, "quantity": string|null, "unit": string|null,
               "unit_price": string|null, "line_total": string, "category": string, "confidence": number } ],
  "adjustments": [ { "kind": string, "label": string, "amount": string } ] }`;

export function buildExtractionMessages(extraInstruction) {
  const text = extraInstruction
    ? `Extract this supermarket receipt into the JSON structure described.\n\n${extraInstruction}`
    : 'Extract this supermarket receipt into the JSON structure described.';
  return [
    { role: 'system', content: LEGACY_SYSTEM_PROMPT },
    { role: 'user', content: [{ type: 'text', text }] },
  ];
}

/**
 * Stage 3 messages: translate product names. Text-only, and it returns nothing
 * but translations, so it can never influence an amount.
 *
 * @param {string[]} names the German product names from the parsed receipt.
 */
export function buildTranslateMessages(names) {
  const list = (names || []).filter(Boolean).map((n) => `- ${n}`).join('\n');
  const text = `Translate these German supermarket product names into short, natural English (2-4 words each).

Return ONLY a JSON object mapping each German name EXACTLY as given to its English translation. No other keys, no commentary.

${list}`;
  return [
    {
      role: 'system',
      content: 'You translate German product names into English. Reply with a single JSON object and nothing else.',
    },
    { role: 'user', content: [{ type: 'text', text }] },
  ];
}
