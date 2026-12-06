import assert from 'node:assert/strict';
import test from 'node:test';
import { submitChannel } from './azopenai-channels/site.js';

const channelUrl = 'https://llm.azopenai.com/console/third-party-channel';

function useTab(t, url, execute) {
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
      async executeScript({ target, args }) {
        events.push('inject');
        assert.equal(target.tabId, tab.id);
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
    assert.deepEqual(args, ['sample-one']);
    return [{ result: { state: 'success' } }];
  });
  assert.equal((await submitChannel(tab.id, 'sample-one')).state, 'success');
  assert.deepEqual(events, ['activate', 'inject']);
});

test('a redirect to login blocks the row before sending the key', async t => {
  const { tab, events } = useTab(t, 'https://llm.azopenai.com/login', assert.fail);
  assert.equal((await submitChannel(tab.id, 'sample-two')).state, 'blocked');
  assert.deepEqual(events, []);
});

test('losing the document during submission leaves the result uncertain', async t => {
  const { tab, events } = useTab(t, channelUrl, () => { throw new Error('Tab closed'); });
  assert.equal((await submitChannel(tab.id, 'sample-three')).state, 'uncertain');
  assert.deepEqual(events, ['activate', 'inject']);
});
