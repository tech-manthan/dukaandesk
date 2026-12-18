import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { FEATURES, resolveFlags, dependents, rolloutBucket } from '../src/features';
import { PLANS } from '../src/plans';
import { computeGst, isValidGSTIN, documentNumber } from '../src/gst';
import { amountInWords, formatINR } from '../src/money';
import catalog from '../src/catalog.json';

const cases = JSON.parse(readFileSync(new URL('../testdata/gst_cases.json', import.meta.url), 'utf8'));

describe('catalog', () => {
  it('has 30 numbered modules and matches catalog.json used by the Go API', () => {
    expect(FEATURES).toHaveLength(30);
    expect(catalog.features.map((f: any) => [f.key, f.dependsOn])).toEqual(FEATURES.map((f) => [f.key, f.dependsOn]));
    expect(catalog.plans.map((p: any) => p.features)).toEqual(PLANS.map((p) => p.features));
  });
  it('resolves plan, overrides and dependencies', () => {
    const m = resolveFlags({ planFeatures: ['contacts', 'invoicing', 'payments', 'customer_portal'], overrides: { invoicing: false } });
    expect(m.contacts).toBe(true);
    expect(m.payments).toBe(false);
    expect(m.customer_portal).toBe(false);
    expect(dependents('invoicing')).toEqual(expect.arrayContaining(['payments', 'customer_portal']));
  });
  it('global switch wins', () => {
    const m = resolveFlags({ planFeatures: ['contacts', 'whatsapp'], overrides: {}, global: { whatsapp: { enabled: false } } });
    expect(m.whatsapp).toBe(false);
    expect(rolloutBucket('a', 'b')).toBeGreaterThanOrEqual(0);
  });
});

describe('gst (same cases as the Go tests)', () => {
  it('validates GSTIN', () => {
    for (const g of cases.gstin) expect(isValidGSTIN(g.gstin)).toBe(g.valid);
  });
  it('computes CGST/SGST/IGST', () => {
    for (const c of cases.compute) {
      const t = computeGst(c.items, c.seller, c.pos);
      for (const [k, v] of Object.entries(c.expect)) expect((t as any)[k], `${c.name} ${k}`).toBe(v);
    }
  });
  it('formats money and words', () => {
    for (const w of cases.words) expect(amountInWords(w.paise)).toBe(w.words);
    for (const w of cases.inr) expect(formatINR(w.paise)).toBe(w.text);
    expect(documentNumber('INV', 7, new Date(2027, 1, 10))).toBe('INV/202627/0007');
  });
});
