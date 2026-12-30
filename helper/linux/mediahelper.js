#!/usr/bin/env node
// Media del deck para Linux. Mismo protocolo que helper/mediahelper.exe:
// - stdout: una línea JSON por cambio de estado; cuando cambia la tapa incluye "art" (base64).
// - stdin: "play" | "next" | "prev" | "seek <ms>" | "shuffle" | "repeat" | "bt".
// Lee el reproductor por MPRIS con playerctl (prefiere Spotify) y el Bluetooth con bluetoothctl.
'use strict';
const fs = require('fs');
const readline = require('readline');
const { execFile } = require('child_process');

const PLAYERS = 'spotify,%any';
function run(cmd, args = [], timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 << 20 }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }));
  });
}
const pc = (...args) => run('playerctl', ['-p', PLAYERS, ...args]);

// ---------- Bluetooth ----------
let btState = null, btAt = 0;
async function bt(force) {
  if (!force && Date.now() - btAt < 5000) return btState;
  btAt = Date.now();
  const r = await run('bluetoothctl', ['show'], 3000);
  const m = r.ok && /Powered:\s*(yes|no)/.exec(r.out);
  btState = m ? (m[1] === 'yes' ? 'on' : 'off') : null;
  return btState;
}

// ---------- tapa del disco ----------
async function readArt(url) {
  if (!url) return '';
  try {
    if (url.startsWith('file://')) {
      const b = fs.readFileSync(decodeURIComponent(new URL(url).pathname));
      return b.length <= 4 * 1024 * 1024 ? b.toString('base64') : '';
    }
    if (!/^https?:/.test(url)) return '';
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return '';
    const b = Buffer.from(await r.arrayBuffer());
    return b.length <= 4 * 1024 * 1024 ? b.toString('base64') : '';
  } catch { return ''; }
}

// ---------- comandos ----------
async function command(cmd) {
  cmd = cmd.trim();
  if (cmd.startsWith('seek ')) {
    const ms = parseInt(cmd.slice(5), 10);
    if (Number.isFinite(ms)) await pc('position', String(Math.max(0, ms) / 1000));
  } else if (cmd === 'play') await pc('play-pause');
  else if (cmd === 'next') await pc('next');
  else if (cmd === 'prev') await pc('previous');
  else if (cmd === 'shuffle') await pc('shuffle', 'toggle');
  else if (cmd === 'repeat') {
    // Igual que Spotify: no repetir → repetir lista → repetir tema → no repetir
    const r = await pc('loop');
    const cur = r.out.trim();
    await pc('loop', cur === 'None' ? 'Playlist' : cur === 'Playlist' ? 'Track' : 'None');
  } else if (cmd === 'bt') {
    const s = await bt(true);
    if (s) await run('bluetoothctl', ['power', s === 'on' ? 'off' : 'on'], 8000);
    await bt(true);
  }
}

// ---------- estado ----------
const SEP = '\u001f';
const FIELDS = ['playerName', 'status', 'xesam:title', 'xesam:artist', 'album', 'position', 'mpris:length', 'mpris:artUrl'];
let lastLine = '', lastKey = null, lastArt = null, artRecheck = 0;

async function poll() {
  const r = await pc('metadata', '--format', FIELDS.map((f) => `{{${f}}}`).join(SEP));
  let app = null, title = '', artist = '', album = '', playing = false, pos = 0, dur = 0, upd = 0, artUrl = '';
  let shuffle = null, repeat = null, art = null;
  if (r.ok && r.out.trim()) {
    const f = r.out.replace(/\n$/, '').split(SEP);
    app = f[0] || 'player';
    playing = f[1] === 'Playing';
    title = f[2] || ''; artist = f[3] || ''; album = f[4] || '';
    pos = Math.round((parseInt(f[5], 10) || 0) / 1000);      // microsegundos → ms
    dur = Math.round((parseInt(f[6], 10) || 0) / 1000);
    upd = Date.now();
    artUrl = f[7] || '';
    const [sh, lp] = await Promise.all([pc('shuffle'), pc('loop')]);
    if (sh.ok && sh.out.trim()) shuffle = sh.out.trim() === 'On';
    if (lp.ok && lp.out.trim()) repeat = { Track: 'track', Playlist: 'list', None: 'off' }[lp.out.trim()] || null;

    const key = [app, title, artist, album].join('|');
    if (key !== lastKey) { lastKey = key; art = await readArt(artUrl); lastArt = art; artRecheck = 2; }
    else if (artRecheck > 0 && --artRecheck === 0) {
      // Spotify a veces actualiza la tapa un instante después que el título: releerla.
      const again = await readArt(artUrl);
      if (again !== lastArt) { art = again; lastArt = again; }
    }
  }
  const b = await bt(false);
  // pos/upd: se informa sin "upd" en la comparación, si no cada segundo sería una línea nueva.
  const base = { app, title, artist, album, playing, bt: b, dur, shuffle, repeat };
  const cmp = JSON.stringify({ ...base, pos: Math.round(pos / 3000) });
  const line = { ...base, pos, upd };
  if (art != null) { process.stdout.write(JSON.stringify({ ...line, art }) + '\n'); lastLine = cmp; }
  else if (cmp !== lastLine) { process.stdout.write(JSON.stringify(line) + '\n'); lastLine = cmp; }
}

// Bucle: comandos en orden, y una lectura por segundo (o enseguida después de un comando).
const queue = [];
let wake = null, closed = false;
readline.createInterface({ input: process.stdin })
  .on('line', (l) => { queue.push(l); if (wake) wake(); })
  .on('close', () => { closed = true; if (wake) wake(); });

(async function loop() {
  while (!closed) {
    if (queue.length) {
      try { await command(queue.shift()); } catch {}
      await new Promise((r) => setTimeout(r, 250));
    } else {
      await new Promise((r) => { wake = r; setTimeout(r, 1000); });
      wake = null;
    }
    try { await poll(); } catch {}
  }
  process.exit(0);
})();
