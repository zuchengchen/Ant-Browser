export async function authenticatorCode(secret, now = Date.now()) {
  const data = []
  let buffer = 0, bits = 0
  for (const c of String(secret || '').replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase()) {
    const digit = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)
    if (digit < 0) return null
    buffer = (buffer << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      data.push((buffer >>> bits) & 255)
    }
  }
  if (!data.length) return null
  const key = await crypto.subtle.importKey('raw', new Uint8Array(data), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const counter = new DataView(new ArrayBuffer(8))
  const step = Math.floor(now / 30000)
  counter.setBigUint64(0, BigInt(step))
  const digest = new DataView(await crypto.subtle.sign('HMAC', key, counter))
  const offset = digest.getUint8(digest.byteLength - 1) & 15
  const code = (digest.getUint32(offset) & 0x7fffffff) % 1000000
  return { value: String(code).padStart(6, '0'), expires: (step + 1) * 30000 }
}

export function generatePassword(length = 16) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*'
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  return [...bytes].map(byte => alphabet[byte % alphabet.length]).join('')
}

export function extractAuthenticatorSecret(text) {
  const source = String(text || '')
  const otpauth = /otpauth:\/\/totp\/[^\s]+[?&]secret=([A-Z2-7=]+)/i.exec(source)
  if (otpauth) return otpauth[1].replace(/=+$/, '')
  const grouped = source.match(/\b([A-Z2-7]{4}(?:[\s-]+[A-Z2-7]{4}){3,7})\b/)
  if (grouped) return grouped[1].replace(/[\s-]+/g, '')
  const compact = source.match(/\b([A-Z2-7]{16,64})\b/)
  return compact ? compact[1] : ''
}
