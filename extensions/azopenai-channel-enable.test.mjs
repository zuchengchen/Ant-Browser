import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enableChannel, findChannelByKey, readChannelStatuses } from './azopenai-channels/enable.js';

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
  assert.equal((await findChannelByKey(5, '')).state, 'missing');
  assert.equal((await findChannelByKey(5, 'sk fixture')).state, 'missing');
  assert.equal(reads, 1);
  assert.deepEqual(await readChannelStatuses(5, [42, 42, 43]), {
    42: { state: 'unverified' }, 43: { state: 'unverified' },
  });
});

// This script only executes in the offline HTML fixture. The imported DOM
// function sees the intended route while Chromium stays on a data URL.
async function runFixture(functionSource, pageUrl, mobile) {
  const location = new URL(pageUrl);
  class XMLHttpRequest extends EventTarget {
    open(method, url) { this.responseURL = new URL(url, location.href).href; }
    respond(status, body) {
      this.status = status;
      this.responseType = mobile ? '' : 'json';
      this.response = body;
      this.responseText = JSON.stringify(body);
      this.dispatchEvent(new Event('loadend'));
    }
  }
  const nativeOpen = XMLHttpRequest.prototype.open;
  const operate = eval('(' + functionSource + ')');
  const enable = id => operate([id], false);
  const body = document.querySelector('tbody');
  const input = document.querySelector('input');
  const search = document.querySelector('form button');
  const stored = new Map([[41, 2], [42, 2], [43, 1], [44, 2], [45, 3], [46, 2], [47, 1], [99, 1]]);
  const byKey = new Map([['sk-fixture-existing', 42]]);
  const autoInfo = { status_reason: '认证失败 (private-account@example.invalid) sk-fixture-only', status_time: 1796544000 };
  const clicks = [];
  const queries = [];
  const openedStatuses = [];
  let discardUpdate = false;
  let asyncUpdate = false;
  let duplicateId = false;
  let failure;
  let leaveOldRow = false;
  const label = (zh, en) => mobile ? en : zh;

  function show(ids) {
    body.replaceChildren();
    const cards = document.querySelector('article');
    cards.replaceChildren();
    for (const id of ids) {
      const row = mobile ? cards.appendChild(document.createElement('div')) : body.insertRow();
      if (mobile) row.className = 'semi-card';
      else row.dataset.rowKey = String(id);
      function cell(title) {
        if (!mobile) return row.insertCell();
        const pair = row.appendChild(document.createElement('div'));
        pair.appendChild(document.createElement('span')).textContent = title;
        return pair.appendChild(document.createElement('div'));
      }
      cell(label('名称', 'Name')).textContent = '1';
      cell('ID').textContent = String(id);
      const status = cell(label('状态', 'Status'));
      status.textContent = { 1: label('已启用', 'Enabled'), 2: label('已禁用', 'Disabled'), 3: label('自动禁用', 'Auto disabled') }[stored.get(id)];
      const action = document.createElement('button');
      action.textContent = stored.get(id) === 1 ? label('禁用', 'Disable') : label('启用', 'Enable');
      action.disabled = id === 44;
      cell(label('操作', 'Actions')).append(action);
      action.onclick = () => {
        clicks.push(id);
        if (asyncUpdate) {
          setTimeout(() => stored.set(id, 1), 21000);
          return;
        }
        if (!discardUpdate) stored.set(id, 1);
        if (id === 46) setTimeout(() => stored.set(id, 3), 6000);
        status.textContent = label('已启用', 'Enabled');
        action.textContent = label('禁用', 'Disable');
      };
    }
  }

  input.value = 'original';
  show([41]);
  const lists = [];
  let currentPage = 1;
  function runSearch(page) {
    currentPage = page;
    const keyword = input.value;
    const outcome = failure;
    queries.push(keyword);
    if (!keyword) lists.push(page);
    search.classList.add('semi-button-loading');
    const request = new XMLHttpRequest();
    const endpoint = '/api/third-party/channel';
    const suffix = '?p=' + page + '&page_size=2';
    const requestURL = (keyword
      ? endpoint + '/search' + suffix + '&keyword=' + encodeURIComponent(outcome === 'wrong-keyword' ? '99' : keyword)
      : endpoint + '/' + suffix) + '&status=enabled';
    request.open('GET', requestURL);
    openedStatuses.push(new URL(request.responseURL, location.href).searchParams.get('status'));
    setTimeout(() => {
      const statusFilter = new URL(request.responseURL, location.href).searchParams.get('status');
      let ids;
      if (!keyword) ids = [[41, 42], [43, 44]][page - 1] || [];
      else if (/^[1-9]\d*$/.test(keyword)) {
        const id = Number(keyword);
        ids = stored.has(id) ? [41, id, ...(duplicateId ? [id] : [])] : [41];
      } else {
        const id = byKey.get(keyword);
        ids = id ? [id] : [];
      }
      const allowed = value => {
        const status = stored.get(value);
        if (statusFilter === 'enabled' || statusFilter === '1') return status === 1;
        if (statusFilter === 'disabled' || statusFilter === '2') return status === 2;
        if (statusFilter === 'auto_disabled' || statusFilter === '3') return status === 3;
        return true;
      };
      ids = ids.filter(allowed);
      const items = ids.map(id => ({ id, status: stored.get(id), other_info: mobile ? autoInfo : JSON.stringify(autoInfo) }));
      if (outcome === 'interrupted') input.value = 'user edit';
      if (outcome === 'redirect') request.responseURL = location.origin + endpoint + '/search?p=1&keyword=88';
      request.respond(outcome === 'http' ? 503 : 200, { success: outcome !== 'business', data: { items, total: 200 } });
      if (!outcome && !leaveOldRow) show(ids.filter(id => stored.has(id)));
      search.classList.remove('semi-button-loading');
    }, 24);
  }
  search.onclick = () => runSearch(1);
  document.querySelector('.semi-page-next').onclick = () => runSearch(currentPage + 1);

  const activated = await enable('42');
  const restored = input.value;
  const lookups = queries.slice();
  show([43]);
  const alreadyEnabled = await enable('43');
  const alreadyEnabledLookups = queries.slice(lookups.length);
  show([44]);
  const locked = await enable('44');
  duplicateId = true;
  show([42, 42]);
  const ambiguous = await enable('42');
  duplicateId = false;
  // The original rendered row now says enabled while the server says disabled.
  show([42]);
  stored.set(42, 2);
  asyncUpdate = true;
  const delayed = await enable('42');
  asyncUpdate = false;
  stored.set(42, 2);
  show([42]);
  discardUpdate = true;
  const unconfirmed = await enable('42');
  discardUpdate = false;

  const automatic = await enable('45');
  const started = Date.now();
  const afterEnable = await enable('46');
  setTimeout(() => stored.set(47, 3), 6000);
  const afterEnabledRead = await enable('47');
  const pairDuration = Date.now() - started;
  const clicksBeforeReview = clicks.length;
  await new Promise(resolve => setTimeout(resolve, 6000));
  const laterReview = await operate(['46', '47'], true);
  const reviewClicks = clicks.slice(clicksBeforeReview);

  show([43]);
  const failedQueries = [];
  for (failure of ['http', 'business', 'redirect', 'wrong-keyword']) failedQueries.push((await enable('43')).state);
  failure = null;
  // A fresh status 2 with an old enabled row must not cause a click on that row.
  leaveOldRow = true;
  stored.set(43, 2);
  const stale = await enable('43');
  leaveOldRow = false;
  stored.set(42, 1);
  stored.set(44, 3);
  input.value = '';
  const queryIndex = queries.length;
  const listIndex = lists.length;
  const summary = await operate(['42', '43', '44', '99', '9999'], true);
  const summaryQueries = queries.slice(queryIndex);
  const summaryLists = lists.slice(listIndex);
  failure = 'http';
  const failedSummary = await operate(['42', '43'], true);
  failure = 'interrupted';
  const interrupted = await operate(['42', '43'], true);
  const preservedEdit = input.value;
  failure = null;
  input.value = 'original';
  const foundExisting = await operate([], false, 'sk-fixture-existing');
  const missingKey = await operate([], false, 'sk-fixture-missing');
  document.querySelector('output').textContent = JSON.stringify({
    activated, restored, lookups, openedStatuses, alreadyEnabled, alreadyEnabledLookups, locked, ambiguous, delayed, unconfirmed, clicks,
    foundExisting, missingKey,
    automatic, afterEnable, afterEnabledRead, pairDuration, laterReview, reviewClicks,
    failedQueries, stale, clean: XMLHttpRequest.prototype.open === nativeOpen,
    summary, summaryQueries, summaryLists, failedSummary, interrupted, preservedEdit,
  });
}

