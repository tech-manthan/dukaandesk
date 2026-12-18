import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { GST_RATES, STATE_CODES, type LineItemInput } from '@dukaandesk/shared'
import { useCurrentMe } from '~/components/AppShell'
import { ContactPicker, type Contact } from '~/components/shared'
import { Button, Card, Chip, ErrorBox, Field, Input, Modal, Notice, PageHeader, Segmented, Select, Textarea, toast, toastError, useDebounced } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { isOn } from '~/lib/flags'
import { addDays, amountInWords, gstLabel, inr, localTotals, paiseToInput, parseRupees, todayIST } from '~/lib/format'

interface Search { kind?: 'quote' | 'invoice'; contact?: string; deal?: string }
export const Route = createFileRoute('/_app/documents/new')({
  validateSearch: (s: Record<string, unknown>): Search => ({
    kind: s.kind === 'quote' ? 'quote' : 'invoice',
    contact: typeof s.contact === 'string' && /^[0-9a-f-]{36}$/.test(s.contact) ? s.contact : undefined,
    deal: typeof s.deal === 'string' && /^[0-9a-f-]{36}$/.test(s.deal) ? s.deal : undefined,
  }),
  component: Editor,
})

interface Row { name: string; hsn: string; qty: string; unit: string; rate: string; discount: string; gst: string; productId?: string }
interface Product { id: string; name: string; sku?: string; hsn?: string; unit?: string; kind: string; price_paise: number; gst_rate: number; stock?: number }
interface Preview {
  totals: { items: Array<{ taxablePaise: number; totalPaise: number }>; interState: boolean; subtotalPaise: number; discountPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; roundOffPaise: number; totalPaise: number; hsnSummary: Array<{ hsn: string; rate: number; taxablePaise: number; taxPaise: number }> }
  place_of_supply: string; seller_state: string; coupon_code?: string | null; coupon_off_pct?: number; points_used?: number; total_in_words: string
}
/** Taxable amount of one editor row (before GST), for the Amount column. */
export function rowAmount(r: Pick<Row, 'qty' | 'rate' | 'discount'>): number {
  const qty = Number(r.qty), rate = parseRupees(r.rate) ?? 0, disc = Number(r.discount || 0)
  if (!Number.isFinite(qty) || !Number.isFinite(disc)) return 0
  const gross = Math.round(qty * rate)
  return gross - Math.round((gross * disc) / 100)
}
const blank = (): Row => ({ name: '', hsn: '', qty: '1', unit: 'pcs', rate: '', discount: '', gst: '18' })

/** Turns editor rows into API line items; rows without a name are left out. Returns errors by row. */
export function rowsToItems(rows: Row[]): { items: LineItemInput[]; errors: Record<number, string> } {
  const items: LineItemInput[] = []
  const errors: Record<number, string> = {}
  rows.forEach((r, i) => {
    if (!r.name.trim()) { if (r.rate || r.hsn) errors[i] = 'Item needs a name'; return }
    const qty = Number(r.qty)
    const rate = parseRupees(r.rate)
    const disc = r.discount ? Number(r.discount) : 0
    const gst = Number(r.gst)
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1e6) errors[i] = 'Quantity must be above 0'
    else if (rate === null || rate < 0) errors[i] = 'Enter a rate in rupees'
    else if (!Number.isFinite(disc) || disc < 0 || disc > 100) errors[i] = 'Discount is 0 to 100%'
    else if (!(GST_RATES as readonly number[]).includes(gst)) errors[i] = 'Pick a GST rate'
    else if (r.hsn && !/^\d{4,8}$/.test(r.hsn)) errors[i] = 'HSN/SAC is 4 to 8 digits'
    if (errors[i]) return
    items.push({ name: r.name.trim(), hsn: r.hsn || undefined, qty, unit: r.unit || undefined, ratePaise: rate!, discountPct: disc || undefined, gstRate: gst, productId: r.productId })
  })
  return { items, errors }
}

