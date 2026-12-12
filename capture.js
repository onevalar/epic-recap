// Collectors that run in the extension itself rather than in the page:
// key-moment screenshots, every network request the browser makes for the tab,
// system CPU / memory samples, and events pages hand over when they unload.
// Per-tab data lives in chrome.storage.local (cleared on browser start); the
// recording flag lives in chrome.storage.session. Continuous recordings are cut
// into segments, which are kept per site in chrome.storage.local.

import './privacy.js';

export const MAX_MINUTES = 10;
export const SEGMENT_MINUTES = 5;
// Continuous mode keeps, and finally exports, this much before now (or before the stop).
export const CONTINUOUS_KEEP_MINUTES = 30;
// Four simultaneous tabs share one site's index. Allow partial edge segments
// and a bounded margin for tab closures within the same half-hour.
export const MAX_SEGMENTS = 4 * (Math.ceil(CONTINUOUS_KEEP_MINUTES / SEGMENT_MINUTES) + 2);
const SHOT_LIMITS = { manual: { max: 18, reserved: 6 }, continuous: { max: 12, reserved: 4 } };
const MIN_SHOT_GAP = 1000; // Chrome allows about two captures per second
const MAX_NET = 5000;
const MAX_SWITCHES = 1000;
const MAX_PERF = 200;
const { MASK, SENSITIVE, redactText } = globalThis.__epicRecapPrivacy;

