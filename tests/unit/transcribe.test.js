import { describe, it, expect } from 'vitest';
import { parseTranscriptionLines } from '../../tgcloud/lib/receipts/transcribe.js';

// A faithful transcription of an ALDI receipt: the count row sits ABOVE the
// product name, and the OCR renders "0" as ")".
const ALDI_TEXT = `ALDI
Luise Glück 30, 44225 Dortmund
COCA COLA                         1,69 € 2
PFANDWERT ),25                    0,25 € 2
CC ZERO/LIGHT/KOFF.FRE            1,69 € 2
PFANDWERT ),25                    0,25 € 2
2 x ),99 €                        1,98 € 1
KARTOFFELCHIPS GESALZE
3 x ),89 €                        2,67 € 2
BRINKHOFF PILSENER
3 x ),25 €                        0,75 € 2
PFANDWERT ),25
2 x ),89 €                        1,78 € 1
VOLLKORNTOAST
ZU ZAHLEN                        11,06 €
MWST NETTO MWST-BETRAG BRUTTO
1 7,00% 10,34 0,72 11,06`;

describe('parseTranscriptionLines', () => {
  it('reads the printed total', () => {
    expect(parseTranscriptionLines(ALDI_TEXT).printedTotalCents).toBe(1106);
  });

  it('pairs a count row with the product name below it', () => {
    const r = parseTranscriptionLines(ALDI_TEXT);
    const chips = r.items.find((i) => i.originalName === 'KARTOFFELCHIPS GESALZE');
    expect(chips).toBeTruthy();
    expect(chips.lineTotalCents).toBe(198);
    expect(chips.quantity).toBe(2);
  });

  it('takes each amount from the text instead of recomputing it', () => {
    const r = parseTranscriptionLines(ALDI_TEXT);
    const brinkhoff = r.items.find((i) => i.originalName === 'BRINKHOFF PILSENER');
    expect(brinkhoff.lineTotalCents).toBe(267);
    // 3 x 0,89 = 2,67, and the printed amount agrees.
    expect(brinkhoff.quantity).toBe(3);
    expect(brinkhoff.unitPriceCents).toBe(89);
  });

  it('keeps every deposit, including equal amounts', () => {
    const r = parseTranscriptionLines(ALDI_TEXT);
    const pfand = r.adjustments.filter((a) => a.kind === 'pfand');
    expect(pfand).toHaveLength(3);
    expect(pfand.map((a) => a.amountCents).sort()).toEqual([25, 25, 75]);
  });

  it('never turns a count row, VAT row or payment row into a product', () => {
    const r = parseTranscriptionLines(ALDI_TEXT);
    for (const item of r.items) {
      expect(item.originalName).not.toMatch(/^\d+\s*x/i);
      expect(item.originalName).not.toMatch(/mwst|netto|brutto|zu zahlen/i);
    }
  });

  it('produces lines that sum to the printed total', () => {
    const r = parseTranscriptionLines(ALDI_TEXT);
    const sum = r.items.reduce((s, i) => s + i.lineTotalCents, 0)
      + r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(sum).toBe(r.printedTotalCents);
  });

  it('repairs OCR digit noise in amounts', () => {
    const r = parseTranscriptionLines('KARTOFFELCHIPS GESALZE   1,)9 € 1\nZU ZAHLEN  1,)9 €');
    expect(r.printedTotalCents).toBe(109);
    expect(r.items[0].lineTotalCents).toBe(109);
  });

  it('returns nothing usable for text without amounts', () => {
    const r = parseTranscriptionLines('ALDI\nVielen Dank für Ihren Einkauf');
    expect(r.items).toHaveLength(0);
    expect(r.printedTotalCents).toBeNull();
  });
});

// A second transcription of the same receipt, in which the vision model dropped
// the leading zero from every small amount (",29" instead of "0,29"). This is the
// exact shape that produced a wrong total in production.
const NO_LEADING_ZERO_TEXT = `ALDI
COCA COLA                         1,69 € 2
PFANDWERT ),25                    0,25 € 2
2 x ,99 €                         1,98 € 1
KARTOFFELCHIPS GESALZE
3 x ,89 €                         2,67 € 2
BRINKHOFF PILSENER
3 x ,25 €                         0,75 € 2
PFANDWERT ),25
2 x ,89 €                         1,78 € 1
VOLLKORNTOAST
ZU ZAHLEN                         9,12 €`;

