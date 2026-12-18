import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { DealForm, usePipelines, type Deal, type Stage } from '~/components/forms'
import { ScoreChip, useStaff } from '~/components/shared'
import { Avatar, Button, Card, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, PageHeader, Segmented, Select, toast, toastError } from '~/components/ui'
import { api, p } from '~/lib/api'
import { can, isOn } from '~/lib/flags'
import { fmtDate, inr, inrShort, relTime } from '~/lib/format'

export const Route = createFileRoute('/_app/pipeline')({ component: Pipeline })

interface Board { pipeline_id: string; stages: Stage[]; deals: Deal[] }

/** Moves a deal to another stage in the cached board, so the card jumps at once. */
export function moveInBoard(b: Board, dealId: string, stage: string): Board {
  return { ...b, deals: b.deals.map((d) => (d.id === dealId ? { ...d, stage } : d)) }
}

function Pipeline() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const pipes = usePipelines()
  const staff = useStaff()
  const [pipelineId, setPipelineId] = useState('')
  const [owner, setOwner] = useState('')
  const [source, setSource] = useState('')
  const [view, setView] = useState<'board' | 'list'>('board')
  const [adding, setAdding] = useState<string | null>(null)
  const [editing, setEditing] = useState<Deal | null>(null)
  const [lost, setLost] = useState<{ deal: Deal; stage: string } | null>(null)
  const [stagesOpen, setStagesOpen] = useState(false)
  const [over, setOver] = useState<string | null>(null)
  const key = ['board', pipelineId || 'default']
  const board = useQuery({ queryKey: key, queryFn: () => api.get<Board>('/pipeline/board', { pipeline_id: pipelineId || undefined }) })
  const move = useMutation({
    mutationFn: ({ id, stage, lost_reason }: { id: string; stage: string; lost_reason?: string }) => api.post(p`/deals/${id}/move`, { stage, lost_reason }),
    onMutate: async ({ id, stage }) => {
      await qc.cancelQueries({ queryKey: key })
      const prev = qc.getQueryData<Board>(key)
      if (prev) qc.setQueryData(key, moveInBoard(prev, id, stage))
      return { prev }
    },
    onError: (e, _v, ctx) => { if (ctx?.prev) qc.setQueryData(key, ctx.prev); toastError(e) },
    onSuccess: (_r, v) => { const st = board.data?.stages.find((s) => s.key === v.stage); if (st?.kind === 'won') toast('Deal won') },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  })
  const rescore = useMutation({ mutationFn: () => api.post('/scoring/recompute', {}), onSuccess: () => { toast('Lead scores updated'); qc.invalidateQueries({ queryKey: key }) }, onError: toastError })

  function drop(stage: Stage, dealId: string) {
    const d = board.data?.deals.find((x) => x.id === dealId)
    if (!d || d.stage === stage.key) return
    if (stage.kind === 'lost') setLost({ deal: d, stage: stage.key })
    else move.mutate({ id: dealId, stage: stage.key })
  }

  const b = board.data
  const deals = (b?.deals ?? []).filter((d) => (!owner || d.owner_id === owner) && (!source || (d.source ?? '') === source))
  const open = deals.filter((d) => !b?.stages.find((s) => s.key === d.stage)?.kind)
  const sources = [...new Set((b?.deals ?? []).map((d) => d.source).filter(Boolean))] as string[]
  const stages = b?.stages ?? []

  return (
    <>
      <PageHeader title="Leads pipeline" sub="Drag a lead to move it. Stages are your own for each pipeline."
        actions={<>
          {isOn(me.flags, 'lead_scoring') && <Button busy={rescore.isPending} onClick={() => rescore.mutate()}>Update scores</Button>}
          {can(me.permissions, me.user.role, 'settings') && <Button onClick={() => setStagesOpen(true)}>Edit stages</Button>}
          <Button variant="add" icon="plus" onClick={() => setAdding(stages[0]?.key ?? '')}>Add lead</Button>
        </>} />
      <div className="flex flex-wrap items-center gap-2">
        {(pipes.data?.items.length ?? 0) > 1 && (
          <Select aria-label="Pipeline" className="w-auto" value={pipelineId} onChange={(e) => setPipelineId(e.target.value)}>
            {pipes.data!.items.map((pl) => <option key={pl.id} value={pl.is_default ? '' : pl.id}>Pipeline: {pl.name}</option>)}
          </Select>
        )}
        <Select aria-label="Owner" className="w-auto" value={owner} onChange={(e) => setOwner(e.target.value)}><option value="">Owner: everyone</option>{(staff.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>
        <Select aria-label="Source" className="w-auto" value={source} onChange={(e) => setSource(e.target.value)}><option value="">Source: any</option>{sources.map((s) => <option key={s} value={s}>{s}</option>)}</Select>
        <Segmented value={view} onChange={setView} label="View" options={[{ value: 'board', label: 'Board' }, { value: 'list', label: 'List' }]} />
        <span className="ml-auto text-[14px] text-muted">Open pipeline <b className="text-[#121C1B]">{inrShort(open.reduce((s, d) => s + d.value_paise, 0))}</b> · {open.length} leads</span>
      </div>
      {board.isLoading ? <Loading /> : board.error ? <ErrorBox error={board.error} onRetry={() => board.refetch()} /> : view === 'board' ? (
        <div className="flex gap-3 overflow-x-auto pb-2">
          {stages.map((st) => {
            const col = deals.filter((d) => d.stage === st.key)
            return (
              <section key={st.key} aria-label={st.name}
                onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(st.key) }}
                onDragLeave={() => setOver((o) => (o === st.key ? null : o))}
                onDrop={(e) => { e.preventDefault(); setOver(null); const id = e.dataTransfer.getData('text/x-deal-id'); if (id) drop(st, id) }}
                className={`flex w-[260px] shrink-0 flex-col gap-2 rounded-[12px] p-2 ${over === st.key ? 'bg-[#E8F5F3] ring-2 ring-[#5DB8AC]' : 'bg-[#EDF0EF]'}`}>
                <div className="flex items-center justify-between px-1">
                  <span className="text-[14px] font-semibold">{st.name} · {col.length}</span>
                  <span className={`text-[13px] font-semibold ${st.kind === 'won' ? 'text-ok' : st.kind === 'lost' ? 'text-bad' : 'text-muted'}`}>{inrShort(col.reduce((s, d) => s + d.value_paise, 0))}</span>
                </div>
                {col.map((d) => (
                  <article key={d.id} draggable onDragStart={(e) => { e.dataTransfer.setData('text/x-deal-id', d.id); e.dataTransfer.effectAllowed = 'move' }}
                    className="cursor-grab rounded-[10px] border border-line bg-white p-3 shadow-sm active:cursor-grabbing">
                    <div className="flex items-start justify-between gap-1">
                      <Link to="/contacts/$id" params={{ id: d.contact_id }} className="text-[14px] font-semibold text-[#121C1B]">{d.contact_name}</Link>
                      {isOn(me.flags, 'lead_scoring') && <ScoreChip score={d.contact_score} />}
                    </div>
                    <div className="text-[13px] text-muted">{d.title}</div>
                    <div className="mt-1 font-semibold money">{inr(d.value_paise)}</div>
                    <div className="mt-1 flex items-center justify-between text-[12px] text-muted">
                      <span>{d.source ?? '—'}{d.next_followup_at ? ` · ${fmtDate(d.next_followup_at)}` : ''}</span>
                      <span className="flex items-center gap-1">{d.owner_name && <Avatar name={d.owner_name} size={20} />}{relTime(d.updated_at ?? d.created_at)}</span>
                    </div>
                    <div className="mt-2 flex gap-1">
                      <button type="button" className="text-[12px] font-semibold text-[#0B6E69]" onClick={() => setEditing(d)}>Edit</button>
                      {/* keyboard-friendly alternative to dragging */}
                      <select aria-label={`Move ${d.title}`} className="ml-auto rounded border border-line text-[12px]" value={d.stage}
                        onChange={(e) => { const s = stages.find((x) => x.key === e.target.value); if (s) drop(s, d.id) }}>
                        {stages.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
                      </select>
                    </div>
                  </article>
                ))}
                {!st.kind && <button type="button" className="rounded-[8px] py-1.5 text-[13px] font-semibold text-[#0B6E69] hover:bg-white" onClick={() => setAdding(st.key)}>+ Add lead</button>}
              </section>
            )
          })}
        </div>
      ) : (
        <Card pad={false}>
          {!deals.length ? <Empty icon="pipeline" title="No deals" /> : (
            <table className="t"><thead><tr><th>Contact</th><th>Deal</th><th>Stage</th><th>Owner</th><th>Source</th><th>Expected close</th><th className="n">Value</th></tr></thead>
              <tbody>{deals.map((d) => <tr key={d.id} className="clickable" onClick={() => setEditing(d)}><td className="font-semibold">{d.contact_name}</td><td>{d.title}</td><td><Chip tone="teal">{stages.find((s) => s.key === d.stage)?.name ?? d.stage}</Chip></td><td>{d.owner_name ?? '—'}</td><td>{d.source ?? '—'}</td><td>{fmtDate(d.expected_close)}</td><td className="n">{inr(d.value_paise)}</td></tr>)}</tbody></table>
          )}
        </Card>
      )}
      <DealForm open={adding !== null || !!editing} onClose={() => { setAdding(null); setEditing(null) }} deal={editing ?? undefined}
        stages={adding ? [...stages.filter((s) => s.key === adding), ...stages.filter((s) => s.key !== adding)] : stages} pipelineId={pipelineId || b?.pipeline_id} />
      <LostModal state={lost} onClose={() => setLost(null)} onConfirm={(reason) => { if (lost) move.mutate({ id: lost.deal.id, stage: lost.stage, lost_reason: reason }); setLost(null) }} />
      {b && <StagesModal open={stagesOpen} onClose={() => setStagesOpen(false)} pipelineId={b.pipeline_id} stages={stages} />}
    </>
  )
}