const KEY = {
  rec: (tab) => `rec:${tab}`,
  shots: (tab) => `shots:${tab}`,
  shot: (tab, id) => `shot:${tab}:${id}`,
  net: (tab) => `net:${tab}`,
  perf: (tab) => `perf:${tab}`,
  device: (tab) => `device:${tab}`,
  handover: (tab) => `cur:${tab}`,
  handoverCounts: (tab) => `cur:counts:${tab}`,
  segments: (origin) => `segs:${origin}`,
  segment: (id) => `seg:${id}`,
  segmentShot: (id, shotId) => `segshot:${id}:${shotId}`,
};
const PER_TAB_PREFIXES = ['shots:', 'shot:', 'net:', 'perf:', 'device:', 'cur:', 'switches'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const local = chrome.storage.local;
const getOne = async (key, fallback) => (await local.get(key))[key] ?? fallback;

// Storage writes are read-modify-write, so they all go through one queue.
let queue = Promise.resolve();
export const enqueue = (job) => {
  const run = queue.then(job);
  queue = run.catch(() => {});
  return run;
};

// ---------- recording flag ----------

export async function getRecording(tabId) {
  const rec = (await chrome.storage.session.get(KEY.rec(tabId)))[KEY.rec(tabId)];
  if (!rec) return null;
  return rec.mode === 'continuous' || Date.now() < rec.startedAt + MAX_MINUTES * 60000 ? rec : null;
}

export async function setRecording(tabId, rec) {
  await chrome.storage.session.set({ [KEY.rec(tabId)]: rec });
  updateNetworkOwner(tabId, rec);
}
export async function clearRecording(tabId) {
  await chrome.storage.session.remove(KEY.rec(tabId));
  updateNetworkOwner(tabId, null);
}

// Every tab currently recording, as [{ tabId, ...rec }].
export async function recordingTabsList(mode) {
  const all = await chrome.storage.session.get(null);
  return Object.entries(all)
    .filter(([k, v]) => k.startsWith('rec:') && (!mode || v.mode === mode))
    .map(([k, v]) => ({ tabId: Number(k.slice(4)), ...v }));
}

// The manual recording session (one at a time; it may span several tabs).
export async function getSession() {
  const current = (await chrome.storage.session.get('session')).session;
  if (current) return current;
  const { manualSession, manualArchive, exportTask } = await local.get(['manualSession', 'manualArchive', 'exportTask']);
  let saved = manualSession;
  // Recover stopped drafts made by earlier versions too.
  if (!saved && manualArchive?.parts?.length) {
    saved = { startedAt: Number(manualArchive.runId),
      stoppedAt: Math.max(...manualArchive.parts.map(p => p.meta?.recording?.stoppedAt || p.endedAt || p.startedAt)),
      tabs: Object.fromEntries(manualArchive.parts.map(p => [p.tabId, { title: p.meta.title, url: p.meta.url }])) };
  }
  if (!saved) return null;
  const recovered = { ...saved, recovered: true,
    stoppedAt: saved.stoppedAt || manualArchive?.savedAt || saved.startedAt,
    stopReason: saved.stoppedAt ? saved.stopReason : 'restart',
    lastExport: saved.lastExport || (exportTask?.runId === String(saved.startedAt) ? exportTask.result : undefined) };
  await setSession(recovered);
  return recovered;
}
export async function setSession(session) {
  if (session) {
    await local.set({ manualSession: session });
    await chrome.storage.session.set({ session });
  } else {
    await local.remove('manualSession');
    await chrome.storage.session.remove('session');
  }
}

export function clearCollected(tabId) {
  return enqueue(async () => {
    netBuffer.delete(tabId);
    lastCpu.delete(tabId);
    lastShot.delete(tabId);
    const list = await getOne(KEY.shots(tabId), []);
    await local.remove([
      KEY.shots(tabId), ...list.map((s) => KEY.shot(tabId, s.id)),
      KEY.net(tabId), KEY.perf(tabId), KEY.device(tabId), KEY.handover(tabId), KEY.handoverCounts(tabId),
    ]);
  });
}

// Per-tab data from a previous browser session belongs to tabs that no longer exist.
export async function clearAllTabData() {
  const keys = Object.keys(await local.get(null)).filter((k) => PER_TAB_PREFIXES.some((p) => k.startsWith(p)));
  await local.remove(keys);
}

// ---------- screenshots ----------

const lastShot = new Map();

export function handleShotRequest(tab, req) {
  return enqueue(() => takeShot(tab.id, req));
}

async function takeShot(tabId, { id, problem, marker, startedAt }) {
  const rec = await getRecording(tabId);
  if (!rec || (startedAt != null && startedAt !== rec.startedAt) || typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(id)) return;
  const limit = SHOT_LIMITS[rec.mode] || SHOT_LIMITS.manual;
  const normalMax = limit.max - limit.reserved;
  const list = await getOne(KEY.shots(tabId), []);
  if (list.some(s => s.id === id)) return;
  // If normal quota is exhausted only because problem shots already fill the entire limit, skip normal shots.
  if (!problem && list.length >= limit.max && !list.some((s) => !s.problem)) return;
  const wait = (lastShot.get(tabId) || 0) + MIN_SHOT_GAP - Date.now();
  if (wait > 0) {
    if (!problem) return;
    await sleep(wait);
  }
  // Only the tab the user is looking at can be captured.
  const tab = await chrome.tabs.get(tabId);
  const allowed = t => t.active && /^https?:/.test(t.url || '') &&
    (rec.mode !== 'continuous' || new URL(t.url).origin === rec.origin);
  if (!allowed(tab) || (await getRecording(tabId))?.startedAt !== rec.startedAt) return;
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
  lastShot.set(tabId, Date.now());
  // captureVisibleTab targets the window. Reject a result if the user
  // switched pages, navigated or ended recording during the async capture.
  const after = await chrome.tabs.get(tabId);
  if (!allowed(after) || after.windowId !== tab.windowId || after.url !== tab.url ||
      (await getRecording(tabId))?.startedAt !== rec.startedAt) return;
  const nextList = [...list];
  const removedKeys = [];
  if (!problem) {
    const normalCount = nextList.filter((s) => !s.problem).length;
    if (normalCount >= normalMax || nextList.length >= limit.max) {
      const idx = nextList.findIndex((s) => !s.problem);
      if (idx === -1) return;
      const [old] = nextList.splice(idx, 1);
      removedKeys.push(KEY.shot(tabId, old.id));
    }
  } else if (nextList.length >= limit.max) {
    let idx = nextList.findIndex((s) => !s.problem);
    if (idx === -1) idx = nextList.findIndex((s) => !s.marker);
    if (idx === -1 && !marker) return;
    if (idx === -1) idx = 0;
    const [old] = nextList.splice(idx, 1);
    removedKeys.push(KEY.shot(tabId, old.id));
  }
  const entry = { id, t: Date.now(), problem: Boolean(problem), ...(marker ? { marker: true } : {}) };
  await local.set({
    [KEY.shot(tabId, id)]: dataUrl,
    [KEY.shots(tabId)]: [...nextList, entry],
  });
  if (removedKeys.length) await local.remove(removedKeys);
}

export async function getShots(tabId) {
  const list = await getOne(KEY.shots(tabId), []);
  const images = await local.get(list.map((s) => KEY.shot(tabId, s.id)));
  return list.map((s) => ({ ...s, dataUrl: images[KEY.shot(tabId, s.id)] })).filter((s) => s.dataUrl);
}

export async function countShots(tabId) {
  return (await getOne(KEY.shots(tabId), [])).length;
}

// ---------- every network request (webRequest) ----------

const recordingTabs = new Map();
const pending = new Map();
function updateNetworkOwner(tabId, rec) {
  const old = recordingTabs.get(tabId);
  if (rec && old?.startedAt === rec.startedAt && old.mode === rec.mode) return;
  if (old) {
    for (const [id, request] of pending) if (request.tabId === tabId) pending.delete(id);
  }
  if (rec) recordingTabs.set(tabId, rec);
  else recordingTabs.delete(tabId);
}
const ready = chrome.storage.session.get(null).then((all) => {
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith('rec:')) updateNetworkOwner(Number(k.slice(4)), v);
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  for (const [k, { newValue }] of Object.entries(changes)) {
    if (k.startsWith('rec:')) updateNetworkOwner(Number(k.slice(4)), newValue);
  }
});

