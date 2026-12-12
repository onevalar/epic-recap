// Only forward collector signals. Extension commands come from the popup or
// review page, never from events dispatched by the website.
document.addEventListener('__epicTS:signal', (e) => {
  try {
    const msg = JSON.parse(e.detail);
    if (!['shot', 'tick', 'flush'].includes(msg?.type) || msg.target) return;
    if (msg.type === 'shot' && (typeof msg.id !== 'string' || !/^[a-z0-9]{1,32}$/.test(msg.id))) return;
    if (msg.type === 'flush' && !Array.isArray(msg.events)) return;
    chrome.runtime.sendMessage({ ...msg, marker: false }).catch(() => {});
  } catch {}
});

async function joinRecording() {
  try {
    const rec = await chrome.runtime.sendMessage({ type: 'hello' });
    if (rec) document.dispatchEvent(new CustomEvent('__epicTS:control', { detail: JSON.stringify(rec) }));
  } catch {}
}
joinRecording();
// A restored page must ask again: the previous recording may have ended.
addEventListener('pageshow', e => { if (e.persisted) joinRecording(); });
