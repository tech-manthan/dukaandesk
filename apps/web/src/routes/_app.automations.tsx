import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { Button, Card, Empty, ErrorBox, Field, Input, Loading, Modal, Notice, PageHeader, Select, Textarea, Toggle, toast, toastError } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { can } from '~/lib/flags'
import { fmtDateTime } from '~/lib/format'

export const Route = createFileRoute('/_app/automations')({ component: Automations })

export interface Condition { field: string; op: string; value: unknown }
export interface Action { type: string; params: Record<string, unknown> }
interface Rule { id: string; name: string; trigger: string; conditions: Condition[] | null; actions: Action[]; active: boolean; run_count?: number; last_run_at?: string | null }
interface Catalog { triggers: string[]; actions: string[]; ops: string[]; recipes: Array<Omit<Rule, 'id' | 'active'>> }

const TRIGGER: Record<string, string> = {
  'contact.created': 'A new contact is added', 'contact.updated': 'A contact is changed', 'deal.created': 'A deal is created', 'deal.stage_changed': 'A deal moves stage',
  'deal.won': 'A deal is won', 'deal.lost': 'A deal is lost', 'document.created': 'A quote or invoice is made', 'invoice.created': 'An invoice is made',
  'payment.received': 'A payment comes in', 'ticket.created': 'A ticket is raised', 'ticket.resolved': 'A ticket is resolved', 'appointment.booked': 'An appointment is booked',
  'task.completed': 'A follow-up is done', 'khata.entry': 'A khata entry is added', 'visit.checked_in': 'Someone checks in on a visit',
}
const ACTION: Record<string, string> = { send_whatsapp: 'Send WhatsApp', send_sms: 'Send SMS', create_task: 'Add a follow-up', add_tag: 'Add a tag', notify_owner: 'Tell the owner', add_points: 'Give loyalty points', set_contact_type: 'Change contact type' }
const OP: Record<string, string> = { eq: 'is', ne: 'is not', gt: 'is over', lt: 'is under', contains: 'contains', in: 'is one of' }
/** The params each action needs, so the builder shows the right inputs and validates them. */
export const ACTION_PARAMS: Record<string, Array<{ key: string; label: string; kind: 'text' | 'long' | 'int' | 'type' }>> = {
  send_whatsapp: [{ key: 'body', label: 'Message', kind: 'long' }], send_sms: [{ key: 'body', label: 'Message', kind: 'long' }],
  create_task: [{ key: 'title', label: 'Follow-up title', kind: 'text' }, { key: 'in_days', label: 'Due in days', kind: 'int' }],
  add_tag: [{ key: 'tag', label: 'Tag', kind: 'text' }], notify_owner: [{ key: 'title', label: 'Title', kind: 'text' }, { key: 'body', label: 'Details', kind: 'long' }],
  add_points: [{ key: 'points', label: 'Points', kind: 'int' }], set_contact_type: [{ key: 'type', label: 'New type', kind: 'type' }],
}

export function describeRule(r: Pick<Rule, 'actions'>) {
  return r.actions.map((a) => ACTION[a.type] ?? a.type).join(', then ')
}
/** Returns a list of problems with a rule draft; empty when it can be saved. */
export function validateRule(r: { name: string; trigger: string; conditions: Condition[]; actions: Action[] }): string[] {
  const out: string[] = []
  if (!r.name.trim()) out.push('Give the rule a name')
  if (!r.trigger) out.push('Pick when it runs')
  if (!r.actions.length) out.push('Add at least one action')
  r.conditions.forEach((c, i) => { if (!c.field.trim()) out.push(`Condition ${i + 1}: pick a field`) })
  r.actions.forEach((a, i) => {
    for (const p of ACTION_PARAMS[a.type] ?? []) {
      const v = a.params[p.key]
      if (p.kind === 'int' ? !Number.isFinite(Number(v)) || v === '' || v === undefined : !String(v ?? '').trim()) out.push(`Action ${i + 1}: ${p.label.toLowerCase()} is needed`)
    }
  })
  return out
}