function redactUrl(u) {
  const s = globalThis.__epicRecapPrivacy.redactUrl(u);
  return s.length > 400 ? `${s.slice(0, 400)}…` : s;
}

function headerObject(list) {
  const out = {};
  for (const { name, value } of list || []) out[name] = SENSITIVE.test(name) ? MASK : redactText(value);
  return out;
}

const netBuffer = new Map();
let flushTimer;

export async function onBeforeRequest(d) {
  await ready;
  const rec = recordingTabs.get(d.tabId);
  if (!rec || d.timeStamp < rec.startedAt || (rec.mode === 'manual' && d.timeStamp >= rec.startedAt + MAX_MINUTES * 60000)) return;
  if (rec.mode === 'continuous') {
    if (d.type === 'main_frame') {
      pending.delete(d.requestId);
      if (new URL(d.url).origin !== rec.origin) return;
    } else if (d.frameId === 0 && d.initiator && d.initiator !== rec.origin) return;
  }
  pending.set(d.requestId, { tabId: d.tabId,
    t: Math.round(d.timeStamp), method: d.method, url: redactUrl(d.url), type: d.type,
    inFrame: d.frameId !== 0, initiator: d.initiator,
  });
}

export async function onSendHeaders(d) {
  await ready;
  const p = pending.get(d.requestId);
  if (p) p.requestHeaders = headerObject(d.requestHeaders);
}

export async function onCompleted(d) {
  await ready;
  finish(d, { status: d.statusCode, fromCache: d.fromCache, ip: d.ip, responseHeaders: d.responseHeaders });
}

export async function onErrorOccurred(d) {
  await ready;
  finish(d, { error: d.error });
}

function finish(d, extra) {
  const p = pending.get(d.requestId);
  if (!p) return;
  pending.delete(d.requestId);
  if (p.tabId !== d.tabId) return;
  const entry = { ...p, ...extra, duration: Math.round(d.timeStamp - p.t) };
  entry.failed = Boolean(entry.error) || entry.status >= 400;
  // Headers are only worth keeping for the requests that went wrong.
  if (entry.failed) entry.responseHeaders = headerObject(extra.responseHeaders);
  else { delete entry.requestHeaders; delete entry.responseHeaders; }
  if (!netBuffer.has(d.tabId)) netBuffer.set(d.tabId, []);
  netBuffer.get(d.tabId).push(entry);
  if (!flushTimer) flushTimer = setTimeout(() => flushNetwork().catch(() => {}), 1000);
}

export function flushNetwork() {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  return enqueue(async () => {
    for (const [tabId, entries] of netBuffer) {
      netBuffer.delete(tabId);
      const list = (await getOne(KEY.net(tabId), [])).concat(entries);
      while (list.length > MAX_NET) {
        const i = list.findIndex((e) => !e.failed);
        list.splice(i === -1 ? 0 : i, 1);
      }
      await local.set({ [KEY.net(tabId)]: list });
    }
  });
}

