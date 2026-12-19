import { describe, expect, it } from 'vitest'
import { ApiError } from '~/lib/api'
import { codeLooksRight, groupSecret, isMfaExpired, mfaMessage, normaliseCode, qrDataUrl } from '~/components/TwoFactor'
import { validPortalDays } from '~/routes/_app.settings'

describe('two-factor helpers', () => {
  it('keeps only digits in an app code and the code shape in a recovery code', () => {
    expect(normaliseCode('12 34-56789', false)).toBe('123456')
    expect(normaliseCode('7k2q-9xmd<script>', true)).toBe('7K2Q-9XMD')
    expect(codeLooksRight('123456', false)).toBe(true)
    expect(codeLooksRight('12345', false)).toBe(false)
    expect(codeLooksRight('7K2Q-9XMD', true)).toBe(true)
    expect(codeLooksRight('7K2Q9XMD', true)).toBe(true)
    expect(codeLooksRight('7K2Q-9XM', true)).toBe(false)
  })
  it('friendly words for bad_code, locked and mfa_expired', () => {
    expect(mfaMessage(new ApiError(401, 'bad_code', "That code isn't right"))).toMatch(/newest 6-digit code/)
    expect(mfaMessage(new ApiError(429, 'locked', 'Too many wrong codes. Try again in 15 minutes.'))).toMatch(/15 minutes/)
    expect(mfaMessage(new ApiError(401, 'mfa_expired', 'Sign in again'))).toMatch(/took too long/)
    expect(isMfaExpired(new ApiError(401, 'mfa_expired', ''))).toBe(true)
    expect(isMfaExpired(new ApiError(401, 'bad_code', ''))).toBe(false)
  })
  it('groups the key for typing', () => { expect(groupSecret('JIPOE63L6TFX4GJK')).toBe('JIPO E63L 6TFX 4GJK') })
  it('draws the QR code as an SVG data address (no HTML injected into the page)', async () => {
    const u = await qrDataUrl('otpauth://totp/DukaanDesk:a%40b.c?secret=JIPOE63L6TFX4GJK&issuer=DukaanDesk')
    expect(u.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(u.slice(u.indexOf(',') + 1))).toMatch(/^<svg[\s\S]*<\/svg>\s*$/)
  })
})

describe('portal link days setting', () => {
  it('accepts whole days from 1 to 365', () => {
    expect(validPortalDays('30')).toBe(30)
    expect(validPortalDays(' 365 ')).toBe(365)
    expect(validPortalDays('1')).toBe(1)
    for (const bad of ['0', '366', '-1', '2.5', 'abc', '', '1e2']) expect(validPortalDays(bad)).toBeNull()
  })
})
