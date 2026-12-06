import { creationReceipt } from './creation-receipt.js';
import { channelTiers, normalizeChannelSettings } from './settings.js';
export { prepareChannelTab } from './login.js';
export { enableChannel } from './enable.js';

// Chromium serializes this function into the site's isolated world. It receives
// only the key for the current form, even when the panel holds a larger batch.
async function createChannel(key, nameValue, tier, weight) {
  const blocked = message => ({ state: 'blocked', message });
  const uncertain = () => ({ state: 'uncertain', message: '请在渠道列表核对本条的创建结果。' });
  const isChannelPage = () => location.origin === 'https://llm.azopenai.com' &&
    location.pathname.replace(/\/$/, '') === '/console/third-party-channel';
  if (!isChannelPage()) return blocked('请先打开第三方渠道管理页并完成登录。');
  if (!key || /\s/.test(key)) return blocked('每行只能填写一条完整密钥。');

  // The type option contains an SVG title as well as its visible OpenAI label.
  const text = element => (element?.innerText ?? element?.textContent ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const visible = element => !!element?.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
  const enabled = element => visible(element) && !element.matches(':disabled, [aria-disabled="true"]');
  const button = (scope, label) => [...scope.querySelectorAll('button')].find(b => enabled(b) && label.test(text(b)));
  const activeDialog = () => [...document.querySelectorAll('[role="dialog"]')].find(visible);
  const noticeSelector = '[role="alert"], .semi-form-field-error-message';
  const matchesTier = value => {
    const match = /^(Build|Launch|Grow)\s*\(\s*(?:权重|Weight)\s*(\d+)\s*\)$/i.exec(value);
    return !!match && match[1].toLowerCase() === tier && Number(match[2]) === weight;
  };

  function waitFor(read, timeout = 8000) {
    const current = read();
    if (current) return Promise.resolve(current);
    return new Promise(resolve => {
      function finish(value) {
        observer.disconnect();
        clearTimeout(timer);
        resolve(value);
      }
      const observer = new MutationObserver(() => {
        const value = read();
        if (value) finish(value);
      });
      const timer = setTimeout(() => finish(null), timeout);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
  }

  function field(sheet, id, control) {
    return sheet.querySelector(`[x-field-id="${id}"] ${control}`);
  }

  function selected(combo) {
    return text(combo?.querySelector('.semi-select-selection-text'));
  }

  async function choose(combo, matches) {
    if (matches(selected(combo))) return true;
    if (!enabled(combo)) return false;
    combo.click();
    const option = await waitFor(() => {
      const popup = document.getElementById(combo.getAttribute('aria-controls'));
      return popup && [...popup.querySelectorAll('[role="option"], .semi-select-option-custom')]
        .find(item => enabled(item) && matches(text(item)));
    });
    if (!option) return false;
    option.click();
    return !!(await waitFor(() => matches(selected(combo))));
  }

  function setInput(input, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function closeSheet(sheet) {
    const cancel = button(sheet, /^(?:取消|Cancel)$/i);
    if (cancel) cancel.click();
  }

  function feedback(element, sheet) {
    const label = element.getAttribute('aria-label') || '';
    const message = text(element);
    if (/success/i.test(label) && /^(?:渠道创建成功|Channel created successfully)[!.]?$/i.test(message)) {
      return { state: 'success' };
    }
    if (sheet.contains(element) && element.matches('.semi-form-field-error-message') && message) {
      return { state: 'rejected', message: '站点表单校验未通过。' };
    }
    if (!/error|info|warning/i.test(label) || !message) return null;
    if (/已存在|已被使用|重复|already (?:exists|used)|duplicate/i.test(message)) {
      return { state: 'rejected', message: '站点提示渠道或密钥重复。' };
    }
    if (/无效|过期|不合法|余额不足|密钥.{0,8}(?:错误|不可用)|invalid|expired|insufficient (?:quota|balance)/i.test(message)) {
      return { state: 'rejected', message: '站点提示凭据无效、已过期或额度不足。' };
    }
    if (/限流|请求次数过多|权限不足|无权|未登录|too many requests|forbidden|unauthorized/i.test(message)) {
      return blocked('站点限制了本次提交，请检查登录状态、权限或请求频率。');
    }
    // A transport/server error can be displayed even after a successful write.
    return /error/i.test(label) ? uncertain() : null;
  }

  if (activeDialog()) return blocked('请先处理渠道页中已打开的表单，再开始提交。');
  const open = button(document, /^(?:新建渠道|New channel|Create channel)$/i);
  if (!open) return blocked('渠道页没有显示“新建渠道”，请检查当前账号权限。');
  open.click();
  const sheet = await waitFor(() => {
    const dialog = activeDialog();
    const heading = text(dialog?.querySelector('.semi-sidesheet-title'));
    return /新建三方渠道|(?:New|Create) third.party channel/i.test(heading) && dialog;
  });
  if (!sheet) return blocked('未找到新建三方渠道表单。');

  let submitted = false;
  try {
    const type = field(sheet, 'type', '[role="combobox"]');
    const typeOK = await choose(type, value => value === 'OpenAI');
    const tierField = field(sheet, 'openai_tier', '[role="combobox"]');
    if (!typeOK || !await choose(tierField, matchesTier)) {
      closeSheet(sheet);
      return blocked('无法选中 OpenAI 和本批设置的渠道等级，请检查渠道表单。');
    }
    const name = field(sheet, 'name', 'input');
    const secret = field(sheet, 'key', 'input');
    if (!enabled(name) || !enabled(secret) || secret.value) {
      return blocked('请检查新建表单中的名称和单密钥输入框。');
    }
    setInput(name, nameValue);
    setInput(secret, key);
    const submit = button(sheet, /^(?:提交|Submit)$/i);
    if (!submit || !isChannelPage() || !sheet.isConnected || name.value !== nameValue || secret.value !== key ||
        selected(type) !== 'OpenAI' || !matchesTier(selected(tierField))) {
      closeSheet(sheet);
      return blocked('提交前核对未通过，请检查渠道页。');
    }

    // Semi reuses some toast nodes. Compare their text too, and ignore notices
    // left by earlier rows even when their dismissal animation is still running.
    const previous = new Map([...document.querySelectorAll(noticeSelector)].map(node => [node, text(node)]));
    submitted = true;
    submit.click();
    const result = await waitFor(() => {
      for (const node of document.querySelectorAll(noticeSelector)) {
        if (previous.get(node) === text(node) || !visible(node)) continue;
        const outcome = feedback(node, sheet);
        if (outcome) return outcome;
      }
      return !isChannelPage() && uncertain();
    }, 90000);
    if (!result || result.state === 'uncertain') return uncertain();
    if (result.state !== 'success' && visible(sheet)) closeSheet(sheet);
    await waitFor(() => !visible(sheet));
    // The site suppresses identical error messages for five seconds.
    if (result.state === 'rejected') await new Promise(resolve => setTimeout(resolve, 5100));
    return result;
  } catch {
    if (submitted) return uncertain();
    closeSheet(sheet);
    return blocked('未能填好渠道表单，请检查渠道页后重试。');
  }
}

export async function submitChannel(tabId, key, options) {
  let settings;
  try {
    settings = normalizeChannelSettings(options);
  } catch (error) {
    return { state: 'blocked', message: error.message };
  }
  const { name, tier } = settings;
  const { weight } = channelTiers.find(option => option.value === tier);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url || !/^https:\/\/llm\.azopenai\.com\/console\/third-party-channel\/?(?:[?#]|$)/.test(tab.url)) {
    return { state: 'blocked', message: '渠道页已关闭或跳转，请重新打开渠道页或完成登录。' };
  }
  // Semi's animated menus can remain mounted without processing selections in
  // a background tab. Run the site's form in its visible tab.
  if (!tab.active && !await chrome.tabs.update(tabId, { active: true }).catch(() => null)) {
    return { state: 'blocked', message: '请打开渠道页，再继续提交。' };
  }
  const runId = crypto.randomUUID();
  const receipt = (action, ...args) => chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: 'MAIN',
    func: creationReceipt, args: [action, runId, ...args],
  }).then(([execution]) => execution?.result).catch(() => null);
  if (await receipt('arm', key, name, tier) !== true) {
    return { state: 'blocked', message: '无法在渠道页读取本次创建的渠道 ID，请刷新渠道页后重试。' };
  }
  let result;
  try {
    const [execution] = await chrome.scripting.executeScript({
      target: { tabId },
      func: createChannel,
      args: [key, name, tier, weight],
    });
    result = execution?.result;
  } catch {
    // The document may have navigated after receiving the submit click.
  }
  const channelId = await receipt('take');
  if (Number.isSafeInteger(channelId) && channelId > 0) return { state: 'success', channelId };
  return result || { state: 'uncertain', message: '与渠道页的连接已中断，请核对本条的创建结果。' };
}