// ---------- CPU / memory ----------

const lastCpu = new Map();

export function handleTick(tab, { heapUsed, heapLimit, device }) {
  enqueue(async () => {
    if (!(await getRecording(tab.id))) return;
    const [cpu, mem] = await Promise.all([chrome.system.cpu.getInfo(), chrome.system.memory.getInfo()]);
    const totals = cpu.processors.reduce(
      (sum, p) => ({ busy: sum.busy + p.usage.total - p.usage.idle, total: sum.total + p.usage.total }),
      { busy: 0, total: 0 },
    );
    const prev = lastCpu.get(tab.id);
    lastCpu.set(tab.id, totals);
    const sample = {
      t: Date.now(),
      cpuPercent: prev && totals.total > prev.total ? Math.round((100 * (totals.busy - prev.busy)) / (totals.total - prev.total)) : null,
      memAvailable: mem.availableCapacity,
      heapUsed: heapUsed ?? null,
    };
    const perf = (await getOne(KEY.perf(tab.id), [])).concat(sample).slice(-MAX_PERF);
    await local.set({
      [KEY.perf(tab.id)]: perf,
      [KEY.device(tab.id)]: {
        cpuModel: cpu.modelName, cpuCores: cpu.numOfProcessors, arch: cpu.archName,
        memTotal: mem.capacity, heapLimit: heapLimit ?? null, ...device,
      },
    });
  });
}

// ---------- events handed over by unloading pages ----------

export const countsOf = (events) => ({
  actions: events.filter((e) => e.type === 'action').length,
  errors: events.filter((e) => ['error', 'rejection', 'resource-error'].includes(e.type) || (e.type === 'console' && e.level === 'error')).length,
  failedRequests: events.filter((e) => e.type === 'network' && (!e.status || e.status >= 400 || e.bizError)).length,
});

export async function getHandoverCounts(tabId, startedAt) {
  const saved = await getOne(KEY.handoverCounts(tabId));
  return saved?.startedAt === startedAt ? saved?.counts : null;
}

export function handleHandover(tab, frameId, { events, isTop, url, title }) {
  return enqueue(async () => {
    // Accept them while the tab records, or (stopped, not yet exported) while it belongs to the session.
    const rec = await getRecording(tab.id);
    const session = rec ? null : await getSession();
    const startedAt = rec?.startedAt ?? (!session?.recovered && session?.tabs[tab.id] ? session.startedAt : null);
    if (startedAt == null) return;
    if (!Array.isArray(events)) return;
    isTop = frameId === 0;
    if (isTop && rec?.mode === 'continuous') {
      try { if (new URL(url).origin !== rec.origin) return; } catch { return; }
    }
    const saved = await getOne(KEY.handover(tab.id), { events: [], page: null });
    const known = new Set(saved.events.map((e) => e.id));
    for (const e of events) {
      if (!e || typeof e.id !== 'string' || !Number.isFinite(e.t) || e.t < startedAt || known.has(e.id)) continue;
      known.add(e.id);
      saved.events.push(isTop ? e : { ...e, frame: url });
    }
    // Reloads and subframes share a per-tab budget, independent of how many
    // documents were visited. Keep failures and actions ahead of routine logs.
    const sizes = saved.events.map(e => JSON.stringify(e).length * 2);
    let bytes = sizes.reduce((total, n) => total + n, 0);
    let count = sizes.length;
    for (const priority of [false, true]) {
      for (let i = 0; i < saved.events.length && (bytes > 10 * 1024 * 1024 || count > 10000); i++) {
        const e = saved.events[i];
        if (!e) continue;
        const routine = (e.type === 'console' && ['log','info','debug'].includes(e.level)) ||
          (e.type === 'network' && e.status > 0 && e.status < 400 && !e.bizError);
        if (!priority && !routine) continue;
        saved.events[i] = null;
        bytes -= sizes[i];
        count--;
      }
    }
    saved.dropped = (saved.dropped || 0) + (saved.events.length - count);
    saved.events = saved.events.filter(Boolean);
    if (isTop) saved.page = { url, title };
    const counts = { ...countsOf(saved.events), requests: saved.events.filter(e => e.type === 'network').length,
      events: count, bytes };
    await local.set({
      [KEY.handover(tab.id)]: saved,
      [KEY.handoverCounts(tab.id)]: { startedAt, counts },
    });
  });
}

