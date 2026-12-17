import {batchStorageKey, defaultTargetCount, normalizeBatch, readBatch} from './batch.js';

const storage = chrome.storage.local;
const ui = Object.fromEntries(
  ['current', 'controls', 'quantity', 'start', 'resume', 'finish', 'show-platform', 'status', 'results', 'key-label', 'keys',
    'copy', 'download', 'notice', 'open-history', 'history', 'back-current', 'history-batch', 'history-search',
    'history-count', 'history-list', 'history-copy', 'history-notice', 'copy-fallback']
    .map(id => [id, document.getElementById(id)]),
);
ui.quantity.max = String(Number.MAX_SAFE_INTEGER);

let batch;
let busy = false;
let commandError = '';
let selectedBatchId = '';
let matches = [];

function batchLabel(saved, index) {
  if (saved.id === 'legacy-history') return '旧版历史汇总';
  if (saved.id === 'legacy-latest') return '旧版最近一批';
  const time = saved.createdAt ? new Date(saved.createdAt).toLocaleString('zh-CN', {hour12: false}) : '';
  return [`第 ${index + 1} 批`, time].filter(Boolean).join(' · ');
}

function renderHistory() {
  const saved = batch.batches;
  const selected = saved.find(entry => entry.id === selectedBatchId) || saved.at(-1);
  selectedBatchId = selected?.id || '';
  const fragment = ui['history-search'].value.trim();
  const select = ui['history-batch'];
  select.replaceChildren(...saved.map((entry, index) =>
    new Option(`${batchLabel(entry, index)} · ${entry.keys.length} 个`, entry.id)).reverse());
  select.value = selectedBatchId;
  select.disabled = !saved.length || !!fragment;
  ui['history-search'].disabled = !saved.length;

  matches = [];
  const items = document.createDocumentFragment();
  const focusToken = document.activeElement?.closest('#history-list .copy-key')?.dataset.entry;
  let restoreFocus;
  for (let index = saved.length - 1; index >= 0; index--) {
    const entry = saved[index];
    if (!fragment && entry !== selected) continue;
    const label = batchLabel(entry, index);
    entry.keys.forEach((key, keyIndex) => {
      if (fragment && !key.includes(fragment)) return;
      matches.push(key);
      const item = document.createElement('li');
      const code = document.createElement('code');
      code.dir = 'ltr';
      code.textContent = key.length > 20 ? `${key.slice(0, 10)}…${key.slice(-6)}` : key;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'copy-key';
      copy.textContent = '复制';
      copy.setAttribute('aria-label', `复制${label}中的第 ${keyIndex + 1} 个 Key`);
      copy.dataset.entry = `${entry.id}:${keyIndex}`;
      if (copy.dataset.entry === focusToken) restoreFocus = copy;
      copy.addEventListener('click', () => void copyText(key, ui['history-notice'], '已复制此 Key。'));
      item.append(code, copy);
      if (fragment) {
        const source = document.createElement('small');
        source.textContent = label;
        item.append(source);
      }
      items.append(item);
    });
  }
  ui['history-list'].replaceChildren(items);
  if (restoreFocus) restoreFocus.focus({preventScroll: true});
  ui['history-count'].textContent = !saved.length ? '尚无历史批次。'
    : fragment ? `全部 ${saved.length} 个批次中匹配到 ${matches.length} 个 Key。`
    : `所选批次已保存 ${matches.length} 个 Key。`;
  ui['history-copy'].textContent = fragment ? '复制搜索结果' : '复制所选批次';
  ui['history-copy'].disabled = matches.length === 0;
}

