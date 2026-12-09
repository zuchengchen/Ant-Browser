// Runs in the site's main world to observe the GET issued by its search form.
async function operateOnPage(ids, audit = false, lookupKey = '') {
  const id = ids[0];
  const unverified = { state: 'unverified', message: '未取得该 ID 的有效查询结果。' };
  const results = Object.fromEntries(ids.map(value => [value, unverified]));
  const pending = message => audit ? results : { state: 'activation_pending', message };
  const lookupFail = message => ({ state: 'unverified', message });
  const confirmed = { state: 'enabled' };
  const onPage = () => location.origin === 'https://llm.azopenai.com' &&
    location.pathname.replace(/\/$/, '') === '/console/third-party-channel';
  const workspace = document.querySelector('.console-channel-workspace');
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
  const text = node => node?.textContent.trim() || '';
  const openDialog = () => [...document.querySelectorAll('[role="dialog"]')].some(node =>
    visible(node) && node.closest('.semi-sidesheet, .semi-modal'));
  const usable = button => visible(button) && !button.matches(':disabled, [aria-disabled="true"]');
  const buttons = (node, labels) => [...node.querySelectorAll('button')]
    .filter(button => visible(button) && labels.includes(text(button)));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const errors = () => [...document.querySelectorAll('.semi-toast-error[role="alert"]')].filter(visible);

  if (!onPage() || !workspace || openDialog()) {
    return lookupKey ? lookupFail('请先打开三方渠道管理页并关闭正在编辑的表单。')
      : pending('请先打开三方渠道管理页并关闭正在编辑的表单。');
  }
  if (globalThis.__antChannelEnableBusy) {
    return lookupKey ? lookupFail('该页正在核对另一条渠道，请等待后重试。')
      : pending('该页正在核对另一条渠道，请等待后重试。');
  }
  globalThis.__antChannelEnableBusy = true;
  let interrupted = false;
  const detectInteraction = event => { if (event.isTrusted && workspace.contains(event.target)) interrupted = true; };
  if (audit) {
    document.addEventListener('pointerdown', detectInteraction, true);
    document.addEventListener('keydown', detectInteraction, true);
  }

  function enableButton() {
    const rows = [...workspace.querySelectorAll(`tr[data-row-key="${id}"]`)].filter(visible);
    let status, actions;
    if (rows.length) {
      if (rows.length !== 1) return null;
      const row = rows[0];
      const headers = [...row.closest('table').querySelectorAll('thead th')];
      const cell = (...labels) => {
        const matching = headers.filter(header => labels.includes(text(header)));
        return matching.length === 1 ? row.cells[matching[0].cellIndex] : null;
      };
      if (text(cell('ID')) !== id) return null;
      status = cell('状态', 'Status');
      actions = cell('操作', 'Actions');
    } else {
      // CardTable renders label/value sibling pairs on narrow screens.
      const field = (card, ...labels) => {
        const matches = [...card.querySelectorAll('span + div')].filter(value =>
          labels.includes(text(value.previousElementSibling)) && value.closest('.semi-card') === card);
        return matches.length === 1 ? matches[0] : null;
      };
      const cards = [...workspace.querySelectorAll('.semi-card')].filter(card => visible(card) && text(field(card, 'ID')) === id);
      if (cards.length !== 1) return null;
      status = field(cards[0], '状态', 'Status');
      actions = field(cards[0], '操作', 'Actions');
    }
    if (!status || !actions) return null;
    const tags = [...status.querySelectorAll('.semi-tag')].filter(visible);
    const label = text(tags[0] || status);
    const enable = buttons(actions, ['启用', 'Enable']);
    const disable = buttons(actions, ['禁用', 'Disable']);
    return ['已禁用', 'Disabled'].includes(label) && !disable.length && enable.length === 1 && usable(enable[0])
      ? enable[0] : null;
  }

  function autoDisabled(otherInfo) {
    let info = otherInfo;
    if (typeof info === 'string') {
      try { info = JSON.parse(info); } catch { info = null; }
    }
    const reason = typeof info?.status_reason === 'string' ? info.status_reason : '';
    const reasons = [
      [/quota|insufficient.balance|balance.exhausted|额度|余额/i, '站点报告额度或余额不足。'],
      [/rate.limit|too.many.requests|\b429\b|限流|请求过多/i, '站点报告请求频率受限。'],
      [/unauthori[sz]ed|authentication|forbidden|invalid.{0,8}(?:key|token|credential)|deactivat|revoked|expired|\b(?:401|403)\b|认证|鉴权|密钥.{0,8}(?:失效|无效|过期)|无权/i, '站点报告认证或权限问题。'],
    ];
    const detail = reasons.find(([pattern]) => pattern.test(reason))?.[1] || '请在渠道状态提示中查看原因。';
    const seconds = Number(info?.status_time);
    const date = new Date(seconds * 1000);
    const time = Number.isSafeInteger(seconds) && seconds > 0 && Number.isFinite(date.getTime())
      ? ' 禁用时间 ' + date.toLocaleString('zh-CN', { hour12: false }) : '';
    return { state: 'auto_disabled', message: '站点已自动禁用该渠道。' + detail + time };
  }

  function queryURL(url, keyword, page) {
    try {
      const target = new URL(url, location.href);
      if (target.origin !== location.origin || (page && Number(target.searchParams.get('p')) !== page)) return null;
      const path = target.pathname.replace(/\/$/, '');
      const terms = target.searchParams.getAll('keyword');
      if (path === '/api/third-party/channel' && terms.length === 0 && !keyword) return target;
      return path === '/api/third-party/channel/search' && terms.length === 1 && terms[0] === keyword ? target : null;
    } catch { return null; }
  }

  // The channel page keeps 状态筛选, often 已启用. New channels are created disabled, so
  // the form GET would return an empty list and the enable button would never appear.
  function withAllStatuses(url) {
    try {
      const source = String(url);
      const target = new URL(source, location.href);
      if (target.origin !== location.origin) return url;
      const path = target.pathname.replace(/\/$/, '');
      if (path !== '/api/third-party/channel' && path !== '/api/third-party/channel/search') return url;
      if (target.searchParams.get('status') !== 'all') target.searchParams.set('status', 'all');
      const relative = target.pathname + target.search + target.hash;
      return /^[a-zA-Z][a-zA-Z+\-.]*:/.test(source) ? target.href : relative;
    } catch {
      return url;
    }
  }

  function readSearch(start, keyword, page, requested) {
    return new Promise(resolve => {
      const prototype = XMLHttpRequest.prototype;
      const originalOpen = prototype.open;
      let watching = true;
      let request;
      function restore() {
        watching = false;
        if (prototype.open === onOpen) prototype.open = originalOpen;
      }
      function finish(status) {
        restore();
        request?.removeEventListener('loadend', onEnd);
        clearTimeout(timer);
        resolve(status);
      }
      function onEnd() {
        try {
          const url = queryURL(this.responseURL, keyword, page);
          if (this.status < 200 || this.status >= 300 || !url) return finish(null);
          const body = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
          if (body?.success !== true || !Array.isArray(body.data?.items)) return finish(null);
          const matches = {};
          const items = [];
          const wanted = new Set(requested);
          for (const row of body.data.items) {
            const channelId = Number(row?.id);
            if (Number.isSafeInteger(channelId) && channelId > 0) items.push({ id: channelId, status: row.status });
            const key = String(row?.id);
            if (!wanted.has(key)) continue;
            if (Object.hasOwn(matches, key)) matches[key] = unverified;
            else if (row.status === 1) matches[key] = confirmed;
            else if (row.status === 2) matches[key] = { state: 'disabled' };
            else matches[key] = row.status === 3 ? autoDisabled(row.other_info) : unverified;
          }
          finish({ matches, items, pageSize: Number(url.searchParams.get('page_size')), total: body.data.total });
        } catch { finish(null); }
      }
      function onOpen(method, url) {
        if (watching && String(method).toUpperCase() === 'GET') {
          const rewritten = withAllStatuses(url);
          if (rewritten !== url) {
            arguments[1] = rewritten;
            url = rewritten;
          }
        }
        const result = originalOpen.apply(this, arguments);
        if (watching && String(method).toUpperCase() === 'GET' && queryURL(url, keyword, page)) {
          request = this;
          this.addEventListener('loadend', onEnd, { once: true });
          restore();
        }
        return result;
      }
      const timer = setTimeout(() => finish(null), 18000);
      try {
        prototype.open = onOpen;
        start.click();
      } catch { finish(null); }
    });
  }

  const filter = workspace.querySelector('input#searchKeyword');
  const originalKeyword = filter?.value;
  let lastKeyword = originalKeyword;
  async function query(keyword, { page = 1, requested = null, next = null } = {}) {
    if (interrupted || !onPage() || openDialog() || !visible(filter) || !filter.form || filter.value !== lastKeyword) return null;
    const [start, ...extra] = buttons(filter.form, ['查询', 'Query']);
    const busy = () => start.matches('.semi-button-loading, [aria-busy="true"]');
    if (!usable(start) || extra.length) return null;
    const idleDeadline = Date.now() + 15000;
    while (busy() && Date.now() < idleDeadline) await sleep(40);
    if (busy() || interrupted || filter.value !== lastKeyword || !onPage() || !start.isConnected) return null;
    if (filter.value !== keyword) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(filter, keyword);
      filter.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    }
    lastKeyword = keyword;
    if (filter.value !== keyword || interrupted || !onPage() || !start.isConnected || openDialog()) return null;
    if (!requested) {
      start.click();
      return null;
    }
    const trigger = next || start;
    if (!trigger.isConnected || !usable(trigger)) return null;
    const result = await readSearch(trigger, keyword, page, requested);
    return !interrupted && onPage() && !openDialog() && filter.value === keyword ? result : null;
  }

  async function exact(value) {
    const response = await query(value, { requested: [value] });
    const result = response?.matches[value];
    return result?.state !== 'unverified' ? result : null;
  }

  async function auditStatuses() {
    const missing = new Set(ids);
    let page = 1;
    let next = null;
    let paginated = false;
    // Only continue paging while each page actually contains requested IDs.
    // Sparse historical batches switch to serial exact-ID searches.
    if (ids.length > 1) {
      while (missing.size) {
        const response = await query('', { page, requested: missing, next });
        if (!response) break;
        Object.assign(results, response.matches);
        const found = Object.keys(response.matches);
        found.forEach(value => missing.delete(value));
        if (!found.length || missing.size < 2 || page >= 1 + Math.ceil(ids.length / Math.max(1, response.pageSize)) ||
            page * response.pageSize >= response.total) break;
        // loadend may precede React's commit of the page and its pagination UI.
        await sleep(0);
        const choices = [...workspace.querySelectorAll('.semi-page-next[aria-label="Next"]')].filter(usable);
        if (choices.length !== 1) break;
        next = choices[0];
        page++;
        paginated = true;
      }
    }
    for (const value of missing) {
      if (interrupted || !onPage() || filter?.value !== lastKeyword || openDialog()) break;
      const result = await exact(value);
      if (result) results[value] = result;
    }
    if (paginated && originalKeyword === '' && lastKeyword === '') await query('');
    return results;
  }

  async function lookupExisting(secret) {
    const response = await query(secret, { requested: ['*'] });
    if (!response) return lookupFail('未能查询站点是否已有该密钥。');
    const found = [];
    const seen = new Set();
    for (const row of response.items || []) {
      const channelId = Number(row?.id);
      if (!Number.isSafeInteger(channelId) || channelId <= 0 || seen.has(channelId)) continue;
      seen.add(channelId);
      found.push(channelId);
    }
    if (found.length === 1) return { state: 'found', channelId: found[0] };
    if (found.length > 1) return { state: 'ambiguous', message: '站点查询到多条匹配，请核对该密钥对应的渠道。' };
    return { state: 'missing' };
  }

  try {
    if (lookupKey) return await lookupExisting(lookupKey);
    if (audit) return await auditStatuses();
    const first = await exact(id);
    if (!first) return pending('站点没有返回该 ID 的有效查询结果，请核对渠道页。');
    if (first.state !== 'disabled') return first;
    const renderDeadline = Date.now() + 2500;
    let button = enableButton();
    while (!button && Date.now() < renderDeadline && onPage() && filter.value === id && !openDialog()) {
      await sleep(50);
      button = enableButton();
    }
    if (!button || !onPage() || openDialog() || !button.isConnected || filter.value !== id) {
      return pending('站点查询为已禁用，请核对该 ID 的状态、权限及启用按钮。');
    }
    const priorErrors = new Map(errors().map(node => [node, text(node)]));
    button.click();
    // A slow update can leave the displayed row disabled even after the server
    // has enabled it. Retry the read only, never the enable click.
    const deadline = Date.now() + 60000;
    for (const delay of [250, 750, 2000, 5000, 10000, 15000, 20000]) {
      await sleep(delay);
      const latest = filter.value === id ? await exact(id) : null;
      if (!latest) return pending('启用后未取得该 ID 的有效查询结果，请核对渠道页。');
      if (latest.state !== 'disabled') return latest;
      if (errors().some(node => priorErrors.get(node) !== text(node))) {
        return pending('已点击一次启用，站点显示错误且未确认该 ID 已启用。');
      }
      if (Date.now() >= deadline) break;
    }
    return pending('已点击一次启用。多次按 ID 重新查询后，仍未确认该渠道已启用。');
  } finally {
    try {
      if (originalKeyword !== lastKeyword && filter?.value === lastKeyword) await query(originalKeyword);
    } finally {
      if (audit) {
        document.removeEventListener('pointerdown', detectInteraction, true);
        document.removeEventListener('keydown', detectInteraction, true);
      }
      delete globalThis.__antChannelEnableBusy;
    }
  }
}