export async function getCollected(tabId) {
  await flushNetwork();
  const s = await local.get([KEY.net(tabId), KEY.perf(tabId), KEY.device(tabId), KEY.handover(tabId)]);
  return {
    net: s[KEY.net(tabId)] || [],
    perf: s[KEY.perf(tabId)] || [],
    device: s[KEY.device(tabId)] || null,
    handover: s[KEY.handover(tabId)] || { events: [], page: null },
  };
}

// ---------- switching between recorded tabs ----------

export function recordSwitch(entry) {
  return enqueue(async () => {
    const list = (await getOne('switches', [])).concat(entry).slice(-MAX_SWITCHES);
    await local.set({ switches: list });
  });
}

export async function getSwitches(from, to = Date.now()) {
  return (await getOne('switches', [])).filter((s) => s.t >= from && s.t <= to);
}

// ---------- continuous-mode segments, kept per site ----------

export async function getContinuousSites() {
  return getOne('continuousSites', {});
}

export async function setContinuousSite(origin, on) {
  const sites = await getContinuousSites();
  if (on) sites[origin] = true; else delete sites[origin];
  await local.set({ continuousSites: sites });
}

export const listSegments = (origin) => getOne(KEY.segments(origin), []);

// `segment` carries its screenshots with image data; they are stored separately.
export function saveSegment(origin, segment) {
  return enqueue(async () => {
    const { shots, ...data } = segment;
    const previous = await getOne(KEY.segments(origin), []);
    const existing = previous.some(s => s.id === segment.id) ? await getOne(KEY.segment(segment.id), null) : null;
    const index = previous.filter(s => s.id !== segment.id);
    index.push({ id: segment.id, tabId: segment.tabId, startedAt: segment.startedAt, endedAt: segment.endedAt, title: segment.meta?.title, counts: segment.counts });
    index.sort((a, b) => a.startedAt - b.startedAt);
    const cutoff = Math.max(...index.map(s => s.endedAt)) - CONTINUOUS_KEEP_MINUTES * 60000;
    const kept = index.filter(s => s.endedAt >= cutoff).slice(-MAX_SEGMENTS);
    const removed = index.filter(s => !kept.includes(s));
    await local.set({
      [KEY.segments(origin)]: kept,
      [KEY.segment(segment.id)]: { ...data, shots: shots.map(({ dataUrl, ...s }) => s) },
      ...Object.fromEntries(shots.map((s) => [KEY.segmentShot(segment.id, s.id), s.dataUrl])),
    });
    const stale = existing?.shots?.filter(old => !shots.some(s => s.id === old.id)) || [];
    if (stale.length) await local.remove(stale.map(s => KEY.segmentShot(segment.id, s.id)));
    for (const old of removed) await removeSegmentData(old.id);
  });
}

async function removeSegmentData(id) {
  const seg = await getOne(KEY.segment(id), null);
  await local.remove([KEY.segment(id), ...(seg?.shots || []).map((s) => KEY.segmentShot(id, s.id))]);
}

export async function loadSegment(id) {
  const seg = await getOne(KEY.segment(id), null);
  if (!seg) return null;
  const images = await local.get(seg.shots.map((s) => KEY.segmentShot(id, s.id)));
  return { ...seg, shots: seg.shots.map((s) => ({ ...s, dataUrl: images[KEY.segmentShot(id, s.id)] })).filter((s) => s.dataUrl) };
}

export function clearSegments(origin) {
  return enqueue(async () => {
    for (const s of await getOne(KEY.segments(origin), [])) await removeSegmentData(s.id);
    await local.remove(KEY.segments(origin));
  });
}

export async function segmentBytes(origin) {
  const index = await listSegments(origin);
  if (!index.length) return 0;
  const keys = [KEY.segments(origin)];
  for (const s of index) {
    keys.push(KEY.segment(s.id));
    const seg = await getOne(KEY.segment(s.id), null);
    for (const shot of seg?.shots || []) keys.push(KEY.segmentShot(s.id, shot.id));
  }
  return local.getBytesInUse(keys);
}