function LostModal({ state, onClose, onConfirm }: { state: { deal: Deal } | null; onClose: () => void; onConfirm: (r: string) => void }) {
  const [reason, setReason] = useState('')
  return (
    <Modal open={!!state} onClose={onClose} title="Why was this lead lost?"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="danger" onClick={() => { onConfirm(reason.trim()); setReason('') }}>Mark lost</Button></>}>
      <Field label="Reason" hint="Price, went to a competitor, not interested…"><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} list="dd-lost" autoFocus /></Field>
      <datalist id="dd-lost"><option value="Price too high" /><option value="Bought elsewhere" /><option value="Not interested" /><option value="No response" /></datalist>
    </Modal>
  )
}

function StagesModal({ open, onClose, pipelineId, stages }: { open: boolean; onClose: () => void; pipelineId: string; stages: Stage[] }) {
  const qc = useQueryClient()
  const [rows, setRows] = useState<Stage[]>(stages)
  const [last, setLast] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  if (open !== last) { setLast(open); if (open) { setRows(stages); setErr(null) } }
  const save = useMutation({
    mutationFn: () => api.patch(p`/pipelines/${pipelineId}`, { stages: rows }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['board'] }); qc.invalidateQueries({ queryKey: ['pipelines'] }); toast('Stages saved'); onClose() },
    onError: toastError,
  })
  function submit() {
    if (rows.some((r) => !r.name.trim())) return setErr('Every stage needs a name')
    if (!rows.some((r) => r.kind === 'won') || !rows.some((r) => r.kind === 'lost')) return setErr('Keep one Won and one Lost stage')
    if (rows.some((r) => r.probability < 0 || r.probability > 100)) return setErr('Chance must be 0 to 100')
    setErr(null); save.mutate()
  }
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'stage'
  return (
    <Modal open={open} onClose={onClose} title="Edit stages" wide
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save stages</Button></>}>
      <div className="flex flex-col gap-2">
        {rows.map((r, i) => (
          <div key={i} className="flex items-center gap-2">
            <Input value={r.name} aria-label="Stage name" maxLength={40} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, name: e.target.value, key: x.kind || stages.some((s) => s.key === x.key) ? x.key : slug(e.target.value) } : x)))} />
            <Input type="number" min={0} max={100} aria-label="Chance of winning %" className="w-[90px]" value={r.probability} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, probability: Number(e.target.value) } : x)))} />
            <span className="w-[60px] text-[12px] text-muted">{r.kind ?? ''}</span>
            <Button small disabled={i === 0} onClick={() => { const n = [...rows]; [n[i - 1], n[i]] = [n[i]!, n[i - 1]!]; setRows(n) }}>↑</Button>
            <Button small variant="danger" disabled={!!r.kind} onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</Button>
          </div>
        ))}
        <div><Button small icon="plus" onClick={() => setRows([...rows.filter((r) => !r.kind), { key: `stage_${rows.length + 1}`, name: '', probability: 50 }, ...rows.filter((r) => r.kind)])}>Add stage</Button></div>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}
