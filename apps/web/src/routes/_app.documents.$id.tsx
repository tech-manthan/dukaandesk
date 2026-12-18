import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { DocFrame, useDocHtml } from '~/components/DocFrame'
import { Button, Card, Chip, ErrorBox, Field, Input, Loading, Modal, Notice, Select, StatusChip, Textarea, toast, toastError } from '~/components/ui'
import { api, p } from '~/lib/api'
import { desktop, isTauri } from '~/lib/desktop'
import { can, isOn } from '~/lib/flags'
import { fmtDate, fmtDateTime, inr, paiseToInput, parseRupees } from '~/lib/format'
import { safeHttpUrl, safeUpiUri } from '~/lib/url'

export const Route = createFileRoute('/_app/documents/$id')({ component: DocView })

interface Payment { id: string; amount_paise: number; method: string; status: string; paid_at?: string | null; created_at: string; link_url?: string | null; upi_uri?: string | null; provider_ref?: string | null }
interface DocDetail {
  id: string; kind: 'quote' | 'invoice'; number: string; status: string; contact_id: string; contact: { id: string; name: string; phone?: string; gstin?: string | null }
  issue_date: string; due_date?: string | null; total_paise: number; paid_paise: number; notes?: string | null; terms?: string | null; converted_from?: string | null
  payments: Payment[]; total_in_words: string; place_of_supply: string; seller_state: string
}

/** Next statuses the API allows from the current one. */
export function nextStatuses(kind: 'quote' | 'invoice', status: string): string[] {
  if (kind === 'quote') return ({ draft: ['sent', 'accepted', 'rejected'], sent: ['accepted', 'rejected'], accepted: ['rejected'] } as Record<string, string[]>)[status] ?? []
  return ({ draft: ['issued', 'cancelled'], issued: ['cancelled'], partial: ['cancelled'], overdue: ['cancelled'] } as Record<string, string[]>)[status] ?? []
}

