import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useBranch, useCurrentMe } from '~/components/AppShell'
import { Button, Card, Empty, ErrorBox, Field, Input, Kpi, Loading, PageHeader, Segmented, Select, toast, toastError } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { downloadCsv } from '~/lib/csv'
import { isQueued, writeOrQueue } from '~/lib/desktop'
import { can, isOn } from '~/lib/flags'
import { addDays, fmtDate, fmtTime, inr, parseRupees, todayIST } from '~/lib/format'

export const Route = createFileRoute('/_app/cashbook')({
  validateSearch: (s: Record<string, unknown>): { date?: string } => ({ date: typeof s.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : undefined }),
  component: Cashbook,
})

interface Entry { id: string; entry_date: string; direction: 'in' | 'out'; amount_paise: number; category: string | null; mode: string | null; note: string | null; created_at: string; document_id: string | null }
interface Summary { date: string; opening_paise: number; in_paise: number; out_paise: number; by_mode: Array<{ mode: string; in_paise?: number; out_paise?: number }>; by_category: Array<{ category: string; out_paise?: number; in_paise?: number }> }
const CATS_OUT = ['Rent', 'Salary', 'Transport', 'Bills', 'Electricity', 'Shop', 'Purchase', 'Staff', 'Other']
const CATS_IN = ['Sale', 'Payment received', 'Service', 'Other']
const MODES = [['cash', 'Cash'], ['upi', 'UPI'], ['bank', 'Bank'], ['card', 'Card'], ['cheque', 'Cheque']] as const

/** Splits a day's entries and totals them (paise). */
export function cashTotals(entries: Array<Pick<Entry, 'direction' | 'amount_paise'>>) {
  let inP = 0, outP = 0
  for (const e of entries) e.direction === 'in' ? (inP += e.amount_paise) : (outP += e.amount_paise)
  return { in: inP, out: outP, net: inP - outP }
}

function Cashbook() {
  const me = useCurrentMe()
  const search = Route.useSearch()
  const nav = Route.useNavigate()
  const [branch] = useBranch()
  const date = search.date ?? todayIST()
  const branchQ = isOn(me.flags, 'multi_branch') && branch ? branch : undefined
  const entries = useQuery({ queryKey: ['cashbook', date, branchQ], queryFn: () => api.get<Paged<Entry>>('/cashbook', { entry_date: date, branch_id: branchQ, limit: 500 }) })
  const summary = useQuery({ queryKey: ['cashbook-summary', date], queryFn: () => api.get<Summary>('/cashbook-summary', { date }) })
  const list = entries.data?.items ?? []
  const ins = list.filter((e) => e.direction === 'in'), outs = list.filter((e) => e.direction === 'out')
  const t = cashTotals(list)
  const opening = summary.data?.opening_paise ?? 0
  const days = Array.from({ length: 14 }, (_, i) => addDays(todayIST(), -i))

  return (
    <>
      <PageHeader title="Daily cash book" sub="Simple money in and out, so you see the day’s profit"
        actions={<>
          <Select aria-label="Day" value={date} onChange={(e) => nav({ search: { date: e.target.value } })}>
            {(days.includes(date) ? days : [date, ...days]).map((d) => <option key={d} value={d}>{new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(d))}</option>)}
          </Select>
          <Button icon="download" disabled={!can(me.permissions, me.user.role, 'export') && !can(me.permissions, me.user.role, 'reports')}
            onClick={() => downloadCsv(`cashbook-${date}.csv`, [['Date', 'Direction', 'Category', 'Mode', 'Details', 'Amount (₹)'], ...list.map((e) => [e.entry_date, e.direction, e.category, e.mode, e.note, (e.amount_paise / 100).toFixed(2)])])}>Download CSV</Button>
          <Button icon="print" onClick={() => window.print()}>Print</Button>
        </>} />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Kpi label="Money in" value={inr(t.in)} hint={`${ins.length} entries`} tone="good" />
        <Kpi label="Money out" value={inr(t.out)} hint={`${outs.length} entries`} tone="bad" />
        <Kpi label="Profit for the day" value={inr(t.net)} hint="Before stock cost" />
        <Kpi label="Cash in drawer" value={inr(opening + t.net)} hint={`Opening ${inr(opening)}`} />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_340px]">
        <div className="flex flex-col gap-4">
          {entries.error ? <ErrorBox error={entries.error} /> : entries.isLoading ? <Loading /> : <>
            <EntryTable title="Money in" rows={ins} sign="+" total={t.in} />
            <EntryTable title="Money out" rows={outs} sign="−" total={t.out} />
          </>}
        </div>
        <AddEntry date={date} branchId={branchQ} />
      </div>
    </>
  )
}

