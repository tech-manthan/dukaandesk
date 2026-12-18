import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api } from '~/lib/api'
import { isQueued, writeOrQueue } from '~/lib/desktop'
import { parseRupees, todayIST } from '~/lib/format'
import { Button, Field, Input, Modal, Segmented, toast, toastError } from './ui'
import { ContactPicker } from './shared'

/** "You gave" / "You got" entry in a customer's khata. Queued offline in the desktop app. */
export function KhataEntryForm({ open, onClose, contact }: { open: boolean; onClose: () => void; contact?: { id: string; name: string } }) {
  const qc = useQueryClient()
  const [kind, setKind] = useState<'gave' | 'got'>('gave')
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [date, setDate] = useState(todayIST())
  const [due, setDue] = useState('')
  const [who, setWho] = useState<{ id: string; name: string } | null>(contact ?? null)
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [last, setLast] = useState(false)
  if (open !== last) { setLast(open); if (open) { setKind('gave'); setAmount(''); setNote(''); setDate(todayIST()); setDue(''); setWho(contact ?? null); setErrs({}) } }
  const save = useMutation({
    mutationFn: () => {
      const body = { contact_id: who!.id, kind, amount_paise: parseRupees(amount)!, note: note.trim() || null, entry_date: date, due_date: kind === 'gave' && due ? due : null }
      return writeOrQueue('khata', 'create', undefined, body, () => api.post('/khata', body))
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['khata'] }); qc.invalidateQueries({ queryKey: ['contact'] })
      toast(isQueued(r) ? 'Saved offline; will sync later' : 'Entry added', isQueued(r) ? 'info' : 'ok'); onClose()
    },
    onError: toastError,
  })
  function submit(e: FormEvent) {
    e.preventDefault()
    const er: Record<string, string> = {}
    if (!who) er.who = 'Pick a customer'
    const a = parseRupees(amount)
    if (a === null || a <= 0) er.amount = 'Enter an amount above zero'
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) er.date = 'Pick a date'
    setErrs(er)
    if (!Object.keys(er).length) save.mutate()
  }
  return (
    <Modal open={open} onClose={onClose} title="Khata entry"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant={kind === 'gave' ? 'danger' : 'primary'} busy={save.isPending} onClick={submit}>{kind === 'gave' ? 'Save · You gave' : 'Save · You got'}</Button></>}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-3">
        <Segmented value={kind} onChange={setKind} label="Entry type" options={[{ value: 'gave', label: 'You gave (credit)' }, { value: 'got', label: 'You got (payment)' }]} />
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} required error={errs.who} />
        <div className="grid grid-cols-2 gap-3">
          <Field label="Amount (₹)" required error={errs.amount}><Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" maxLength={14} autoFocus /></Field>
          <Field label="Date" error={errs.date}><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        </div>
        <Field label="Note"><Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="2 bags cement" /></Field>
        {kind === 'gave' && <Field label="Pay by (optional)"><Input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>}
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
