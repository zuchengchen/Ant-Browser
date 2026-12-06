import assert from 'node:assert/strict';
import test from 'node:test';
import { submitChannel } from './azopenai-channels/site.js';
import { creationReceipt } from './azopenai-channels/creation-receipt.js';
import { normalizeChannelSettings } from './azopenai-channels/settings.js';

const channelUrl = 'https://llm.azopenai.com/console/third-party-channel';

function useTab(t, url, execute, createdId = null) {
  const tab = { id: 17, url, active: false };
  const events = [];
  globalThis.chrome = {
    tabs: {
      async get(id) { assert.equal(id, tab.id); return tab; },
      async update(id, properties) {
        assert.equal(id, tab.id);
        events.push('activate');
        return Object.assign(tab, properties);
      },
    },
    scripting: {
      async executeScript({ target, args, func, world }) {
        assert.equal(target.tabId, tab.id);
        if (func === creationReceipt) {
          assert.equal(world, 'MAIN');
          events.push(args[0]);
          return [{ result: args[0] === 'arm' ? true : createdId }];
        }
        events.push('inject');
        return execute(tab, args);
      },
    },
  };
  t.after(() => { delete globalThis.chrome; });
  return { tab, events };
}

test('activates the Semi UI channel form before handing it one key', async t => {
  const { tab, events } = useTab(t, channelUrl, (tab, args) => {
    assert.equal(tab.active, true);
    assert.deepEqual(args, ['sample-one', '1', 'grow', 50]);
    return [{ result: { state: 'success' } }];
  }, 127);
  assert.deepEqual(await submitChannel(tab.id, 'sample-one'), { state: 'success', channelId: 127 });
  assert.deepEqual(events, ['activate', 'arm', 'inject', 'take']);
});

test('uses the batch name and grade while keeping the channel type fixed to OpenAI', async t => {
  const { tab } = useTab(t, channelUrl, (_, args) => {
    assert.deepEqual(args, ['sample-key', '测试 A', 'launch', 30]);
    return [{ result: { state: 'success' } }];
  });
  const saved = { name: '  测试 A  ', tier: 'launch', type: 14 };
  assert.deepEqual(normalizeChannelSettings(saved), { name: '测试 A', tier: 'launch', type: 1 });
  assert.equal((await submitChannel(tab.id, 'sample-key', saved)).state, 'success');
});

test('rejects a blank name or unknown grade before touching the site tab', async t => {
  const { tab, events } = useTab(t, channelUrl, assert.fail);
  for (const settings of [{ name: ' ', tier: 'grow' }, { name: '1', tier: 'invalid' }]) {
    assert.equal((await submitChannel(tab.id, 'sample-key', settings)).state, 'blocked');
  }
  assert.deepEqual(events, []);
});

test('a redirect to login blocks the row before sending the key', async t => {
  const { tab, events } = useTab(t, 'https://llm.azopenai.com/login', assert.fail);
  assert.equal((await submitChannel(tab.id, 'sample-two')).state, 'blocked');
  assert.deepEqual(events, []);
});

test('losing the document during submission leaves the result uncertain', async t => {
  const { tab, events } = useTab(t, channelUrl, () => { throw new Error('Tab closed'); });
  assert.equal((await submitChannel(tab.id, 'sample-three')).state, 'uncertain');
  assert.deepEqual(events, ['activate', 'arm', 'inject', 'take']);
});

test('a success toast without a response ID cannot identify another channel for activation', async t => {
  const { tab } = useTab(t, channelUrl, () => [{ result: { state: 'success' } }]);
  assert.deepEqual(await submitChannel(tab.id, 'sample'), { state: 'success' });
});

test('captures only the matching single-create response and restores the site transport', t => {
  const createURL = 'https://llm.azopenai.com/api/third-party/channel/';
  class Request extends EventTarget {
    open(method, url) { this.responseURL = url; }
    send(body) { this.sent = body; }
    respond(id) {
      this.status = 200;
      this.responseText = JSON.stringify({ success: true, data: { id } });
      this.dispatchEvent(new Event('load'));
    }
  }
  const nativeOpen = Request.prototype.open;
  const nativeSend = Request.prototype.send;
  globalThis.window = {};
  globalThis.XMLHttpRequest = Request;
  globalThis.location = new URL(channelUrl);
  t.after(() => {
    creationReceipt('take', 'run-a');
    delete globalThis.window;
    delete globalThis.XMLHttpRequest;
    delete globalThis.location;
  });
  assert.equal(creationReceipt('arm', 'run-a', 'sample-one', '批次 A', 'build'), true);
  function siteSubmission(key, name = '批次 A', tier = 'build', type = 1) {
    const req = new Request();
    req.open('POST', createURL);
    const body = JSON.stringify({ mode: 'single', channel: {
      key, name, type, settings: JSON.stringify({ openai_tier: tier }),
    } });
    req.send(body);
    assert.equal(req.sent, body);
    return req;
  }
  const other = siteSubmission('another-key');
  siteSubmission('sample-one', '批次 B').respond(203);
  siteSubmission('sample-one', '批次 A', 'grow').respond(204);
  siteSubmission('sample-one', '批次 A', 'build', 14).respond(205);
  const ours = siteSubmission('sample-one');
  ours.respond(201);
  other.respond(202);
  assert.equal(creationReceipt('take', 'other-run'), null);
  assert.equal(creationReceipt('take', 'run-a'), 201);
  assert.equal(Request.prototype.open, nativeOpen);
  assert.equal(Request.prototype.send, nativeSend);
  assert.equal(creationReceipt('take', 'run-a'), null);
});
