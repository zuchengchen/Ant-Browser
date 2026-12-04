import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('the Outlook action opens the account selector in the clicked window', async () => {
  const assets = new URL('./builtinassets/outlook-login/', import.meta.url)
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))
  const toolbar = await readFile(new URL(manifest.background.service_worker, assets), 'utf8')
  let click
  const opened = []
  runInNewContext(toolbar, { chrome: {
    action: { onClicked: { addListener(listener) { click = listener } } },
    tabs: { async create({ windowId, url }) { opened.push({ windowId, url }) } },
  } })

  click({ windowId: 23 })
  assert.deepEqual(opened, [{ windowId: 23, url: 'https://outlook.live.com/mail/?prompt=select_account' }])
})
