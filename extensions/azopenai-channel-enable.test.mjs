import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enableChannel } from './azopenai-channels/enable.js';

const pageUrl = 'https://llm.azopenai.com/console/third-party-channel';
const chromium = spawnSync('chromium', ['--version'], { encoding: 'utf8' }).status === 0;

test('rejects missing IDs and other routes before injecting', async t => {
  let reads = 0;
  globalThis.chrome = { tabs: { async get() { reads++; return { url: pageUrl + '-log' }; } } };
  t.after(() => { delete globalThis.chrome; });
  for (const id of [null, '', '-1', '4.2', 0, '7"]', '999999999999999999999']) {
    assert.equal((await enableChannel(5, id)).state, 'activation_pending');
  }
  assert.equal(reads, 0);
  assert.equal((await enableChannel(5, 42)).state, 'activation_pending');
  assert.equal(reads, 1);
});

// This script only executes in the offline HTML fixture. The imported DOM
// function sees the intended route while Chromium stays on a data URL.
async function runFixture(functionSource, pageUrl) {
  const location = new URL(pageUrl);
  const enable = eval('(' + functionSource + ')');
  const body = document.querySelector('tbody');
  const input = document.querySelector('input');
  const search = document.querySelector('form button');
  const stored = new Map([[41, false], [42, false], [43, true], [44, false]]);
  const clicks = [];
  const queries = [];
  let discardUpdate = false;

  function show(ids) {
    body.replaceChildren();
    for (const id of ids) {
      const row = body.insertRow();
      row.dataset.rowKey = String(id);
      row.insertCell().textContent = '1';
      row.insertCell().textContent = String(id);
      const status = row.insertCell();
      status.textContent = stored.get(id) ? '已启用' : '已禁用';
      const action = document.createElement('button');
      action.textContent = stored.get(id) ? '禁用' : '启用';
      action.disabled = id === 44;
      row.insertCell().append(action);
      action.onclick = () => {
        clicks.push(id);
        if (!discardUpdate) stored.set(id, true);
        status.textContent = '已启用';
        action.textContent = '禁用';
      };
    }
  }

  input.value = 'original';
  show([41]);
  search.onclick = () => {
    queries.push(input.value);
    search.classList.add('semi-button-loading');
    setTimeout(() => {
      show(stored.has(Number(input.value)) ? [41, Number(input.value)] : [41]);
      search.classList.remove('semi-button-loading');
    }, 24);
  };

  const activated = await enable('42');
  const restored = input.value;
  const lookups = queries.slice();
  show([43]);
  const alreadyEnabled = await enable('43');
  show([44]);
  const locked = await enable('44');
  show([42, 42]);
  const ambiguous = await enable('42');
  stored.set(42, false);
  show([42]);
  discardUpdate = true;
  const unconfirmed = await enable('42');
  document.querySelector('output').textContent = JSON.stringify({
    activated, restored, lookups, alreadyEnabled, locked, ambiguous, unconfirmed, clicks,
  });
}

test('enables the exact ID once, re-queries persisted status and respects locks', { skip: !chromium }, async t => {
  let functionSource;
  globalThis.chrome = {
    tabs: { get: async () => ({ url: pageUrl }) },
    scripting: { executeScript: async ({ target, func, args }) => {
      assert.deepEqual(target, { tabId: 5, frameIds: [0] });
      assert.deepEqual(args, ['42']);
      functionSource = func.toString();
      return [{ result: { state: 'activation_pending' } }];
    } },
  };
  t.after(() => { delete globalThis.chrome; });
  await enableChannel(5, 42);
  const page = `<meta charset="utf-8"><div class="console-channel-workspace">
    <form><input id="searchKeyword"><button type="button">查询</button></form><table>
    <thead><tr><th>名称</th><th>ID</th><th>状态</th><th>操作</th></tr></thead><tbody></tbody>
    </table></div><output></output>
    <script>(${runFixture})(${JSON.stringify(functionSource)}, ${JSON.stringify(pageUrl)})</script>`;
  const profile = mkdtempSync(join(tmpdir(), 'ant-enable-fixture-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const run = spawnSync('chromium', ['--headless', '--disable-gpu', '--disable-background-networking',
    '--disable-extensions', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--virtual-time-budget=60000', '--user-data-dir=' + profile,
    '--dump-dom', 'data:text/html;base64,' + Buffer.from(page).toString('base64')], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  const match = run.stdout.match(/<output>([^<]+)<\/output>/);
  assert.ok(match, 'The Chromium fixture did not finish');
  const result = JSON.parse(match[1]);
  assert.equal(result.activated.state, 'enabled');
  assert.equal(result.alreadyEnabled.state, 'enabled');
  assert.equal(result.locked.state, 'activation_pending');
  assert.equal(result.ambiguous.state, 'activation_pending');
  assert.equal(result.unconfirmed.state, 'activation_pending');
  assert.deepEqual(result.clicks, [42, 42]);
  assert.deepEqual(result.lookups, ['42', '42', 'original']);
  assert.equal(result.restored, 'original');
});
