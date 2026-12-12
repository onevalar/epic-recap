import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Test the production lifecycle against an in-memory Chrome boundary.
const area = () => ({
 data: {},
 async get(keys) { const all = structuredClone(this.data); return keys == null ? all : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(k => k in all).map(k => [k, all[k]])); },
 async set(values) { Object.assign(this.data, structuredClone(values)); },
 async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete this.data[k]; },
});
const local = area(), session = area();
let downloads, downloadState, videos, videoStarts, tabs;
globalThis.chrome = {
 storage: { local, session, onChanged: { addListener() {} } },
 alarms: { clear: async () => true, create: async () => {} },
 action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
 offscreen: { hasDocument: async () => Boolean(Object.keys(videos).length), createDocument: async () => {} },
 tabCapture: { getMediaStreamId: async ({ targetTabId }) => { videoStarts.push(targetTabId); return 'stream'; } },
 runtime: { getURL: value => `chrome-extension://test/${value}`, sendMessage: async ({ type, tabId }) => {
  if (type === 'video-start') videos[tabId] = { recording: true };
  return { ok: true, ...videos[tabId] };
 } },
 tabs: {
  captureVisibleTab: async () => { throw Error('no active tab'); },
  query: async () => structuredClone(tabs),
  get: async id => { const tab=tabs.find(t=>t.id===id);if(!tab)throw Error('closed');return tab; },
  create: async () => {},
 },
 scripting: { executeScript: async ({ target }) => {
  const tab=tabs.find(t=>t.id===target.tabId);if(!tab)throw Error('closed');
  return [{ frameId:0, result:{ actions:0,requests:0,errors:0,failedRequests:0,bytes:0,events:0,
    meta:{title:tab.title,url:tab.url,dropped:0}, ...('rec:'+tab.id in session.data?{events:[]}:{}),
  } }];
 } },
 downloads: {
  setUiOptions: async () => {}, erase: async () => [],
  download: async options => { const id = downloads.length + 1; downloads.push({ ...options, id, state: downloadState, error: 'NETWORK_FAILED' }); return id; },
  search: async () => downloads,
 },
};
const api = await import('../export.js');
const capture = await import('../capture.js');
const origin = 'http://localhost:3000';
const part = (time) => ({ id: '1-segment', origin, tabId: 1, startedAt: time - 30000, endedAt: time,
 meta: { title: '订单', url: `${origin}/`, dropped: 0, device: {} },
 events: [{ id: 'error', t: time - 1000, type: 'error', message: '保留的错误' }],
 net: [], perf: [], shots: [], device: null, counts: { errors: 1, failedRequests: 0 },
});
beforeEach(() => { local.data = {}; session.data = {}; downloads = []; downloadState = 'complete'; videos = {}; videoStarts = [];
 tabs=[{id:1,title:'订单',url:origin+'/'}]; });

test('unexported manual data cannot be replaced or implicitly discarded', async () => {
 const existing = { startedAt: 1, stoppedAt: 2, tabs: {} };
 await capture.setSession(existing);
 await assert.rejects(api.startSession([1]), /导出或放弃/);
 await assert.rejects(api.closeSession(), /确认放弃/);
 assert.deepEqual(await capture.getSession(), existing);
 await api.closeSession({ discard: true });
 assert.equal(await capture.getSession(), null);
});

test('manual selection rejects more than four tabs before changing state', async () => {
 await assert.rejects(api.startSession([1, 2, 3, 4, 5]), /最多同时记录 4/);
 assert.equal(await capture.getSession(), null);
});

test('video authorization records every page, up to all four, and never restarts a running stream', async () => {
 await capture.setSession({ startedAt: Date.now(), video: true, tabs: { 1: {}, 2: {}, 3: {}, 4: {} } });
 videos[1] = { recording: true };
 for (const id of [1, 2, 3, 4]) await api.authorizeVideo(id);
 assert.deepEqual(videoStarts, [2, 3, 4]);
 assert.equal(Object.values(videos).filter(v => v.recording).length, 4);
});

