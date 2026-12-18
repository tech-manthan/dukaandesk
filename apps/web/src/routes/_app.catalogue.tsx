import { createFileRoute } from '@tanstack/react-router'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { GST_RATES } from '@dukaandesk/shared'
import { useCurrentMe } from '~/components/AppShell'
import { Pager } from '~/components/shared'
import { Button, Card, Chip, Empty, ErrorBox, Field, Input, Kpi, Loading, Modal, PageHeader, Segmented, Select, Toggle, toast, toastError, useDebounced } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { isQueued, listWithCache, writeOrQueue } from '~/lib/desktop'
import { can } from '~/lib/flags'
import { inr, paiseToInput, parseRupees } from '~/lib/format'

export const Route = createFileRoute('/_app/catalogue')({ component: Catalogue })

interface Product { id: string; name: string; sku?: string | null; hsn?: string | null; unit?: string | null; kind: 'product' | 'service'; price_paise: number; gst_rate: number; stock: number; low_stock_at?: number | null; active: boolean; branch_id?: string | null }
const LIMIT = 50

export function stockState(pr: Pick<Product, 'kind' | 'stock' | 'low_stock_at'>): { label: string; tone: 'green' | 'amber' | 'red' | 'gray' } {
  if (pr.kind === 'service') return { label: 'Service', tone: 'gray' }
  const s = Number(pr.stock ?? 0)
  if (s <= 0) return { label: 'Out of stock', tone: 'red' }
  if (pr.low_stock_at !== null && pr.low_stock_at !== undefined && s <= Number(pr.low_stock_at)) return { label: 'Low stock', tone: 'amber' }
  return { label: 'In stock', tone: 'green' }
}

function Catalogue() {
  const me = useCurrentMe()
  const [q, setQ] = useState('')
  const dq = useDebounced(q.trim(), 300)
  const [kind, setKind] = useState<'all' | 'product' | 'service'>('all')
  const [offset, setOffset] = useState(0)
  const [edit, setEdit] = useState<Product | 'new' | null>(null)
  const [stock, setStock] = useState<Product | null>(null)
  const query = { q: dq || undefined, kind: kind === 'all' ? undefined : kind, limit: LIMIT, offset }
  const list = useQuery({ queryKey: ['products', query], placeholderData: keepPreviousData, queryFn: () => listWithCache<Product>('products', () => api.get<Paged<Product>>('/products', query), dq || null) })
  const low = useQuery({ queryKey: ['products', 'low'], queryFn: () => api.get<Product[]>('/products-low-stock') })
  const items = list.data?.items ?? []
  const canDelete = can(me.permissions, me.user.role, 'delete')
  return (
    <>
      <PageHeader title="Products and stock" sub={`${list.data?.total ?? '…'} items · prices, HSN and GST used on your bills`}
        actions={<Button variant="add" icon="plus" onClick={() => setEdit('new')}>Add item</Button>} />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Kpi label="Items" value={list.data?.total ?? '—'} />
        <Kpi label="Low or out of stock" value={low.data?.length ?? '—'} tone={(low.data?.length ?? 0) > 0 ? 'bad' : undefined} hint="Reorder soon" />
        <Kpi label="Stock value (this page)" value={inr(items.filter((x) => x.kind === 'product').reduce((s, x) => s + Math.max(0, Number(x.stock)) * x.price_paise, 0))} />
        <Kpi label="Services" value={items.filter((x) => x.kind === 'service').length} />
      </div>
      {(low.data?.length ?? 0) > 0 && (
        <Card title="Low stock">
          <div className="flex flex-wrap gap-2">{low.data!.map((x) => <button key={x.id} type="button" onClick={() => setStock(x)} className="rounded-full border border-[#FDD68A] bg-[#FFF7E6] px-3 py-1 text-[13px] text-[#8F5009]">{x.name} · {Number(x.stock)} left</button>)}</div>
        </Card>
      )}
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <Input type="search" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0) }} placeholder="Search items or SKU" className="max-w-[280px]" maxLength={80} aria-label="Search items" />
          <Segmented value={kind} onChange={(v) => { setKind(v); setOffset(0) }} label="Kind" options={[{ value: 'all', label: 'All' }, { value: 'product', label: 'Products' }, { value: 'service', label: 'Services' }]} />
          {list.data?.offline && <Chip tone="amber">Offline · saved copy</Chip>}
        </div>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !items.length ? <Empty icon="box" title="No items" body="Add the products and services you sell." /> : (
          <table className="t">
            <thead><tr><th>Product or service</th><th>SKU</th><th>HSN/SAC</th><th className="n">Price</th><th>GST</th><th className="n">Stock</th><th>Status</th><th /></tr></thead>
            <tbody>{items.map((x) => {
              const st = stockState(x)
              return (
                <tr key={x.id}>
                  <td className="font-semibold">{x.name}{!x.active && <Chip small className="ml-1">Hidden</Chip>}</td><td>{x.sku ?? '—'}</td><td>{x.hsn ?? '—'}</td>
                  <td className="n">{inr(x.price_paise)}</td><td>{Number(x.gst_rate)}%</td><td className="n">{x.kind === 'product' ? `${Number(x.stock)} ${x.unit ?? ''}` : '—'}</td>
                  <td><Chip tone={st.tone}>{st.label}</Chip></td>
                  <td><div className="flex gap-1">{x.kind === 'product' && <Button small onClick={() => setStock(x)}>Stock</Button>}<Button small variant="ghost" onClick={() => setEdit(x)}>Edit</Button></div></td>
                </tr>
              )
            })}</tbody>
          </table>
        )}
        {list.data && <Pager offset={offset} limit={LIMIT} total={list.data.total} onChange={setOffset} />}
      </Card>
      <ProductForm target={edit} onClose={() => setEdit(null)} canDelete={canDelete} />
      <StockModal product={stock} onClose={() => setStock(null)} />
    </>
  )
}

