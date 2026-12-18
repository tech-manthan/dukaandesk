/// <reference types="vite/client" />
import type { ReactNode } from 'react'
import { Outlet, createRootRoute, HeadContent, Scripts, Link } from '@tanstack/react-router'
import { Providers } from '~/components/Providers'
import { IS_SPA_BUILD } from '~/lib/config'
import appCss from '~/styles.css?url'

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'theme-color', content: '#0B6E69' },
      { name: 'referrer', content: 'strict-origin-when-cross-origin' },
      { title: 'DukaanDesk' },
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', href: '/favicon.ico', sizes: '48x48' },
      { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
      { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
      { rel: 'mask-icon', href: '/safari-pinned-tab.svg', color: '#0B6E69' },
      { rel: 'manifest', href: '/site.webmanifest' },
    ],
  }),
  component: RootComponent,
  notFoundComponent: NotFound,
})

function RootComponent() {
  if (IS_SPA_BUILD) return <Providers><Outlet /></Providers>
  return (
    <html lang="en">
      <head><HeadContent /></head>
      <body>
        <Providers><Outlet /></Providers>
        <Scripts />
      </body>
    </html>
  )
}

export function NotFound(): ReactNode {
  return (
    <div className="mx-auto mt-24 max-w-[420px] text-center">
      <img src="/brand/dukaandesk-symbol.svg" alt="" width={48} height={48} className="mx-auto" />
      <h1 className="mt-4 text-[26px] font-semibold">Page not found</h1>
      <p className="text-muted">The page you opened doesn't exist or has moved.</p>
      <Link to="/" className="font-semibold">Go to DukaanDesk</Link>
    </div>
  )
}