test('stopping continuous recording retains segments and requires final export or explicit discard', async () => {
 const now = Date.now();
 await session.set({ continuousRunId:'run' });
 await local.set({ continuousRun: { id: 'run', origins: [origin], startedAt: now - 60000, lastExport: { folder: 'older export' } } });
 await capture.setContinuousSite(origin, true);
 await capture.saveSegment(origin, part(now));
 await api.stopContinuousGroup();
 assert.equal((await capture.listSegments(origin)).length, 1);
 assert.deepEqual(await capture.getContinuousSites(), {});
 assert.equal((await api.getContinuousRun()).lastExport, undefined);
 await assert.rejects(api.closeContinuous(), /确认放弃/);
 await api.closeContinuous({ discard: true });
 assert.equal((await capture.listSegments(origin)).length, 0);
 assert.equal(await api.getContinuousRun(), null);
});

test('delayed stopped export uses the stop time; interrupted downloads retain a retryable snapshot', async () => {
 const stoppedAt = Date.now() - 30 * 60000;
 await local.set({ continuousRun: { id: 'run', origins: [origin], startedAt: stoppedAt - 60000, stoppedAt } });
 await capture.saveSegment(origin, part(stoppedAt));
 downloadState = 'interrupted';
 await assert.rejects(api.exportRange({ id: 1 }, { minutes: 5 }), /下载未完成/);
 const task = await api.getExportTask();
 const snapshot = (await local.get('exportSnapshot')).exportSnapshot;
 assert.equal(task.status, 'failed');
 assert.equal(snapshot.recording.rangeEnd, stoppedAt);
 assert.equal(snapshot.parts[0].events[0].message, '保留的错误');
 assert.equal((await api.getContinuousRun()).lastExport, undefined);
 downloadState = 'complete';
 const result = await api.exportRange({ id: 1 }, { retry: true });
 assert.equal(result.folder, task.folder);
 assert.equal(result.endedAt, stoppedAt);
 // A finished export is the end of the task: nothing is left to resume or discard.
 assert.equal(await api.getExportTask(), null);
 assert.equal((await local.get('exportSnapshot')).exportSnapshot, undefined);
 assert.equal(await api.getContinuousRun(), null);
 assert.deepEqual(await capture.listSegments(origin), []);
});

test('a stopped continuous run keeps and exports only the 30 minutes before the stop', async () => {
 const stoppedAt = Date.now();
 await local.set({ continuousRun: { id: 'run', origins: [origin], startedAt: stoppedAt - 60 * 60000, stoppedAt } });
 const at = (minutes, message) => ({ ...part(stoppedAt - minutes * 60000), id: `1-${minutes}`, events: [{ id: message, t: stoppedAt - minutes * 60000 - 1000, type: 'error', message }] });
 await capture.saveSegment(origin, at(40, '太早的错误'));
 await capture.saveSegment(origin, at(20, '范围内的错误'));
 await capture.saveSegment(origin, at(0, '停止前的错误'));
 assert.deepEqual((await capture.listSegments(origin)).map(s => s.id), ['1-20', '1-0']);
 downloadState = 'interrupted';
 await assert.rejects(api.exportRange({ id: 1 }, { minutes: 30 }), /下载未完成/);
 const { exportSnapshot } = await local.get('exportSnapshot');
 assert.deepEqual(exportSnapshot.parts.flatMap(p => p.events.map(e => e.message)), ['范围内的错误', '停止前的错误']);
 assert.equal(exportSnapshot.recording.startedAt >= stoppedAt - 30 * 60000, true);
});

test('service-worker restart makes an unfinished export retryable without deleting its snapshot', async () => {
 await local.set({ exportTask: { id: 'job', status: 'exporting' }, exportSnapshot: { note: '保留备注' } });
 assert.equal((await api.getExportTask()).status, 'failed');
 assert.equal((await local.get('exportSnapshot')).exportSnapshot.note, '保留备注');
});

