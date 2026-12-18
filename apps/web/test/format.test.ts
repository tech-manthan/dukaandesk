import { describe, expect, it } from 'vitest'
import { addDays, fmtDate, fromLocalInput, gstLabel, inr, inrShort, isEmail, isPhone10, isPincode, isUpiVpa, localTotals, normPhone, paiseToInput, parseRupees, toLocalInput, todayIST } from '~/lib/format'
import { csvCell, toCsv } from '~/lib/csv'
import { safeHttpUrl, safeUpiUri } from '~/lib/url'

describe('money', () => {
  it('shows rupees with Indian grouping, paise only when present', () => {
    expect(inr(12345600)).toBe('₹1,23,456')
    expect(inr(12345650)).toBe('₹1,23,456.50')
    expect(inr(0)).toBe('₹0')
    expect(inr(null)).toBe('—')
    expect(inr(5000, { decimals: true })).toBe('₹50.00')
  })
  it('short form for tiles', () => {
    expect(inrShort(4_20_00_000_00)).toBe('₹4.2Cr')
    expect(inrShort(4_20_000_00)).toBe('₹4.2L')
    expect(inrShort(48_000_00)).toBe('₹48k')
    expect(inrShort(-1_50_000_00)).toBe('-₹1.5L')
  })
  it('parses typed rupees into paise', () => {
    expect(parseRupees('1,250.50')).toBe(125050)
    expect(parseRupees('₹ 999')).toBe(99900)
    expect(parseRupees('Rs. 10')).toBe(1000)
    expect(parseRupees('12.345')).toBeNull()
    expect(parseRupees('abc')).toBeNull()
    expect(parseRupees('1e5')).toBeNull()
    expect(parseRupees(12.5)).toBe(1250)
    expect(parseRupees('-20')).toBe(-2000)
  })
  it('round-trips paise to an input value', () => {
    expect(paiseToInput(125050)).toBe('1250.50')
    expect(paiseToInput(100000)).toBe('1000')
    expect(paiseToInput(5)).toBe('0.05')
    expect(parseRupees(paiseToInput(987654))).toBe(987654)
  })
})

describe('GST totals', () => {
  const items = [{ name: 'AC', qty: 2, ratePaise: 3000000, gstRate: 18, hsn: '8415' }, { name: '', qty: 0, ratePaise: 0, gstRate: 18 }]
  it('splits CGST/SGST inside the state and ignores blank rows', () => {
    const t = localTotals(items as any, '23', '23')
    expect(t.taxablePaise).toBe(6000000)
    expect(t.cgstPaise).toBe(540000)
    expect(t.sgstPaise).toBe(540000)
    expect(t.igstPaise).toBe(0)
    expect(t.totalPaise).toBe(7080000)
  })
  it('uses IGST across states', () => {
    const t = localTotals(items as any, '23', '27')
    expect(t.igstPaise).toBe(1080000)
    expect(t.cgstPaise).toBe(0)
  })
  it('labels the tax split', () => {
    expect(gstLabel(localTotals(items as any, '23', '23'))).toBe('CGST + SGST')
    expect(gstLabel(localTotals(items as any, '23', '27'))).toBe('IGST')
  })
})

describe('dates in India time', () => {
  it('does not shift a calendar date', () => { expect(fmtDate('2026-12-19')).toBe('19 Dec 2026') })
  it('today is the IST day even late in the UTC evening', () => { expect(todayIST(new Date('2026-12-18T21:00:00Z'))).toBe('2026-12-19') })
  it('adds days across months', () => { expect(addDays('2026-12-30', 3)).toBe('2027-01-02') })
  it('datetime-local inputs are IST', () => {
    expect(fromLocalInput('2026-12-21T11:00')).toBe('2026-12-21T05:30:00.000Z')
    expect(toLocalInput('2026-12-21T05:30:00Z')).toBe('2026-12-21T11:00')
    expect(fromLocalInput('nope')).toBeNull()
  })
})

describe('validators', () => {
  it('phones, emails, pincodes, UPI', () => {
    expect(isPhone10(normPhone('+91 98260 12345'))).toBe(true)
    expect(isPhone10('12345')).toBe(false)
    expect(isEmail('a@b.in')).toBe(true)
    expect(isEmail('a@b')).toBe(false)
    expect(isPincode('452001')).toBe(true)
    expect(isPincode('052001')).toBe(false)
    expect(isUpiVpa('shop@okaxis')).toBe(true)
    expect(isUpiVpa('shop okaxis')).toBe(false)
  })
})

describe('safe output', () => {
  it('CSV cells that look like formulas are defused', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`)
    expect(csvCell('@SUM(1)')).toBe("'@SUM(1)")
    expect(csvCell('-25')).toBe('-25')
    expect(toCsv([['a', 'b,c'], [1, null]])).toBe('a,"b,c"\r\n1,')
  })
  it('only http(s) and upi:// links pass', () => {
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull()
    expect(safeHttpUrl('data:text/html,hi')).toBeNull()
    expect(safeHttpUrl('https://x.in/pay')).toBe('https://x.in/pay')
    expect(safeUpiUri('upi://pay?pa=shop%40okaxis&am=10.00')).toBe('upi://pay?pa=shop%40okaxis&am=10.00')
    expect(safeUpiUri('upi://pay?pa=x"><script>')).toBeNull()
    expect(safeUpiUri('javascript:upi://pay?')).toBeNull()
  })
})
