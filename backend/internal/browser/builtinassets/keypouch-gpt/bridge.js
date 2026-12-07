window.addEventListener('message', event => {
  if (event.source !== window || event.data?.source !== 'ant-chatgpt-rebind' || event.data?.type !== 'start-login') return
  chrome.runtime.sendMessage({ type: 'chatgpt-rebind-login', email: event.data.email || '' }).catch(() => {})
})
