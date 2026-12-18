import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { ContactPicker, ScoreChip, fmtPhone, type Contact } from '~/components/shared'
import { Button, Card, Empty, ErrorBox, Field, Input, Loading, Notice, PageHeader, Segmented, Select, Textarea, toast, toastError } from '~/components/ui'
import { api } from '~/lib/api'
import { can, isOn } from '~/lib/flags'

type Task = 'reply' | 'followup' | 'summary' | 'next_action'
export const Route = createFileRoute('/_app/assistant')({
  validateSearch: (s: Record<string, unknown>): { contact?: string; task?: Task } => ({
    contact: typeof s.contact === 'string' && /^[0-9a-f-]{36}$/i.test(s.contact) ? s.contact : undefined,
    task: ['reply', 'followup', 'summary', 'next_action'].includes(s.task as string) ? (s.task as Task) : undefined,
  }),
  component: Assistant,
})

const TASKS: Array<{ value: Task; label: string; hint: string }> = [
  { value: 'reply', label: 'Write a reply', hint: 'A WhatsApp reply to their last message' },
  { value: 'followup', label: 'Follow-up message', hint: 'A polite nudge after a quote or visit' },
  { value: 'summary', label: 'Sum up the customer', hint: 'What happened so far, in a few lines' },
  { value: 'next_action', label: 'What next?', hint: 'The best next step for this lead' },
]

function Assistant() {
  const me = useCurrentMe()
  const search = Route.useSearch()
  const nav = useNavigate()
  const qc = useQueryClient()
  const [who, setWho] = useState<{ id: string; name: string } | null>(search.contact ? { id: search.contact, name: 'Selected contact' } : null)
  const [task, setTask] = useState<Task>(search.task ?? 'reply')
  const [intent, setIntent] = useState('')
  const [lang, setLang] = useState<'en' | 'hi'>(me.user.language === 'hi' ? 'hi' : 'en')
  const [out, setOut] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const hot = useQuery({ queryKey: ['leads', 'hot'], queryFn: () => api.get<Contact[]>('/leads/hot'), enabled: isOn(me.flags, 'lead_scoring') })
  const gen = useMutation({
    mutationFn: () => api.post<{ text: string }>(`/ai/${task}`, { contact_id: who!.id, intent: intent.trim(), language: lang }),
    onSuccess: (r) => setOut(r.text), onError: toastError,
  })
  const rescore = useMutation({ mutationFn: () => api.post<{ rescored: number }>('/scoring/recompute', {}), onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['leads', 'hot'] }); toast(`Updated ${r.rescored} scores`) }, onError: toastError })
  const isMessage = task === 'reply' || task === 'followup'

  return (
    <>
      <PageHeader title="AI assistant" sub="Drafts replies and follow-ups, sums up customers and picks the next step. You always check before sending." />
      {!isOn(me.flags, 'ai_assistant') ? <Notice tone="amber">The AI assistant module is off.</Notice> : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_380px]">
          <Card title="Ask the assistant">
            <div className="flex flex-col gap-3">
              <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} label="About which contact" />
              <Segmented value={task} onChange={(v) => { setTask(v); setOut('') }} label="Task" options={TASKS.map((t) => ({ value: t.value, label: t.label }))} />
              <div className="text-[13px] text-muted">{TASKS.find((t) => t.value === task)?.hint}</div>
              <div className="grid grid-cols-[1fr_160px] gap-3">
                <Field label="Anything to include?"><Input value={intent} onChange={(e) => setIntent(e.target.value)} maxLength={200} placeholder="price, delivery date, discount…" /></Field>
                <Field label="Language"><Select value={lang} onChange={(e) => setLang(e.target.value as 'en' | 'hi')}><option value="en">English</option><option value="hi">Hindi / Hinglish</option></Select></Field>
              </div>
              {err && <div className="text-[13px] text-bad">{err}</div>}
              <div><Button variant="primary" icon="sparkle" busy={gen.isPending} onClick={() => { if (!who) return setErr('Pick a contact first'); setErr(null); gen.mutate() }}>Write it</Button></div>
              {out && (
                <div className="rounded-[12px] border border-line bg-[#F6F8F7] p-3">
                  <Textarea rows={5} value={out} onChange={(e) => setOut(e.target.value)} aria-label="Draft" />
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button small onClick={() => navigator.clipboard?.writeText(out).then(() => toast('Copied'))}>Copy</Button>
                    {isMessage && isOn(me.flags, 'whatsapp') && who && <Button small variant="whatsapp" icon="whatsapp" onClick={() => nav({ to: '/inbox', search: { contact: who.id, text: out.slice(0, 1000) } })}>Open in WhatsApp inbox</Button>}
                    <Link to="/contacts/$id" params={{ id: who!.id }} className="self-center text-[14px]">Open contact</Link>
                  </div>
                  <p className="mb-0 mt-2 text-[12px] text-muted">Written by the stand-in AI service in this build. Nothing is sent until you send it.</p>
                </div>
              )}
            </div>
          </Card>
          <div className="flex flex-col gap-4">
            {isOn(me.flags, 'lead_scoring') && (
              <Card title="Hot leads" sub="Score 60 and above" actions={can(me.permissions, me.user.role, 'view_all') ? <Button small icon="sync" busy={rescore.isPending} onClick={() => rescore.mutate()}>Update scores</Button> : undefined} pad={false}>
                {hot.isLoading ? <Loading /> : hot.error ? <div className="p-4"><ErrorBox error={hot.error} /></div> : !hot.data?.length ? <Empty icon="flame" title="No hot leads right now" /> : (
                  <ul className="m-0 list-none p-0">{hot.data.map((c) => (
                    <li key={c.id} className="flex items-center justify-between gap-2 border-t border-line px-4 py-2">
                      <div><Link to="/contacts/$id" params={{ id: c.id }} className="font-semibold">{c.name}</Link><div className="text-[12px] text-muted">{fmtPhone(c.phone)}</div></div>
                      <div className="flex items-center gap-2"><ScoreChip score={c.score} /><Button small onClick={() => { setWho({ id: c.id, name: c.name }); setTask('next_action'); setOut('') }}>Ask</Button></div>
                    </li>
                  ))}</ul>
                )}
              </Card>
            )}
            {isOn(me.flags, 'voice_notes') && <VoiceNote contact={who} />}
          </div>
        </div>
      )}
    </>
  )
}