function Automations() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const [edit, setEdit] = useState<Partial<Rule> | null>(null)
  const [recipes, setRecipes] = useState(false)
  const list = useQuery({ queryKey: ['automations'], queryFn: () => api.get<Paged<Rule>>('/automations', { limit: 200 }) })
  const catalog = useQuery({ queryKey: ['automations', 'catalog'], queryFn: () => api.get<Catalog>('/automations/catalog'), staleTime: Infinity })
  const toggle = useMutation({ mutationFn: (r: Rule) => api.patch(p`/automations/${r.id}`, { active: !r.active }), onSuccess: () => qc.invalidateQueries({ queryKey: ['automations'] }), onError: toastError })
  const items = list.data?.items ?? []
  return (
    <>
      <PageHeader title="Automations" sub="Simple rules: when this happens, do that"
        actions={<><Button onClick={() => setRecipes(true)}>Ready-made rules</Button><Button variant="add" icon="plus" onClick={() => setEdit({ name: '', trigger: 'contact.created', conditions: [], actions: [{ type: 'send_whatsapp', params: { body: '' } }], active: true })}>New rule</Button></>} />
      <Card pad={false}>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !items.length ? <Empty icon="bolt" title="No rules yet" action={<Button onClick={() => setRecipes(true)}>Start from a ready-made rule</Button>} /> : (
          <ul className="m-0 list-none p-0">{items.map((r) => (
            <li key={r.id} className="flex items-center gap-4 border-b border-line px-4 py-3 last:border-0">
              <button className="flex-1 text-left" onClick={() => setEdit(r)}>
                <div className="font-semibold">When {(TRIGGER[r.trigger] ?? r.trigger).toLowerCase()}</div>
                <div className="text-[13px] text-muted">{r.name} · {describeRule(r)}</div>
              </button>
              <span className="text-[13px] text-muted whitespace-nowrap">{r.active ? `${r.run_count ?? 0} runs${r.last_run_at ? ` · last ${fmtDateTime(r.last_run_at)}` : ''}` : 'Off'}</span>
              <Toggle label={`Turn ${r.name} ${r.active ? 'off' : 'on'}`} on={r.active} onChange={() => toggle.mutate(r)} />
            </li>
          ))}</ul>
        )}
      </Card>
      {recipes && (
        <Modal open onClose={() => setRecipes(false)} title="Ready-made rules">
          <ul className="m-0 flex list-none flex-col gap-2 p-0">{(catalog.data?.recipes ?? []).map((r) => (
            <li key={r.name} className="flex items-center justify-between gap-3 rounded-[10px] border border-line p-3">
              <div><div className="font-semibold">{r.name}</div><div className="text-[13px] text-muted">When {(TRIGGER[r.trigger] ?? r.trigger).toLowerCase()} · {describeRule(r)}</div></div>
              <Button small onClick={() => { setRecipes(false); setEdit({ ...r, conditions: r.conditions ?? [], active: true }) }}>Use</Button>
            </li>
          ))}</ul>
        </Modal>
      )}
      {edit && catalog.data && <RuleBuilder rule={edit} catalog={catalog.data} canDelete={can(me.permissions, me.user.role, 'delete')} onClose={() => setEdit(null)} />}
    </>
  )
}

