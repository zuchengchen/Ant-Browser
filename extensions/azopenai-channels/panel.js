import { prepareChannelTab, submitChannel } from './site.js';

const byId = id => document.getElementById(id);
const keysInput = byId('api-keys');
const username = byId('username');
const password = byId('password');
const start = byId('start-batch');
const resume = byId('continue-batch');
const skip = byId('skip-line');
const end = byId('end-batch');
const loginStatus = byId('login-status');
const loginSlot = 'azopenai.login';
const stateLabels = {
  pending: '待处理', sending: '提交中', success: '已提交', rejected: '已拒绝',
  uncertain: '待核实', blocked: '受阻', skipped: '已跳过', stopped: '已停止',
};
let rows = [];
let counts = {};
let currentRow;
let running = false;
let stopRequested = false;
let loginTouched = false;

function remaining() {
  return (counts.pending || 0) + (counts.blocked || 0);
}

function controls() {
  const inBatch = remaining() > 0 || (running && rows.length > 0);
  byId('entry').hidden = inBatch;
  start.hidden = inBatch;
  start.disabled = running || !keysInput.value.trim();
  resume.hidden = running || !remaining();
  const blocked = rows.find(row => row.state === 'blocked');
  resume.textContent = blocked ? `重试第 ${blocked.line} 行并继续` : '继续剩余条目';
  skip.hidden = running || !blocked;
  if (blocked) skip.textContent = `跳过第 ${blocked.line} 行`;
  end.hidden = !inBatch;
  end.disabled = stopRequested && running;
  end.textContent = running ? '停止剩余条目' : '结束本批';
  for (const field of [keysInput, username, password, byId('remember-login'), byId('clear-login')]) {
    field.disabled = running;
  }
}

function updateInputCount() {
  const count = keysInput.value.split(/\r\n?|\n/).filter(line => line.trim()).length;
  byId('key-count').textContent = count ? `${count} 条` : '';
  controls();
}

function announce(message, attention = false) {
  const status = byId('batch-status');
  status.textContent = message;
  status.dataset.tone = attention ? 'attention' : '';
  const labels = [`已提交 ${counts.success || 0}`, `待处理 ${remaining()}`];
  for (const state of ['sending', 'rejected', 'uncertain', 'skipped', 'stopped']) {
    if (counts[state]) labels.push(`${stateLabels[state]} ${counts[state]}`);
  }
  byId('result-counts').textContent = labels.join(' · ');
}

function setRow(row, state, note = '') {
  if (row.state) counts[row.state]--;
  counts[state] = (counts[state] || 0) + 1;
  row.state = state;
  row.element.dataset.state = state;
  row.label.textContent = stateLabels[state];
  row.note.textContent = note;
}

function readBatch() {
  rows = [];
  counts = {};
  const firstLines = new Map();
  const list = document.createDocumentFragment();
  keysInput.value.split(/\r\n?|\n/).forEach((text, index) => {
    const key = text.trim();
    if (!key) return;
    const line = index + 1;
    const element = document.createElement('li');
    const number = document.createElement('span');
    const label = document.createElement('span');
    const note = document.createElement('span');
    number.className = 'result-line';
    label.className = 'result-state';
    note.className = 'result-note';
    number.textContent = `第 ${line} 行`;
    element.dataset.line = String(line);
    element.append(number, label, note);
    list.append(element);
    const row = { line, key, element, label, note };
    rows.push(row);
    if (firstLines.has(key)) {
      row.key = '';
      setRow(row, 'skipped', `与第 ${firstLines.get(key)} 行重复`);
    } else {
      firstLines.set(key, line);
      setRow(row, 'pending');
    }
  });
  byId('results-list').replaceChildren(list);
  byId('results').hidden = rows.length === 0;
  keysInput.value = '';
  updateInputCount();
}

async function receiptSlot(key) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return 'azopenai.receipt.' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function credentials() {
  return { username: username.value.trim(), password: password.value };
}

function siteHint(text, key) {
  if (typeof text !== 'string') return '';
  if ([key, username.value.trim(), password.value].some(secret => secret && text.includes(secret))) return '';
  return text.trim().slice(0, 240);
}

function pauseAt(row, state, message) {
  setRow(row, state, message);
  const next = state === 'uncertain' ? '请到渠道管理页核对，本行会自动跳过。' : '处理后可重试，也可跳过本行。';
  announce(`已暂停在第 ${row.line} 行。${message} ${next}`, true);
}

