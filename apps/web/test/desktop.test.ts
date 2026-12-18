import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '~/lib/api'
import { __setDesktopForTests, desktop, desktopStatus, isNetworkError, isQueued, listWithCache, writeOrQueue } from '~/lib/desktop'

function fakeInvoke() {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = []
  const cache: Record<string, unknown[]> = { contacts: [{ id: 'c1', name: 'Cached Ramesh' }] }
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args })
    if (cmd === 'cache_put') { cache[args!.entity as string] = args!.rows as unknown[]; return (args!.rows as unknown[]).length }
    if (cmd === 'cache_list') return cache[args!.entity as string] ?? []
    if (cmd === 'queue_op') return 3
    if (cmd === 'offline_status') return { online: false, pending: 3, last_sync: null }
    if (cmd === 'sync_now') return { pushed: 3, pulled: 10, errors: [] }
    if (cmd === 'load_token') return 'tok'
    return null
  })
  __setDesktopForTests({ invoke: invoke as any, tauri: true })
  return { calls, invoke }
}
const offline = () => Promise.reject(new ApiError(0, 'network', 'offline'))
afterEach(() => __setDesktopForTests({ invoke: null, tauri: null }))

describe('desktop offline fallback', () => {
  it('caches list rows with cache_put when online', async () => {
    const { calls } = fakeInvoke()
    const r = await listWithCache('contacts', async () => ({ items: [{ id: 'c2' }], total: 1 }))
    expect(r.items).toEqual([{ id: 'c2' }])
    await Promise.resolve()
    expect(calls.find((c) => c.cmd === 'cache_put')?.args).toEqual({ entity: 'contacts', rows: [{ id: 'c2' }] })
  })
  it('falls back to cache_list when the fetch fails offline', async () => {
    const { calls } = fakeInvoke()
    const r = await listWithCache('contacts', offline, ' ram ')
    expect(r.offline).toBe(true)
    expect(r.items).toEqual([{ id: 'c1', name: 'Cached Ramesh' }])
    expect(calls.find((c) => c.cmd === 'cache_list')?.args).toEqual({ entity: 'contacts', q: 'ram' })
    expect(desktopStatus.get().online).toBe(false)
  })
  it('does not hide real HTTP errors behind the cache', async () => {
    fakeInvoke()
    await expect(listWithCache('contacts', () => Promise.reject(new ApiError(403, 'forbidden', 'no')))).rejects.toThrow('no')
  })
  it('queues a write with queue_op when offline', async () => {
    const { calls } = fakeInvoke()
    const r = await writeOrQueue('contacts', 'update', 'c1', { name: 'X' }, offline)
    expect(isQueued(r)).toBe(true)
    const op = calls.find((c) => c.cmd === 'queue_op')!.args!.op as Record<string, unknown>
    expect(op).toMatchObject({ entity: 'contacts', action: 'update', id: 'c1', data: { name: 'X' } })
    expect(typeof op.op_id).toBe('string')
    expect(desktopStatus.get().pending).toBe(3)
  })
  it('never queues entities the sync API does not know', async () => {
    fakeInvoke()
    await expect(writeOrQueue('cashbook', 'create', undefined, {}, offline)).rejects.toBeInstanceOf(ApiError)
  })
  it('in a normal browser it just runs the call', async () => {
    __setDesktopForTests({ tauri: false })
    expect(await writeOrQueue('contacts', 'create', undefined, {}, async () => 'done')).toBe('done')
    expect(await desktop.loadToken()).toBeNull()
    await expect(writeOrQueue('contacts', 'create', undefined, {}, offline)).rejects.toBeInstanceOf(ApiError)
  })
  it('sync_now passes the API base and token, then refreshes status', async () => {
    const { calls } = fakeInvoke()
    const r = await desktop.syncNow('http://localhost:8080', 'tok')
    expect(r.pushed).toBe(3)
    expect(calls[0]).toEqual({ cmd: 'sync_now', args: { apiBase: 'http://localhost:8080', token: 'tok' } })
    expect(calls.some((c) => c.cmd === 'offline_status')).toBe(true)
  })
  it('print_html and tokens go through the bridge', async () => {
    const { calls } = fakeInvoke()
    await desktop.printHtml('<p>x</p>')
    await desktop.saveToken('t')
    expect(await desktop.loadToken()).toBe('tok')
    expect(calls.map((c) => c.cmd)).toEqual(['print_html', 'save_token', 'load_token'])
  })
  it('knows a network error from an HTTP error', () => {
    expect(isNetworkError(new ApiError(0, 'network', ''))).toBe(true)
    expect(isNetworkError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isNetworkError(new ApiError(500, 'x', ''))).toBe(false)
    expect(isNetworkError(new ApiError(0, 'aborted', ''))).toBe(false)
  })
})
