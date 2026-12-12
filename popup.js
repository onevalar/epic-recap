const app = document.getElementById('app');
const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
const tabId = Number(new URLSearchParams(location.search).get('tab')) || activeTab?.id;
const prefs = await chrome.storage.local.get('prefVideo').catch(() => ({}));
const { dismissedExportId } = await chrome.storage.session.get('dismissedExportId').catch(() => ({}));
const ui = { route: null, video: prefs.prefVideo === true, continuous: false, multi: false,
  picked: new Set(), sites: new Set(), query: '', mode: null, dismissed: dismissedExportId,
  markerNote: '', coverage: null, coverageOpen: false,
  message: '', stateError: '', notice: '', tone: '', busy: false, initialized: false };
let state = null, candidates = [], refreshing = false, lastCandidatesAt = 0, signature = '';
let refreshId = 0, coverageId = 0, noticeTimer;
let pendingFocus = null, pendingJob = '', savedVideo = ui.video;
const shortcuts = Object.fromEntries((await chrome.commands.getAll().catch(() => [])).map(c => [c.name, c.shortcut]));
const pad = n => String(n).padStart(2, '0');
const mmss = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`; };
const hhmm = t => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('aria-') || key === 'role') n.setAttribute(key, value);
    else n[key] = value;
  }
  n.append(...children.flat().filter(x => x !== null && x !== undefined && x !== false)); return n;
}
const iconFiles = { site:['7e11e.svg',20], tabs:['e9399.svg',20], chevron:['4bc67.svg',20], arrow:['d6349.svg',20], search:['6cc81.svg',20], video:['c96b0.svg',16], videoOn:['7efe2.svg',16], siteSmall:['f14a3.svg',16], check:['c4860.svg',20], clock:['be191.svg',16], success:['6b956.svg',24] };
function icon(name) { const [file,size] = iconFiles[name]; return el('img', { className:'icon', src:`assets/${file}`, alt:'', width:size, height:size }); }
const p = (text, cls = '') => el('p', { className:cls, textContent:text });
const row = (...children) => el('div', { className:'row' }, ...children);
const stack = (...children) => el('div', { className:'stack' }, ...children);
const actions = (...children) => el('div', { className:'actions' }, ...children);
const badge = (text, kind = '') => el('span', { className:`badge ${kind}`, textContent:text });
const brand = () => el('header', { className:'brand' }, el('img', { src:'assets/07f59.png', width:24, height:24, alt:'' }), el('h1', { textContent:'Recap' }));
function button(label, action, kind = 'primary', disabled = false, id = '') {
  return el('button', { type:'button', className:`btn ${kind}`, textContent:label, disabled:disabled || ui.busy, id:id || `button-${label}`, onclick:action });
}
function nav(label, action) {
  return el('button', { type:'button', className:'nav', onclick:action, disabled:ui.busy, title:'返回上一页', 'aria-description':'返回上一页' }, icon('arrow'), label);
}
function host(url) { try { return new URL(url).host || url; } catch { return url || ''; } }
// Do not expose URL credentials, query values or fragments in the picker.
function displayUrl(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin + u.pathname : u.protocol;
  } catch { return ''; }
}
function identity(info = state) {
  return el('div', { className:'page-identity' }, el('div', { className:'site-icon' }, icon('site')),
    el('div', { className:'grow' }, p(info.title || info.label || '当前页面', 'page-title ellipsis'), p(host(info.url), 'small muted ellipsis')));
}
function setting(label, checked, change, {disabled=false, id=''} = {}) {
  const input = el('input', { type:'checkbox', checked, disabled:disabled || ui.busy, id, 'aria-label':label,
    onchange:() => change(input.checked) });
  return el('label', { className:`setting${disabled?' disabled':''}` }, p(label, 'grow'), input);
}
const READ_COMMANDS = new Set(['state', 'coverage']);
async function call(name, options = {}) {
  // The backend can lose the first message while waking up after being idle.
  // Read-only commands are bounded and retry once, so the popup never hangs on
  // the loader; mutating commands still run exactly once.
  const attempt = () => {
    const send = chrome.runtime.sendMessage({ type:'command', name, tabId, options });
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, READ_COMMANDS.has(name) ? 8000 : 30000); });
    return Promise.race([send, timeout]).finally(() => clearTimeout(timer));
  };
  let r;
  if (READ_COMMANDS.has(name)) {
    r = await attempt().catch(() => undefined);
    if (!r) r = await attempt().catch(() => undefined);
    if (!r) throw new Error('插件后台没有响应，请重新打开面板。');
  } else {
    r = await attempt();
    if (!r) throw new Error('操作还没有返回结果，请先确认当前状态，避免重复操作。');
  }
  if (!r?.ok) throw new Error(r?.error || '插件后台没有响应，请重新打开面板。');
  return r.result;
}
function navigate(route, mode = ui.mode) { ui.route = route; ui.mode = mode; ui.message = ''; render(true); }
function mode() { return ui.mode || (state?.session ? 'manual' : 'continuous'); }
function subject() { return mode() === 'manual' ? state?.session : state?.continuous; }
function route() {
  if (!state) return 'loading';
  const task = state.exportTask;
  if (task && task.id !== ui.dismissed) {
    if (task.status === 'exporting') return 'exporting';
    if (task.status === 'failed' && ui.route !== 'exporting') return 'exportError';
  }
  if (ui.route) return ui.route;
  if (state.session?.active) return state.session.isMember ? 'recording' : 'other';
  if (state.session) return 'stopped';
  if (state.continuous?.active) return 'continuous';
  if (state.continuous) return 'stopped';
  return ui.multi ? 'config' : 'home';
}
async function run(job) {
  if (ui.busy) return;
  // A read started before this action must never restore a stale screen or selection.
  ++refreshId; ++coverageId; refreshing = false;
  pendingJob = document.activeElement?.id || '';
  ui.busy = true; ui.message = ''; render(true);
  try { await job(); } catch (err) { ui.message = err.message; }
  finally { ui.busy = false; pendingJob = ''; await refresh(); }
}
async function refresh(forceCandidates = false) {
  if (ui.busy || (refreshing && !forceCandidates)) return;
  const request = ++refreshId;
  refreshing = true;
  try {
    // Inspect all tabs only on the picker. One slow background tab must not
    // delay opening the popup to stop a recording or mark an error.
    const withCandidates = ui.route === 'config' && (forceCandidates || Date.now()-lastCandidatesAt > 5000);
    const next = await call('state', { candidates:withCandidates });
    if (request !== refreshId) return;
    // A recovered read must not clear an unrelated recording/export error.
    ui.stateError = '';
    const choicesChanged = withCandidates && JSON.stringify(candidates) !== JSON.stringify(next.candidates);
    if (withCandidates) { candidates = next.candidates; lastCandidatesAt = Date.now(); }
    if ((state?.session?.startedAt ?? state?.continuous?.id) !== (next.session?.startedAt ?? next.continuous?.id)) {
      ui.markerNote = '';
      if (state?.session || state?.continuous) {
        ui.route = null; ui.multi = false;
        ui.picked = new Set(); ui.sites = new Set(); ui.initialized = false;
      }
    }
    state = next;
    // Another popup, the keyboard shortcut, or the ten-minute timer can change the run.
    if (next.session) ui.mode = 'manual';
    else if (next.continuous) ui.mode = 'continuous';
    if (next.session?.active || next.continuous?.active) savedVideo = Boolean(next.session?.video ?? next.continuous?.video);
    if (['recording','other'].includes(ui.route) && !next.session?.active) ui.route = null;
    if (ui.route === 'continuous' && !next.continuous?.active) ui.route = null;
    if (['home','config'].includes(ui.route) && (next.session || next.continuous)) ui.route = null;
    if (['stopped','discard','exporting','exportError'].includes(ui.route) && !next.session && !next.continuous) ui.route = null;
    if (!ui.initialized) {
      if (next.pageReady && next.origin) { ui.picked.add(next.tabId); ui.sites.add(next.origin); }
      ui.initialized = true;
    }
    if (withCandidates && ui.route === 'config') {
      const selectedBefore = ui.continuous ? ui.sites.size : ui.picked.size;
      for (const id of ui.picked) if (!candidates.some(c => c.tabId === id && c.available)) ui.picked.delete(id);
      for (const origin of ui.sites) if (!candidates.some(c => c.origin === origin && c.available)) ui.sites.delete(origin);
      if (selectedBefore > (ui.continuous ? ui.sites.size : ui.picked.size)) notify('有页面已关闭或暂时无法记录，请确认选择。','warning');
      if (ui.continuous && (choicesChanged || !ui.coverage)) updateCoverage();
    }
    if (!ui.route && next.exportTask && next.exportTask.id !== ui.dismissed) ui.mode = next.exportTask.mode;
  } catch (err) { if (request === refreshId) ui.stateError = err.message; }
  finally { if (request === refreshId) { refreshing = false; render(); } }
}
// Action errors stay until the next action; confirmations fade so they never outlive their screen.
function notify(text, tone) {
  ui.message = text; ui.notice = text; ui.tone = tone;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { if (ui.message === text) { ui.message = ''; render(true); } }, 4000);
}
function showMessage() {
  const message = ui.stateError || ui.message;
  if (!message) return null;
  const tone = !ui.stateError && ui.message && ui.message === ui.notice ? ui.tone : 'warning';
  return el('p', { className:`message ${tone}`, textContent:message });
}
// Only a successful start persists this choice in the worker. Backing out of
// configuration must not silently enable screen capture for the shortcut.
function setVideo(on) { ui.video = on; render(true); }
async function focusTab(id) {
  try {
    const tab = await chrome.tabs.get(id);
    await chrome.windows.update(tab.windowId, { focused:true });
    await chrome.tabs.update(id, { active:true }); window.close();
  } catch { ui.message='页面已关闭。'; await refresh(); }
}
// Each home entry only picks the flow; recording starts from its configuration page.
function openConfig(continuous) {
  ui.continuous = continuous; ui.multi = true; ui.video = savedVideo; ui.query = ''; ui.coverage = null; ui.coverageOpen = false;
  lastCandidatesAt = 0; candidates = []; navigate('config'); refresh(true);
}
async function updateCoverage() {
  const request = ++coverageId;
  if (!ui.continuous || ui.route !== 'config') return;
  const origins = [...ui.sites];
  ui.coverage = null;
  if (!origins.length) { ui.coverageOpen = false; render(); return; }
  render();
  try {
    const coverage = await call('coverage', { origins });
    if (request !== coverageId || ui.route !== 'config') return;
    ui.coverage = coverage; render(true);
  } catch (err) {
    if (request === coverageId && ui.route === 'config') { ui.message = err.message; render(true); }
  }
}
function homeView() {
  const entry = (continuous,label,description) => el('button',{
    type:'button',className:'entry',id:continuous?'entry-continuous':'entry-manual',
    disabled:ui.busy,onclick:()=>openConfig(continuous)
  },el('span',{className:continuous?'mode-symbol loop':'mode-symbol single','aria-hidden':'true'}),
    stack(p(label,'entry-title'),p(description,'medium muted')),icon('chevron'));
  const shortcut = shortcuts['toggle-recording'];
  return [brand(),
    el('div',{className:'mode-list'},
      entry(false,'单次录制',`选定页面，最长 ${state.limits.minutes} 分钟`),
      entry(true,'持续录制',`按站点记录，保留最近 ${state.limits.videoKeepMinutes} 分钟`)),
    shortcut ? el('p',{className:'shortcut small muted'},
      savedVideo?'单次录制 · 含画面和声音':'开始或停止单次录制',el('kbd',{textContent:shortcut})) : null];
}
function siteCandidates() {
  const groups = new Map();
  for (const c of candidates) {
    if (!c.origin) continue;
    if (!groups.has(c.origin)) groups.set(c.origin, { origin:c.origin, title:host(c.origin), url:c.origin, ready:0, current:false, count:0 });
    const site = groups.get(c.origin); site.count++; if(c.available) site.ready++; site.current ||= c.current;
  }
  return [...groups.values()].map(s => ({...s, available:s.ready > 0, reason:s.ready?`${s.ready} 个页面可记录${s.ready<s.count?` · ${s.count-s.ready} 个未就绪`:''}`:'页面未就绪，请刷新后重试'}));
}
function coverageDetails() {
  if (!ui.sites.size) return null;
  if (!ui.coverage) return null;
  const { selected, waiting, unready } = ui.coverage;
  if (selected.length===1 && !waiting.length && !unready.length) return null;
  const group = (items, label) => items.map(t => el('p', {className:'small ellipsis', title:displayUrl(t.url), textContent:`${label} · ${t.title || displayUrl(t.url)}`}));
  const summary = [`将记录 ${selected.length} 个页面`, waiting.length && `${waiting.length} 个等待`, unready.length && `${unready.length} 个未就绪`].filter(Boolean).join('，');
  return el('details', {open:ui.coverageOpen, className:'coverage', ontoggle:e => { if (e.target.isConnected) ui.coverageOpen = e.target.open; }},
    el('summary',{id:'coverage-summary',textContent:summary}),
    el('div',{className:'coverage-pages'},...group(selected,'记录'),...group(waiting,'等待'),...group(unready,'未就绪')));
}
function videoHint(picked) {
  if (!ui.video || !picked.size) return null;
  const here = state.pageReady && picked.has(ui.continuous ? state.origin : tabId);
  if (ui.continuous) return p(here ? '只录当前页，可在其他录制页切换。' : '在已选站点点插件图标开启录屏。','small muted');
  if (!here) return p('在选中的页面点插件图标，逐页开启录屏。','small muted');
  return picked.size > 1 ? p('当前页会录屏。其他页面需逐页点插件图标。','small muted') : null;
}
function configView() {
  // Internal browser pages cannot be recorded. Explain only the one the
  // user is on; leave the list free of unrelated tools and settings tabs.
  const choices = ui.continuous ? siteCandidates() : candidates.filter(c=>c.origin || c.current);
  const picked = ui.continuous ? ui.sites : ui.picked;
  const limit = state.limits.tabs, unit = ui.continuous?'站点':'页面';
  const label = `搜索${unit}或网址`;
  const search = el('input', { id:'search', type:'search', placeholder:label, value:ui.query, 'aria-label':label,
    'aria-controls':'candidates', oninput:e => { ui.query=e.target.value; document.getElementById('candidates').scrollTop=0; render(true); } });
  const query = ui.query.trim().toLowerCase();
  const visible = choices.filter(c => `${c.title} ${ui.continuous ? c.origin : displayUrl(c.url)}`.toLowerCase().includes(query));
  const list = el('div', { className:'picker', id:'candidates', role:'group', 'aria-label':unit+'列表' });
  const keyOf = c => ui.continuous ? c.origin : c.tabId;
  for (const c of visible) {
    const key = keyOf(c), on = picked.has(key);
    const disabled = !c.available || (!on && picked.size >= limit);
    const descriptionId = `candidate-description-${key}`;
    const input = el('input', { type:'checkbox', checked:on, disabled:disabled || ui.busy, id:`candidate-${key}`, 'aria-label':c.title || c.label || '未命名页面', 'aria-describedby':descriptionId,
      onchange:() => { if (input.checked) picked.add(key); else picked.delete(key); ui.message=''; if (ui.continuous) updateCoverage(); else render(true); } });
    const reason = !ui.continuous && c.origin && !c.ready ? '刷新后再试' : c.reason;
    const subtitle = [c.current ? `当前${unit}` : '', !c.available || ui.continuous ? reason : '', ui.continuous || !c.origin ? '' : displayUrl(c.url).replace(/^https?:\/\//,'').replace(/\/$/,'')].filter(Boolean).join(' · ');
    list.append(el('label', { className:'candidate', title:ui.continuous ? c.origin : displayUrl(c.url) }, input, el('div', { className:'grow' },
      p(c.title || c.label || '未命名页面', 'candidate-title ellipsis'), el('p', { id:descriptionId, className:'small muted ellipsis', textContent:subtitle }))));
  }
  if (!visible.length) list.append(p(!lastCandidatesAt?(ui.stateError?'未能读取页面':'正在读取页面…'):query?`没有匹配的${unit}`:`暂无可选择的${unit}`,'empty'));
  const hidden = picked.size - visible.filter(c => picked.has(keyOf(c))).length;
  const startDisabled = !picked.size || !lastCandidatesAt || Boolean(ui.stateError);
  const showAll = el('button',{id:'show-all',type:'button',className:'inline-action',textContent:'显示全部',disabled:ui.busy,onclick:()=>{
    ui.query=''; render(true); (document.getElementById('search') || app.querySelector('.nav')).focus();
  }});
  return [nav(ui.continuous?'持续录制':'单次录制', () => { ++coverageId; ui.multi=false; navigate('home'); }),
    ui.continuous ? p(`同站新页面自动加入，最多同时录 ${limit} 页`,'small muted') : null,
    (choices.length > 1 || ui.query || document.activeElement?.id==='search') ?
      el('div',{className:'search'},icon('search'),search) : null,
    choices.length>1 || query ? row(p(`已选${unit}  ${picked.size} / ${limit}`,'medium semibold grow'),
      query && lastCandidatesAt ? [p(hidden?`${hidden} 个已选项未显示`:`${visible.length} 个结果`,'small muted'),showAll] :
      picked.size===limit?p('已达上限','small muted'):null) : null,
    list,
    el('div', { className:'picker-footer' },el('div',{className:'divider'}),
      ui.continuous ? coverageDetails() : null,
      setting('录制视频和页面声音',ui.video,setVideo,{id:'video'}),
      videoHint(picked),
      button(ui.busy?'正在启动…':ui.continuous?'开启持续录制':'开始录制',()=>run(start),'primary',startDisabled,'start'))];
}
async function start() {
  const result = ui.continuous ? await call('continuous-on', { origins:[...ui.sites], video:ui.video })
    : await call('start', { tabIds:[...ui.picked], video:ui.video });
  savedVideo = ui.video;
  ui.route=null; ui.mode=ui.continuous?'continuous':'manual'; ui.multi=false; ui.query='';
  if (result.problems?.length) ui.message=result.problems.join('；');
}
function metrics(t = {}) {
  const count=state.markers?.length || 0;
  const marked=ui.message && ui.message===ui.notice && ui.tone==='success';
  const values=[[t.errors||0,'页面报错'],[t.failedRequests||0,'失败请求'],[count,'已标记']];
  return el('div',{className:'metric-grid'},...values.map(([value,label],i)=>
    el('div',{className:'metric'+(i===2&&marked?' mark-confirmed':'')},el('strong',{textContent:value}),p(label,'small muted'))));
}
function markerControl(enabled) {
  if (!enabled) return null;
  if (state.markers?.length >= 200) return p('标记已达上限（200 个）','small muted');
  const submit = () => run(async () => {
    const mark = await call('mark',{note:ui.markerNote.trim()});
    ui.markerNote = '';
    notify(`已标记 ${hhmm(mark.t)}`, 'success');
  });
  const input = el('input',{id:'marker-note',className:'text-input',placeholder:'标记说明（可选）',value:ui.markerNote,maxLength:500,'aria-label':'标记说明',
    oninput:e=>{
      ui.markerNote=e.target.value;
      const control=document.getElementById('stop-recording');
      if(control)control.textContent=stopLabel();
    },
    onkeydown:e=>{if (e.key==='Enter' && !e.repeat && !e.isComposing && e.keyCode!==229) { e.preventDefault(); submit(); }}});
  const mark=button('标记',submit,'secondary',false,'mark-problem');
  const shortcut=shortcuts['mark-problem'];
  mark.title=shortcut?`标记此刻  ${shortcut}`:'标记此刻';
  mark.setAttribute('aria-description',mark.title);
  return el('div',{className:'marker-row'},input,mark);
}
function members() {
  const s = state.session;
  return el('div',{className:'card member-list'},...s.members.map(m => {
    const labels = {recording:'录屏中',done:'已录视频',waiting:'待授权',limit:'未录视频',off:'未录视频'};
    const here = m.tabId === tabId, title = m.title || m.label;
    const name = here ? `当前 · ${title}` : title;
    const page = !here && !m.closed ?
      el('button',{type:'button',disabled:ui.busy,id:`visit-${m.tabId}`,className:'member-link member-name grow ellipsis',
        title:`切换到 ${title}`, textContent:name,onclick:()=>focusTab(m.tabId)}) :
      el('p',{className:'member-name grow ellipsis',textContent:name,title});
    let status = m.closed ? badge('页面已关闭') : s.video ? badge(labels[m.video],m.video==='recording'?'recording':'') : null;
    if(m.video==='waiting'&&!m.closed) status=el('button',{type:'button',id:`authorize-${m.tabId}`,disabled:ui.busy,className:'badge warning',textContent:here?'重试录屏':'切换去授权',
      'aria-label':here?'重试此页录屏':`切换到${title}，再打开插件授权录屏`,
      title:'切换页面后，点击插件图标授权录屏',onclick:()=>here?run(()=>call('video-authorize')):focusTab(m.tabId)});
    return row(page,status);
  }));
}
function manualView(other=false) {
  const s=state.session, full=s.members.length>=state.limits.tabs;
  const current = s.members.find(m=>m.tabId===tabId);
  const status=badge('单次录制中','recording');
  const recordingHeader=row(brand(),status);
  const videoIndicator=!s.video ? null : s.members.length===1 && current?.video==='waiting'
    ? el('button',{type:'button',disabled:ui.busy,className:'badge warning',textContent:'重试录屏',onclick:()=>run(()=>call('video-authorize'))})
    : s.members.length===1 && current?.video==='recording' ? badge('录屏中','recording') : null;
  if(other) return [row(brand(),p(mmss(Date.now()-s.startedAt),'medium elapsed'),status),identity(),p('当前页未录制','medium muted'),
    full?p(`已达到 ${state.limits.tabs} 个页面的上限`,'medium muted'):!state.pageReady?p(state.origin?'先刷新此页面，再打开插件加入录制。':'此页面不支持记录。','medium muted'):
    s.video?p('加入后也会录下此页的画面和声音。','small muted'):null,
    button('加入录制',()=>run(async()=>{await call('join'); ui.route=null;}),'primary',full||!state.pageReady),
    button('查看录制页面',()=>navigate('recording','manual'),'secondary'),button('停止录制',()=>run(()=>stop('manual')),'text')];
  return [!s.isMember?nav('正在录制的页面',()=>navigate('other','manual')):recordingHeader,
    row(p(mmss(Date.now()-s.startedAt),'time elapsed'),p(`/ ${pad(state.limits.minutes)}:00`,'time-limit muted grow'),videoIndicator),
    s.members.length===1 && s.isMember ? identity() : members(),
    current?.videoError ? p(current.videoError,'small error') : null,
    s.members.some(m=>!m.closed && m.tabId!==tabId && m.video==='waiting')?p('切换到待授权的页面，再点插件图标开始录屏。','small muted'):null,
    metrics(s.totals),markerControl(s.isMember),button(stopLabel(),()=>run(()=>stop('manual')),'stop',false,'stop-recording')];
}
// Stopping goes straight to the review page; the popup keeps the task until it is exported.
function hasPendingMarker() {
  return ui.markerNote.trim() && (state.session?.isMember || state.continuous?.thisTabRecording) && (state.markers?.length || 0)<200;
}
function stopLabel() {
  if (hasPendingMarker()) return '标记并停止';
  return state.session ? '停止录制' : '停止并检查';
}
async function stop(which) {
  if (hasPendingMarker()) {
    await call('mark',{note:ui.markerNote.trim()});
    ui.markerNote='';
  }
  await call(which==='manual'?'stop':'continuous-off');
  ui.mode=which; ui.route=null;
  await openReview();
}
function continuousWindow(c) {
  const end = c.newest || c.stoppedAt || Date.now();
  const from = Math.max(c.oldest, (c.stoppedAt || end) - state.limits.videoKeepMinutes*60000);
  if (!c.oldest || from > end) return '暂无记录';
  if (end - from < 60000) return '不足 1 分钟';
  return `${hhmm(from)} — ${hhmm(end)}`;
}
function videoStatus(c) {
  if (!c.video || !c.active) return null;
  const here = c.videoTab?.tabId === tabId;
  const label = c.videoTab ? `录屏中 · ${here?'当前页':c.videoTab.title||c.videoTab.label}` : c.clipCount ? '录屏已停止' : '尚未录屏';
  const hint = c.videoTab ? (c.videoKeptMs ? `已录制 ${mmss(c.videoKeptMs)} · ${(c.videoBytes/1048576).toFixed(1)} MB` : '正在录制第一段视频') :
    c.thisTabRecording ? '可在此页开始录制画面和声音。' : '请在要录屏的记录页打开插件。';
  return el('div',{className:'card video-status'},row(icon(c.videoTab?'videoOn':'video'),
    el('div',{className:'grow'},el('p',{className:'medium semibold ellipsis',textContent:label,title:label}),p(hint,'small muted')),
    c.thisTabRecording&&!here?button(c.videoTab?'改录此页':'开始录屏',()=>run(()=>call('video-switch')),'secondary',false,'switch-video'):null),
    c.videoError?p(c.videoError,'small error'):null);
}
function continuousView() {
  const c=state.continuous;
  const notice = !c.inGroup ? '当前页面不在选中的站点内。' : !c.thisTabRecording ?
    !state.pageReady ? '刷新当前页面后再试。' : c.full ? '录制名额已满，空出后会自动加入当前页。' : '正在等待当前页面加入。' : '';
  return [row(brand(),badge(c.recording.length?'持续录制中':'等待页面',c.recording.length?'continuous':'warning')),
    row(p(continuousWindow(c),'window grow'),p(`保留最近 ${state.limits.videoKeepMinutes} 分钟`,'small muted')),
    el('div',{className:'card site-list'},...c.origins.map(o => row(icon('siteSmall'),el('p',{className:'medium semibold grow ellipsis',title:o.origin,textContent:o.host}),
      badge([`${o.count} 页`,o.waiting && `${o.waiting} 页等待`].filter(Boolean).join(' · '),o.count?'':'warning')))),
    notice?p(notice,'small muted'):null,
    videoStatus(c),c.recording.length?metrics(c.totals):null,markerControl(c.thisTabRecording),
    button(stopLabel(),()=>run(()=>stop('continuous')),'stop',false,'stop-recording')];
}
function summary(which=mode()) {
  const s=which==='manual'?state.session:state.continuous;
  const duration=which==='manual'?mmss(s.stoppedAt-s.startedAt):continuousWindow(s);
  const count=which==='manual'?s.members.length:s.pageCount;
  const videos=which==='manual'?s.videoTabs:s.clipCount;
  const video=videos?`已录 ${videos} 段视频`:s.video?'没有保存视频':'';
  return el('div',{className:'card summary'},row(p(which==='manual'?'单次录制':'持续录制','medium semibold grow'),p(duration,'small muted')),
    p([`${count} 个页面`,video].filter(Boolean).join(' · '),'medium muted'),p(`页面报错 ${s.totals.errors||0} · 失败请求 ${s.totals.failedRequests||0}`,'small'));
}
function stoppedView() {
  const s=subject();
  const empty = mode()==='continuous' && !s.oldest;
  return [brand(),el('h2',{textContent:empty?'没有录到内容':s.recovered?'已找回上次录制':'录制已停止'}),summary(),
    s.recovered&&s.stopReason==='restart'?p('已恢复到上次保存的位置，最后一段内容可能缺失。','small muted'):null,
    ...(s.members||[]).filter(m=>m.videoError).map(m=>p(m.videoError,'small error')),
    s.stopReason==='auto'?p(`已到 ${state.limits.minutes} 分钟，自动停止`,'small muted'):null,
    empty?p('放弃后可重新选择页面。','small muted'):null,
    actions(!empty?button(state.reviewOpen?'回到检查页':'检查并导出',()=>run(openReview),'primary',false,'open-review'):null,
      button('放弃这次录制',()=>navigate('discard'),empty?'secondary':'text'))];
}
async function openReview() {
  await call('prepare-review',{mode:mode()});
}
async function dismissTask() {
  ui.dismissed=state.exportTask?.id; await chrome.storage.session.set({dismissedExportId:ui.dismissed});
}
async function retryExport() {
  ui.mode=mode();ui.route='exporting';render(true);
  try {
    await call(state.exportTask?.reviewId?'export-reviewed':ui.mode==='manual'?'export':'export-range',{id:state.exportTask?.reviewId,retry:true});
    ui.route=null;
  } catch(err) {
    ui.route=null;
    throw err;
  }
}
function exportView(failed=false) {
  if(!failed)return [brand(),el('div',{className:'success-block'},el('div',{className:'spinner','aria-hidden':'true'}),el('h3',{textContent:'正在导出…'}))];
  return [brand(),el('h3',{textContent:'下载未完成'}),
    p(ui.stateError||ui.message||state.exportTask?.error,'small muted'),actions(button('重试导出',()=>run(retryExport)),button('返回检查页',()=>run(async()=>{await dismissTask();ui.route='stopped';await openReview();}),'quiet'))];
}
async function reset(discard) {
  const which=mode();await call(which==='manual'?'close':'continuous-close',{discard});
  ui.markerNote='';ui.route=null;ui.mode=null;ui.continuous=false;ui.multi=false;ui.picked=new Set(state.pageReady?[tabId]:[]);ui.sites=new Set(state.origin?[state.origin]:[]);
}
function discardView() {
  return [brand(),el('h3',{textContent:'放弃这次录制？'}),p('录制内容和说明将永久删除。','muted'),
    button('取消',()=>navigate('stopped'),'secondary'),button('放弃',()=>run(()=>reset(true)),'danger')];
}
function replaceAround(parent, keep, children) {
  const index = children.indexOf(keep);
  for (const child of [...parent.childNodes]) if (child !== keep) child.remove();
  parent.prepend(...children.slice(0, index));
  parent.append(...children.slice(index + 1));
}
function render(force=false) {
  const current=route();
  if(app.dataset.view&&app.dataset.view!==current&&ui.message===ui.notice)ui.message='';
  const message=ui.stateError||ui.message;
  // Ignore sampling-only changes; keep native editing state when other content changes.
  const data=['stopped','discard','exporting','exportError'].includes(current)
    ?{run:subject(),task:state?.exportTask,reviewOpen:state?.reviewOpen}
    :state&&{tabId:state.tabId,title:state.title,url:state.url,origin:state.origin,pageReady:state.pageReady,markers:state.markers,
      session:state.session&&{...state.session,totals:{errors:state.session.totals.errors,failedRequests:state.session.totals.failedRequests}},
      continuous:state.continuous&&{...state.continuous,newest:continuousWindow(state.continuous)}};
  const next=JSON.stringify({current,data,video:ui.video,continuous:ui.continuous,multi:ui.multi,query:ui.query,
    picked:[...ui.picked],sites:[...ui.sites],loadingCandidates:!lastCandidatesAt,coverage:ui.coverage,message,busy:ui.busy,candidates:current==='config'?candidates:null});
  if(!force&&next===signature){for(const t of app.querySelectorAll('.elapsed'))if(state?.session)t.textContent=mmss(Date.now()-state.session.startedAt);return;}
  signature=next;
  const focused=document.activeElement, focusId=focused?.id || pendingFocus, position=typeof focused?.selectionStart==='number'?[focused.selectionStart,focused.selectionEnd]:null;
  const changedView=app.dataset.view&&app.dataset.view!==current;
  if(focusId)pendingFocus=focusId;
  const scrolling = ['#candidates','.coverage-pages','.site-list','.member-list'];
  const scroll = scrolling.map(selector=>[selector,app.querySelector(selector)?.scrollTop || 0]);
  if (!changedView && app.querySelector('.coverage')) ui.coverageOpen = app.querySelector('.coverage').open;
  let children;
  switch(current){
    case 'home':children=homeView();break;case 'config':children=configView();break;
    case 'recording':children=manualView();break;case 'other':children=manualView(true);break;
    case 'continuous':children=continuousView();break;case 'stopped':children=stoppedView();break;
    case 'exporting':children=exportView();break;case 'exportError':children=exportView(true);break;
    case 'discard':children=discardView();break;
    default:children=[brand(),p(message?'无法读取记录':'正在读取记录…','muted'),message?button('重试',()=>refresh(true),'secondary'):null];
  }
  app.dataset.view=current;app.setAttribute('aria-busy',ui.busy?'true':'false');
  children=children.filter(Boolean);
  // A successful mark changes the counter in place. Leave the live
  // announcement intact without moving the input or the stop button.
  const marked=message && message===ui.notice && ui.tone==='success' && ['recording','continuous'].includes(current);
  if(message&&!marked&&current!=='exportError'){
    if (['recording','continuous','config'].includes(current)) children.splice(1,0,showMessage());
    else children.push(showMessage());
  }
  const input=!changedView&&app.querySelector('#search, #marker-note');
  const nextSection=input&&children.find(child=>child.querySelector(`#${input.id}`));
  if(nextSection){
    // Keep the field AND its parent connected: detaching either cancels native
    // composition. Avoid rewriting an unchanged value or restoring its selection.
    const section=input.parentElement, replacement=nextSection.querySelector(`#${input.id}`);
    if(input.id==='search' && input.value!==replacement.value)scroll[0][1]=0;
    if(input.value!==replacement.value)input.value=replacement.value;
    input.readOnly=ui.busy;
    replaceAround(section,input,[...nextSection.childNodes].map(child=>child===replacement?input:child));
    replaceAround(app,section,children.map(child=>child===nextSection?section:child));
  }else app.replaceChildren(...children);
  for(const n of app.querySelectorAll('button'))if(!n.id)n.id=`control-${n.textContent}`;
  if (ui.busy && pendingJob) {
    const control=document.getElementById(pendingJob);
    if (control?.matches('button.btn')) {
      control.prepend(el('span',{className:'spinner','aria-hidden':'true'}));
    }
  }
  for (const [selector,offset] of scroll) {
    const panel=app.querySelector(selector);
    if (panel && offset) panel.scrollTop=offset;
  }
  if(focusId){const n=document.getElementById(focusId);if(n&&!n.disabled){if(n!==document.activeElement){n.focus({preventScroll:true});if(position&&n.setSelectionRange)try{n.setSelectionRange(...position);}catch{}}pendingFocus=null;}}
  if(changedView&&!ui.busy&&!app.contains(document.activeElement)){
    const heading=app.querySelector('h2,h3') || app.querySelector('h1,.nav');
    if (heading) { if (heading.tagName!=='BUTTON') heading.tabIndex=-1; heading.focus({preventScroll:true}); }
    pendingFocus=null;
    window.scrollTo(0,0);
  }
  const exportError=current==='exportError'?`导出未完成。${state.exportTask?.error||ui.message||'记录已保留，可以重试。'}`:'';
  const announcement=exportError||message||(current==='exporting'?'正在导出，整理记录与附件':changedView?({recording:'单次录制已开始',continuous:'持续录制已开始',stopped:'录制已停止，等待导出'}[current]||''):'');
  const announcer=document.getElementById('announcements');
  // One persistent live region; incidental redraws must not repeat its message.
  if(announcer.textContent!==announcement){
    const urgent=exportError||(ui.message&&ui.message!==ui.notice)||(!state&&ui.stateError);
    announcer.setAttribute('aria-live',urgent?'assertive':'polite');
    announcer.textContent=announcement;
  }
}

// Video authorization only matters while a recording is active; the popup
// already surfaces a re-authorize control. Never block the first render on it:
// a swallowed wake-up message would otherwise stall the popup forever.
call('video-authorize').catch(err => {
  if ((state?.session?.active && state.session.video) || (state?.continuous?.active && state.continuous.video)) { ui.message=err.message; render(true); }
});
await refresh();
setInterval(()=>refresh(),1000);
