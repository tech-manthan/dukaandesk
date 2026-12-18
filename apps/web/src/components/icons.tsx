// Stroke icons from the approved designs (24 x 24, stroke 1.8). Built as React elements, never as HTML strings.
import type { CSSProperties } from 'react'

type Shape = ['path', string] | ['circle', number, number, number] | ['rect', number, number, number, number, number?]

const P = (d: string): Shape => ['path', d]
export const ICONS = {
  dashboard: [P('M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z')],
  contacts: [['circle', 9, 8, 4], P('M2 21c0-3.9 3.1-7 7-7s7 3.1 7 7'), P('M16 4.5a4 4 0 0 1 0 7'), P('M22 21c0-3-1.8-5.5-4.5-6.5')],
  pipeline: [P('M4 4h4v16H4zM10 4h4v10h-4zM16 4h4v13h-4z')],
  followups: [P('M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8'), P('M10 20a2 2 0 0 0 4 0')],
  whatsapp: [P('M21 12a8 8 0 0 1-11.6 7.1L4 21l1.9-5.4A8 8 0 1 1 21 12z')],
  field: [P('M12 21s-7-6.2-7-11a7 7 0 1 1 14 0c0 4.8-7 11-7 11z'), ['circle', 12, 10, 2.5]],
  calendar: [['rect', 3, 5, 18, 16, 2], P('M3 10h18M8 3v4M16 3v4')],
  invoice: [P('M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z'), P('M14 3v6h6M8 13h8M8 17h5')],
  rupee: [P('M6 4h12M6 9h12M9 4c4 0 6 2 6 5s-2 5-6 5H6l8 7')],
  khata: [P('M4 4h11a3 3 0 0 1 3 3v13H7a3 3 0 0 1-3-3z'), P('M4 17a3 3 0 0 1 3-3h11')],
  cash: [['rect', 3, 6, 18, 14, 2], P('M3 10h18M16 15h2')],
  campaigns: [P('M3 11v2a1 1 0 0 0 1 1h3l8 5V5L7 10H4a1 1 0 0 0-1 1z'), P('M19 9a4 4 0 0 1 0 6')],
  gift: [['rect', 3, 8, 18, 5], P('M5 13v8h14v-8M12 8v13M12 8S10 3 7.5 4.5 9 8 12 8zM12 8s2-5 4.5-3.5S15 8 12 8z')],
  bolt: [P('M13 2 4 14h7l-1 8 9-12h-7z')],
  ticket: [P('M3 7h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4z'), P('M13 7v10')],
  renew: [P('M20 11a8 8 0 0 0-14.6-4.5L3 9'), P('M3 4v5h5M4 13a8 8 0 0 0 14.6 4.5L21 15M21 20v-5h-5')],
  box: [P('M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z'), P('M3 7.5 12 12l9-4.5M12 12v9')],
  staff: [['circle', 10, 8, 4], P('M3 21c0-3.9 3.1-7 7-7 1.2 0 2.4.3 3.4.9'), ['circle', 18, 17, 2.5], P('M18 13v1.5M18 19.5V21M14 17h1.5M20.5 17H22')],
  plug: [P('M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5')],
  settings: [['circle', 12, 12, 3], P('M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1')],
  search: [['circle', 11, 11, 7], P('M21 21l-5-5')],
  bell: [P('M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8'), P('M10 20a2 2 0 0 0 4 0')],
  plus: [P('M12 5v14M5 12h14')],
  x: [P('M6 6l12 12M18 6 6 18')],
  check: [P('M5 12l5 5L20 7')],
  phone: [P('M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2')],
  sparkle: [P('M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z'), P('M19 3v4M17 5h4')],
  upload: [P('M12 16V4M7 9l5-5 5 5'), P('M4 20h16')],
  download: [P('M12 4v12M7 11l5 5 5-5'), P('M4 20h16')],
  print: [P('M6 9V3h12v6'), ['rect', 3, 9, 18, 8, 2], P('M7 14h10v7H7z')],
  send: [P('M22 2 11 13M22 2l-7 20-4-9-9-4z')],
  flame: [P('M12 22a7 7 0 0 0 7-7c0-4-3-6-4-10-2 2-3 4-3 6-1-1-2-2-2-4-2 2-5 5-5 8a7 7 0 0 0 7 7z')],
  logout: [P('M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3')],
  sync: [P('M20 11a8 8 0 0 0-14.6-4.5L3 9'), P('M3 4v5h5M4 13a8 8 0 0 0 14.6 4.5L21 15M21 20v-5h-5')],
  shield: [P('M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z')],
  chart: [P('M4 20V10M10 20V4M16 20v-7M22 20H2')],
  chevronDown: [P('M6 9l6 6 6-6')],
  chevronRight: [P('M9 6l6 6-6 6')],
  chevronLeft: [P('M15 6l-6 6 6 6')],
  menu: [P('M4 6h16M4 12h16M4 18h16')],
  lock: [['rect', 4, 11, 16, 10, 2], P('M8 11V7a4 4 0 0 1 8 0v4')],
  globe: [['circle', 12, 12, 9], P('M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18')],
  mic: [['rect', 9, 3, 6, 11, 3], P('M5 11a7 7 0 0 0 14 0M12 18v3')],
  card: [['rect', 3, 5, 18, 14, 2], ['circle', 9, 11, 2], P('M6 16c.5-1.5 1.7-2 3-2s2.5.5 3 2M14 10h4M14 13h3')],
} satisfies Record<string, Shape[]>

export type IconName = keyof typeof ICONS

export function Icon({ name, size = 17, className, style, strokeWidth = 1.8, title }: {
  name: IconName; size?: number; className?: string; style?: CSSProperties; strokeWidth?: number; title?: string
}) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth}
      strokeLinecap="round" strokeLinejoin="round" className={className} style={style} aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>
      {title ? <title>{title}</title> : null}
      {(ICONS[name] as Shape[]).map((s, i) =>
        s[0] === 'path' ? <path key={i} d={s[1]} />
          : s[0] === 'circle' ? <circle key={i} cx={s[1]} cy={s[2]} r={s[3]} />
            : <rect key={i} x={s[1]} y={s[2]} width={s[3]} height={s[4]} rx={s[5]} />)}
    </svg>
  )
}
