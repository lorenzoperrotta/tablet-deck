#!/usr/bin/env node
// Modo demo: sirve la interfaz del deck (public/) con datos inventados, sin tablet, sin PC que controlar
// y sin Spotify. Sirve para ver cómo es el deck en el navegador y para sacar las capturas del README.
//
//   node tools/demo.js            → abrir http://localhost:8799 (mejor en una ventana de 1280×800)
//   http://localhost:8799/?view=lyrics | queue | library   → abre esa vista directamente
//
// Los botones responden (play, volumen, micrófono…) pero solo cambian el estado de mentira.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = +process.env.DEMO_PORT || 8799;
const PUB = path.join(__dirname, '..', 'public');
const TOKEN = 'demo';

// ---------- tapas dibujadas (SVG) ----------
function cover(a, b, c, shape) {
  const shapes = {
    sun: `<circle cx="300" cy="330" r="150" fill="${c}"/><rect y="390" width="600" height="210" fill="${b}" opacity=".85"/>
          <path d="M0 430h600M0 470h600M0 515h600M0 565h600" stroke="${a}" stroke-width="10" opacity=".55"/>`,
    rings: `<circle cx="300" cy="300" r="210" fill="none" stroke="${c}" stroke-width="26"/>
            <circle cx="300" cy="300" r="130" fill="none" stroke="${c}" stroke-width="18" opacity=".7"/>
            <circle cx="300" cy="300" r="55" fill="${c}"/>`,
    waves: `<path d="M0 360 Q150 260 300 360 T600 360 V600 H0z" fill="${c}"/>
            <path d="M0 440 Q150 350 300 440 T600 440 V600 H0z" fill="${b}" opacity=".8"/>`,
    grid: [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => (i + j) % 2 ? '' :
      `<rect x="${60 + i * 125}" y="${60 + j * 125}" width="105" height="105" rx="18" fill="${c}" opacity="${.45 + .15 * j}"/>`).join('')).join(''),
    peak: `<path d="M0 600 L210 250 L320 400 L430 190 L600 600z" fill="${c}"/><circle cx="470" cy="130" r="45" fill="${b}"/>`,
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
    <rect width="600" height="600" fill="url(#g)"/>${shapes[shape]}</svg>`;
}
const COVERS = {
  now: cover('#ff7a45', '#3b1c5a', '#ffd36e', 'sun'),
  q1: cover('#0f3d3e', '#1d6f6c', '#9be3c4', 'rings'),
  q2: cover('#1b2a6b', '#5b7cfa', '#c9d6ff', 'waves'),
  q3: cover('#5a1530', '#e0446a', '#ffc2d1', 'grid'),
  q4: cover('#24331f', '#7aa95c', '#e8f5c8', 'peak'),
  q5: cover('#2d2d2d', '#8a8a8a', '#f2f2f2', 'rings'),
};

// ---------- datos de mentira (canciones y artistas inventados) ----------
const TRACK = { title: 'Luces de la costanera', artist: 'Los Satélites del Sur', album: 'Verano en la terraza' };
const DUR = 214000;
const LYRICS = [
  'Se prende la ciudad cuando el sol se va', 'y el río se queda quieto a mirar',
  '♪', 'Caminamos sin apuro por la costanera', 'contando las luces que no se apagan',
  'Si mañana es lunes, que espere un poco más', 'esta noche nadie tiene que llegar',
  '♪', 'Luces de la costanera', 'brillan para los dos', 'luces de la costanera', 'y una radio con nuestra canción',
];
const QUEUE = [
  { name: 'Marea baja', artists: 'Faro Norte', image: 'q1' },
  { name: 'Postales de invierno', artists: 'Club de Ciclistas', image: 'q2', explicit: true },
  { name: 'Ruta 3', artists: 'Los Satélites del Sur', image: 'q3' },
  { name: 'Montaña', artists: 'Ana Ventura', image: 'q4' },
  { name: 'Lo que queda del domingo', artists: 'Faro Norte', image: 'q5' },
  { name: 'Ciudad dormida', artists: 'Club de Ciclistas', image: 'q2' },
];
const LIB = [
  ['Canciones que te gustan', 'playlist', 'Playlist · 312 canciones', 'q3'],
  ['Verano en la terraza', 'album', 'Álbum · Los Satélites del Sur', 'now'],
  ['Para concentrarse', 'playlist', 'Playlist · vos', 'q1'],
  ['Faro Norte', 'artist', 'Artista', 'q5'],
  ['Domingo lento', 'playlist', 'Playlist · vos', 'q4'],
  ['Club de Ciclistas', 'artist', 'Artista', 'q2'],
  ['Viajes largos', 'playlist', 'Playlist · vos', 'q2'],
  ['Montaña', 'album', 'Álbum · Ana Ventura', 'q4'],
];

const st = {
  playing: true, posAt: Date.now() - 74000, pos: 74000, liked: true, shuffle: false, repeat: 'off',
  vol: 42, spkMuted: false, micMuted: false, camOn: true, bright: 70, light: false, bt: 'on',
};
const pos = () => st.playing ? Math.min(DUR, st.pos + Date.now() - st.posAt) : st.pos;
function setPlaying(p) { st.pos = pos(); st.posAt = Date.now(); st.playing = p; }

function config() {
  return {
    slots: 12,
    shortcuts: [
      { id: 'gmail', label: 'Gmail', short: 'M', color: '#EA4335', img: 'icon-gmail.png' },
      { id: 'calendar', label: 'Calendar', short: '31', color: '#4285F4', img: 'calendar-today' },
      { id: 'notes', label: 'Notion', short: 'N', color: '#e8e8e8', fg: '#111', img: 'icon-notion.png' },
      { id: 'whatsapp', label: 'WhatsApp', short: 'W', color: '#25D366', img: 'icon-whatsapp.png' },
      { id: 'vscode', label: 'VS Code', short: '</>', color: '#007ACC', img: 'icon-vscode.png' },
      { id: 'music', label: 'Spotify', icon: 'spotify', color: '#1DB954' },
      { id: 'shot', label: 'Captura', icon: 'screen', color: '#8e44ad' },
      { id: 'snip', label: 'Recorte', icon: 'crop', color: '#8e44ad' },
      { id: 'clip', label: 'Portapapeles', icon: 'clip', color: '#5d6d7e' },
      { id: 'rec', label: 'Grabar', icon: 'rec', color: '#c0392b' },
      { id: 'taskmgr', label: 'Tareas', icon: 'pulse', color: '#2e86c1' },
      { id: 'settings', label: 'Configuración', icon: 'gear', color: '#566573' },
    ],
  };
}
function state() {
  return {
    pc: { ok: true, hasMic: true, micMuted: st.micMuted, vol: st.vol, spkMuted: st.spkMuted, camOn: st.camOn, meeting: 'meet',
      spotify: TRACK.artist + ' - ' + TRACK.title, battery: { pct: 86, charging: true }, bright: st.bright, light: st.light },
    music: { open: true, playing: st.playing, track: TRACK, art: 'now', pos: pos(), dur: DUR, shuffle: st.shuffle, repeat: st.repeat,
      liked: st.liked, remote: null, spotifyLinked: true },
    ext: true,
    battery: { pc: { pct: 86, charging: true }, tablet: { pct: 80, charging: false, hold: true } },
    sys: { wifi: { connected: true, ssid: 'Casa', signal: 82 }, bt: st.bt },
  };
}
const img = (k) => `http://localhost:${PORT}/demo-img/${k}.svg`;

const actions = {
  'pc-play': () => setPlaying(!st.playing),
  'pc-mic': () => { st.micMuted = !st.micMuted; },
  'pc-cam': () => { st.camOn = !st.camOn; },
  'pc-mute': () => { st.spkMuted = !st.spkMuted; },
  'pc-volup': () => { st.vol = Math.min(100, st.vol + 2); st.spkMuted = false; },
  'pc-voldown': () => { st.vol = Math.max(0, st.vol - 2); },
  'pc-brightup': () => { st.bright = Math.min(100, st.bright + 5); },
  'pc-brightdown': () => { st.bright = Math.max(0, st.bright - 5); },
  'pc-theme': () => { st.light = !st.light; },
  'pc-like': () => { st.liked = !st.liked; },
  'pc-shuffle': () => { st.shuffle = !st.shuffle; },
  'pc-repeat': () => { st.repeat = { off: 'list', list: 'track', track: 'off' }[st.repeat]; },
  'pc-bt': () => { st.bt = st.bt === 'on' ? 'off' : 'on'; },
  'pc-seek': (q) => { st.pos = +q.get('ms') || 0; st.posAt = Date.now(); },
  'pc-volset': (q) => { st.vol = +q.get('v') || 0; },
  'pc-brightset': (q) => { st.bright = +q.get('v') || 0; },
  'pc-devices': () => ({ ok: true, devices: [
    { id: 'pc', name: 'Esta PC', type: 'Computer', active: true, volume: 42, supportsVolume: true },
    { id: 'tv', name: 'Living', type: 'TV', active: false, volume: 30, supportsVolume: true },
    { id: 'ph', name: 'Celular', type: 'Smartphone', active: false, volume: 70, supportsVolume: true },
  ], track: { title: TRACK.title, artist: TRACK.artist } }),
};

// La página: la misma de public/, con la configuración de la demo y, si se pide, una vista abierta.
function page(view) {
  let html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  const open = { lyrics: 'lyrBtn', queue: 'queBtn', library: 'libBtn' }[view];
  if (open) {
    html = html.replace('</body>', `<script>(function w(){var b=document.getElementById('${open}');
      if(document.querySelector('.card.off')||!document.getElementById('npTitleTxt').textContent){return setTimeout(w,300);}
      setTimeout(function(){b.click();},400);})();</script></body>`);
  }
  return html;
}

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
const json = (res, obj) => send(res, 200, 'application/json', JSON.stringify(obj));

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p === '/' || p === '/index.html') return send(res, 200, 'text/html; charset=utf-8', page(u.searchParams.get('view')));
  if (p === '/deck-config.js') return send(res, 200, 'application/javascript', `window.DECK = ${JSON.stringify({ token: TOKEN, port: PORT, hints: [] })};`);
  if (p === '/api/ping') return json(res, { deck: 'tablet-deck' });
  if (p === '/api/art' || p.startsWith('/demo-img/')) {
    const k = p === '/api/art' ? 'now' : path.basename(p, '.svg');
    return COVERS[k] ? send(res, 200, 'image/svg+xml', COVERS[k]) : send(res, 404, 'text/plain', '');
  }
  if (p.startsWith('/api/')) {
    if (p === '/api/config') return json(res, config());
    if (p === '/api/state') return json(res, state());
    if (p === '/api/lyrics') {
      const step = DUR / (LYRICS.length + 2);
      return json(res, { found: true, synced: LYRICS.map((text, i) => ({ ms: Math.round(8000 + i * step), text: text === '♪' ? '' : text })) });
    }
    if (p === '/api/queue') return json(res, { ok: true, queue: QUEUE.map((q) => ({ ...q, image: img(q.image) })) });
    if (p === '/api/library') {
      return json(res, { ok: true, pins: ['demo:1'], items: LIB.map(([name, kind, sub, k], i) => ({
        uri: 'demo:' + i, name, kind: i === 0 ? 'liked' : kind, sub, image: img(k), added: 1e12 - i, played: 1e12 - i })) });
    }
    if (p.startsWith('/api/action/')) {
      const fn = actions[decodeURIComponent(p.slice('/api/action/'.length))];
      const r = fn ? fn(u.searchParams) : null;
      return json(res, r || { ok: true });
    }
    return json(res, { ok: false });
  }
  // Archivos estáticos de public/ (íconos, manifest).
  const f = path.join(PUB, path.normalize(p).replace(/^([/\\])+/, ''));
  if (f.startsWith(PUB) && fs.existsSync(f) && fs.statSync(f).isFile()) {
    const type = { '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml' }[path.extname(f)] || 'application/octet-stream';
    return send(res, 200, type, fs.readFileSync(f));
  }
  send(res, 404, 'text/plain', 'no encontrado');
}).listen(PORT, () => console.log(`Demo del deck en http://localhost:${PORT}  (vistas: ?view=lyrics | queue | library)`));