describe('parseTranscriptionLines — amounts without a leading zero', () => {
  it('still recognises a count row written ",99"', () => {
    const r = parseTranscriptionLines(NO_LEADING_ZERO_TEXT);
    const chips = r.items.find((i) => i.originalName === 'KARTOFFELCHIPS GESALZE');
    expect(chips).toBeTruthy();
    expect(chips.lineTotalCents).toBe(198);
    expect(chips.quantity).toBe(2);
  });

  it('keeps the multi-unit deposit amount from the adjacent count row', () => {
    const r = parseTranscriptionLines(NO_LEADING_ZERO_TEXT);
    const pfand = r.adjustments.filter((a) => a.kind === 'pfand');
    expect(pfand.map((a) => a.amountCents).sort()).toEqual([25, 75]);
  });

  it('never turns a ",99"-style count row into a product', () => {
    const r = parseTranscriptionLines(NO_LEADING_ZERO_TEXT);
    for (const item of r.items) {
      expect(item.originalName).not.toMatch(/^\d+\s*x/i);
    }
  });

  it('sums its lines to the printed total', () => {
    const r = parseTranscriptionLines(NO_LEADING_ZERO_TEXT);
    const sum = r.items.reduce((s, i) => s + i.lineTotalCents, 0)
      + r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(r.printedTotalCents).toBe(912);
    expect(sum).toBe(912);
  });
});

// The exact transcription the vision model produced for a real ALDI receipt.
// Names are shifted relative to their amounts from the fifth product onward, one
// product name has no amount at all, and every amount must still be preserved.
const SHIFTED_NAMES_TEXT = `ALDI
Luise Glück 30, 44225 Dortmund
COCA COLA                         1,69 € 2
PFANDWERT ),25                    0,25 € 2
CC ZERO/LIGHT/KOFF.FRE             1,69 € 2
PFANDWERT ),25                    0,25 € 2
2 x ),99 €                        1,98 € 1
KARTOFFELCHIPS GESALZE
3 x ),89 €                        2,67 € 2
BRINKHOFF PILSENER
3 x ),25 €                        0,75 € 2
PFANDWERT ),25
2 x ),89 €                        1,78 € 1
VOLLKORNTOAST                     1,99 € 1
CHAMPIGNON WEISS 400G             0,85 € 1
FETTARME M.LCH, 1,5%
2 x ),29 €                        2,58 € 1
GEFLÜGEL-AFSCHNITT -Q            1,19 € 1
WRAPS WEIZEN                      2,69 € 1
GEFLÜGEL-F.EISCHWURST-
ALDI TALK STARTER SET             9,99 € 0
ZU ZAHLEN                        30,35 €`;

describe('parseTranscriptionLines — amount conservation', () => {
  it('reconciles a transcription whose product names are shifted', () => {
    const r = parseTranscriptionLines(SHIFTED_NAMES_TEXT);
    const sum = r.items.reduce((s, i) => s + i.lineTotalCents, 0)
      + r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(r.printedTotalCents).toBe(3035);
    expect(sum).toBe(3035);
  });

  it('keeps all three deposits', () => {
    const r = parseTranscriptionLines(SHIFTED_NAMES_TEXT);
    const pfand = r.adjustments.filter((a) => a.kind === 'pfand');
    expect(pfand.map((a) => a.amountCents).sort()).toEqual([25, 25, 75]);
  });

  it('pairs every name with its amount so nothing needs to be unmatched', () => {
    const r = parseTranscriptionLines(SHIFTED_NAMES_TEXT);
    // Positional pairing resolves what proximity pairing could not: no line has
    // to be emitted as an anonymous "Unmatched line".
    expect(r.items.some((i) => /unmatched/i.test(i.originalName))).toBe(false);
    const sum = r.items.reduce((s, i) => s + i.lineTotalCents, 0)
      + r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(r.printedTotalCents).toBe(3035);
    expect(sum).toBe(3035);
  });

  it('takes the deposit total from the count row, not its unit price', () => {
    const r = parseTranscriptionLines(SHIFTED_NAMES_TEXT);
    const big = r.adjustments.filter((a) => a.kind === 'pfand' && a.amountCents === 75);
    expect(big).toHaveLength(1);
  });

  it('excludes the grand total and payment footer from the items', () => {
    const r = parseTranscriptionLines(SHIFTED_NAMES_TEXT);
    for (const item of r.items) {
      expect(item.originalName).not.toMatch(/zu zahlen|mwst|girocard|kartenzahlung/i);
    }
  });
});

describe('parseTranscriptionLines — double-printed prices and the header', () => {
  it('never gives the store name an amount', () => {
    const r = parseTranscriptionLines(`ALDI
2 x ),99 €                        1,98 € 1
KARTOFFELCHIPS GESALZE
ZU ZAHLEN                         1,98 €`);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].originalName).toBe('KARTOFFELCHIPS GESALZE');
    expect(r.items[0].lineTotalCents).toBe(198);
  });

  it('does not double-count a price printed on both the count row and the name row', () => {
    const r = parseTranscriptionLines(`ALDI
Luise Glück 30, Dortmund
2 x ),99 €                        1,98 € 1
KARTOFFELCHIPS GESALZE            1,98 € 1
2 x ),89 €                        1,78 € 1
VOLLKORNTOAST
ZU ZAHLEN                         3,76 €`);
    const sum = r.items.reduce((s, i) => s + i.lineTotalCents, 0)
      + r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(r.printedTotalCents).toBe(376);
    expect(sum).toBe(376);
    expect(r.items).toHaveLength(2);
    expect(r.items.some((i) => /unmatched/i.test(i.originalName))).toBe(false);
  });

  it('stays silent about the store header and small print', () => {
    const r = parseTranscriptionLines(`ALDI
Luise Glück 30, Dortmund
KARTOFFELCHIPS GESALZE            1,98 € 1
ZU ZAHLEN                         1,98 €`);
    expect(r.warnings).toHaveLength(0);
  });
});

