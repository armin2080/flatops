import { describe, it, expect } from 'vitest';
import {
  normalizeExtraction, inferAdjustmentKind, isNonChargeLine, isPfandLine,
} from '../../tgcloud/lib/receipts/validate.js';
import { milkTeaFixture, pfandDiscountFixture } from '../fixtures/german-receipts.js';

describe('normalizeExtraction', () => {
  it('preserves original German names and keeps English translations separate', () => {
    const r = normalizeExtraction(milkTeaFixture);
    expect(r.ok).toBe(true);
    expect(r.items).toHaveLength(4);
    expect(r.items[0].originalName).toBe('Vollmilch 3,5%');
    expect(r.items[0].englishName).toBe('Whole milk 3.5%');
    expect(r.items[0].lineTotalCents).toBe(109);
  });

  it('parses German money into cents', () => {
    const r = normalizeExtraction(milkTeaFixture);
    expect(r.totalCents).toBe(966);
    expect(r.items.map((i) => i.lineTotalCents)).toEqual([109, 249, 229, 179]);
  });

  it('classifies Pfand and discounts as adjustments, not items', () => {
    const r = normalizeExtraction(pfandDiscountFixture);
    expect(r.items).toHaveLength(3);
    expect(r.adjustments).toHaveLength(2);
    const kinds = r.adjustments.map((a) => a.kind);
    expect(kinds).toContain('pfand');
    expect(kinds).toContain('discount');
  });

  it('marks missing-price lines as uncertain and warns', () => {
    const r = normalizeExtraction({
      store: 'X', total: '1,00',
      items: [{ original: 'Mystery', english: '', line_total: null }],
    });
    expect(r.items[0].isUncertain).toBe(true);
    expect(r.items[0].lineTotalCents).toBe(0);
    expect(r.warnings.some((w) => w.includes('price'))).toBe(true);
  });

  it('distinguishes unit price from line total', () => {
    const r = normalizeExtraction({
      store: 'X', total: '2,00',
      items: [{ original: 'Two of X', english: 'X', quantity: '2', unit: 'Stück', unit_price: '1,00', line_total: '2,00' }],
    });
    expect(r.items[0].unitPriceCents).toBe(100);
    expect(r.items[0].lineTotalCents).toBe(200);
  });

  it('rejects non-object input', () => {
    const r = normalizeExtraction(null);
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it('merges an indented count-continuation line into the previous item', () => {
    const r = normalizeExtraction({
      store: 'X', total: '3,58',
      items: [
        { original: 'Vollkornbrot', english: 'Whole grain bread', line_total: null, quantity: null },
        { original: '2 x 1,79', english: '2 x 1.79', line_total: '3,58', quantity: '2' },
      ],
    });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].originalName).toBe('Vollkornbrot');
    expect(r.items[0].quantity).toBe(2);
    expect(r.items[0].unitPriceCents).toBe(179);
    expect(r.items[0].lineTotalCents).toBe(358);
  });

  it('merges a bare multiplier line (no price) without breaking the total', () => {
    const r = normalizeExtraction({
      store: 'X', total: '2,58',
      items: [
        { original: 'Butter', english: 'Butter', line_total: '2,58', quantity: null },
        { original: '2 x', english: '2 x', line_total: '2,58', quantity: '2' },
      ],
    });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].quantity).toBe(2);
    expect(r.items[0].lineTotalCents).toBe(258);
  });

  it('does not merge a real product line that merely contains a number', () => {
    const r = normalizeExtraction({
      store: 'X', total: '5,00',
      items: [
        { original: 'Milch 3,5%', english: 'Milk 3.5%', line_total: '2,00', quantity: '1' },
        { original: 'Eier', english: 'Eggs', line_total: '3,00', quantity: '1' },
      ],
    });
    expect(r.items).toHaveLength(2);
  });
});