async function runOnTab(tabId, ids, audit, lookupKey) {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = new URL(tab.pendingUrl || tab.url);
    if (url.origin === 'https://llm.azopenai.com' && url.pathname.replace(/\/$/, '') === '/console/third-party-channel') {
      const [execution] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: operateOnPage,
        args: lookupKey ? [ids, audit, lookupKey] : [ids, audit],
      });
      if (execution?.result) return execution.result;
    }
  } catch {
    // A redirect or tab closure can interrupt verification after the one click.
  }
  return null;
}

const validId = id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));

export async function enableChannel(tabId, channelId) {
  const id = String(channelId);
  if (!validId(id)) return { state: 'activation_pending', message: '缺少可核对的渠道 ID，请在渠道管理页确认。' };
  return await runOnTab(tabId, [id], false) || { state: 'activation_pending', message: '请在渠道管理页核对该 ID 的启用状态。' };
}

export async function readChannelStatuses(tabId, channelIds) {
  const ids = [...new Set(channelIds.map(String))];
  const results = Object.fromEntries(ids.map(id => [id, { state: 'unverified' }]));
  const valid = ids.filter(validId);
  if (valid.length) Object.assign(results, await runOnTab(tabId, valid, true));
  return results;
}

export async function findChannelByKey(tabId, key) {
  const secret = String(key ?? '');
  if (!secret || /\s/.test(secret)) return { state: 'missing' };
  return await runOnTab(tabId, [], false, secret) || { state: 'unverified' };
}
