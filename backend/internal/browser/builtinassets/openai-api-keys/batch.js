import {platformStep} from './platform.js';

export const batchStorageKey = 'openaiApiKeys';
export const defaultTargetCount = 50;

const platformURL = new URL('https://platform.openai.com/api-keys');
const alarmName = 'openaiApiKeysRetry';
const ownedTabKey = 'openaiApiKeysTab';
const sourceWindowKey = 'openaiApiKeysWindow';
const storage = chrome.storage.local;
const ready = {paused: false, retryAt: 0, retryCount: 0, reload: false, error: ''};
const stopped = {...ready, active: false, pending: null, tabId: null};

let queue = Promise.resolve();
let draining = false;
let wakeRequested = false;
let retryTimer;
let trustedStorage = false;

class BatchError extends Error {
  constructor(message, {retry, beforeSubmit, reload} = {}) {
    super(message);
    this.retry = retry;
    this.beforeSubmit = beforeSubmit;
    this.reload = reload;
  }
}

function isValidTargetCount(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function normalizeBatch(raw) {
  const {batches, keys = [], offset = 0, targetCount, ...execution} = raw ?? {};
  if (Array.isArray(batches)) return {...stopped, ...execution, batches};

  // Earlier versions recorded only the start of the latest batch.
  const boundary = Number.isSafeInteger(offset) ? Math.max(0, Math.min(offset, keys.length)) : 0;
  const records = [];
  if (boundary > 0) {
    records.push({id: 'legacy-history', createdAt: null, targetCount: null, keys: keys.slice(0, boundary)});
  }
  const hasTarget = isValidTargetCount(targetCount);
  if (keys.length || execution.active || execution.pending || hasTarget) {
    records.push({
      id: 'legacy-latest', createdAt: null,
      targetCount: hasTarget ? targetCount : defaultTargetCount,
      keys: keys.slice(boundary),
    });
  }
  return {...stopped, ...execution, batches: records};
}

export async function readBatch({migrate = false} = {}) {
  const raw = (await storage.get(batchStorageKey))[batchStorageKey];
  const batch = normalizeBatch(raw);
  // The worker serializes migration with other writes. Opening a results page is read-only.
  if (migrate && raw && !Array.isArray(raw.batches)) {
    await storage.set({[batchStorageKey]: batch});
  }
  return batch;
}

export function isPlatformPage(tab) {
  const url = tab.url && new URL(tab.url);
  return url && url.origin === platformURL.origin && /^\/api-keys\/?$/.test(url.pathname);
}

function serialize(work) {
  const task = queue.then(work);
  queue = task.catch(() => {});
  return task;
}

async function restrictStorage() {
  if (trustedStorage) return;
  try {
    await storage.setAccessLevel?.({accessLevel: 'TRUSTED_CONTEXTS'});
  } catch (error) {
    // Older Chromium only supported setting an access level for session storage.
    if (error.message !== 'This StorageArea is not available for setting access level') throw error;
  }
  trustedStorage = true;
}

async function ensureAlarm() {
  if (!(await chrome.alarms.get(alarmName))) {
    await chrome.alarms.create(alarmName, {periodInMinutes: 1});
    if (!(await chrome.alarms.get(alarmName))) throw new Error('Batch wakeup alarm unavailable');
  }
}

function setRetryTimer(when = 0) {
  clearTimeout(retryTimer);
  // The alarm also wakes a suspended worker. Use a timer for shorter waits
  // because Chromium can deliver alarms on a coarser schedule.
  const delay = when - Date.now();
  if (when && delay < 25000) retryTimer = setTimeout(wakeBatch, Math.max(0, delay));
}

export function onBatchAlarm(alarm) {
  if (alarm.name === alarmName) wakeBatch();
}

async function saveBatch(batch, changes) {
  const next = {...batch, ...changes};
  await storage.set({[batchStorageKey]: next});
  return next;
}

export function command(action, tab, targetCount = defaultTargetCount) {
  return serialize(async () => {
    try {
      await restrictStorage();
      const batch = await readBatch();
      if (action === 'start') {
        if (batch.active) return {error: '已有批次正在处理。'};
        if (!isValidTargetCount(targetCount)) return {error: '请输入有效的正整数作为创建数量。'};
      } else if (!batch.active) {
        return {};
      }
      if (action === 'finish') {
        await saveBatch(batch, stopped);
      } else {
        // Arm recovery before persisting a new active batch.
        await ensureAlarm();
        // Window IDs survive worker suspension within the same browser session.
        await chrome.storage.session.set({[sourceWindowKey]: tab?.windowId ?? -1});
        if (action === 'start') {
          const record = {id: crypto.randomUUID(), createdAt: Date.now(), targetCount, keys: []};
          await saveBatch(batch, {...stopped, active: true, batches: [...batch.batches, record]});
        } else if (batch.paused) {
          await saveBatch(batch, ready);
        }
      }
      wakeBatch();
      return {};
    } catch {
      return {error: '无法读写实例的本地存储，请重试。'};
    }
  });
}

export function wakeBatch() {
  wakeRequested = true;
  if (draining) return;
  draining = true;
  void drain();
}

async function drain() {
  try {
    while (wakeRequested) {
      wakeRequested = false;
      if (await serialize(advance)) wakeRequested = true;
    }
  } catch {
    // A storage or worker API failure can prevent saving the retry state. The
    // last saved submission marker remains the source of truth on the next run.
    setRetryTimer(Date.now() + 5000);
  } finally {
    draining = false;
  }
}

async function existingPlatform(batch) {
  if (batch.tabId === null) return null;
  const session = await chrome.storage.session.get(ownedTabKey);
  // Previous browser sessions can reuse numeric tab IDs. An unresolved
  // submission may only be inspected and still has to match its page marker.
  if (!batch.pending && session[ownedTabKey] !== batch.tabId) return null;
  const tab = await chrome.tabs.get(batch.tabId).catch(() => null);
  return tab?.discarded ? null : tab;
}

export async function showPlatform(sourceTab) {
  const batch = await readBatch();
  if (!batch.active || batch.tabId === null || sourceTab?.incognito !== false) return false;
  const session = await chrome.storage.session.get(ownedTabKey);
  if (session[ownedTabKey] !== batch.tabId) return false;
  const tab = await existingPlatform(batch);
  if (!tab || tab.windowId !== sourceTab.windowId || tab.incognito !== false) return false;
  const address = tab.pendingUrl || tab.url;
  if (!address?.startsWith(platformURL.origin + '/')) return false;
  await chrome.tabs.update(tab.id, {active: true});
  return true;
}

async function openPlatform(batch, update) {
  let tab = await existingPlatform(batch);
  if (!tab && batch.pending) {
    throw new BatchError('原提交标签页已关闭，需在 OpenAI 页面确认该次提交。');
  }
  if (!tab) {
    const {[sourceWindowKey]: sourceWindowId} = await chrome.storage.session.get(sourceWindowKey);
    const windows = (await chrome.windows.getAll({windowTypes: ['normal']})).filter(window => !window.incognito);
    const window = windows.find(item => item.id === sourceWindowId) || windows[0];
    if (!window) throw new BatchError('没有可用的浏览器窗口。请从实例打开 API Keys 面板后继续批次。');
    tab = await chrome.tabs.create({windowId: window.id, url: platformURL.href, active: false});
    await chrome.storage.session.set({[ownedTabKey]: tab.id});
    await update({tabId: tab.id, reload: false});
  } else if (batch.reload && !batch.pending && isPlatformPage(tab)) {
    if (tab.active) throw new BatchError('等待 API Keys 标签页回到后台再重试。', {retry: 'safe'});
    await chrome.tabs.reload(tab.id);
    await update({reload: false});
  }
  const deadline = performance.now() + 12000;
  while (performance.now() < deadline) {
    tab = await chrome.tabs.get(tab.id).catch(() => null);
    if (!tab || tab.status === 'complete') break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!tab) {
    if (batch.pending) throw new BatchError('原提交标签页已关闭，需在 OpenAI 页面确认该次提交。');
    throw new BatchError('API Keys 标签页已关闭。', {retry: 'safe'});
  }
  if (tab.status === 'complete' && isPlatformPage(tab)) return tab;
  if (batch.pending && tab.status === 'complete') {
    throw new BatchError('原提交页面已离开，需在 OpenAI 页面确认该次提交。');
  }
  if (tab.status === 'complete') {
    throw new BatchError('请切换到本批的 OpenAI 标签页，登录后回到 API Keys 页面。', {retry: 'safe'});
  }
  throw new BatchError('API Keys 页面仍在加载。', {retry: batch.pending ? 'read' : 'safe'});
}

async function pageStep(tab, step, value, documentId) {
  let response;
  try {
    const target = {tabId: tab.id};
    if (documentId) target.documentIds = [documentId];
    [response] = await chrome.scripting.executeScript({target, func: platformStep, args: [step, value]});
  } catch {
    const submitted = step === 'read' || step === 'submit';
    throw new BatchError('暂时无法读取 API Keys 页面。', {retry: submitted ? 'read' : 'safe', reload: !submitted});
  }
  if (!response?.result) {
    throw new BatchError('暂时未读到页面操作结果。', {retry: step === 'submit' || step === 'read' ? 'read' : 'safe'});
  }
  if (response.result.error) throw new BatchError(response.result.error, response.result);
  return {...response.result, documentId: response.documentId};
}

async function completeBatch(batch, update) {
  const tab = await existingPlatform(batch);
  if (tab && isPlatformPage(tab)) {
    // The final key is already on disk. Closing its dialog is best effort.
    await pageStep(tab, 'close', batch.batches.at(-1).keys.at(-1)).catch(() => {});
  }
  await update(stopped);
}

async function advance() {
  await restrictStorage();
  let batch = await readBatch({migrate: true});
  if (!batch.active || batch.paused) {
    setRetryTimer();
    await chrome.alarms.clear(alarmName);
    return false;
  }
  await ensureAlarm();
  if (batch.retryAt > Date.now()) {
    setRetryTimer(batch.retryAt);
    return false;
  }
  setRetryTimer();

  async function update(changes) {
    batch = await saveBatch(batch, changes);
  }

  try {
    const current = batch.batches.at(-1);
    if (current.keys.length >= current.targetCount) {
      await completeBatch(batch, update);
      await chrome.alarms.clear(alarmName);
      return false;
    }
    if (batch.retryAt || batch.error) await update({retryAt: 0, error: ''});
    const tab = await openPlatform(batch, update);
    let key;
    if (batch.pending) {
      ({key} = await pageStep(tab, 'read', batch.pending));
    } else {
      if (current.keys.length) await pageStep(tab, 'close', current.keys.at(-1));
      const pending = crypto.randomUUID();
      const {documentId} = await pageStep(tab, 'prepare', pending);
      await update({pending});
      ({key} = await pageStep(tab, 'submit', pending, documentId));
    }
    if (!key || batch.batches.some(record => record.keys.includes(key))) {
      throw new BatchError('未获得新的 Key，请检查 OpenAI 页面。');
    }
    await chrome.storage.session.set({[ownedTabKey]: tab.id});
    const updated = {...current, keys: [...current.keys, key]};
    await update({...ready, batches: [...batch.batches.slice(0, -1), updated], pending: null});
    return true;
  } catch (error) {
    // Refresh before recording failure in case an earlier write already landed.
    batch = await readBatch();
    if (!batch.active) return false;
    const problem = error instanceof BatchError ? error : new BatchError(
      '本地存储或浏览器暂时不可用。请保留显示 Key 的页面。', {retry: batch.pending ? 'read' : 'safe'},
    );
    const retryCount = batch.retryCount + 1;
    const delay = Math.min(300000, 5000 * (2 ** Math.min(batch.retryCount, 6)));
    const retryAt = problem.retry ? Date.now() + delay : 0;
    await update({
      pending: problem.beforeSubmit || problem.retry === 'safe' ? null : batch.pending,
      paused: !problem.retry, retryAt, retryCount,
      reload: batch.reload || Boolean(problem.reload), error: problem.message,
    });
    if (retryAt) setRetryTimer(retryAt);
    else await chrome.alarms.clear(alarmName);
    return false;
  }
}
