const analyticsURL = new URL('https://platform.openai.com/settings/organization/analytics/overview');
const alarmName = 'refreshAnalytics';
const refreshMinutes = 5;
const selectedTabKey = 'analyticsTabId';
let queue = Promise.resolve();
let startupTimer;

function enqueue(operation) {
  queue = queue.then(operation).catch(error => {
    console.warn('OpenAI Analytics 标签页更新失败', error.message);
  });
}

function isAnalyticsTab(tab) {
  const address = tab?.pendingUrl || tab?.url;
  if (!address) return false;
  try {
    const url = new URL(address);
    return url.origin === analyticsURL.origin &&
      (url.pathname === analyticsURL.pathname || url.pathname === analyticsURL.pathname + '/');
  } catch {
    return false;
  }
}

async function normalWindows() {
  return (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(window => !window.incognito);
}

async function syncAlarm(windows) {
  if (windows.length === 0) {
    await chrome.alarms.clear(alarmName);
    return;
  }
  const alarm = await chrome.alarms.get(alarmName);
  if (alarm?.periodInMinutes !== refreshMinutes) {
    await chrome.alarms.create(alarmName, { periodInMinutes: refreshMinutes });
  }
}

async function maintainAnalyticsTab(refresh = false) {
  const windows = await normalWindows();
  await syncAlarm(windows);
  if (windows.length === 0) return;

  const { [selectedTabKey]: selectedId } = await chrome.storage.session.get(selectedTabKey);
  const tabs = await chrome.tabs.query({ windowType: 'normal' });
  const selected = tabs.find(tab => tab.id === selectedId);
  const target = isAnalyticsTab(selected) ? selected : tabs.find(isAnalyticsTab);
  if (target) {
    if (target.id !== selectedId) await chrome.storage.session.set({ [selectedTabKey]: target.id });
    if (refresh) {
      const current = await chrome.tabs.get(target.id).catch(() => null);
      if (isAnalyticsTab(current) && current.status !== 'loading') await chrome.tabs.reload(current.id);
    }
    return;
  }

  // A login redirect or a toolbar navigation can leave the selected tab open.
  // Keep that page in place and resume when the user returns or closes it.
  if (selected || tabs.length === 0) return;
  const window = windows.find(window => window.focused) || windows[0];
  const tab = await chrome.tabs.create({ windowId: window.id, url: analyticsURL.href, active: false });
  await chrome.storage.session.set({ [selectedTabKey]: tab.id });
}

function openAfterStartup() {
  // Wait for Chromium to populate the first window's restored tabs.
  clearTimeout(startupTimer);
  startupTimer = setTimeout(() => enqueue(maintainAnalyticsTab), 1500);
}

chrome.runtime.onInstalled.addListener(openAfterStartup);
chrome.runtime.onStartup.addListener(openAfterStartup);
chrome.windows.onCreated.addListener(window => {
  if (window.type !== 'normal' || window.incognito) return;
  enqueue(async () => {
    const windows = await normalWindows();
    if (windows.length === 1 && windows[0].id === window.id) openAfterStartup();
  });
});
chrome.windows.onRemoved.addListener(() => {
  enqueue(async () => {
    if ((await normalWindows()).length === 0) await chrome.alarms.clear(alarmName);
  });
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === alarmName) enqueue(() => maintainAnalyticsTab(true));
});