describe('inferAdjustmentKind', () => {
  it('infers from words', () => {
    expect(inferAdjustmentKind(null, 'Flaschenpfand', 25)).toBe('pfand');
    expect(inferAdjustmentKind(null, 'Rabatt', -100)).toBe('discount');
  });
  it('falls back by sign', () => {
    expect(inferAdjustmentKind(null, 'Unknown', -50)).toBe('discount');
    expect(inferAdjustmentKind(null, 'Unknown', 50)).toBe('other');
  });
});

describe('receipt metadata lines', () => {
  it('recognises VAT / total / payment lines', () => {
    for (const line of [
      'MWST 7,00%', 'MwSt 19%', 'Mehrwertsteuer', 'MWST-BETRAG', 'Netto', 'Brutto',
      'Summe', 'Gesamtbetrag', 'Zwischensumme', 'Zu zahlen', 'Gegeben', 'Rückgeld',
      'Wechselgeld', 'BAR', 'EC-Karte', 'Kartenzahlung', 'VISA', 'Sie sparen', 'Treuepunkte',
    ]) {
      expect(isNonChargeLine(line)).toBe(true);
    }
  });

  it('does not flag real products or real discounts', () => {
    for (const line of ['Vollmilch 3,5%', 'Bananen', 'Rabatt', 'Gutschein', 'Gouda jung', 'Brot']) {
      expect(isNonChargeLine(line)).toBe(false);
    }
  });

  it('recognises Pfand lines', () => {
    for (const line of ['PFANDWERT (0,25', 'Pfand', 'Leergut', 'Einwegpfand', 'Mehrweg']) {
      expect(isPfandLine(line)).toBe(true);
    }
    expect(isPfandLine('Buttertoast')).toBe(false);
  });
});