function ProductForm({ target, onClose, canDelete }: { target: Product | 'new' | null; onClose: () => void; canDelete: boolean }) {
  const qc = useQueryClient()
  const pr = target && target !== 'new' ? target : null
  const hsn = useQuery({ queryKey: ['hsn'], queryFn: () => api.get<Array<{ code: string; name: string; gst_rate: number }>>('/hsn-codes'), staleTime: Infinity, enabled: !!target })
  const [f, setF] = useState({ name: '', sku: '', hsn: '', unit: 'pcs', kind: 'product', price: '', gst: '18', stock: '0', low: '', active: true })
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [last, setLast] = useState<unknown>(null)
  if (target !== last) {
    setLast(target)
    if (target) setF(pr ? { name: pr.name, sku: pr.sku ?? '', hsn: pr.hsn ?? '', unit: pr.unit ?? 'pcs', kind: pr.kind, price: paiseToInput(pr.price_paise), gst: String(Number(pr.gst_rate)), stock: String(Number(pr.stock)), low: pr.low_stock_at === null || pr.low_stock_at === undefined ? '' : String(Number(pr.low_stock_at)), active: pr.active }
      : { name: '', sku: '', hsn: '', unit: 'pcs', kind: 'product', price: '', gst: '18', stock: '0', low: '', active: true })
    setErrs({})
  }
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { name: f.name.trim(), sku: f.sku.trim() || null, hsn: f.hsn || null, unit: f.unit.trim() || null, kind: f.kind, price_paise: parseRupees(f.price), gst_rate: Number(f.gst), low_stock_at: f.low === '' ? null : Number(f.low), active: f.active }
      if (!pr) body.stock = Number(f.stock || 0)
      return pr ? writeOrQueue('products', 'update', pr.id, body, () => api.patch(p`/products/${pr.id}`, body)) : writeOrQueue('products', 'create', undefined, body, () => api.post('/products', body))
    },
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['products'] }); toast(isQueued(r) ? 'Saved offline; will sync later' : 'Item saved'); onClose() }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/products/${pr!.id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['products'] }); toast('Item deleted'); onClose() }, onError: toastError })
  function submit(e: FormEvent) {
    e.preventDefault()
    const er: Record<string, string> = {}
    if (f.name.trim().length < 2) er.name = 'Enter a name'
    const price = parseRupees(f.price)
    if (price === null || price < 0) er.price = 'Enter a price in rupees'
    if (f.hsn && !/^\d{4,8}$/.test(f.hsn)) er.hsn = '4 to 8 digits'
    if (!pr && f.kind === 'product' && !(Number(f.stock) >= 0)) er.stock = 'Stock can’t be negative'
    if (f.low !== '' && !(Number(f.low) >= 0)) er.low = 'Enter 0 or more'
    setErrs(er)
    if (!Object.keys(er).length) save.mutate()
  }
  return (
    <Modal open={!!target} onClose={onClose} title={pr ? 'Edit item' : 'Add item'}
      footer={<>{pr && canDelete && <Button variant="danger" className="mr-auto" busy={del.isPending} onClick={() => del.mutate()}>Delete</Button>}<Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save</Button></>}>
      <form noValidate onSubmit={submit} className="grid grid-cols-2 gap-3">
        <Field label="Kind" className="col-span-2"><Segmented value={f.kind} onChange={(v) => setF({ ...f, kind: v })} label="Kind" options={[{ value: 'product', label: 'Product' }, { value: 'service', label: 'Service' }]} /></Field>
        <Field label="Name" required error={errs.name} className="col-span-2"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={200} /></Field>
        <Field label="SKU"><Input value={f.sku} onChange={(e) => setF({ ...f, sku: e.target.value })} maxLength={40} /></Field>
        <Field label="HSN/SAC" error={errs.hsn}><Input value={f.hsn} list="dd-hsn" onChange={(e) => { const v = e.target.value.replace(/\D/g, ''); const h = hsn.data?.find((x) => x.code === v); setF({ ...f, hsn: v, gst: h ? String(h.gst_rate) : f.gst }) }} maxLength={8} /></Field>
        <datalist id="dd-hsn">{(hsn.data ?? []).map((h) => <option key={h.code} value={h.code}>{h.name} · {h.gst_rate}%</option>)}</datalist>
        <Field label="Price before GST (₹)" required error={errs.price}><Input value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} inputMode="decimal" maxLength={14} /></Field>
        <Field label="GST rate"><Select value={f.gst} onChange={(e) => setF({ ...f, gst: e.target.value })}>{GST_RATES.map((g) => <option key={g} value={String(g)}>{g}%</option>)}</Select></Field>
        <Field label="Unit"><Input value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} maxLength={10} /></Field>
        {f.kind === 'product' && !pr && <Field label="Opening stock" error={errs.stock}><Input type="number" min={0} value={f.stock} onChange={(e) => setF({ ...f, stock: e.target.value })} /></Field>}
        {f.kind === 'product' && <Field label="Warn when stock is at or below" error={errs.low}><Input type="number" min={0} value={f.low} onChange={(e) => setF({ ...f, low: e.target.value })} /></Field>}
        <div className="col-span-2 flex items-center gap-2 text-[14px]"><Toggle on={f.active} onChange={(v) => setF({ ...f, active: v })} label="Show in catalogue" /> Show in catalogue and on bills</div>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}

