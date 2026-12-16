const openaiHint = /openai|chatgpt|verification code|verify your email|确认你的邮箱|验证码/i

export function extractVerificationCode(text) {
  const source = typeof text === 'string' ? text : ''
  if (!source.trim()) return ''
  const blocks = source.split(/\n{2,}/)
  const preferred = blocks.filter(block => openaiHint.test(block))
  const search = preferred.length ? preferred : [source]
  for (const block of search) {
    const labeled = block.match(/(?:verification )?code is\s+(\d{6})|验证码[是为：:\s]+(\d{6})/i)
    if (labeled) return labeled[1] || labeled[2]
    const codes = [...block.matchAll(/\b(\d{6})\b/g)].map(match => match[1])
    if (codes.length) return codes[0]
  }
  return ''
}

export function extractHotmailOTP(text) {
  const source = String(text || '')
  const labeled = source.match(/(?:LATEST (?:OTP|VERIFICATION) CODE|MÃ OTP MỚI NHẤT|MÃ XÁC MINH MỚI NHẤT|最新(?:OTP\s*)?(?:验证码|驗證碼))[\s\S]{0,200}?(\d{6})/i)
  if (labeled) return labeled[1]
  return extractVerificationCode(source)
}
