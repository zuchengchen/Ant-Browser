chrome.action.onClicked.addListener(({ windowId }) => {
  chrome.tabs.create({ windowId, url: 'https://outlook.live.com/mail/?prompt=select_account' })
    .catch(error => console.warn('无法打开 Outlook 登录页', error))
})
