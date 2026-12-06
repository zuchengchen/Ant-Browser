// This function runs in the site's main frame, in Chromium's isolated world.
async function enableOnPage(id) {
  const pending = message => ({ state: 'activation_pending', message });
  const confirmed = { state: 'enabled' };
  const onPage = () => location.origin === 'https://llm.azopenai.com' &&
    location.pathname.replace(/\/$/, '') === '/console/third-party-channel';
  const workspace = document.querySelector('.console-channel-workspace');
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
  const text = node => node?.textContent.trim() || '';
  const openDialog = () => [...document.querySelectorAll('[role="dialog"]')].some(visible);
  const usable = button => visible(button) && !button.matches(':disabled, [aria-disabled="true"]');
  const buttons = (node, label) => [...node.querySelectorAll('button')]
    .filter(button => visible(button) && text(button) === label);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  if (!onPage() || !workspace || openDialog()) return pending('请先打开三方渠道管理页并关闭正在编辑的表单。');
  if (globalThis.__antChannelEnableBusy) return pending('该页正在核对另一条渠道，请等待后重试。');
  globalThis.__antChannelEnableBusy = true;

  function record() {
    const rows = [...workspace.querySelectorAll(`tr[data-row-key="${id}"]`)].filter(visible);
    if (rows.length !== 1) return { state: rows.length ? 'ambiguous' : 'absent' };
    const row = rows[0];
    const headers = [...row.closest('table').querySelectorAll('thead th')];
    function cell(label) {
      const matching = headers.filter(header => text(header) === label);
      if (matching.length !== 1) return null;
      return row.cells[matching[0].cellIndex];
    }
    const status = cell('状态');
    const actions = cell('操作');
    if (text(cell('ID')) !== id || !status || !actions) return { state: 'ambiguous' };
    const tags = [...status.querySelectorAll('.semi-tag')].filter(visible);
    const label = text(tags[0] || status);
    const enable = buttons(actions, '启用');
    const disable = buttons(actions, '禁用');
    if (label === '已启用' && !enable.length) return { state: 'enabled' };
    if (['已禁用', '自动禁用'].includes(label) && !disable.length && enable.length === 1 && usable(enable[0])) {
      return { state: 'disabled', button: enable[0] };
    }
    return { state: 'ambiguous' };
  }

  // Submit the site's existing search form. Wait for the actual loading cycle
  // before using the results, including when the same row stays mounted.
  const filter = workspace.querySelector('input#searchKeyword');
  const originalKeyword = filter?.value;
  let changedFilter = false;
  async function query(keyword) {
    if (!onPage() || openDialog() || !visible(filter) || !filter.form) return false;
    const [start, ...extra] = buttons(filter.form, '查询');
    const busy = () => start.matches('.semi-button-loading, [aria-busy="true"]');
    if (!usable(start) || extra.length) return false;
    const idleDeadline = Date.now() + 15000;
    while (busy() && Date.now() < idleDeadline) await sleep(40);
    if (busy() || !onPage() || !start.isConnected) return false;
    if (filter.value !== keyword) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(filter, keyword);
      filter.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(0);
    }
    if (filter.value !== keyword || !onPage() || !start.isConnected || openDialog()) return false;
    return new Promise(resolve => {
      let started = false;
      const finish = ok => {
        observer.disconnect();
        clearTimeout(timer);
        resolve(ok);
      };
      const observer = new MutationObserver(() => {
        if (busy()) started = true;
        else if (started) finish(onPage() && start.isConnected && filter.value === keyword);
      });
      observer.observe(filter.form, { subtree: true, attributes: true, childList: true });
      const timer = setTimeout(() => finish(false), 15000);
      start.click();
      if (busy()) started = true;
    });
  }

  try {
    let result = record();
    if (result.state === 'absent') {
      changedFilter = !!filter && originalKeyword !== id;
      if (!await query(id)) return pending('未能完成 ID 查询，请在渠道页核对该 ID。');
      result = record();
    }
    if (result.state === 'enabled') return confirmed;
    if (result.state !== 'disabled') return pending('请核对该 ID 的状态、操作权限及锁定提示。');
    if (!onPage() || openDialog() || !result.button.isConnected) return pending('渠道页已变化，请重新核对该 ID。');
    result.button.click();
    const deadline = Date.now() + 18000;
    while (onPage() && record().state !== 'enabled' && Date.now() < deadline) await sleep(100);
    if (!onPage() || record().state !== 'enabled') return pending('已点击一次启用。请核对该 ID 的站点反馈和最新状态。');
    changedFilter = !!filter && originalKeyword !== id;
    if (!await query(id) || record().state !== 'enabled') return pending('已提交启用，重新查询后尚未确认该 ID 已启用。');
    return confirmed;
  } finally {
    try {
      if (changedFilter && filter?.value === id) await query(originalKeyword);
    } finally {
      delete globalThis.__antChannelEnableBusy;
    }
  }
}

export async function enableChannel(tabId, channelId) {
  const pending = message => ({ state: 'activation_pending', message });
  const id = String(channelId);
  if (!Number.isSafeInteger(tabId) || tabId < 0 || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
    return pending('缺少可核对的渠道 ID，请在渠道管理页确认。');
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = new URL(tab.pendingUrl || tab.url);
    if (url.origin === 'https://llm.azopenai.com' && url.pathname.replace(/\/$/, '') === '/console/third-party-channel') {
      const [execution] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: enableOnPage,
        args: [id],
      });
      if (execution?.result) return execution.result;
    }
  } catch {
    // A redirect or tab closure can interrupt verification after the one click.
  }
  return pending('请在渠道管理页核对该 ID 的启用状态。');
}
