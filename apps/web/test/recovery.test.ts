// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, __setFetchForTests, api, isMfaSetupRequired, notifyUnauthorized, onUnauthorized } from '~/lib/api'
import { auth } from '~/lib/auth'
import { __setDesktopForTests } from '~/lib/desktop'
import {
  addressWithoutToken, canResetStaffMfa, checkNewPassword, readHashToken, reasonError, requireSwitchBlocked, resetStep,
  sentToText, takeTokenFromAddress, timeLeft, withoutMfaText,
} from '~/lib/recovery'
import { endedSearch, noteEndReason, restoreSession, takeEndReason } from '~/lib/session'
import { loginNote } from '~/routes/login'
import { FORGOT_SENT_TEXT } from '~/routes/forgot-password'

const TOK = 'ab'.repeat(32)

beforeEach(async () => { __setDesktopForTests({ tauri: false, invoke: null }); await auth.clear(); auth.__reset() })
afterEach(() => { __setFetchForTests(null); __setDesktopForTests({ tauri: null, invoke: null }); window.history.replaceState(null, '', '/') })

describe('reset and cancel links (token in the #fragment)', () => {
  it('reads only a 64-hex token', () => {
    expect(readHashToken(`#token=${TOK}`)).toBe(TOK)
    expect(readHashToken(`#/reset-password#token=${TOK}`)).toBe(TOK) // desktop hash routing
    expect(readHashToken(`#a=1&token=${TOK}`)).toBe(TOK)
    expect(readHashToken(`#token=${TOK}x`)).toBeNull()
    expect(readHashToken('#token=abc')).toBeNull()
    expect(readHashToken(`#token=${TOK.toUpperCase()}`)).toBeNull()
    expect(readHashToken('')).toBeNull()
    expect(readHashToken(null)).toBeNull()
    expect(readHashToken(`#mytoken=${TOK}`)).toBeNull()
  })
  it('builds the address without the token, keeping a desktop route', () => {
    expect(addressWithoutToken({ pathname: '/reset-password', search: '', hash: `#token=${TOK}` })).toBe('/reset-password')
    expect(addressWithoutToken({ pathname: '/reset-password', search: '?a=1', hash: `#token=${TOK}` })).toBe('/reset-password?a=1')
    expect(addressWithoutToken({ pathname: '/index.html', search: '', hash: `#/reset-password#token=${TOK}` })).toBe('/index.html#/reset-password')
    expect(addressWithoutToken({ pathname: '/', search: '', hash: `#/cancel-reset?token=${TOK}` })).toBe('/#/cancel-reset')
  })
  it('takes the token from the address bar once and clears it with replaceState', () => {
    window.history.replaceState({ key: 'k1' }, '', `/reset-password#token=${TOK}`)
    expect(takeTokenFromAddress()).toBe(TOK)
    expect(window.location.hash).toBe('')
    expect(window.location.pathname).toBe('/reset-password')
    expect(window.history.state).toEqual({ key: 'k1' }) // the router's own history entry is kept
    expect(takeTokenFromAddress()).toBeNull()
  })
  it('the forgot-password answer never says whether the email has an account', () => {
    expect(FORGOT_SENT_TEXT).toMatch(/^If this email has a DukaanDesk account/)
  })
})

describe('new password', () => {
  it('needs 8 to 72 characters and a matching second copy', () => {
    expect(checkNewPassword('short', 'short')).toEqual({ password: 'Use at least 8 characters' })
    expect(checkNewPassword('x'.repeat(73), 'x'.repeat(73)).password).toMatch(/72/)
    expect(checkNewPassword('good password', 'good pasword')).toEqual({ confirm: 'The two passwords don’t match' })
    expect(checkNewPassword('good password', 'good password')).toEqual({})
  })
})