function Editor() {
  const me = useCurrentMe()
  const s = Route.useSearch()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [kind, setKind] = useState<'quote' | 'invoice'>(s.kind ?? 'invoice')
  const [who, setWho] = useState<{ id: string; name: string; state_code?: string | null; gstin?: string | null } | null>(null)
  const seller = me.tenant.state_code || '07'
  const [pos, setPos] = useState(seller)
  const [issue, setIssue] = useState(todayIST())
  const terms = Number(me.tenant.settings?.payment_terms_days ?? 15)
  const [due, setDue] = useState(addDays(todayIST(), Number.isFinite(terms) ? terms : 15))
  const [rows, setRows] = useState<Row[]>([blank()])
  const [notes, setNotes] = useState('')
  const [termsText, setTermsText] = useState('')
  const [coupon, setCoupon] = useState('')
  const [points, setPoints] = useState('')
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [rowErrs, setRowErrs] = useState<Record<number, string>>({})
  const [catalog, setCatalog] = useState(false)

  const preset = useQuery({ queryKey: ['contact', s.contact], queryFn: () => api.get<Contact>(p`/contacts/${s.contact!}`), enabled: !!s.contact })
  useEffect(() => { if (preset.data && !who) { setWho(preset.data); if (preset.data.state_code) setPos(preset.data.state_code) } }, [preset.data])  // eslint-disable-line react-hooks/exhaustive-deps

  const { items, errors } = useMemo(() => rowsToItems(rows), [rows])
  const local = useMemo(() => localTotals(items, seller, pos), [items, seller, pos])
  const payload = useMemo(() => ({
    kind, contact_id: who?.id, deal_id: s.deal, items, issue_date: issue, due_date: kind === 'invoice' ? due || null : null, place_of_supply: pos,
    notes: notes.trim() || null, terms: termsText.trim() || null, coupon_code: coupon.trim().toUpperCase() || undefined, redeem_points: points ? Number(points) : undefined,
  }), [kind, who, s.deal, items, issue, due, pos, notes, termsText, coupon, points])
  const dPayload = useDebounced(payload, 400)
  const preview = useQuery({
    // The API needs the customer (their state decides CGST/SGST or IGST), so until one is picked the
    // card shows the instant local estimate only.
    queryKey: ['doc-preview', dPayload], enabled: dPayload.items.length > 0 && !!dPayload.contact_id,
    queryFn: () => api.post<Preview>('/documents/preview', dPayload),
    placeholderData: (prev) => prev,
    retry: false,
  })
  const tot = preview.data && JSON.stringify(dPayload) === JSON.stringify(payload) ? preview.data.totals : null
  const show = tot ?? local

  const save = useMutation({
    mutationFn: (status: string) => api.post<{ id: string }>('/documents', { ...payload, status }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['documents'] }); toast(`${kind === 'quote' ? 'Quote' : 'Invoice'} saved`); navigate({ to: '/documents/$id', params: { id: r.id } }) },
    onError: toastError,
  })
  function submit(status: string) {
    const e: Record<string, string> = {}
    if (!who) e.contact = 'Pick a customer'
    if (!items.length) e.items = 'Add at least one item'
    if (!/^\d{4}-\d{2}-\d{2}$/.test(issue)) e.issue = 'Pick a date'
    if (kind === 'invoice' && due && due < issue) e.due = 'Due date is before the invoice date'
    if (points && (!Number.isInteger(Number(points)) || Number(points) < 0)) e.points = 'Whole points only'
    setErrs(e); setRowErrs(errors)
    if (!Object.keys(e).length && !Object.keys(errors).length) save.mutate(status)
  }
  const setRow = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))

  return (
    <>
      <PageHeader title={kind === 'quote' ? 'New quote' : 'New GST invoice'} sub="Your logo, GSTIN and terms are filled in from Settings."
        actions={<>
          <Segmented value={kind} onChange={setKind} label="Document" options={[{ value: 'quote', label: 'Quote' }, { value: 'invoice', label: 'Invoice' }]} />
          <Button busy={save.isPending} onClick={() => submit('draft')}>Save draft</Button>
          <Button variant="primary" busy={save.isPending} onClick={() => submit(kind === 'quote' ? 'sent' : 'issued')}>{kind === 'quote' ? 'Save quote' : 'Issue invoice'}</Button>
        </>} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_380px]">
        <div className="flex flex-col gap-4">
          <Card title={kind === 'quote' ? 'Quote details' : 'Invoice details'}>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="md:col-span-2"><ContactPicker value={who} required error={errs.contact} onChange={(c) => { setWho(c); if (c?.state_code) setPos(c.state_code) }} /></div>
              <Field label="Customer GSTIN" hint={who?.gstin ? `State ${STATE_CODES[who.gstin.slice(0, 2)] ?? ''}` : 'Not registered: B2C bill'}><Input value={who?.gstin ?? ''} readOnly className="bg-ground" /></Field>
              <Field label="Place of supply" hint={pos === seller ? 'Same state: CGST + SGST' : 'Other state: IGST'}>
                <Select value={pos} onChange={(e) => setPos(e.target.value)}>{Object.entries(STATE_CODES).sort((a, b) => a[1].localeCompare(b[1])).map(([c, n]) => <option key={c} value={c}>{n} ({c})</option>)}</Select>
              </Field>
              <Field label={kind === 'quote' ? 'Quote date' : 'Invoice date'} error={errs.issue}><Input type="date" value={issue} onChange={(e) => setIssue(e.target.value)} /></Field>
              {kind === 'invoice' && <Field label="Due date" error={errs.due}><Input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>}
            </div>
          </Card>
          <Card title="Items" actions={isOn(me.flags, 'catalogue') ? <Button small icon="box" onClick={() => setCatalog(true)}>Add item from catalogue</Button> : undefined}>
            {errs.items && <div className="mb-2 text-[13px] text-bad">{errs.items}</div>}
            <div className="overflow-x-auto">
              <table className="t">
                <thead><tr><th>Item</th><th>HSN/SAC</th><th>Qty</th><th>Unit</th><th>Rate (₹)</th><th>Disc %</th><th>GST</th><th className="n">Amount</th><th /></tr></thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      <td className="min-w-[200px]"><Input aria-label="Item name" value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} maxLength={200} />{rowErrs[i] && <div className="mt-0.5 text-[12px] text-bad">{rowErrs[i]}</div>}</td>
                      <td><Input aria-label="HSN" value={r.hsn} onChange={(e) => setRow(i, { hsn: e.target.value.replace(/\D/g, '') })} maxLength={8} className="w-[90px]" /></td>
                      <td><Input aria-label="Quantity" value={r.qty} inputMode="decimal" onChange={(e) => setRow(i, { qty: e.target.value })} className="w-[64px]" /></td>
                      <td><Input aria-label="Unit" value={r.unit} onChange={(e) => setRow(i, { unit: e.target.value })} maxLength={10} className="w-[64px]" /></td>
                      <td><Input aria-label="Rate" value={r.rate} inputMode="decimal" onChange={(e) => setRow(i, { rate: e.target.value })} className="w-[100px]" /></td>
                      <td><Input aria-label="Discount" value={r.discount} inputMode="decimal" onChange={(e) => setRow(i, { discount: e.target.value })} className="w-[60px]" /></td>
                      <td><Select aria-label="GST rate" value={r.gst} onChange={(e) => setRow(i, { gst: e.target.value })} className="w-[80px]">{GST_RATES.map((g) => <option key={g} value={String(g)}>{g}%</option>)}</Select></td>
                      <td className="n">{inr(rowAmount(r))}</td>
                      <td><button type="button" aria-label="Remove item" className="text-[13px] text-bad" onClick={() => setRows(rows.length > 1 ? rows.filter((_, j) => j !== i) : [blank()])}>✕</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Button small icon="plus" className="mt-2" onClick={() => setRows([...rows, blank()])}>Add line</Button>
          </Card>
          <Card title="More">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {isOn(me.flags, 'loyalty') && <Field label="Coupon code" hint={preview.data?.coupon_code ? `${preview.data.coupon_off_pct ?? ''}% off applied` : undefined}><Input value={coupon} onChange={(e) => setCoupon(e.target.value)} maxLength={30} className="uppercase" /></Field>}
              {isOn(me.flags, 'loyalty') && kind === 'invoice' && <Field label="Redeem loyalty points" error={errs.points} hint={preview.data?.points_used ? `${preview.data.points_used} points used` : undefined}><Input value={points} onChange={(e) => setPoints(e.target.value.replace(/\D/g, ''))} inputMode="numeric" maxLength={7} /></Field>}
              <Field label="Note on the bill"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder="Free installation. Warranty as per company terms." /></Field>
              <Field label="Terms"><Textarea value={termsText} onChange={(e) => setTermsText(e.target.value)} maxLength={2000} placeholder="Goods once sold can be exchanged within 7 days." /></Field>
            </div>
          </Card>
        </div>
        <div className="flex flex-col gap-4 xl:sticky xl:top-[80px] xl:self-start">
          <Card title="Total with GST" sub={tot ? 'Checked by the server' : !who ? 'Estimate · pick a customer to check it' : 'Working out…'}>
            <div className="font-display text-[30px] font-semibold money">{inr(show.totalPaise, { decimals: false })}</div>
            {preview.data?.total_in_words && tot ? <div className="text-[12px] text-muted">{preview.data.total_in_words}</div> : <div className="text-[12px] text-muted">{amountInWords(show.totalPaise)}</div>}
            <table className="mt-3 w-full text-[14px]">
              <tbody>
                <tr><td className="py-0.5 text-muted">Items</td><td className="text-right money">{inr(show.subtotalPaise)}</td></tr>
                {show.discountPaise > 0 && <tr><td className="py-0.5 text-muted">Discount</td><td className="text-right money">− {inr(show.discountPaise)}</td></tr>}
                <tr><td className="py-0.5 text-muted">Taxable value</td><td className="text-right money">{inr(show.taxablePaise)}</td></tr>
                {show.interState ? <tr><td className="py-0.5 text-muted">IGST</td><td className="text-right money">{inr(show.igstPaise)}</td></tr> : <>
                  <tr><td className="py-0.5 text-muted">CGST</td><td className="text-right money">{inr(show.cgstPaise)}</td></tr>
                  <tr><td className="py-0.5 text-muted">SGST</td><td className="text-right money">{inr(show.sgstPaise)}</td></tr></>}
                {show.roundOffPaise !== 0 && <tr><td className="py-0.5 text-muted">Round off</td><td className="text-right money">{inr(show.roundOffPaise)}</td></tr>}
              </tbody>
            </table>
            <div className="mt-2"><Chip tone="teal">{gstLabel(show)}</Chip></div>
            {preview.error && <div className="mt-2"><ErrorBox error={preview.error} /></div>}
          </Card>
          {show.hsnSummary.length > 0 && (
            <Card title="Tax by HSN" pad={false}>
              <table className="t"><thead><tr><th>HSN</th><th>Rate</th><th className="n">Taxable</th><th className="n">Tax</th></tr></thead>
                <tbody>{show.hsnSummary.map((h, i) => <tr key={i}><td>{h.hsn || '—'}</td><td>{h.rate}%</td><td className="n">{inr(h.taxablePaise)}</td><td className="n">{inr(h.taxPaise)}</td></tr>)}</tbody></table>
            </Card>
          )}
          {!me.tenant.gstin && <Notice tone="amber">Add your GSTIN in Settings so it prints on your bills.</Notice>}
        </div>
      </div>
      {isOn(me.flags, 'catalogue') && <CatalogPicker open={catalog} onClose={() => setCatalog(false)} onPick={(pr) => {
        const row: Row = { name: pr.name, hsn: pr.hsn ?? '', qty: '1', unit: pr.unit ?? 'pcs', rate: paiseToInput(pr.price_paise), discount: '', gst: String(Number(pr.gst_rate)), productId: pr.id }
        setRows((rs) => (rs.length === 1 && !rs[0]!.name ? [row] : [...rs, row]))
      }} />}
    </>
  )
}

function CatalogPicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (p: Product) => void }) {
  const [q, setQ] = useState('')
  const dq = useDebounced(q.trim(), 250)
  const res = useQuery({ queryKey: ['products', 'pick', dq], queryFn: () => api.get<Paged<Product>>('/products', { q: dq || undefined, active: 'true', limit: 20 }), enabled: open })
  return (
    <Modal open={open} onClose={onClose} title="Add from catalogue">
      <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search products and services" maxLength={80} aria-label="Search products" />
      <div className="mt-2 max-h-[360px] overflow-y-auto">
        {(res.data?.items ?? []).map((pr) => (
          <button key={pr.id} type="button" onClick={() => { onPick(pr); onClose() }} className="flex w-full items-center justify-between border-b border-line px-2 py-2 text-left hover:bg-ground">
            <span><span className="font-semibold">{pr.name}</span><span className="block text-[12px] text-muted">HSN {pr.hsn ?? '—'} · GST {Number(pr.gst_rate)}%{pr.kind === 'product' ? ` · ${Number(pr.stock ?? 0)} in stock` : ''}</span></span>
            <span className="font-semibold money">{inr(pr.price_paise)}</span>
          </button>
        ))}
        {res.data?.items.length === 0 && <div className="p-3 text-[13px] text-muted">Nothing matches.</div>}
      </div>
    </Modal>
  )
}
