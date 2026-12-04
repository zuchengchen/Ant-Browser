import { registerOutlookWorker } from './login.js'

// Ant upgrades unpacked extensions in place and retains this legacy entry.
registerOutlookWorker(chrome)
