import { createRouter } from '@tanstack/react-router'
import { routeTree } from './routeTree.gen'
import { NotFound } from './routes/__root'

export function getRouter() {
  return createRouter({ routeTree, scrollRestoration: true, defaultPreload: false, defaultNotFoundComponent: NotFound })
}

declare module '@tanstack/react-router' {
  interface Register { router: ReturnType<typeof getRouter> }
}
