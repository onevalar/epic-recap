import {
  authorizeVideo, closeSession, disableContinuous, discardTab, enableContinuous, exportRange, exportSession, getState,
  helloFromFrame, isRecordingTab, joinSession, leaveSession, memberClosed, originOf, rotateSegment,
  showRecordingBadge, startSession, stopSession, startContinuousGroup, stopContinuousGroup, closeContinuous, withLifecycle,
  checkpointRecordings, continuousCoverage, fillContinuousSlots, getContinuousRun, markProblem,
  cleanupReview, prepareReview, getReview, updateReview, previewReview, exportReviewed, reopenReview, switchContinuousVideo,
} from './export.js';
import {
  clearAllTabData, getSession, handleHandover, handleShotRequest, handleTick,
  onBeforeRequest, onCompleted, onErrorOccurred, onSendHeaders, recordSwitch,
} from './capture.js';

// webRequest listeners have to be registered synchronously when the worker starts.
const ALL_URLS = { urls: ['<all_urls>'] };
chrome.webRequest.onBeforeRequest.addListener(onBeforeRequest, ALL_URLS);
chrome.webRequest.onSendHeaders.addListener(onSendHeaders, ALL_URLS, ['requestHeaders', 'extraHeaders']);
chrome.webRequest.onCompleted.addListener(onCompleted, ALL_URLS, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onErrorOccurred.addListener(onErrorOccurred, ALL_URLS);

async function runCommand(message) {
  if (['state', 'export', 'export-range', 'export-reviewed', 'get-review', 'preview-review', 'coverage'].includes(message.name)) return dispatchCommand(message);
  return withLifecycle(() => dispatchCommand(message));
}
async function dispatchCommand({ name, tabId, options = {} }) {
  const tab = () => chrome.tabs.get(tabId).catch(() => ({ id: tabId, title: '原页面已关闭', url: '' }));
  switch (name) {
    case 'state': return getState(tabId, options);
    case 'start': return startSession(options.tabIds || [tabId], { video: Boolean(options.video) }, tabId);
    case 'join': return joinSession(tabId);
    case 'leave': return leaveSession(options.tabId ?? tabId);
    case 'stop': return stopSession();
    case 'close': return closeSession(options);
    case 'export': return exportSession(await tab(), options.note, options);
    case 'video-authorize': return authorizeVideo(tabId);
    case 'video-switch': return switchContinuousVideo(tabId);
    case 'continuous-on': return startContinuousGroup(options.origins || [originOf((await tab()).url)], tabId, { video: Boolean(options.video) });
    case 'continuous-off': return stopContinuousGroup();
    case 'continuous-close': return closeContinuous(options);
    case 'export-range': return exportRange(await tab(), options);
    case 'coverage': return continuousCoverage(options.origins || [], tabId);
    case 'mark': return markProblem(tabId, options.note);
    case 'prepare-review': return prepareReview(await tab(), options);
    case 'get-review': return getReview(options.id);
    case 'save-review': return updateReview(options.id, options.changes);
    case 'preview-review': return previewReview(options.id);
    case 'export-reviewed': return exportReviewed(await tab(), options);
    case 'reopen-review': return reopenReview(options);
    default: throw new Error(`未知指令 ${name}`);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return false;
  switch (msg?.type) {
    case 'shot': if (sender.tab) handleShotRequest(sender.tab, msg).catch(() => {}); return false;
    case 'tick': if (sender.tab) handleTick(sender.tab, msg); return false;
    case 'flush': if (sender.tab) handleHandover(sender.tab, sender.frameId, msg).catch(() => {}); return false;
    case 'hello':
      withLifecycle(() => helloFromFrame(sender)).then(sendResponse, () => sendResponse(null));
      return true;
    case 'command': {
      const source = sender.url?.split(/[?#]/, 1)[0];
      if (sender.id !== chrome.runtime.id || !['popup.html', 'review.html'].some(path => source === chrome.runtime.getURL(path))) return false;
      runCommand(msg).then((result) => sendResponse({ ok: true, result }), (err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    default: return false;
  }
});

function flashBadge(tabId, ok, title) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: ok ? '#16a34a' : '#dc2626' });
  chrome.action.setBadgeText({ tabId, text: ok ? '✓' : '!' });
  if (title) chrome.action.setTitle({ tabId, title });
  setTimeout(async () => {
    const rec = await isRecordingTab(tabId);
    await chrome.action.setTitle({ tabId, title: 'Recap' }).catch(() => {});
    if (rec) showRecordingBadge(tabId, rec.mode); else chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  }, 3000);
}

// The shortcut never skips the privacy review before sharing a report.
async function toggleActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  try {
    // One task at a time: the shortcut always acts on the current one.
    const run = await getContinuousRun();
    if (run && !run.stoppedAt) {
      await withLifecycle(() => stopContinuousGroup());
      await withLifecycle(() => prepareReview(tab, { mode: 'continuous' }));
      flashBadge(tab.id, true, 'Recap');
      return;
    }
    const session = await getSession();
    if (session && !session.stoppedAt) {
      await withLifecycle(() => stopSession());
      await withLifecycle(() => prepareReview(tab, { mode: 'manual' }));
      flashBadge(tab.id, true, 'Recap');
      return;
    }
    if (session?.stoppedAt) {
      await withLifecycle(() => prepareReview(tab, { mode: 'manual' }));
      return;
    }
    if (run?.stoppedAt) {
      await withLifecycle(() => prepareReview(tab, { mode: 'continuous' }));
      return;
    }
    const tabIds = [tab.id];
    const { prefVideo } = await chrome.storage.local.get('prefVideo');
    const { problems } = await withLifecycle(() => startSession(tabIds, { video: prefVideo === true }, tab.id));
    if (problems.length) flashBadge(tab.id, false, '已开始记录操作，录屏失败。请打开 Recap 重试录屏。');
  } catch (err) {
    flashBadge(tab.id, false, `操作失败：${err.message}`);
  }
}

// Problems are often fleeting; the shortcut marks them without opening the popup.
async function markActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  try {
    await withLifecycle(() => markProblem(tab.id));
    flashBadge(tab.id, true, '已标记问题');
  } catch (err) {
    flashBadge(tab.id, false, `标记失败：${err.message}`);
  }
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-recording') toggleActiveTab();
  if (command === 'mark-problem') markActiveTab();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'checkpoint:recording') {
    withLifecycle(async () => { await fillContinuousSlots(); await checkpointRecordings(); }).catch(() => {});
    return;
  }
  // Manual: the pages stop themselves at the 10-minute mark; this ends the session and its videos.
  if (alarm.name === 'stop:session') { withLifecycle(() => stopSession('auto')).catch(() => {}); return; }
  // Continuous: close the tab's 5-minute segment and start the next.
  if (alarm.name.startsWith('seg:')) withLifecycle(() => rotateSegment(Number(alarm.name.slice(4)), { restart: true })).catch(() => {});
});

