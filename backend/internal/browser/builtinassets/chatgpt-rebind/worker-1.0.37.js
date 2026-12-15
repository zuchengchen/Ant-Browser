import { registerChatGPTRebindWorker } from './toolbar.js'

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
registerChatGPTRebindWorker(chrome)
