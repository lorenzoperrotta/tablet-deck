#!/usr/bin/env node
// Deck helper para Linux (Ubuntu / GNOME). Mismo protocolo que helper/deckhelper.exe:
// recibe comandos por stdin (uno por línea, campos separados por TAB) y responde una línea JSON por stdout.
//
// Herramientas que usa (las instala linux/install.sh):
//   audio ............ wpctl (PipeWire) y pactl
//   brillo ........... brightnessctl (solo pantallas con backlight, ej. notebooks)
//   tema ............. gsettings (org.gnome.desktop.interface color-scheme)
//   bloqueo .......... gdbus (org.gnome.ScreenSaver) o loginctl
//   multimedia ....... playerctl
//   teclas ........... xdotool (X11) o ydotool (Wayland, necesita ydotoold corriendo)
//   ventanas ......... wmctrl (solo X11: en Wayland GNOME no deja enfocar ventanas de otra app)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFile, spawn } = require('child_process');

const WAYLAND = !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland';
if (!process.env.YDOTOOL_SOCKET && process.env.XDG_RUNTIME_DIR) {
  const sock = path.join(process.env.XDG_RUNTIME_DIR, 'ydotool.sock');   // el que crea linux/ydotoold.service
  if (fs.existsSync(sock)) process.env.YDOTOOL_SOCKET = sock;
}

// Corre un comando y nunca falla: { ok, out }.
function run(cmd, args = [], timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 << 20 }, (err, stdout) =>
      resolve({ ok: !err, out: String(stdout || '') }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Cache simple para lo que es caro de leer en cada "state".
function cached(ms, fn) {
  let at = 0, val, pending = null;
  const get = async () => {
    if (Date.now() - at < ms) return val;
    if (!pending) pending = fn().then((v) => { val = v; at = Date.now(); pending = null; return v; });
    return pending;
  };
  get.reset = () => { at = 0; };
  return get;
}

// ---------- audio (PipeWire) ----------
const SINK = '@DEFAULT_AUDIO_SINK@', SOURCE = '@DEFAULT_AUDIO_SOURCE@';
async function getVol(dev) {
  const r = await run('wpctl', ['get-volume', dev]);
  const m = r.ok && /Volume:\s*([\d.]+)/.exec(r.out);
  if (!m) return null;
  return { vol: Math.round(parseFloat(m[1]) * 100), muted: /\[MUTED\]/.test(r.out) };
}
const setMute = (dev, on) => run('wpctl', ['set-mute', dev, on ? '1' : '0']);
const setVol = (dev, pct) => run('wpctl', ['set-volume', dev, (clamp(pct, 0, 100) / 100).toFixed(2)]);

async function stepVolume(delta) {
  const s = await getVol(SINK);
  if (!s) return;
  const cur = s.vol;
  const next = clamp(delta > 0 ? (Math.floor(cur / 2) + 1) * 2 : (Math.floor((cur + 1) / 2) - 1) * 2, 0, 100);
  await setVol(SINK, next);
  if (delta > 0) await setMute(SINK, false);   // subir saca el mute; bajar no lo toca
}
async function setVolume(pct) {
  await setVol(SINK, pct);
  if (pct > 0) await setMute(SINK, false);
}
async function toggleSpeaker() {
  await run('wpctl', ['set-mute', SINK, 'toggle']);
}
// Todos los micrófonos: las apps pueden usar uno que no es el predeterminado.
async function toggleMic() {
  const ref = await getVol(SOURCE);
  if (!ref) return;
  const mute = !ref.muted;
  await setMute(SOURCE, mute);
  const r = await run('pactl', ['list', 'short', 'sources']);
  if (!r.ok) return;
  for (const line of r.out.split('\n')) {
    const name = line.split('\t')[1];
    if (name && !name.endsWith('.monitor')) await run('pactl', ['set-source-mute', name, mute ? '1' : '0']);
  }
}

// ---------- brillo (pantalla interna) ----------
const getBright = cached(5000, async () => {
  const r = await run('brightnessctl', ['-m', '-c', 'backlight', 'info']);
  const m = r.ok && /,(\d+)%,/.exec(r.out);
  return m ? +m[1] : -1;
});
async function setBright(v) {
  await run('brightnessctl', ['-q', '-c', 'backlight', 'set', clamp(v, 1, 100) + '%']);   // 1 %: nunca negro total
  getBright.reset();
}

// ---------- batería ----------
function battery() {
  const dir = '/sys/class/power_supply';
  let bat = null, ac = false;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const n of names) {
    const rd = (f) => { try { return fs.readFileSync(path.join(dir, n, f), 'utf8').trim(); } catch { return null; } };
    const type = rd('type');
    if (type === 'Mains' && rd('online') === '1') ac = true;
    if (type === 'Battery' && rd('scope') !== 'Device' && !bat) {
      const cap = parseInt(rd('capacity'), 10);
      if (Number.isFinite(cap)) bat = { pct: cap, status: rd('status') };
    }
  }
  if (!bat) return null;
  return { pct: bat.pct, charging: ac || bat.status === 'Charging' || bat.status === 'Full' };
}

