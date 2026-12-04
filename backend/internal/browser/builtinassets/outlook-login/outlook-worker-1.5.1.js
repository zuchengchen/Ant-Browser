import { registerOutlookWorker } from './login.js'

// An updated worker URL refreshes Chromium's cached modules during upgrade.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))

registerOutlookWorker(chrome)
