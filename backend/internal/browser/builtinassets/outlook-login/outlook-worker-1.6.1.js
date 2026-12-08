import { registerOutlookWorker } from './login.js'

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))

registerOutlookWorker(chrome)
