// Injected as a standalone function. Never infer an empty list from missing controls.
export function readSecurityView(action) {
  const unknown = { count: -1 }
  if (window !== window.top || document.readyState === 'loading' || !['sessions', 'apps'].includes(action)) return unknown
  const here = new URL(location.href)
  const security = /^\/settings\/security\/?$/i.test(here.pathname) && !here.hash
  const settingsDialog = here.pathname === '/' && /^#settings\/security\/?(?:\?.*)?$/i.test(here.hash)
  if (here.origin !== 'https://chatgpt.com' || here.username || here.password || !(security || settingsDialog)) return unknown

  const visible = node => {
    if (node.closest('[hidden],[inert],[aria-hidden="true"],[data-message-author-role],[contenteditable="true"]')) return false
    if (node.checkVisibility && !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const { width, height } = node.getBoundingClientRect()
    return width > 0 && height > 0
  }
  const shown = (root, selector) => [...root.querySelectorAll(selector)].filter(visible)
  const lines = node => (node.innerText || '').split('\n').map(s => s.trim()).filter(Boolean)
  const label = node => (node.getAttribute('aria-label') || '').trim()
  const busy = node => shown(node, '[aria-busy="true"],[role="progressbar"]').length > 0 ||
    !!node.closest('[aria-busy="true"]') || lines(node).some(line =>
      /^(?:loading|show more|load more|something went wrong|failed to load|could not load|please wait|正在加载|加载中|加载失败|加载更多|显示更多|載入中|載入失敗)/i.test(line))
  const buttons = 'button,a,[role="button"]'
  const dialog = shown(document, '[role="dialog"],[role="alertdialog"]').at(-1)
  const mains = shown(document, 'main')
  const scope = dialog || (!settingsDialog && mains.length === 1 && mains[0])
  if (!scope || scope.matches('[role="alertdialog"]')) return unknown
  const sessionTitle = /^(?:Active sessions|活动会话|活跃会话|使用中的工作階段)$/i
  const appTitle = /^(?:Sign in with ChatGPT|使用\s*ChatGPT\s*(?:登录|登入|登錄))$/i
  const title = action === 'sessions' ? sessionTitle : appTitle
  const sections = 'section,[role="group"],[role="tabpanel"]'
  const views = [scope, ...shown(scope, sections)].filter(node => {
    if (node.closest(buttons)) return false
    if (title.test(label(node))) return true
    const heading = shown(node, 'h1,h2,h3,[role="heading"]').find(el => !el.closest(buttons))
    if (heading) return title.test(heading.innerText.trim())
    return node === scope && title.test(lines(node)[0]) && !shown(node, buttons).some(el => title.test(lines(el)[0]))
  })
  const matches = views.filter(node => !views.some(other => node !== other && node.contains(other)))
  if (matches.length > 1) return unknown
  const view = matches[0]
  if (busy(view || scope)) return unknown

  if (action === 'sessions') {
    if (!view) return unknown
    const current = /^(?:Current session|This device|This session|当前会话|本机会话|当前设备|目前的工作階段|此裝置)$/i
    const empty = /^(?:No (?:other )?(?:active )?sessions|This is your only (?:active )?session|(?:没有|暂无|目前没有)(?:其他)?(?:活动|活跃)?会话|沒有其他使用中的工作階段)[.!。]?$/i
    const logout = /^(?:Log out|Sign out|退出|登出)$/i
    const controls = shown(view, buttons).filter(el => logout.test(label(el)) || logout.test(el.innerText.trim()))
    const marked = row => current.test(label(row)) || lines(row).some(line => current.test(line))
    const rows = shown(view, 'li,tr,article,[role="row"],[role="listitem"],[data-testid="session-row"]')
      .filter(row => !row.closest('thead'))
    const lists = shown(view, 'ul,ol,[role="list"]')
    if (lists.length > 1) return unknown
    if (lists.length) {
      const items = [...lists[0].children].filter(visible)
      if (!rows.length) rows.push(...items)
      if (items.some(item => !rows.includes(item))) return unknown
    }
    // A button may be nested several levels below its device label. For div-based
    // lists accept only unambiguous sibling rows, never the nearest button wrapper.
    if (!rows.length && controls.length > 1) {
      for (let node = controls[0].parentElement; node && view.contains(node); node = node.parentElement) {
        const siblings = [...node.children].filter(visible)
        if (siblings.length !== controls.length || !siblings.some(marked)) continue
        if (siblings.every(row => controls.some(el => row.contains(el)))) {
          rows.push(...siblings)
          break
        }
      }
    }
    const saysEmpty = lines(view).some(line => empty.test(line))
    if (saysEmpty && !controls.length && rows.every(row => empty.test(row.innerText.trim()))) return { count: 0 }
    if (saysEmpty && rows.length > 1) return unknown
    if (rows.filter(marked).length !== 1) return unknown
    if (controls.some(el => rows.filter(row => row.contains(el)).length !== 1)) return unknown
    for (const row of rows) {
      const size = row.getAttribute('aria-setsize')
      if (size && Number(size) !== rows.length) return unknown
      const owned = controls.filter(el => row.contains(el)).length
      if (owned > 1 || (!owned && !marked(row))) return unknown
    }
    return { count: rows.length - 1 }
  }

  const empty = /^(?:No (?:connected |authorized )?apps(?: or (?:sites|websites))?(?: are connected| found| to display| yet)?|You (?:haven['’]t signed in to|have not signed in to|don['’]t have|do not have) any (?:connected |authorized )?apps\b.*|(?:没有|目前没有|暂无|未授权|尚未授权)(?:任何)?(?:已连接|关联|已授权)?(?:的)?应用(?:或网站)?)[.!。]?$/i
  const counts = new Set()
  const addCount = text => {
    const raw = text.replace(/^\((\d+)\)$|^（(\d+)）$/, '$1$2')
    const count = Number(/^(\d+)(?:\s+(?:(?:connected|authorized)\s+)?apps?|\s*个(?:已授权)?应用)?$/i.exec(raw)?.[1])
    if (!Number.isSafeInteger(count)) return false
    counts.add(count)
    return true
  }
  if (view) {
    const tabs = shown(view, '[role="tab"]')
    let showsAll = !tabs.length
    for (const tab of tabs) {
      const text = lines(tab).join(' ')
      for (const value of [text, label(tab)]) {
        const all = /^(?:All|全部|所有)\s*(.*)$/i.exec(value)
        if (!all || (all[1] && !addCount(all[1]))) continue
        if (!all[1]) addCount(text)
        if (tab.getAttribute('aria-selected') === 'true') showsAll = true
      }
    }
    const copy = lines(view)
    if (!tabs.length && copy.length === 2 && appTitle.test(copy[0]) && /(?:apps?|应用)$/i.test(copy[1])) addCount(copy[1])
    if (showsAll && copy.some(line => empty.test(line))) counts.add(0)
    const revoke = /^(?:Revoke(?: access)?|Disconnect(?: app)?|Remove access|撤销(?:访问|授权)?|断开连接)$/i
    if (counts.has(0) && shown(view, buttons).some(el => revoke.test(label(el)) || revoke.test(el.innerText.trim()))) return unknown
  } else {
    // On the security overview, only the counter inside the named entry is relevant.
    for (const entry of shown(scope, buttons)) {
      const copy = lines(entry)
      if (appTitle.test(copy[0]) || appTitle.test(label(entry))) addCount(copy.at(-1) || '')
      for (const text of [copy[0], label(entry)]) {
        const inline = /^(.*?)\s+([（(\d].*)$/.exec(text)
        if (inline && appTitle.test(inline[1])) addCount(inline[2])
      }
    }
  }
  return counts.size === 1 ? { count: counts.values().next().value } : unknown
}
