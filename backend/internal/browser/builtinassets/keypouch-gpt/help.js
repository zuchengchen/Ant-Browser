const helpURL = 'https://help.openai.com/en/collections/3742473-chatgpt'

export function isHelpCollection(raw) {
  try {
    const url = new URL(raw)
    return !url.username && !url.password && url.origin + url.pathname.replace(/\/$/, '') === helpURL
  } catch { return false }
}

export async function findOrOpenHelpTab(windowId) {
  const candidates = await chrome.tabs.query({ windowId, url: 'https://help.openai.com/*' })
  const tab = candidates.filter(tab => tab.windowId === windowId && tab.incognito === false &&
    isHelpCollection(tab.pendingUrl || tab.url)).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0]
  return tab || chrome.tabs.create({ windowId, url: helpURL, active: false })
}

// Only a Login click in this tab can hand control to OpenAI authentication.
// On return, require a positive sign-in indicator in the collection itself.
export async function checkHelpTab(tab, { windowId, hasAccount, attempt, redirectTimeout, stopped, execute }) {
  if (tab.windowId !== windowId || tab.incognito !== false) return 'helpUnconfirmed'
  if (tab.pendingUrl || (!tab.url || tab.url === 'about:blank') && tab.status === 'loading') return 'waiting'
  if (!isHelpCollection(tab.url)) {
    if (attempt.started === undefined || !tab.url) return 'helpUnconfirmed'
    const current = new URL(tab.url)
    if (current.origin === 'https://help.openai.com' && current.pathname.startsWith('/auth/')) return 'waiting'
    return attempt.confirmed && current.origin === 'https://auth.openai.com' ? 'auth' : 'helpUnconfirmed'
  }
  const check = { collection: helpURL }
  const doc = await execute(tab.id, { frameIds: [0] }, check, helpPage).catch(() => null)
  if (!doc || stopped() || doc.result === 'waiting') return 'waiting'
  if (doc.result === 'helpSignedIn' || doc.result === 'challenge') return doc.result
  if (doc.result !== 'helpLogin') return 'helpUnconfirmed'
  if (!hasAccount) return 'helpLoginRequired'
  if (attempt.started !== undefined) return Date.now() - attempt.started >= redirectTimeout ? 'helpUnconfirmed' : 'waiting'
  // Navigation may destroy the document before Chrome delivers the result.
  // Never click twice, and never authorize an auth form on a script error alone.
  attempt.started = Date.now()
  attempt.documentId = doc.documentId
  const action = { ...check, stage: 'helpLogin', id: attempt.id }
  const click = await execute(tab.id, { documentIds: [doc.documentId] }, action, helpPage).catch(() => null)
  if (click?.result == null) return 'waiting'
  if (click.result === 'submitted') {
    attempt.confirmed = true
    return 'waiting'
  }
  return ['helpSignedIn', 'challenge'].includes(click.result) ? click.result : 'helpUnconfirmed'
}

// Runs in the top-level isolated world without any account data.
function helpPage({ collection, stage, id }) {
  const here = new URL(location.href)
  const matches = url => !url.username && !url.password && url.origin + url.pathname.replace(/\/$/, '') === collection
  if (window !== window.top || !matches(here)) return 'external'
  if (!document.body || document.readyState === 'loading') return 'waiting'
  const visible = el => {
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    return el.isConnected && rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.opacity !== '0'
      && !el.closest('[hidden],[inert],[aria-hidden="true"]')
  }
  if (/just a moment|security verification|verify (?:that )?you are human|人机验证|人機驗證/i.test(document.title)
    || [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"]')].some(visible)) return 'challenge'

  const headers = [...document.querySelectorAll('header')].filter(visible)
  const links = headers.flatMap(header => [...header.querySelectorAll('a[href]')].filter(visible))
  const localPath = (url, path) => !url.username && !url.password && url.origin === here.origin && url.pathname === path
  const isAccountMenu = el => {
    if (!visible(el)) return false
    try {
      const item = JSON.parse(el.getAttribute('data-hc-item'))
      return item?.artifact_type === 'account_menu' && item.placement === 'header'
    } catch { return false }
  }
  const signedIn = links.some(a => localPath(new URL(a.href, here), '/auth/logout'))
    || headers.some(header => [...header.querySelectorAll('button[aria-haspopup="menu"][data-hc-item]')].some(isAccountMenu))
  const login = links.filter(a => /^(?:log\s*in|sign in|登录|登入)$/i.test(a.innerText.trim()))
  if (signedIn) return login.length ? 'unknown' : 'helpSignedIn'
  if (!login.length) return 'waiting'
  if (login.length !== 1) return 'unknown'
  const link = login[0]
  const target = link.target || document.querySelector('base[target]')?.target
  if (target && target !== '_self' || link.hasAttribute('download') || link.getAttribute('aria-disabled') === 'true') return 'external'
  // Check both levels of the Help Center return route before following it.
  try {
    const entry = new URL(link.href, here)
    const redirects = entry.searchParams.getAll('redirectTo')
    if (!localPath(entry, '/auth/login') || redirects.length !== 1) return 'external'
    const success = new URL(redirects[0], here)
    const returns = success.searchParams.getAll('returnTo')
    if (!localPath(success, '/auth/login-success') || returns.length !== 1 || !matches(new URL(returns[0], here))) return 'external'
  } catch { return 'external' }
  if (!stage) return 'helpLogin'
  chrome.runtime.sendMessage({ type: 'keypouch-login-submitted', id, stage }).catch(() => {})
  link.click()
  return 'submitted'
}
