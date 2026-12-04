// Chrome serializes this function when injecting it into the selected document.
export function outlookSignInPage(step, email, value) {
  if (window !== window.top) return 'continue'
  const aad = location.origin === 'https://login.microsoftonline.com'
  const consumer = location.origin === 'https://login.live.com'
  const address = new URL(location.href)
  const loginPath = '/common/login'
  const consumerAuthorize = '/oauth20_authorize.srf'
  const consumerPost = '/ppsecure/post.srf'
  const outlookRedirects = ['https://outlook.live.com/mail/', 'https://outlook.live.com/mail']
  const redirects = address.searchParams.getAll('redirect_uri')
  const outlookRedirect = redirects.length === 1 && outlookRedirects.includes(redirects[0])
  if (aad) {
    const authorize = address.pathname === '/common/oauth2/v2.0/authorize' && outlookRedirect
    if (!authorize && !(address.pathname === loginPath && step !== 'email')) return 'continue'
  } else if (!consumer || !['/', '/login.srf', consumerAuthorize, consumerPost].includes(address.pathname) ||
      (address.pathname === consumerAuthorize && !outlookRedirect)) {
    return 'continue'
  }

  function renderedRect(element) {
    if (!element || !element.isConnected || element.closest('[aria-hidden="true"], [inert], [hidden]')) return null
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor)
      if (style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0) return null
    }
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 ? rect : null
  }

  function visible(element) {
    const rect = renderedRect(element)
    return rect !== null && rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight
  }

  const username = document.querySelector('input#i0116[name="loginfmt"][type="email"]') ??
    (consumer ? document.querySelector('input#usernameEntry[type="email"][autocomplete~="username"]') : null)
  const legacyPasswordSelector = 'input#i0118[name="passwd"][type="password"]'
  const passwordSelector = consumer
    ? `${legacyPasswordSelector}, input#passwordEntry[name="passwd"][type="password"]`
    : legacyPasswordSelector
  const passwords = [...document.querySelectorAll(passwordSelector)].filter(visible)
  if (passwords.length > 1) return 'continue'
  const [password] = passwords
  const usernameVisible = visible(username)
  const passwordVisible = passwords.length === 1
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
  const modernConsumer = consumer && (field.id === 'usernameEntry' || field.id === 'passwordEntry')
  if (consumer && step === 'password') {
    const expectedForm = modernConsumer ? 'form[data-testid="passwordEntryForm"]' : 'form#i0281[data-testid="passwordForm"]'
    if (!form.matches(expectedForm)) return 'continue'
  }

  const sameEmail = text => text.trim().toLowerCase() === email.toLowerCase()
  if (step === 'password') {
    const consumerIdentity = modernConsumer ? '#bannerText' : '#userDisplayName'
    const identity = document.querySelector(aad ? '#displayName' : `[data-testid="identityBanner"] ${consumerIdentity}`)
    if (field.value || !visible(identity) || !sameEmail(identity.textContent)) return 'continue'
    const formIdentity = form.querySelector('input[type="hidden"][name="loginfmt"]')?.value
    if (formIdentity && !sameEmail(formIdentity)) return 'continue'
  } else if (field.value && !sameEmail(field.value)) {
    return 'continue'
  }

  const submitSelector = modernConsumer ? 'button[data-testid="primaryButton"][type="submit"]' : '#idSIButton9[type="submit"]'
  // The modern password form can place its primary button below the viewport.
  const renderedSubmit = modernConsumer && step === 'password' ? element => renderedRect(element) !== null : visible
  const buttons = [...form.querySelectorAll(submitSelector)].filter(renderedSubmit)
  if (buttons.length !== 1 || buttons[0].form !== form) return 'waiting'
  const button = buttons[0]
  function safeSubmit() {
    if (!renderedSubmit(button) || button.matches(':disabled') || button.getAttribute('aria-disabled') === 'true') return false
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
