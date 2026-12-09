import { prepareChannelTab, submitChannel, enableChannel, readChannelStatuses, findChannelByKey } from './site.js';
import { channelTiers, defaultChannelSettings, normalizeChannelSettings } from './settings.js';

const byId = id => document.getElementById(id);
const keysInput = byId('api-keys');
const channelName = byId('channel-name');
const channelTier = byId('channel-tier');
const settingsError = byId('settings-error');
const username = byId('username');
const password = byId('password');
const start = byId('start-batch');
const resume = byId('continue-batch');
const skip = byId('skip-line');
const end = byId('end-batch');
const refresh = byId('refresh-status');
const loginStatus = byId('login-status');
const loginSlot = 'azopenai.login';
const settingsSlot = 'azopenai.channelSettings';
const stateLabels = {
  pending: '待处理', sending: '创建中', activating: '启用中', success: '已启用', rejected: '已拒绝',
  activation_pending: '待启用', created: '待启用', auto_disabled: '站点自动禁用',
  disabled: '已禁用', unverified: '状态待核实',
  uncertain: '待核实', blocked: '受阻', skipped: '已跳过', stopped: '已停止',
};
let rows = [];
let counts = {};
let currentRow;
let running = false;
let stopRequested = false;
let loginTouched = false;
let settingsReady = false;
let batchSettings;

function showPluginVersion() {
  const node = byId('plugin-version');
  if (!node) return;
  try {
    const version = chrome.runtime.getManifest()?.version;
    if (version) node.textContent = version;
  } catch {
    // The offline fixture may omit chrome.runtime.
  }
}

function showChannelSettings(settings) {
  channelName.value = settings.name;
  channelTier.value = settings.tier;
}

async function restoreChannelSettings() {
  for (const tier of channelTiers) channelTier.add(new Option(tier.label, tier.value));
  showChannelSettings(defaultChannelSettings);
  try {
    const saved = (await chrome.storage.local.get(settingsSlot))[settingsSlot];
    if (saved !== undefined) showChannelSettings(normalizeChannelSettings(saved));
  } catch {
    settingsError.textContent = '未能恢复上次渠道设置，已使用默认值。';
  }
  settingsReady = true;
  controls();
}

function readChannelSettings() {
  try {
    const settings = normalizeChannelSettings({ name: channelName.value, tier: channelTier.value });
    settingsError.textContent = '';
    return settings;
  } catch (error) {
    settingsError.textContent = error.message;
    return null;
  }
}

async function rememberChannelSettings(settings) {
  try {
    await chrome.storage.local.set({ [settingsSlot]: settings });
  } catch {
    settingsError.textContent = '未能保存渠道设置，本次仍可使用。';
  }
}

function remaining() {
  return (counts.pending || 0) + (counts.blocked || 0) + (counts.activation_pending || 0);
}

function retryable(row) {
  return row.state === 'pending' || row.state === 'blocked' || row.state === 'activation_pending';
}

function retryableRow() {
  return rows.find(row => row.state === 'blocked' || row.state === 'activation_pending');
}

function retryDelayMs(pass) {
  // Offline Chromium fixtures use file: URLs and assert call order, not wall-clock backoff.
  if (location.protocol === 'file:') return 0;
  return Math.min(20000, 2500 * pass);
}

function waitForRetry(ms) {
  if (ms <= 0 || stopRequested) return Promise.resolve();
  return new Promise(resolve => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (stopRequested || Date.now() - started >= ms) {
        clearInterval(timer);
        resolve();
      }
    }, 200);
  });
}

function canReview(row) {
  return row.creation?.channelId && ['success', 'auto_disabled', 'disabled', 'unverified'].includes(row.state);
}

