import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { submitChannel } from './azopenai-channels/site.js';

const pageUrl = 'https://llm.azopenai.com/console/third-party-channel';
const chromium = spawnSync('chromium', ['--version']).status === 0;

// The injected function runs against local DOM controls. Chromium stays on a data URL.
async function exerciseCreateForm(source, pageUrl) {
  const location = new URL(pageUrl);
  const create = eval('(' + source + ')');
  let mode, clicks;
  let closeEvents = 0;
  let sheetEnds = 0;
  const submitted = [];

  function selectField(sheet, id, initial, options, expanded = false) {
    const field = document.createElement('div');
    field.setAttribute('x-field-id', id);
    field.innerHTML = '<div role="combobox"><span class="semi-select-selection-text"></span></div>';
    sheet.append(field);
    const combo = field.firstChild;
    combo.setAttribute('aria-controls', `${id}-list`);
    combo.setAttribute('aria-expanded', 'false');
    combo.firstChild.textContent = initial;
    let popup;
    function toggle() {
      if (popup) {
        popup.remove();
        popup = null;
        combo.setAttribute('aria-expanded', 'false');
        return;
      }
      popup = document.createElement('div');
      popup.className = 'semi-popover-wrapper';
      popup.innerHTML = '<div class="semi-select-option-list-wrapper"><div role="listbox"></div></div>';
      popup.firstChild.id = `${id}-list`;
      combo.setAttribute('aria-expanded', 'true');
      document.body.append(popup);
      for (const value of options) {
        const option = document.createElement('div');
        option.setAttribute('role', 'option');
        option.textContent = value;
        popup.querySelector('[role="listbox"]').append(option);
        option.onclick = () => {
          clicks.options++;
          const commit = () => {
            toggle();
            const next = combo.cloneNode(true);
            next.firstChild.textContent = value;
            combo.replaceWith(next);
          };
          if (!['hidden', 'unconfirmed'].includes(mode) || id !== 'openai_tier') return commit();
          combo.setAttribute('aria-expanded', 'false');
          popup.classList.add('semi-tooltip-animation-hide');
          popup.addEventListener('animationend', event => {
            if (event.target === popup && event.animationName === 'semi-tooltip-zoomOut') {
              closeEvents++;
              if (mode === 'hidden') commit();
            }
          }, { once: true });
        };
      }
    }
    combo.onclick = () => { clicks.triggers++; toggle(); };
    if (expanded) toggle();
  }

  document.querySelector('#create').onclick = () => {
    const owner = document.createElement('div');
    owner.className = 'semi-sidesheet-inner';
    const sheet = document.createElement('div');
    sheet.setAttribute('role', 'dialog');
    sheet.innerHTML = '<h2 class="semi-sidesheet-title">新建三方渠道</h2><div x-field-id="name"><input></div>' +
      '<div x-field-id="key"><input></div><button>提交</button><button>取消</button>';
    owner.append(sheet);
    document.body.append(owner);
    function dismiss() {
      if (!document.hidden) return owner.remove();
      owner.classList.add('semi-sidesheet-animation-content_hide_left');
      owner.addEventListener('animationend', event => {
        if (event.target === owner && event.animationName === 'semi-sidesheet-slideHide_left') {
          sheetEnds++;
          owner.remove();
        }
      });
    }
    const [submit, cancel] = sheet.querySelectorAll('button');
    submit.onclick = () => {
      const read = id => sheet.querySelector(`[x-field-id="${id}"] .semi-select-selection-text`).textContent;
      submitted.push([read('type'), read('openai_tier'), sheet.querySelector('[x-field-id="name"] input').value]);
      dismiss();
      const notice = document.createElement('div');
      notice.setAttribute('role', 'alert');
      notice.setAttribute('aria-label', 'success');
      notice.textContent = '渠道创建成功';
      document.body.append(notice);
    };
    cancel.onclick = () => { dismiss(); document.querySelectorAll('.semi-popover-wrapper').forEach(node => node.remove()); };
    selectField(sheet, 'type', mode === 'remount' ? 'Other' : 'OpenAI', ['OpenAI']);
    const tiers = mode === 'missing' ? ['Build（权重 5）'] : ['Build（权重 5）', 'Launch（权重 30）', 'Grow（权重 50）'];
    const mountTier = () => selectField(sheet, 'openai_tier', 'Build（权重 5）', tiers, mode === 'expanded');
    if (mode === 'delayed') setTimeout(mountTier, 100);
    else mountTier();
  };

  const results = [];
  Object.defineProperty(document, 'hidden', { get: () => ['hidden', 'unconfirmed'].includes(mode) });
  for (mode of ['delayed', 'expanded', 'remount', 'missing', 'hidden', 'unconfirmed', 'after-cancel']) {
    clicks = { triggers: 0, options: 0 };
    const result = await create('fixture-only', '渠道 A', 'grow', 50);
    results.push({ mode, result: result.state, ...clicks });
  }
  const manual = document.createElement('div');
  manual.innerHTML = '<div role="dialog">人工处理中的表单</div>';
  document.body.append(manual);
  const userDialog = await create('fixture-only', '渠道 A', 'grow', 50);
  document.querySelector('output').textContent = JSON.stringify({
    results, submitted, closeEvents, sheetEnds, userDialog: userDialog.state, manualOpen: manual.isConnected,
  });
}