// ---------- modo claro / oscuro (GNOME) ----------
const lightTheme = cached(2000, async () => {
  const r = await run('gsettings', ['get', 'org.gnome.desktop.interface', 'color-scheme']);
  if (!r.ok) return null;
  return !/prefer-dark/.test(r.out);
});
async function toggleTheme() {
  lightTheme.reset();
  const light = await lightTheme();
  const dark = light !== false;   // si era claro (o no se sabe), pasar a oscuro
  await run('gsettings', ['set', 'org.gnome.desktop.interface', 'color-scheme', dark ? 'prefer-dark' : 'default']);
  // Ubuntu también cambia el tema GTK (Yaru ↔ Yaru-dark, con su color de acento).
  const g = await run('gsettings', ['get', 'org.gnome.desktop.interface', 'gtk-theme']);
  const cur = g.ok ? g.out.trim().replace(/^'|'$/g, '') : '';
  if (/^Yaru/.test(cur)) {
    const base = cur.replace(/-dark$/, '');
    await run('gsettings', ['set', 'org.gnome.desktop.interface', 'gtk-theme', dark ? base + '-dark' : base]);
  }
  lightTheme.reset();
}

// ---------- sesión bloqueada ----------
let sessionId = null;
async function graphicalSession() {
  if (sessionId) return sessionId;
  const r = await run('loginctl', ['show-user', os.userInfo().username, '-p', 'Display', '--value']);
  sessionId = r.ok && r.out.trim() ? r.out.trim() : null;
  return sessionId;
}
async function sessionLocked() {
  const r = await run('gdbus', ['call', '--session', '--dest', 'org.gnome.ScreenSaver', '--object-path', '/org/gnome/ScreenSaver',
    '--method', 'org.gnome.ScreenSaver.GetActive'], 2000);
  if (r.ok && /\((true|false),?\)/.test(r.out)) return /true/.test(r.out);
  const id = await graphicalSession();
  if (!id) return false;
  const l = await run('loginctl', ['show-session', id, '-p', 'LockedHint', '--value']);
  return l.ok && l.out.trim() === 'yes';
}
async function lock() {
  const r = await run('gdbus', ['call', '--session', '--dest', 'org.gnome.ScreenSaver', '--object-path', '/org/gnome/ScreenSaver',
    '--method', 'org.gnome.ScreenSaver.Lock']);
  if (r.ok) return;
  const id = await graphicalSession();
  if (id) await run('loginctl', ['lock-session', id]);
  else await run('xdg-screensaver', ['lock']);
}