for (const mobile of [false, true]) test(`verifies exact ID after delayed updates in ${mobile ? 'English cards' : 'Chinese rows'}`, { skip: !chromium }, async t => {
  let functionSource;
  globalThis.chrome = {
    tabs: {
      get: async () => ({ url: pageUrl, active: false }),
      update: async () => { assert.fail('enableChannel must not focus the window'); },
    },
    scripting: { executeScript: async ({ target, func, args, world }) => {
      assert.equal(world, 'MAIN');
      assert.deepEqual(target, { tabId: 5, frameIds: [0] });
      assert.deepEqual(args, [['42'], false]);
      functionSource = func.toString();
      return [{ result: { state: 'activation_pending' } }];
    } },
  };
  t.after(() => { delete globalThis.chrome; });
  await enableChannel(5, 42);
  const page = `<meta charset="utf-8"><div class="console-channel-workspace">
    <div role="dialog" class="semi-popover-wrapper" style="position:fixed;inset:0">全部 已启用 已禁用 自动禁用</div>
    <form><input id="searchKeyword"><button type="button">${mobile ? 'Query' : '查询'}</button></form><table>
    <thead><tr><th>名称</th><th>ID</th><th>状态</th><th>操作</th></tr></thead><tbody></tbody>
    </table><article></article><ul><li role="button" aria-label="Next" class="semi-page-next">Next</li></ul></div><output></output>
    <script>(${runFixture})(${JSON.stringify(functionSource)}, ${JSON.stringify(pageUrl)}, ${mobile})</script>`;
  const profile = mkdtempSync(join(tmpdir(), 'ant-enable-fixture-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const run = spawnSync('chromium', ['--headless', '--disable-gpu', '--disable-background-networking',
    '--disable-extensions', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--virtual-time-budget=360000', '--user-data-dir=' + profile,
    '--dump-dom', 'data:text/html;base64,' + Buffer.from(page).toString('base64')], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  const match = run.stdout.match(/<output>([^<]+)<\/output>/);
  assert.ok(match, 'The Chromium fixture did not finish');
  const result = JSON.parse(match[1]);
  assert.equal(result.activated.state, 'enabled');
  assert.equal(result.alreadyEnabled.state, 'enabled');
  assert.equal(result.locked.state, 'activation_pending');
  assert.equal(result.ambiguous.state, 'activation_pending');
  assert.equal(result.delayed.state, 'enabled');
  assert.equal(result.unconfirmed.state, 'activation_pending');
  assert.equal(result.afterEnable.state, 'enabled');
  assert.equal(result.afterEnabledRead.state, 'enabled');
  assert.ok(result.pairDuration < 1000, `Two consecutive successes took ${result.pairDuration}ms of fixture time`);
  assert.deepEqual(result.reviewClicks, []);
  for (const response of [result.automatic, result.laterReview[46], result.laterReview[47]]) {
    assert.equal(response.state, 'auto_disabled');
    assert.match(response.message, /认证或权限/);
    assert.match(response.message, /禁用时间 2026/);
    assert.doesNotMatch(response.message, /sk-|private-account/);
  }
  assert.deepEqual(result.failedQueries, Array(4).fill('activation_pending'));
  assert.equal(result.stale.state, 'activation_pending');
  assert.equal(result.clean, true);
  assert.deepEqual(result.clicks, [42, 42, 42, 46]);
  assert.deepEqual(result.lookups, ['42', '42', 'original']);
  assert.deepEqual(result.openedStatuses.slice(0, 2), ['all', 'all']);
  assert.equal(result.openedStatuses[2], 'enabled');
  assert.deepEqual(result.alreadyEnabledLookups, ['43', 'original']);
  assert.equal(result.restored, 'original');
  assert.deepEqual(Object.keys(result.summary).sort(), ['42', '43', '44', '99', '9999']);
  for (const [id, state] of Object.entries({42:'enabled', 43:'disabled', 44:'auto_disabled', 99:'enabled', 9999:'unverified'})) {
    assert.equal(result.summary[id].state, state);
  }
  assert.doesNotMatch(result.summary[44].message, /sk-|private-account/);
  assert.deepEqual(result.summaryQueries, ['', '', '', '99', '9999', '']);
  assert.deepEqual(result.summaryLists, [1, 2, 3, 1]);
  for (const batch of [result.failedSummary, result.interrupted]) {
    assert.deepEqual(Object.values(batch).map(outcome => outcome.state), ['unverified', 'unverified']);
  }
  assert.equal(result.preservedEdit, 'user edit');
  assert.equal(result.foundExisting.state, 'found');
  assert.equal(result.foundExisting.channelId, 42);
  assert.equal(result.missingKey.state, 'missing');
});