function controls() {
  const inBatch = remaining() > 0 || (running && rows.length > 0);
  byId('entry').hidden = inBatch;
  start.hidden = inBatch;
  start.disabled = !settingsReady || running || !keysInput.value.trim();
  channelName.disabled = channelTier.disabled = !settingsReady || inBatch || running;
  resume.hidden = running || !remaining();
  const blocked = retryableRow();
  resume.textContent = blocked ? `重试第 ${blocked.line} 行并继续` : '继续剩余条目';
  if (blocked?.state === 'activation_pending') resume.textContent = `仅重试启用 #${blocked.creation.channelId} 并继续`;
  skip.hidden = running || !blocked;
  if (blocked) skip.textContent = `跳过第 ${blocked.line} 行`;
  end.hidden = !inBatch;
  end.disabled = stopRequested && running;
  end.textContent = running ? '停止剩余条目' : '结束本批';
  refresh.hidden = inBatch || !rows.some(canReview);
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
  const labels = [`已启用 ${counts.success || 0}`, `待创建 ${(counts.pending || 0) + (counts.blocked || 0)}`];
  const pendingActivation = (counts.created || 0) + (counts.activation_pending || 0);
  if (pendingActivation) labels.push(`已创建待启用 ${pendingActivation}`);
  for (const state of ['sending', 'activating', 'auto_disabled', 'disabled', 'unverified', 'rejected', 'uncertain', 'skipped', 'stopped']) {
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

function markRetryLater(row, state, message) {
  setRow(row, state, message);
  const later = rows.filter(item => item !== row && retryable(item)).length;
  if (later) {
    announce(`第 ${row.line} 行尚未成功，先继续其余 ${later} 条，完成后再重试。`, true);
  } else {
    announce(`第 ${row.line} 行尚未成功，将在本轮结束后重试。`, true);
  }
}

function creationReceipt(channelId) {
  return Number.isSafeInteger(channelId) && channelId > 0 ? { state: 'created', channelId } : { state: 'created' };
}

function showActivation(row, result) {
  const { channelId } = row.creation;
  const message = siteHint(result?.message);
  const state = result?.state;
  if (state === 'enabled') {
    setRow(row, 'success', `渠道 #${channelId}`);
    return { state, channelId };
  }
  if (state === 'auto_disabled') {
    setRow(row, state, `渠道 #${channelId} · ${message || '站点已自动禁用该渠道。'}`);
    return { state, channelId, message };
  }
  setRow(row, state === 'disabled' ? 'disabled' : 'unverified', `渠道 #${channelId}`);
  return row.creation;
}

async function reviewResults(tabId) {
  const known = rows.filter(canReview);
  if (!known.length) return tabId;
  announce('正在向站点复查本批渠道状态…');
  let latest;
  try {
    tabId ??= await prepareChannelTab(credentials());
    latest = await readChannelStatuses(tabId, known.map(row => row.creation.channelId));
  } catch {
    // An unavailable status read must not leave previous successes displayed as current.
  }
  const receipts = {};
  for (const row of known) receipts[row.slot] = showActivation(row, latest?.[row.creation.channelId]);
  await chrome.storage.session.set(receipts);
  return tabId;
}

function pauseActivation(row, hint) {
  const id = row.creation.channelId;
  const message = id ? `渠道 #${id} 已创建。${hint || '请核对后重试启用。'}` : '渠道已创建，未取得渠道 ID，请在渠道管理页核对并启用。';
  setRow(row, id ? 'activation_pending' : 'created', message);
  announce(`已暂停在第 ${row.line} 行。${message}`, true);
}

function recordActivationFailure(row, hint) {
  const id = row.creation.channelId;
  const message = id ? `渠道 #${id} 已创建。${hint || '稍后重试启用。'}` : '渠道已创建，未取得渠道 ID，请在渠道管理页核对并启用。';
  if (id) {
    markRetryLater(row, 'activation_pending', message);
    return;
  }
  setRow(row, 'created', message);
  announce(`第 ${row.line} 行已创建但未取得渠道 ID，先继续其他密钥。`, true);
}

async function createRow(tabId, row) {
  // Guard the create request before it can reach the site. Only a definite no-create result releases it.
  await chrome.storage.session.set({ [row.slot]: 'uncertain' });
  if (stopRequested) {
    await chrome.storage.session.remove(row.slot);
    return;
  }
  setRow(row, 'sending');
  announce(`正在创建第 ${row.line} 行的渠道…`);
  let result;
  try {
    result = await submitChannel(tabId, row.key, batchSettings);
  } catch {
    // The site may already have created the channel.
  }
  const hint = siteHint(result?.message, row.key);
  if (result?.state !== 'blocked') row.key = '';
  if (result?.state === 'success') {
    row.creation = creationReceipt(result.channelId);
  } else if (result?.state === 'rejected' || result?.state === 'blocked') {
    await chrome.storage.session.remove(row.slot);
    if (result.state === 'rejected') setRow(row, 'rejected', hint);
    else markRetryLater(row, 'blocked', hint || '请检查渠道页的状态。');
  } else {
    setRow(row, 'uncertain', hint || '尚未确认渠道是否已创建。');
    announce(`第 ${row.line} 行尚未确认是否已创建，先继续其他密钥。请稍后在渠道管理页核对。`, true);
  }
}

async function processRow(tabId, row) {
  currentRow = row;
  row.slot ??= await receiptSlot(row.key);
  const receipt = (await chrome.storage.session.get(row.slot))[row.slot];
  if (receipt === 'success' || ['created', 'enabled', 'auto_disabled'].includes(receipt?.state)) {
    row.key = '';
    row.creation = creationReceipt(receipt.channelId);
    // A confirmed creation can resume by ID without sending the key again.
    if (!row.creation.channelId) {
      recordActivationFailure(row);
      return { tabId, haltPass: false };
    }
  } else if (!row.creation && (receipt !== undefined || !row.key)) {
    row.key = '';
    setRow(row, 'uncertain', '此前提交的结果待核实。');
    announce(`第 ${row.line} 行结果待核实，先继续其他密钥。`, true);
    return { tabId, haltPass: false };
  }

  if (tabId === undefined) {
    announce(`正在为第 ${row.line} 行准备渠道页面…`);
    try {
      tabId = await prepareChannelTab(credentials());
      if (!Number.isInteger(tabId) || tabId < 0) throw new Error('渠道页面尚未就绪。');
    } catch (error) {
      const hint = siteHint(error?.message, row.key) || '请检查站点登录状态。';
      if (row.creation) recordActivationFailure(row, hint);
      else markRetryLater(row, 'blocked', hint);
      return { tabId: undefined, haltPass: true };
    }
  }
  if (!row.creation) {
    if (stopRequested) return { tabId, haltPass: false };
    announce(`正在核对该密钥是否已在站点存在…`);
    let existing;
    try {
      existing = await findChannelByKey(tabId, row.key);
    } catch {
      // A failed lookup must not skip the create request.
    }
    if (Number.isSafeInteger(existing?.channelId) && existing.channelId > 0) {
      row.creation = creationReceipt(existing.channelId);
      row.key = '';
      announce(`站点已有渠道 #${existing.channelId}，跳过创建并核对该 ID…`);
    } else {
      await createRow(tabId, row);
      if (row.state === 'rejected' || !row.creation) return { tabId, haltPass: false };
    }
  }
  // From here on, every retry targets the recorded ID, including after an interrupted activation.
  await chrome.storage.session.set({ [row.slot]: row.creation });
  const { channelId } = row.creation;
  if (!channelId) {
    recordActivationFailure(row);
    return { tabId, haltPass: false };
  }
  setRow(row, 'activating', `渠道 #${channelId} 已创建`);
  announce(`正在启用第 ${row.line} 行的渠道 #${channelId}…`);
  let activation;
  try {
    activation = await enableChannel(tabId, channelId);
  } catch {
    // The created receipt remains available for an explicit activation retry.
  }
  if (!['enabled', 'auto_disabled'].includes(activation?.state)) {
    recordActivationFailure(row, siteHint(activation?.message));
    return { tabId, haltPass: false };
  }
  await chrome.storage.session.set({ [row.slot]: showActivation(row, activation) });
  return { tabId, haltPass: false };
}

async function processBatch() {
  let tabId;
  let pass = 0;
  while (!stopRequested) {
    const queue = rows.filter(retryable);
    if (!queue.length) break;
    if (pass > 0) {
      const wait = retryDelayMs(pass);
      const waitHint = wait ? `${Math.round(wait / 1000)} 秒后` : '立即';
      announce(`其余密钥已处理完，${waitHint}重试失败的 ${queue.length} 条…`);
      await waitForRetry(wait);
      if (stopRequested) break;
    }
    pass++;
    for (const row of queue) {
      if (stopRequested) break;
      if (!retryable(row)) continue;
      const result = await processRow(tabId, row);
      tabId = result.tabId;
      if (result.haltPass) break;
    }
  }
  if (!stopRequested) {
    currentRow = undefined;
    tabId = await reviewResults(tabId);
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    announce(rows.some(canReview) ? `本批处理完毕。状态复查于 ${time}。` : '本批处理完毕。', Boolean(counts.unverified));
  }
  return tabId;
}

function stopRemaining() {
  for (const row of rows) {
    if (row.state === 'pending' || row.state === 'blocked') {
      row.key = '';
      setRow(row, 'stopped', '尚未提交');
    } else if (row.state === 'activation_pending') {
      setRow(row, 'created', `渠道 #${row.creation.channelId} 已创建，待启用`);
    }
  }
  announce('本批已结束。各行的处理状态见下方结果。', Boolean(counts.uncertain));
  controls();
}

async function runBatch(continuing) {
  if (running || !settingsReady) return;
  const settings = continuing ? batchSettings : readChannelSettings();
  if (!settings) return;
  running = true;
  stopRequested = false;
  controls();
  try {
    await navigator.locks.request('azopenai.channel-batch', { ifAvailable: true }, async lock => {
      if (!lock) {
        announce('另一扩展页正在提交，请等该批处理完成后再试。', true);
        return;
      }
      if (!continuing) {
        batchSettings = Object.freeze(settings);
        showChannelSettings(batchSettings);
        await rememberChannelSettings(batchSettings);
        readBatch();
      }
      await processBatch();
    });
  } catch {
    const message = '请检查浏览器实例的临时存储和扩展状态。';
    if (currentRow?.state === 'sending' && !currentRow.creation) {
      currentRow.key = '';
      pauseAt(currentRow, 'uncertain', message);
    } else if (currentRow?.creation && currentRow.state !== 'success' && currentRow.state !== 'skipped') {
      pauseActivation(currentRow, message);
    } else if (currentRow?.state === 'pending' || currentRow?.state === 'blocked') {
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
for (const field of [channelName, channelTier]) {
  field.addEventListener('change', () => {
    if (!settingsReady || running || remaining()) return;
    const settings = readChannelSettings();
    if (settings) void rememberChannelSettings(settings);
  });
}
byId('batch-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!remaining() && keysInput.value.trim()) void runBatch(false);
});
resume.addEventListener('click', () => void runBatch(true));
refresh.addEventListener('click', () => {
  if (!remaining() && rows.some(canReview)) void runBatch(true);
});
skip.addEventListener('click', () => {
  const row = retryableRow();
  if (!row || running) return;
  row.key = '';
  if (row.creation) setRow(row, 'created', `渠道 #${row.creation.channelId} 已创建，已跳过启用`);
  else setRow(row, 'skipped', '手动跳过');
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
showPluginVersion();
void restoreChannelSettings();