function render() {
  if (!batch) return;
  const latest = batch.batches.at(-1);
  const count = latest?.keys.length || 0;
  const status = !latest ? '尚未创建 Key。' : latest.targetCount === null
    ? `${batchLabel(latest, batch.batches.length - 1)}已保存 ${count} 个 Key。`
    : `本批已保存 ${count}/${latest.targetCount} 个 Key。`;
  const progress = batch.error || (batch.active ? '正在后台创建…' : '');
  const retry = batch.active && batch.retryAt ? '稍后自动继续。' : '';
  ui.status.textContent = [status, commandError || progress, retry].filter(Boolean).join(' ');
  ui.status.dataset.tone = commandError || batch.paused ? 'error' : '';
  if (batch.active && latest) ui.quantity.value = latest.targetCount;
  ui.quantity.disabled = ui.start.disabled = busy || batch.active;
  ui.start.hidden = batch.active;
  ui.resume.hidden = !batch.active || !batch.paused;
  ui.finish.hidden = !batch.active;
  ui['show-platform'].hidden = !batch.active || batch.tabId === null;
  ui.resume.disabled = ui.finish.disabled = busy;
  ui.results.hidden = count === 0;
  ui['key-label'].textContent = latest?.id === 'legacy-history' ? '旧版历史汇总' : batch.active ? '当前批次的 Key' : '最近一批的 Key';
  const value = latest?.keys.join('\n') || '';
  if (ui.keys.value !== value) ui.keys.value = value;
  ui.copy.disabled = ui.download.disabled = !count;
  ui['open-history'].disabled = false;
  if (!ui.history.hidden) renderHistory();
}

async function operate(message) {
  if (busy) return;
  busy = true;
  commandError = '';
  ui.notice.textContent = '';
  render();
  try {
    const response = await chrome.runtime.sendMessage(message);
    commandError = response?.error || '';
    batch = await readBatch();
  } catch {
    commandError = '暂时无法操作当前批次，请重试。';
  } finally {
    busy = false;
    render();
  }
}

ui.controls.addEventListener('submit', event => {
  event.preventDefault();
  void operate({batchAction: 'start', targetCount: ui.quantity.valueAsNumber});
});
ui.resume.addEventListener('click', () => operate({batchAction: 'resume'}));
ui.finish.addEventListener('click', () => operate({batchAction: 'finish'}));
ui['show-platform'].addEventListener('click', async event => {
  if (!event.isTrusted) return;
  const shown = await chrome.runtime.sendMessage({batchAction: 'show'}).catch(() => false);
  if (!shown) {
    commandError = '请在标签栏核对本批的 OpenAI 标签页。';
    render();
  }
});

async function copyText(value, notice, success) {
  if (!value) return;
  if (notice === ui['history-notice']) clearHistoryNotice();
  try {
    await navigator.clipboard.writeText(value);
    notice.textContent = success;
  } catch {
    const area = notice === ui.notice ? ui.keys : ui['copy-fallback'];
    if (area !== ui.keys) {
      area.hidden = false;
      area.value = value;
    }
    area.focus();
    area.select();
    notice.textContent = '请使用系统快捷键复制选中的 Key。';
  }
}

function clearHistoryNotice() {
  ui['history-notice'].textContent = '';
  ui['copy-fallback'].hidden = true;
  ui['copy-fallback'].value = '';
}

ui['open-history'].addEventListener('click', () => {
  ui.current.hidden = true;
  ui.history.hidden = false;
  renderHistory();
  ui['back-current'].focus();
});
ui['back-current'].addEventListener('click', () => {
  clearHistoryNotice();
  ui.history.hidden = true;
  ui.current.hidden = false;
  ui['open-history'].focus();
});
ui['history-batch'].addEventListener('change', () => {
  selectedBatchId = ui['history-batch'].value;
  clearHistoryNotice();
  renderHistory();
});
ui['history-search'].addEventListener('input', () => {
  clearHistoryNotice();
  renderHistory();
});
ui['history-copy'].addEventListener('click', () =>
  void copyText(matches.join('\n'), ui['history-notice'], `已复制 ${matches.length} 个 Key。`));
ui.copy.addEventListener('click', () =>
  void copyText(ui.keys.value, ui.notice, `已复制本批 ${batch.batches.at(-1).keys.length} 个 Key。`));

ui.download.addEventListener('click', () => {
  const file = new Blob([ui.keys.value, '\n'], {type: 'text/plain;charset=utf-8'});
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `openai-api-keys-${batch.batches.at(-1).id}.txt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});

try {
  let receivedUpdate = false;
  storage.onChanged.addListener(changes => {
    if (!changes[batchStorageKey]) return;
    receivedUpdate = true;
    batch = normalizeBatch(changes[batchStorageKey].newValue);
    render();
  });
  const initial = await readBatch();
  if (!receivedUpdate) batch = initial;
  ui.quantity.value = batch.batches.at(-1)?.targetCount ?? defaultTargetCount;
  render();
} catch {
  ui.status.textContent = '无法打开实例的本地扩展存储。';
  ui.status.dataset.tone = 'error';
}
