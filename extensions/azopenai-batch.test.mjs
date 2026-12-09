import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const chromium = spawnSync('chromium', ['--version']).status === 0;
const keys = ['fixture-created', 'fixture-enabled', 'fixture-auto', 'fixture-auto', 'fixture-success'];
const receipt = key => 'azopenai.receipt.' + createHash('sha256').update(key).digest('hex');
const reason = '站点报告认证或权限问题。';

async function exercisePanel(keys, slots, reason) {
  function storage(seed = {}) {
    const data = { ...seed };
    return {
      async get(key) { return { [key]: data[key] }; },
      async set(values) { Object.assign(data, structuredClone(values)); },
      async remove(key) { delete data[key]; },
    };
  }
  const session = storage({ [slots[0]]: { state: 'created', channelId: 11 }, [slots[1]]: { state: 'enabled', channelId: 12 } });
  window.chrome.storage = { session, local: storage(), onChanged: { addListener() {} } };
  window.chrome.runtime = { getManifest() { return { version: '9.9.9-fixture' }; } };
  window.chrome.tabs = { async get() { return { active: false }; }, async getCurrent() { return { id: 1 }; } };
  // This fixture runs one panel. Make its browser-process callbacks deterministic under --dump-dom.
  Object.defineProperty(navigator, 'locks', { value: { async request(name, options, callback) { return callback({ name }); } } });
  const knownSlots = new Map(keys.map((key, index) => [key, slots[index]]));
  Object.defineProperty(crypto.subtle, 'digest', { value: async (algorithm, data) => {
    const slot = knownSlots.get(new TextDecoder().decode(data));
    if (algorithm !== 'SHA-256' || !slot) throw new Error('Unexpected receipt digest input');
    return Uint8Array.from(slot.split('.').at(-1).match(/../g), byte => parseInt(byte, 16)).buffer;
  } });
  window.calls = [];
  window.readMode = 'initial';
  window.disableReason = reason;
  await import('./panel.js');
  const el = id => document.getElementById(id);
  function waitUntil(check) {
    if (check()) return Promise.resolve();
    return new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (check()) { observer.disconnect(); resolve(); }
      });
      observer.observe(document.body, { subtree: true, attributes: true });
    });
  }
  await waitUntil(() => !el('channel-name').disabled);
  async function clickAndRead(button) {
    const available = !button.disabled && !button.hidden;
    button.click();
    const lockedDuringRun = el('api-keys').disabled;
    await waitUntil(() => !el('api-keys').disabled);
    const rows = [...el('results-list').children];
    return {
      available, lockedDuringRun, states: rows.map(row => row.dataset.state),
      notes: rows.map(row => row.querySelector('.result-note').textContent),
      counts: el('result-counts').textContent, status: el('batch-status').textContent,
      finished: !el('entry').hidden && !el('start-batch').hidden && el('start-batch').disabled &&
        ['continue-batch', 'skip-line', 'end-batch'].every(id => el(id).hidden) && !el('refresh-status').hidden,
      calls: window.calls.splice(0),
    };
  }
  function submit(lines) {
    el('api-keys').value = lines.join('\n');
    el('api-keys').dispatchEvent(new Event('input', { bubbles: true }));
    return clickAndRead(el('start-batch'));
  }
  const refreshInitiallyHidden = el('refresh-status').hidden;
  const version = el('plugin-version').textContent;
  const first = await submit(keys);
  const saved = await Promise.all(slots.map(async slot => (await session.get(slot))[slot]));
  window.readMode = 'later';
  const later = await clickAndRead(el('refresh-status'));
  window.readMode = 'unavailable';
  const unavailable = await clickAndRead(el('refresh-status'));
  const unreadReceipt = (await session.get(slots[0]))[slots[0]];
  // Starting a new batch with the same keys may check their activation, but cannot create them again.
  window.readMode = 'initial';
  const second = await submit([keys[2], keys[4]]);
  return { refreshInitiallyHidden, version, first, later, unavailable, unreadReceipt, second, saved };
}

