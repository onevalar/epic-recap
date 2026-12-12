import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { unzipSync, strFromU8 } from 'fflate';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const suite=process.env.BROWSER_SUITE || 'all';
assert.ok(['all','recording','retry','limits','review'].includes(suite),`Unknown browser suite: ${suite}`);
const appDir=path.resolve(import.meta.dirname,'..');
const temp=await fs.mkdtemp(path.join(os.tmpdir(),'recap-browser-'));
const artifactDir=process.env.ARTIFACT_DIR || temp;await fs.mkdir(artifactDir,{recursive:true});
const downloadDir=path.join(temp,'downloads');await fs.mkdir(downloadDir);
await fs.mkdir(path.join(temp,'profile','Default'),{recursive:true});
await fs.writeFile(path.join(temp,'profile','Default','Preferences'),JSON.stringify({download:{default_directory:downloadDir,prompt_for_download:false}}));
const html=title=>`<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1><input id="order-code" placeholder="订单编号"><button id="action">提交订单</button><button class="icon-close" type="button"><svg width="12" height="12"><title>关闭弹窗</title></svg></button><script>document.querySelector('#action').onclick=()=>{console.error('订单失败');fetch('/fail').then(r=>r.json())};</script>`;
const servers=[];
async function serve(title){const s=http.createServer((req,res)=>{if(req.url==='/fail'){res.writeHead(500,{'Content-Type':'application/json'});res.end('{"error":"test failure"}');}else{res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html(title));}});await new Promise(r=>s.listen(0,'127.0.0.1',r));servers.push(s);return `http://127.0.0.1:${s.address().port}`;}
const [originA,originB]=await Promise.all([serve('订单管理'),serve('管理后台')]);
const browserPath=process.env.CHROMIUM_PATH;
let context;
const readyWorker=async()=>{
 const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
 // The worker event can precede extension API/script initialization under parallel load.
 const deadline=Date.now()+10000;
 while(Date.now()<deadline){
  if(await worker.evaluate(()=>Boolean(globalThis.epicTS)))return worker;
  await new Promise(r=>setTimeout(r,10));
 }
 throw new Error('Extension worker did not initialize');
};
const checks=[];
const passed=name=>{checks.push(name);console.log('PASS',name);};
try{
 context=await chromium.launchPersistentContext(path.join(temp,'profile'),{headless:true,deviceScaleFactor:2,channel:browserPath?undefined:"chromium",executablePath:browserPath,
   args:[`--disable-extensions-except=${appDir}`,`--load-extension=${appDir}`],ignoreDefaultArgs:['--disable-extensions'],acceptDownloads:true,downloadsPath:downloadDir});
 let worker=await readyWorker();
 const extensionId=new URL(worker.url()).host;
 assert.equal(await worker.evaluate(()=>chrome.runtime.getManifest().name),'Recap');
 const a=await context.newPage();await a.goto(originA);
 const b=await context.newPage();await b.goto(originB);
 const api=async(name,tabId,options={})=>worker.evaluate(({name,tabId,options})=>globalThis.epicTS.runCommand({name,tabId,options}),{name,tabId,options});
 const tabs=await worker.evaluate(()=>chrome.tabs.query({}));
 const aid=tabs.find(t=>t.url.startsWith(originA)).id,bid=tabs.find(t=>t.url.startsWith(originB)).id;
 const popup=await context.newPage();await popup.setViewportSize({width:360,height:600});
 const errors=[];popup.on('pageerror',e=>errors.push(e.message));
 const open=async(id=aid)=>{await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${id}`);await popup.locator('#app:not([data-view="loading"])').waitFor();await popup.evaluate(()=>document.fonts.ready);};
 const waitView=async(v)=>popup.waitForFunction(v=>document.querySelector('#app')?.dataset.view===v,v,{timeout:15000});
 const click=async(label)=>popup.getByRole('button',{name:label,exact:true}).click();
 const screenshot=async(name)=>{await popup.evaluate(()=>window.scrollTo(0,0));const h=await popup.locator('#app').evaluate(n=>n.getBoundingClientRect().height);await popup.screenshot({path:path.join(artifactDir,`${name}.png`),clip:{x:0,y:0,width:360,height:Math.min(h,600)}});};
 // Stopping a recording opens its review page right away.
 const stopToReview=async(label='停止录制')=>{const created=context.waitForEvent('page');await click(label);return created;};
 const lastDownload=async()=>(await worker.evaluate(()=>chrome.downloads.search({orderBy:['-startTime']})))[0];
 const exportIn=async(review,success=true)=>{
  await review.waitForSelector('#content:not([hidden])');await review.waitForFunction(()=>document.getElementById('report').textContent.length>0);
  assert.equal(await review.locator('#export').isDisabled(),true);
  await review.setViewportSize({width:1100,height:760});await review.evaluate(()=>document.fonts.ready);await review.screenshot({path:path.join(artifactDir,'review.png')});
  await review.locator('#reviewed').check();await review.waitForFunction(()=>!document.getElementById('export').disabled);
  await review.locator('#export').click();
  await review.waitForSelector(success?'#result:not([hidden])':'#error:not([hidden])');return review;
 };
 if(suite==='all'||suite==='recording'){
 await open();await waitView('home');assert.equal(await popup.locator('.entry').count(),2);
 assert.match(await popup.locator('body').evaluate(n=>getComputedStyle(n).fontFamily),/Alibaba/);await screenshot('home');passed('home offers the two recording entries in the embedded Alibaba font');
 await popup.evaluate(()=>{
  const send=chrome.runtime.sendMessage.bind(chrome.runtime);
  window.resumeMessages=()=>{chrome.runtime.sendMessage=send;};
  chrome.runtime.sendMessage=message=>message.name==='state'?Promise.resolve({ok:false,error:'读取失败（测试）'}):send(message);
 });
 await popup.locator('.message').filter({hasText:'读取失败（测试）'}).waitFor();await popup.evaluate(()=>window.resumeMessages());
 await popup.locator('.message').filter({hasText:'读取失败（测试）'}).waitFor({state:'hidden'});
 // Simulate a profile with just one recordable tab and unrelated internal pages.
 await popup.evaluate(()=>{
  const send=chrome.runtime.sendMessage.bind(chrome.runtime);
  window.resumeMessages=()=>{chrome.runtime.sendMessage=send;};
  chrome.runtime.sendMessage=async message=>{
   const response=await send(message);
   if(message.name==='state' && response?.result?.candidates)response.result.candidates=response.result.candidates.filter(c=>c.current||!c.origin);
   return response;
  };
 });
 await popup.locator('#entry-manual').click();await waitView('config');
 await popup.locator('.candidate input:checked').waitFor();
 assert.equal(await popup.locator('.candidate').count(),1);
 assert.equal(await popup.locator('#search').count(),0);
 assert.equal(await popup.locator('#start').isEnabled(),true);
 await screenshot('config-single');
 await click('单次录制');await waitView('home');await popup.evaluate(()=>window.resumeMessages());
 passed('a single recordable page needs no search or extra selection step');
 await popup.locator('#entry-manual').click();await waitView('config');assert.equal(await popup.locator('#video').isChecked(),false);
 assert.equal(await popup.locator(`label[title="${originA}/"] input`).isChecked(),true,'the current page is preselected');
 await popup.locator(`label[title="${originB}/"] input`).check();
 await popup.locator('#search').fill('管理后台');assert.equal(await popup.locator('.candidate').count(),1);await popup.locator('#search').fill('');
 await popup.locator('#search').pressSequentially('orders');await popup.keyboard.press(process.platform==='darwin'?'Meta+z':'Control+z');
 assert.notEqual(await popup.locator('#search').inputValue(),'orders','native undo must survive filtering');
 await popup.keyboard.press(process.platform==='darwin'?'Meta+Shift+z':'Control+y');assert.equal(await popup.locator('#search').inputValue(),'orders');
 await popup.locator('#search').fill('');
 const inputSession=await context.newCDPSession(popup);
 await inputSession.send('Input.imeSetComposition',{text:'管',selectionStart:1,selectionEnd:1});
 await inputSession.send('Input.imeSetComposition',{text:'管理',selectionStart:2,selectionEnd:2});
 await inputSession.send('Input.insertText',{text:'管理后台'});
 assert.equal(await popup.locator('#search').inputValue(),'管理后台');assert.equal(await popup.locator('.candidate').count(),1);
 await inputSession.detach();await popup.locator('#search').fill('');
 await screenshot('config');await popup.locator(`label[title="${originB}/"] input`).uncheck();
 await popup.locator('#video').check();await click('单次录制');await waitView('home');
 assert.notEqual(await worker.evaluate(async()=>(await chrome.storage.local.get('prefVideo')).prefVideo),true);
 passed('leaving the picker does not turn on video for the next keyboard shortcut');
 assert.equal((await api('state',aid)).session,null);passed('an entry only opens its configuration; nothing records before start');
 await popup.locator('#entry-manual').click();await waitView('config');await click('开始录制');await waitView('recording');await a.click('#action');await popup.waitForFunction(()=>Number(document.querySelector('.metric strong')?.textContent)>0);
 await screenshot('recording');await open();await waitView('recording');assert.equal((await api('state',aid)).session.active,true);passed('manual recording captures real errors and survives popup reopen');
 await open(bid);await waitView('other');await screenshot('outside');
 const elapsed=await popup.locator('.elapsed').textContent();await popup.waitForFunction(before=>document.querySelector('.elapsed').textContent!==before,elapsed);
 await click('加入录制');await waitView('recording');assert.equal((await api('state',bid)).session.members.length,2);
 const stopBefore=await popup.locator('#stop-recording').boundingBox();
 await popup.locator('#marker-note').fill('这里提交');
 await popup.locator('#marker-note').press('Enter');
 await popup.locator('.mark-confirmed').filter({hasText:'已标记'}).waitFor();
 assert.deepEqual(await popup.locator('#stop-recording').boundingBox(),stopBefore);
 assert.equal(await popup.locator('.mark-confirmed strong').textContent(),'1');
 assert.equal(await popup.evaluate(()=>document.activeElement.id),'marker-note');
 passed('a mark updates the inline count without moving stop or losing input focus');
 await popup.locator('#marker-note').fill('最后一条说明');
 let review=await stopToReview('标记并停止');await waitView('stopped');
 assert.deepEqual((await api('state',bid)).markers.map(m=>m.message),['这里提交','最后一条说明']);
 passed('Enter marks once and stop includes the unfinished note');assert.equal((await api('state',bid)).session.active,false);
 await open(bid);await waitView('stopped');assert.equal(await popup.locator('#open-review').textContent(),'回到检查页');await screenshot('stopped');
 await review.waitForSelector('#content:not([hidden])');await review.locator('#note').fill('订单提交失败，预期跳转到结果页面。');
 await review.waitForFunction(()=>document.getElementById('save-status').textContent==='已保存到本机');
 await exportIn(review);await waitView('home');assert.equal((await api('state',bid)).session,null,'export ends the task');
 const report=await lastDownload();assert.ok(report.filename.startsWith(downloadDir),`unsafe test download path ${report.filename}`);
 const firstZip=unzipSync(await fs.readFile(report.filename));const firstReport=strFromU8(firstZip['问题报告.md']);
 assert.match(firstReport,/订单提交失败/);assert.match(firstReport,/参与记录的标签页/);assert.ok(!Object.keys(firstZip).some(n=>/\.(jpg|png|webm)$/.test(n)));
 assert.equal(await review.locator('#result').isVisible(),true);assert.equal(await review.locator('#export').isDisabled(),true);await review.close();
 passed('join, stop straight to review, and a reviewed export ends the task without unselected media');
 await popup.locator('#entry-continuous').click();await waitView('config');assert.equal(await popup.locator('#video').isDisabled(),false);await popup.locator('#video').uncheck();assert.equal((await api('state',bid)).continuous,null);
 await popup.locator(`label[title="${originA}"] input`).check();await click('开启持续录制');await waitView('continuous');
 let cs=(await api('state',bid)).continuous;assert.equal(cs.origins.length,2);assert.equal(cs.recording.length,2);await a.click('#action');await b.click('#action');
 await screenshot('continuous');await a.click('#action');review=await stopToReview('停止并检查');await waitView('stopped');
 cs=(await api('state',bid)).continuous;assert.equal(cs.active,false);assert.ok(cs.segments>=2);assert.ok(cs.totals.errors>=2);await screenshot('continuous-stopped');
 await exportIn(review);await waitView('home');assert.equal((await api('state',bid)).continuous,null);await review.close();
 passed('multiple sites; stopping keeps the last 30 minutes and its export ends the task');
 }
 if(suite==='all'||suite==='retry'){
 await open(bid);await waitView('home');
 // Exercise a real export operation with a deliberate download transport failure.
 await popup.locator('#entry-manual').click();await waitView('config');await click('开始录制');await waitView('recording');await b.click('#action');
 const completedZips=async()=>(await worker.evaluate(()=>chrome.downloads.search({state:'complete'}))).length;const zipsBefore=await completedZips();
 await worker.evaluate(()=>{globalThis.originalDownload=chrome.downloads.download;chrome.downloads.download=async()=>{throw new Error('测试下载失败');};});
 let retryReview=await stopToReview();await waitView('stopped');await exportIn(retryReview,false);await waitView('exportError');const failed=(await api('state',bid)).exportTask;assert.equal(failed.status,'failed');
 const snapshotBefore=await worker.evaluate(()=>chrome.storage.local.get('exportSnapshot'));
 await worker.evaluate(()=>{chrome.downloads.download=globalThis.originalDownload;delete globalThis.originalDownload;});
 await click('重试导出');await waitView('home');assert.equal((await api('state',bid)).session,null);
 // The failed attempt never produced a file; the retry produced exactly one ZIP. (lifecycle tests check it reuses the folder.)
 assert.equal(await completedZips(),zipsBefore+1);assert.ok(unzipSync(await fs.readFile((await lastDownload()).filename))['问题报告.md']);assert.ok(snapshotBefore.exportSnapshot);await retryReview.close();
 passed('failed download never claims success; retry uses the same snapshot and directory, then ends the task');
 await popup.locator('#entry-manual').click();await waitView('config');await click('开始录制');await waitView('recording');await b.click('#action');
 const pendingReview=await stopToReview();await pendingReview.waitForSelector('#content:not([hidden])');
 await pendingReview.waitForFunction(()=>document.getElementById('report').textContent.length>0);
 await pendingReview.locator('#reviewed').check();await pendingReview.waitForFunction(()=>!document.getElementById('export').disabled);
 await worker.evaluate(()=>{
  globalThis.originalDownload=chrome.downloads.download;
  chrome.downloads.download=async options=>{await new Promise(resolve=>{globalThis.releaseDownload=resolve;});return globalThis.originalDownload(options);};
 });
 await pendingReview.locator('#export').click();await waitView('exporting');
 await pendingReview.reload();await pendingReview.getByRole('button',{name:'正在打包并保存…'}).waitFor();
 assert.equal(await pendingReview.locator('#note').isDisabled(),true,'reopening an in-progress export must lock its frozen content');
 await pendingReview.evaluate(()=>{
  const send=chrome.runtime.sendMessage.bind(chrome.runtime);
  window.resumeProgress=()=>{chrome.runtime.sendMessage=send;};
  chrome.runtime.sendMessage=message=>message.name==='state'?Promise.reject(new Error('连接中断（测试）')):send(message);
 });
 await pendingReview.locator('#error').filter({hasText:'正在重新连接'}).waitFor();
 assert.equal(await pendingReview.locator('#export').isDisabled(),true);
 await pendingReview.evaluate(()=>scrollTo(0,0));await pendingReview.screenshot({path:path.join(artifactDir,'export-reconnecting.png')});
 await pendingReview.evaluate(()=>window.resumeProgress());
 await pendingReview.locator('#error').waitFor({state:'hidden'});
 await worker.evaluate(()=>{globalThis.releaseDownload();chrome.downloads.download=globalThis.originalDownload;});
 await pendingReview.locator('#result:not([hidden])').waitFor();
 assert.equal(await pendingReview.locator('#error').isVisible(),false,'completion remains visible after the backend removes the draft');
 assert.equal(await pendingReview.evaluate(()=>document.activeElement.id),'result-title');
 await pendingReview.close();await waitView('home');
 passed('reopened pending export locks editing and receives the completed result without polling a deleted draft');
 await popup.locator('#entry-manual').click();await waitView('config');await click('开始录制');await waitView('recording');(await stopToReview()).close();await waitView('stopped');
 await click('放弃这次录制');await waitView('discard');await click('取消');await waitView('stopped');assert.ok((await api('state',bid)).session);
 await click('放弃这次录制');await click('放弃');await waitView('home');assert.equal((await api('state',bid)).session,null);passed('discard cancellation preserves data and explicit confirmation clears it');
 }
 if(suite==='all'||suite==='limits'){
 const more=[];for(let i=0;i<3;i++){const p=await context.newPage();await p.goto(`${originA}/extra-${i}`);more.push(p);}
 await open(bid);await waitView('home');await popup.locator('#entry-manual').click();await waitView('config');
 const available=popup.locator('.candidate input:not(:disabled)');
 for(let i=0;i<3;i++)await available.nth(i+1).check();
 assert.equal(await popup.locator('.candidate input:checked').count(),4);
 assert.ok(await popup.locator('.candidate input:not(:checked):disabled').count()>=1);
 await click('开始录制');await waitView('recording');assert.equal((await api('state',bid)).session.members.length,4);
 const allTabs=await worker.evaluate(()=>chrome.tabs.query({}));
 const memberIds=(await api('state',bid)).session.members.map(m=>m.tabId);
 const fifth=allTabs.find(t=>t.url.startsWith(originA)&&!memberIds.includes(t.id));assert.ok(fifth);
 await open(fifth.id);await waitView('other');assert.equal(await popup.getByRole('button',{name:'加入录制',exact:true}).isDisabled(),true);
 await assert.rejects(api('join',fifth.id),/最多同时记录 4/);
 await click('查看录制页面');await waitView('recording');await api('stop',fifth.id);await waitView('stopped');
 await click('放弃这次录制');await click('放弃');await waitView('home');
 // Simulate a page whose collector is unavailable (for example, opened before install).
 const unreadyId=allTabs.find(t=>t.url===`${originA}/extra-0`).id;
 await worker.evaluate(id=>{globalThis.originalExecuteScript=chrome.scripting.executeScript;chrome.scripting.executeScript=options=>options.target.tabId===id?Promise.resolve([{frameId:0,result:null}]):globalThis.originalExecuteScript(options);},unreadyId);
 const readiness=await api('state',aid,{candidates:true});const needsRefresh=readiness.candidates.find(c=>c.url===`${originA}/extra-0`);
 assert.equal(needsRefresh.available,false);assert.match(needsRefresh.reason,/刷新/);
 await open(aid);await waitView('home');await popup.locator('#entry-manual').click();await waitView('config');
 assert.equal(await popup.locator(`label[title="${originA}/extra-0"] input`).isDisabled(),true);
 await worker.evaluate(()=>{chrome.scripting.executeScript=globalThis.originalExecuteScript;delete globalThis.originalExecuteScript;});
 passed('four-page limit enforced by UI and backend; unready pages require refresh');
 // Candidate preflight: a page with scripts disabled for collection is presented as unavailable.
 const raw=await api('state',aid,{candidates:true});assert.ok(raw.candidates.some(c=>!c.origin&&!c.available));
 assert.equal(errors.length,0,errors.join('\n'));
 const brokenAssets=await popup.locator('img').evaluateAll(async imgs=>{await Promise.all(imgs.map(i=>i.decode().catch(()=>{})));return imgs.filter(i=>!i.complete||!i.naturalWidth).map(i=>i.src);});assert.deepEqual(brokenAssets,[]);passed('no popup runtime errors or broken image assets');

 // Real tab-close events must free a place without requiring the waiting page to reload.
 await click('单次录制');await waitView('home');
 await popup.locator('#entry-continuous').click();await waitView('config');
 await popup.locator(`label[title="${originB}"] input`).check();
 await popup.locator('#coverage-summary').filter({hasText:'1 个等待'}).click();
 assert.ok(await popup.locator('.coverage-pages').getByText(/等待 ·/).isVisible());
 passed('site selection explains which pages are waiting before recording');
 await api('continuous-on',bid,{origins:[originA,originB]});
 let coverage=(await api('state',bid)).continuous;
 assert.deepEqual(coverage.origins.map(o=>o.count),[3,1]);assert.equal(coverage.waiting.length,1);
 const waiting=coverage.waiting[0].tabId;
 const closing=coverage.recording.find(t=>t.origin===originA && t.tabId!==aid).tabId;
 await worker.evaluate(id=>chrome.tabs.remove(id),closing);
 // Tab removal resolves before the worker finishes archiving the old page.
 // Assert membership, count and the new collector in the same settled state.
 const until=Date.now()+8000;
 const waitingPage=[a,b,...more].find(p=>p.url()===allTabs.find(t=>t.id===waiting)?.url);
 assert.ok(waitingPage);
 do {
  coverage=(await api('state',waiting)).continuous;
  if(coverage.thisTabRecording && coverage.recording.length===4 && !coverage.waiting.length)break;
  await new Promise(resolve=>setTimeout(resolve,40));
 }while(Date.now()<until);
 assert.equal(coverage.thisTabRecording,true);
 assert.equal(coverage.recording.length,4);
 assert.equal(coverage.waiting.length,0);
 assert.ok(!coverage.recording.some(r=>r.tabId===closing));
 await waitingPage.waitForFunction(()=>window.__epicTS?.state().recording,null,{timeout:3000});
 await api('continuous-off',bid);await api('continuous-close',bid,{discard:true});
 passed('real tab close automatically admits the waiting page and preserves site coverage');
 }

 if(suite==='all'||suite==='review'){
 // A separate run verifies handover and input boundaries on real navigations.
 await api('start',aid);
 await a.evaluate(async()=>{
  console.error('刷新前的错误');
  const x = new XMLHttpRequest();
  for (const url of ['/first-xhr','/second-xhr']) {
   await new Promise(resolve => { x.open('GET',url); x.onloadend=resolve; x.send(); });
  }
  for(const [label, secret] of [['短信验证码','TEMP_VERIFY'],['银行卡号','TEMP_CARD']]){
   const field=document.createElement('input');field.placeholder=label;field.value=secret;
   document.body.append(field);field.dispatchEvent(new Event('change',{bubbles:true}));
  }
  const editor=document.createElement('div');
  editor.contentEditable='true';editor.setAttribute('aria-label','密码');editor.innerText='TEMP_EDITOR';
  document.body.append(editor);editor.click();
  editor.dispatchEvent(new Event('input',{bubbles:true}));
 });
 await a.reload();
 await a.waitForFunction(()=>window.__epicTS?.state().recording);
 assert.equal(await a.evaluate(()=>Object.keys(sessionStorage).some(k=>k.startsWith('__epicTS'))),false);
 await a.evaluate(()=>console.error('刷新后的错误'));
 const live=(await api('state',aid)).session.totals;
 assert.equal(live.errors,2,'live counters include errors on both sides of a reload');
 assert.equal(live.requests,2,'both requests before navigation remain visible');
 await api('stop',aid);
 const archive=await worker.evaluate(async()=>(await chrome.storage.local.get('manualArchive')).manualArchive);
 const pageEvents=archive.parts.find(p=>p.tabId===aid).events;
 assert.equal(pageEvents.filter(e=>e.kind==='xhr').length,2);
 assert.ok(pageEvents.some(e=>e.message==='刷新前的错误') && pageEvents.some(e=>e.message==='刷新后的错误'));
 assert.doesNotMatch(JSON.stringify(pageEvents),/TEMP_VERIFY|TEMP_CARD|TEMP_EDITOR/);
 await api('close',aid,{discard:true});
 assert.equal(await a.evaluate(()=>window.__epicTS.state().events),0);
 passed('navigation handoff keeps errors, masks sensitive fields, counts reused XHR once, and discards page data');

 await open(aid);await waitView('home');await popup.locator('#entry-manual').click();await waitView('config');await click('开始录制');await waitView('recording');
 await a.bringToFront();await a.locator('#order-code').type('ORD-9527');await a.click('#action');await a.click('.icon-close');
 await popup.getByRole('button',{name:'停止录制',exact:true}).focus();
 await a.evaluate(()=>console.error('新增错误，焦点不应消失'));
 await popup.waitForFunction(()=>Number(document.querySelector('.metric strong')?.textContent)>=2);
 assert.equal(await popup.evaluate(()=>document.activeElement?.textContent),'停止录制');
 await a.evaluate(()=>{
  console.log('token=PRIVATE_BROWSER_TOKEN; phone=13800138000; email=qa@example.test');
  fetch('/fail',{method:'POST',body:JSON.stringify({token:'PRIVATE_BODY_TOKEN',item:'blue-shirt'})});
  const input=document.createElement('input');input.type='password';input.value='PRIVATE_PASSWORD';document.body.append(input);input.dispatchEvent(new Event('change',{bubbles:true}));
 });
 await popup.locator('#marker-note').fill('提交订单后出错');await popup.locator('#mark-problem').click();
 await popup.locator('.mark-confirmed').filter({hasText:'已标记'}).waitFor();assert.equal((await api('state',aid)).markers.length,1);
 await screenshot('marked');const review=await stopToReview();await waitView('stopped');
 review.on('pageerror',e=>errors.push(e.message));await review.setViewportSize({width:1280,height:900});
 await review.waitForFunction(()=>document.getElementById('report')?.textContent.length>0);
 assert.doesNotMatch(await review.locator('#report').textContent(),/（用户未填写）/);
 assert.equal(await review.locator('#body-warning').isVisible(),false);
 await review.evaluate(()=>{
  const send=chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage=message=>message.name==='save-review'?new Promise(resolve=>{
   window.resumeForm=()=>{chrome.runtime.sendMessage=send;resolve(send(message));};
  }):send(message);
 });
 await review.locator('#note').fill('等待保存');
 await review.getByRole('button',{name:'正在保存…',exact:true}).waitFor({timeout:4500});
 assert.equal(await review.locator('#reviewed').isDisabled(),true);
 await review.evaluate(()=>window.resumeForm());
 await review.waitForFunction(()=>!document.getElementById('reviewed').disabled);
 assert.equal(await review.locator('#export').textContent(),'导出 ZIP');
 passed('slow saves explain the delay on the existing export control and restore the label');
 await review.locator('#note').fill('测试客户甲提交订单后失败');await review.locator('#expected').fill('显示订单编号');
 await review.waitForFunction(()=>document.getElementById('report').textContent.includes('显示订单编号'));
 let text=await review.locator('#report').textContent();
 assert.match(text,/提交订单后出错/);assert.match(text,/问题标记/);
 await review.locator('#report-jump').selectOption({label:'报错详情'});
 assert.equal(await review.evaluate(()=>document.activeElement.textContent),'报错详情');
 assert.ok(await review.locator('#report-view').evaluate(n=>n.scrollTop>0));
 await review.locator('#report-jump').selectOption({label:'报告开头'});
 assert.equal(await review.locator('#report-view').evaluate(n=>n.scrollTop),0);
 await review.locator('#show-raw').click();assert.equal(await review.locator('#report-jump').isVisible(),false);
 await review.locator('#show-rendered').click();assert.equal(await review.locator('#report-jump').isVisible(),true);
 passed('chapter navigation moves focus and scrolls inside the report without confusing the raw view');
 assert.match(text,/ORD-9527/,'unblurred input before clicking button must be captured');
 assert.match(text,/关闭弹窗/,'icon-only button must produce a readable label');
 assert.doesNotMatch(text,/PRIVATE_BROWSER_TOKEN|PRIVATE_BODY_TOKEN|PRIVATE_PASSWORD|13800138000|qa@example.test|blue-shirt/);
 assert.equal(await review.locator('.media-item input:checked').count(),0);
 assert.ok(await review.locator('.media-reason .badge').count()>=1,'screenshots show trigger reason badges');
 await review.locator('#markers-section input').first().fill('提交订单后页面报错（已补充）');
 await review.waitForFunction(()=>document.getElementById('report').textContent.includes('提交订单后页面报错（已补充）'));
 await review.locator('#include-bodies').check();
 assert.equal(await review.locator('#body-warning').isVisible(),true);
 await review.locator('#redactions').fill('测试客户甲');
 await review.waitForFunction(()=>document.getElementById('report').textContent.includes('blue-shirt')&&!document.getElementById('report').textContent.includes('测试客户甲'));
 text=await review.locator('#report').textContent();assert.doesNotMatch(text,/PRIVATE_BROWSER_TOKEN|PRIVATE_BODY_TOKEN|13800138000|qa@example.test/);
 await review.locator('.media-item img').first().click();
 await review.locator('dialog[open]').waitFor();
 assert.equal(await review.locator('#reset-image').isDisabled(),true);
 await review.keyboard.press('Escape');
 assert.equal(await review.locator('.media-item input:checked').count(),0);
 assert.ok(await review.evaluate(()=>document.activeElement.classList.contains('shot-preview')));
 assert.equal(await review.locator('#media-controls').isVisible(),false);
 passed('opening a thumbnail keeps it private and closing it returns keyboard focus');
 const secondReview=await context.newPage();await secondReview.goto(review.url());await secondReview.waitForSelector('.media-item img');
 await review.getByRole('button',{name:'查看并遮挡',exact:true}).first().click();
 await review.locator('dialog[open]').waitFor();assert.equal(await review.evaluate(()=>document.activeElement.id),'close-editor');
 await review.keyboard.press('Shift+Tab');assert.equal(await review.evaluate(()=>document.activeElement.id),'save-image');
 await review.keyboard.press('Tab');assert.equal(await review.evaluate(()=>document.activeElement.id),'close-editor');
 await review.keyboard.press('Escape');assert.equal(await review.evaluate(()=>document.activeElement.textContent),'查看并遮挡');
 await review.getByRole('button',{name:'查看并遮挡',exact:true}).first().click();
 const bounds=await review.locator('#editor-canvas').boundingBox();
 const natural=await review.locator('#editor-canvas').evaluate(n=>({width:n.width,height:n.height}));
 assert.ok(Math.abs(bounds.width/bounds.height-natural.width/natural.height)<0.01,'editor must not letterbox pointer coordinates');
 // Clicking without dragging must not paint a mask; zoom toggle works and returns to fit.
 await review.mouse.click(bounds.x+bounds.width*0.5,bounds.y+bounds.height*0.5);
 assert.equal(await review.locator('#undo-mask').isDisabled(),true,'plain click must not add an accidental mask');
 await review.locator('.editor-toolbar button[data-zoom="100"]').click();
 assert.equal(await review.locator('.editor-toolbar button[data-zoom="100"]').getAttribute('aria-pressed'),'true');
 await review.locator('.editor-toolbar button[data-zoom="fit"]').click();
 await review.locator('#precise summary').click();
 for(const [key,value] of Object.entries({x:10,y:20,w:25,h:15}))await review.locator(`#rect-${key}`).fill(String(value));
 await review.locator('#mask-rectangle').click();
 const currentBounds=await review.locator('#editor-canvas').boundingBox();
 Object.assign(bounds,currentBounds);
 await review.mouse.move(bounds.x+bounds.width*0.6,bounds.y+bounds.height*0.1);await review.mouse.down();
 await review.mouse.move(bounds.x+bounds.width*0.8,bounds.y+bounds.height*0.3);await review.mouse.up();
 await review.screenshot({path:path.join(artifactDir,'editor.png')});
 await worker.evaluate(()=>{
  globalThis.originalStorageSet=chrome.storage.local.set;
  chrome.storage.local.set=values=>values.reviewDraft?Promise.reject(new Error('本机存储空间不足（测试）')):globalThis.originalStorageSet(values);
 });
 await review.locator('#save-image').click();await review.locator('#editor-error:not([hidden])').waitFor();
 assert.match(await review.locator('#editor-error').textContent(),/遮挡未保存/);
 assert.equal(await review.locator('dialog').evaluate(n=>n.open),true);
 await worker.evaluate(()=>{
  chrome.storage.local.set=async values=>{if(values.reviewDraft)await new Promise(resolve=>{globalThis.releaseSave=resolve;});return globalThis.originalStorageSet.call(chrome.storage.local,values);};
 });
 await review.locator('#save-image').click();
 assert.equal(await review.locator('#close-editor').isDisabled(),true);
 assert.equal(await review.locator('#mask-rectangle').isDisabled(),true);
 await review.keyboard.press('Escape');assert.equal(await review.locator('dialog').evaluate(n=>n.open),true);
 // A drag during save must not appear in the preview or the exported image.
 await review.mouse.move(bounds.x+bounds.width*.9,bounds.y+bounds.height*.9);await review.mouse.down();
 await review.mouse.move(bounds.x+bounds.width*.99,bounds.y+bounds.height*.99);await review.mouse.up();
 await worker.evaluate(()=>{globalThis.releaseSave();chrome.storage.local.set=globalThis.originalStorageSet;});
 await review.waitForFunction(()=>!document.querySelector('dialog').open);assert.equal(await review.locator('.media-item input:checked').count(),1);
 const savedImage=await review.locator('.media-item img').first().getAttribute('src');
 await secondReview.waitForFunction(source=>document.querySelector('.media-item img').src===source,savedImage);
 assert.equal(await secondReview.locator('.media-item input:checked').count(),1);
 await secondReview.locator('.media-item input:checked').uncheck();
 await review.waitForFunction(()=>document.querySelectorAll('.media-item input:checked').length===0);
 await secondReview.locator('.media-item input').first().check();
 await review.waitForFunction(()=>document.querySelectorAll('.media-item input:checked').length===1);
 await secondReview.close();
 await review.locator('.shot-preview').first().click();
 assert.equal(await review.locator('#save-image').textContent(),'完成');
 await review.locator('#save-image').click();
 assert.equal(await review.locator('.media-item img').first().getAttribute('src'),savedImage);
 await review.locator('#only-selected').check();
 assert.equal(await review.locator('.media-item:visible').count(),1);
 await review.locator('#clear-selection').click();
 assert.equal(await review.locator('.media-item input:checked').count(),0);
 assert.equal(await review.locator('#only-selected').isChecked(),false);
 assert.equal(await review.locator('.media-item img').first().getAttribute('src'),savedImage);
 await review.locator('.media-item input').first().check();
 await review.waitForFunction(()=>!document.getElementById('reviewed').disabled);
 passed('filtering and deselecting attachments preserves the edited image');
 passed('mask save errors stay inside the dialog; pending masks are locked; other review tabs show the actual saved image and selection');
 await worker.evaluate(()=>{
  globalThis.originalStorageSet=chrome.storage.local.set;
  chrome.storage.local.set=values=>values.reviewDraft?Promise.reject(new Error('本机存储空间不足（测试）')):globalThis.originalStorageSet(values);
 });
 await review.locator('#redactions').fill('测试客户甲\n另一位客户');await review.locator('#error:not([hidden])').waitFor();
 await review.waitForFunction(()=>document.getElementById('save-status').textContent.startsWith('保存失败'));
 assert.equal(await review.locator('#reviewed').isDisabled(),true);
 assert.equal(await review.locator('#reviewed').isChecked(),false);
 assert.equal(await review.locator('#export').isDisabled(),true);
 assert.equal(await review.locator('#redactions').inputValue(),'测试客户甲\n另一位客户');
 await review.locator('#return').click();
 assert.ok(review.url().includes('review.html'),'failed saves must not silently discard edits on return');
 assert.equal(await review.locator('#redactions').inputValue(),'测试客户甲\n另一位客户');
 await review.evaluate(()=>scrollTo(0,0));await review.screenshot({path:path.join(artifactDir,'review-save-error.png')});
 await worker.evaluate(()=>{chrome.storage.local.set=globalThis.originalStorageSet;delete globalThis.originalStorageSet;});
 await review.locator('#retry-save').click();await review.waitForFunction(()=>document.getElementById('save-status').textContent==='已保存到本机');
 assert.equal(await review.locator('#redactions').inputValue(),'测试客户甲\n另一位客户');
 await review.locator('#redactions').fill('测试客户甲');await review.waitForFunction(()=>document.getElementById('save-status').textContent==='已保存到本机');
 await review.locator('#reviewed').check();await review.waitForFunction(()=>!document.getElementById('export').disabled);
 await review.evaluate(()=>{
  const send=chrome.runtime.sendMessage.bind(chrome.runtime);
  window.resumePreview=()=>{chrome.runtime.sendMessage=send;};
  chrome.runtime.sendMessage=message=>message.name==='preview-review'?Promise.reject(new Error('预览暂时不可用（测试）')):send(message);
 });
 await review.locator('#expected').fill('显示订单编号并返回订单列表');
 assert.equal(await review.locator('#reviewed').isChecked(),false);assert.equal(await review.locator('#export').isDisabled(),true);
 await review.locator('#retry-preview:not([hidden])').waitFor();
 assert.equal(await review.locator('#reviewed').isDisabled(),true,'saved content cannot be confirmed until its preview succeeds');
 await review.evaluate(()=>window.resumePreview());await review.locator('#retry-preview').click();
 await review.locator('#reviewed').check();await review.waitForFunction(()=>!document.getElementById('export').disabled);
 await review.waitForFunction(()=>document.getElementById('report').textContent.includes('显示订单编号并返回订单列表'));
 const expectedReport=await review.locator('#report').textContent();
 const expectedCsv=await review.locator('#network-preview').textContent();
 assert.match(expectedCsv,/全部请求|开始时间/);
 assert.doesNotMatch(await review.locator('#ai-preview').textContent(),/测试客户甲/);
 await review.locator('#remember-redactions').check();
 await review.waitForFunction(async()=> (await chrome.storage.local.get('savedRedactions')).savedRedactions?.includes('测试客户甲'));
 await review.locator('#remember-redactions').uncheck();
 await review.waitForFunction(async()=> !('savedRedactions' in await chrome.storage.local.get('savedRedactions')));
 await review.evaluate(()=>scrollTo(0,0));await review.screenshot({path:path.join(artifactDir,'review-desktop.png'),fullPage:true});
 for(const width of [390,320,768,820,1024,1440]){
  await review.setViewportSize({width,height:844});await review.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await review.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.ok(await review.evaluate(()=>document.getElementById('confirm-export').getBoundingClientRect().top>=document.querySelector('.attachments').getBoundingClientRect().bottom),'the export controls must not cover content');
  if(width===390)await review.screenshot({path:path.join(artifactDir,'review-narrow.png'),fullPage:true});
 }
 await review.setViewportSize({width:1280,height:900});
 await review.locator('#jump-export').click();
 assert.equal(await review.evaluate(()=>document.activeElement.id),'confirm-export');
 assert.equal(await review.locator('#export').evaluate(b=>b.getBoundingClientRect().bottom<=innerHeight+1),true);
 passed('jumping to export preserves confirmation and the footer never covers the attachments');
 await review.locator('#export').click();await review.locator('#result:not([hidden])').waitFor();
 const originalFilename=(await lastDownload()).filename;
 const zip=unzipSync(await fs.readFile(originalFilename));
 assert.equal(Buffer.from(zip['全部网络请求.csv']).toString('utf8'),expectedCsv);
 passed('remembered terms can be cleared and exported CSV matches the preview');
 assert.equal(strFromU8(zip['问题报告.md']),expectedReport);
 const images=Object.keys(zip).filter(n=>/\.(png|jpg)$/.test(n));assert.equal(images.length,1);assert.match(images[0],/\.png$/);
 const pixels=await review.evaluate(async base64=>{
  const img=new Image();img.src=`data:image/png;base64,${base64}`;await img.decode();
  const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;const ctx=c.getContext('2d');ctx.drawImage(img,0,0);
  return [[.2,.25],[.7,.2],[.95,.95]].map(([x,y])=>[...ctx.getImageData(Math.floor(c.width*x),Math.floor(c.height*y),1,1).data]);
 },Buffer.from(zip[images[0]]).toString('base64'));
 assert.deepEqual(pixels[0],[0,0,0,255]);assert.deepEqual(pixels[1],[0,0,0,255]);assert.notDeepEqual(pixels[2],[0,0,0,255]);
 await review.bringToFront();await review.locator('#copy-ai').click();await review.getByText('说明已复制',{exact:true}).waitFor();
 await review.locator('#result').scrollIntoViewIfNeeded();await review.screenshot({path:path.join(artifactDir,'review-success.png')});
 // Verify standalone reopen & re-export while the background session remains ended.
 await open(aid);await waitView('home');assert.equal((await api('state',aid)).session,null);
 await review.bringToFront();await review.locator('#reopen-review').click();
 await review.locator('#result').waitFor({state:'hidden'});
 await review.locator('#editing-again').waitFor();
 await review.locator('#note').fill('第二次微调后重新导出');
 await review.waitForFunction(()=>document.getElementById('report').textContent.includes('第二次微调后重新导出'));
 await assert.rejects(api('start',aid),/上一份报告还在编辑/);
 await assert.rejects(api('continuous-on',aid,{origins:[originA]}),/上一份报告还在编辑/);
 passed('a new recording cannot erase an open re-edit');
 await review.locator('#reviewed').check();await review.waitForFunction(()=>!document.getElementById('export').disabled);
 await review.locator('#export').click();await review.locator('#result:not([hidden])').waitFor();
 assert.notEqual((await lastDownload()).filename, originalFilename);
 assert.equal(strFromU8(unzipSync(await fs.readFile(originalFilename))['问题报告.md']),expectedReport);
 const secondZip=unzipSync(await fs.readFile((await lastDownload()).filename));
 assert.match(strFromU8(secondZip['问题报告.md']),/第二次微调后重新导出/);
 passed('marker editing, unblurred input, icon label, reason badges, zoom/preview mask editor, and reopen re-export');

 await open(aid);await waitView('home');assert.equal((await api('state',aid)).session,null);
 assert.equal(await review.locator('#result').isVisible(),true,'the finished review keeps its result');await review.close();
 await popup.locator('#entry-manual').click();await waitView('config');await click('开始录制');await waitView('recording');await a.click('#action');
 const restartReview=await stopToReview();await waitView('stopped');await restartReview.waitForSelector('#content:not([hidden])');
 await restartReview.locator('#note').fill('浏览器重启仍保留的问题说明');await restartReview.waitForFunction(()=>document.getElementById('save-status').textContent==='已保存到本机');
 await context.close();
 context=await chromium.launchPersistentContext(path.join(temp,'profile'),{headless:true,deviceScaleFactor:2,channel:browserPath?undefined:"chromium",executablePath:browserPath,
  args:[`--disable-extensions-except=${appDir}`,`--load-extension=${appDir}`,`--allowlisted-extension-id=${extensionId}`],ignoreDefaultArgs:['--disable-extensions'],acceptDownloads:true,downloadsPath:downloadDir});
 worker=await readyWorker();
 const recovered=await context.newPage();await recovered.setViewportSize({width:360,height:600});
 await recovered.goto(`chrome-extension://${extensionId}/popup.html?tab=99999`);
 await recovered.getByText('已找回上次录制',{exact:true}).waitFor();
 const recoveredState=await api('state',99999);assert.equal(recoveredState.session.active,false);assert.equal(recoveredState.session.recovered,true);assert.ok(recoveredState.session.totals.errors>0);
 await recovered.screenshot({path:path.join(artifactDir,'recovered.png'),fullPage:true});
 const restoredPage=context.waitForEvent('page');await recovered.locator('#open-review').click();const restoredReview=await restoredPage;
 await restoredReview.waitForFunction(()=>document.getElementById('report')?.textContent.includes('浏览器重启仍保留的问题说明'));
 await restoredReview.locator('#reviewed').check();await restoredReview.waitForFunction(()=>!document.getElementById('export').disabled);
 await restoredReview.locator('#export').click();await restoredReview.locator('#result:not([hidden])').waitFor();
 passed('closing and reopening a real browser restores the stopped draft and exports it without the original tab');

 // Chromium's test allowlist stands in for the toolbar grant. Recording, local
 // persistence, playback and ZIP bytes still use the real tabCapture/MediaRecorder APIs.
 await api('close',99999);
 const otherPage=await context.newPage();await otherPage.goto(originB);const rollPage=await context.newPage();await rollPage.goto(originA);await rollPage.bringToFront();
 const rollTab=(await worker.evaluate(()=>chrome.tabs.query({active:true,lastFocusedWindow:true})))[0].id;
 const otherTab=(await worker.evaluate(()=>chrome.tabs.query({}))).find(t=>t.url.startsWith(originB)).id;
 assert.deepEqual((await api('continuous-on',rollTab,{origins:[originA,originB],video:true})).problems,[]);
 await api('video-authorize',otherTab);
 let cs=(await api('state',otherTab)).continuous;
 assert.ok(cs.recording.some(r=>r.tabId===otherTab),'auto-joined tab records events');
 assert.equal(cs.videoTab?.tabId,rollTab,'only the tab the popup was opened on records video');
 await rollPage.click('#action');await rollPage.waitForTimeout(2200);
 await worker.evaluate(()=>chrome.runtime.sendMessage({target:'offscreen',type:'roll-cut'}));await rollPage.waitForTimeout(2200);
 await otherPage.bringToFront();
 await api('video-switch',otherTab);
 assert.equal((await api('state',otherTab)).continuous.videoTab.tabId,otherTab);
 await otherPage.click('#action');await otherPage.waitForTimeout(2000);
 await api('continuous-off',rollTab);assert.equal((await api('state',rollTab)).continuous.videoTab,null);
 for (const p of [rollPage,otherPage]) assert.equal(await p.evaluate(()=>window.__epicTS.state().recording),false);
 passed('switching active video preserves prior clips and stopping ends both page collectors');
 const rollReviewEvent=context.waitForEvent('page');await api('prepare-review',rollTab,{mode:'continuous'});const rollReview=await rollReviewEvent;
 await rollReview.waitForFunction(()=>document.querySelectorAll('.media-item video').length===3&&[...document.querySelectorAll('.media-item video')].every(v=>v.videoWidth>0));
 for(const box of await rollReview.locator('.media-item:has(video) input').all())await box.check();
 await rollReview.locator('#reviewed').check();await rollReview.waitForFunction(()=>!document.getElementById('export').disabled);
 await rollReview.locator('#export').click();await rollReview.locator('#result:not([hidden])').waitFor();
 const rollZip=unzipSync(await fs.readFile((await lastDownload()).filename));
 const clipNames=Object.keys(rollZip).filter(n=>n.endsWith('.webm'));assert.equal(clipNames.length,3);
 for(const n of clipNames)assert.deepEqual([...rollZip[n].slice(0,4)],[0x1a,0x45,0xdf,0xa3]);
 assert.equal((await api('state',rollTab)).continuous,null,'export ends the continuous task');
 passed('continuous video records only the authorized tab as rolling clips that each export as playable files');
 const videoPage=await context.newPage();await videoPage.goto(originA);await videoPage.bringToFront();
 const videoTab=(await worker.evaluate(()=>chrome.tabs.query({active:true,lastFocusedWindow:true})))[0].id;
 assert.deepEqual((await api('start',videoTab,{video:true})).problems,[]);
 assert.equal((await api('state',videoTab)).session.members[0].video,'recording');
 await videoPage.click('#action');await videoPage.waitForTimeout(2200);await api('stop',videoTab);
 assert.ok((await api('state',videoTab)).session.members[0].videoSize>1000);
 await context.close();
 context=await chromium.launchPersistentContext(path.join(temp,'profile'),{headless:true,deviceScaleFactor:2,channel:browserPath?undefined:"chromium",executablePath:browserPath,
  args:[`--disable-extensions-except=${appDir}`,`--load-extension=${appDir}`],ignoreDefaultArgs:['--disable-extensions'],acceptDownloads:true,downloadsPath:downloadDir});
 worker=await readyWorker();
 assert.equal((await api('state',99999)).session.members[0].video,'done');
 const videoReviewEvent=context.waitForEvent('page');await api('prepare-review',99999,{mode:'manual'});const videoReview=await videoReviewEvent;
 await videoReview.waitForFunction(()=>document.querySelector('video')?.videoWidth>0);
 assert.equal(await videoReview.locator('.media-item:has(video) input').isChecked(),false);
 await videoReview.locator('.media-item:has(video) input').check();
 await videoReview.locator('#reviewed').check();await videoReview.waitForFunction(()=>!document.getElementById('export').disabled);
 await videoReview.locator('#export').click();await videoReview.locator('#result:not([hidden])').waitFor();
 assert.equal((await api('state',99999)).session,null,'export ends the task');
 const videoZip=unzipSync(await fs.readFile((await lastDownload()).filename));assert.equal(Object.keys(videoZip).filter(n=>n.endsWith('.webm')).length,1);const videoName=Object.keys(videoZip).find(n=>n.endsWith('.webm'));
 assert.ok(videoName);assert.deepEqual([...videoZip[videoName].slice(0,4)],[0x1a,0x45,0xdf,0xa3]);
 passed('real tab video remains playable and exports after browser restart; unselected video stays out');
 }
 assert.deepEqual(errors,[]);
 await fs.writeFile(path.join(temp,'result.json'),JSON.stringify({checks,extensionId,downloadDir,errors},null,2));
 console.log('ARTIFACTS',artifactDir);
}catch(e){console.error(e);if(context){for(const page of context.pages())if(page.url().includes('popup.html')||page.url().includes('review.html'))await page.screenshot({path:path.join(artifactDir,`failure-${page.url().includes('review.html')?'review':'popup'}.png`),fullPage:true}).catch(()=>{});}console.log('ARTIFACTS',artifactDir);process.exitCode=1;}
finally{await context?.close();for(const s of servers)await new Promise(r=>s.close(r));if(process.env.ARTIFACT_DIR)await fs.rm(temp,{recursive:true,force:true});}