describe('sign-in page notes', () => {
  it('explains a reset, a required two-factor and an ended session', () => {
    expect(loginNote({ reset: 'done' })!.text).toMatch(/new password is saved/)
    expect(loginNote({ reset: 'done' })!.text).not.toMatch(/6-digit/)
    expect(loginNote({ reset: 'mfa' })!.text).toMatch(/still need the 6-digit code/)
    expect(loginNote({ why: 'mfa' })!.text).toBe('Your business now asks everyone to use two-factor sign-in. Sign in again and we’ll help you set it up. It takes a minute.')
    expect(loginNote({ expired: 1 })!.text).toMatch(/session ended/)
    expect(loginNote({})).toBeNull()
  })
  it('a 401 mfa_setup_required sends people to sign in with the two-factor note', () => {
    const e = new ApiError(401, 'mfa_setup_required', 'Your business asks everyone to set up two-factor sign-in')
    expect(isMfaSetupRequired(e)).toBe(true)
    expect(isMfaSetupRequired(new ApiError(401, 'unauthorized', ''))).toBe(false)
    expect(endedSearch(e)).toEqual({ why: 'mfa' })
    expect(endedSearch(new ApiError(401, 'unauthorized', ''))).toEqual({ expired: 1 })
    expect(endedSearch()).toEqual({ expired: 1 })
  })
})

describe('401 handling', () => {
  it('hands the API error to the listeners', async () => {
    __setFetchForTests((async () => new Response(JSON.stringify({ error: 'mfa_setup_required', message: 'Set up two-factor' }), { status: 401 })) as unknown as typeof fetch)
    const got: ApiError[] = []
    const off = onUnauthorized((e) => { got.push(e) })
    await expect(api.get('/contacts')).rejects.toBeInstanceOf(ApiError)
    notifyUnauthorized('unauthorized')
    off()
    expect(got.map((e) => e.code)).toEqual(['mfa_setup_required', 'unauthorized'])
  })
  it('a page reload in a business that now requires two-factor remembers why for the sign-in page', async () => {
    const answers: Record<string, [number, unknown]> = {
      'GET /auth/csrf': [200, { csrf_token: 'c' }],
      'GET /me': [401, { error: 'mfa_setup_required', message: 'Set up two-factor' }],
      'GET /admin/me': [403, { error: 'forbidden', message: 'no' }],
    }
    __setFetchForTests((async (url: string, init: RequestInit) => {
      const [st, body] = answers[`${init.method} ${url.replace(/^.*\/api/, '')}`] ?? [404, {}]
      return new Response(JSON.stringify(body), { status: st })
    }) as unknown as typeof fetch)
    await restoreSession()
    expect(auth.signedIn()).toBe(false)
    expect(takeEndReason()).toBe('mfa')
    expect(takeEndReason()).toBeNull() // shown once
    noteEndReason(null)
  })
  it('desktop: a session ended by the server keeps the offline copy (end_session), signing out wipes it (save_token null)', async () => {
    const cmds: string[] = []
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => { cmds.push(cmd + (cmd === 'save_token' ? `:${args?.token === null ? 'null' : 'tok'}` : '')); return cmd === 'end_session' ? 4 : null })
    __setDesktopForTests({ tauri: true, invoke: invoke as any })
    await auth.adopt({ token: 'h.eyJyb2xlIjoib3duZXIifQ.s', user: { role: 'owner' } })
    await auth.clear({ sessionEnded: true })
    expect(cmds).toEqual(['save_token:tok', 'end_session'])
    expect(auth.signedIn()).toBe(false)
    await auth.adopt({ token: 'h.eyJyb2xlIjoib3duZXIifQ.s', user: { role: 'owner' } })
    await auth.clear()
    expect(cmds.slice(2)).toEqual(['save_token:tok', 'save_token:null'])
  })
})

