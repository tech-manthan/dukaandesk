export const GST_RATES = [0, 0.1, 0.25, 1.5, 3, 5, 12, 18, 28] as const;

/** GST state codes (first two digits of a GSTIN). */
export const STATE_CODES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa',
  '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
};

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** Validates format and the checksum digit of a 15-character GSTIN. */
export function isValidGSTIN(gstin: string): boolean {
  const g = gstin.trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  if (!STATE_CODES[g.slice(0, 2)]) return false;
  return gstinChecksum(g.slice(0, 14)) === g[14];
}
export function gstinChecksum(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARS.indexOf(first14[i]);
    const prod = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(prod / 36) + (prod % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}
export const stateFromGSTIN = (g?: string | null) => (g && g.length >= 2 ? g.slice(0, 2) : undefined);

export interface LineItemInput {
  name: string;
  hsn?: string;
  qty: number;
  unit?: string;
  /** Price per unit in paise, before tax. */
  ratePaise: number;
  /** Discount percent on this line. */
  discountPct?: number;
  gstRate: number;
  productId?: string;
}
export interface LineItem extends LineItemInput {
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
}
export interface GstTotals {
  items: LineItem[];
  interState: boolean;
  subtotalPaise: number;
  discountPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
  totalPaise: number;
  /** Tax summary by HSN + rate, as required on invoices. */
  hsnSummary: Array<{ hsn: string; rate: number; taxablePaise: number; taxPaise: number }>;
}

/**
 * Computes GST. Intra-state supply (seller state == place of supply) splits tax into
 * CGST + SGST halves; inter-state supply charges IGST. Total is rounded to the rupee.
 */
export function computeGst(items: LineItemInput[], sellerState: string, placeOfSupply: string, opts: { roundOff?: boolean } = {}): GstTotals {
  const interState = !!sellerState && !!placeOfSupply && sellerState !== placeOfSupply;
  let subtotal = 0, discount = 0, taxable = 0, cgst = 0, sgst = 0, igst = 0;
  const hsn = new Map<string, { hsn: string; rate: number; taxablePaise: number; taxPaise: number }>();
  const out: LineItem[] = items.map((it) => {
    const gross = Math.round(it.qty * it.ratePaise);
    const disc = Math.round((gross * (it.discountPct ?? 0)) / 100);
    const tx = gross - disc;
    const tax = Math.round((tx * it.gstRate) / 100);
    let c = 0, s = 0, i = 0;
    if (interState) i = tax;
    else { c = Math.floor(tax / 2); s = tax - c; }
    subtotal += gross; discount += disc; taxable += tx; cgst += c; sgst += s; igst += i;
    const k = `${it.hsn ?? ''}|${it.gstRate}`;
    const h = hsn.get(k) ?? { hsn: it.hsn ?? '', rate: it.gstRate, taxablePaise: 0, taxPaise: 0 };
    h.taxablePaise += tx; h.taxPaise += tax; hsn.set(k, h);
    return { ...it, taxablePaise: tx, cgstPaise: c, sgstPaise: s, igstPaise: i, totalPaise: tx + tax };
  });
  const exact = taxable + cgst + sgst + igst;
  const total = opts.roundOff === false ? exact : Math.round(exact / 100) * 100;
  return {
    items: out, interState, subtotalPaise: subtotal, discountPaise: discount, taxablePaise: taxable,
    cgstPaise: cgst, sgstPaise: sgst, igstPaise: igst, roundOffPaise: total - exact, totalPaise: total,
    hsnSummary: [...hsn.values()],
  };
}

/** Financial year label for a date, e.g. 2026-27 (April to March). */
export function financialYear(d: Date = new Date()): string {
  const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}
/** Invoice numbers must be unique per financial year and at most 16 characters. */
export function documentNumber(prefix: string, seq: number, d: Date = new Date()): string {
  const fy = financialYear(d).replace('-', '');
  return `${prefix}/${fy}/${String(seq).padStart(4, '0')}`.slice(0, 16);
}