test('batch rechecks known IDs, records site auto-disable and continues to the next channel', { skip: !chromium }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'ant-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = new URL('./azopenai-channels/', import.meta.url);
  for (const file of ['panel.js', 'settings.js', 'panel.css']) copyFileSync(new URL(file, source), join(dir, file));
  const html = readFileSync(new URL('panel.html', source), 'utf8');
  writeFileSync(join(dir, 'panel.html'), html.replace('src="panel.js"', 'src="fixture.js"').replace('</body>', '<pre id="fixture-output"></pre></body>'));
  writeFileSync(join(dir, 'site.js'), `
    export async function prepareChannelTab() { return 17; }
    export async function findChannelByKey(tabId, key) {
      window.calls.push(['lookup', key]);
      if (key === 'fixture-success') return { state: 'found', channelId: 14 };
      return { state: 'missing' };
    }
    export async function submitChannel(tabId, key) {
      window.calls.push(['create', key]);
      return { state: 'success', channelId: key === 'fixture-auto' ? 13 : 14 };
    }
    export async function enableChannel(tabId, id) {
      window.calls.push(['enable', id]);
      return id === 12 ? { state: 'auto_disabled', message: window.disableReason } : { state: 'enabled' };
    }
    export async function readChannelStatuses(tabId, ids) {
      window.calls.push(['read', ...ids]);
      if (window.readMode === 'unavailable') throw new Error('fixture status unavailable');
      const states = {};
      for (const id of ids) {
        const disabled = id === 12 || id === 13 || (id === 14 && window.readMode === 'later');
        states[id] = disabled ? { state: 'auto_disabled', message: window.disableReason } : { state: 'enabled' };
      }
      return states;
    }
  `);
  writeFileSync(join(dir, 'fixture.js'), `
    const output = document.getElementById('fixture-output');
    try { output.textContent = JSON.stringify(await (${exercisePanel})(${JSON.stringify(keys)}, ${JSON.stringify(keys.map(receipt))}, ${JSON.stringify(reason)})); }
    catch (error) { output.textContent = JSON.stringify({ error: error.message }); }
  `);
  const run = spawnSync('chromium', ['--headless', '--disable-gpu', '--disable-background-networking', '--disable-extensions',
    '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--allow-file-access-from-files', '--virtual-time-budget=120000', '--user-data-dir=' + join(dir, 'profile'),
    '--dump-dom', pathToFileURL(join(dir, 'panel.html')).href], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  const output = run.stdout.match(/<pre id="fixture-output">([^<]+)<\/pre>/);
  assert.ok(output, 'The offline panel fixture did not finish');
  const { error, refreshInitiallyHidden, version, first, later, unavailable, unreadReceipt, second, saved } = JSON.parse(output[1]);
  assert.ifError(error);
  assert.equal(refreshInitiallyHidden, true);
  assert.equal(version, '9.9.9-fixture');
  const fullRead = ['read', 11, 12, 13, 14];
  assert.deepEqual(first.calls, [['enable', 11], ['enable', 12], ['lookup', keys[2]], ['create', keys[2]], ['enable', 13], ['lookup', keys[4]], ['enable', 14], fullRead]);
  assert.deepEqual(first.states, ['success', 'auto_disabled', 'auto_disabled', 'skipped', 'success']);
  assert.ok(first.notes[2].includes('#13') && first.notes[2].includes(reason));
  assert.deepEqual(first.counts.split(' · ').sort(), ['已启用 2', '待创建 0', '站点自动禁用 2', '已跳过 1'].sort());
  assert.deepEqual(saved.map(item => [item.state, item.channelId]), [['enabled', 11], ['auto_disabled', 12], ['auto_disabled', 13], ['auto_disabled', 13], ['enabled', 14]]);
  assert.equal(saved[2].message, reason);
  assert.deepEqual(later.calls, [fullRead]);
  assert.deepEqual(later.states, ['success', 'auto_disabled', 'auto_disabled', 'skipped', 'auto_disabled']);
  assert.deepEqual(later.counts.split(' · ').sort(), ['已启用 1', '待创建 0', '站点自动禁用 3', '已跳过 1'].sort());
  assert.deepEqual(unavailable.calls, [fullRead]);
  assert.deepEqual(unavailable.states, ['unverified', 'unverified', 'unverified', 'skipped', 'unverified']);
  assert.deepEqual(unavailable.counts.split(' · ').sort(), ['已启用 0', '待创建 0', '状态待核实 4', '已跳过 1'].sort());
  assert.equal(unreadReceipt.channelId, 11);
  assert.notEqual(unreadReceipt.state, 'enabled');
  assert.deepEqual(second.calls, [['enable', 13], ['enable', 14], ['read', 13, 14]]);
  assert.deepEqual(second.states, ['auto_disabled', 'success']);
  for (const batch of [first, later, unavailable, second]) {
    assert.ok(batch.available && batch.lockedDuringRun && batch.finished);
    assert.match(batch.status, /处理完毕/);
  }
});

const retryKeys = ['fail-create', 'ok-one', 'fail-enable', 'ok-two'];

