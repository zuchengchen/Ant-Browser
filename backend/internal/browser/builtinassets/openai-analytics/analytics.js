const analyticsURL = new URL('https://platform.openai.com/settings/organization/analytics/overview');
const usagePath = '/settings/organization/usage';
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

function platformURL(address, base) {
  if (!address) return null;
  try {
    const url = new URL(address, base);
    return url.origin === analyticsURL.origin && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function pagePath(url) {
  return url?.pathname.replace(/\/$/, '') || '';
}

function tabURL(tab) {
  return platformURL(tab?.pendingUrl || tab?.url);
}

function isDashboardPath(path) {
  return path === analyticsURL.pathname || path === usagePath;
}

function isAnalyticsLogin(tab) {
  const url = tabURL(tab);
  if (pagePath(url) !== '/login') return false;
  const next = platformURL(url.searchParams.get('next'), analyticsURL.origin);
  return isDashboardPath(pagePath(next));
}

async function normalWindows() {
  return (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(window => !window.incognito);
}

async function syncAlarm(windows, restart) {
  if (windows.length === 0) {
    await chrome.alarms.clear(alarmName);
    return;
  }
  const alarm = restart ? undefined : await chrome.alarms.get(alarmName);
  if (alarm?.periodInMinutes !== refreshMinutes) {
    await chrome.alarms.create(alarmName, { periodInMinutes: refreshMinutes });
  }
}

async function maintainAnalyticsTab(refresh = false) {
  // Ignore an old alarm while Chromium restores the window. Ant opens startup
  // tabs, and the first refresh is due five minutes after startup.
  if (refresh && startupTimer !== undefined) return;
  const windows = await normalWindows();
  await syncAlarm(windows, !refresh);
  if (windows.length === 0) return;

  const { [selectedTabKey]: selectedId } = await chrome.storage.session.get(selectedTabKey);
  const tabs = await chrome.tabs.query({ windowType: 'normal' });
  const selected = tabs.find(tab => tab.id === selectedId);
  const candidates = [selected, ...tabs];
  // Some organizations redirect the Analytics overview to Usage.
  const dashboard = candidates.find(tab => pagePath(tabURL(tab)) === analyticsURL.pathname) ||
    candidates.find(tab => pagePath(tabURL(tab)) === usagePath);
  const target = dashboard || candidates.find(isAnalyticsLogin);
  if (target) {
    if (target.id !== selectedId) await chrome.storage.session.set({ [selectedTabKey]: target.id });
    if (refresh && dashboard) {
      const current = await chrome.tabs.get(target.id).catch(() => null);
      if (isDashboardPath(pagePath(tabURL(current))) && !current.active && current.status !== 'loading') {
        await chrome.tabs.reload(current.id);
      }
    }
    return;
  }

  // A login redirect or a toolbar navigation can leave the selected tab open.
  // Keep that page in place and resume when the user returns or closes it.
  if (!refresh || selected || tabs.length === 0) return;
  const window = windows.find(window => window.focused) || windows[0];
  const tab = await chrome.tabs.create({ windowId: window.id, url: analyticsURL.href, active: false });
  await chrome.storage.session.set({ [selectedTabKey]: tab.id });
}

function trackAfterStartup() {
  // Wait for Chromium to populate the first window's restored tabs.
  clearTimeout(startupTimer);
  startupTimer = setTimeout(() => {
    startupTimer = undefined;
    enqueue(maintainAnalyticsTab);
  }, 1500);
}

chrome.runtime.onInstalled.addListener(trackAfterStartup);
chrome.runtime.onStartup.addListener(trackAfterStartup);
chrome.windows.onCreated.addListener(window => {
  if (window.type !== 'normal' || window.incognito) return;
  enqueue(async () => {
    const windows = await normalWindows();
    if (windows.length === 1 && windows[0].id === window.id) trackAfterStartup();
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
