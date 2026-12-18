import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { ContactPicker, staffName, useStaff, type Contact } from '~/components/shared'
import { Avatar, Button, Card, Empty, ErrorBox, Field, FlagChip, Input, Kpi, Loading, Modal, PageHeader, Segmented, Select, Textarea, toast, toastError } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { isQueued, writeOrQueue } from '~/lib/desktop'
import { can, isOn } from '~/lib/flags'
import { addDays, fmtDate, fmtTime, fromLocalInput, todayIST, toLocalInput } from '~/lib/format'
import { downloadCsv } from '~/lib/csv'

export const Route = createFileRoute('/_app/field')({ component: FieldTeam })

interface Visit { id: string; check_in_at: string; check_out_at: string | null; check_in_lat: number | null; check_in_lng: number | null; purpose?: string | null; notes?: string | null; user_name?: string; contact_name?: string }
interface Call { id: string; contact_id?: string; user_id?: string; direction: 'in' | 'out' | 'missed'; duration_sec: number; outcome?: string | null; notes?: string | null; started_at: string }
const istDay = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso))
const mins = (a: string, b: string | null) => (b ? Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000)) : null)
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

/** Places points inside a box for the little "where the team is" plot. */
export function project(points: Array<{ lat: number; lng: number }>, w: number, h: number, pad = 20) {
  if (!points.length) return []
  const lats = points.map((x) => x.lat), lngs = points.map((x) => x.lng)
  const [minLa, maxLa, minLn, maxLn] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)]
  const sx = maxLn - minLn || 1, sy = maxLa - minLa || 1
  return points.map((x) => ({ x: pad + ((x.lng - minLn) / sx) * (w - 2 * pad) || w / 2, y: pad + (1 - (x.lat - minLa) / sy) * (h - 2 * pad) || h / 2 }))
}