test('waits for the current channel fields and selects the requested tier before one submit', { skip: !chromium }, async t => {
  let source;
  globalThis.chrome = {
    tabs: { get: async () => ({ url: pageUrl, active: true }) },
    scripting: { executeScript: async ({ func, args }) => {
      if (args[0] === 'arm') return [{ result: true }];
      if (args[0] === 'take') return [{ result: null }];
      source = func.toString();
      return [{ result: { state: 'blocked' } }];
    } },
  };
  t.after(() => { delete globalThis.chrome; });
  await submitChannel(1, 'fixture-only');
  const profile = mkdtempSync(join(tmpdir(), 'ant-create-form-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const html = `<meta charset="utf-8"><style>
    @keyframes semi-tooltip-zoomOut { from { opacity: 1 } to { opacity: 0 } }
    .semi-tooltip-animation-hide { animation: semi-tooltip-zoomOut 1s paused forwards; }
    @keyframes semi-sidesheet-slideHide_left { to { transform: translateX(-100%); } }
    .semi-sidesheet-animation-content_hide_left { animation: semi-sidesheet-slideHide_left 1s paused forwards; }
    </style><button id="create">新建渠道</button><output></output>
    <script>(${exerciseCreateForm})(${JSON.stringify(source)}, ${JSON.stringify(pageUrl)})</script>`;
  const run = spawnSync('chromium', ['--headless', '--disable-gpu', '--disable-background-networking',
    '--disable-extensions', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--virtual-time-budget=120000', '--user-data-dir=' + profile,
    '--dump-dom', 'data:text/html;base64,' + Buffer.from(html).toString('base64')], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  const output = run.stdout.match(/<output>([^<]+)<\/output>/);
  assert.ok(output, 'Offline channel form did not finish');
  const { results, submitted, closeEvents, sheetEnds, userDialog, manualOpen } = JSON.parse(output[1]);
  assert.deepEqual(results.map(row => [row.mode, row.result]), [
    ['delayed', 'success'], ['expanded', 'success'], ['remount', 'success'], ['missing', 'blocked'],
    ['hidden', 'success'], ['unconfirmed', 'blocked'], ['after-cancel', 'success'],
  ]);
  assert.equal(results.find(row => row.mode === 'expanded').triggers, 0);
  assert.equal(closeEvents, 2);
  assert.equal(sheetEnds, 2);
  assert.equal(userDialog, 'blocked');
  assert.equal(manualOpen, true);
  assert.deepEqual(submitted, Array(5).fill(['OpenAI', 'Grow（权重 50）', '渠道 A']));
});