function VoiceNote({ contact }: { contact: { id: string; name: string } | null }) {
  const qc = useQueryClient()
  const [text, setText] = useState('')
  const [rec, setRec] = useState<MediaRecorder | null>(null)
  const [audio, setAudio] = useState<{ b64: string; mime: string } | null>(null)
  const chunks = useRef<Blob[]>([])
  const [result, setResult] = useState<string | null>(null)
  const send = useMutation({
    mutationFn: () => api.post<{ transcript: string; contact?: { name: string }; task?: { title: string }; note?: string }>('/voice-notes', {
      audio_base64: audio?.b64 ?? '', mime: audio?.mime ?? 'audio/webm', transcript_hint: text.trim(), contact_id: contact?.id ?? '',
    }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['tasks'] }); qc.invalidateQueries({ queryKey: ['contacts'] })
      setResult(r.contact ? `New lead added: ${r.contact.name}` : r.task ? `Follow-up added: ${r.task.title}` : r.note ?? 'Saved')
      setText(''); setAudio(null)
    },
    onError: toastError,
  })
  async function start() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const r = new MediaRecorder(stream)
      chunks.current = []
      r.ondataavailable = (e) => chunks.current.push(e.data)
      r.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(chunks.current, { type: r.mimeType || 'audio/webm' })
        if (blob.size > 5 * 1024 * 1024) return toast('Keep voice notes under a minute')
        const buf = new Uint8Array(await blob.arrayBuffer())
        let bin = ''
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
        setAudio({ b64: btoa(bin), mime: blob.type })
      }
      r.start(); setRec(r)
      setTimeout(() => { if (r.state === 'recording') r.stop(); setRec(null) }, 60_000)
    } catch { toast('Microphone permission was refused') }
  }
  return (
    <Card title="Voice note" sub="Say “call Sharma ji tomorrow 11 am” or “new lead Ramesh 98260…”">
      <div className="flex flex-col gap-2">
        <div className="flex gap-2">
          {!rec ? <Button icon="mic" onClick={start}>Record</Button> : <Button variant="danger" onClick={() => { rec.stop(); setRec(null) }}>Stop</Button>}
          {audio && <span className="self-center text-[13px] text-muted">Recording ready</span>}
        </div>
        <Field label="Or type what you said" hint="The stand-in transcriber in this build uses this text."><Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} maxLength={500} /></Field>
        <div className="text-[12px] text-muted">{contact ? `Attached to ${contact.name}` : 'Pick a contact above to attach notes to them'}</div>
        <div><Button variant="primary" busy={send.isPending} disabled={!audio && !text.trim()} onClick={() => send.mutate()}>Save voice note</Button></div>
        {result && <Notice tone="green">{result}</Notice>}
      </div>
    </Card>
  )
}
