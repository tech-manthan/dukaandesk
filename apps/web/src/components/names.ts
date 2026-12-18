import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api, type Paged } from '~/lib/api'
import type { Contact } from './shared'

/** Contact id → name for list pages whose rows carry only contact_id (the first 500 contacts). */
export function useContactNames() {
  const q = useQuery({ queryKey: ['contacts', 'names'], queryFn: () => api.get<Paged<Contact>>('/contacts', { limit: 500 }), staleTime: 5 * 60_000 })
  return useMemo(() => new Map((q.data?.items ?? []).map((c) => [c.id, c.name])), [q.data])
}
