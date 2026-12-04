import { outlookSelectorURL, registerOutlookLogin } from './login.js'

chrome.action.onClicked.addListener(({ windowId }) => {
  chrome.tabs.create({ windowId, url: outlookSelectorURL })
    .catch(() => console.warn('无法打开 Outlook 登录页'))
})

registerOutlookLogin(chrome)