describe('quantity rows and VAT-class digits', () => {
  it('never treats a count row as a product and attaches it forward (ALDI style)', () => {
    // On ALDI receipts the count row appears ABOVE the product it belongs to.
    const r = normalizeExtraction({
      store: 'ALDI', total: '1,98',
      items: [
        { original: '2 x 0,99 €', english: '2 x 0.99', line_total: '1,98', quantity: '2' },
        { original: 'KARTOFFELCHIPS GESALZE', english: 'Salted potato chips', line_total: '1,98' },
      ],
      adjustments: [],
    });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].originalName).toBe('KARTOFFELCHIPS GESALZE');
    expect(r.items[0].quantity).toBe(2);
  });

  it('attaches a weighed row to the product whose total it matches', () => {
    const r = normalizeExtraction({
      store: 'ALDI', total: '3,20',
      items: [
        { original: 'KARTOFFELCHIPS GESALZE', english: 'Chips', line_total: '1,98' },
        { original: '0,946 kg x 1,29 €/kg', english: '', line_total: '1,22' },
        { original: 'BANANEN', english: 'Bananas', line_total: '1,22' },
      ],
      adjustments: [],
    });
    expect(r.items).toHaveLength(2);
    const bananas = r.items.find((i) => i.originalName === 'BANANEN');
    expect(bananas.quantity).toBeCloseTo(0.946, 3);
    expect(bananas.lineTotalCents).toBe(122);
    // The chips must NOT be corrupted by the wheat row.
    expect(r.items.find((i) => i.originalName === 'KARTOFFELCHIPS GESALZE').lineTotalCents).toBe(198);
  });

  it('drops a count row that contradicts both neighbours instead of corrupting one', () => {
    const r = normalizeExtraction({
      store: 'X', total: '9,49',
      items: [
        { original: 'HÄHN. BRU.-F.TEILS-QS', english: 'Chicken', line_total: '8,49' },
        { original: '2 x 0,89 €', english: '', line_total: '1,78' },
        { original: 'EIER', english: 'Eggs', line_total: '2,49' },
      ],
      adjustments: [],
    });
    expect(r.items.map((i) => i.originalName)).toEqual(['HÄHN. BRU.-F.TEILS-QS', 'EIER']);
    expect(r.items[0].lineTotalCents).toBe(849); // untouched
  });

  it('resets a quantity that contradicts the printed total (VAT class digit)', () => {
    const r = normalizeExtraction({
      store: 'ALDI', total: '0,99',
      items: [{ original: 'COCA COLA', english: 'Cola', quantity: '2', unit_price: '0,99', line_total: '0,99' }],
      adjustments: [],
    });
    expect(r.items[0].quantity).toBe(1);
  });

  it('separates a count glued onto the product name', () => {
    const r = normalizeExtraction({
      store: 'ALDI', total: '2,58',
      items: [{ original: 'ZWIEBELN ROT 2 x 1,29 €', english: 'Red onions', line_total: '2,58' }],
      adjustments: [],
    });
    expect(r.items[0].originalName).toBe('ZWIEBELN ROT');
    expect(r.items[0].quantity).toBe(2);
    expect(r.items[0].unitPriceCents).toBe(129);
  });

  it('reconciles the real ALDI receipt structure to its printed total', () => {
    // Mirrors the actual receipt: count rows above their products, one Pfand.
    const r = normalizeExtraction({
      store: 'ALDI', date: '2026-11-23', total: '48,23',
      items: [
        { original: '2 x 0,99 €', english: '', line_total: '1,98' },
        { original: 'KARTOFFELCHIPS GESALZE', english: 'Chips', line_total: '1,98' },
        { original: '0,946 kg x 1,29 €/kg', english: '', line_total: '1,22' },
        { original: 'BANANEN', english: 'Bananas', line_total: '1,22' },
        { original: 'CHAMPIGNONS WEISS 400G', english: 'Mushrooms', line_total: '1,99' },
        { original: 'KIDNEY-BOHNEN', english: 'Kidney beans', line_total: '0,69' },
        { original: 'PESTO ROSSO 190G', english: 'Pesto', line_total: '0,99' },
        { original: 'ZWIEBELN ROT', english: 'Red onions', line_total: '1,29' },
        { original: '2 x 1,29 €', english: '', line_total: '2,58' },
        { original: 'GEFLÜGEL-AUFSCHNITT -Q', english: 'Poultry cold cuts', line_total: '2,58' },
        { original: 'GUTFRIED GEFL./HÄHN. F', english: 'Poultry', line_total: '3,69' },
        { original: 'RINDERHACKFLEI. XXL -', english: 'Minced beef', line_total: '8,79' },
        { original: 'HÄHN.-SCHNITTE, PAN. 4', english: 'Chicken schnitzel', line_total: '2,99' },
        { original: 'HÄHN. BRU.-F.TEILS-QS', english: 'Chicken breast', line_total: '8,49' },
        { original: '2 x 0,89 €', english: '', line_total: '1,78' },
        { original: 'BUTTERTOAST', english: 'Butter toast', line_total: '1,78' },
        { original: '2 x 0,85 €', english: '', line_total: '1,70' },
        { original: 'FETTARME MILCH, 1,5%', english: 'Low-fat milk', line_total: '1,70' },
        { original: 'COCA COLA', english: 'Cola', line_total: '0,99' },
        { original: 'PFANDWERT', english: 'Deposit', line_total: '0,25' },
        { original: 'SPEKULATIUSCREME', english: 'Speculoos spread', line_total: '1,99' },
        { original: 'MOZZARELLA GERIEBEN', english: 'Grated mozzarella', line_total: '1,79' },
        { original: 'MOZZARELLA 125G', english: 'Mozzarella', line_total: '0,89' },
        { original: 'GOUDA JUNG, 250G', english: 'Young gouda', line_total: '1,65' },
        { original: 'EIER AUS BÖDENHALT, 10', english: 'Eggs (10)', line_total: '2,49' },
        { original: 'ZU ZAHLEN', english: 'To pay', line_total: '48,23' },
      ],
      adjustments: [{ kind: 'discount', label: 'MWST 7,00%', amount: '0,65' }],
    });

    const itemSum = r.items.reduce((s, i) => s + i.lineTotalCents, 0);
    const adjSum = r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(r.totalCents).toBe(4823);
    expect(itemSum + adjSum).toBe(4823);
  });

  it('reconciles an ALDI receipt with OCR ")" digit noise and three deposits', () => {
    // Mirrors a real receipt where the OCR renders "0" as ")" ("),25", "),99")
    // and where there are three separate deposits (0,25 + 0,25 + 0,75).
    const r = normalizeExtraction({
      store: 'ALDI', total: '30,35',
      items: [
        { original: 'COCA COLA', english: 'Cola', line_total: '1,69' },
        { original: 'PFANDWERT ),25', english: 'Deposit', line_total: '0,25' },
        { original: 'CC ZERO/LIGHT', english: 'Cola Zero', line_total: '1,69' },
        { original: 'PFANDWERT ),25', english: 'Deposit', line_total: '0,25' },
        { original: '2 x ),99 €', english: '', line_total: '1,98' },
        { original: 'KARTOFFELCHIPS GESALZE', english: 'Chips', line_total: '1,98' },
        { original: '3 x ),89 €', english: '', line_total: '2,67' },
        { original: 'BRINKHOFF PILSENER', english: 'Pilsener', line_total: '2,67' },
        { original: '3 x ),25 €', english: '', line_total: '0,75' },
        { original: 'PFANDWERT ),25', english: 'Deposit', line_total: '0,75' },
        { original: '2 x ),89 €', english: '', line_total: '1,78' },
        { original: 'VOLLKORNTOAST', english: 'Wholegrain toast', line_total: '1,78' },
        { original: 'CHAMPIGNON WEISS 400G', english: 'Mushrooms', line_total: '1,99' },
        { original: 'FETTARME M.LCH, 1,5%', english: 'Low-fat milk', line_total: '0,85' },
        { original: '2 x 1,29 €', english: '', line_total: '2,58' },
        { original: 'GEFLÜGEL-AUFSCHNITT', english: 'Poultry cold cuts', line_total: '2,58' },
        { original: 'WRAPS WEIZ.N', english: 'Wraps', line_total: '2,69' },
        { original: 'GEFLÜGEL-FLEISCHWURST', english: 'Poultry sausage', line_total: '1,19' },
        { original: 'ALDI TALK STARTER SET', english: 'SIM starter set', line_total: '9,99' },
        { original: 'ZU ZAHLEN', english: 'To pay', line_total: '30,35' },
        { original: '0 0,00%', english: '', line_total: '9,99' },
        { original: 'Seriennr.: 00755***2963', english: '', line_total: '9,19' },
      ],
      adjustments: [{ kind: 'discount', label: 'MWST 7,00%', amount: '0,85' }],
    });

    const itemSum = r.items.reduce((s, i) => s + i.lineTotalCents, 0);
    const adjSum = r.adjustments.reduce((s, a) => s + a.amountCents, 0);

    expect(r.totalCents).toBe(3035);
    expect(itemSum + adjSum).toBe(3035);
    // All three deposits survive.
    const pfand = r.adjustments.filter((a) => a.kind === 'pfand');
    expect(pfand).toHaveLength(3);
    expect(pfand.reduce((s, a) => s + a.amountCents, 0)).toBe(125);
    // ALDI TALK metadata lines are not products.
    expect(r.items.some((i) => /seriennr|zu zahlen|0,00%/i.test(i.originalName))).toBe(false);
  });
});

