const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const id = params.get('id'), tabId = Number(params.get('tab'));
let draft, result, busy = false, switchingRange = false, reopening = false, saveQueue = Promise.resolve(), previewTimer, version = 0, savedVersion = 0;
let contentVersion = 0, previewVersion = -1, observedTask, previewError = '';
let editing, editorSource, editorTrigger, dragStart, dragClient, history = [], editorBusy = false, editorConflict = false;
let progressTimer, exportTimer, checkingExport = false, openingEditor = false;
let mediaItems = [], rememberQueue = Promise.resolve(), rememberVersion = 0;
const exportReadError = '暂时无法确认导出进度，正在重新连接。请勿重复导出。';
const canvas = $('editor-canvas'), context = canvas.getContext('2d');
const baseCanvas = document.createElement('canvas'), baseContext = baseCanvas.getContext('2d');
const time = t => new Date(t).toLocaleTimeString('zh-CN', { hour12:false });
async function call(name, options = {}) {
  const response = await chrome.runtime.sendMessage({ type:'command', name, tabId, options:{ id, ...options } });
  if (!response?.ok) throw new Error(response?.error || '插件后台未响应，请重新打开检查页。');
  return response.result;
}
function error(err) {
  if(result){$('result-error').textContent=err.message || String(err);$('result-error').hidden=false;return;}
  $('error').textContent=err.message || String(err);$('error').hidden=false;updateButton();
  if($('image-editor').open){$('editor-error').textContent=err.message || String(err);$('editor-error').hidden=false;}
}
function announce(text) { $('announcements').textContent=text; }
function updateButton() {
  const pending=busy || switchingRange || Boolean(result) || savedVersion!==version || previewVersion!==contentVersion;
  $('export').hidden=!$('retry').hidden && !busy;
  $('editing-again').hidden=!draft?.standalone || Boolean(result);
  $('export').disabled=pending || !draft?.reviewed;
  // Show progress only when waiting is perceptible. Keep a single label in
  // the existing button and never override the actual download state.
  const waiting=pending && !busy && !switchingRange && !result && $('error').hidden &&
    $('retry-preview').hidden && $('retry-save').hidden;
  if(!waiting){
    clearTimeout(progressTimer);progressTimer=null;
    if(!busy && !result)$('export').textContent='导出 ZIP';
  }else if(!progressTimer){
    progressTimer=setTimeout(()=>{
      $('export').textContent=savedVersion!==version?'正在保存…':'更新预览中…';
    },700);
  }
  $('reviewed').disabled=pending;
  $('retry').disabled=pending || !draft?.reviewed;
  const hint=$('export-hint');
  $('body-warning').hidden=Boolean(result);
  // Routine progress should not move the controls while the user is typing.
  hint.textContent=!$('error').hidden ? $('error').textContent : '';
  $('save-status').className=$('retry-save').hidden?'sr-only':'small error';
  $('preview-status').className=$('retry-preview').hidden?'sr-only':'small error';
  hint.hidden=Boolean(result) || !hint.textContent;
  if(draft) updateMediaControls();
}
function settings() {
  return { note:draft.note, expected:draft.expected, redactions:draft.redactions, includeBodies:draft.includeBodies,
    includedShots:[...draft.includedShots], includedVideos:[...draft.includedVideos],
    markerEdits:{...(draft.markerEdits||{})}, removedMarkers:[...(draft.removedMarkers||[])] };
}
function save(changes = settings()) {
  const current=++version;
  const contentChanged=Object.keys(changes).some(k=>k!=='reviewed');
  if(contentChanged){
    contentVersion++;
    if(draft.standalone)draft.editedAgain=true;
    $('preview-status').textContent='正在更新预览…';
    $('retry-preview').hidden=true;
    $('report-section').setAttribute('aria-busy','true');
  }
  draft.reviewed=Object.keys(changes).length===1 && changes.reviewed===true;
  if(!draft.reviewed)$('retry').hidden=true;
  if(contentChanged){$('result').hidden=true;result=null;}
  $('reviewed').checked=draft.reviewed; updateButton();
  $('save-status').textContent='正在保存到本机…';
  const pending=Object.keys(changes).every(k=>k==='reviewed')?saveQueue:saveQueue.catch(()=>{});
  // Coalesce only full form updates waiting behind a previous disk write.
  // Masks, confirmation and range changes are separate operations.
  const fullForm = 'note' in changes && !changes.shotEdit;
  saveQueue=pending.then(async()=>{
    if(fullForm && current!==version && !switchingRange) return;
    const response=await call('save-review',{changes});
    savedVersion=current;
    if(response.snapshotChanged && response.draft){
      draft=response.draft;
      renderPeriod();renderRangePicker();renderMarkers();renderMedia();
    }
    if(current===version){draft.reviewed=response.reviewed;$('reviewed').checked=draft.reviewed;$('save-status').textContent=draft.standalone?'已暂存':'已保存到本机';$('retry-save').hidden=true;$('error').hidden=true;updateButton();}
  });
  saveQueue.catch(err=>{
    if(current!==version)return;
    draft.reviewed=false;$('reviewed').checked=false;
    $('report-section').setAttribute('aria-busy','false');
    clearTimeout(previewTimer);
    $('save-status').textContent='保存失败，修改仍在此页。';
    $('preview-status').textContent='保存后才能更新预览。';
    $('retry-save').hidden=false;
    renderRangePicker();error(err);
  });
  if(contentChanged){clearTimeout(previewTimer);previewTimer=setTimeout(refreshPreview,250);}
  return saveQueue;
}
async function refreshPreview() {
  const completed = result;
  const current=contentVersion;
  $('preview-status').textContent='正在更新预览…';
  $('retry-preview').hidden=true;
  updateButton();
  try {
    await saveQueue;
    if(current!==contentVersion || completed!==result)return;
    const next=await call('preview-review');
    if(current!==contentVersion || completed!==result)return;
    $('report-section').setAttribute('aria-busy','false');
    $('network-preview').textContent=next.networkCsv || '';
    $('network-details').hidden=!next.networkCsv;
    $('ai-preview').textContent=next.aiText || '';
    $('ai-details').hidden=!next.aiText;
    $('report').textContent=next.markdown;
    const view=$('report-view'), jump=$('report-jump');
    const fragment=document.createDocumentFragment();
    for(const node of renderMarkdown(next.markdown))fragment.append(node);
    view.replaceChildren(fragment);
    const sections=view.querySelectorAll(':scope > h4');
    jump.replaceChildren(new Option('跳至章节',''),new Option('报告开头','top'));
    sections.forEach((section,i)=>jump.add(new Option(section.textContent,String(i))));
    jump.hidden=view.hidden || !sections.length;
    $('file-count').textContent=`（${next.files.length}）`;
    $('file-list').replaceChildren(...next.files.map(name=>{const li=document.createElement('li');li.textContent=name;return li;}));
    if($('error').textContent===previewError)$('error').hidden=true;
    if($('result-error').textContent===previewError)$('result-error').hidden=true;
    previewError='';
    previewVersion=current;$('preview-status').textContent=result?'已导出的报告':'预览已更新';updateButton();
  } catch(err){
    if(current!==contentVersion || completed!==result || busy || savedVersion!==version)return;
    previewError=err.message;
    $('report-section').setAttribute('aria-busy','false');
    $('preview-status').textContent=result?'无法读取已导出的报告。':'预览未更新，暂时不能导出。';
    $('retry-preview').hidden=false;$('retry-preview').disabled=false;
    error(err);
  }
}
$('retry-save').onclick=()=>save();
$('retry-preview').onclick=()=>refreshPreview();
function element(tag, className, text) {const n=document.createElement(tag);if(className)n.className=className;if(text)n.textContent=text;return n;}
// Renders the subset of Markdown that report.js writes. Built from text nodes only:
// recorded page content must never become markup.
function renderMarkdown(markdown) {
  const lines=markdown.split('\n'), out=[];
  const inline=text=>{
    const parts=[], pattern=/(?<!\*)\*\*(?!\*)([^*]+)\*\*(?!\*)|`([^`]+)`/g;let last=0,m;
    while((m=pattern.exec(text))){parts.push(text.slice(last,m.index),m[1]?element('strong','',m[1]):element('code','',m[2]));last=pattern.lastIndex;}
    parts.push(text.slice(last));return parts.filter(x=>x!=='');
  };
  const block=(tag,text)=>{const n=element(tag);n.append(...inline(text));return n;};
  const cells=row=>row.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(c=>c.trim().replace(/\\\|/g,'|'));
  const special=line=>/^(`{3,}|#{1,4} |> |\| |- |\d+\. )/.test(line);
  for(let i=0;i<lines.length;){
    const raw=lines[i], line=raw.trim();
    if(!line){i++;continue;}
    const fence=line.match(/^`{3,}/);
    if(fence){
      const indent=raw.length-raw.trimStart().length, body=[];
      for(i++;i<lines.length&&lines[i].trim()!==fence[0];i++)body.push(lines[i].replace(new RegExp(`^ {0,${indent}}`),''));
      i++;const pre=element('pre');pre.append(element('code','',body.join('\n')));out.push(pre);continue;
    }
    const heading=line.match(/^(#{1,4}) (.*)$/);
    if(heading){out.push(block(`h${heading[1].length+2}`,heading[2]));i++;continue;}
    if(line.startsWith('> ')){
      const quote=element('blockquote');
      for(;i<lines.length&&lines[i].trim().startsWith('> ');i++)quote.append(block('p',lines[i].trim().slice(2)));
      out.push(quote);continue;
    }
    if(line.startsWith('| ')&&/^\|\s*---/.test(lines[i+1]?.trim()||'')){
      const table=element('table'),head=element('tr');
      for(const c of cells(line))head.append(block('th',c));
      table.append(element('thead'));table.firstChild.append(head);const body=element('tbody');
      for(i+=2;i<lines.length&&lines[i].trim().startsWith('|');i++){const tr=element('tr');for(const c of cells(lines[i]))tr.append(block('td',c));body.append(tr);}
      table.append(body);const wrap=element('div','table-wrap');wrap.append(table);out.push(wrap);continue;
    }
    const item=line.match(/^(- |(\d+)\. )(.*)$/);
    if(item){
      const list=element(item[2]?'ol':'ul');if(item[2])list.start=Number(item[2]);
      for(;i<lines.length;i++){const m=lines[i].trim().match(/^(- |(\d+)\. )(.*)$/);if(!m||Boolean(m[2])!==Boolean(item[2]))break;list.append(block('li',m[3]));}
      out.push(list);continue;
    }
    const paragraph=element('p');
    for(let first=true;i<lines.length&&lines[i].trim()&&(first||!special(lines[i].trim()));i++,first=false){
      if(!first)paragraph.append(element('br'));paragraph.append(...inline(lines[i].trim()));
    }
    out.push(paragraph);
  }
  return out;
}
$('report-jump').onchange=event=>{
  const jump=event.currentTarget, view=$('report-view');
  if(!jump.value)return;
  const target=jump.value==='top'?view:view.querySelectorAll(':scope > h4')[Number(jump.value)];
  jump.value='';
  if(!target)return;
  view.scrollTop=target===view?0:view.scrollTop+target.getBoundingClientRect().top-view.getBoundingClientRect().top-8;
  view.scrollIntoView({block:'nearest'});
  target.tabIndex=target===view?0:-1;
  target.focus({preventScroll:true});
};
for(const [button,rendered] of [['show-rendered',true],['show-raw',false]]){
  $(button).onclick=()=>{
    $('report-view').hidden=!rendered;$('report').hidden=rendered;
    $('report-jump').hidden=!rendered || !$('report-jump').options.length;
    $('show-rendered').setAttribute('aria-pressed',String(rendered));$('show-raw').setAttribute('aria-pressed',String(!rendered));
  };
}
function cleanSummary(text, max = 36) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (globalThis.__epicRecapPrivacy) s = globalThis.__epicRecapPrivacy.redactText(s);
  const extra = (draft?.redactions || '').split('\n').map(v => v.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const word of extra) s = s.split(word).join('******');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
function shortPath(u) {
  try { const x = new URL(u); return x.pathname + x.search; } catch { return u || ''; }
}
function shotReason(part, shot) {
  const removed = new Set(draft.removedMarkers || []);
  const marker = (draft.snapshot.markers || []).find(m => !removed.has(m.id) && (m.shot === shot.id || m.id === shot.id));
  if (marker) {
    const raw = Object.hasOwn(draft.markerEdits || {}, marker.id) ? draft.markerEdits[marker.id] : marker.message;
    return { badge: '问题标记', tone: 'recording', detail: cleanSummary(raw || '问题发生在这里') };
  }
  const ev = (part.events || []).find(e => e.shot === shot.id);
  if (ev) {
    if (['error', 'rejection', 'resource-error'].includes(ev.type) || (ev.type === 'console' && ev.level === 'error')) {
      return { badge: '页面报错', tone: 'warning', detail: cleanSummary(ev.message || ev.url || '') };
    }
    if (ev.type === 'network' && ev.bizError) {
      return { badge: '业务异常', tone: 'warning', detail: cleanSummary(`${ev.method} ${shortPath(ev.url)}`) };
    }
    if (ev.type === 'network' && (!ev.status || ev.status >= 400)) {
      return { badge: '请求失败', tone: 'warning', detail: cleanSummary(`${ev.method} ${shortPath(ev.url)} (${ev.status || '失败'})`) };
    }
    if (ev.type === 'action') {
      const verb = ev.action === 'click' ? `点击 ${ev.target}` : ev.action === 'key' ? `按下 ${ev.key}` : ev.target || '';
      return { badge: '操作后', tone: '', detail: cleanSummary(verb) };
    }
    if (ev.type === 'navigation') return { badge: '页面跳转', tone: '', detail: cleanSummary(shortPath(ev.to)) };
    if (ev.type === 'page-load') return { badge: '打开页面', tone: '', detail: '' };
  }
  if ((draft.snapshot.switches || []).some(s => s.shot === shot.id)) return { badge: '切换标签页', tone: '', detail: '' };
  return shot.problem ? { badge: '异常瞬间', tone: 'warning', detail: '' } : { badge: '关键时刻', tone: '', detail: '' };
}
function renderPeriod() {
  const recording = draft.snapshot.recording;
  $('period').textContent = `${draft.snapshot.parts.length} 个页面 · ${time(recording.startedAt)} 至 ${time(recording.rangeEnd || recording.stoppedAt)}`;
}
function renderRangePicker() {
  const picker = $('range-picker');
  const recording = draft?.snapshot?.recording;
  const span = draft?.availableSpanMs ?? (recording ? (recording.rangeEnd || recording.stoppedAt) - recording.startedAt : 0);
  const show = Boolean(draft && draft.snapshot.mode === 'continuous' && !draft.standalone && !result && span > 5 * 60000);
  picker.hidden = !show;
  if (!show) return;
  const current = recording.rangeMinutes || 30;
  for (const btn of picker.querySelectorAll('button[data-minutes]')) {
    const mins = Number(btn.dataset.minutes);
    btn.hidden = mins !== 30 && mins !== current && mins * 60000 >= span;
    if(mins===30)btn.textContent=span<1800000?'全部记录':'最近 30 分钟';
    btn.setAttribute('aria-pressed', String(mins === current));
    btn.disabled = busy || switchingRange || Boolean(result);
  }
}
for (const btn of $('range-picker').querySelectorAll('button[data-minutes]')) {
  btn.onclick = async () => {
    const mins = Number(btn.dataset.minutes);
    if (!draft || busy || switchingRange || result || (draft.snapshot.recording.rangeMinutes || 30) === mins) return;
    switchingRange = true;
    const status = $('range-status');
    status.hidden=false;
    status.textContent='正在读取所选时间段…';
    $('content').inert=true;
    renderRangePicker();
    const previousCount=draft.includedShots.length+draft.includedVideos.length;
    let rangeRequested=false;
    try {
      // Never discard unsaved text or mask edits by replacing the snapshot.
      await saveQueue;
      rangeRequested=true;
      await save({rangeMinutes: mins});
      const dropped=previousCount-draft.includedShots.length-draft.includedVideos.length;
      status.textContent=dropped>0 ? `已取消勾选时间范围外的 ${dropped} 个附件。切回后请重新选择。` : '';
      status.hidden=!dropped;
    } catch {
      status.textContent='未切换时间段，仍显示原来的记录。';
      if(rangeRequested){
        // A disconnected worker can fail after writing. Re-read before allowing export.
        const latest=await call('get-review').catch(()=>null);
        if(!latest || latest.id!==id){
          status.textContent='暂时无法核实导出范围，请重新打开检查页。';
          return;
        }
        draft=latest;
        for(const key of ['note','expected','redactions'])$(key).value=draft[key];
        $('include-bodies').checked=draft.includeBodies;
        draft.reviewed=false;$('reviewed').checked=false;
        renderPeriod();renderMarkers();renderMedia();
        if(latest.snapshot.recording.rangeMinutes===mins)status.textContent='已切换时间段，请重新检查附件。';
        savedVersion=version;
        saveQueue=Promise.resolve();
        $('retry-save').hidden=true;
        $('save-status').textContent=draft.standalone?'已暂存':'已保存到本机';
        clearTimeout(previewTimer);refreshPreview();
      }
    } finally {
      switchingRange=false;
      $('content').inert=false;
      renderRangePicker();updateButton();
      $('range-picker').querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    }
  };
}
function renderMarkers() {
  const all = draft?.snapshot?.markers || [];
  const section = $('markers-section');
  section.hidden = !all.length;
  if (!all.length) return;
  const removed = new Set((draft.removedMarkers || []).filter(id=>all.some(marker=>marker.id===id)));
  const edits = draft.markerEdits || {};
  const multi = draft.snapshot.parts.length > 1;
  const tabLabels = Object.fromEntries(draft.snapshot.parts.map(p => [String(p.tabId), p.label || p.meta?.title || '']));
  const nodes = [];
  for (const m of all) {
    if (removed.has(m.id)) continue;
    const item = element('div', 'marker-item');
    const head = element('div', 'marker-head');
    const titleText = `${time(m.t)}${multi && tabLabels[m.tab] ? ` · ${cleanSummary(tabLabels[m.tab],30)}` : ''}`;
    head.append(element('span', 'small semibold', titleText));
    const del = element('button', 'btn-link', '移除');
    del.type = 'button';
    del.disabled = busy || Boolean(result);
    del.setAttribute('aria-label',`移除 ${titleText} 的标记`);
    del.onclick = () => {
      draft.removedMarkers = [...new Set([...(draft.removedMarkers || []), m.id])];
      renderMarkers(); refreshMediaText(); save();
      $('restore-markers')?.focus({preventScroll:true});announce('已移除标记，相关截图的勾选不变。');
    };
    head.append(del);
    const input = document.createElement('input');
    input.type = 'text'; input.className = 'text-input'; input.maxLength = 500;
    input.id = `marker-edit-${m.id}`; input.placeholder = '补充说明';
    input.setAttribute('aria-label', `${time(m.t)} 的问题标记说明`);
    input.value = Object.hasOwn(edits, m.id) ? edits[m.id] : (m.message || '');
    input.disabled = busy || Boolean(result);
    input.oninput = () => {
      draft.markerEdits = { ...(draft.markerEdits || {}), [m.id]: input.value };
      refreshMediaText(); save();
    };
    item.append(head, input);
    nodes.push(item);
  }
  if (removed.size) {
    const restore = element('button', 'btn-link', `恢复已移除的标记（${removed.size}）`);
    restore.id='restore-markers'; restore.type = 'button'; restore.disabled = busy || Boolean(result);
    restore.onclick = () => {
      draft.removedMarkers = draft.removedMarkers.filter(id=>!removed.has(id));
      renderMarkers(); refreshMediaText(); save();
      document.getElementById(`marker-edit-${[...removed][0]}`)?.focus({preventScroll:true});
      announce('已恢复当前时间段内的标记。');
    };
    nodes.push(restore);
  }
  $('markers-list').replaceChildren(...nodes);
}
function updateMediaControls() {
  const selected=draft.includedShots.length+draft.includedVideos.length;
  const only=$('only-selected');
  if(!selected)only.checked=false;
  only.disabled=!selected || busy;
  $('clear-selection').disabled=!selected || busy || Boolean(result);
  const hasMedia=mediaItems.length>0;
  const showTools=Boolean(selected) && mediaItems.length>1 && !result;
  $('media-controls').hidden=!showTools;
  $('jump-media').hidden=!hasMedia;
  $('footer-summary').hidden=!hasMedia;
  $('footer-summary').textContent=selected?`已选 ${selected} 个附件`:'选择附件';
  $('attachment-count').textContent=selected?`已选 ${selected} / ${mediaItems.length}`:`（${mediaItems.length}）`;
  const hasVideo=mediaItems.some(m=>m.item.video);
  $('media-help').textContent=hasVideo?'仅导出勾选的附件。视频可能有声音，请先试听。':'仅导出勾选的截图';
  $('media-help').hidden=Boolean(result);
  const heading=hasVideo?'截图与视频':'截图';
  $('jump-media').textContent=heading;
  $('media-heading').textContent=heading;
  $('attachments-title').closest('section').hidden=!hasMedia;
  if(result)only.checked=false;
  for(const {card,checkbox,item,visual} of mediaItems){
    card.hidden=only.checked && !checkbox.checked;
    if(card.hidden && item.video && item.url) visual.pause();
    checkbox.disabled=busy || Boolean(result) || Boolean(!item.url && !checkbox.checked);
  }
}
$('only-selected').onchange=updateMediaControls;
$('clear-selection').onclick=()=>{
  draft.includedShots=[];draft.includedVideos=[];
  for(const {checkbox} of mediaItems)checkbox.checked=false;
  save();$('attachments-title').focus({preventScroll:true});
  announce('已取消全部勾选，截图上的遮挡仍保留。');
};
function refreshMediaText(){
  // Keep the video player and its position while text fields change.
  for(const {item,part,reasonRow,visual,title} of mediaItems){
    title.textContent=cleanSummary(part.meta.title || '未命名页面',120);
    title.hidden=draft.snapshot.parts.length===1;
    if(item.video)continue;
    visual.alt=`查看 ${time(item.t)} 的截图，${title.textContent}`;
    const reason=shotReason(part,item.shot);
    reasonRow.replaceChildren(element('span',`badge ${reason.tone}`.trim(),reason.badge));
    if(reason.detail)reasonRow.append(element('span','small muted ellipsis',reason.detail));
  }
}
function renderMedia() {
  const nodes=[];
  mediaItems=[];
  for(const part of draft.snapshot.parts){
    const media=[...part.shots.map(s=>({key:`${part.tabId}:${s.id}`,shot:s,url:draft.shotEdits[`${part.tabId}:${s.id}`]||s.dataUrl,t:s.t})),
      ...(part.video?.url||part.video?.error?[{key:String(part.tabId),video:true,url:part.video.url,t:part.video.startedAt,error:part.video.error}]:[]),
      ...(part.clips||[]).map(c=>({key:`clip:${c.id}`,video:true,url:c.url,t:c.startedAt,end:c.endedAt,error:c.error}))];
    for(const item of media){
      const card=element('article','media-item');
      const visual=element(!item.url?'p':item.video?'video':'img');
      if(item.url)visual.src=item.url;
      if(!item.url){visual.className='small error';visual.textContent=item.error;}
      else if(item.video){visual.controls=true;visual.preload='metadata';visual.playsInline=true;}
      else visual.loading='lazy';
      const caption=element('div','media-caption');
      if(!item.video && item.url){
        const thumb=element('button','shot-preview');
        thumb.type='button';thumb.id=`preview-${item.key}`;thumb.disabled=busy || Boolean(result);
        thumb.setAttribute('aria-haspopup','dialog');
        thumb.onclick=()=>openEditor(item,thumb).catch(error);
        thumb.append(visual);card.append(thumb);
        const edit=element('button','btn-link',draft.shotEdits[item.key]?'调整遮挡':'查看并遮挡');
        edit.type='button';edit.id=`edit-${item.key}`;edit.disabled=busy || Boolean(result);
        edit.setAttribute('aria-haspopup','dialog');
        edit.onclick=()=>openEditor(item,edit).catch(error);
        caption.append(edit);
      }else card.append(visual);
      const reasonRow=element('div','media-reason');
      if(!item.video)card.append(reasonRow);
      else if(item.t<draft.snapshot.recording.startedAt)card.append(element('p','small error','含所选时段之前的画面和声音。'));
      const label=element('label','check-line');
      const checkbox=element('input');checkbox.type='checkbox';checkbox.id=`media-${item.key}`;
      const list=item.video?'includedVideos':'includedShots';checkbox.checked=draft[list].includes(item.key);
      checkbox.disabled=busy || Boolean(result);
      checkbox.onchange=()=>{draft[list]=checkbox.checked?[...draft[list],item.key]:draft[list].filter(k=>k!==item.key);save();};
      const text=element('span','media-label',`${item.video?'视频':'截图'} · ${time(item.t)}${item.end?` 至 ${time(item.end)}`:''}`);
      const title=element('small');
      mediaItems.push({card,checkbox,part,item,visual,reasonRow,title});
      text.append(title);label.append(checkbox,text);caption.prepend(label);card.append(caption);
      nodes.push(card);
    }
  }
  refreshMediaText();updateMediaControls();
  $('media-list').replaceChildren(...nodes);
}
function syncBaseCanvas() {
  baseCanvas.width = canvas.width; baseCanvas.height = canvas.height;
  baseContext.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
  baseContext.drawImage(canvas, 0, 0);
}
function restoreBaseCanvas() {
  if (!baseCanvas.width || !baseCanvas.height) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.drawImage(baseCanvas, 0, 0);
}
function applyEditorZoom(mode) {
  for (const btn of document.querySelectorAll('.editor-toolbar button[data-zoom]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.zoom === mode));
  }
  if (mode === 'fit') {
    canvas.style.width = ''; canvas.style.height = ''; canvas.style.maxWidth = ''; canvas.style.maxHeight = '';
  } else {
    const scale = Number(mode) / 100;
    canvas.style.maxWidth = 'none'; canvas.style.maxHeight = 'none';
    canvas.style.width = `${Math.round(canvas.width * scale)}px`; canvas.style.height = 'auto';
  }
}
for (const btn of document.querySelectorAll('.editor-toolbar button[data-zoom]')) {
  btn.onclick = () => { if (!editorBusy) applyEditorZoom(btn.dataset.zoom); };
}
async function openEditor(item, trigger) {
  if(openingEditor || busy || result || switchingRange)return;
  openingEditor=true;
  try{
    const image=new Image();
    image.src=draft.shotEdits[item.key]||item.shot.dataUrl;
    await image.decode();
    if(!trigger.isConnected || busy || result || switchingRange)return;
    editing=item;editorTrigger=trigger;editorConflict=false;
    canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;
    context.drawImage(image,0,0);syncBaseCanvas();
    history=[];editorSource=image;
    $('precise').open=false;
    $('discard-confirm').hidden=true;
    applyEditorZoom('fit');lockEditor(false);
    $('editor-error').hidden=true;
    $('editor-status').textContent='';
    $('image-editor').showModal();
    $('editor-viewport').scrollTo(0,0);
    $('close-editor').focus();
  }finally{openingEditor=false;}
}
function lockEditor(value) {
  editorBusy=value;$('image-editor').setAttribute('aria-busy',String(value));canvas.setAttribute('aria-disabled',String(value));
  for(const control of $('image-editor').querySelectorAll('button,input'))control.disabled=value;
  $('undo-mask').disabled=value || !history.length;
  $('reset-image').disabled=value || !editing || history.at(-1)?.original!=null ||
    (!history.length && !draft.shotEdits[editing.key]);
  $('save-image').disabled=value || editorConflict;
  const selected=draft.includedShots.includes(editing?.key);
  const label=history.length?(selected?'保存修改':'保存并选中'):(selected?'完成':'选中截图');
  $('save-image').textContent=value?'正在保存…':label;
}
function mask(x,y,w,h) {
  if(editorBusy)return;
  const left=Math.max(0,Math.floor(Math.min(x,x+w))),top=Math.max(0,Math.floor(Math.min(y,y+h)));
  const width=Math.min(canvas.width,Math.ceil(Math.max(x,x+w)))-left,height=Math.min(canvas.height,Math.ceil(Math.max(y,y+h)))-top;
  if(width<1||height<1)return;
  history.push({left,top,width,height});
  restoreBaseCanvas();paintMask(history.at(-1));syncBaseCanvas();
  lockEditor(false);
  $('editor-status').textContent='已遮挡';
}
function paintMask({left,top,width,height}){
  context.fillStyle='#000';context.fillRect(left,top,width,height);
}
// Each undo step stores only its rectangle, never a full-resolution PNG.
function replayMasks(){
  context.clearRect(0,0,canvas.width,canvas.height);
  context.drawImage(editorSource,0,0);
  for(const action of history){
    if(action.original)context.drawImage(action.original,0,0);
    else paintMask(action);
  }
  syncBaseCanvas();lockEditor(false);
}
$('undo-mask').onclick=()=>{
  if(editorBusy || !history.length)return;
  history.pop();replayMasks();$('editor-status').textContent='已撤销上一步。';
};
function point(event){const rect=canvas.getBoundingClientRect();return{x:(event.clientX-rect.left)*canvas.width/rect.width,y:(event.clientY-rect.top)*canvas.height/rect.height};}
canvas.onpointerdown=e=>{if(editorBusy||e.button!==0||!e.isPrimary)return;dragStart=point(e);dragClient={x:e.clientX,y:e.clientY};canvas.setPointerCapture(e.pointerId);};
canvas.onpointermove=e=>{
  if(!dragStart||editorBusy||!e.isPrimary)return;
  const cur=point(e);
  restoreBaseCanvas();
  const left=Math.max(0,Math.min(dragStart.x,cur.x)),top=Math.max(0,Math.min(dragStart.y,cur.y));
  const width=Math.min(canvas.width,Math.max(dragStart.x,cur.x))-left,height=Math.min(canvas.height,Math.max(dragStart.y,cur.y))-top;
  if(width>=2&&height>=2){
    const rect=canvas.getBoundingClientRect();
    const lw=Math.max(1,2*canvas.width/Math.max(rect.width,1));
    context.fillStyle='rgba(0,0,0,0.55)';context.fillRect(left,top,width,height);
    context.strokeStyle='#fb7185';context.lineWidth=lw;context.strokeRect(left,top,width,height);
  }
};
canvas.onpointerup=e=>{
  if(!dragStart||!e.isPrimary)return;
  const start=dragStart,client=dragClient;
  dragStart=null;dragClient=null;
  restoreBaseCanvas();
  if(client&&Math.abs(e.clientX-client.x)<4&&Math.abs(e.clientY-client.y)<4){
    $('editor-status').textContent='拖动选择遮挡区域';
    return;
  }
  const end=point(e);mask(start.x,start.y,end.x-start.x,end.y-start.y);
};
canvas.onpointercancel=()=>{if(dragStart){restoreBaseCanvas();dragStart=null;dragClient=null;}};
$('mask-rectangle').onclick=()=>{
  const values=['x','y','w','h'].map(k=>$(`rect-${k}`));
  if(!values.every(n=>n.reportValidity()))return;
  const [x,y,w,h]=values.map(n=>Number(n.value)/100);
  if(x+w>1 || y+h>1){
    const invalid=values[x+w>1?2:3];
    invalid.setCustomValidity(x+w>1?'左侧位置和宽度相加不能超过 100%。':'顶部位置和高度相加不能超过 100%。');
    invalid.reportValidity();invalid.setCustomValidity('');return;
  }
  mask(x*canvas.width,y*canvas.height,w*canvas.width,h*canvas.height);
};
$('reset-image').onclick=async()=>{
  lockEditor(true);
  try{
    const image=new Image();image.src=editing.shot.dataUrl;await image.decode();
    history.push({original:image});replayMasks();
    $('editor-status').textContent='已恢复原图，可撤销。';
  }catch(err){error(err);}finally{lockEditor(false);}
};
function confirmDiscard(show){
  $('discard-confirm').hidden=!show;
  for(const child of $('image-editor').children)if(child.id!=='discard-confirm')child.inert=show;
  if(show)$('continue-edit').focus();
  else $('close-editor').focus();
}
$('close-editor').onclick=()=>{
  if(history.length)confirmDiscard(true);
  else $('image-editor').close();
};
$('continue-edit').onclick=()=>confirmDiscard(false);
$('discard-edit').onclick=()=>$('image-editor').close();
$('image-editor').oncancel=event=>{
  event.preventDefault();
  if(editorBusy)return;
  if(!$('discard-confirm').hidden)confirmDiscard(false);
  else $('close-editor').click();
};
$('image-editor').onclose=()=>{
  confirmDiscard(false);
  dragStart=null;dragClient=null;history=[];editorSource=null;editing=null;
  baseCanvas.width=canvas.width=0;
  editorTrigger?.focus();
};
$('image-editor').onkeydown=event=>{
  if(editorBusy || !$('discard-confirm').hidden)return;
  if((event.metaKey||event.ctrlKey) && event.key.toLowerCase()==='z' && event.target.tagName!=='INPUT'){
    event.preventDefault();$('undo-mask').click();return;
  }
  if(event.key!=='Tab')return;
  const controls=[...$('image-editor').querySelectorAll('button:not(:disabled),input:not(:disabled),summary,[tabindex="0"]')].filter(el=>el.getClientRects().length);
  const first=controls[0],last=controls.at(-1);
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
};
$('save-image').onclick=async()=>{
  if(editorBusy || editorConflict)return;
  const key=editing.key;
  if(!history.length && draft.includedShots.includes(key)){$('image-editor').close();return;}
  lockEditor(true);$('editor-error').hidden=true;
  try{
    const dataUrl=history.length ? baseCanvas.toDataURL('image/png') : draft.shotEdits[key];
    const included=[...new Set([...draft.includedShots,key])];
    await save({...settings(),includedShots:included,...(history.length?{shotEdit:{key,dataUrl}}:{})});
    if(dataUrl)draft.shotEdits[key]=dataUrl;
    draft.includedShots=included;
    $('image-editor').close();renderMedia();
    document.getElementById(`media-${key}`)?.focus();announce('截图已加入导出。');
  }catch(err){error(new Error(`遮挡未保存，编辑内容仍保留，请重试。${err.message}`));}finally{lockEditor(false);}
};
function syncRememberedRedactions() {
  const on = $('remember-redactions').checked, words=draft.redactions;
  const current=++rememberVersion, status=$('remember-status');
  status.hidden=false;status.className='sr-only';status.textContent=on?'正在保存隐藏词…':'正在清除已记住的隐藏词…';
  rememberQueue=rememberQueue.then(async()=>{
    if(current!==rememberVersion)return;
    if(on)await chrome.storage.local.set({rememberRedactions:true,savedRedactions:words});
    else await chrome.storage.local.remove(['rememberRedactions','savedRedactions']);
    if(current!==rememberVersion)return;
    status.className='sr-only';
    status.textContent=on?'已在本机记住隐藏词。':'已清除本机记忆，本次仍会隐藏。';
  }).catch(async()=>{
    const prefs=await chrome.storage.local.get('rememberRedactions').catch(()=>null);
    if(current!==rememberVersion)return;
    if(prefs)$('remember-redactions').checked=prefs.rememberRedactions===true;
    status.className='small error';
    status.textContent=on?'隐藏词未能保存到下次使用，请重新勾选。':'清除失败，本机可能仍保留这些词。请重试。';
  });
}
for(const key of ['note','expected','redactions']){
  $(key).oninput=()=>{
    draft[key]=$(key).value;
    if(key==='redactions'){
      renderMarkers();refreshMediaText();
      if($('remember-redactions').checked)syncRememberedRedactions();
    }
    save();
  };
}
$('remember-redactions').onchange=()=>syncRememberedRedactions();
$('include-bodies').onchange=()=>{draft.includeBodies=$('include-bodies').checked;save();};
$('reviewed').onchange=()=>save({reviewed:$('reviewed').checked});
// A read-only check wakes a restarted worker and recovers missed storage notifications.
async function checkExport() {
  if(checkingExport || !busy)return;checkingExport=true;
  try{
    const latest=await call('state');
    if(!busy || result)return;
    // A second export has no active recording, so it may only have a review task.
    const task=latest.exportTask || (await call('get-review')).task;
    if(!busy || result)return;
    if($('error').textContent===exportReadError){$('error').hidden=true;updateButton();}
    if(task?.status!=='exporting')receiveTask(task);
  }catch{if(busy && !result)error(new Error(exportReadError));}
  finally{checkingExport=false;}
}
function lockExport(value) {
  busy=value;$('content').setAttribute('aria-busy',String(value));
  if(value && !exportTimer)exportTimer=setInterval(checkExport,2000);
  if(!value){clearInterval(exportTimer);exportTimer=null;}
  for(const control of document.querySelectorAll('#content input,#content textarea,.media-item button,.markers-section button,#range-picker button,#retry-save,#retry-preview'))control.disabled=value || Boolean(result);
  $('retry').disabled=value;$('export').textContent=value?'正在打包并保存…':result?'已导出':'导出 ZIP';updateButton();
}
function receiveTask(task) {
  if(task?.reviewId!==id)return;
  if(task.status==='complete'){showResult(task.result);return;}
  if(result)return;
  lockExport(task.status==='exporting');
  if(busy){$('image-editor').close();$('error').hidden=true;announce('正在打包并保存，暂时不能修改内容。');}
  if(task.status==='failed'){$('retry').hidden=false;error(new Error(task.error));refreshPreview();}
}
async function exportZip(retry=false){
  if(busy || result || switchingRange || !draft.reviewed || savedVersion!==version || previewVersion!==contentVersion)return;
  $('error').hidden=true;lockExport(true);
  announce('正在打包，请稍候。');
  try{await saveQueue;showResult(await call('export-reviewed',{retry}));}
  catch(err){
    if(result)return;
    const latest=await call('get-review').catch(()=>null);
    if(latest?.task?.status==='complete')showResult(latest.task.result);
    else if(latest?.task?.status==='exporting'){error(new Error(exportReadError));return;}
    else{error(err);$('retry').hidden=latest?.task?.status!=='failed';}
  }
  lockExport(false);
}
// The export ends the recording task, so this draft can no longer change.
function showResult(value){
  const first=!result;result=value;clearTimeout(previewTimer);$('result').hidden=false;$('result-path').textContent=value.folder;
  $('error').hidden=true;$('retry').hidden=true;$('retry-save').hidden=true;$('retry-preview').hidden=true;
  $('reopen-review').disabled=false;
  $('result-help').textContent='关闭全部检查页、重启浏览器或开始新录制后，无法再编辑这份报告。';
  $('result-error').hidden=true;$('copy-ai').textContent='复制给 AI 的说明';
  $('preview-status').textContent='已导出的报告';
  $('jump-export').href='#result-title';
  $('jump-export').textContent='导出结果';
  lockExport(false);renderRangePicker();document.querySelector('.review-footer').hidden=true;
  if(first){$('result-title').focus();announce('ZIP 已保存，可以打开文件夹、复制给 AI 的说明，或继续调整重新导出。');}
}
$('export').onclick=()=>exportZip();$('retry').onclick=()=>exportZip(true);
$('show-folder').onclick=async()=>{
  $('result-error').hidden=true;
  try{await chrome.downloads.show(result.reportId);}
  catch{error(new Error('无法打开文件夹。请在浏览器下载记录里查看 ZIP。'));}
};
$('copy-ai').onclick=async()=>{
  $('result-error').hidden=true;
  try{
    await navigator.clipboard.writeText(result.aiText);
    $('copy-ai').textContent='说明已复制';announce('请把说明与所选附件一起发送。');
  }catch{
    $('ai-details').hidden=false;$('ai-details').open=true;
    $('ai-preview').textContent=result.aiText;
    $('ai-preview').focus();
    const selection=window.getSelection();
    selection.selectAllChildren($('ai-preview'));
    error(new Error('无法自动复制，已选中说明。请按 Ctrl+C 或 ⌘C 复制。'));
  }
};
$('reopen-review').onclick=async()=>{
  if(busy || reopening || !result)return;
  reopening=true;$('reopen-review').disabled=true;
  $('error').hidden=true;$('result-error').hidden=true;
  try{
    const reopened=await call('reopen-review');
    $('save-status').textContent='';
    draft=reopened;result=null;draft.reviewed=false;$('reviewed').checked=false;
    $('result').hidden=true;document.querySelector('.review-footer').hidden=false;
    $('jump-export').href='#confirm-export';
    $('jump-export').textContent='确认导出';
    for(const key of ['note','expected','redactions'])$(key).value=draft[key];
    $('include-bodies').checked=draft.includeBodies;
    contentVersion++;savedVersion=version;
    lockExport(false);renderPeriod();renderRangePicker();renderMarkers();renderMedia();
    $('note').focus();await refreshPreview();
    announce('已解锁报告，可调整内容并重新导出。');
  }catch(err){error(err);}finally{reopening=false;$('reopen-review').disabled=false;}
};
$('return').onclick=async()=>{
  try{await Promise.all([saveQueue,rememberQueue]);}
  catch{error(new Error('仍有未保存的修改，请先重试保存，再返回。'));$('retry-save').focus();return;}
  if(tabId){
    try{
      const target=await chrome.tabs.get(tabId);
      await chrome.windows.update(target.windowId,{focused:true});
      await chrome.tabs.update(target.id,{active:true});
      return;
    }catch{}
  }
  error(new Error('原记录页面已关闭，你可直接关闭此检查页。'));
};
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area!=='local')return;
  if(changes.rememberRedactions)$('remember-redactions').checked=changes.rememberRedactions.newValue===true;
  if(changes.exportTask?.newValue?.reviewId===id){observedTask=changes.exportTask.newValue;if(draft)receiveTask(observedTask);}
  if(changes.exportTask?.oldValue?.reviewId===id && !changes.exportTask.newValue){
    $('retry').hidden=true;
    if(draft)updateButton();
  }
  if(!changes.reviewDraft || !draft)return;
  const next=changes.reviewDraft.newValue;
  // Keep the download accessible even after starting a different recording.
  if(result && next?.id!==id){
    $('reopen-review').disabled=true;
    $('result-help').textContent='已结束编辑，仍可打开下载文件夹或复制说明。';
    return;
  }
  if(result && !reopening && changes.retainedReview?.oldValue?.task && !changes.retainedReview?.newValue?.task){
    $('reopen-review').disabled=true;
    $('result-help').textContent='另一页正在修改这份报告。请切换到那一页，或刷新此页同步最新内容。';
    return;
  }
  if(!next&&busy)return;
  if(!next||next.id!==id){$('jump-links').hidden=true;$('range-picker').hidden=true;$('content').hidden=true;$('image-editor').close();error(new Error('这份检查草稿已关闭或已被更新的片段替换，请返回记录重新打开。'));return;}
  if(savedVersion===version && !busy && !result){
    const changed=JSON.stringify({...settings(),shotEdits:draft.shotEdits,rangeMinutes:draft.snapshot.recording.rangeMinutes})!==JSON.stringify({note:next.note,expected:next.expected,redactions:next.redactions,includeBodies:next.includeBodies,includedShots:next.includedShots,includedVideos:next.includedVideos,markerEdits:next.markerEdits||{},removedMarkers:next.removedMarkers||[],shotEdits:next.shotEdits,rangeMinutes:next.snapshot.recording.rangeMinutes});
    draft=next;
    for(const key of ['note','expected','redactions'])$(key).value=draft[key];
    $('include-bodies').checked=draft.includeBodies;$('reviewed').checked=draft.reviewed;
    if(changed){
      contentVersion++;
      const focusId=document.activeElement.id;renderPeriod();renderRangePicker();renderMarkers();renderMedia();document.getElementById(focusId)?.focus({preventScroll:true});
      if($('image-editor').open){editorConflict=true;$('save-image').disabled=true;error(new Error('另一检查页已修改内容。请取消并重新打开图片，避免覆盖新的遮挡。'));}
      announce('已同步另一检查页的修改，请重新检查报告和附件。');refreshPreview();
    }
    updateButton();
  }
});
window.addEventListener('beforeunload',event=>{
  if(result || busy || $('content').hidden)return;
  if(savedVersion===version && !(draft?.standalone && draft.editedAgain) && !($('image-editor').open && history.length))return;
  event.preventDefault();
  event.returnValue=true;
});
try{
  const [loaded, prefs]=await Promise.all([call('get-review'), chrome.storage.local.get('rememberRedactions').catch(()=>({}))]);
  draft=loaded;
  for(const key of ['note','expected','redactions'])$(key).value=draft[key];
  $('include-bodies').checked=draft.includeBodies;$('reviewed').checked=draft.reviewed;
  $('remember-redactions').checked=prefs.rememberRedactions===true;
  renderPeriod();renderRangePicker();renderMarkers();
  $('jump-links').hidden=false;$('content').hidden=false;renderMedia();receiveTask(observedTask || draft.task);await refreshPreview();updateButton();
}catch(err){error(err);$('period').textContent='无法打开这份检查草稿';}
