import { describe, expect, it } from 'vitest'
import { LOCAL_EN, LOCAL_HI, currentLang, mergeDict, normalizeStrings, setLanguage, t, translate } from '~/lib/i18n'

describe('i18n helper', () => {
  it('unwraps the double-nested public response', () => {
    expect(normalizeStrings({ lang: 'hi', strings: { strings: { 'nav.contacts': 'संपर्क', n: 5 } } })).toEqual({ 'nav.contacts': 'संपर्क' })
    expect(normalizeStrings({ strings: { a: 'b' } })).toEqual({ a: 'b' })
    expect(normalizeStrings(null)).toEqual({})
  })
  it('English keeps the design wording; Hindi lets the server win except design nav labels', () => {
    expect(mergeDict('en', { 'nav.payments': 'Payments' })['nav.payments']).toBe(LOCAL_EN['nav.payments'] ?? 'Payments')
    const hi = mergeDict('hi', { 'nav.contacts': 'संपर्क', 'nav.payments': 'भुगतान' })
    expect(hi['nav.contacts']).toBe('संपर्क')
    expect(hi['nav.payments']).toBe(LOCAL_HI['nav.payments'])
  })
  it('fills variables and falls back to English, then to the key', () => {
    const d = mergeDict('hi', {})
    expect(translate(d, 'trial.left', { n: 9 })).toBe('प्रो ट्रायल: 9 दिन बाकी')
    expect(translate({}, 'trial.left', { n: 3 })).toBe('Pro trial: 3 days left')
    expect(translate({}, 'no.such.key', undefined, 'Fallback')).toBe('Fallback')
    expect(translate({}, 'no.such.key')).toBe('no.such.key')
  })
  it('does not treat variable text as a template (no injection through values)', () => {
    expect(translate({ k: 'Hi {{name}}' }, 'k', { name: '{{other}}<b>' })).toBe('Hi {{other}}<b>')
  })
  it('switches language and keeps local words when the server is unreachable', async () => {
    await setLanguage('hi', async () => { throw new Error('offline') })
    expect(currentLang()).toBe('hi')
    expect(t('group.money')).toBe('पैसा')
    await setLanguage('en', async () => ({ strings: { strings: { 'nav.contacts': 'Contacts' } } }))
    expect(t('group.money')).toBe(LOCAL_EN['group.money'])
  })
})