function DocView() {
  const { id } = Route.useParams()
  const me = useCurrentMe()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const doc = useQuery({ queryKey: ['document', id], queryFn: () => api.get<DocDetail>(p`/documents/${id}`) })
  const html = useDocHtml(id)
  const [payOpen, setPayOpen] = useState(false)
  const [sent, setSent] = useState<{ message?: string; payment_link?: string; portal_link?: string } | null>(null)
  const [link, setLink] = useState<Payment | null>(null)
  const [edit, setEdit] = useState(false)
  const refresh = () => { qc.invalidateQueries({ queryKey: ['document', id] }); qc.invalidateQueries({ queryKey: ['doc-html', id] }); qc.invalidateQueries({ queryKey: ['documents'] }); qc.invalidateQueries({ queryKey: ['dues'] }) }
  const setStatus = useMutation({ mutationFn: (status: string) => api.patch(p`/documents/${id}`, { status }), onSuccess: () => { toast('Status updated'); refresh() }, onError: toastError })
  const convert = useMutation({ mutationFn: () => api.post<{ id: string }>(p`/documents/${id}/convert`, {}), onSuccess: (r) => { toast('Invoice made from quote'); qc.invalidateQueries({ queryKey: ['documents'] }); navigate({ to: '/documents/$id', params: { id: r.id } }) }, onError: toastError })
  const send = useMutation({ mutationFn: () => api.post<{ message?: string; payment_link?: string; portal_link?: string }>(p`/documents/${id}/send`, {}), onSuccess: (r) => { setSent(r); refresh() }, onError: toastError })
  const payLink = useMutation({ mutationFn: () => api.post<Payment>(p`/documents/${id}/payment-link`, {}), onSuccess: (r) => { setLink(r); refresh() }, onError: toastError })

  async function print() {
    try {
      const h = html.data ?? (await api.text(p`/documents/${id}/print`))
      if (isTauri()) { await desktop.printHtml(h); return }
      // Browser: print just the sandboxed frame (see styles.css). The HTML never runs in this page.
      document.body.classList.add('printing-doc')
      const done = () => { document.body.classList.remove('printing-doc'); window.removeEventListener('afterprint', done) }
      window.addEventListener('afterprint', done)
      window.print()
      setTimeout(done, 1000)
    } catch (e) { toastError(e) }
  }
  function download() {
    if (!html.data || !doc.data) return
    const blob = new Blob([html.data], { type: 'text/html' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = `${doc.data.number.replace(/[^A-Za-z0-9-]+/g, '-')}.html`; a.rel = 'noopener'
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }

  if (doc.isLoading) return <Loading />
  if (doc.error) return <ErrorBox error={doc.error} onRetry={() => doc.refetch()} />
  const d = doc.data!
  const due = Math.max(0, d.total_paise - d.paid_paise)
  const next = nextStatuses(d.kind, d.status).filter((s) => s !== 'cancelled' || can(me.permissions, me.user.role, 'delete'))
  return (
    <>
      <div className="no-print flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to="/documents" className="text-[13px] font-semibold">← Quotes & invoices</Link>
          <h1 className="m-0 flex items-center gap-2 text-[26px] font-semibold">{d.kind === 'quote' ? 'Quote' : 'Invoice'} {d.number} <StatusChip status={d.status} /></h1>
          <p className="m-0 text-[14px] text-muted">For <Link to="/contacts/$id" params={{ id: d.contact_id }}>{d.contact?.name}</Link> · {fmtDate(d.issue_date)}{d.due_date ? ` · due ${fmtDate(d.due_date)}` : ''}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button icon="print" onClick={print} disabled={!html.data}>Print</Button>
          <Button icon="download" onClick={download} disabled={!html.data}>Download</Button>
          {d.kind === 'quote' && d.status !== 'rejected' && <Button variant="primary" busy={convert.isPending} onClick={() => convert.mutate()}>Make invoice</Button>}
          {isOn(me.flags, 'whatsapp') && d.status !== 'cancelled' && <Button variant="whatsapp" icon="whatsapp" busy={send.isPending} onClick={() => send.mutate()}>Send on WhatsApp</Button>}
          {d.kind === 'invoice' && isOn(me.flags, 'payments') && due > 0 && d.status !== 'cancelled' && d.status !== 'draft' && <>
            <Button busy={payLink.isPending} onClick={() => payLink.mutate()}>Payment link</Button>
            <Button variant="add" onClick={() => setPayOpen(true)}>Record payment</Button>
          </>}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_320px]">
        <DocFrame html={html.data} loading={html.isLoading} error={html.error} title={`${d.kind} ${d.number}`} />
        <div className="no-print flex flex-col gap-4">
          <Card title="Summary">
            <div className="font-display text-[28px] font-semibold money">{inr(d.total_paise)}</div>
            <div className="text-[12px] text-muted">{d.total_in_words}</div>
            {d.kind === 'invoice' && <div className="mt-2 grid grid-cols-2 gap-2 text-[14px]"><div><div className="text-muted text-[12px]">Paid</div><b className="money text-ok">{inr(d.paid_paise)}</b></div><div><div className="text-muted text-[12px]">Still owed</div><b className={`money ${due ? 'text-bad' : ''}`}>{inr(due)}</b></div></div>}
            {next.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {next.map((s) => <Button key={s} small variant={s === 'cancelled' || s === 'rejected' ? 'danger' : 'secondary'} busy={setStatus.isPending} onClick={() => setStatus.mutate(s)}>Mark {s}</Button>)}
              </div>
            )}
            <Button small variant="ghost" className="mt-2" onClick={() => setEdit(true)}>Edit notes and dates</Button>
          </Card>
          {d.kind === 'invoice' && (
            <Card title="Payments" pad={false}>
              {!d.payments?.length ? <p className="m-0 px-4 pb-4 text-[13px] text-muted">No payments yet.</p> : (
                <table className="t"><tbody>{d.payments.map((pm) => (
                  <tr key={pm.id}><td><div className="font-semibold uppercase text-[12px]">{pm.method}</div><div className="text-[12px] text-muted">{fmtDateTime(pm.paid_at ?? pm.created_at)}</div></td><td><StatusChip status={pm.status} /></td><td className="n">{inr(pm.amount_paise)}</td></tr>
                ))}</tbody></table>
              )}
            </Card>
          )}
          {d.converted_from && <Notice>Made from quote. <Link to="/documents/$id" params={{ id: d.converted_from }}>Open the quote</Link></Notice>}
        </div>
      </div>
      <RecordPayment open={payOpen} onClose={() => setPayOpen(false)} doc={d} due={due} onDone={refresh} />
      <Modal open={!!sent} onClose={() => setSent(null)} title="Sent on WhatsApp">
        <div className="flex flex-col gap-2 text-[14px]">
          {sent?.message && <div className="whitespace-pre-wrap rounded-[10px] bg-[#D9FDD3] p-3">{sent.message}</div>}
          {safeHttpUrl(sent?.payment_link) && <div>Payment link: <a href={safeHttpUrl(sent!.payment_link)!} target="_blank" rel="noopener noreferrer" className="break-all">{sent!.payment_link}</a></div>}
          {safeHttpUrl(sent?.portal_link) && <div>Customer portal: <a href={safeHttpUrl(sent!.portal_link)!} target="_blank" rel="noopener noreferrer" className="break-all">{sent!.portal_link}</a></div>}
          <p className="m-0 text-[12px] text-muted">This build records WhatsApp messages in the outbox instead of sending them.</p>
        </div>
      </Modal>
      <Modal open={!!link} onClose={() => setLink(null)} title="Payment link">
        {link && (
          <div className="flex flex-col gap-2 text-[14px]">
            <div>Amount: <b>{inr(link.amount_paise)}</b></div>
            {safeHttpUrl(link.link_url) && <div className="break-all">Link: <a href={safeHttpUrl(link.link_url)!} target="_blank" rel="noopener noreferrer">{link.link_url}</a></div>}
            {safeUpiUri(link.upi_uri) && <div className="break-all text-[12px] text-muted">UPI: {link.upi_uri}</div>}
            <div className="flex gap-2">{safeHttpUrl(link.link_url) && <Button small onClick={() => navigator.clipboard?.writeText(link.link_url!).then(() => toast('Link copied'))}>Copy link</Button>}</div>
          </div>
        )}
      </Modal>
      <EditDoc open={edit} onClose={() => setEdit(false)} doc={d} onDone={refresh} />
    </>
  )
}