async function processBatch() {
  let tabId;
  for (const row of rows) {
    if (stopRequested) break;
    if (row.state !== 'pending' && row.state !== 'blocked') continue;
    currentRow = row;
    const slot = await receiptSlot(row.key);
    const receipt = (await chrome.storage.session.get(slot))[slot];
    if (receipt === 'success') {
      row.key = '';
      setRow(row, 'skipped', '本次浏览器实例中已提交');
      continue;
    }
    if (receipt !== undefined) {
      row.key = '';
      pauseAt(row, 'uncertain', '此前提交的结果待核实。');
      return tabId;
    }

    if (tabId === undefined) {
      announce(`正在为第 ${row.line} 行准备渠道页面…`);
      try {
        tabId = await prepareChannelTab(credentials());
        if (!Number.isInteger(tabId) || tabId < 0) throw new Error('渠道页面尚未就绪。');
      } catch (error) {
        pauseAt(row, 'blocked', siteHint(error?.message, row.key) || '请检查站点登录状态。');
        return;
      }
    }
    if (stopRequested) break;

    // Write before submission so closing/reloading the page mid-request cannot replay this key.
    await chrome.storage.session.set({ [slot]: 'uncertain' });
    if (stopRequested) {
      await chrome.storage.session.remove(slot);
      break;
    }
    setRow(row, 'sending');
    announce(`正在提交第 ${row.line} 行…`);
    let result;
    try {
      result = await submitChannel(tabId, row.key);
    } catch {
      // An interrupted call may already have reached the server.
    }
    const state = ['success', 'rejected', 'blocked', 'uncertain'].includes(result?.state) ? result.state : 'uncertain';
    const hint = siteHint(result?.message, row.key);
    if (state !== 'blocked') row.key = '';
    if (state === 'uncertain' || state === 'blocked') {
      pauseAt(row, state, hint || (state === 'uncertain' ? '尚未确认提交结果。' : '请检查渠道页的状态。'));
    } else {
      setRow(row, state, hint);
    }
    if (state === 'success') await chrome.storage.session.set({ [slot]: 'success' });
    if (state === 'rejected' || state === 'blocked') await chrome.storage.session.remove(slot);
    if (state === 'uncertain' || state === 'blocked') return tabId;
  }
  if (!stopRequested) announce('本批处理完毕。');
  return tabId;
}

function stopRemaining() {
  for (const row of rows) {
    if (row.state === 'pending' || row.state === 'blocked') {
      row.key = '';
      setRow(row, 'stopped', '尚未提交');
    }
  }
  announce('本批已结束。各行的处理状态见下方结果。', Boolean(counts.uncertain));
  controls();
}

async function runBatch(continuing) {
  if (running) return;
  running = true;
  stopRequested = false;
  controls();
  try {
    await navigator.locks.request('azopenai.channel-batch', { ifAvailable: true }, async lock => {
      if (!lock) {
        announce('另一扩展页正在提交，请等该批处理完成后再试。', true);
        return;
      }
      if (!continuing) readBatch();
      const tabId = await processBatch();
      if (Number.isInteger(tabId)) {
        const site = await chrome.tabs.get(tabId).catch(() => null);
        const panel = await chrome.tabs.getCurrent();
        if (site?.active && site.windowId === panel?.windowId) {
          await chrome.tabs.update(panel.id, { active: true });
        }
      }
    });
  } catch {
    const message = '请检查浏览器实例的临时存储和扩展状态。';
    if (currentRow?.state === 'pending' || currentRow?.state === 'blocked') {
      pauseAt(currentRow, 'blocked', message);
    } else {
      announce(`${currentRow ? `已暂停在第 ${currentRow.line} 行。` : '无法开始提交。'}${message}`, true);
    }
  } finally {
    currentRow = undefined;
    running = false;
    if (stopRequested) stopRemaining();
    controls();
  }
}

keysInput.addEventListener('input', updateInputCount);
byId('batch-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!remaining() && keysInput.value.trim()) void runBatch(false);
});
resume.addEventListener('click', () => void runBatch(true));
skip.addEventListener('click', () => {
  const row = rows.find(item => item.state === 'blocked');
  if (!row || running) return;
  row.key = '';
  setRow(row, 'skipped', '手动跳过');
  if (remaining()) void runBatch(true);
  else { announce('本批处理完毕。'); controls(); }
});
end.addEventListener('click', () => {
  if (running) {
    stopRequested = true;
    end.disabled = true;
    announce('正在停止，已发出的请求会等待结果。');
  } else {
    stopRemaining();
  }
});

byId('remember-login').addEventListener('click', async () => {
  const login = credentials();
  if (!login.username || !login.password) {
    loginStatus.textContent = '请填写用户名和密码。';
    return;
  }
  try {
    await chrome.storage.session.set({ [loginSlot]: login });
    loginStatus.textContent = '已暂存至关闭此实例。';
  } catch {
    loginStatus.textContent = '暂存失败，请再试一次。';
  }
});

byId('clear-login').addEventListener('click', async () => {
  loginTouched = true;
  username.value = password.value = '';
  try {
    await chrome.storage.session.remove(loginSlot);
    loginStatus.textContent = '已清除登录信息。';
  } catch {
    loginStatus.textContent = '暂存清除失败，请重试。';
  }
});

for (const field of [username, password]) {
  field.addEventListener('input', () => { loginTouched = true; loginStatus.textContent = ''; });
}
chrome.storage.onChanged.addListener((changes, area) => {
  const change = changes[loginSlot];
  if (area === 'session' && change?.oldValue && !change.newValue &&
      change.oldValue.username === username.value && change.oldValue.password === password.value) {
    username.value = password.value = '';
    loginStatus.textContent = '已清除登录信息。';
  }
});
chrome.storage.session?.get(loginSlot).then(stored => {
  const login = stored[loginSlot];
  if (login && !loginTouched && !username.value && !password.value) {
    username.value = login.username;
    password.value = login.password;
    loginStatus.textContent = '正在使用本次实例暂存的登录信息。';
  }
}).catch(() => { loginStatus.textContent = '暂存登录信息不可用。'; });

window.addEventListener('pagehide', () => {
  stopRequested = true;
  keysInput.value = username.value = password.value = '';
  for (const row of rows) row.key = '';
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
updateInputCount();
