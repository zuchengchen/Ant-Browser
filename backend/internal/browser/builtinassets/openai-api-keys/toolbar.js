import {command, isPlatformPage, onBatchAlarm, showPlatform, wakeBatch} from './batch.js';

const resultsURL = chrome.runtime.getURL('keys.html');

chrome.action.onClicked.addListener(tab => {
  chrome.tabs.create({windowId: tab.windowId, url: resultsURL, active: false});
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== resultsURL || sender.frameId !== 0) return;
  if (message?.batchAction === 'show') {
    void showPlatform(sender.tab).then(respond, () => respond(false));
    return true;
  }
  if (!['start', 'resume', 'finish'].includes(message?.batchAction)) return;
  command(message.batchAction, sender.tab, message.targetCount).then(respond);
  return true;
});

chrome.alarms.onAlarm.addListener(onBatchAlarm);
chrome.runtime.onStartup.addListener(wakeBatch);
chrome.runtime.onInstalled.addListener(wakeBatch);
chrome.tabs.onUpdated.addListener((_, change, tab) => {
  if (change.status === 'complete' && isPlatformPage(tab)) wakeBatch();
});

wakeBatch();