describe('tax and Pfand handling in extraction', () => {
  it('ignores MWST lines instead of counting them as discounts', () => {
    const r = normalizeExtraction({
      store: 'ALDI', total: '10,00',
      items: [{ original: 'Brot', english: 'Bread', line_total: '10,00' }],
      adjustments: [
        { kind: 'discount', label: 'MWST 7,00%', amount: '0,65' },
        { kind: 'discount', label: 'MWST-BETRAG', amount: '0,19' },
      ],
    });
    expect(r.adjustments).toHaveLength(0);
    expect(r.warnings.some((w) => w.includes('MWST'))).toBe(true);
  });

  it('ignores VAT lines that arrive as items too', () => {
    const r = normalizeExtraction({
      store: 'X', total: '5,00',
      items: [
        { original: 'Milch', english: 'Milk', line_total: '5,00' },
        { original: 'Zu zahlen', english: 'To pay', line_total: '5,00' },
      ],
      adjustments: [],
    });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].originalName).toBe('Milch');
  });

  it('moves a Pfand product line into adjustments', () => {
    const r = normalizeExtraction({
      store: 'ALDI', total: '3,00',
      items: [
        { original: 'COCA COLA', english: 'Cola', quantity: '2', unit_price: '1,00', line_total: '2,00' },
        { original: 'PFANDWERT (0,25', english: 'Deposit', line_total: '0,50' },
      ],
      adjustments: [],
    });
    expect(r.items).toHaveLength(1);
    expect(r.adjustments).toEqual([{ kind: 'pfand', label: 'PFANDWERT (0,25', amountCents: 50 }]);
  });

  it('keeps separate deposits that share the same amount', () => {
    // A real receipt has several 0,25 € deposits. They must never be merged.
    const r = normalizeExtraction({
      store: 'ALDI', total: '3,88',
      items: [
        { original: 'COCA COLA', english: 'Cola', line_total: '1,69' },
        { original: 'PFANDWERT', english: 'Deposit', line_total: '0,25' },
        { original: 'CC ZERO', english: 'Cola Zero', line_total: '1,69' },
        { original: 'PFANDWERT', english: 'Deposit', line_total: '0,25' },
      ],
      adjustments: [],
    });
    const pfand = r.adjustments.filter((a) => a.kind === 'pfand');
    expect(pfand).toHaveLength(2);
    expect(pfand.reduce((s, a) => s + a.amountCents, 0)).toBe(50);
  });

  it('prefers deposit lines over deposit adjustments instead of summing both', () => {
    // Same deposits reported twice (once as lines, once as adjustments): the
    // line entries are authoritative, so the total stays correct.
    const r = normalizeExtraction({
      store: 'ALDI', total: '2,25',
      items: [
        { original: 'COCA COLA', english: 'Cola', line_total: '2,00' },
        { original: 'Pfandwert', english: 'Deposit', line_total: '0,25' },
      ],
      adjustments: [{ kind: 'pfand', label: 'Pfandwert', amount: '0,25' }],
    });
    expect(r.adjustments).toHaveLength(1);
    expect(r.adjustments[0].amountCents).toBe(25);
    expect(r.warnings.some((w) => w.toLowerCase().includes('already listed'))).toBe(true);
  });

  it('models the ALDI failure: VAT + duplicate Pfand must not inflate the total', () => {
    const r = normalizeExtraction({
      store: 'ALDI', total: '3,98',
      items: [
        { original: 'BUTTERTOAST', english: 'Butter toast', quantity: '2', unit_price: '0,89', line_total: '1,78' },
        { original: 'FETTARME MILCH, 1,5%', english: 'Low-fat milk', line_total: '1,70' },
        { original: 'PFANDWERT (0,25', english: 'Deposit', line_total: '0,50' },
      ],
      adjustments: [
        { kind: 'discount', label: 'MWST 7,00%', amount: '0,26' },
        { kind: 'discount', label: 'MWST-BETRAG', amount: '0,02' },
        { kind: 'pfand', label: 'Pfandwert', amount: '0,50' },
      ],
    });
    const itemSum = r.items.reduce((s, i) => s + i.lineTotalCents, 0);
    const adjSum = r.adjustments.reduce((s, a) => s + a.amountCents, 0);
    expect(itemSum + adjSum).toBe(r.totalCents); // 1,78 + 1,70 + 0,50
    expect(r.totalCents).toBe(398);
  });
});