test('lifecycle queue serializes changes and remains usable after a failure', async () => {
 const order = [];
 const first = api.withLifecycle(async () => { order.push('start'); await new Promise(r => setTimeout(r, 5)); order.push('end'); throw Error('expected'); });
 const second = api.withLifecycle(() => order.push('next'));
 await assert.rejects(first, /expected/); await second;
 assert.deepEqual(order, ['start', 'end', 'next']);
});

test('stopped and interrupted manual drafts remain exportable after browser session storage is lost', async () => {
 const savedAt=Date.now()-20000, savedPart=part(savedAt);
 for(const stoppedAt of [savedAt,undefined]) {
  await capture.setSession({startedAt:savedPart.startedAt,stoppedAt,tabs:{1:{title:'订单',url:origin+'/'}}});
  await local.set({manualArchive:{runId:String(savedPart.startedAt),parts:[savedPart],savedAt}});
  session.data={};
  const state=await api.getState(999);
  assert.equal(state.session.active,false);assert.equal(state.session.recovered,true);
  assert.equal(state.session.stoppedAt,savedAt);assert.equal(state.session.totals.errors,1);
  await api.exportSession({id:999},'重启前的订单问题');
  const report=decodeURIComponent(downloads.at(-1).url.split(',').slice(1).join(','));
  assert.match(report,/保留的错误/);assert.match(report,/重启前的订单问题/);
  await api.closeSession();assert.equal(await capture.getSession(),null);
 }
});

