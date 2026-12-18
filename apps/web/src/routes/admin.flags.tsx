import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Button, Card, Chip, ErrorBox, Input, Loading, Notice, PageHeader, Toggle, toast, toastError } from '~/components/ui'
import { adminApi, p } from '~/lib/api'

export const Route = createFileRoute('/admin/flags')({ component: GlobalFlags })

interface GFlag { key: string; no: number; name: string; description: string; enabled: boolean; rollout_percent: number; depends_on: string[]; platform: boolean; v1: boolean }

/** Rollout must be a whole number 0–100. */
export const validRollout = (v: string) => /^\d{1,3}$/.test(v.trim()) && Number(v) >= 0 && Number(v) <= 100

function GlobalFlags() {
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['admin', 'flags'], queryFn: () => adminApi.get<GFlag[]>('/flags') })
  const [roll, setRoll] = useState<Record<string, string>>({})
  const put = useMutation({
    mutationFn: ({ key, body }: { key: string; body: { enabled?: boolean; rollout_percent?: number } }) => adminApi.put(p`/flags/${key}`, body),
    onSuccess: (_r, v) => { qc.invalidateQueries({ queryKey: ['admin', 'flags'] }); setRoll((x) => { const n = { ...x }; delete n[v.key]; return n }); toast('Saved') }, onError: toastError,
  })
  if (list.isLoading) return <Loading />
  if (list.error) return <ErrorBox error={list.error} />
  const off = (list.data ?? []).filter((f) => !f.enabled)
  return (
    <>
      <PageHeader title="Global switches" sub="Turn a module off for every business at once (a kill switch), or roll it out to a share of businesses." />
      {off.length ? <Notice tone="red">Switched off for everyone: {off.map((f) => f.name).join(', ')}</Notice> : <Notice tone="green">No kill switches are on right now.</Notice>}
      <Card pad={false}>
        <table className="t"><thead><tr><th>#</th><th>Module</th><th>On for everyone</th><th>Rollout</th><th /></tr></thead>
          <tbody>{(list.data ?? []).map((f) => {
            const v = roll[f.key] ?? String(f.rollout_percent)
            const dirty = roll[f.key] !== undefined && roll[f.key] !== String(f.rollout_percent)
            return (
              <tr key={f.key}>
                <td className="text-muted">F{f.no}</td>
                <td><div className="font-semibold">{f.name} {f.platform && <Chip small tone="gray">platform</Chip>}</div><div className="text-[12px] text-muted">{f.description}</div></td>
                <td><Toggle label={`${f.name} for everyone`} on={f.enabled} disabled={f.platform || put.isPending}
                  onChange={(on) => { if (on || confirm(`Switch ${f.name} off for every business?`)) put.mutate({ key: f.key, body: { enabled: on } }) }} /></td>
                <td><div className="flex items-center gap-1"><Input aria-label={`${f.name} rollout percent`} value={v} onChange={(e) => setRoll({ ...roll, [f.key]: e.target.value })} inputMode="numeric" className="w-[72px]" disabled={f.platform} />%</div></td>
                <td>{dirty && <Button small variant="primary" disabled={!validRollout(v)} onClick={() => put.mutate({ key: f.key, body: { rollout_percent: Number(v) } })}>Save</Button>}</td>
              </tr>
            )
          })}</tbody></table>
      </Card>
    </>
  )
}
