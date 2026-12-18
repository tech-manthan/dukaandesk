// Follow-up (task) and deal forms, used on several pages.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api, p } from '~/lib/api'
import { isQueued, writeOrQueue } from '~/lib/desktop'
import { fromLocalInput, parseRupees, toLocalInput, paiseToInput } from '~/lib/format'
import { Button, Check, Field, Input, Modal, Select, Textarea, toast, toastError } from './ui'
import { ContactPicker, useStaff } from './shared'

export interface Task { id: string; title: string; due_at: string; notes?: string | null; contact_id?: string | null; contact_name?: string | null; deal_id?: string | null; assignee_id?: string | null; remind_via?: string[]; status: string; completed_at?: string | null }

export function TaskForm({ open, onClose, task, contact }: { open: boolean; onClose: () => void; task?: Task; contact?: { id: string; name: string } }) {
  const qc = useQueryClient()
  const staff = useStaff()
  const initDue = () => { const d = new Date(Date.now() + 3600_000); d.setMinutes(0, 0, 0); return toLocalInput(d.toISOString()) }
  const [f, setF] = useState({ title: '', due: '', notes: '', assignee: '', app: true, whatsapp: false })
  const [who, setWho] = useState<{ id: string; name: string } | null>(null)
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [last, setLast] = useState(false)
  if (open !== last) {
    setLast(open)
    if (open) {
      setF({ title: task?.title ?? '', due: task ? toLocalInput(task.due_at) : initDue(), notes: task?.notes ?? '', assignee: task?.assignee_id ?? '',
        app: task ? (task.remind_via ?? []).includes('app') : true, whatsapp: (task?.remind_via ?? []).includes('whatsapp') })
      setWho(contact ?? (task?.contact_id ? { id: task.contact_id, name: task.contact_name ?? 'Contact' } : null))
      setErrs({})
    }
  }
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {
        title: f.title.trim(), due_at: fromLocalInput(f.due), notes: f.notes.trim() || null, contact_id: who?.id ?? null,
        remind_via: [f.app && 'app', f.whatsapp && 'whatsapp'].filter(Boolean),
      }
      if (f.assignee) body.assignee_id = f.assignee
      return task ? writeOrQueue('tasks', 'update', task.id, body, () => api.patch(p`/tasks/${task.id}`, body))
        : writeOrQueue('tasks', 'create', undefined, body, () => api.post('/tasks', body))
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['tasks'] }); qc.invalidateQueries({ queryKey: ['tasks-today'] }); qc.invalidateQueries({ queryKey: ['contact'] })
      toast(isQueued(r) ? 'Saved offline; will sync later' : task ? 'Follow-up updated' : 'Follow-up added', isQueued(r) ? 'info' : 'ok')
      onClose()
    },
    onError: toastError,
  })
  function submit(e: FormEvent) {
    e.preventDefault()
    const er: Record<string, string> = {}
    if (f.title.trim().length < 2) er.title = 'Say what to do'
    if (!fromLocalInput(f.due)) er.due = 'Pick a date and time'
    setErrs(er)
    if (!Object.keys(er).length) save.mutate()
  }
  return (
    <Modal open={open} onClose={onClose} title={task ? 'Edit follow-up' : 'New follow-up'}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save</Button></>}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-3">
        <Field label="What to do" required error={errs.title}><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={200} placeholder="Call about the AC order" /></Field>
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} label="Contact" />
        <div className="grid grid-cols-2 gap-3">
          <Field label="When" required error={errs.due}><Input type="datetime-local" value={f.due} onChange={(e) => setF({ ...f, due: e.target.value })} /></Field>
          <Field label="Assign to"><Select value={f.assignee} onChange={(e) => setF({ ...f, assignee: e.target.value })}><option value="">Me</option>{(staff.data ?? []).filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        </div>
        <div className="flex gap-4"><Check label="Remind in app" checked={f.app} onChange={(v) => setF({ ...f, app: v })} /><Check label="Remind on WhatsApp" checked={f.whatsapp} onChange={(v) => setF({ ...f, whatsapp: v })} /></div>
        <Field label="Notes"><Textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} maxLength={2000} /></Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}

export interface Stage { key: string; name: string; probability: number; kind?: 'won' | 'lost' }
export interface Deal { id: string; title: string; contact_id: string; contact_name?: string; contact_phone?: string; contact_score?: number; owner_id?: string; owner_name?: string; pipeline_id?: string; stage: string; status?: string; value_paise: number; source?: string | null; expected_close?: string | null; next_followup_at?: string | null; lost_reason?: string | null; updated_at?: string; created_at?: string }

