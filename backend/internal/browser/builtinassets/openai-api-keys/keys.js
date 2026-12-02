import {batchSize, batchStorageKey, readBatch} from './batch.js';

const storage = chrome.storage.local;
const ui = Object.fromEntries(
  ['start', 'resume', 'finish', 'status', 'results', 'keys', 'copy', 'download', 'notice']
    .map(id => [id, document.getElementById(id)]),
);

let batch;
let busy = false;
let commandError = '';

function render() {
  if (!batch) return;
  const count = batch.keys.length - batch.offset;
  const status = count || batch.active ? `本批已保存 ${count}/${batchSize} 个 Key。` : '尚未创建 Key。';
  const progress = batch.error || (batch.active ? '正在处理…' : '');
  const retry = batch.active && batch.retryAt ? '稍后自动继续。' : '';
  ui.status.textContent = [status, commandError || progress, retry].filter(Boolean).join(' ');
  ui.status.dataset.tone = commandError || batch.paused ? 'error' : '';
  ui.start.hidden = batch.active;
  ui.resume.hidden = !batch.active || !batch.paused;
  ui.finish.hidden = !batch.active;
  ui.start.disabled = ui.resume.disabled = ui.finish.disabled = busy;
  ui.results.hidden = batch.keys.length === 0;
  ui.keys.value = batch.keys.join('\n');
  ui.copy.disabled = ui.download.disabled = batch.keys.length === 0;
}

async function operate(batchAction) {
  if (busy) return;
  busy = true;
  commandError = '';
  ui.notice.textContent = '';
  render();
  try {
    const response = await chrome.runtime.sendMessage({batchAction});
    commandError = response?.error || '';
    batch = await readBatch();
  } catch {
    commandError = '暂时无法操作当前批次，请重试。';
  } finally {
    busy = false;
    render();
  }
}

ui.start.addEventListener('click', () => operate('start'));
ui.resume.addEventListener('click', () => operate('resume'));
ui.finish.addEventListener('click', () => operate('finish'));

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
  storage.onChanged.addListener(changes => {
    if (!changes[batchStorageKey]?.newValue) return;
    batch = changes[batchStorageKey].newValue;
    render();
  });
  batch = await readBatch();
  render();
} catch {
  ui.status.textContent = '无法打开实例的本地扩展存储。';
  ui.status.dataset.tone = 'error';
}
