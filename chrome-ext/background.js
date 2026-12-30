// Tablet Deck: se conecta al servidor local del deck y, cuando se toca un atajo,
// activa la pestaña que ya está abierta (o abre una nueva si no hay).
importScripts('token.js');

let ws = null;

function connect() {
  if (ws && ws.readyState <= 1) return;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${self.DECK_PORT}/ext?token=${self.DECK_TOKEN}`);
  } catch (e) { ws = null; return; }
  ws.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
    const ops = { focus, 'meet-state': meetState, 'meet-cam': () => meetToggle('cam'), 'meet-mic': () => meetToggle('mic') };
    if (ops[m.op]) {
      let r;
      try { r = await ops[m.op](m); } catch (e) { r = { ok: false, error: String(e) }; }
      if (ws) ws.send(JSON.stringify({ id: m.id, ...r }));
    }
  };
  ws.onclose = () => { ws = null; setTimeout(connect, 3000); };
  ws.onerror = () => {};
}

const MEET_CALL = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/;

async function focus(m) {
  const tabs = await chrome.tabs.query({});
  const match = m.match || [];
  // Preferir la pestaña activa de cada ventana y la usada más recientemente.
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  // Patrón con "http" = prefijo de URL; sin "http" = texto que debe aparecer en la URL (ej. el id de una página de Notion).
  const hit = (url, p) => (p.startsWith('http') ? url.startsWith(p) : url.includes(p));
  const tab = tabs.find((t) => t.url && match.some((p) => hit(t.url, p)) && (!m.only || MEET_CALL.test(t.url)));
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return { ok: true, found: true };
  }
  if (!m.url) return { ok: true, found: false };
  let win = null;
  try { win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }); } catch {}
  const created = await chrome.tabs.create({ url: m.url, active: true, ...(win ? { windowId: win.id } : {}) });
  await chrome.windows.update(created.windowId, { focused: true });
  return { ok: true, found: false };
}

// ---------- Google Meet ----------
// Windows dejó de registrar qué app usa la cámara, así que la reunión de Meet se detecta
// desde acá: una pestaña con una llamada (meet.google.com/xxx-xxxx-xxx) y su botón de cámara.
async function meetTab() {
  const tabs = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
  tabs.sort((a, b) => (b.audible ? 1 : 0) - (a.audible ? 1 : 0) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs.find((t) => MEET_CALL.test(t.url || '')) || null;
}

// Corre dentro de la pestaña de Meet. Los botones de cámara y micrófono tienen data-is-muted
// y "cámara"/"camera" o "micrófono"/"microphone" en su etiqueta.
// Devuelve { cam: {found, on}, mic: {found, on} } y, si click es 'cam' o 'mic', aprieta ese botón.
function meetButtonsInPage(click) {
  const all = [...document.querySelectorAll('[data-is-muted]')];
  const find = (re) => all.find((b) => re.test(b.getAttribute('aria-label') || ''));
  const btns = { cam: find(/c[aá]mara|camera|video/i), mic: find(/micr[oó]fono|microphone/i) };
  if (click && btns[click]) btns[click].click();
  const st = (b) => (b ? { found: true, on: b.getAttribute('data-is-muted') === 'false' } : { found: false });
  return { cam: st(btns.cam), mic: st(btns.mic) };
}

async function inMeet(tab, click) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: meetButtonsInPage, args: [click || null] });
  return (res && res.result) || { cam: { found: false }, mic: { found: false } };
}

async function meetState() {
  const tab = await meetTab();
  if (!tab) return { ok: true, meeting: false };
  let b = { cam: { found: false }, mic: { found: false } };
  try { b = await inMeet(tab, null); } catch {}
  return { ok: true, meeting: true, camOn: b.cam.found ? b.cam.on : null, micOn: b.mic.found ? b.mic.on : null };
}

// kind: 'cam' | 'mic'
async function meetToggle(kind) {
  const tab = await meetTab();
  if (!tab) return { ok: false, error: 'no-meet' };
  const before = (await inMeet(tab, null))[kind];
  if (!before.found) return { ok: false, error: 'no-button' };
  await inMeet(tab, kind);
  await new Promise((r) => setTimeout(r, 500));
  const after = (await inMeet(tab, null))[kind];
  // Si el clic no cambió el estado, el servidor prueba con otra vía.
  if (after.found && after.on === before.on) return { ok: false, error: 'no-change' };
  const on = after.found ? after.on : !before.on;
  return kind === 'cam' ? { ok: true, camOn: on } : { ok: true, micOn: on };
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create('deck-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
connect();
