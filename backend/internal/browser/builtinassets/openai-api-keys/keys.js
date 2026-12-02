import {platformStep} from './platform.js';

const total = 50;
const storageName = 'openaiApiKeys';
const platformURL = new URL('https://platform.openai.com/api-keys');
const storage = chrome.storage.local;
const ui = Object.fromEntries(
  ['start', 'resume', 'finish', 'status', 'results', 'keys', 'copy', 'download', 'notice']
    .map(id => [id, document.getElementById(id)]),
);

const empty = {keys: [], offset: 0, active: false, pending: null, tabId: null, error: ''};
let batch = empty;
let busy = false;
let transientError = '';

class BatchError extends Error {}

function render() {
  const count = batch.keys.length - batch.offset;
  const error = transientError || batch.error;
  const status = count || batch.active ? `本批已保存 ${count}/${total} 个 Key。` : '尚未创建 Key。';
  ui.status.textContent = [status, busy ? '正在处理…' : error].filter(Boolean).join(' ');
  ui.status.dataset.tone = error && !busy ? 'error' : '';
  ui.start.hidden = batch.active;
  ui.start.disabled = busy;
  ui.resume.hidden = ui.finish.hidden = busy || !batch.active;
  ui.results.hidden = batch.keys.length === 0;
  ui.keys.value = batch.keys.join('\n');
  ui.copy.disabled = ui.download.disabled = batch.keys.length === 0;
}

async function readBatch() {
  const values = await storage.get(storageName);
  return {...empty, ...values[storageName]};
}

async function updateBatch(changes) {
  const next = {...batch, ...changes};
  try {
    await storage.set({[storageName]: next});
  } catch {
    throw new BatchError('写入本地存储失败。若 OpenAI 页面仍显示 Key，请保留该弹窗后重试。');
  }
  batch = next;
  render();
}

async function pageStep(step, value = null) {
  let result;
  try {
    [{result}] = await chrome.scripting.executeScript({
      target: {tabId: batch.tabId},
      func: platformStep,
      args: [step, value],
    });
  } catch {
    throw new BatchError('API Keys 页面已离开或关闭。请检查原标签页。');
  }
  if (!result) throw new BatchError('未读到 OpenAI 页面的操作结果。');
  if (result.error) {
    if (result.beforeSubmit) await updateBatch({pending: null});
    throw new BatchError(result.error);
  }
  return result;
}

function isPlatformPage(tab) {
  const url = tab.url && new URL(tab.url);
  return url && url.origin === platformURL.origin && /^\/api-keys\/?$/.test(url.pathname);
}

async function openPlatform() {
  let tab = batch.tabId === null ? null : await chrome.tabs.get(batch.tabId).catch(() => null);
  if (!tab) {
    if (batch.pending) throw new BatchError('原提交标签页已关闭，请在 OpenAI 页面确认本次提交结果。');
    tab = await chrome.tabs.create({url: platformURL.href});
    await updateBatch({tabId: tab.id});
  } else {
    await chrome.tabs.update(tab.id, {active: true});
  }

  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    tab = await chrome.tabs.get(tab.id).catch(() => null);
    if (!tab) throw new BatchError('API Keys 标签页已关闭。');
    if (tab.status === 'complete' && isPlatformPage(tab)) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new BatchError('请在 API Keys 标签页登录，打开 API Keys 页面后点击「继续创建」。');
}

async function createKeys(startNew) {
  if (startNew) {
    if (batch.active) throw new BatchError('请先继续或结束已有批次。');
    await updateBatch({active: true, offset: batch.keys.length, pending: null, tabId: null, error: ''});
  } else if (!batch.active) {
    return;
  }
  await updateBatch({error: ''});
  await openPlatform();
  if (!batch.pending && batch.keys.length > batch.offset) await pageStep('close', batch.keys.at(-1));

  while (batch.keys.length - batch.offset < total) {
    const resuming = batch.pending !== null;
    if (!resuming) {
      await pageStep('prepare');
      await updateBatch({pending: crypto.randomUUID()});
    }
    const {key} = await pageStep(resuming ? 'read' : 'submit', batch.pending);
    if (!key || batch.keys.includes(key)) throw new BatchError('未获得新的 Key，请检查 OpenAI 页面。');
    await updateBatch({keys: [...batch.keys, key], pending: null});
    await pageStep('close', key);
  }
  await updateBatch({active: false, tabId: null});
}

async function operate(work, reopenResults = false) {
  if (busy) return;
  busy = true;
  transientError = '';
  ui.notice.textContent = '';
  render();
  const thisTab = reopenResults ? await chrome.tabs.getCurrent().catch(() => null) : null;
  try {
    await navigator.locks.request(storageName, {ifAvailable: true}, async lock => {
      if (!lock) throw new BatchError('另一插件标签页正在处理，请在该标签页查看进度。');
      batch = await readBatch();
      try {
        await work();
      } catch (error) {
        const message = error instanceof BatchError ? error.message : '操作失败，请检查插件和 API Keys 页面。';
        transientError = message;
        await updateBatch({error: message});
      }
    });
  } catch (error) {
    transientError ||= error instanceof BatchError ? error.message : '无法读写实例的本地存储。';
  } finally {
    busy = false;
    render();
    if (thisTab) await chrome.tabs.update(thisTab.id, {active: true}).catch(() => {});
  }
}

ui.start.addEventListener('click', () => operate(() => createKeys(true), true));
ui.resume.addEventListener('click', () => operate(() => createKeys(false), true));
ui.finish.addEventListener('click', () => operate(
  () => updateBatch({active: false, pending: null, tabId: null, error: ''}),
));

ui.copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(ui.keys.value);
    ui.notice.textContent = '已复制全部 Key。';
  } catch {
    ui.keys.select();
    ui.notice.textContent = '请使用系统快捷键复制选中的 Key。';
  }
});

ui.download.addEventListener('click', () => {
  const file = new Blob([ui.keys.value, '\n'], {type: 'text/plain;charset=utf-8'});
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'openai-api-keys.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});

try {
  await storage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
  batch = await readBatch();
  storage.onChanged.addListener(changes => {
    if (busy || !changes[storageName]) return;
    batch = {...empty, ...changes[storageName].newValue};
    render();
  });
  render();
} catch {
  ui.status.textContent = '无法打开实例的本地扩展存储。';
  ui.status.dataset.tone = 'error';
}
