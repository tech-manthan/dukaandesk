import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { DocFrame } from '~/components/DocFrame'
import { PublicLayout, type PublicBusiness } from '~/components/PublicLayout'
import { Button, Card, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, Notice, StatusChip, Tabs, Textarea, toastError } from '~/components/ui'
import { errorMessage, isApiError, p, publicApi } from '~/lib/api'
import { fmtDate, fmtDateTime, inr } from '~/lib/format'
import { useI18n } from '~/lib/i18n'
import { safeHttpUrl, safeUpiUri } from '~/lib/url'

// The token is the customer's key to this page, so the page asks search engines and other
// sites not to keep or pass it on (noindex + no-referrer on everything it links to).
export const Route = createFileRoute('/portal/$token')({
  head: () => ({ meta: [{ title: 'Your account · DukaanDesk' }, { name: 'robots', content: 'noindex, nofollow' }, { name: 'referrer', content: 'no-referrer' }] }),
  component: Portal,
})

interface PortalDoc { id: string; kind: 'quote' | 'invoice'; number: string; issue_date: string; due_date: string | null; total_paise: number; paid_paise: number; status: string }
interface PortalData {
  business: PublicBusiness; flags: Record<string, boolean>
  customer: { name: string; phone: string | null; loyalty_points: number | null; referral_code: string | null }
  documents?: PortalDoc[]; payments?: Array<{ amount_paise: number; method: string; paid_at: string; number: string | null }>
  tickets?: Array<{ id: string; number: string; subject: string; status: string; created_at: string }>
  appointments?: Array<{ id: string; starts_at: string; status: string; service: string | null }>
  contracts?: Array<{ title: string; kind: string; start_date: string; end_date: string; status: string }>
  khata_balance_paise?: number
}

/** What the customer still owes on their invoices (quotes and cancelled ones don't count). */
export function portalDue(docs: Array<Pick<PortalDoc, 'kind' | 'status' | 'total_paise' | 'paid_paise'>> = []) {
  return docs.filter((d) => d.kind === 'invoice' && d.status !== 'cancelled').reduce((s, d) => s + Math.max(0, d.total_paise - d.paid_paise), 0)
}

/** An expired link (410 link_expired): the customer can ask for a new one, which goes to the phone the shop has. */
function ExpiredLink({ token }: { token: string }) {
  const ask = useMutation({ mutationFn: () => publicApi.post<{ ok: boolean; message: string }>(p`/portal/${token}/new-link`, {}) })
  return (
    <Card>
      <h1 className="mt-0 text-[20px]">This link has expired</h1>
      {ask.data ? <Notice tone="green">{ask.data.message || 'If this link was yours, a new one is on its way to your phone.'}</Notice> : (<>
        <p className="text-muted">For your safety, links to this page stop working after a while. We can send a fresh link to the phone number the shop has for you.</p>
        {ask.error && <div className="mb-3"><Notice tone="red">{errorMessage(ask.error)}</Notice></div>}
        <Button variant="primary" busy={ask.isPending} onClick={() => ask.mutate()}>Send me a new link</Button>
      </>)}
    </Card>
  )
}