// The transcription from a re-scan of the ALDI receipt. Note two things the model
// did wrong: it repeated the price on several name rows, and it emitted a count
// row worth 2,58 whose unit price it misread as 0,29.
const RESCAN_TEXT = `ALDI
Luise-glück 30, 44225 Dortmund
COCA COLA                         1,69 € 2
PFANDWERT ,25                     0,25 € 2
CC ZERO/LI HT/KOFF,FRE            1,69 € 2
PFANDWERT ,25                     0,25 € 2
2 x ,99 €                         1,98 € 1
KARTOFFELCHIPS GESALZE            1,98 € 2
3 x ,89 €                         2,67 € 2
BRINKHOFF PILSENER                2,67 € 2
3 x ,25 €                         0,75 € 2
PFANDWERT ,25                     0,25 € 2
2 x ,89 €                         1,78 € 1
VOLLKORNTOAST                     1,78 € 1
CHAMPIGNON WEISS 400G             0,85 € 1
FETTARME MILCH, 1,5%              0,85 € 1
2 x ,29 €                         2,58 € 1
GEFLÜGEL-AIFSCHNITT -Q            1,19 € 1
WRAPS WEIZEN                      2,69 € 1
GEFLÜGEL-F EISCHWURST-            9,99 € 0
ALDI TALK STARTER SET
Serienr.: 00755***2963
Betrag: 9,19 €
Deine SIM-NUMMER: 0075 5874 2968
Information zur Aktivierung im
Starter-Se.
ZU ZAHLEN                         30,35 €`;

describe('parseTranscriptionLines — re-scan of the ALDI receipt', () => {
  it('never double-counts a price repeated on the name row', () => {
    const r = parseTranscriptionLines(RESCAN_TEXT);
    // KARTOFFELCHIPS carries 1,98 on its own row *and* a "2 x ,99 -> 1,98" row.
    const chips = r.items.filter((i) => i.originalName === 'KARTOFFELCHIPS GESALZE');
    expect(chips).toHaveLength(1);
    expect(chips[0].lineTotalCents).toBe(198);
  });

  it('keeps all three deposits', () => {
    const r = parseTranscriptionLines(RESCAN_TEXT);
    const pfand = r.adjustments.filter((a) => a.kind === 'pfand');
    expect(pfand.map((a) => a.amountCents).sort()).toEqual([25, 25, 75]);
  });

  it('recovers the shifted names by pairing positionally', () => {
    const r = parseTranscriptionLines(RESCAN_TEXT);
    // The model shifted every name up by one row from CHAMPIGNON onward, so the
    // amount on a row belongs to the product on the row above it. Pairing the
    // name and amount lists in order repairs that, with no anonymous lines.
    expect(r.items.some((i) => /unmatched/i.test(i.originalName))).toBe(false);
    const byName = Object.fromEntries(r.items.map((i) => [i.originalName, i.lineTotalCents]));
    expect(byName['GEFLÜGEL-AIFSCHNITT -Q']).toBe(258);
    expect(byName['WRAPS WEIZEN']).toBe(119);
    expect(byName['GEFLÜGEL-F EISCHWURST']).toBe(269);
    expect(byName['ALDI TALK STARTER SET']).toBe(999);
  });

  it('never treats ALDI TALK metadata as a product', () => {
    const r = parseTranscriptionLines(RESCAN_TEXT);
    for (const item of r.items) {
      expect(item.originalName).not.toMatch(/serienr|betrag|sim-?nummer|aktivierung|starter-se/i);
    }
  });

  it('does not warn about the store header or the small print', () => {
    const r = parseTranscriptionLines(RESCAN_TEXT);
    const noise = r.warnings.filter((w) => /serienr|betrag|starter-se|ald. se|ist\. id|beleg/i.test(w));
    expect(noise).toHaveLength(0);
  });
});

describe('parseTranscriptionLines — fallback when the lists cannot be paired', () => {
  it('still emits an unmatched line rather than losing the money', () => {
    // One name against two distinct amounts: positional pairing is impossible, so
    // the leftover amount must surface for review instead of vanishing.
    const r = parseTranscriptionLines(`ALDI
Luise Glück 30, Dortmund
BUTTERTOAST                       1,78 € 1
2 x 4,50 €                        9,00 € 2
ZU ZAHLEN                        10,78 €`);
    const sum = r.items.reduce((s, i) => s + i.lineTotalCents, 0)
      + r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(r.printedTotalCents).toBe(1078);
    expect(sum).toBe(1078);
    const unmatched = r.items.find((i) => /unmatched/i.test(i.originalName));
    expect(unmatched).toBeTruthy();
    // The label states the amount actually added, never a misread unit price.
    expect(unmatched.originalName).toMatch(/9\.00/);
    expect(unmatched.lineTotalCents).toBe(900);
  });
});
