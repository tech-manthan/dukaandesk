import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { PublicLayout, brandColour, type PublicBusiness } from '~/components/PublicLayout'
import { Button, Card, Check, ErrorBox, Field, Input, Loading, Notice, Textarea } from '~/components/ui'
import { isApiError, p, publicApi } from '~/lib/api'
import { addDays, fmtTime, inr, isPhone10, normPhone, todayIST } from '~/lib/format'
import { useI18n } from '~/lib/i18n'

export const Route = createFileRoute('/book/$slug')({
  head: () => ({ meta: [{ title: 'Book a visit · DukaanDesk' }, { name: 'robots', content: 'noindex' }] }),
  component: Booking,
})

interface Svc { id: string; name: string; price_paise: number; duration_min: number }
interface Slot { start: string; end: string }
const dayLabel = (ymd: string) => new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${ymd}T00:00:00Z`))

function Booking() {
  const { slug } = Route.useParams()
  const { t } = useI18n()
  const page = useQuery({ queryKey: ['public', 'book', slug], queryFn: () => publicApi.get<{ business: PublicBusiness; services: Svc[] }>(p`/book/${slug}`), retry: false })
  const [svc, setSvc] = useState<string>('')
  const [day, setDay] = useState(addDays(todayIST(), 1))
  const [slot, setSlot] = useState('')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [notes, setNotes] = useState('')
  const [wa, setWa] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const service = page.data?.services.find((s) => s.id === svc) ?? page.data?.services[0]
  const slots = useQuery({ queryKey: ['public', 'slots', slug, service?.id, day], queryFn: () => publicApi.get<Slot[]>(p`/book/${slug}/slots`, { service_id: service!.id, date: day }), enabled: !!service })
  const book = useMutation({
    mutationFn: () => publicApi.post<{ id: string }>(p`/book/${slug}`, { service_id: service!.id, starts_at: slot, name: name.trim(), phone: normPhone(phone), notes: [notes.trim(), wa ? '' : 'No WhatsApp please'].filter(Boolean).join(' · ') }),
    onError: (e) => {
      if (isApiError(e) && e.code === 'slot_taken') { setErr('That time was just taken. Please pick another.'); setSlot(''); slots.refetch() }
      else setErr(isApiError(e) && e.status === 429 ? 'Too many tries. Please wait a minute.' : e instanceof Error ? e.message : 'Could not book')
    },
  })
  if (page.isLoading) return <PublicLayout><Loading /></PublicLayout>
  if (page.error || !page.data) return <PublicLayout><ErrorBox error={page.error} /></PublicLayout>
  const b = page.data.business
  const days = Array.from({ length: 7 }, (_, i) => addDays(todayIST(), i))
  if (book.isSuccess) {
    return (
      <PublicLayout business={b}>
        <Card><h1 className="mt-0 text-[22px]">{t('pub.book.done')}</h1><p className="mb-0">{service?.name} · {dayLabel(day)}, {fmtTime(slot)}</p></Card>
      </PublicLayout>
    )
  }
  function submit() {
    if (!service) return setErr('Pick a service')
    if (!slot) return setErr('Pick a time')
    if (name.trim().length < 2) return setErr('Please give your name')
    if (!isPhone10(normPhone(phone))) return setErr('Please give a 10-digit mobile number')
    setErr(null); book.mutate()
  }
  const accent = brandColour(b)
  return (
    <PublicLayout business={b}>
      <h1 className="mb-1 mt-0 text-[26px]">{t('pub.book.title')}</h1>
      <p className="mt-0 text-muted">{b.branding?.tagline ?? `Pick a time that suits you. ${b.name} will confirm on WhatsApp.`}</p>
      <div className="flex flex-col gap-4">
        <Card title={t('pub.book.service')}>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">{page.data.services.map((s) => (
            <button key={s.id} type="button" aria-pressed={service?.id === s.id} onClick={() => { setSvc(s.id); setSlot('') }}
              className="rounded-[10px] border-2 p-3 text-left" style={{ borderColor: service?.id === s.id ? accent : '#E2E7E6' }}>
              <div className="flex justify-between font-semibold"><span>{s.name}</span><span className="money">{s.price_paise ? inr(s.price_paise) : t('pub.free')}</span></div>
              <div className="text-[13px] text-muted">{s.duration_min} min</div>
            </button>
          ))}</div>
        </Card>
        <Card title={t('pub.book.when')}>
          <div className="mb-3 flex flex-wrap gap-2">{days.map((d) => (
            <button key={d} type="button" aria-pressed={day === d} onClick={() => { setDay(d); setSlot('') }} className="rounded-[8px] border px-3 py-1.5 text-[13px]"
              style={day === d ? { background: accent, borderColor: accent, color: '#fff' } : { borderColor: '#E2E7E6' }}>{dayLabel(d)}</button>
          ))}</div>
          {slots.isLoading ? <Loading /> : !slots.data?.length ? <div className="text-[14px] text-muted">{t('pub.nofree')}</div> : (
            <div className="flex flex-wrap gap-2">{slots.data.map((s) => (
              <button key={s.start} type="button" aria-pressed={slot === s.start} onClick={() => setSlot(s.start)} className="rounded-[8px] border px-3 py-1.5 text-[14px]"
                style={slot === s.start ? { background: accent, borderColor: accent, color: '#fff' } : { borderColor: '#E2E7E6' }}>{fmtTime(s.start)}</button>
            ))}</div>
          )}
        </Card>
        <Card title={t('pub.book.details')}>
          <form className="grid grid-cols-1 gap-3 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); submit() }}>
            <Field label={t('pub.name')} required><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="name" /></Field>
            <Field label={t('pub.mobile')} required><Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" maxLength={14} autoComplete="tel" placeholder="98XXX XXXXX" /></Field>
            <Field label={t('pub.notes')} className="md:col-span-2"><Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} /></Field>
            <div className="md:col-span-2"><Check label="Send me the confirmation and reminder on WhatsApp" checked={wa} onChange={setWa} /></div>
            {slot && service && <div className="md:col-span-2 text-[14px]"><b>{service.name}</b> · {dayLabel(day)}, {fmtTime(slot)} · {service.price_paise ? `${inr(service.price_paise)}, pay after the visit` : t('pub.free')}</div>}
            {err && <div className="md:col-span-2"><Notice tone="red">{err}</Notice></div>}
            <div className="md:col-span-2"><Button type="submit" variant="primary" busy={book.isPending}>{t('pub.book.confirm')}</Button></div>
          </form>
        </Card>
      </div>
    </PublicLayout>
  )
}
