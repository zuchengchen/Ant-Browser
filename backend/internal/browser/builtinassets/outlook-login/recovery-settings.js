const outlookRecoveryEmail = 'binginingbot3@gmail.com'
const outlookRecoverySettingKeys = ['recoveryEmail', 'autoClickRecoveryNext']

function shouldAutoClickRecoveryNext({ recoveryEmail, autoClickRecoveryNext }) {
  // Older profiles enabled Next for the address saved in their options.
  return autoClickRecoveryNext === true && typeof recoveryEmail === 'string' &&
    recoveryEmail.trim() === outlookRecoveryEmail
}