// ---------- qué app usa la cámara / el micrófono ----------
// Cámara: procesos con /dev/video* abierto. Micrófono: grabaciones activas de PulseAudio/PipeWire.
function cameraUsers() {
  const out = [];
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch { return out; }
  for (const pid of pids) {
    let fds;
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let t;
      try { t = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      if (t.startsWith('/dev/video')) {
        let comm = '', cmdline = '';
        try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch {}
        try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch {}
        out.push(comm + ' ' + cmdline);
        break;
      }
    }
  }
  return out;
}
async function micUsers() {
  const r = await run('pactl', ['list', 'source-outputs']);
  if (!r.ok) return [];
  return [...r.out.matchAll(/application\.(?:process\.binary|name) = "([^"]*)"/g)].map((m) => m[1]);
}
function appFrom(list) {
  for (const s of list) {
    const k = s.toLowerCase();
    if (k.includes('zoom')) return 'zoom';
    if (k.includes('teams')) return 'teams';
    if (k.includes('chrome') || k.includes('chromium') || k.includes('msedge')) return 'meet';
  }
  return null;
}
const meetingInfo = cached(2000, async () => {
  const cam = cameraUsers();
  const mic = await micUsers();
  return { camOn: cam.length > 0, meeting: appFrom(cam) || appFrom(mic) };
});

// ---------- multimedia (playerctl) ----------
const PLAYERS = 'spotify,%any';
const spotifyTitle = cached(2000, async () => {
  const r = await run('playerctl', ['-p', 'spotify', 'metadata', '--format', '{{status}}\t{{artist}} - {{title}}']);
  if (!r.ok || !r.out.trim()) return null;
  const [status, title] = r.out.trim().split('\t');
  return status === 'Playing' ? title : 'Spotify';
});
const media = (cmd) => run('playerctl', ['-p', PLAYERS, cmd]);

// ---------- teclas ----------
// Acepta códigos virtuales de Windows (los de config.json: 91 = Win, 16 = Shift, ...) o nombres
// ("super", "shift", "ctrl", "alt", "print", "a", "f5", ...). Para cada tecla: [código evdev, nombre xdotool].
const KEYS = {
  super: [125, 'super'], win: [125, 'super'], meta: [125, 'super'],
  shift: [42, 'shift'], ctrl: [29, 'ctrl'], control: [29, 'ctrl'], alt: [56, 'alt'], altgr: [100, 'ISO_Level3_Shift'],
  print: [99, 'Print'], esc: [1, 'Escape'], escape: [1, 'Escape'], enter: [28, 'Return'], return: [28, 'Return'],
  tab: [15, 'Tab'], space: [57, 'space'], backspace: [14, 'BackSpace'], delete: [111, 'Delete'], insert: [110, 'Insert'],
  home: [102, 'Home'], end: [107, 'End'], pageup: [104, 'Prior'], pagedown: [109, 'Next'],
  left: [105, 'Left'], up: [103, 'Up'], right: [106, 'Right'], down: [108, 'Down'],
};
'qwertyuiop'.split('').forEach((c, i) => { KEYS[c] = [16 + i, c]; });
'asdfghjkl'.split('').forEach((c, i) => { KEYS[c] = [30 + i, c]; });
'zxcvbnm'.split('').forEach((c, i) => { KEYS[c] = [44 + i, c]; });
'1234567890'.split('').forEach((c, i) => { KEYS[c] = [2 + i, c]; });
for (let i = 1; i <= 12; i++) KEYS['f' + i] = [i <= 10 ? 58 + i : 76 + i, 'F' + i];
const VK = { 91: 'super', 92: 'super', 16: 'shift', 160: 'shift', 17: 'ctrl', 162: 'ctrl', 18: 'alt', 164: 'alt', 44: 'print',
  27: 'esc', 13: 'enter', 9: 'tab', 32: 'space', 8: 'backspace', 46: 'delete', 45: 'insert', 36: 'home', 35: 'end',
  33: 'pageup', 34: 'pagedown', 37: 'left', 38: 'up', 39: 'right', 40: 'down' };
for (let c = 65; c <= 90; c++) VK[c] = String.fromCharCode(c).toLowerCase();
for (let c = 48; c <= 57; c++) VK[c] = String.fromCharCode(c);
for (let i = 1; i <= 12; i++) VK[111 + i] = 'f' + i;

