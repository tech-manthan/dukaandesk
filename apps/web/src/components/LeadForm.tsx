import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Button, ErrorBox, Field, Input, Loading, Notice, Textarea } from './ui'
import { PublicLayout, brandColour, type PublicBusiness } from './PublicLayout'
import { isApiError, p, publicApi } from '~/lib/api'
import { isEmail, isPhone10, normPhone } from '~/lib/format'
import { useI18n } from '~/lib/i18n'

interface FormDef { name: string; fields: Array<{ key: string; label: string; required?: boolean }>; business: PublicBusiness }

/** Checks a lead-form submission against the form's own field list. Returns key → message. */
export function validateLead(fields: FormDef['fields'], values: Record<string, string>): Record<string, string> {
  const e: Record<string, string> = {}
  for (const f of fields) {
    const v = (values[f.key] ?? '').trim()
    if (f.required && !v) e[f.key] = 'Please fill this in'
    else if (v && f.key === 'phone' && !isPhone10(normPhone(v))) e[f.key] = 'A 10-digit mobile number'
    else if (v && f.key === 'email' && !isEmail(v)) e[f.key] = 'A valid email'
    else if (v.length > 1000) e[f.key] = 'Too long'
  }
  if (!e.phone && !e.email && !(values.phone ?? '').trim() && !(values.email ?? '').trim()) e[fields.some((f) => f.key === 'phone') ? 'phone' : 'email'] = 'We need a phone number or email to reply'
  return e
}

export function LeadFormPage({ formKey, embed }: { formKey: string; embed?: boolean }) {
  const { t } = useI18n()
  const def = useQuery({ queryKey: ['public', 'form', formKey], queryFn: () => publicApi.get<FormDef>(p`/forms/${formKey}`), retry: false })
  const [values, setValues] = useState<Record<string, string>>({})
  const [hp, setHp] = useState('') // honeypot: hidden from people, bots fill it
  const [errs, setErrs] = useState<Record<string, string>>({})
  const send = useMutation({ mutationFn: () => publicApi.post<{ message?: string }>(p`/forms/${formKey}`, { ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, k === 'phone' ? normPhone(v) : v.trim()])), website: hp }) })
  if (def.isLoading) return <PublicLayout compact={embed}><Loading /></PublicLayout>
  if (def.error || !def.data) return <PublicLayout compact={embed}>{isApiError(def.error) && def.error.status === 404 ? <Notice tone="amber">This form is no longer open.</Notice> : <ErrorBox error={def.error} />}</PublicLayout>
  const f = def.data
  return (
    <PublicLayout business={f.business} compact={embed}>
      {send.isSuccess ? <Notice tone="green">{send.data?.message ?? t('pub.form.thanks')}</Notice> : (
        <form className={embed ? 'flex flex-col gap-3' : 'mx-auto flex max-w-[480px] flex-col gap-3 rounded-[12px] border border-line bg-white p-5'} noValidate
          onSubmit={(e) => { e.preventDefault(); const v = validateLead(f.fields, values); setErrs(v); if (!Object.keys(v).length) send.mutate() }}>
          <h1 className="m-0 text-[20px]">{f.name}</h1>
          {f.fields.map((x) => (
            <Field key={x.key} label={x.label} required={x.required} error={errs[x.key]}>
              {x.key === 'notes' || x.key === 'message' || x.key === 'interest'
                ? <Textarea rows={3} value={values[x.key] ?? ''} onChange={(e) => setValues({ ...values, [x.key]: e.target.value })} maxLength={1000} />
                : <Input value={values[x.key] ?? ''} onChange={(e) => setValues({ ...values, [x.key]: e.target.value })} maxLength={200}
                    type={x.key === 'email' ? 'email' : 'text'} inputMode={x.key === 'phone' ? 'tel' : undefined} autoComplete={x.key === 'name' ? 'name' : x.key === 'phone' ? 'tel' : x.key === 'email' ? 'email' : 'off'} />}
            </Field>
          ))}
          <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
            <label>Website<input tabIndex={-1} autoComplete="off" value={hp} onChange={(e) => setHp(e.target.value)} name="website" /></label>
          </div>
          {send.error && <Notice tone="red">{isApiError(send.error) && send.error.status === 429 ? 'Too many tries. Please wait a minute.' : send.error.message}</Notice>}
          <Button type="submit" variant="primary" busy={send.isPending} style={{ background: brandColour(f.business) }}>{t('pub.form.send')}</Button>
        </form>
      )}
    </PublicLayout>
  )
}
