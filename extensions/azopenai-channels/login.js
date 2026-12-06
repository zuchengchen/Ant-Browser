const origin = 'https://llm.azopenai.com';
const channelPath = '/console/third-party-channel';
const channelUrl = origin + channelPath;
const loginPath = '/login';
const loginLandings = ['/', '/console', '/console/token'];
const tabStorageKey = 'azopenaiPendingChannelTab';

function sitePath(url) {
  try {
    const parsed = new URL(url);
    if (parsed.origin === origin) return parsed.pathname.replace(/\/+$/, '') || '/';
  } catch {
    // Chrome can report an empty URL while the tab is opening.
  }
  return null;
}

async function findChannelTab() {
  const [candidates, saved] = await Promise.all([
    chrome.tabs.query({ url: channelUrl + '*' }),
    chrome.storage.session.get(tabStorageKey),
  ]);
  const matching = candidates.filter(tab => sitePath(tab.pendingUrl || tab.url) === channelPath);
  let tab = matching.find(candidate => candidate.active) || matching[0];
  if (!tab && Number.isInteger(saved[tabStorageKey])) {
    const pending = await chrome.tabs.get(saved[tabStorageKey]).catch(() => null);
    const path = sitePath(pending?.pendingUrl || pending?.url);
    if ([channelPath, loginPath, ...loginLandings].includes(path)) tab = pending;
  }
  if (!tab) tab = await chrome.tabs.create({ url: channelUrl, active: false });
  await chrome.storage.session.set({ [tabStorageKey]: tab.id });
  return tab.id;
}

// Chrome runs this function in the extension's isolated world in the main frame.
async function inspectPage(action = 'inspect', username = '', password = '') {
  if (location.origin !== 'https://llm.azopenai.com') return 'navigating';
  const path = location.pathname.replace(/\/+$/, '');
  const visible = element => element && element.getClientRects().length > 0
    && getComputedStyle(element).visibility !== 'hidden';
  const textOf = element => (element.textContent || '').replace(/\s+/g, '').toLowerCase();
  const buttonWithText = (container, labels) => [...container.querySelectorAll('button')]
    .find(button => labels.includes(textOf(button)) && visible(button) && !button.disabled);

  if (path === '/console/third-party-channel') {
    const page = document.querySelector('.console-channel-workspace');
    if (page && buttonWithText(page, ['新建渠道', 'newchannel', 'createchannel'])) {
      delete globalThis.__antChannelLoginSubmitted;
      return 'ready';
    }
    return page ? 'channel' : 'navigating';
  }
  if (path !== '/login') return 'navigating';

  if ([...document.querySelectorAll('[x-field-id="code"] input, .xf-auth-otp, input[autocomplete="one-time-code"]')]
    .some(visible)) return 'mfa';
  const card = document.querySelector('.xf-auth-card-body');
  if (!card) return 'navigating';
  const user = card.querySelector('input#username[name="username"][autocomplete="username"]');
  const pass = card.querySelector('input#password[name="password"][type="password"][autocomplete="current-password"]');
  const form = user?.form;
  const submit = form?.querySelector('button.xf-auth-btn-primary[type="submit"]');
  if (!form || pass?.form !== form || !visible(user) || !visible(pass) || !visible(submit)) {
    const choice = buttonWithText(card, ['使用邮箱或用户名登录', 'useemailorusernametologin', 'loginwithemailorusername']);
    if (choice && action === 'choose') choice.click();
    return choice ? 'choice' : 'navigating';
  }

  if (globalThis.__antChannelLoginSubmitted) {
    return document.querySelector('.semi-toast-error[role="alert"]') ? 'login-error' : 'submitted';
  }
  if (action !== 'fill') return 'form';
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  for (const [input, value] of [[user, username], [pass, password]]) {
    if (value) {
      setValue.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  // React must commit the controlled values before the site's click handler reads them.
  await new Promise(resolve => setTimeout(resolve, 0));
  if (location.pathname.replace(/\/+$/, '') !== '/login' || !submit.isConnected) return 'navigating';
  if (form.querySelector('.xf-auth-terms input[type="checkbox"]:not(:checked)')) return 'terms';
  if (visible(document.querySelector('.xf-auth-turnstile'))) return 'challenge';
  if (!username || !password || submit.disabled) return 'manual';
  globalThis.__antChannelLoginSubmitted = true;
  submit.click();
  return 'submitted';
}

async function runInTab(tabId, args) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      injectImmediately: true,
      func: inspectPage,
      args,
    });
    return result?.result || 'navigating';
  } catch {
    // A redirect can replace the main frame between tabs.get and executeScript.
    return 'navigating';
  }
}

const instructions = {
  manual: '请在目标页完成账号登录，再回到插件重试。',
  terms: '请在目标页阅读并确认协议，点击“继续”完成登录，再回到插件重试。',
  challenge: '请在目标页完成站点验证并登录，再回到插件重试。',
  mfa: '请在目标页完成两步验证或邮箱验证，再回到插件重试。',
  'login-error': '请在目标页查看登录反馈并手动完成登录，再回到插件重试。',
  channel: '请在目标页确认当前账号可以看到“新建渠道”按钮，再回到插件重试。',
  navigating: '目标页尚未就绪。请在目标页打开“三方渠道管理”，看到“新建渠道”后回到插件重试。',
};

async function requestManualAction(tabId, state) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && sitePath(tab.pendingUrl || tab.url)) {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  }
  throw new Error(instructions[state]);
}

async function prepare(username, password) {
  const tabId = await findChannelTab();
  const deadline = Date.now() + 22000;
  let chosePassword = false;
  let triedCredentials = false;
  let returnedToChannel = false;
  let state = 'navigating';
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('目标页已关闭，请回到插件重试以重新打开渠道页。');
    const path = sitePath(tab.url);
    if (tab.pendingUrl && tab.pendingUrl !== tab.url) {
      state = 'navigating';
    } else if (path === channelPath || path === loginPath) {
      state = await runInTab(tabId, []);
      if (state === 'ready') {
        await chrome.storage.session.remove(tabStorageKey);
        return tabId;
      }
      if (state === 'choice' || state === 'form') {
        if (!username && !password) return requestManualAction(tabId, 'manual');
        if (state === 'choice' && !chosePassword) {
          chosePassword = true;
          await runInTab(tabId, ['choose']);
        } else if (state === 'form' && !triedCredentials) {
          triedCredentials = true;
          state = await runInTab(tabId, ['fill', username, password]);
        }
      }
      if (['terms', 'challenge', 'mfa', 'manual', 'login-error'].includes(state)) {
        return requestManualAction(tabId, state);
      }
    } else if (loginLandings.includes(path)) {
      state = 'navigating';
      if (!returnedToChannel) {
        returnedToChannel = true;
        await chrome.tabs.update(tabId, { url: channelUrl });
      }
    } else if (tab.url && tab.url !== 'about:blank') {
      return requestManualAction(tabId, 'navigating');
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return requestManualAction(tabId, state === 'channel' ? 'channel'
    : ['choice', 'form', 'submitted'].includes(state) ? 'manual' : 'navigating');
}

let preparing;

export function prepareChannelTab({ username = '', password = '' } = {}) {
  if (!preparing) {
    preparing = prepare(username.trim(), password).finally(() => { preparing = undefined; });
  }
  return preparing;
}
