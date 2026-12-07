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