function Portal() {
  const { token } = Route.useParams()
  const { t } = useI18n()
  const qc = useQueryClient()
  const data = useQuery({ queryKey: ['portal', token], queryFn: () => publicApi.get<PortalData>(p`/portal/${token}`), retry: false })
  const [tab, setTab] = useState<'invoice' | 'quote' | 'payments'>('invoice')
  const [view, setView] = useState<PortalDoc | null>(null)
  const [pay, setPay] = useState<{ doc: PortalDoc; url: string | null; upi: string | null; amount: number } | null>(null)
  const [ticket, setTicket] = useState(false)
  const payLink = useMutation({
    mutationFn: (d: PortalDoc) => publicApi.post<{ url: string; upi_uri: string; amount_paise: number }>(p`/portal/${token}/documents/${d.id}/pay`, {}).then((r) => ({ doc: d, r })),
    onSuccess: ({ doc, r }) => setPay({ doc, url: safeHttpUrl(r.url), upi: safeUpiUri(r.upi_uri), amount: r.amount_paise }), onError: toastError,
  })
  const accept = useMutation({
    mutationFn: (d: PortalDoc) => publicApi.post(p`/portal/${token}/documents/${d.id}/accept`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['portal', token] }), onError: toastError,
  })
  if (data.isLoading) return <PublicLayout><Loading /></PublicLayout>
  if (data.error || !data.data) {
    const notFound = isApiError(data.error) && data.error.status === 404
    const expired = isApiError(data.error) && data.error.status === 410
    return <PublicLayout>{expired ? <ExpiredLink token={token} /> : notFound ? <Card><h1 className="mt-0 text-[20px]">This link doesn’t work</h1><p className="mb-0 text-muted">Ask the shop to send you a new link on WhatsApp.</p></Card> : <ErrorBox error={data.error} />}</PublicLayout>
  }
  const d = data.data
  const docs = d.documents ?? []
  const due = portalDue(docs)
  const openInvoices = docs.filter((x) => x.kind === 'invoice' && x.status !== 'cancelled' && x.total_paise > x.paid_paise)
  const waitingQuotes = docs.filter((x) => x.kind === 'quote' && x.status === 'sent')
  const rows = docs.filter((x) => x.kind === tab)
  return (
    <PublicLayout business={d.business} sub={`Customer portal for ${d.customer.name}`}>
      <h1 className="mb-1 mt-0 text-[24px]">{t('pub.portal.hello', { name: d.customer.name })}</h1>
      <p className="mt-0 text-muted">Your quotes, invoices, payments and service requests with {d.business.name}, in one place.</p>
      <div className="flex flex-col gap-4">
        {due > 0 && (
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div><div className="text-[18px] font-bold">{t('pub.portal.owe', { business: d.business.name, amount: inr(due) })}</div>
                <div className="text-[13px] text-muted">{openInvoices.map((x) => `${inr(x.total_paise - x.paid_paise)}${x.due_date ? ` due on ${fmtDate(x.due_date)}` : ''}`).join(' · ')}</div></div>
              {d.flags.payments && openInvoices[0] && <Button variant="primary" busy={payLink.isPending} onClick={() => payLink.mutate(openInvoices[0]!)}>{t('pub.portal.pay')} · {inr(openInvoices[0].total_paise - openInvoices[0].paid_paise)}</Button>}
            </div>
          </Card>
        )}
        {waitingQuotes.map((q) => (
          <Card key={q.id} title="Quote waiting for you" sub={`${q.number} · ${inr(q.total_paise)}`}>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" busy={accept.isPending && accept.variables?.id === q.id} onClick={() => confirm(`Accept quote ${q.number} for ${inr(q.total_paise)}?`) && accept.mutate(q)}>{t('pub.portal.accept')}</Button>
              <Button onClick={() => setView(q)}>{t('pub.portal.view')}</Button>
            </div>
          </Card>
        ))}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {d.flags.tickets && (
            <Card title={t('pub.portal.requests')} actions={<Button small onClick={() => setTicket(true)}>{t('pub.portal.newreq')}</Button>}>
              {!d.tickets?.length ? <div className="text-[14px] text-muted">No requests yet</div> : d.tickets.slice(0, 5).map((x) => (
                <div key={x.id} className="flex items-center justify-between border-b border-line py-2 last:border-0 text-[14px]"><span>{x.number} · {x.subject}</span><StatusChip status={x.status} /></div>
              ))}
            </Card>
          )}
          {d.flags.loyalty && (
            <Card title={t('pub.portal.rewards')}>
              <div className="text-[24px] font-bold">{(d.customer.loyalty_points ?? 0).toLocaleString('en-IN')} points</div>
              {d.customer.referral_code && <div className="text-[13px] text-muted">Your referral code: <b className="font-mono">{d.customer.referral_code}</b></div>}
              {typeof d.khata_balance_paise === 'number' && d.khata_balance_paise !== 0 && <div className="mt-1 text-[13px]">Khata balance: {inr(d.khata_balance_paise)}</div>}
            </Card>
          )}
          {!!d.appointments?.length && (
            <Card title="Your bookings">{d.appointments.map((a) => <div key={a.id} className="flex justify-between py-1 text-[14px]"><span>{a.service ?? 'Visit'} · {fmtDateTime(a.starts_at)}</span><StatusChip status={a.status} /></div>)}</Card>
          )}
          {!!d.contracts?.length && (
            <Card title="AMC and warranties">{d.contracts.map((k, i) => <div key={i} className="flex justify-between py-1 text-[14px]"><span>{k.title}</span><span className="text-muted">till {fmtDate(k.end_date)}</span></div>)}</Card>
          )}
        </div>
        {d.flags.invoicing && (
          <Card pad={false}>
            <div className="px-4 pt-3"><Tabs value={tab} onChange={setTab} tabs={[{ value: 'invoice', label: 'Invoices', count: docs.filter((x) => x.kind === 'invoice').length }, { value: 'quote', label: 'Quotes', count: docs.filter((x) => x.kind === 'quote').length }, ...(d.flags.payments ? [{ value: 'payments' as const, label: 'Payments', count: d.payments?.length ?? 0 }] : [])]} /></div>
            {tab === 'payments' ? (!d.payments?.length ? <Empty icon="rupee" title="No payments yet" /> : (
              <table className="t"><thead><tr><th>Date</th><th>For</th><th>Mode</th><th className="text-right">Amount</th></tr></thead>
                <tbody>{d.payments.map((x, i) => <tr key={i}><td>{fmtDate(x.paid_at)}</td><td>{x.number ?? '—'}</td><td className="uppercase text-[12px]">{x.method}</td><td className="money text-right">{inr(x.amount_paise)}</td></tr>)}</tbody></table>
            )) : !rows.length ? <Empty icon="invoice" title="Nothing here yet" /> : (
              <table className="t"><thead><tr><th>Number</th><th>Date</th><th className="text-right">Amount</th><th className="text-right">Paid</th><th>Status</th><th /></tr></thead>
                <tbody>{rows.map((x) => (
                  <tr key={x.id}><td className="font-semibold">{x.number}</td><td>{fmtDate(x.issue_date)}</td><td className="money text-right">{inr(x.total_paise)}</td><td className="money text-right">{x.kind === 'invoice' ? inr(x.paid_paise) : '—'}</td>
                    <td>{x.kind === 'invoice' && x.total_paise > x.paid_paise && x.status !== 'cancelled' ? <Chip tone="amber">{x.due_date ? `Due ${fmtDate(x.due_date)}` : 'Due'}</Chip> : <StatusChip status={x.status} />}</td>
                    <td className="text-right"><Button small onClick={() => setView(x)}>{t('pub.portal.view')}</Button>{d.flags.payments && x.kind === 'invoice' && x.total_paise > x.paid_paise && x.status !== 'cancelled' && <Button small variant="primary" onClick={() => payLink.mutate(x)}>{t('pub.portal.pay')}</Button>}</td></tr>
                ))}</tbody></table>
            )}
          </Card>
        )}
      </div>
      {view && <DocModal token={token} doc={view} onClose={() => setView(null)} />}
      {pay && (
        <Modal open onClose={() => setPay(null)} title={`Pay ${inr(pay.amount)} for ${pay.doc.number}`}>
          <div className="flex flex-col gap-3 text-[14px]">
            {pay.upi && <a href={pay.upi} rel="noopener noreferrer" className="inline-flex justify-center rounded-[8px] bg-[#0B6E69] px-4 py-2.5 font-semibold text-white no-underline">Pay with any UPI app</a>}
            {pay.url && <a href={pay.url} target="_blank" rel="noopener noreferrer" className="text-center">Open the payment page</a>}
            {!pay.upi && !pay.url && <Notice tone="red">The payment link didn’t come through. Please ask the shop.</Notice>}
            <p className="m-0 text-[12px] text-muted">The UPI button opens a UPI app on your phone. This build uses a test payment service; no real money moves.</p>
          </div>
        </Modal>
      )}
      {ticket && <TicketModal token={token} onClose={() => setTicket(false)} />}
    </PublicLayout>
  )
}

