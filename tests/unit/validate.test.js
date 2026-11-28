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

  it('counts a deposit reported twice only once', () => {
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
    expect(r.warnings.some((w) => w.toLowerCase().includes('duplicate pfand'))).toBe(true);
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
