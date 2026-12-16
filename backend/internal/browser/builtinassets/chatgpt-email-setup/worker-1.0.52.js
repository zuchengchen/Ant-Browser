import { registerChatGPTEmailSetupWorker } from './toolbar.js'

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
registerChatGPTEmailSetupWorker(chrome)