function RecordPayment({ open, onClose, doc, due, onDone }: { open: boolean; onClose: () => void; doc: DocDetail; due: number; onDone: () => void }) {
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState('upi')
  const [ref, setRef] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [last, setLast] = useState(false)
  if (open !== last) { setLast(open); if (open) { setAmount(paiseToInput(due)); setRef(''); setErr(null) } }
  const save = useMutation({
    mutationFn: () => api.post('/payments', { document_id: doc.id, contact_id: doc.contact_id, amount_paise: parseRupees(amount), method, reference: ref.trim() || undefined }),
    onSuccess: () => { toast('Payment recorded'); onDone(); onClose() },
    onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title={`Record payment for ${doc.number}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
        const a = parseRupees(amount)
        if (a === null || a <= 0) return setErr('Enter an amount above zero')
        if (a > due) return setErr(`That's more than the ${inr(due)} owed`)
        setErr(null); save.mutate()
      }}>Save payment</Button></>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Amount (₹)" error={err}><Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" maxLength={14} /></Field>
        <Field label="Paid by"><Select value={method} onChange={(e) => setMethod(e.target.value)}><option value="upi">UPI</option><option value="cash">Cash</option><option value="bank">Bank transfer</option><option value="card">Card</option><option value="cheque">Cheque</option></Select></Field>
        <Field label="Reference" hint="UTR, cheque number…" className="col-span-2"><Input value={ref} onChange={(e) => setRef(e.target.value)} maxLength={80} /></Field>
      </div>
    </Modal>
  )
}

function EditDoc({ open, onClose, doc, onDone }: { open: boolean; onClose: () => void; doc: DocDetail; onDone: () => void }) {
  const [notes, setNotes] = useState('')
  const [terms, setTerms] = useState('')
  const [due, setDue] = useState('')
  const [last, setLast] = useState(false)
  if (open !== last) { setLast(open); if (open) { setNotes(doc.notes ?? ''); setTerms(doc.terms ?? ''); setDue(doc.due_date?.slice(0, 10) ?? '') } }
  const save = useMutation({
    mutationFn: () => api.patch(p`/documents/${doc.id}`, { notes: notes.trim() || null, terms: terms.trim() || null, due_date: due || null }),
    onSuccess: () => { toast('Saved'); onDone(); onClose() }, onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Edit notes and dates" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        {doc.kind === 'invoice' && <Field label="Due date"><Input type="date" value={due} min={doc.issue_date} onChange={(e) => setDue(e.target.value)} /></Field>}
        <Field label="Note"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} /></Field>
        <Field label="Terms"><Textarea value={terms} onChange={(e) => setTerms(e.target.value)} maxLength={2000} /></Field>
        <p className="m-0 text-[12px] text-muted">Items and amounts can't change once a bill is saved. Cancel it and make a new one instead.</p>
      </div>
    </Modal>
  )
}
