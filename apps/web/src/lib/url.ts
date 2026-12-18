/** Only http(s) links from server data may become clickable; anything else (javascript:, data:) is dropped. */
export function safeHttpUrl(u: unknown): string | null {
  if (typeof u !== 'string' || u.length > 2048) return null
  try {
    const x = new URL(u)
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.toString() : null
  } catch { return null }
}
/** upi://pay?... links are allowed for "Pay by UPI app" buttons. */
export function safeUpiUri(u: unknown): string | null {
  if (typeof u !== 'string' || u.length > 1024) return null
  return /^upi:\/\/pay\?[A-Za-z0-9%&=._+\-@]*$/.test(u) ? u : null
}
