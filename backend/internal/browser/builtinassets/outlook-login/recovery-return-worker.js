export const recoveryPromptURL = 'https://account.live.com/interrupt/credentialaction'

const submittedType = 'outlook-recovery-submitted'
const returnType = 'outlook-recovery-error-return'
const recoveryTypes = new Set([submittedType, returnType, 'outlook-recovery-verification'])
const submissionsKey = 'outlookRecoverySubmissions'
const submissionLifetime = 75_000

export function handleRecoveryReturnMessage(api, message, sender, reply) {
  if (!recoveryTypes.has(message?.type)) return
  if (sender.id !== api.runtime.id || sender.origin !== 'https://account.live.com' ||
      sender.url?.split(/[?#]/, 1)[0] !== recoveryPromptURL || sender.frameId !== 0 ||
      sender.documentLifecycle !== 'active' || !sender.documentId ||
      !Number.isInteger(sender.tab?.id) || sender.tab.id < 0) {
    reply(false)
    return
  }
  updateSubmissions(api.storage.session, message, sender).then(reply, () => reply(false))
  return true
}

async function updateSubmissions(storage, { type, hasOpener }, sender) {
  // The source tab and a popup can report the error concurrently, including after the worker wakes.
  return navigator.locks.request(submissionsKey, async () => {
    const now = Date.now()
    const stored = await storage.get(submissionsKey)
    const entries = Object.entries(stored[submissionsKey] ?? {})
    const active = entries.filter(([, record]) => Number.isFinite(record?.expiresAt) && record.expiresAt > now)
    const submissions = Object.fromEntries(active)
    const { id } = sender.tab
    let changed = active.length !== entries.length
    let accepted = false
    if (type === submittedType) {
      if (submissions[id]?.documentId !== sender.documentId) {
        submissions[id] = { documentId: sender.documentId, expiresAt: now + submissionLifetime, consumed: false }
        changed = true
      }
      accepted = submissions[id].consumed === false
    } else {
      // Chrome can assign openerTabId to an independent tab whose document has no window.opener.
      const openerTabId = hasOpener === true ? sender.tab.openerTabId : undefined
      const sourceId = Object.hasOwn(submissions, id) ? id : openerTabId
      const source = submissions[sourceId]
      if (Number.isInteger(sourceId) && source?.consumed === false) {
        // A verification screen ends the return opportunity. Keep the consumed document to reject duplicate reports.
        submissions[sourceId] = { ...source, consumed: true }
        changed = true
        accepted = type === returnType
      }
    }
    if (changed) await storage.set({ [submissionsKey]: submissions })
    return accepted
  })
}