function DocModal({ token, doc, onClose }: { token: string; doc: PortalDoc; onClose: () => void }) {
  const html = useQuery({ queryKey: ['portal-doc', token, doc.id], queryFn: () => publicApi.text(p`/portal/${token}/documents/${doc.id}`) })
  function download() {
    if (!html.data) return
    const url = URL.createObjectURL(new Blob([html.data], { type: 'text/html' }))
    const a = document.createElement('a'); a.href = url; a.download = `${doc.number.replace(/[^A-Za-z0-9-]+/g, '_')}.html`; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <Modal open onClose={onClose} wide title={doc.number} footer={<><Button icon="download" onClick={download} disabled={!html.data}>Download</Button><Button onClick={onClose}>Close</Button></>}>
      <DocFrame title={doc.number} html={html.data} loading={html.isLoading} error={html.error} height={720} />
    </Modal>
  )
}

function TicketModal({ token, onClose }: { token: string; onClose: () => void }) {
  const qc = useQueryClient()
  const [subject, setSubject] = useState('')
  const [desc, setDesc] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => publicApi.post<{ number: string }>(p`/portal/${token}/tickets`, { subject: subject.trim(), description: desc.trim() }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['portal', token] }); onClose() },
    onError: (e) => setErr(isApiError(e) && e.status === 429 ? 'Too many tries. Please wait a minute.' : e instanceof Error ? e.message : 'Could not send'),
  })
  return (
    <Modal open onClose={onClose} title="Raise a new request" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
      if (subject.trim().length < 3) return setErr('Please say what the problem is')
      setErr(null); save.mutate()
    }}>Send</Button></>}>
      <div className="flex flex-col gap-3">
        <Field label="What’s the problem?" required><Input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} /></Field>
        <Field label="More details"><Textarea rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={2000} /></Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}