function RuleBuilder({ rule, catalog, onClose, canDelete }: { rule: Partial<Rule>; catalog: Catalog; onClose: () => void; canDelete: boolean }) {
  const qc = useQueryClient()
  const [name, setName] = useState(rule.name ?? '')
  const [trigger, setTrigger] = useState(rule.trigger ?? catalog.triggers[0] ?? '')
  const [conds, setConds] = useState<Condition[]>(rule.conditions ?? [])
  const [acts, setActs] = useState<Action[]>(rule.actions ?? [])
  const [active, setActive] = useState(rule.active ?? true)
  const [problems, setProblems] = useState<string[]>([])
  const [sample, setSample] = useState('{\n  "name": "Suresh",\n  "type": "lead"\n}')
  const [test, setTest] = useState<{ matches: boolean; would_run: string[] } | null>(null)
  const [testErr, setTestErr] = useState<string | null>(null)
  const clean = () => ({
    name: name.trim(), trigger, active,
    conditions: conds.map((c) => ({ ...c, value: typeof c.value === 'string' && c.value.trim() !== '' && !Number.isNaN(Number(c.value)) && (c.op === 'gt' || c.op === 'lt') ? Number(c.value) : c.op === 'in' && typeof c.value === 'string' ? c.value.split(',').map((x) => x.trim()).filter(Boolean) : c.value })),
    actions: acts.map((a) => ({ type: a.type, params: Object.fromEntries(Object.entries(a.params).map(([k, v]) => [k, (ACTION_PARAMS[a.type] ?? []).find((p) => p.key === k)?.kind === 'int' ? Number(v) : v])) })),
  })
  const save = useMutation({
    mutationFn: () => rule.id ? api.patch<Rule>(p`/automations/${rule.id}`, clean()) : api.post<Rule>('/automations', clean()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['automations'] }); toast('Rule saved'); onClose() }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/automations/${rule.id!}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['automations'] }); onClose() }, onError: toastError })
  const runTest = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.post<{ matches: boolean; would_run: string[] }>(p`/automations/${rule.id!}/test`, body),
    onSuccess: setTest, onError: toastError,
  })
  function submit() {
    const pr = validateRule({ name, trigger, conditions: conds, actions: acts })
    setProblems(pr); if (!pr.length) save.mutate()
  }
  const setAct = (i: number, a: Action) => setActs(acts.map((x, j) => (j === i ? a : x)))
  return (
    <Modal open onClose={onClose} wide title={rule.id ? 'Edit rule' : 'New rule'}
      footer={<>{rule.id && canDelete && <Button variant="danger" className="mr-auto" onClick={() => confirm('Delete this rule?') && del.mutate()}>Delete</Button>}<Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save rule</Button></>}>
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-[1fr_auto] items-end gap-3">
          <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></Field>
          <label className="flex items-center gap-2 pb-2 text-[14px]"><Toggle label="Active" on={active} onChange={setActive} /> {active ? 'On' : 'Off'}</label>
        </div>
        <section><div className="mb-1 text-[12px] font-bold tracking-wide text-[#0B6E69]">WHEN</div>
          <Select aria-label="Trigger" value={trigger} onChange={(e) => setTrigger(e.target.value)}>{catalog.triggers.map((t) => <option key={t} value={t}>{TRIGGER[t] ?? t}</option>)}</Select></section>
        <section><div className="mb-1 text-[12px] font-bold tracking-wide text-[#0B6E69]">ONLY IF</div>
          {!conds.length && <div className="text-[13px] text-muted">Always (no conditions)</div>}
          {conds.map((c, i) => (
            <div key={i} className="mb-2 grid grid-cols-[1fr_140px_1fr_auto] gap-2">
              <Input aria-label="Field" value={c.field} onChange={(e) => setConds(conds.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)))} placeholder="value_paise, type, source…" maxLength={60} />
              <Select aria-label="Operator" value={c.op} onChange={(e) => setConds(conds.map((x, j) => (j === i ? { ...x, op: e.target.value } : x)))}>{catalog.ops.map((o) => <option key={o} value={o}>{OP[o] ?? o}</option>)}</Select>
              <Input aria-label="Value" value={Array.isArray(c.value) ? c.value.join(', ') : String(c.value ?? '')} onChange={(e) => setConds(conds.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} maxLength={200} />
              <Button small variant="ghost" icon="x" aria-label="Remove condition" onClick={() => setConds(conds.filter((_, j) => j !== i))} />
            </div>
          ))}
          <Button small onClick={() => setConds([...conds, { field: '', op: 'eq', value: '' }])}>Add condition</Button>
          <p className="m-0 mt-1 text-[12px] text-muted">Money fields are in paise (₹100 = 10000).</p>
        </section>
        <section><div className="mb-1 text-[12px] font-bold tracking-wide text-[#0B6E69]">THEN</div>
          {acts.map((a, i) => (
            <div key={i} className="mb-2 rounded-[10px] border border-line p-3">
              <div className="mb-2 flex gap-2">
                <Select aria-label="Action" value={a.type} onChange={(e) => setAct(i, { type: e.target.value, params: {} })}>{catalog.actions.map((t) => <option key={t} value={t}>{ACTION[t] ?? t}</option>)}</Select>
                <Button small variant="ghost" icon="x" aria-label="Remove action" onClick={() => setActs(acts.filter((_, j) => j !== i))} />
              </div>
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {(ACTION_PARAMS[a.type] ?? []).map((pp) => (
                  <Field key={pp.key} label={pp.label} className={pp.kind === 'long' ? 'md:col-span-2' : undefined}>
                    {pp.kind === 'long' ? <Textarea rows={2} value={String(a.params[pp.key] ?? '')} onChange={(e) => setAct(i, { ...a, params: { ...a.params, [pp.key]: e.target.value } })} maxLength={1000} />
                      : pp.kind === 'type' ? <Select value={String(a.params[pp.key] ?? '')} onChange={(e) => setAct(i, { ...a, params: { ...a.params, [pp.key]: e.target.value } })}><option value="">—</option><option value="lead">Lead</option><option value="customer">Customer</option><option value="supplier">Supplier</option></Select>
                      : <Input value={String(a.params[pp.key] ?? '')} inputMode={pp.kind === 'int' ? 'numeric' : undefined} onChange={(e) => setAct(i, { ...a, params: { ...a.params, [pp.key]: e.target.value } })} maxLength={200} />}
                  </Field>
                ))}
              </div>
            </div>
          ))}
          <Button small onClick={() => setActs([...acts, { type: 'create_task', params: { title: '', in_days: 1 } }])}>Add action</Button>
          <p className="m-0 mt-1 text-[12px] text-muted">{'{{name}}'} and {'{{business}}'} are filled in.</p>
        </section>
        {problems.length > 0 && <Notice tone="red"><ul className="m-0 pl-4">{problems.map((x) => <li key={x}>{x}</li>)}</ul></Notice>}
        {rule.id && (
          <section className="rounded-[10px] bg-[#F6F8F7] p-3">
            <div className="mb-1 font-semibold">Test with a sample record</div>
            <Textarea rows={4} value={sample} onChange={(e) => setSample(e.target.value)} className="font-mono text-[12px]" aria-label="Sample record JSON" />
            <div className="mt-2 flex items-center gap-3">
              <Button small busy={runTest.isPending} onClick={() => {
                try { const v = JSON.parse(sample); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(); setTestErr(null); runTest.mutate(v) } catch { setTestErr('Write the sample as a JSON object, like {"type": "lead"}') }
              }}>Test (nothing is sent)</Button>
              {testErr && <span className="text-[13px] text-bad">{testErr}</span>}
              {test && <span className="text-[13px]">{test.matches ? `Would run: ${test.would_run.join(' · ')}` : 'Would not run for this record'}</span>}
            </div>
            <p className="m-0 mt-1 text-[12px] text-muted">Tests the saved version of the rule.</p>
          </section>
        )}
      </div>
    </Modal>
  )
}
