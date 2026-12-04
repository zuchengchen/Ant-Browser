import { registerOutlookWorker } from './login.js'

// A new worker URL refreshes cached sign-in modules on in-place upgrades.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))

registerOutlookWorker(chrome)