function FieldTeam() {
  const me = useCurrentMe()
  const staff = useStaff()
  const qc = useQueryClient()
  const [range, setRange] = useState<'today' | 'week'>('today')
  const [checkin, setCheckin] = useState(false)
  const [checkout, setCheckout] = useState<Visit | null>(null)
  const [logCall, setLogCall] = useState(false)
  const visitsOn = isOn(me.flags, 'field_visits'), callsOn = isOn(me.flags, 'calls')
  const viewAll = can(me.permissions, me.user.role, 'view_all')
  const contacts = useQuery({ queryKey: ['contacts', 'names'], queryFn: () => api.get<Paged<Contact>>('/contacts', { limit: 500 }), staleTime: 5 * 60_000 })
  const names = useMemo(() => new Map((contacts.data?.items ?? []).map((c) => [c.id, c.name])), [contacts.data])
  // /visits/map is the team's last 24 hours and needs view_all; the week view and other roles use the plain (owner-scoped) list.
  const useMap = viewAll && range === 'today'
  const visits = useQuery({
    queryKey: ['visits', useMap ? 'map' : 'list'], enabled: visitsOn, refetchInterval: 60_000,
    queryFn: async (): Promise<Visit[]> => useMap ? api.get<Visit[]>('/visits/map')
      : (await api.get<Paged<Visit & { user_id?: string; contact_id?: string }>>('/visits', { limit: 500 })).items.map((v) => ({ ...v, user_name: staffName(staff.data, v.user_id), contact_name: names.get(v.contact_id ?? '') })),
  })
  const calls = useQuery({ queryKey: ['calls'], queryFn: () => api.get<Paged<Call>>('/calls', { limit: 500 }), enabled: callsOn })
  const from = range === 'today' ? todayIST() : addDays(todayIST(), -6)
  const vs = (visits.data ?? []).filter((v) => istDay(v.check_in_at) >= from)
  const cs = (calls.data?.items ?? []).filter((c) => istDay(c.started_at) >= from)
  const talk = cs.reduce((s, c) => s + (c.duration_sec || 0), 0)
  const located = vs.filter((v) => typeof v.check_in_lat === 'number' && typeof v.check_in_lng === 'number')
  const pts = project(located.map((v) => ({ lat: v.check_in_lat!, lng: v.check_in_lng! })), 520, 220)
  const noted = cs.filter((c) => c.notes).length

  return (
    <>
      <PageHeader title="Field team and calls" sub="Check-ins with location, and every call logged against the contact"
        actions={<>
          <Segmented value={range} onChange={setRange} label="Period" options={[{ value: 'today', label: 'Today' }, { value: 'week', label: 'This week' }]} />
          <Button icon="download" onClick={() => downloadCsv(`field-${from}.csv`, [['Type', 'Who', 'Contact', 'When', 'Minutes', 'Notes'], ...vs.map((v) => ['Visit', v.user_name, v.contact_name, v.check_in_at, mins(v.check_in_at, v.check_out_at), v.notes ?? v.purpose]), ...cs.map((c) => ['Call ' + c.direction, staffName(staff.data, c.user_id), names.get(c.contact_id ?? ''), c.started_at, Math.round(c.duration_sec / 60), c.notes])])}>Export</Button>
          {visitsOn && <Button variant="add" icon="field" onClick={() => setCheckin(true)}>Check in</Button>}
          {callsOn && <Button icon="phone" onClick={() => setLogCall(true)}>Log a call</Button>}
        </>} />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Kpi label={range === 'today' ? 'Visits today' : 'Visits this week'} value={vs.length} hint={`${new Set(vs.map((v) => v.user_name)).size} people in the field`} />
        <Kpi label={range === 'today' ? 'Calls today' : 'Calls this week'} value={cs.length} hint={`${Math.floor(talk / 3600)} h ${Math.round((talk % 3600) / 60)} min talk time`} />
        <Kpi label="Missed calls" value={cs.filter((c) => c.direction === 'missed').length} />
        <Kpi label="Notes after calls" value={cs.length ? `${Math.round((noted / cs.length) * 100)}%` : '—'} />
      </div>
      {visitsOn && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[560px_1fr]">
          <Card title="Where the team is" sub="Check-ins in this period">
            {!pts.length ? <Empty icon="field" title="No check-ins with location" /> : (
              <svg viewBox="0 0 520 220" className="w-full rounded-[8px] bg-[#E8F5F3]" role="img" aria-label="Check-in locations">
                {pts.map((pt, i) => (
                  <g key={located[i]!.id}>
                    <circle cx={pt.x} cy={pt.y} r={9} fill="#0B6E69" stroke="#fff" strokeWidth={2} />
                    <text x={pt.x + 12} y={pt.y + 4} fontSize={11} fill="#121C1B">{located[i]!.user_name} · {located[i]!.contact_name}</text>
                  </g>
                ))}
              </svg>
            )}
            <p className="m-0 mt-1 text-[12px] text-muted">A simple plot of check-in points. Coordinates are listed in the table.</p>
          </Card>
          <Card title="Visits" actions={<FlagChip no={9} name="Field visits" />} pad={false}>
            {visits.isLoading ? <Loading /> : visits.error ? <div className="p-4"><ErrorBox error={visits.error} /></div> : !vs.length ? <Empty icon="field" title="No visits" /> : (
              <table className="t"><thead><tr><th>Salesperson</th><th>Customer</th><th>Checked in</th><th>Time spent</th><th>Purpose</th><th>Place</th><th /></tr></thead>
                <tbody>{vs.map((v) => (
                  <tr key={v.id}>
                    <td><div className="flex items-center gap-2"><Avatar name={v.user_name ?? '?'} size={26} />{v.user_name}</div></td><td>{v.contact_name ?? '—'}</td>
                    <td>{range === 'today' ? fmtTime(v.check_in_at) : `${fmtDate(v.check_in_at)} ${fmtTime(v.check_in_at)}`}</td>
                    <td>{mins(v.check_in_at, v.check_out_at) !== null ? `${mins(v.check_in_at, v.check_out_at)} min` : <span className="text-[#0B6E69]">On visit</span>}</td>
                    <td>{v.notes || v.purpose || '—'}</td>
                    <td className="text-[12px] text-muted">{typeof v.check_in_lat === 'number' ? `${v.check_in_lat.toFixed(4)}, ${v.check_in_lng?.toFixed(4)}` : '—'}</td>
                    <td>{!v.check_out_at && <Button small onClick={() => setCheckout(v)}>Check out</Button>}</td>
                  </tr>
                ))}</tbody></table>
            )}
          </Card>
        </div>
      )}
      {callsOn && (
        <Card title="Call log" actions={<FlagChip no={10} name="Calls" />} pad={false}>
          {calls.isLoading ? <Loading /> : !cs.length ? <Empty icon="phone" title="No calls" /> : (
            <table className="t"><thead><tr><th>By</th><th>Contact</th><th>Type</th><th>Length</th><th>Time</th><th>Outcome</th><th>Note after call</th></tr></thead>
              <tbody>{cs.map((c) => (
                <tr key={c.id}>
                  <td>{staffName(staff.data, c.user_id)}</td>
                  <td>{c.contact_id ? <Link to="/contacts/$id" params={{ id: c.contact_id }}>{names.get(c.contact_id) ?? 'Open'}</Link> : '—'}</td>
                  <td className={c.direction === 'missed' ? 'text-bad' : ''}>{c.direction === 'in' ? 'Incoming' : c.direction === 'out' ? 'Outgoing' : 'Missed'}</td>
                  <td className="money">{c.duration_sec ? mmss(c.duration_sec) : '—'}</td>
                  <td>{fmtTime(c.started_at)}</td><td>{c.outcome ?? '—'}</td><td>{c.notes ?? '—'}</td>
                </tr>
              ))}</tbody></table>
          )}
        </Card>
      )}
      <CheckinModal open={checkin} onClose={() => setCheckin(false)} />
      <CheckoutModal visit={checkout} onClose={() => setCheckout(null)} />
      <CallModal open={logCall} onClose={() => { setLogCall(false); qc.invalidateQueries({ queryKey: ['calls'] }) }} />
    </>
  )
}

function CheckinModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [who, setWho] = useState<{ id: string; name: string } | null>(null)
  const [purpose, setPurpose] = useState('')
  const [lat, setLat] = useState('')
  const [lng, setLng] = useState('')
  const [err, setErr] = useState<string | null>(null)
  function locate() {
    if (!navigator.geolocation) return setErr('This device can’t share its location')
    navigator.geolocation.getCurrentPosition((pos) => { setLat(pos.coords.latitude.toFixed(6)); setLng(pos.coords.longitude.toFixed(6)) }, () => setErr('Location permission was refused'), { timeout: 10_000 })
  }
  const save = useMutation({
    mutationFn: () => {
      const body = { contact_id: who!.id, check_in_lat: lat ? Number(lat) : null, check_in_lng: lng ? Number(lng) : null, purpose: purpose.trim() || null }
      return writeOrQueue('visits', 'create', undefined, body, () => api.post('/visits/checkin', body))
    },
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['visits'] }); toast(isQueued(r) ? 'Check-in saved offline' : 'Checked in'); onClose() }, onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Check in at a customer"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
        if (!who) return setErr('Pick the customer')
        if ((lat && !(Math.abs(Number(lat)) <= 90)) || (lng && !(Math.abs(Number(lng)) <= 180))) return setErr('Location numbers look wrong')
        setErr(null); save.mutate()
      }}>Check in</Button></>}>
      <div className="flex flex-col gap-3">
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} />
        <Field label="Purpose"><Input value={purpose} onChange={(e) => setPurpose(e.target.value)} maxLength={200} placeholder="Show samples" /></Field>
        <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
          <Field label="Latitude"><Input value={lat} onChange={(e) => setLat(e.target.value)} inputMode="decimal" maxLength={12} /></Field>
          <Field label="Longitude"><Input value={lng} onChange={(e) => setLng(e.target.value)} inputMode="decimal" maxLength={12} /></Field>
          <Button onClick={locate}>Use my location</Button>
        </div>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}

function CheckoutModal({ visit, onClose }: { visit: Visit | null; onClose: () => void }) {
  const qc = useQueryClient()
  const [notes, setNotes] = useState('')
  const save = useMutation({
    mutationFn: () => api.post(p`/visits/${visit!.id}/checkout`, { notes: notes.trim() || null, photos: [] }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['visits'] }); toast('Checked out'); setNotes(''); onClose() }, onError: toastError,
  })
  return (
    <Modal open={!!visit} onClose={onClose} title={`Check out · ${visit?.contact_name ?? ''}`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => save.mutate()}>Check out</Button></>}>
      <Field label="What happened on the visit?"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} /></Field>
    </Modal>
  )
}

function CallModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [who, setWho] = useState<{ id: string; name: string } | null>(null)
  const [dir, setDir] = useState<'out' | 'in' | 'missed'>('out')
  const [dur, setDur] = useState('')
  const [outcome, setOutcome] = useState('')
  const [notes, setNotes] = useState('')
  const [at, setAt] = useState(toLocalInput(new Date().toISOString()))
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => {
      const body = { contact_id: who!.id, direction: dir, duration_sec: dir === 'missed' ? 0 : Math.round(Number(dur || 0) * 60), outcome: outcome.trim() || null, notes: notes.trim() || null, started_at: fromLocalInput(at) }
      return writeOrQueue('calls', 'create', undefined, body, () => api.post('/calls', body))
    },
    onSuccess: (r) => { toast(isQueued(r) ? 'Call saved offline' : 'Call logged'); onClose() }, onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Log a call"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
        if (!who) return setErr('Pick the contact')
        if (dur && !(Number(dur) >= 0 && Number(dur) < 600)) return setErr('Minutes look wrong')
        if (!fromLocalInput(at)) return setErr('Pick when it happened')
        setErr(null); save.mutate()
      }}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} label="Contact" />
        <Segmented value={dir} onChange={setDir} label="Direction" options={[{ value: 'out', label: 'Outgoing' }, { value: 'in', label: 'Incoming' }, { value: 'missed', label: 'Missed' }]} />
        <div className="grid grid-cols-2 gap-3">
          <Field label="When"><Input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></Field>
          {dir !== 'missed' && <Field label="Minutes"><Input value={dur} onChange={(e) => setDur(e.target.value)} inputMode="decimal" maxLength={5} /></Field>}
        </div>
        <Field label="Outcome"><Select value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">—</option><option value="interested">Interested</option><option value="call_back">Call back</option><option value="not_interested">Not interested</option><option value="no_answer">No answer</option><option value="converted">Converted</option></Select></Field>
        <Field label="Note after call"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} /></Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}
