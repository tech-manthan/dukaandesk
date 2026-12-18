import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { ContactPicker, useStaff } from '~/components/shared'
import { Button, Card, Check, Empty, ErrorBox, Field, Input, Loading, Modal, PageHeader, Segmented, Select, StatusChip, Textarea, toast, toastError } from '~/components/ui'
import { api, isApiError, p, type Paged } from '~/lib/api'
import { publicWebBase } from '~/lib/config'
import { can } from '~/lib/flags'
import { addDays, fmtTime, inr, paiseToInput, parseRupees, todayIST } from '~/lib/format'

export const Route = createFileRoute('/_app/appointments')({ component: Appointments })

interface Service { id: string; name: string; duration_min: number; price_paise: number; staff_ids: string[] | null; hours: Record<string, [string, string]> | null; active: boolean }
interface Appt { id: string; service_id: string | null; contact_id: string | null; staff_id: string | null; starts_at: string; ends_at: string | null; status: string; notes: string | null; source: string; contact_name?: string; service_name?: string; staff_name?: string; phone?: string }
interface Slot { start: string; end: string }
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const istDay = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso))
const istHour = (iso: string) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }).format(new Date(iso)))

/** Monday of the week that holds ymd (dates are plain YYYY-MM-DD calendar days). */
export function weekStart(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`).getUTCDay() // 0 = Sunday
  return addDays(ymd, d === 0 ? -6 : 1 - d)
}
const dayLabel = (ymd: string, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-IN', { ...opts, timeZone: 'UTC' }).format(new Date(`${ymd}T00:00:00Z`))

function Appointments() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const staff = useStaff()
  const [view, setView] = useState<'day' | 'week'>('week')
  const [anchor, setAnchor] = useState(todayIST())
  const [who, setWho] = useState('')
  const [book, setBook] = useState(false)
  const [open, setOpen] = useState<Appt | null>(null)
  const [svc, setSvc] = useState<Service | 'new' | null>(null)
  const from = view === 'week' ? weekStart(anchor) : anchor
  const days = view === 'week' ? Array.from({ length: 7 }, (_, i) => addDays(from, i)) : [anchor]
  const to = days[days.length - 1]!
  const appts = useQuery({ queryKey: ['appointments', from, to], queryFn: () => api.get<Appt[]>('/appointments', { from, to }) })
  const services = useQuery({ queryKey: ['appointment-services'], queryFn: () => api.get<Paged<Service>>('/appointment-services') })
  const list = (appts.data ?? []).filter((a) => !who || a.staff_id === who)
  const hours = useMemo(() => { const hs = list.map((a) => istHour(a.starts_at)); return Array.from({ length: Math.max(19, ...hs, 0) - Math.min(9, ...hs) + 1 }, (_, i) => Math.min(9, ...hs) + i) }, [list])
  const today = todayIST()
  const todays = (appts.data ?? []).filter((a) => istDay(a.starts_at) === today && a.status !== 'cancelled')
  const bookingUrl = `${publicWebBase()}/book/${encodeURIComponent(me.tenant.slug ?? '')}`
  const setStatus = useMutation({
    mutationFn: ({ a, status }: { a: Appt; status: string }) => api.patch(p`/appointments/${a.id}`, { status }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['appointments'] }); setOpen(null); toast('Updated') }, onError: toastError,
  })

  return (
    <>
      <PageHeader title="Appointments" sub="Installation and service visits · booked by your team or by customers online"
        actions={<>
          <Segmented value={view} onChange={setView} label="View" options={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }]} />
          <Select aria-label="Staff" value={who} onChange={(e) => setWho(e.target.value)}><option value="">Everyone</option>{(staff.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>
          <Button variant="add" icon="plus" onClick={() => setBook(true)}>New appointment</Button>
        </>} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_320px]">
        <Card pad={false}>
          <div className="flex items-center justify-between px-4 py-3">
            <div className="flex gap-1"><Button small icon="chevronLeft" aria-label="Earlier" onClick={() => setAnchor(addDays(anchor, view === 'week' ? -7 : -1))} /><Button small onClick={() => setAnchor(todayIST())}>Today</Button><Button small icon="chevronRight" aria-label="Later" onClick={() => setAnchor(addDays(anchor, view === 'week' ? 7 : 1))} /></div>
            <div className="font-semibold">{dayLabel(from, { day: 'numeric', month: 'short' })}{view === 'week' ? ` – ${dayLabel(to, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</div>
          </div>
          {appts.isLoading ? <Loading /> : appts.error ? <div className="p-4"><ErrorBox error={appts.error} /></div> : (
            <div className="overflow-x-auto">
              <div className="grid min-w-[720px]" style={{ gridTemplateColumns: `56px repeat(${days.length}, minmax(0, 1fr))` }}>
                <div />
                {days.map((d) => <div key={d} className={`border-b border-line px-2 py-2 text-center text-[13px] font-semibold ${d === today ? 'text-[#0B6E69]' : ''}`}>{dayLabel(d, { weekday: 'short', day: 'numeric' })}</div>)}
                {hours.map((h) => (
                  <div key={h} className="contents">
                    <div className="border-t border-line px-1 py-1 text-right text-[11px] text-muted">{h % 12 || 12} {h < 12 ? 'AM' : 'PM'}</div>
                    {days.map((d) => (
                      <div key={d} className="min-h-[52px] border-l border-t border-line p-1">
                        {list.filter((a) => istDay(a.starts_at) === d && istHour(a.starts_at) === h).map((a) => (
                          <button key={a.id} onClick={() => setOpen(a)} className={`mb-1 block w-full rounded-[6px] px-1.5 py-1 text-left text-[12px] ${a.status === 'cancelled' ? 'bg-[#EDF0EF] text-muted line-through' : a.source === 'online' ? 'bg-[#FFF3D6]' : 'bg-[#E8F5F3]'}`}>
                            <b>{fmtTime(a.starts_at)} {a.service_name ?? 'Visit'}</b><br />{a.contact_name ?? ''}{a.staff_name ? ` · ${a.staff_name.split(' ')[0]}` : ''}
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>
        <div className="flex flex-col gap-4">
          <Card title="Your booking page" sub="Customers pick a slot themselves">
            <a href={bookingUrl} target="_blank" rel="noopener noreferrer" className="break-all font-mono text-[12px]">{bookingUrl}</a>
            <div className="mt-2 flex gap-2">
              <Button small onClick={() => navigator.clipboard?.writeText(bookingUrl).then(() => toast('Link copied'))}>Copy link</Button>
              <Button small variant="whatsapp" onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(`Book a slot with ${me.tenant.name}: ${bookingUrl}`)}`, '_blank', 'noopener,noreferrer')}>Share on WhatsApp</Button>
            </div>
          </Card>
          <Card title="Services on the page" actions={can(me.permissions, me.user.role, 'settings') ? <Button small icon="plus" onClick={() => setSvc('new')}>Add</Button> : undefined}>
            {!services.data?.items.length ? <Empty icon="calendar" title="No services yet" /> : (
              <ul className="m-0 list-none p-0">{services.data.items.map((s) => (
                <li key={s.id} className="flex items-center justify-between border-b border-line py-2 last:border-0">
                  <button className="text-left" onClick={() => setSvc(s)}><span className="font-semibold">{s.name}</span>{!s.active && <span className="text-muted"> · off</span>}<br /><span className="text-[12px] text-muted">{s.duration_min} min · {s.price_paise ? inr(s.price_paise) : 'free'}</span></button>
                </li>
              ))}</ul>
            )}
          </Card>
          <Card title="Today" sub={dayLabel(today, { weekday: 'long', day: 'numeric', month: 'short' })}>
            {!todays.length ? <div className="text-[14px] text-muted">Nothing booked today</div> : todays.map((a) => (
              <button key={a.id} onClick={() => setOpen(a)} className="block w-full border-b border-line py-2 text-left last:border-0"><b>{fmtTime(a.starts_at)}</b> {a.service_name} · {a.contact_name}<div className="text-[12px] text-muted">{a.staff_name ?? 'Anyone'} · {a.source === 'online' ? 'booked online' : 'booked by team'}</div></button>
            ))}
          </Card>
        </div>
      </div>
      {book && <BookModal services={services.data?.items ?? []} onClose={() => setBook(false)} />}
      {open && (
        <Modal open onClose={() => setOpen(null)} title={`${open.service_name ?? 'Appointment'} · ${fmtTime(open.starts_at)}`}>
          <div className="flex flex-col gap-2 text-[14px]">
            <div>{open.contact_name} {open.phone && <span className="text-muted">· {open.phone}</span>}</div>
            <div>{dayLabel(istDay(open.starts_at), { weekday: 'long', day: 'numeric', month: 'long' })}, {fmtTime(open.starts_at)}{open.ends_at ? ` – ${fmtTime(open.ends_at)}` : ''}</div>
            <div>With: {open.staff_name ?? 'Anyone'} · <StatusChip status={open.status} /></div>
            {open.notes && <div className="whitespace-pre-wrap text-muted">{open.notes}</div>}
            <div className="mt-2 flex flex-wrap gap-2">
              {open.status === 'booked' && <Button small variant="primary" onClick={() => setStatus.mutate({ a: open, status: 'confirmed' })}>Confirm</Button>}
              {['booked', 'confirmed'].includes(open.status) && <>
                <Button small onClick={() => setStatus.mutate({ a: open, status: 'done' })}>Mark done</Button>
                <Button small onClick={() => setStatus.mutate({ a: open, status: 'no_show' })}>No-show</Button>
                <Button small variant="danger" onClick={() => confirm('Cancel this appointment? The customer gets a WhatsApp message.') && setStatus.mutate({ a: open, status: 'cancelled' })}>Cancel</Button>
              </>}
            </div>
          </div>
        </Modal>
      )}
      {svc && <ServiceForm service={svc === 'new' ? null : svc} staff={staff.data ?? []} canDelete={can(me.permissions, me.user.role, 'delete')} onClose={() => setSvc(null)} />}
    </>
  )
}

function BookModal({ services, onClose }: { services: Service[]; onClose: () => void }) {
  const qc = useQueryClient()
  const staff = useStaff()
  const [serviceId, setServiceId] = useState(services.find((s) => s.active)?.id ?? '')
  const [date, setDate] = useState(todayIST())
  const [slot, setSlot] = useState('')
  const [who, setWho] = useState<{ id: string; name: string } | null>(null)
  const [staffId, setStaffId] = useState('')
  const [notes, setNotes] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const slots = useQuery({ queryKey: ['slots', serviceId, date], queryFn: () => api.get<Slot[]>('/appointments/slots', { service_id: serviceId, date }), enabled: !!serviceId && /^\d{4}-\d{2}-\d{2}$/.test(date) })
  const save = useMutation({
    mutationFn: () => api.post('/appointments', { service_id: serviceId, contact_id: who!.id, staff_id: staffId || undefined, starts_at: new Date(slot).toISOString(), notes: notes.trim() }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['appointments'] }); toast('Booked. The customer gets a WhatsApp confirmation.'); onClose() },
    onError: (e) => { if (isApiError(e) && e.code === 'slot_taken') { setErr('That slot was just taken. Pick another.'); slots.refetch() } else toastError(e) },
  })
  return (
    <Modal open onClose={onClose} title="New appointment" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
      if (!serviceId) return setErr('Pick a service')
      if (!slot) return setErr('Pick a time')
      if (!who) return setErr('Pick the customer')
      setErr(null); save.mutate()
    }}>Book</Button></>}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Service"><Select value={serviceId} onChange={(e) => { setServiceId(e.target.value); setSlot('') }}>{services.filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
          <Field label="Day"><Input type="date" value={date} min={todayIST()} onChange={(e) => { setDate(e.target.value); setSlot('') }} /></Field>
        </div>
        <Field label="Free times">
          {slots.isLoading ? <Loading /> : !slots.data?.length ? <div className="text-[13px] text-muted">No free times that day</div> : (
            <div className="flex flex-wrap gap-1.5">{slots.data.map((s) => (
              <button key={s.start} type="button" onClick={() => setSlot(s.start)} aria-pressed={slot === s.start}
                className={`rounded-[8px] border px-2.5 py-1 text-[13px] ${slot === s.start ? 'border-[#0B6E69] bg-[#0B6E69] text-white' : 'border-line hover:border-[#0B6E69]'}`}>{fmtTime(s.start)}</button>
            ))}</div>
          )}
        </Field>
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} />
        <Field label="With"><Select value={staffId} onChange={(e) => setStaffId(e.target.value)}><option value="">Anyone free</option>{(staff.data ?? []).filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        <Field label="Notes"><Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} /></Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}

function ServiceForm({ service, staff, onClose, canDelete }: { service: Service | null; staff: Array<{ id: string; name: string }>; onClose: () => void; canDelete: boolean }) {
  const qc = useQueryClient()
  const [name, setName] = useState(service?.name ?? '')
  const [dur, setDur] = useState(String(service?.duration_min ?? 60))
  const [price, setPrice] = useState(paiseToInput(service?.price_paise))
  const [active, setActive] = useState(service?.active ?? true)
  const [staffIds, setStaffIds] = useState<string[]>(service?.staff_ids ?? [])
  const [hours, setHours] = useState<Record<string, [string, string] | null>>(() => Object.fromEntries(DAYS.map((d) => [d, service ? service.hours?.[d] ?? null : d === 'sun' ? null : ['10:00', '19:00']])))
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => {
      const d = { name: name.trim(), duration_min: Number(dur), price_paise: parseRupees(price || '0') ?? 0, active, staff_ids: staffIds, hours: Object.fromEntries(Object.entries(hours).filter(([, v]) => v)) }
      return service ? api.patch(p`/appointment-services/${service.id}`, d) : api.post('/appointment-services', d)
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['appointment-services'] }); toast('Service saved'); onClose() }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/appointment-services/${service!.id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['appointment-services'] }); onClose() }, onError: toastError })
  return (
    <Modal open onClose={onClose} title={service ? 'Edit service' : 'New service'}
      footer={<>{service && canDelete && <Button variant="danger" className="mr-auto" onClick={() => confirm('Delete this service?') && del.mutate()}>Delete</Button>}<Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
        const m = Number(dur)
        if (name.trim().length < 2) return setErr('Name the service')
        if (!Number.isInteger(m) || m < 5 || m > 600) return setErr('Duration: 5 to 600 minutes')
        if (price && parseRupees(price) === null) return setErr('Enter a price like 500')
        for (const [d, v] of Object.entries(hours)) if (v && !(v[0] < v[1])) return setErr(`${d}: closing time must be after opening`)
        setErr(null); save.mutate()
      }}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-3 gap-3">
          <Field label="Name" className="col-span-3"><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></Field>
          <Field label="Minutes"><Input value={dur} onChange={(e) => setDur(e.target.value)} inputMode="numeric" /></Field>
          <Field label="Price (₹)"><Input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="0 for free" /></Field>
          <div className="flex items-end pb-2"><Check label="Shown on booking page" checked={active} onChange={setActive} /></div>
        </div>
        <Field label="Open hours">
          <div className="flex flex-col gap-1">{DAYS.map((d) => (
            <div key={d} className="grid grid-cols-[70px_auto_1fr_1fr] items-center gap-2 text-[13px]">
              <span className="capitalize">{d}</span>
              <Check label="" checked={!!hours[d]} onChange={(v) => setHours({ ...hours, [d]: v ? ['10:00', '19:00'] : null })} />
              <Input type="time" disabled={!hours[d]} value={hours[d]?.[0] ?? ''} onChange={(e) => setHours({ ...hours, [d]: [e.target.value, hours[d]?.[1] ?? '19:00'] })} aria-label={`${d} opens`} />
              <Input type="time" disabled={!hours[d]} value={hours[d]?.[1] ?? ''} onChange={(e) => setHours({ ...hours, [d]: [hours[d]?.[0] ?? '10:00', e.target.value] })} aria-label={`${d} closes`} />
            </div>
          ))}</div>
        </Field>
        <Field label="Staff who do it (none = anyone)">
          <div className="flex flex-wrap gap-3">{staff.map((s) => <Check key={s.id} label={s.name} checked={staffIds.includes(s.id)} onChange={(v) => setStaffIds(v ? [...staffIds, s.id] : staffIds.filter((x) => x !== s.id))} />)}</div>
        </Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}
