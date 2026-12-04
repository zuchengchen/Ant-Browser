const outlookRecoveryEmail = 'binginingbot3@gmail.com'
const outlookRecoverySettingKeys = ['recoveryEmail', 'autoClickRecoveryNext']

function shouldAutoClickRecoveryNext({ recoveryEmail, autoClickRecoveryNext }, loginRecoveryEmail) {
  if (typeof recoveryEmail === 'string' && recoveryEmail.trim() === outlookRecoveryEmail &&
      autoClickRecoveryNext !== undefined) return autoClickRecoveryNext === true
  return loginRecoveryEmail === outlookRecoveryEmail
}
