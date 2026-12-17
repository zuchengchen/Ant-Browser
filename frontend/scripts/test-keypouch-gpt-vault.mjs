import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { normalizeVaultSite, accountEmail, VaultError } from '../../backend/internal/browser/builtinassets/keypouch-gpt/vault.js';
import { desktopLoginAttempt, sendDesktopLoginResult } from '../../backend/internal/browser/builtinassets/keypouch-gpt/receipt.js';

const site = 'https://vault.example.test:8443';
const email = 'Case+alias@example.test';
const hasCode = code => error => error instanceof VaultError && error.code === code;

test('normalizes exact HTTPS roots and loopback ports; rejects wildcard permissions and extraneous URL parts', () => {
  assert.equal(normalizeVaultSite(' HTTPS://VAULT.EXAMPLE.TEST:8443/ '), site);
  for (const origin of ['http://localhost:8080', 'http://127.0.1.2:4555', 'http://[::1]:3333']) {
    assert.equal(normalizeVaultSite(origin + '/'), origin);
  }
  assert.equal(normalizeVaultSite('http://[::ffff:127.0.0.42]:8000'), 'http://[::ffff:7f00:2a]:8000');
  for (const raw of ['https://', null, 'http://vault.example.test', 'http://127.0.0.1.evil.test', site + '/records',
    site + '/..', site + '?', site + '#', site + '?record=7', 'https://name@vault.example.test',
    'https://@example.test', 'https://*.example.test', 'https://%2a.example.test', 'https://vault.example.test:0',
    'https://vault.example.test:', 'https://vault.example.test:/', 'https://vault.example.test\\@evil.test']) {
    assert.throws(() => normalizeVaultSite(raw), hasCode('invalid_site'));
  }
});

test('local record addresses accept mailbox aliases and Unicode, never URLs or display names', () => {
  for (const address of [email, '测试@例子.公司']) {
    assert.equal(accountEmail(address), address);
  }
  for (const invalid of ['not an account', 'https://name@example.test', '<someone@example.test>',
    'a..b@example.test', 'a@-domain.test', 'a@localhost', null, 1]) {
    assert.equal(accountEmail(invalid), '');
  }
});

test('the bundled extension can only connect to the local Ant receipt service', async () => {
  const assets = new URL('../../backend/internal/browser/builtinassets/keypouch-gpt/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'));
  assert.deepEqual(manifest.host_permissions.toSorted(), [
    'https://chatgpt.com/*', 'https://auth.openai.com/*', 'https://help.openai.com/*', 'http://127.0.0.1/*',
  ].sort());
  assert.deepEqual(manifest.permissions.toSorted(), ['contextMenus', 'scripting', 'storage']);
  assert.deepEqual(manifest.optional_host_permissions ?? [], []);
  assert.match(manifest.content_security_policy.extension_pages, /(?:^|;\s*)connect-src http:\/\/127\.0\.0\.1:\*(?:;|$)/);
  for (const name of ['site.json', 'paired.js']) {
    await assert.rejects(readFile(new URL(name, assets)), { code: 'ENOENT' });
  }
});

test('local receipts reject malformed grants and attempts before making requests', async t => {
  const mocked = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected network request'); });
  const grant = 'c'.repeat(64);
  const signal = new AbortController().signal;
  for (const port of [0, 65536, -1, '1234', '1234@example.test', 1.5, undefined]) {
    assert.equal(await desktopLoginAttempt({ port, grant }, email, signal), undefined);
  }
  const binding = { port: 12345, grant };
  assert.equal(await desktopLoginAttempt({ ...binding, grant: 'invalid' }, email, signal), undefined);
  assert.equal(await sendDesktopLoginResult(binding, undefined, email, 'success', signal), null);
  assert.equal(await sendDesktopLoginResult(binding, 'x'.repeat(32), email, 'unknown', signal), null);
  assert.equal(mocked.mock.callCount(), 0);
});

test('neither a snapshot origin nor redirects may change the receipt destination', async t => {
  const binding = { port: 12345, grant: 'c'.repeat(64), site, host: 'example.test' };
  const attempt = 'b'.repeat(32);
  const mocked = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, redirected: true, url: site, json: async () => ({ attempt, localSaved: true }),
  }));
  const signal = new AbortController().signal;
  assert.equal(await desktopLoginAttempt(binding, email, signal), undefined);
  assert.equal(await sendDesktopLoginResult(binding, attempt, email, 'success', signal), null);
  assert.equal(mocked.mock.callCount(), 2);
  for (const { arguments: [url, init] } of mocked.mock.calls) {
    assert.equal(url, 'http://127.0.0.1:12345/gpt-login/receipt');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
  }
});