test('review defaults exclude media and bodies; explicit redaction and problem markers reach the exported preview', async () => {
 const now=Date.now(), savedPart=part(now);
 savedPart.events.push({id:'biz',t:now-550,type:'network',method:'GET',url:origin+'/api',status:200,bizError:{message:'PRIVATE_DETAIL',rule:'code=PRIVATE_CODE'}});
 savedPart.events.push({id:'request',t:now-500,type:'network',method:'POST',url:origin+'/orders?token=PRIVATE_URL',status:500,
  requestBody:'{"token":"PRIVATE_JSON","item":"blue-shirt"}',responseBody:'customer=客户甲; token=PRIVATE_LOG; phone=13800000000'});
 savedPart.shots=[{id:'shot',t:now-1000,dataUrl:'data:image/png;base64,AAAA'}];
 await capture.setSession({startedAt:savedPart.startedAt,stoppedAt:now,tabs:{1:{}}});
 await local.set({manualArchive:{runId:String(savedPart.startedAt),parts:[savedPart],savedAt:now},
  problemMarks:{runId:String(savedPart.startedAt),entries:[{id:'mark',type:'marker',t:now-750,tab:'1',message:'点击后出错'}]}});
 const {id}=await api.prepareReview({id:1},{mode:'manual'});
 let preview=await api.previewReview(id);
 assert.equal(preview.shotCount,0);assert.doesNotMatch(preview.markdown,/blue-shirt|PRIVATE_URL|PRIVATE_JSON|PRIVATE_LOG|13800000000|PRIVATE_DETAIL|PRIVATE_CODE/);
 assert.match(preview.markdown,/## 问题标记/);assert.match(preview.markdown,/点击后出错/);
 await api.updateReview(id,{includeBodies:true,redactions:'客户甲',note:'客户甲提交订单',expected:'显示订单编号',includedShots:['1:shot']});
 preview=await api.previewReview(id);
 assert.equal(preview.shotCount,1);assert.match(preview.markdown,/blue-shirt/);assert.match(preview.markdown,/PRIVATE_DETAIL/);assert.match(preview.markdown,/显示订单编号/);
 assert.doesNotMatch(preview.markdown,/客户甲|PRIVATE_URL|PRIVATE_JSON|PRIVATE_LOG|13800000000/);
 await api.updateReview(id,{reviewed:true});assert.equal((await api.getReview(id)).reviewed,true);
 await api.updateReview(id,{note:'修改说明'});assert.equal((await api.getReview(id)).reviewed,false);
 const reopened=await api.prepareReview({id:1},{mode:'manual'});assert.equal(reopened.id,id);
 assert.match((await api.previewReview(id)).markdown,/修改说明/);
 await assert.rejects(api.exportReviewed({id:1},{id}),/确认已经检查/);
});

test('continuous planning covers each site and backfills a freed slot without reloading the waiting tab', async () => {
 const second='http://localhost:4000';
 tabs=[1,2,3,4].map(id=>({id,title:`订单 ${id}`,url:origin+'/'})).concat({id:5,title:'后台',url:second+'/'});
 await api.startContinuousGroup([origin,second],5);
 let state=await api.getState(5);
 assert.equal(state.continuous.thisTabRecording,true);assert.equal(state.continuous.recording.length,4);
 assert.deepEqual(state.continuous.origins.map(o=>o.count),[3,1]);
 const waiting=state.continuous.waiting[0].tabId;
 const removed=state.continuous.recording.find(t=>t.origin===origin).tabId;
 tabs=tabs.filter(t=>t.id!==removed);
 await api.rotateSegment(removed,{restart:false});await api.fillContinuousSlots();
 state=await api.getState(waiting);assert.equal(state.continuous.thisTabRecording,true);
 assert.equal(state.continuous.recording.length,4);assert.equal(state.continuous.waiting.length,0);
});

test('continuous recovery does not replace completed segments with older checkpoints', async () => {
 const now=Date.now(), completed=part(now), older=part(now-10000);
 older.events=[];
 await local.set({continuousRun:{id:'run',origins:[origin],startedAt:now-60000},
  continuousCheckpoint:{runId:'run',savedAt:now-10000,parts:[older]}});
 await capture.saveSegment(origin,completed);
 const state=await api.getState(1);
 assert.equal(state.continuous.active,false);assert.equal(state.continuous.recovered,true);
 assert.equal(state.continuous.totals.errors,1);assert.equal(state.continuous.stoppedAt,now);
 const {id}=await api.prepareReview({id:1},{mode:'continuous',minutes:0});
 assert.match((await api.previewReview(id)).markdown,/保留的错误/);
});

test('changed review content invalidates a failed export; unavailable selected videos cannot silently disappear', async () => {
 const now=Date.now(), savedPart=part(now);
 await capture.setSession({startedAt:savedPart.startedAt,stoppedAt:now,tabs:{1:{}}});
 videos[1]={url:'blob:original',size:4096,startedAt:now-30000};
 await local.set({manualArchive:{runId:String(savedPart.startedAt),parts:[savedPart],savedAt:now}});
 const {id}=await api.prepareReview({id:1},{mode:'manual'});
 await api.updateReview(id,{includedVideos:['1']});await api.updateReview(id,{reviewed:true});
 videos={};
 await assert.rejects(api.previewReview(id),/视频已不可用/);
 await api.updateReview(id,{includedVideos:[]});
 assert.equal((await api.previewReview(id)).videoCount,0);
 await local.set({exportTask:{id:'old',runId:String(savedPart.startedAt),reviewId:id,status:'failed'},exportSnapshot:{note:'old'}});
 await api.updateReview(id,{redactions:'新增的隐私内容'});
 assert.equal(await api.getExportTask(),null);assert.equal((await api.getReview(id)).reviewed,false);
 await assert.rejects(api.exportReviewed({id:1},{id,retry:true}),/没有这份草稿/);
});

test('rolling screenshot retention evicts oldest normal shot and keeps problem/marker shots', async () => {
 const origCapture = chrome.tabs.captureVisibleTab;
 const origNow = Date.now;
 let clockNow = 100000;
 Date.now = () => clockNow;
 tabs = [{ id: 1, title: '订单', url: `${origin}/`, active: true, windowId: 1 }];
 chrome.tabs.captureVisibleTab = async () => `data:image/jpeg;base64,SHOT_${clockNow}`;
 try {
  await capture.setRecording(1, { startedAt: clockNow - 1000, mode: 'manual' });
  clockNow += 2000;
  await capture.handleShotRequest({ id: 1 }, { id: 'err1', problem: true });
  for (let i = 1; i <= 13; i++) {
   clockNow += 2000;
   await capture.handleShotRequest({ id: 1 }, { id: `n${i}`, problem: false });
  }
  const shots = await capture.getShots(1);
  assert.equal(shots.length, 13);
  assert.ok(shots.some(s => s.id === 'err1'), 'problem shot must be retained');
  assert.ok(!shots.some(s => s.id === 'n1'), 'oldest normal shot must be evicted');
  assert.ok(shots.some(s => s.id === 'n13'), 'newest normal shot must be retained');
  assert.equal(local.data['shot:1:n1'], undefined, 'evicted shot data must be removed from storage');
 } finally {
  chrome.tabs.captureVisibleTab = origCapture;
  Date.now = origNow;
 }
});

test('long timeline preserves early errors and problem markers while collapsing routine stretches', async () => {
 const { buildMarkdown } = await import('../report.js');
 const base = 1700000000000;
 const events = [
  { id: 'start', t: base, type: 'recording', action: 'start', mode: 'continuous' },
  { id: 'early-err', t: base + 10000, type: 'error', message: '早期关键报错' },
  { id: 'early-mark', t: base + 20000, type: 'marker', tab: '1', message: '早期问题标记' },
 ];
 for (let i = 0; i < 450; i++) {
  events.push({ id: `ok-${i}`, t: base + 60000 + i * 1000, type: 'console', level: 'log', message: `routine-${i}` });
 }
 const md = buildMarkdown({
  meta: { url: `${origin}/`, title: '订单', exportedAt: base + 600000, timeZone: 'Asia/Shanghai',
   userAgent: 'test', viewport: '1280x720', screen: '1280x720', language: 'zh-CN',
   recording: { mode: 'continuous', startedAt: base, stoppedAt: base + 550000, rangeMinutes: 30 }, maxMinutes: 10 },
  tabs: [{ key: '1', label: '订单', url: `${origin}/`, title: '订单' }],
  events, net: [], perf: [], shots: [], videos: [],
 });
 assert.match(md, /早期关键报错/);
 assert.match(md, /早期问题标记/);
 assert.match(md, /此处省略 \d+ 条常规请求与日志/);
});

test('review supports marker edits, continuous range switching, remembered redactions, and standalone reopen', async () => {
 const stoppedAt = Date.now();
 await local.set({
  rememberRedactions: true,
  savedRedactions: '内部客户名称',
  continuousRun: { id: 'run-range', origins: [origin], startedAt: stoppedAt - 20 * 60000, stoppedAt },
  problemMarks: { runId: 'run-range', entries: [
   { id: 'm-recent', type: 'marker', t: stoppedAt - 15000, tab: '1', message: '问题发生在这里' },
  ] },
 });
 const earlySeg = { ...part(stoppedAt - 12 * 60000), id: '1-early', events: [{ id: 'e-old', t: stoppedAt - 12 * 60000 - 1000, type: 'error', message: '十二分钟前的报错' }] };
 const lateSeg = { ...part(stoppedAt), id: '1-late', events: [{ id: 'e-new', t: stoppedAt - 30000, type: 'error', message: '刚刚发生的报错' }],
  shots: [{ id: 's-late', t: stoppedAt - 30000, dataUrl: 'data:image/png;base64,AAAA' }] };
 await capture.saveSegment(origin, earlySeg);
 await capture.saveSegment(origin, lateSeg);

 const { id } = await api.prepareReview({ id: 1 }, { mode: 'continuous' });
 let draft = await api.getReview(id);
 assert.equal(draft.redactions, '内部客户名称');
 assert.ok(draft.availableSpanMs > 5 * 60000);

 await api.updateReview(id, { note: '内部客户名称点击提交失败', markerEdits: { 'm-recent': '按钮点击后无响应' }, includedShots: ['1:s-late'] });
 const switched = await api.updateReview(id, { rangeMinutes: 5 });
 assert.equal(switched.snapshotChanged, true);
 let preview = await api.previewReview(id);
 assert.match(preview.markdown, /刚刚发生的报错/);
 assert.doesNotMatch(preview.markdown, /十二分钟前的报错/);
 assert.match(preview.markdown, /按钮点击后无响应/);
 assert.doesNotMatch(preview.markdown, /内部客户名称/);
 assert.equal(preview.shotCount, 1);

 await api.updateReview(id, { removedMarkers: ['m-recent'] });
 assert.doesNotMatch((await api.previewReview(id)).markdown, /按钮点击后无响应/);
 await api.updateReview(id, { reviewed: true });
 draft = await api.getReview(id);
 await api.exportReviewed({ id: 1 }, { id });
 assert.equal(await api.getContinuousRun(), null, 'export still ends the continuous task');

 assert.equal((await api.getReview(id)).task.status, 'complete');
 const reopened = await api.reopenReview(draft);
 assert.equal(reopened.standalone, true);
 await api.updateReview(id, { note: '补充第二份导出说明', removedMarkers: [] });
 await api.updateReview(id, { reviewed: true });
 await api.exportReviewed({ id: 1 }, { id });
 assert.equal(await api.getContinuousRun(), null);
 await api.cleanupReview();
 await assert.rejects(api.reopenReview(draft), /无法重新打开/);
});

test('four tabs on one site retain six full intervals each, and overwritten checkpoints remove obsolete pixels', async () => {
 const end = Date.now();
 for (let i = 5; i >= 0; i--) for (let tabId = 1; tabId <= 4; tabId++) {
  const endedAt = end - i * 300000;
  const id = `${tabId}-${i}`;
  const segment = { ...part(endedAt), tabId, id, startedAt: endedAt - 300000 };
  if (tabId === 1 && i === 5) {
   await capture.saveSegment(origin, { ...segment, shots: [{ id: 'old', dataUrl: 'OLD' }] });
   assert.ok(local.data[`segshot:${id}:old`]);
  }
  await capture.saveSegment(origin, segment);
 }
 assert.equal((await capture.listSegments(origin)).length, 24);
 assert.equal(local.data['segshot:1-5:old'], undefined);
 await capture.saveSegment(origin, { ...part(end - 40 * 60000), id: 'stale' });
 assert.equal(await capture.loadSegment('stale'), null);
});

test('a delayed capture cannot store a different page after navigation or a stopped recording', async () => {
 const originalCapture = chrome.tabs.captureVisibleTab;
 tabs[0].active = true;
 const rec = { mode: 'continuous', origin, startedAt: Date.now() };
 await capture.setRecording(1, rec);
 try {
  chrome.tabs.captureVisibleTab = async () => {
   tabs[0].url = 'https://other.example/';
   return 'data:image/jpeg;base64,OTHER';
  };
  await capture.handleShotRequest({ id: 1 }, { id: 'changed', problem: true });
  assert.deepEqual(await capture.getShots(1), []);
  await capture.clearCollected(1);
  tabs[0].url = origin;
  chrome.tabs.captureVisibleTab = async () => {
   await capture.clearRecording(1);
   return 'data:image/jpeg;base64,STALE';
  };
  await capture.handleShotRequest({ id: 1 }, { id: 'stopped', problem: true });
  assert.deepEqual(await capture.getShots(1), []);
 } finally {
  chrome.tabs.captureVisibleTab = originalCapture;
  await capture.clearRecording(1);
  await capture.clearCollected(1);
 }
});

test('requests from a previous task or a navigation outside a continuous site are not exported', async () => {
 const t = Date.now();
 const req = { tabId: 1, requestId: 'before', type: 'xmlhttprequest', method: 'GET', frameId: 0, url: origin + '/old', timeStamp: t };
 await capture.setRecording(1, { mode: 'manual', startedAt: t });
 await capture.onBeforeRequest(req);
 await capture.clearRecording(1);
 await capture.setRecording(1, { mode: 'continuous', startedAt: t + 1, origin });
 await capture.onCompleted({ ...req, statusCode: 200, timeStamp: t + 2 });
 for (const [requestId, type, url] of [['away','main_frame','https://other.example/'],['valid','xmlhttprequest',origin + '/ok']]) {
  const d = { ...req, requestId, type, url, timeStamp: t + 3, initiator: origin };
  await capture.onBeforeRequest(d);
  await capture.onCompleted({ ...d, timeStamp: t + 4, statusCode: 200 });
 }
 assert.deepEqual((await capture.getCollected(1)).net.map(e=>e.url), [origin + '/ok']);
 await capture.clearRecording(1);
 await capture.clearCollected(1);
});

test('mask sensitive form and URL fields while preserving repeated filter values', () => {
 const {redactText, redactUrl} = globalThis.__epicRecapPrivacy;
 const url = new URL(redactUrl(origin + '/a%40example.com?filter=a&filter=b&otp=123123#route?token=HIDDEN&pin=4231&cc-number=4123456789012345'));
 assert.deepEqual(url.searchParams.getAll('filter'), ['a','b']);
 assert.doesNotMatch(url.href,/example.com|123123|HIDDEN|4231|412345/);
 assert.doesNotMatch(redactText('{"cvv":"777","cardNumber":"4242424242424242","验证码":"321321"}'),/777|424242|321321/);
 assert.equal(redactText('000083'), '000083');
});

test('redaction covers encoded URLs, CSV quotes, file names, and the AI handoff', async () => {
 const now = Date.now(), saved = part(now);
 const secret = '客户[甲]+';
 saved.meta.title = secret;
 saved.net = [{ t: now - 100, type: 'image', method: 'GET', url: origin + '/' + encodeURIComponent(secret), initiator: 'A"B', status: 200, duration: 10 }];
 saved.shots = [{id:'s',t:now-200,dataUrl:'data:image/png;base64,AAAA'}];
 await capture.setSession({startedAt:saved.startedAt,stoppedAt:now,tabs:{1:{}}});
 await local.set({manualArchive:{runId:String(saved.startedAt),parts:[saved],savedAt:now}});
 const {id} = await api.prepareReview({id:1},{mode:'manual'});
 await api.updateReview(id,{includedShots:['1:s'],note:secret,redactions:secret+'\nA"B'});
 const preview = await api.previewReview(id);
 assert.match(preview.networkCsv,/GET/);
 for (const output of [preview.markdown, preview.networkCsv, preview.aiText, ...preview.files]) {
  assert.ok(!output.includes(secret) && !output.includes(encodeURIComponent(secret)));
  assert.doesNotMatch(output,/A""B/);
 }
 const { buildNetworkCsv } = await import('../report.js');
 assert.ok(buildNetworkCsv([{tab:'1',t:now}], [{key:'1', label:'=1+1'}]).includes('"\'=1+1"'));
});

test('a burst of errors cannot push the last action or marker out of the timeline', async () => {
 const { buildMarkdown } = await import('../report.js');
 const now = Date.now(), saved=part(now);
 const events=Array.from({length:450},(_,i)=>({type:'error',t:now-2000+i,message:'连续错误'}));
 events.push({type:'marker',t:now-900,tab:'1',message:'用户标记'});
 events.push({type:'action',action:'click',target:'确认提交',t:now-800});
 const md=buildMarkdown({meta:{...saved.meta,recording:{startedAt:now-5000,stoppedAt:now}},events});
 const timeline=md.split('## 时间线')[1].split('## 报错详情')[0];
 assert.match(timeline,/确认提交/);
 assert.match(timeline,/用户标记/);
});
