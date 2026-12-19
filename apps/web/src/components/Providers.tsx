import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useState, type ReactNode } from 'react'
import { restoreSession } from '~/lib/session'
import { publicApi, ApiError } from '~/lib/api'
import { savedLanguage, setLanguage, type Lang } from '~/lib/i18n'
import { desktop, isTauri } from '~/lib/desktop'
import { Toasts } from './ui'

export const loadStrings = (l: Lang) => publicApi.get(`/i18n/${l === 'hi' ? 'hi' : 'en'}`)

export function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        // Don't retry permission or "module off" answers; retry a flaky network once.
        retry: (n, e) => (e instanceof ApiError ? e.status === 0 && n < 1 : n < 1),
      },
      mutations: { retry: false },
    },
  })
}

export function Providers({ children }: { children: ReactNode }) {
  const [qc] = useState(makeQueryClient)
  useEffect(() => {
    restoreSession()
    setLanguage(savedLanguage(), loadStrings)
    if (isTauri()) desktop.offlineStatus().catch(() => undefined)
  }, [])
  return (
    <QueryClientProvider client={qc}>
      {children}
      <Toasts />
    </QueryClientProvider>
  )
}
