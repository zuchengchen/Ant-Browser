void chrome.tabs.getCurrent().then(tab => {
  if (tab?.id) return chrome.tabs.remove(tab.id)
}).catch(() => {})