async function exerciseRetry(keys, slots) {
  function storage(seed = {}) {
    const data = { ...seed };
    return {
      async get(key) { return { [key]: data[key] }; },
      async set(values) { Object.assign(data, structuredClone(values)); },
      async remove(key) { delete data[key]; },
    };
  }
  window.chrome.storage = { session: storage(), local: storage(), onChanged: { addListener() {} } };
  window.chrome.runtime = { getManifest() { return { version: '9.9.9-fixture' }; } };
  window.chrome.tabs = { async get() { return { active: false }; }, async getCurrent() { return { id: 1 }; } };
  Object.defineProperty(navigator, 'locks', { value: { async request(name, options, callback) { return callback({ name }); } } });
  const knownSlots = new Map(keys.map((key, index) => [key, slots[index]]));
  Object.defineProperty(crypto.subtle, 'digest', { value: async (algorithm, data) => {
    const slot = knownSlots.get(new TextDecoder().decode(data));
    if (algorithm !== 'SHA-256' || !slot) throw new Error('Unexpected receipt digest input');
    return Uint8Array.from(slot.split('.').at(-1).match(/../g), byte => parseInt(byte, 16)).buffer;
  } });
  window.calls = [];
  await import('./panel.js');
  const el = id => document.getElementById(id);
  function waitUntil(check) {
    if (check()) return Promise.resolve();
    return new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (check()) { observer.disconnect(); resolve(); }
      });
      observer.observe(document.body, { subtree: true, attributes: true });
    });
  }
  await waitUntil(() => !el('channel-name').disabled);
  el('api-keys').value = keys.join('\n');
  el('api-keys').dispatchEvent(new Event('input', { bubbles: true }));
  const start = el('start-batch');
  start.click();
  await waitUntil(() => !el('api-keys').disabled);
  const rows = [...el('results-list').children];
  return {
    states: rows.map(row => row.dataset.state),
    notes: rows.map(row => row.querySelector('.result-note').textContent),
    counts: el('result-counts').textContent,
    status: el('batch-status').textContent,
    calls: window.calls.splice(0),
    continueHidden: el('continue-batch').hidden,
    skipHidden: el('skip-line').hidden,
  };
}

test('retries failed keys after the rest of the batch succeeds until every key is added', { skip: !chromium }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'ant-batch-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = new URL('./azopenai-channels/', import.meta.url);
  for (const file of ['panel.js', 'settings.js', 'panel.css']) copyFileSync(new URL(file, source), join(dir, file));
  const html = readFileSync(new URL('panel.html', source), 'utf8');
  writeFileSync(join(dir, 'panel.html'), html.replace('src="panel.js"', 'src="fixture.js"').replace('</body>', '<pre id="fixture-output"></pre></body>'));
  writeFileSync(join(dir, 'site.js'), `
    const ids = { 'fail-create': 21, 'ok-one': 22, 'fail-enable': 23, 'ok-two': 24 };
    const createAttempts = {};
    const enableAttempts = {};
    export async function prepareChannelTab() { return 17; }
    export async function findChannelByKey(tabId, key) {
      window.calls.push(['lookup', key]);
      return { state: 'missing' };
    }
    export async function submitChannel(tabId, key) {
      window.calls.push(['create', key]);
      createAttempts[key] = (createAttempts[key] || 0) + 1;
      if (key === 'fail-create' && createAttempts[key] < 3) {
        return { state: 'blocked', message: '站点限制了本次提交' };
      }
      return { state: 'success', channelId: ids[key] };
    }
    export async function enableChannel(tabId, id) {
      window.calls.push(['enable', id]);
      enableAttempts[id] = (enableAttempts[id] || 0) + 1;
      if (id === 23 && enableAttempts[id] < 2) return { state: 'activation_pending', message: '启用未完成' };
      return { state: 'enabled' };
    }
    export async function readChannelStatuses(tabId, channelIds) {
      window.calls.push(['read', ...channelIds]);
      return Object.fromEntries(channelIds.map(id => [id, { state: 'enabled' }]));
    }
  `);
  writeFileSync(join(dir, 'fixture.js'), `
    const output = document.getElementById('fixture-output');
    try { output.textContent = JSON.stringify(await (${exerciseRetry})(${JSON.stringify(retryKeys)}, ${JSON.stringify(retryKeys.map(receipt))})); }
    catch (error) { output.textContent = JSON.stringify({ error: error.message }); }
  `);
  const run = spawnSync('chromium', ['--headless', '--disable-gpu', '--disable-background-networking', '--disable-extensions',
    '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--allow-file-access-from-files', '--virtual-time-budget=120000', '--user-data-dir=' + join(dir, 'profile'),
    '--dump-dom', pathToFileURL(join(dir, 'panel.html')).href], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  const output = run.stdout.match(/<pre id="fixture-output">([^<]+)<\/pre>/);
  assert.ok(output, 'The offline retry fixture did not finish');
  const result = JSON.parse(output[1]);
  assert.ifError(result.error);
  assert.deepEqual(result.calls, [
    ['lookup', 'fail-create'], ['create', 'fail-create'],
    ['lookup', 'ok-one'], ['create', 'ok-one'], ['enable', 22],
    ['lookup', 'fail-enable'], ['create', 'fail-enable'], ['enable', 23],
    ['lookup', 'ok-two'], ['create', 'ok-two'], ['enable', 24],
    ['lookup', 'fail-create'], ['create', 'fail-create'], ['enable', 23],
    ['lookup', 'fail-create'], ['create', 'fail-create'], ['enable', 21],
    ['read', 21, 22, 23, 24],
  ]);
  assert.deepEqual(result.states, ['success', 'success', 'success', 'success']);
  assert.deepEqual(result.counts.split(' · ').sort(), ['已启用 4', '待创建 0'].sort());
  assert.match(result.status, /处理完毕/);
  assert.equal(result.continueHidden, true);
  assert.equal(result.skipHidden, true);
});