function EntryTable({ title, rows, sign, total }: { title: string; rows: Entry[]; sign: string; total: number }) {
  return (
    <Card title={title} pad={false}>
      {!rows.length ? <Empty icon="cash" title="No entries" /> : (
        <table className="t"><thead><tr><th>Time</th><th>Details</th><th>Category</th><th>Mode</th><th className="text-right">Amount</th></tr></thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}><td>{fmtTime(e.created_at)}</td><td>{e.note || (e.document_id ? 'Invoice payment' : '—')}</td><td>{e.category ?? '—'}</td><td className="uppercase text-[12px]">{e.mode ?? '—'}</td>
                <td className={`money text-right ${sign === '+' ? 'text-[#1E8E4E]' : 'text-bad'}`}>{sign}{inr(e.amount_paise)}</td></tr>
            ))}
            <tr className="font-semibold"><td /><td>Total</td><td /><td /><td className="money text-right">{inr(total)}</td></tr>
          </tbody></table>
      )}
    </Card>
  )
}

function AddEntry({ date, branchId }: { date: string; branchId?: string }) {
  const qc = useQueryClient()
  const [dir, setDir] = useState<'in' | 'out'>('out')
  const [amount, setAmount] = useState('')
  const [cat, setCat] = useState('')
  const [note, setNote] = useState('')
  const [mode, setMode] = useState('cash')
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => {
      const body = { entry_date: date, direction: dir, amount_paise: parseRupees(amount)!, category: cat || null, note: note.trim() || null, mode, ...(branchId ? { branch_id: branchId } : {}) }
      return writeOrQueue('cashbook', 'create', undefined, body, () => api.post('/cashbook', body))
    },
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['cashbook'] }); qc.invalidateQueries({ queryKey: ['cashbook-summary'] }); setAmount(''); setNote(''); toast(isQueued(r) ? 'Saved offline' : 'Entry saved') },
    onError: toastError,
  })
  const cats = dir === 'in' ? CATS_IN : CATS_OUT
  return (
    <Card title="Add entry" sub={fmtDate(date)}>
      <div className="flex flex-col gap-3">
        <Segmented value={dir} onChange={(v) => { setDir(v); setCat('') }} label="Direction" options={[{ value: 'in', label: 'Money in' }, { value: 'out', label: 'Money out' }]} />
        <Field label="Amount (₹)" required><Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="650" /></Field>
        <Field label="Category"><Select value={cat} onChange={(e) => setCat(e.target.value)}><option value="">—</option>{cats.map((c) => <option key={c}>{c}</option>)}</Select></Field>
        <Field label="Details"><Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Courier to Dewas branch" /></Field>
        <Field label={dir === 'in' ? 'Received by' : 'Paid by'}><Select value={mode} onChange={(e) => setMode(e.target.value)}>{MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
        <Button variant="primary" busy={save.isPending} onClick={() => {
          const a = parseRupees(amount)
          if (!a || a <= 0) return setErr('Enter an amount like 650')
          if (a > 1e11) return setErr('That amount looks too big')
          setErr(null); save.mutate()
        }}>Save entry</Button>
      </div>
    </Card>
  )
}
