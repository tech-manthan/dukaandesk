/** API origin. Set VITE_API_URL at build time; defaults to the local Go API. */
export const API_BASE: string = String(import.meta.env?.VITE_API_URL || 'http://localhost:8080').replace(/\/+$/, '')

/** True in the static desktop (Tauri) build. */
export const IS_SPA_BUILD = import.meta.env?.VITE_SPA === '1'

export const isBrowser = () => typeof window !== 'undefined'

/** Where customers open public pages (booking, portal, lead forms). Set VITE_PUBLIC_WEB_URL in production;
 *  in a browser it defaults to this site's origin, in the desktop app to the local dev address. */
export function publicWebBase(): string {
  const env = import.meta.env?.VITE_PUBLIC_WEB_URL
  if (env) return String(env).replace(/\/+$/, '')
  if (isBrowser() && /^https?:$/.test(window.location.protocol) && !IS_SPA_BUILD) return window.location.origin
  return 'http://localhost:3000'
}
