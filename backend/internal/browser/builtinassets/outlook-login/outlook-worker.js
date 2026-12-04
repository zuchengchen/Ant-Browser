import { registerOutlookWorker } from './login.js'

// A new entry URL replaces Chromium's cached toolbar.js registration when
// Ant updates this unpacked extension in place.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))

registerOutlookWorker(chrome)
