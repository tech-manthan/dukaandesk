import { createRouter } from '@tanstack/react-router'
import { createIsomorphicFn } from '@tanstack/react-start'
import { getRequestHeader } from '@tanstack/react-start/server'
import { routeTree } from './routeTree.gen'
import { NotFound } from './routes/__root'

/** The per-response CSP nonce. server.mjs makes a fresh one for every page and hands it to the
 *  renderer in this request header (any copy sent by the browser is dropped first). On the client the
 *  router reads it back from the page itself, so this returns nothing there. */
export const NONCE_HEADER = 'x-dd-csp-nonce'
const cspNonce = createIsomorphicFn()
  .server(() => {
    const v = getRequestHeader(NONCE_HEADER)
    return typeof v === 'string' && /^[A-Za-z0-9+/]{16,64}={0,2}$/.test(v) ? v : undefined
  })
  .client((): string | undefined => undefined)

export function getRouter() {
  const nonce = cspNonce()
  return createRouter({
    routeTree, scrollRestoration: true, defaultPreload: false, defaultNotFoundComponent: NotFound,
    ...(nonce ? { ssr: { nonce } } : {}),
  })
}

declare module '@tanstack/react-router' {
  interface Register { router: ReturnType<typeof getRouter> }
}