function parseKeys(spec) {
  return String(spec).split(/[,+]/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    .map((s) => KEYS[/^\d+$/.test(s) && s.length > 1 ? VK[+s] : s] || KEYS[VK[+s]] || null);
}
async function combo(spec) {
  const keys = parseKeys(spec);
  if (!keys.length || keys.includes(null)) return { ok: false, error: 'tecla desconocida' };
  if (!WAYLAND) {
    const r = await run('xdotool', ['key', '--clearmodifiers', keys.map((k) => k[1]).join('+')]);
    if (r.ok) return { ok: true };
  }
  // ydotool 1.x: "código:1" aprieta, "código:0" suelta.
  const seq = [...keys.map((k) => `${k[0]}:1`), ...keys.slice().reverse().map((k) => `${k[0]}:0`)];
  const r = await run('ydotool', ['key', ...seq]);
  if (r.ok) return { ok: true };
  // ydotool 0.1.x (sintaxis vieja con nombres).
  const old = await run('ydotool', ['key', keys.map((k) => k[1]).join('+')]);
  return old.ok ? { ok: true } : { ok: false, error: 'No pude simular teclas: ¿está corriendo ydotoold? (ver README)' };
}

// ---------- abrir apps y enfocar ventanas ----------
const expand = (s) => String(s || '').replace(/^~(?=\/|$)/, os.homedir()).replace(/\$\{?HOME\}?/g, os.homedir());
function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(s || '')))) out.push(expand(m[1] ?? m[2] ?? m[3]));
  return out;
}
function detached(cmd, args) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { detached: true, stdio: 'ignore' }); } catch { return resolve(false); }
    p.on('error', () => resolve(false));
    p.on('spawn', () => { p.unref(); resolve(true); });
  });
}
// target: URL / archivo (xdg-open), "app.desktop" (gtk-launch) o un ejecutable.
async function open(target, args) {
  target = expand(target);
  if (!target) return;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || (fs.existsSync(target) && !fs.statSync(target).isFile())) {
    await detached('xdg-open', [target]);
  } else if (target.endsWith('.desktop')) {
    await detached('gtk-launch', [target, ...splitArgs(args)]);
  } else if (!(await detached(target, splitArgs(args)))) {
    await detached('xdg-open', [target]);
  }
}

// Ventanas (solo X11): wmctrl -lx → "0x0400000a  0 code.Code  host  Título".
async function windows() {
  const r = await run('wmctrl', ['-lx']);
  if (!r.ok) return [];
  return r.out.split('\n').map((l) => /^(0x[0-9a-f]+)\s+-?\d+\s+(\S+)\s+\S+\s?(.*)$/i.exec(l)).filter(Boolean)
    .map((m) => ({ id: m[1], cls: m[2].toLowerCase(), title: m[3] || '' }));
}
async function findWin(proc, titleContains, titlePrefix) {
  if (WAYLAND) return null;
  const p = String(proc || '').toLowerCase();
  const list = await windows();
  return list.find((w) => (!p || w.cls.includes(p)) &&
    (!titleContains || w.title.toLowerCase().includes(titleContains.toLowerCase())) &&
    (!titlePrefix || w.title.toLowerCase().startsWith(titlePrefix.toLowerCase()))) || null;
}
async function front(w) {
  if (!w) return false;
  return (await run('wmctrl', ['-ia', w.id])).ok;
}
async function activeWin() {
  if (WAYLAND) return null;
  const r = await run('xdotool', ['getactivewindow']);
  return r.ok && r.out.trim() ? { id: '0x' + (+r.out.trim()).toString(16) } : null;
}

