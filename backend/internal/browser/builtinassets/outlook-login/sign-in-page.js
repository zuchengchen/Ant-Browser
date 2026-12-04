// Chrome serializes this function when injecting it into the selected document.
export function outlookSignInPage(step, email, value) {
  if (window !== window.top) return 'continue'
  const aad = location.origin === 'https://login.microsoftonline.com'
  const consumer = location.origin === 'https://login.live.com'
  const address = new URL(location.href)
  const loginPath = '/common/login'
  const consumerPost = '/ppsecure/post.srf'
  const outlookRedirects = ['https://outlook.live.com/mail/', 'https://outlook.live.com/mail']
  if (aad) {
    const redirects = address.searchParams.getAll('redirect_uri')
    const authorize = address.pathname === '/common/oauth2/v2.0/authorize' &&
      redirects.length === 1 && outlookRedirects.includes(redirects[0])
    if (!authorize && !(address.pathname === loginPath && step !== 'email')) return 'continue'
  } else if (!consumer || !['/', '/login.srf', '/oauth20_authorize.srf', consumerPost].includes(address.pathname)) {
    return 'continue'
  }

  function visible(element) {
    if (!element || !element.isConnected || element.closest('[aria-hidden="true"], [inert], [hidden]')) return false
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor)
      if (style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0) return false
    }
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 &&
      rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight
  }

  const username = document.querySelector('input#i0116[name="loginfmt"][type="email"]') ??
    (consumer ? document.querySelector('input#usernameEntry[type="email"][autocomplete~="username"]') : null)
  const password = document.querySelector('input#i0118[name="passwd"][type="password"]')
  const usernameVisible = visible(username)
  const passwordVisible = visible(password)
  const errors = document.querySelectorAll('#usernameError, #passwordError, #i0116Error, #i0118Error')
  if ([...errors].some(node => visible(node) && node.textContent.trim()) ||
      (usernameVisible && username.getAttribute('aria-invalid') === 'true') ||
      (passwordVisible && password.getAttribute('aria-invalid') === 'true')) return 'rejected'
  const verification = document.querySelectorAll(
    'input[autocomplete="one-time-code"], #iProofEmail, input[name="ProofConfirmation"], #idDiv_SAOTCS_Proofs',
  )
  if ([...verification].some(visible) || (step === 'email' && passwordVisible)) return 'continue'
  if (step === 'result' || (step === 'email' ? !usernameVisible : !passwordVisible)) return 'waiting'
  if (usernameVisible && passwordVisible) return 'continue'

  const field = step === 'email' ? username : password
  const form = field.form
  if (!form || form.method.toLowerCase() !== 'post' || field.matches(':disabled') || field.readOnly) return 'continue'
  if (consumer && step === 'password' && !form.matches('form#i0281[data-testid="passwordForm"]')) return 'continue'

  const sameEmail = text => text.trim().toLowerCase() === email.toLowerCase()
  if (step === 'password') {
    const identity = document.querySelector(aad ? '#displayName' : '[data-testid="identityBanner"] #userDisplayName')
    if (field.value || !visible(identity) || !sameEmail(identity.textContent)) return 'continue'
    const formIdentity = form.querySelector('input[type="hidden"][name="loginfmt"]')?.value
    if (formIdentity && !sameEmail(formIdentity)) return 'continue'
  } else if (field.value && !sameEmail(field.value)) {
    return 'continue'
  }

  const modernConsumerUsername = consumer && field.id === 'usernameEntry'
  const buttons = modernConsumerUsername
    ? [...form.querySelectorAll('button[data-testid="primaryButton"][type="submit"]')].filter(visible)
    : [...form.querySelectorAll('#idSIButton9[type="submit"]')].filter(visible)
  if (buttons.length !== 1 || buttons[0].form !== form) return 'waiting'
  const button = buttons[0]
  function safeSubmit() {
    if (!visible(button) || button.matches(':disabled') || button.getAttribute('aria-disabled') === 'true') return false
    const target = (button.getAttribute('formtarget') ?? form.target) ||
      document.querySelector('base[target]')?.getAttribute('target')
    const method = button.getAttribute('formmethod') ?? form.method
    const action = new URL(button.hasAttribute('formaction') ? button.formAction : form.action)
    // This function runs in the top frame, where _top submits in the same tab.
    if ((target && target !== '_self' && target !== '_top') || method.toLowerCase() !== 'post' ||
        action.origin !== address.origin || action.username || action.password) return false
    return aad ? action.pathname === loginPath
      : action.pathname === consumerPost || (step === 'email' && action.pathname === address.pathname)
  }
  if (!safeSubmit()) return 'waiting'
  if (value === undefined) return step

  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setValue.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  field.dispatchEvent(new Event('change', { bubbles: true }))
  if (field.value !== value || field.form !== form || button.form !== form || !visible(field) ||
      field.matches(':disabled') || field.readOnly || !safeSubmit()) {
    if (step === 'password' && field.value === value) {
      setValue.call(field, '')
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    }
    return 'continue'
  }
  button.click()
  return 'submitted'
}