// Switching to a recorded tab goes on the timeline, with a screenshot of what it shows.
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const owner = await isRecordingTab(tabId);
  if (!owner) return;
  const shot = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await recordSwitch({ t: Date.now(), tabId, shot });
  setTimeout(() => handleShotRequest({ id: tabId }, { id: shot, problem: false, startedAt: owner.startedAt }).catch(() => {}), 500);
});

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.url) await withLifecycle(() => cleanupReview()).catch(() => {});
  if (info.status === 'complete') await withLifecycle(() => fillContinuousSlots(tabId)).catch(() => {});
  const rec = await isRecordingTab(tabId);
  if (!rec) return;
  // A continuously recorded tab left the site: save what it has and stop.
  if (info.url && rec.mode === 'continuous' && originOf(info.url) !== rec.origin) {
    await withLifecycle(async () => {
      const current = await isRecordingTab(tabId);
      if (current?.mode !== 'continuous' || current.startedAt !== rec.startedAt) return;
      await rotateSegment(tabId, { restart: false });
      await fillContinuousSlots(tabId);
    }).catch(() => {});
    return;
  }
  // Keep the REC badge on while the recording tab reloads or navigates.
  if (info.status === 'loading') showRecordingBadge(tabId, rec.mode);
});

chrome.tabs.onRemoved.addListener(tabId => {
  withLifecycle(async () => {
    await cleanupReview();
    const rec = await isRecordingTab(tabId);
    if (rec?.mode === 'continuous') {
      await rotateSegment(tabId, { restart: false });
      await fillContinuousSlots();
      await checkpointRecordings();
    } else if (await memberClosed(tabId)) return;
    await discardTab(tabId);
  }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  withLifecycle(async () => { await getSession(); await getContinuousRun(); await clearAllTabData(); await cleanupReview({ startup: true }); }).catch(() => {});
});

// Lets automated tests drive the extension without opening the popup.
globalThis.epicTS = { runCommand, toggleActiveTab, markActiveTab, rotateSegment };