function StockModal({ product, onClose }: { product: Product | null; onClose: () => void }) {
  const qc = useQueryClient()
  const [dir, setDir] = useState<'in' | 'out'>('in')
  const [qty, setQty] = useState('')
  const [note, setNote] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => api.post(p`/products/${product!.id}/stock`, { qty: (dir === 'in' ? 1 : -1) * Number(qty), note: note.trim() || undefined }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['products'] }); toast('Stock updated'); setQty(''); setNote(''); onClose() }, onError: toastError,
  })
  return (
    <Modal open={!!product} onClose={onClose} title={`Stock · ${product?.name ?? ''}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => { if (!(Number(qty) > 0)) setErr('Enter a quantity above 0'); else { setErr(null); save.mutate() } }}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <div className="text-[14px]">Now in stock: <b>{Number(product?.stock ?? 0)} {product?.unit ?? ''}</b></div>
        <Segmented value={dir} onChange={setDir} label="Direction" options={[{ value: 'in', label: 'Stock in (purchase)' }, { value: 'out', label: 'Stock out (damage, use)' }]} />
        <Field label="Quantity" error={err}><Input type="number" min={0} value={qty} onChange={(e) => setQty(e.target.value)} autoFocus /></Field>
        <Field label="Note"><Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Bill no. from supplier" /></Field>
      </div>
    </Modal>
  )
}