export function DealForm({ open, onClose, deal, stages, contact, pipelineId }: { open: boolean; onClose: () => void; deal?: Deal; stages: Stage[]; contact?: { id: string; name: string }; pipelineId?: string }) {
  const qc = useQueryClient()
  const staff = useStaff()
  const [f, setF] = useState({ title: '', value: '', stage: '', source: '', expected_close: '', next: '', owner: '' })
  const [who, setWho] = useState<{ id: string; name: string } | null>(null)
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [last, setLast] = useState(false)
  if (open !== last) {
    setLast(open)
    if (open) {
      setF({ title: deal?.title ?? '', value: paiseToInput(deal?.value_paise), stage: deal?.stage ?? stages[0]?.key ?? '', source: deal?.source ?? '',
        expected_close: deal?.expected_close?.slice(0, 10) ?? '', next: deal?.next_followup_at ? toLocalInput(deal.next_followup_at) : '', owner: deal?.owner_id ?? '' })
      setWho(contact ?? (deal ? { id: deal.contact_id, name: deal.contact_name ?? 'Contact' } : null))
      setErrs({})
    }
  }
  const save = useMutation({
    mutationFn: async () => {
      const body: Record<string, unknown> = {
        contact_id: who!.id, title: f.title.trim(), value_paise: parseRupees(f.value) ?? 0, source: f.source.trim() || null,
        expected_close: f.expected_close || null, next_followup_at: f.next ? fromLocalInput(f.next) : null,
      }
      if (pipelineId) body.pipeline_id = pipelineId
      if (f.owner) body.owner_id = f.owner
      if (deal) {
        const r = await writeOrQueue('deals', 'update', deal.id, body, () => api.patch(p`/deals/${deal.id}`, body))
        if (!isQueued(r) && f.stage !== deal.stage) await api.post(p`/deals/${deal.id}/move`, { stage: f.stage })
        return r
      }
      body.stage = f.stage
      return writeOrQueue('deals', 'create', undefined, body, () => api.post('/deals', body))
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['board'] }); qc.invalidateQueries({ queryKey: ['deals'] }); qc.invalidateQueries({ queryKey: ['contact'] })
      toast(isQueued(r) ? 'Saved offline; will sync later' : deal ? 'Deal saved' : 'Deal added', isQueued(r) ? 'info' : 'ok'); onClose()
    },
    onError: toastError,
  })
  function submit(e: FormEvent) {
    e.preventDefault()
    const er: Record<string, string> = {}
    if (!who) er.contact = 'Pick a contact'
    if (f.title.trim().length < 2) er.title = 'Give the deal a name'
    if (f.value && (parseRupees(f.value) === null || parseRupees(f.value)! < 0)) er.value = 'Enter an amount in rupees'
    setErrs(er)
    if (!Object.keys(er).length) save.mutate()
  }
  return (
    <Modal open={open} onClose={onClose} title={deal ? 'Edit deal' : 'New deal'}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save</Button></>}>
      <form noValidate onSubmit={submit} className="grid grid-cols-2 gap-3">
        <div className="col-span-2"><ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} label="Contact" required error={errs.contact} /></div>
        <Field label="Deal" required error={errs.title} className="col-span-2"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={200} placeholder="2 inverters + batteries" /></Field>
        <Field label="Value (₹)" error={errs.value}><Input value={f.value} inputMode="decimal" onChange={(e) => setF({ ...f, value: e.target.value })} maxLength={14} /></Field>
        <Field label="Stage"><Select value={f.stage} onChange={(e) => setF({ ...f, stage: e.target.value })}>{stages.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}</Select></Field>
        <Field label="Source"><Input value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })} list="dd-sources" maxLength={60} /></Field>
        <Field label="Owner"><Select value={f.owner} onChange={(e) => setF({ ...f, owner: e.target.value })}><option value="">Me</option>{(staff.data ?? []).filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        <Field label="Expected close"><Input type="date" value={f.expected_close} onChange={(e) => setF({ ...f, expected_close: e.target.value })} /></Field>
        <Field label="Next follow-up"><Input type="datetime-local" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></Field>
        <datalist id="dd-sources"><option value="walk-in" /><option value="indiamart" /><option value="justdial" /><option value="website" /><option value="whatsapp" /><option value="referral" /></datalist>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}

export function usePipelines() {
  return useQuery({ queryKey: ['pipelines'], queryFn: () => api.get<{ items: Array<{ id: string; name: string; stages: Stage[]; is_default?: boolean }> }>('/pipelines'), staleTime: 5 * 60_000 })
}