describe('who may reset whose two-factor', () => {
  const owner = { id: 'o', role: 'owner', canStaff: true }
  const admin = { id: 'a', role: 'admin', canStaff: true }
  const t = (id: string, role: string, mfa = true) => ({ id, role, mfa_enabled: mfa })
  it('owner resets anyone but themselves; admins not other admins; nobody resets the owner', () => {
    expect(canResetStaffMfa(owner, t('s', 'sales'))).toBe(true)
    expect(canResetStaffMfa(owner, t('a', 'admin'))).toBe(true)
    expect(canResetStaffMfa(owner, t('o', 'owner'))).toBe(false)
    expect(canResetStaffMfa(admin, t('a2', 'admin'))).toBe(false)
    expect(canResetStaffMfa(admin, t('s', 'sales'))).toBe(true)
    expect(canResetStaffMfa(admin, t('a', 'admin'))).toBe(false) // themselves
    expect(canResetStaffMfa(admin, t('o', 'owner'))).toBe(false)
    expect(canResetStaffMfa(owner, t('s', 'sales', false))).toBe(false) // nothing to reset
    expect(canResetStaffMfa({ id: 'm', role: 'manager', canStaff: false }, t('s', 'sales'))).toBe(false)
  })
})

describe('require two-factor for everyone', () => {
  it('is blocked with a reason until the owner has it on', () => {
    expect(requireSwitchBlocked({ isOwner: true, ownMfa: false, inSupport: false })).toMatch(/for yourself first/)
    expect(requireSwitchBlocked({ isOwner: true, ownMfa: true, inSupport: true })).toMatch(/Support/)
    expect(requireSwitchBlocked({ isOwner: false, ownMfa: true, inSupport: false })).toMatch(/Only the owner/)
    expect(requireSwitchBlocked({ isOwner: true, ownMfa: true, inSupport: false })).toBeNull()
  })
  it('says who does not have it yet', () => {
    const team = [{ id: '1', name: 'Rahul', role: 'sales', mfa_enabled: false }, { id: '2', name: 'Priya', role: 'manager', mfa_enabled: false }, { id: '3', name: 'Owner', role: 'owner', mfa_enabled: true }]
    expect(withoutMfaText({ team, without_mfa: 2 })).toBe('2 people don’t have it yet: Rahul, Priya.')
    expect(withoutMfaText({ team: team.slice(0, 1), without_mfa: 1 })).toBe('1 person doesn’t have it yet: Rahul.')
    expect(withoutMfaText({ team: [], without_mfa: 0 })).toMatch(/Everyone/)
  })
})

describe('support reset steps', () => {
  const now = Date.parse('2026-12-19T10:00:00Z')
  it('knows the step from the status and times', () => {
    expect(resetStep({ status: 'pending', code_expires_at: '2026-12-19T10:20:00Z' }, now)).toBe('enter_code')
    expect(resetStep({ status: 'pending', code_expires_at: '2026-12-19T09:59:00Z' }, now)).toBe('code_ran_out')
    expect(resetStep({ status: 'waiting', effective_at: '2026-12-20T10:00:00Z' }, now)).toBe('waiting')
    expect(resetStep({ status: 'waiting', effective_at: '2026-12-19T09:00:00Z' }, now)).toBe('ready')
    for (const s of ['done', 'cancelled', 'failed'] as const) expect(resetStep({ status: s }, now)).toBe('closed')
  })
  it('time left, where the code went, and the reason rule', () => {
    expect(timeLeft('2026-12-20T09:55:00Z', now)).toBe('23 hours 55 minutes')
    expect(timeLeft('2026-12-19T11:00:00Z', now)).toBe('1 hour')
    expect(timeLeft('2026-12-19T09:00:00Z', now)).toBe('now')
    expect(sentToText('sms')).toMatch(/phone number on file/)
    expect(sentToText('email')).toMatch(/email address on file/)
    expect(reasonError('short')).toMatch(/at least 10/)
    expect(reasonError('Owner called from the number on file')).toBeNull()
    expect(reasonError('x'.repeat(501))).toMatch(/500/)
  })
})
