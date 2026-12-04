import { registerOutlookWorker } from './login.js'

// A new worker URL refreshes Chromium's cached login modules on upgrade.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))

registerOutlookWorker(chrome)
