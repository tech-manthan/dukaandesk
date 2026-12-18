// Shows server-made invoice/quote HTML. It goes only into an iframe with sandbox="" (no scripts,
// no same-origin, no forms, no top navigation), never into the page itself.
import { useQuery } from '@tanstack/react-query'
import { forwardRef } from 'react'
import { api, p } from '~/lib/api'
import { ErrorBox, Loading } from './ui'

export function useDocHtml(id: string) {
  return useQuery({ queryKey: ['doc-html', id], queryFn: () => api.text(p`/documents/${id}/print`), staleTime: 30_000 })
}

export const DocFrame = forwardRef<HTMLIFrameElement, { html: string | undefined; loading?: boolean; error?: unknown; title: string; height?: number }>(
  function DocFrame({ html, loading, error, title, height = 1123 }, ref) {
    if (loading) return <Loading label="Preparing the document…" />
    if (error) return <ErrorBox error={error} />
    return (
      <iframe ref={ref} title={title} sandbox="" srcDoc={html ?? ''} referrerPolicy="no-referrer"
        className="doc-frame w-full rounded-[8px] border border-line bg-white" style={{ height }} />
    )
  },
)