// Atajo de cámara de cada app. La ventana de la reunión tiene que tener el foco.
async function camKey(app) {
  const keys = { zoom: 'alt+v', teams: 'ctrl+shift+o', meet: 'ctrl+e' }[app];
  if (!keys) return { ok: false, error: 'no-window' };
  if (WAYLAND) {
    // En Wayland no se puede enfocar otra ventana desde afuera: solo Meet, que ya enfocó la extensión de Chrome.
    if (app !== 'meet') return { ok: false, error: 'no-focus' };
    await sleep(150);
    return combo(keys);
  }
  const prev = await activeWin();
  const w = app === 'zoom' ? await findWin('zoom') : app === 'teams' ? await findWin('teams') : await findWin('chrom', null, 'Meet');
  if (!w) return { ok: false, error: 'no-window' };
  if (!(await front(w))) return { ok: false, error: 'no-focus' };
  await sleep(150);
  await combo(keys);
  await sleep(150);
  if (prev && prev.id !== w.id) await run('wmctrl', ['-ia', prev.id]);
  return { ok: true };
}

// ---------- estado ----------
async function state() {
  const [mic, spk, mt, sp, bright, light] = await Promise.all([
    getVol(SOURCE), getVol(SINK), meetingInfo(), spotifyTitle(), getBright(), lightTheme(),
  ]);
  return {
    ok: true,
    hasMic: !!mic, micMuted: !!(mic && mic.muted),
    vol: spk ? spk.vol : 0, spkMuted: !!(spk && spk.muted),
    camOn: mt.camOn, meeting: mt.meeting,
    spotify: sp, battery: battery(),
    bright: bright >= 0 ? bright : null,
    light: light,
  };
}

const handlers = {
  state,
  mic: async () => { await toggleMic(); return state(); },
  'vol+': async () => { await stepVolume(2); return state(); },
  'vol-': async () => { await stepVolume(-2); return state(); },
  mute: async () => { await toggleSpeaker(); return state(); },
  volset: async (a) => { await setVolume(parseInt(a[1], 10) || 0); return state(); },
  theme: async () => { await toggleTheme(); return state(); },
  themerefresh: state,
  locked: async () => ({ ok: true, locked: await sessionLocked() }),
  play: async () => { await media('play-pause'); return { ok: true }; },
  next: async () => { await media('next'); return { ok: true }; },
  prev: async () => { await media('previous'); return { ok: true }; },
  lock: async () => { await lock(); return { ok: true }; },
  bright: async (a) => { await setBright(parseInt(a[1], 10) || 0); return state(); },
  brightstep: async (a) => {
    getBright.reset();
    const cur = await getBright();
    if (cur >= 0) await setBright(cur + (parseInt(a[1], 10) || 0));
    return state();
  },
  keys: (a) => combo(a[1]),
  open: async (a) => { await open(a[1], a[2]); return { ok: true }; },
  meeting: async () => ({ ok: true, meeting: (await meetingInfo()).meeting }),
  cam: (a) => camKey(a[1]),
  // focus <proc> <titleContains> <target> <args>: enfoca si existe, si no abre
  focus: async (a) => {
    const w = await findWin(a[1], a[2]);
    if (w && (await front(w))) return { ok: true, focused: true };
    await open(a[3], a[4]);
    return { ok: true, focused: false };
  },
  // front <proc> [titlePrefix]: en Wayland no hace falta (la extensión de Chrome ya enfocó la ventana).
  front: async (a) => {
    if (WAYLAND) return { ok: true };
    const name = a[1] === 'chrome' ? 'chrom' : a[1];
    return { ok: await front(await findWin(name, null, a[2])) };
  },
};

// Las respuestas tienen que salir en el mismo orden que los pedidos: se procesan de a uno.
let chain = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  chain = chain.then(async () => {
    const a = line.split('\t');
    let reply;
    try {
      const h = handlers[a[0]];
      reply = h ? await h(a) : { ok: false, error: 'unknown' };
    } catch (e) {
      reply = { ok: false, error: String(e && e.message || e) };
    }
    process.stdout.write(JSON.stringify(reply) + '\n');
  });
}).on('close', () => chain.then(() => process.exit(0)));
