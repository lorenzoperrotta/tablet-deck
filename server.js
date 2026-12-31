// Tablet deck — servidor en la PC.
//
// Cómo se conectan:
// - La PC habla con la tablet por ADB sobre Wi-Fi (puerto 5555, solo claves RSA autorizadas).
//   Si no sabe la IP de la tablet, la busca en la red.
// - Por ese túnel ADB se hace `adb reverse`: la tablet llega a este servidor en http://localhost:8777
//   sin abrir el firewall de Windows.
// - La interfaz vive en la tablet (http://localhost:8080, busybox httpd) y se sincroniza sola.
// - Toda la API exige el token de token.txt (lo conocen la tablet y la extensión de Chrome).
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, execFile } = require('child_process');

const ROOT = __dirname;
const WIN = process.platform === 'win32';
// En Linux se usa config.linux.json si existe (los atajos de apps y teclas son distintos).
const CFG_FILE = !WIN && fs.existsSync(path.join(ROOT, 'config.linux.json')) ? 'config.linux.json' : 'config.json';
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, CFG_FILE), 'utf8'));
const PORT = cfg.port || 8777;
// adb: el de platform-tools/ si está; si no, el del sistema (en Ubuntu: sudo apt install adb).
const ADB_LOCAL = path.join(ROOT, 'platform-tools', WIN ? 'adb.exe' : 'adb');
const ADB = fs.existsSync(ADB_LOCAL) ? ADB_LOCAL : 'adb';
// Helpers: en Windows los .exe compilados; en Linux los scripts de helper/linux (corren con este mismo node).
const helperCmd = (name) => WIN ? [path.join(ROOT, 'helper', name + '.exe'), []]
  : [process.execPath, [path.join(ROOT, 'helper', 'linux', name + '.js')]];
const TABLET_ORIGIN = 'http://localhost:8080';
const TABLET_DIR = '/data/local/deck';
const BUSYBOX = '/data/adb/magisk/busybox';
const ADB_TCP = 5555;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- token ----------
const TOKEN_FILE = path.join(ROOT, 'token.txt');
if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex'));
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const tokenOk = (t) => typeof t === 'string' && t.length === TOKEN.length &&
  crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
fs.writeFileSync(path.join(ROOT, 'chrome-ext', 'token.js'), `self.DECK_TOKEN = ${JSON.stringify(TOKEN)};\nself.DECK_PORT = ${PORT};\n`);

function lanIPs() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|WSL|Hyper-V|VirtualBox|VMware|Loopback|^docker|^br-|^veth|^virbr|^tailscale|^zt/i.test(name)) continue;
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254')) out.push(a.address);
  }
  return out;
}

// ---------- helper del sistema (Windows: deckhelper.exe; Linux: helper/linux/deckhelper.js) ----------
let helper = null;
let pending = [];
function startHelper() {
  const [cmd, args] = helperCmd('deckhelper');
  helper = spawn(cmd, args, { windowsHide: true });
  helper.on('error', (e) => log('no pude arrancar el helper:', e.message));
  readline.createInterface({ input: helper.stdout }).on('line', (line) => {
    const p = pending.shift();
    if (!p) return;
    clearTimeout(p.timer);
    try { p.resolve(JSON.parse(line)); } catch { p.resolve({ ok: false }); }
  });
  helper.stdin.on('error', () => {});
  helper.on('exit', () => {
    pending.splice(0).forEach((p) => { clearTimeout(p.timer); p.resolve({ ok: false, error: 'helper' }); });
    helper = null;
    setTimeout(startHelper, 1000);
  });
}
function hcmd(...fields) {
  return new Promise((resolve) => {
    if (!helper) return resolve({ ok: false, error: 'helper' });
    const p = { resolve, timer: setTimeout(() => { if (helper) helper.kill(); }, 5000) };
    pending.push(p);
    helper.stdin.write(fields.map((f) => String(f ?? '').replace(/[\t\r\n]/g, ' ')).join('\t') + '\n');
  });
}
startHelper();

// ---------- adb ----------
function adb(args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(ADB, args, { windowsHide: true, timeout, maxBuffer: 8 << 20 }, (err, stdout) => resolve(err ? null : stdout));
  });
}
let serial = null;                       // dispositivo activo ("ip:5555" o serie USB)
const adbT = (args, timeout) => serial ? adb(['-s', serial, ...args], timeout) : Promise.resolve(null);
const su = (cmd) => adbT(['shell', `su -c "${cmd}"`]);

const IP_FILE = path.join(ROOT, 'tablet-ip.txt');
let tabletIp = fs.existsSync(IP_FILE) ? fs.readFileSync(IP_FILE, 'utf8').trim() || null : null;
function rememberIp(ip) {
  if (!ip || ip === tabletIp) return;
  tabletIp = ip;
  fs.writeFileSync(IP_FILE, ip);
  log('IP de la tablet:', ip);
}

async function devices() {
  const out = await adb(['devices']);
  if (!out) return [];
  return out.split(/\r?\n/).slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2).map(([s, st]) => ({ s, st }));
}

// Busca la tablet en la red: hosts con el puerto 5555 abierto, y prueba `adb connect`.
let lastScan = 0;
async function scanForTablet() {
  const mine = lanIPs();
  if (!mine.length) return;
  lastScan = Date.now();
  const pre = mine[0].split('.').slice(0, 3).join('.');
  log('buscando la tablet en', pre + '.0/24');
  const probe = (ip) => new Promise((res) => {
    const sock = net.connect({ host: ip, port: ADB_TCP });
    const done = (ok) => { sock.destroy(); res(ok ? ip : null); };
    sock.setTimeout(700, () => done(false));
    sock.on('connect', () => done(true));
    sock.on('error', () => done(false));
  });
  const ips = [];
  for (let i = 1; i < 255; i++) if (!mine.includes(`${pre}.${i}`)) ips.push(`${pre}.${i}`);
  const open = (await Promise.all(ips.map(probe))).filter(Boolean);
  for (const ip of open) {
    const r = await adb(['connect', `${ip}:${ADB_TCP}`], 5000);
    if (r && /connected/.test(r)) {
      const list = await devices();
      if (list.some((d) => d.s === `${ip}:${ADB_TCP}` && d.st === 'device')) { rememberIp(ip); return; }
      await adb(['disconnect', `${ip}:${ADB_TCP}`]);
    }
  }
}

const BOOT_SCRIPT = `#!/system/bin/sh
# Tablet deck: ADB por Wi-Fi + interfaz en http://localhost:8080, y la abre al arrancar.
# Para volver a ADB por USB: crear el archivo "deck-usb" en la memoria interna y reiniciar.
until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 2; done
if [ ! -f /data/media/0/deck-usb ]; then
  setprop service.adb.tcp.port ${ADB_TCP}
  stop adbd
  start adbd
fi
${BUSYBOX} httpd -p 127.0.0.1:8080 -h ${TABLET_DIR}
settings put global wifi_sleep_policy 2
sleep 15
am start -a android.intent.action.VIEW -d ${TABLET_ORIGIN}/ --es com.android.browser.application_id deck com.android.chrome
`;

// Límite de carga 40–80 % (cuida la batería). Corre EN LA TABLET, aunque la PC esté apagada:
// así nunca puede quedar sin cargar y apagarse. batt_slate_mode=1 corta la carga (funciona del cargador).
const CHARGE_SCRIPT = `#!/system/bin/sh
# Tablet deck: mantiene la batería entre 40 y 80 %.
B=/sys/class/power_supply/battery
PID=/data/local/tmp/deck-charge.pid
[ -f $PID ] && kill -0 $(cat $PID) 2>/dev/null && exit 0
echo $$ > $PID
until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 5; done
while true; do
  L=$(cat $B/capacity)
  if [ "$L" -ge 80 ]; then echo 1 > $B/batt_slate_mode
  elif [ "$L" -le 40 ]; then echo 0 > $B/batt_slate_mode
  fi
  sleep 60
done
`;

// Red de seguridad del atenuado: corre EN LA TABLET mientras está atenuada y, con el primer toque en la
// pantalla táctil, vuelve al brillo anterior. Así no queda oscura si se corta ADB o la PC se apaga
// estando atenuada (el restaurado normal lo hace la PC por ADB y necesita la conexión).
const UNDIM_SCRIPT = `#!/system/bin/sh
# Tablet deck: vuelve al brillo anterior ($1) con el primer toque, aunque no haya conexión con la PC.
B=\${1:-52}
P=/data/local/tmp/deck-undim.pid
[ -f $P ] && kill $(cat $P) 2>/dev/null
echo $$ > $P
T=""
for d in /dev/input/event*; do
  if getevent -pl $d 2>/dev/null | ${BUSYBOX} grep -q ABS_MT_POSITION_X; then T=$d; break; fi
done
if [ -n "$T" ]; then
  getevent -qc 1 $T >/dev/null 2>&1
  V=$(settings get system screen_brightness)
  if [ "$V" -le 10 ] 2>/dev/null; then settings put system screen_brightness $B; fi
fi
rm -f $P
`;

function tabletFiles() {
  const pub = path.join(ROOT, 'public');
  const files = fs.readdirSync(pub).filter((f) => fs.statSync(path.join(pub, f)).isFile())
    .map((f) => [f, fs.readFileSync(path.join(pub, f))]);
  files.push(['deck-config.js', Buffer.from(`window.DECK = ${JSON.stringify({ token: TOKEN, port: PORT, hints: lanIPs() })};\n`)]);
  // version.txt: la página lo consulta seguido y se recarga sola cuando cambia (llegó una versión nueva).
  const v = crypto.createHash('sha1');
  files.forEach(([n, b]) => v.update(n).update(b));
  files.push(['version.txt', Buffer.from(v.digest('hex').slice(0, 12))]);
  return files;
}

let syncedHash = null, syncing = false;
async function syncTablet() {
  if (syncing) return;
  syncing = true;
  try {
    const files = tabletFiles();
    const hash = crypto.createHash('sha1');
    files.forEach(([n, b]) => hash.update(n).update(b));
    hash.update(BOOT_SCRIPT).update(CHARGE_SCRIPT).update(UNDIM_SCRIPT);
    const h = hash.digest('hex');
    if (h === syncedHash) return;
    const tmp = path.join(os.tmpdir(), 'tablet-deck-sync');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const [n, b] of files) fs.writeFileSync(path.join(tmp, n), b);
    fs.writeFileSync(path.join(tmp, 'deck.sh'), BOOT_SCRIPT.replace(/\r\n/g, '\n'));
    fs.writeFileSync(path.join(tmp, 'deck-charge.sh'), CHARGE_SCRIPT.replace(/\r\n/g, '\n'));
    fs.writeFileSync(path.join(tmp, 'deck-undim.sh'), UNDIM_SCRIPT.replace(/\r\n/g, '\n'));
    await adbT(['shell', 'rm -rf /data/local/tmp/deck-sync']);
    if ((await adbT(['push', tmp, '/data/local/tmp/deck-sync'], 30000)) === null) throw new Error('push');
    const r = await su(
      // Copiar encima (sin borrar la carpeta antes): así nunca hay un instante sin archivos (404).
      `mkdir -p ${TABLET_DIR} && cp -f /data/local/tmp/deck-sync/* ${TABLET_DIR}/ && rm -f ${TABLET_DIR}/deck.sh ${TABLET_DIR}/deck-charge.sh ${TABLET_DIR}/deck-undim.sh; ` +
      `cp /data/local/tmp/deck-sync/deck-undim.sh /data/adb/deck-undim.sh && chmod 755 /data/adb/deck-undim.sh; ` +
      `cp /data/local/tmp/deck-sync/deck.sh /data/adb/service.d/deck.sh && chmod 755 /data/adb/service.d/deck.sh; ` +
      `cp /data/local/tmp/deck-sync/deck-charge.sh /data/adb/service.d/deck-charge.sh && chmod 755 /data/adb/service.d/deck-charge.sh; ` +
      // Arrancar el límite de carga ya (si no está corriendo); en cada reinicio lo arranca Magisk.
      `${BUSYBOX} nohup sh /data/adb/service.d/deck-charge.sh >/dev/null 2>&1 & ` +
      `chmod 755 ${TABLET_DIR}; chmod 644 ${TABLET_DIR}/*; rm -rf /data/local/tmp/deck-sync; ` +
      `${BUSYBOX} fuser -k 8080/tcp; sleep 1; ${BUSYBOX} httpd -p 127.0.0.1:8080 -h ${TABLET_DIR}; echo SYNC_OK`
    );
    if (!r || !r.includes('SYNC_OK')) throw new Error('su');
    syncedHash = h;
    log('tablet sincronizada');
  } catch (e) {
    log('no se pudo sincronizar la tablet:', e.message);
  } finally {
    syncing = false;
  }
}

let watching = false;
async function watchTablet() {
  if (watching) return;
  watching = true;
  try {
    let list = await devices();
    // Limpiar conexiones de red caídas.
    for (const d of list) if (/:\d+$/.test(d.s) && d.st !== 'device') await adb(['disconnect', d.s]);
    let netDev = list.find((d) => /:\d+$/.test(d.s) && d.st === 'device');
    const usbDev = list.find((d) => !/:\d+$/.test(d.s) && d.st === 'device');
    if (!netDev && !usbDev && tabletIp) {
      await adb(['connect', `${tabletIp}:${ADB_TCP}`], 4000);
      list = await devices();
      netDev = list.find((d) => d.s === `${tabletIp}:${ADB_TCP}` && d.st === 'device');
    }
    if (!netDev && !usbDev && Date.now() - lastScan > 60000) scanForTablet().catch(() => {});
    const s = netDev ? netDev.s : usbDev ? usbDev.s : null;
    if (s !== serial) {
      log(s ? `tablet conectada (${netDev ? 'Wi-Fi' : 'USB'})` : 'tablet desconectada');
      syncedHash = null;
      // Si la tablet vuelve a conectarse (por ej. la PC salió de suspensión) y la PC no está bloqueada, prender la pantalla.
      if (s && !serial && pcLocked === false) setTimeout(() => adbT(['shell', 'input', 'keyevent', '224']), 1500);
      serial = s;
      setTimeout(() => readTabletBattery(), 500);
    }
    if (!s) return;
    if (netDev) rememberIp(s.split(':')[0]);
    else {
      const o = await adbT(['shell', 'ip -4 addr show wlan0']);
      const m = o && /inet (\d+\.\d+\.\d+\.\d+)/.exec(o);
      if (m) rememberIp(m[1]);
    }
    await adbT(['reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
    await syncTablet();
  } finally {
    watching = false;
  }
}
watchTablet();
setInterval(watchTablet, 5000);

// Batería de la tablet (cada 30 s).
let tabletBattery = null;
async function readTabletBattery() {
  if (!serial) { tabletBattery = null; return; }
  const o = await adbT(['shell', "dumpsys battery; su -c 'echo SLATE=$(cat /sys/class/power_supply/battery/batt_slate_mode)'"], 6000);
  const lvl = o && /level:\s*(\d+)/.exec(o);
  const st = o && /status:\s*(\d+)/.exec(o);
  const plugged = !!o && /(AC|USB) powered: true/.test(o);
  const hold = !!o && /SLATE=1/.test(o);
  // status 2 = cargando, 5 = llena. hold = enchufada pero con la carga en pausa por el límite de 80 %.
  tabletBattery = lvl ? { pct: +lvl[1], charging: !!st && (st[1] === '2' || st[1] === '5'), hold: hold && plugged } : null;
}

// ---------- Pantalla de la tablet según la PC ----------
// PC bloqueada -> apagar la pantalla de la tablet; desbloqueada -> prenderla.
let pcLocked = null;
setInterval(async () => {
  const r = await hcmd('locked');
  if (!r || !r.ok) return;
  if (pcLocked !== null && r.locked !== pcLocked && serial) {
    await adbT(['shell', 'input', 'keyevent', r.locked ? '223' : '224']);   // SLEEP / WAKEUP
    log(r.locked ? 'PC bloqueada: pantalla de la tablet apagada' : 'PC desbloqueada: pantalla de la tablet prendida');
  }
  pcLocked = r.locked;
}, 3000);

// Atenuar (después de un rato sin tocarla) y volver al brillo anterior.
// El brillo previo se guarda en disco: si el servidor se reinicia o la página se recarga
// mientras la tablet está atenuada, igual se puede volver al brillo de antes.
// 10 = el mínimo que acepta Android en esta tablet (mScreenBrightnessSettingMinimum). Más abajo queda
// fuera de rango: el control de brillo de Android se comporta raro y no siempre se puede volver a subir.
const DIM_LEVEL = 10;
const BRIGHT_FILE = path.join(ROOT, 'tablet-bright.json');
let tabBrightBefore = null;
try { tabBrightBefore = JSON.parse(fs.readFileSync(BRIGHT_FILE, 'utf8')).before || null; } catch {}
async function tabBrightness() {
  const v = parseInt(await adbT(['shell', 'settings', 'get', 'system', 'screen_brightness']), 10);
  return Number.isFinite(v) ? v : null;
}
async function tabDim() {
  if (!serial) return { ok: false };
  const v = await tabBrightness();
  if (v != null && v > DIM_LEVEL) {
    tabBrightBefore = v;
    try { fs.writeFileSync(BRIGHT_FILE, JSON.stringify({ before: v })); } catch {}
  }
  await adbT(['shell', 'settings', 'put', 'system', 'screen_brightness', String(DIM_LEVEL)]);
  // En la tablet: el primer toque restaura el brillo aunque para entonces ya no haya ADB.
  // Cómo dejarlo corriendo (probado en la SM-T280 con Magisk): con "trap '' HUP" sobrevive al cierre de la
  // sesión de adb (nohup no alcanza, y setsid/nohup de busybox no pueden ejecutar sh bajo SELinux). A cambio,
  // la sesión de adb queda abierta: por eso no se espera y se corta a los 3 s; el script sigue en la tablet.
  if (serial) adb(['-s', serial, 'shell', `su -c "trap '' HUP; sh /data/adb/deck-undim.sh ${tabBrightBefore || 52} </dev/null >/dev/null 2>&1 & sleep 1"`], 3000);
  return { ok: true };
}
// Solo restaura si la tablet sigue atenuada, así no pisa un brillo que se cambió a mano.
async function tabUndim() {
  if (!serial) return { ok: false };
  const v = await tabBrightness();
  if (v != null && v > DIM_LEVEL) return { ok: true };
  await adbT(['shell', 'settings', 'put', 'system', 'screen_brightness', String(tabBrightBefore || 52)]);
  return { ok: true };
}
setInterval(readTabletBattery, 30000);
setTimeout(readTabletBattery, 3000);

// ---------- Spotify de la PC (sesión multimedia de Windows: tema, estado y tapa) ----------
let media = null;
let mediaState = null;          // { app, title, artist, album, playing }
let art = null, artVer = 0;     // tapa actual
function startMedia() {
  const [cmd, args] = helperCmd('mediahelper');
  media = spawn(cmd, args, { windowsHide: true });
  media.on('error', (e) => log('no pude arrancar el helper de música:', e.message));
  media.stdout.setEncoding('utf8');
  readline.createInterface({ input: media.stdout }).on('line', (line) => {
    try {
      const m = JSON.parse(line);
      if ('art' in m) {
        art = m.art ? Buffer.from(m.art, 'base64') : null;
        // Versión = huella del contenido: si cambia la imagen cambia la URL (nunca se reusa una vieja de la caché).
        artVer = art ? crypto.createHash('sha1').update(art).digest('hex').slice(0, 12) : 0;
        delete m.art;
      }
      mediaState = m;
    } catch {}
  });
  media.stdin.on('error', () => {});
  media.on('exit', () => { media = null; mediaState = null; setTimeout(startMedia, 2000); });
}
startMedia();

function music() {
  const m = mediaState;
  if (!m || !m.app) return { open: false, playing: false, track: null, art: null };
  // (m.bt viaja aparte, en sys)
  // Posición actual: la app informa la posición y cuándo; mientras suena, se suma el tiempo transcurrido.
  let pos = m.pos || 0;
  if (m.playing && m.upd) pos += Date.now() - m.upd;
  const dur = m.dur || 0;
  if (dur) pos = Math.max(0, Math.min(dur, pos));
  return {
    open: true,
    playing: !!m.playing,
    track: { title: m.title, artist: m.artist, album: m.album },
    art: art ? artVer : null,
    pos, dur,
    shuffle: m.shuffle, repeat: m.repeat,
    liked: spTok ? spLiked : null,          // null = Spotify sin conectar o todavía sin dato
    // Dispositivo remoto: solo si suena en otro lado (no en el Spotify de esta PC).
    remote: spDevice && !(spDevice.type === 'Computer' && spDevice.name.toLowerCase() === os.hostname().toLowerCase())
      ? spDevice.name : null,
    spotifyLinked: !!spTok,
  };
}
// ---------- Wi-Fi de la PC (Windows: netsh, en UTF-8; Linux: nmcli) ----------
let wifi = null;
function readWifi() {
  if (!WIN) {
    // nmcli -t: campos separados por ":" (un ":" dentro del nombre de la red viene como "\:").
    execFile('nmcli', ['-t', '-f', 'ACTIVE,SSID,SIGNAL', 'dev', 'wifi', 'list', '--rescan', 'no'], { timeout: 8000 }, (err, out) => {
      if (err || !out) { wifi = null; return; }
      const rows = out.split('\n').map((l) => l.split(/(?<!\\):/).map((f) => f.replace(/\\:/g, ':')));
      const cur = rows.find((r) => r[0] === 'yes');
      wifi = cur ? { connected: true, ssid: cur[1], signal: parseInt(cur[2], 10) || null } : { connected: false };
    });
    return;
  }
  execFile('cmd.exe', ['/d', '/c', 'chcp 65001 >nul & netsh wlan show interfaces'], { windowsHide: true, timeout: 8000 }, (err, out) => {
    if (err || !out) { wifi = null; return; }
    const ssid = /^\s*SSID\s*:\s*(.+?)\s*$/m.exec(out);
    const sig = /^\s*(?:Señal|Signal)\s*:\s*(\d+)\s*%/m.exec(out);
    wifi = ssid ? { connected: true, ssid: ssid[1], signal: sig ? +sig[1] : null } : { connected: false };
  });
}
readWifi();
setInterval(readWifi, 10000);

// ---------- Spotify Web API (solo para "Canciones que te gustan") ----------
// Requiere una app de desarrollador propia (spotify.json con { "clientId": "..." }). Login con PKCE
// desde la PC en http://127.0.0.1:<port>/spotify/login. Los tokens quedan en spotify-token.json.
const SP_CFG = path.join(ROOT, 'spotify.json');
const SP_TOKEN = path.join(ROOT, 'spotify-token.json');
const SP_REDIRECT = `http://127.0.0.1:${PORT}/spotify/callback`;
const SP_SCOPES = 'user-read-playback-state user-modify-playback-state user-library-read user-library-modify playlist-read-private user-follow-read user-read-recently-played';
let spClientId = null, spTok = null, spVerifier = null;
try { spClientId = JSON.parse(fs.readFileSync(SP_CFG, 'utf8')).clientId || null; } catch {}
try { spTok = JSON.parse(fs.readFileSync(SP_TOKEN, 'utf8')); } catch {}
let spTrack = null, spLiked = null;     // id del tema actual en Spotify y si está en "Canciones que te gustan"

async function spToken() {
  if (!spTok) return null;
  if (Date.now() < spTok.exp - 60000) return spTok.access;
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: spTok.refresh, client_id: spClientId }),
  }).catch(() => null);
  if (!r || !r.ok) { if (r && r.status === 400) { spTok = null; fs.rmSync(SP_TOKEN, { force: true }); } return null; }
  const j = await r.json();
  spTok = { access: j.access_token, refresh: j.refresh_token || spTok.refresh, exp: Date.now() + j.expires_in * 1000,
    scope: j.scope || spTok.scope };
  fs.writeFileSync(SP_TOKEN, JSON.stringify(spTok));
  return spTok.access;
}
const spHasScope = (s) => !!(spTok && spTok.scope && spTok.scope.split(' ').includes(s));
// Si Spotify responde 429, no volver a preguntar ESE tipo de consulta hasta la hora indicada.
const SP_BACKOFF = path.join(ROOT, 'spotify-backoff.json');   // persiste entre reinicios (el cupo es diario)
const spBackoff = new Map();
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(SP_BACKOFF, 'utf8')))) if (v > Date.now()) spBackoff.set(k, v); } catch {}
let spBackoffUntil = 0;   // la espera más reciente (para mensajes)
const spKey = (method, url) => method + ' ' + url.split('?')[0];
async function spApi(method, url, body) {
  if (Date.now() < (spBackoff.get(spKey(method, url)) || 0)) return null;
  const t = await spToken();
  if (!t) return null;
  const headers = { Authorization: 'Bearer ' + t };
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch('https://api.spotify.com/v1' + url, { method, headers, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
  if (!r) return null;
  if (r.status === 204) return {};
  if (r.status === 429) {
    const wait = Math.max(30, parseInt(r.headers.get('retry-after') || '60', 10) || 60);
    spBackoffUntil = Date.now() + wait * 1000;
    spBackoff.set(spKey(method, url), spBackoffUntil);
    try { fs.writeFileSync(SP_BACKOFF, JSON.stringify(Object.fromEntries(spBackoff))); } catch {}
    log(`Spotify pidió esperar ${wait}s para ${spKey(method, url)} (demasiadas consultas)`);
    return null;
  }
  if (!r.ok) { log('Spotify API', method, url.split('?')[0], r.status, (await r.text().catch(() => '')).slice(0, 160)); return null; }
  return r.json().catch(() => ({}));
}
let spDevice = null;     // dispositivo donde suena ahora { name, type }
async function spPoll() {
  if (!spTok) return;
  const p = await spApi('GET', '/me/player');
  spDevice = p && p.device ? { name: p.device.name, type: p.device.type } : null;
  const id = p && p.item && p.item.id;
  if (!id) return;
  if (id !== spTrack) { spTrack = id; spLiked = null; }
  // Si está guardado: una sola consulta por tema (el cupo de las apps de desarrollo es bajo).
  // Feb-2026: /me/tracks/* se eliminó para apps en Development Mode; se usa /me/library con URIs.
  if (spLiked === null) {
    const c = await spApi('GET', '/me/library/contains?uris=' + encodeURIComponent('spotify:track:' + id));
    if (Array.isArray(c)) spLiked = !!c[0];
  }
}
// Cada 15 s, y enseguida cuando Windows informa otro tema.
let spLastTitle = null;
setInterval(() => { if (mediaState && mediaState.app) spPoll(); }, 15000);
setInterval(() => {
  const t = mediaState && mediaState.title;
  if (t && t !== spLastTitle) { spLastTitle = t; setTimeout(spPoll, 1500); }
}, 1000);

async function toggleLike() {
  if (!spClientId) return { ok: false, error: 'Falta configurar Spotify (ver la guía del deck)' };
  if (!spTok) { await hcmd('open', `http://127.0.0.1:${PORT}/spotify/login`); return { ok: true, msg: 'Iniciá sesión en Spotify en la PC' }; }
  if (!spTrack || spLiked === null) await spPoll();
  if (!spTrack) return { ok: false, error: Date.now() < spBackoffUntil ? 'Spotify pidió esperar un momento, probá en unos segundos' : 'No sé qué tema está sonando' };
  if (spLiked === null) {
    const until = spBackoff.get('GET /me/library/contains') || 0;
    if (Date.now() < until) {
      const h = new Date(until).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false });
      return { ok: false, error: `Spotify limitó las consultas de "Me gusta" hasta las ${h}` };
    }
    return { ok: false, error: 'Todavía no sé si el tema está guardado, probá en unos segundos' };
  }
  const r = await spApi(spLiked ? 'DELETE' : 'PUT', '/me/library?uris=' + encodeURIComponent('spotify:track:' + spTrack));
  if (r === null) return { ok: false, error: 'Spotify no respondió' };
  spLiked = !spLiked;
  return { ok: true, msg: spLiked ? 'Agregada a Canciones que te gustan' : 'Quitada de Canciones que te gustan' };
}

// ---------- Cola de reproducción (Spotify Web API) ----------
async function spQueue() {
  if (!spTok) return { ok: false, error: 'Spotify sin conectar' };
  const r = await spApi('GET', '/me/player/queue');
  if (!r) return { ok: false, error: 'Spotify no respondió' };
  const img = (t) => { const im = (t.album && t.album.images) || []; return (im[im.length - 1] || im[0] || {}).url || null; };
  return {
    ok: true,
    queue: (r.queue || []).slice(0, 30).filter((t) => t && t.name).map((t) => ({
      name: t.name,
      artists: (t.artists || t.show && [t.show] || []).map((a) => a.name).join(', '),
      explicit: !!t.explicit,
      image: img(t),
    })),
  };
}

// ---------- Letras sincronizadas (LRCLIB, base pública: lrclib.net) ----------
// Spotify no expone las letras en su API pública. Se busca por título/artista/disco/duración.
const lyricsCache = new Map();
function parseLrc(lrc) {
  const out = [];
  for (const line of String(lrc || '').split(/\r?\n/)) {
    const tags = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const text = line.replace(/\[[^\]]*\]/g, '').trim();
    for (const t of tags) out.push({ ms: Math.round((+t[1] * 60 + parseFloat(t[2])) * 1000), text });
  }
  return out.sort((a, b) => a.ms - b.ms);
}
async function lrclib(pathAndQuery) {
  const r = await fetch('https://lrclib.net' + pathAndQuery, { headers: { 'User-Agent': 'tablet-deck/1.0 (uso personal)' } }).catch(() => null);
  if (!r || !r.ok) return null;
  return r.json().catch(() => null);
}
async function getLyrics() {
  const m = mediaState;
  if (!m || !m.title) return { ok: true, found: false };
  const key = `${m.artist}|${m.title}|${m.album}`;
  if (lyricsCache.has(key)) return lyricsCache.get(key);
  const clean = (s) => String(s || '').replace(/\s*[\(\[](feat|with|ft)\.?[^\)\]]*[\)\]]/ig, '').replace(/\s+-\s+.*(remaster|version|live|edit).*$/i, '').trim();
  const artist = String(m.artist || '').split(/,|&| feat\.? /i)[0].trim();
  const q = (o) => '?' + new URLSearchParams(o).toString();
  let hit = await lrclib('/api/get' + q({ track_name: m.title, artist_name: m.artist, album_name: m.album || '', duration: Math.round((m.dur || 0) / 1000) }));
  if (!hit || (!hit.syncedLyrics && !hit.plainLyrics)) {
    const list = await lrclib('/api/search' + q({ track_name: clean(m.title), artist_name: artist }));
    if (Array.isArray(list) && list.length) {
      const dur = (m.dur || 0) / 1000;
      list.sort((a, b) => (!!b.syncedLyrics - !!a.syncedLyrics) || (Math.abs(a.duration - dur) - Math.abs(b.duration - dur)));
      hit = list[0];
    }
  }
  const res = hit && (hit.syncedLyrics || hit.plainLyrics)
    ? { ok: true, found: true, synced: hit.syncedLyrics ? parseLrc(hit.syncedLyrics) : null,
        plain: hit.syncedLyrics ? null : String(hit.plainLyrics).split(/\r?\n/), instrumental: !!hit.instrumental }
    : { ok: true, found: false };
  lyricsCache.set(key, res);
  if (lyricsCache.size > 50) lyricsCache.delete(lyricsCache.keys().next().value);
  return res;
}

// ---------- Biblioteca (playlists, álbumes, artistas) ----------
// Se carga una vez y se guarda en disco: el cupo de la API es bajo. "Actualizar" la vuelve a pedir.
const LIB_FILE = path.join(ROOT, 'spotify-library.json');
let spLib = null;
try { spLib = JSON.parse(fs.readFileSync(LIB_FILE, 'utf8')); } catch {}
function backoffMsg(keys) {
  const until = Math.max(0, ...keys.map((k) => spBackoff.get(k) || 0));
  if (until <= Date.now()) return null;
  return 'Spotify limitó las consultas hasta las ' + new Date(until).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false });
}
const pickImg = (imgs) => { const a = imgs || []; return (a.find((i) => i.width && i.width <= 320) || a[a.length - 1] || a[0] || {}).url || null; };
async function spLibrary(q) {
  if (!spTok) return { ok: false, error: 'Spotify sin conectar' };
  const need = ['playlist-read-private', 'user-follow-read', 'user-read-recently-played'].filter((s) => !spHasScope(s));
  if (need.length) return spNeedsLogin();
  // Usar lo guardado salvo que: se pida actualizar, sea de una versión vieja (sin "idx"),
  // o haya quedado incompleta y Spotify ya permita volver a pedir lo que faltó.
  const stale = spLib && (!spLib.items.length || spLib.items[0].idx === undefined);
  const retry = spLib && spLib.missing && spLib.missing.length && Date.now() > (spLib.retryAt || 0);
  if (spLib && q.get('refresh') !== '1' && !stale && !retry) return libResponse(true);
  const prev = spLib && !stale ? spLib.items : [];
  const me = await spApi('GET', '/me');
  // Playlists: hasta 200 (4 páginas de 50).
  let pl = await spApi('GET', '/me/playlists?limit=50');
  for (let off = 50; pl && pl.next && off < 200; off += 50) {
    const more = await spApi('GET', `/me/playlists?limit=50&offset=${off}`);
    if (!more) break;
    pl.items = pl.items.concat(more.items || []); pl.next = more.next;
  }
  const al = await spApi('GET', '/me/albums?limit=50');
  const ar = await spApi('GET', '/me/following?type=artist&limit=50');
  const rp = await spApi('GET', '/me/player/recently-played?limit=50');
  if (!me && !pl && !al && !ar) {
    return spLib ? libResponse(true)
      : { ok: false, error: backoffMsg(['GET /me', 'GET /me/playlists', 'GET /me/albums', 'GET /me/following']) || 'Spotify no respondió' };
  }
  // "Recientes": última vez que sonó algo de cada playlist/álbum/artista (historial de reproducción).
  const lastPlayed = {};
  for (const it of (rp && rp.items) || []) {
    const t = Date.parse(it.played_at) || 0;
    const uris = [it.context && it.context.uri, it.track && it.track.album && it.track.album.uri,
      ...((it.track && it.track.artists) || []).map((a) => a.uri)].filter(Boolean);
    for (const u of uris) lastPlayed[u] = Math.max(lastPlayed[u] || 0, t);
  }
  const items = [];
  let idx = 0;
  const add = (o) => items.push({ ...o, idx: idx++, lastPlayed: lastPlayed[o.uri] || 0 });
  // Canciones que te gustan: necesita el id del usuario. Si /me está limitado, se deduce del dueño
  // más frecuente de las playlists (las propias), descartando las de Spotify.
  let uid = me && me.id, uname = me && me.display_name;
  if (!uid && pl && pl.items) {
    const cnt = {};
    for (const p of pl.items) if (p && p.owner && p.owner.id && p.owner.id !== 'spotify') cnt[p.owner.id] = (cnt[p.owner.id] || 0) + 1;
    uid = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
    const o = uid && pl.items.find((p) => p && p.owner && p.owner.id === uid);
    uname = o ? o.owner.display_name : '';
  }
  if (!uid) { const old = prev.find((i) => i.kind === 'liked'); if (old) { uid = old.uri.split(':')[2]; uname = old.creator; } }
  if (uid) add({ kind: 'liked', uri: `spotify:user:${uid}:collection`, name: 'Canciones que te gustan', sub: 'Playlist', creator: uname || '', addedAt: 0, image: null });
  for (const p of (pl && pl.items) || []) if (p) {
    const owner = (p.owner && p.owner.display_name) || '';
    add({ kind: 'playlist', uri: p.uri, name: p.name, sub: 'Playlist · ' + owner, creator: owner, addedAt: 0, image: pickImg(p.images) });
  }
  for (const a of (al && al.items) || []) if (a && a.album) {
    const by = (a.album.artists || []).map((x) => x.name).join(', ');
    add({ kind: 'album', uri: a.album.uri, name: a.album.name, sub: 'Álbum · ' + by, creator: by, addedAt: Date.parse(a.added_at) || 0, image: pickImg(a.album.images) });
  }
  for (const a of (ar && ar.artists && ar.artists.items) || []) add({ kind: 'artist', uri: a.uri, name: a.name, sub: 'Artista', creator: a.name, addedAt: 0, image: pickImg(a.images) });
  // Lo que no se pudo traer ahora: conservar lo que ya había y reintentar cuando Spotify lo permita.
  const missing = [];
  const keep = (kind) => { for (const i of prev) if (i.kind === kind) add({ ...i, lastPlayed: lastPlayed[i.uri] || i.lastPlayed || 0 }); };
  if (!pl) { missing.push('playlist'); keep('playlist'); }
  if (!al) { missing.push('album'); keep('album'); }
  if (!ar) { missing.push('artist'); keep('artist'); }
  const keyOf = { playlist: 'GET /me/playlists', album: 'GET /me/albums', artist: 'GET /me/following' };
  const retryAt = Math.max(0, ...missing.map((k) => spBackoff.get(keyOf[k]) || 0));
  spLib = { items, at: Date.now(), missing, retryAt };
  fs.writeFileSync(LIB_FILE, JSON.stringify(spLib));
  seedPins();
  return libResponse(false);
}
function libResponse(cached) {
  const r = { ok: true, ...spLib, pins: pinList(), cached };
  if (spLib.missing && spLib.missing.length) {
    const h = spLib.retryAt > Date.now() ? new Date(spLib.retryAt).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false }) : null;
    r.missingMsg = h ? `Spotify limitó estas consultas hasta las ${h}. Se cargan solas después.` : 'No se pudo cargar. Tocá actualizar.';
  }
  return r;
}

// ---------- Fijados de la biblioteca (los guarda el deck: la API de Spotify no los informa) ----------
const PINS_FILE = path.join(ROOT, 'spotify-pins.json');
let pins = null;   // { uris: [...], seeded: bool }
try { pins = JSON.parse(fs.readFileSync(PINS_FILE, 'utf8')); } catch {}
const savePins = () => fs.writeFileSync(PINS_FILE, JSON.stringify(pins));
const pinList = () => (pins ? pins.uris : []);
// Primera vez: los que el usuario tiene fijados en Spotify (según su captura): Me gusta, Conejo Malo, This Is Sade.
function seedPins() {
  if (pins && pins.seeded) return;
  const want = ['canciones que te gustan', 'conejo malo', 'this is sade'];
  const uris = [];
  for (const w of want) {
    const it = spLib.items.find((i) => i.name.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim().startsWith(w));
    if (it) uris.push(it.uri);
  }
  pins = { uris, seeded: true };
  savePins();
}
function pinToggle(q) {
  const uri = q.get('uri');
  if (!uri) return { ok: false };
  if (!pins) pins = { uris: [], seeded: false };
  const i = pins.uris.indexOf(uri);
  if (i >= 0) pins.uris.splice(i, 1); else pins.uris.push(uri);
  savePins();
  return { ok: true, pinned: i < 0, pins: pins.uris };
}
// ---------- Detalle de una playlist / álbum / artista / Me gusta ----------
const detailCache = new Map();   // uri -> { at, data }  (30 min: cuida el cupo)
async function spDetail(q) {
  const uri = q.get('uri') || '';
  if (!spTok) return { ok: false, error: 'Spotify sin conectar' };
  const c = detailCache.get(uri);
  if (c && Date.now() - c.at < 30 * 60000 && q.get('refresh') !== '1') return c.data;
  const [, kind, id] = uri.split(':');   // spotify:<kind>:<id>  |  spotify:user:<id>:collection
  const mapTrack = (t, img) => t && t.uri && t.type !== 'episode' ? {
    uri: t.uri, name: t.name, artists: (t.artists || []).map((a) => a.name).join(', '), explicit: !!t.explicit,
    durMs: t.duration_ms || 0, image: pickImg(t.album && t.album.images) || img || null,
  } : null;
  let tracks = null, key = '';
  if (uri.endsWith(':collection')) {
    key = 'GET /me/tracks';
    const r = await spApi('GET', '/me/tracks?limit=50');
    tracks = r && (r.items || []).map((i) => mapTrack(i.track));
  } else if (kind === 'playlist') {
    // Feb-2026: /playlists/{id}/tracks pasó a /playlists/{id}/items (el tema viene en "item" o "track").
    key = 'GET /playlists/' + id + '/items';
    let r = await spApi('GET', `/playlists/${id}/items?limit=100`);
    tracks = r && (r.items || []).map((i) => mapTrack(i.item || i.track));
  } else if (kind === 'album') {
    key = 'GET /albums/' + id + '/tracks';
    const al = await spApi('GET', `/albums/${id}`);
    const img = al && pickImg(al.images);
    tracks = al && al.tracks && (al.tracks.items || []).map((t) => mapTrack(t, img));
  } else if (kind === 'artist') {
    key = 'GET /artists/' + id + '/top-tracks';
    const r = await spApi('GET', `/artists/${id}/top-tracks?market=from_token`);
    tracks = r && (r.tracks || []).map((t) => mapTrack(t));
  } else return { ok: false, error: 'Tipo no soportado' };
  if (!tracks) return { ok: false, error: backoffMsg([key, 'GET /me/tracks', 'GET /albums/' + id, 'GET /playlists/' + id + '/items']) || 'Spotify no dejó ver estos temas' };
  const data = { ok: true, uri, kind: uri.endsWith(':collection') ? 'liked' : kind, tracks: tracks.filter(Boolean) };
  detailCache.set(uri, { at: Date.now(), data });
  return data;
}
// Reproducir un tema dentro de su playlist/álbum (sigue con los demás). Artista: solo ese tema.
async function spPlayIn(q) {
  const ctx = q.get('ctx'), uri = q.get('uri');
  if (!uri) return { ok: false };
  if (!spTok || !spHasScope('user-modify-playback-state')) return spNeedsLogin();
  const body = ctx && !ctx.includes(':artist:') ? { context_uri: ctx, offset: { uri } } : { uris: [uri] };
  const r = await spApi('PUT', '/me/player/play', body);
  return r === null ? { ok: false, error: backoffMsg(['PUT /me/player/play']) || 'No se pudo reproducir (¿hay un dispositivo activo?)' } : { ok: true };
}
async function spQueueAdd(q) {
  const uri = q.get('uri');
  if (!uri) return { ok: false };
  if (!spTok || !spHasScope('user-modify-playback-state')) return spNeedsLogin();
  const r = await spApi('POST', '/me/player/queue?uri=' + encodeURIComponent(uri));
  return r === null ? { ok: false, error: backoffMsg(['POST /me/player/queue']) || 'No se pudo agregar a la cola' } : { ok: true };
}

async function spPlayContext(q) {
  const uri = q.get('uri');
  if (!uri) return { ok: false };
  if (!spTok || !spHasScope('user-modify-playback-state')) return spNeedsLogin();
  const r = await spApi('PUT', '/me/player/play', { context_uri: uri });
  return r === null ? { ok: false, error: backoffMsg(['PUT /me/player/play']) || 'No se pudo reproducir (¿hay un dispositivo activo?)' } : { ok: true };
}

// Spotify Connect: listar dispositivos y pasar la reproducción a otro.
async function spNeedsLogin() {
  if (!spClientId) return { ok: false, error: 'Falta configurar Spotify (ver la guía del deck)' };
  await hcmd('open', `http://127.0.0.1:${PORT}/spotify/login`);
  return { ok: false, needLogin: true, error: 'Aceptá el permiso de Spotify que se abrió en la PC' };
}
async function spDevices() {
  if (!spTok || !spHasScope('user-modify-playback-state')) return spNeedsLogin();
  const r = await spApi('GET', '/me/player/devices');
  if (!r) return { ok: false, error: 'Spotify no respondió' };
  return {
    ok: true,
    devices: (r.devices || []).map((d) => ({ id: d.id, name: d.name, type: d.type, active: !!d.is_active, restricted: !!d.is_restricted,
      volume: typeof d.volume_percent === 'number' ? d.volume_percent : null, supportsVolume: d.supports_volume !== false })),
    track: mediaState && mediaState.title ? { title: mediaState.title, artist: mediaState.artist } : null,
  };
}
// Volumen de un dispositivo de Spotify Connect (0-100).
async function spDevVolume(q) {
  const id = q.get('id'), v = parseInt(q.get('v'), 10);
  if (!id || !Number.isFinite(v)) return { ok: false };
  if (!spTok || !spHasScope('user-modify-playback-state')) return spNeedsLogin();
  const vol = Math.max(0, Math.min(100, v));
  const r = await spApi('PUT', `/me/player/volume?volume_percent=${vol}&device_id=${encodeURIComponent(id)}`);
  return r === null ? { ok: false, error: 'No se pudo cambiar el volumen de ese dispositivo' } : { ok: true, volume: vol };
}
async function spTransfer(q) {
  const id = q.get('id');
  if (!id) return { ok: false };
  if (!spTok || !spHasScope('user-modify-playback-state')) return spNeedsLogin();
  const r = await spApi('PUT', '/me/player', { device_ids: [id], play: true });
  return r === null ? { ok: false, error: 'No se pudo pasar la música a ese dispositivo' } : { ok: true };
}

// Play/pausa/siguiente van directo a la sesión de Spotify; si no hay helper, teclas multimedia.
const mediaCmd = (cmd) => async () => {
  if (media) { media.stdin.write(cmd + '\n'); return { ok: true }; }
  return hcmd(cmd);
};

// ---------- extensión de Chrome (WebSocket mínimo) ----------
// Puede haber una conexión por perfil de Chrome (ej. personal y trabajo): se guardan todas.
// `ext` es la más reciente (para abrir pestañas nuevas); Meet se busca en todas.
const exts = new Set();
let ext = null;
let extSeq = 0;
const extWait = new Map();
function wsSend(sock, obj) {
  const payload = Buffer.from(JSON.stringify(obj));
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, len]) : Buffer.from([0x81, 126, len >> 8, len & 255]);
  sock.write(Buffer.concat([head, payload]));
}
function extCall(msg, timeout = 3000, sock = ext) {
  return new Promise((resolve) => {
    if (!sock) return resolve(null);
    const id = ++extSeq;
    const t = setTimeout(() => { extWait.delete(id); resolve(null); }, timeout);
    extWait.set(id, (r) => { clearTimeout(t); resolve(r); });
    wsSend(sock, { id, ...msg });
  });
}
// Manda el mismo mensaje a todos los perfiles conectados: [{ sock, r }].
function extCallAll(msg, timeout = 3000) {
  return Promise.all([...exts].map((sock) => extCall(msg, timeout, sock).then((r) => ({ sock, r }))));
}
function acceptExtension(req, sock) {
  const url = new URL(req.url, 'http://x');
  const origin = req.headers.origin || '';
  const local = /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '');
  if (!local || url.pathname !== '/ext' || !origin.startsWith('chrome-extension://') || !tokenOk(url.searchParams.get('token'))) {
    sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  exts.add(sock);
  ext = sock;
  log(`extensión de Chrome conectada (${exts.size} perfil${exts.size > 1 ? 'es' : ''})`);
  let buf = Buffer.alloc(0);
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { sock.destroy(); return; }
      const mk = (buf[1] & 0x80) ? 4 : 0;
      if (buf.length < off + mk + len) return;
      let data = buf.slice(off + mk, off + mk + len);
      if (mk) { const k = buf.slice(off, off + 4); data = Buffer.from(data.map((b, i) => b ^ k[i % 4])); }
      buf = buf.slice(off + mk + len);
      if (op === 8) { sock.end(); return; }
      if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data])); continue; }
      if (op === 1) {
        try { const m = JSON.parse(data.toString()); const cb = extWait.get(m.id); if (cb) { extWait.delete(m.id); cb(m); } } catch {}
      }
    }
  });
  const bye = () => {
    if (!exts.delete(sock)) return;
    if (ext === sock) ext = [...exts].pop() || null;
    log(`extensión de Chrome desconectada (quedan ${exts.size})`);
  };
  sock.on('close', bye);
  sock.on('error', bye);
}
setInterval(() => { for (const s of exts) wsSend(s, { type: 'ping' }); }, 20000);

// ---------- acciones ----------
async function openShortcut(s) {
  if (s.keys) {
    const r = await hcmd('keys', s.keys.join(','));
    return r.ok && s.msg ? { ...r, msg: s.msg } : r;
  }
  if (s.web) {
    // Primero buscar la pestaña en cualquier perfil; si no está, abrirla en el último conectado.
    const found = (await extCallAll({ op: 'focus', url: null, match: s.match || [] })).find((x) => x.r && x.r.found);
    if (found) { await hcmd('front', 'chrome'); return { ok: true, focused: true }; }
    const r = await extCall({ op: 'focus', url: s.web, match: s.match || [] });
    if (r && r.ok) { await hcmd('front', 'chrome'); return { ok: true, focused: !!r.found }; }
    return hcmd('open', s.web);
  }
  return hcmd('focus', s.proc, s.title || '', s.target, s.args || '');
}

// Google Meet: lo informa la extensión de Chrome (el registro de privacidad de Windows dejó de actualizarse).
let meet = null;   // { meeting, camOn, micOn, sock } — sock: el perfil de Chrome donde está la llamada
async function refreshMeet() {
  if (!exts.size) { meet = null; return; }
  const all = await extCallAll({ op: 'meet-state' }, 2000);
  const hit = all.find((x) => x.r && x.r.ok && x.r.meeting);
  meet = hit ? { meeting: true, camOn: hit.r.camOn, micOn: hit.r.micOn, sock: hit.sock }
    : all.some((x) => x.r && x.r.ok) ? { meeting: false } : null;
}
setInterval(refreshMeet, 2000);

// Micrófono: en Meet aprieta el botón del propio Meet (así Meet muestra el estado real
// y no importa qué micrófono use). Si no hay Meet, silencia los micrófonos de Windows.
async function toggleMic() {
  await refreshMeet();
  if (meet && meet.meeting) {
    const r = await extCall({ op: 'meet-mic' }, 4000, meet.sock);
    if (r && r.ok) { meet.micOn = r.micOn; return { ok: true }; }
    log('micrófono de Meet por clic falló:', (r && r.error) || 'sin respuesta', '— silencio en Windows');
  }
  return hcmd('mic');
}

async function toggleCamera() {
  await refreshMeet();
  if (meet && meet.meeting) {
    const r = await extCall({ op: 'meet-cam' }, 4000, meet.sock);
    if (r && r.ok) { meet.camOn = r.camOn; return { ok: true }; }
    log('cámara de Meet por clic falló:', (r && r.error) || 'sin respuesta', '— pruebo con el atajo');
  }
  const m = await hcmd('meeting');
  const app = (m && m.meeting) || (meet && meet.meeting ? 'meet' : null);
  if (!app) return { ok: false, error: 'No encontré una reunión en curso (Meet, Zoom o Teams)' };
  if (app === 'meet') await extCall({ op: 'focus', match: ['https://meet.google.com/'], url: null, only: true }, 3000, (meet && meet.sock) || ext);
  const r = await hcmd('cam', app);
  if (!r.ok) r.error = r.error === 'no-window' ? `No encontré la ventana de la reunión (${app})` : 'No pude enfocar la reunión';
  return r;
}

// VS Code: alterna el tema claro / oscuro editando su settings.json (VS Code lo aplica al instante).
function toggleVsCodeTheme() {
  const file = WIN ? path.join(process.env.APPDATA || '', 'Code', 'User', 'settings.json')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Code', 'User', 'settings.json');
  const themes = Object.assign({ dark: 'Dark Modern', light: 'Light Modern' }, cfg.vscodeThemes || {});
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, error: 'No encontré la configuración de VS Code' }; }
  const re = /("workbench\.colorTheme"\s*:\s*)"([^"]*)"/;
  const m = re.exec(txt);
  const toLight = !m || m[2] !== themes.light;
  const next = toLight ? themes.light : themes.dark;
  if (m) txt = txt.replace(re, `$1${JSON.stringify(next)}`);
  else {
    const i = txt.indexOf('{');
    if (i < 0) return { ok: false, error: 'La configuración de VS Code no tiene el formato esperado' };
    txt = txt.slice(0, i + 1) + `\n    "workbench.colorTheme": ${JSON.stringify(next)},` + txt.slice(i + 1);
  }
  try { fs.writeFileSync(file, txt); } catch { return { ok: false, error: 'No pude guardar la configuración de VS Code' }; }
  return { ok: true, msg: toLight ? 'VS Code en modo claro' : 'VS Code en modo oscuro' };
}

function setPct(cmd, q) {
  const v = parseInt(q.get('v'), 10);
  return Number.isFinite(v) ? hcmd(cmd, Math.max(0, Math.min(100, v))) : { ok: false };
}
const quiet = new Set(['pc-brightset', 'pc-volset', 'pc-devvol', 'tab-dim', 'tab-undim']);   // no llenar el log mientras se arrastra

// Lo que cambia entre sistemas en los botones fijos del deck.
// En Linux (GNOME): Super+V abre notificaciones y calendario; Super abre la vista de actividades.
const OS_ACT = WIN ? {
  spotify: () => hcmd('open', cfg.spotify || 'shell:AppsFolder\\SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify'),
  wifi: () => hcmd('open', 'ms-availablenetworks:'),
  calendar: () => hcmd('keys', '91,78'),            // Win+N: notificaciones + calendario (Windows 11)
  desktop: () => hcmd('keys', '91,68'),             // Win+D: mostrar escritorio (otro toque vuelve)
  audio: () => hcmd('keys', '91,17,86'),            // Win+Ctrl+V: elegir salida de audio
} : {
  spotify: () => hcmd('focus', 'spotify', '', cfg.spotify || 'spotify', ''),
  wifi: () => hcmd('open', 'gnome-control-center', 'wifi'),
  calendar: () => hcmd('keys', 'super,v'),
  desktop: () => hcmd('keys', 'super'),
  audio: () => hcmd('open', 'gnome-control-center', 'sound'),
};

const actions = {
  'pc-spotify': OS_ACT.spotify,
  'pc-mic': toggleMic,
  'pc-cam': toggleCamera,
  'vscode-theme': toggleVsCodeTheme,
  'pc-volup': () => hcmd('vol+'),
  'pc-voldown': () => hcmd('vol-'),
  'pc-mute': () => hcmd('mute'),
  'pc-play': mediaCmd('play'),
  'pc-next': mediaCmd('next'),
  'pc-prev': mediaCmd('prev'),
  'pc-lock': () => hcmd('lock'),
  'pc-brightup': () => hcmd('brightstep', 5),
  'pc-brightdown': () => hcmd('brightstep', -5),
  'pc-brightset': (q) => setPct('bright', q),
  'pc-volset': (q) => setPct('volset', q),
  'pc-wifi': OS_ACT.wifi,
  'pc-theme': () => hcmd('theme'),                      // alterna modo claro / oscuro del sistema
  'pc-calendar': OS_ACT.calendar,
  'pc-desktop': OS_ACT.desktop,
  'pc-shuffle': mediaCmd('shuffle'),
  'pc-repeat': mediaCmd('repeat'),
  'pc-like': toggleLike,
  'pc-devices': spDevices,
  'pc-transfer': spTransfer,
  'pc-devvol': spDevVolume,
  'pc-playctx': spPlayContext,
  'pc-playin': spPlayIn,
  'tab-dim': tabDim,
  'tab-undim': tabUndim,
  'pc-queueadd': spQueueAdd,
  'pc-pin': pinToggle,
  // Saltar a un tema de la cola: la API no lo permite, así que se pasan N temas (no borra nada).
  'pc-skipto': async (q) => {
    const n = Math.max(1, Math.min(30, parseInt(q.get('n'), 10) || 1));
    if (!media) return { ok: false, error: 'Spotify no disponible' };
    for (let i = 0; i < n; i++) media.stdin.write('next\n');
    return { ok: true };
  },
  // Tema anterior de verdad: si el tema lleva más de 3 s, Spotify primero lo reinicia; se pide dos veces.
  'pc-prevtrack': async () => {
    if (!media) return hcmd('prev');
    const m = music();
    media.stdin.write('prev\n');
    if (m && m.pos > 3000) media.stdin.write('prev\n');
    return { ok: true };
  },
  'pc-seek': async (q) => {
    const ms = parseInt(q.get('ms'), 10);
    if (!media || !Number.isFinite(ms)) return { ok: false };
    media.stdin.write(`seek ${Math.max(0, ms)}\n`);
    return { ok: true };
  },
  'pc-bt': async () => {
    if (!media) return { ok: false, error: 'Bluetooth no disponible' };
    media.stdin.write('bt\n');
    return { ok: true };
  },
  'pc-audio': OS_ACT.audio,                          // elegir salida de audio
};
for (const s of cfg.shortcuts) actions['open-' + s.id] = () => openShortcut(s);

// ---------- http ----------
function send(req, res, code, body) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (req.headers.origin === TABLET_ORIGIN) { headers['Access-Control-Allow-Origin'] = TABLET_ORIGIN; headers['Vary'] = 'Origin'; }
  res.writeHead(code, headers);
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    return res.end('{"deck":"tablet-deck"}');
  }
  if (req.method === 'OPTIONS' && req.headers.origin === TABLET_ORIGIN) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': TABLET_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': 'X-Deck-Token, Content-Type',
      'Access-Control-Max-Age': '600',
    });
    return res.end();
  }
  // Tapa del disco: <img> no puede mandar headers, así que el token va en la query.
  if (req.method === 'GET' && url === '/api/art') {
    const q = new URL(req.url, 'http://x').searchParams;
    if (!tokenOk(q.get('token')) || !art) { res.writeHead(404); return res.end(); }
    const png = art[0] === 0x89 && art[1] === 0x50;
    res.writeHead(200, { 'Content-Type': png ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
    return res.end(art);
  }
  // Login de Spotify: solo desde la propia PC (navegador local).
  if (req.method === 'GET' && url.startsWith('/spotify/')) {
    const local = /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '');
    const html = (msg) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta charset="utf-8"><title>Deck · Spotify</title><body style="font:16px system-ui;background:#121212;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><p>${msg}</p>`); };
    if (!local) { res.writeHead(403); return res.end(); }
    if (!spClientId) return html('Falta <b>spotify.json</b> con el Client ID de tu app de Spotify.');
    if (url === '/spotify/login') {
      spVerifier = crypto.randomBytes(48).toString('base64url');
      const challenge = crypto.createHash('sha256').update(spVerifier).digest('base64url');
      const q = new URLSearchParams({ client_id: spClientId, response_type: 'code', redirect_uri: SP_REDIRECT,
        code_challenge_method: 'S256', code_challenge: challenge, scope: SP_SCOPES });
      res.writeHead(302, { Location: 'https://accounts.spotify.com/authorize?' + q });
      return res.end();
    }
    if (url === '/spotify/callback') {
      const q = new URL(req.url, 'http://x').searchParams;
      if (!q.get('code') || !spVerifier) return html('No se pudo conectar Spotify. Volvé a intentar desde el deck.');
      const r = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: SP_REDIRECT,
          client_id: spClientId, code_verifier: spVerifier }),
      }).catch(() => null);
      spVerifier = null;
      if (!r || !r.ok) return html('Spotify rechazó la conexión. Revisá el Redirect URI de tu app.');
      const j = await r.json();
      spTok = { access: j.access_token, refresh: j.refresh_token, exp: Date.now() + j.expires_in * 1000, scope: j.scope };
      fs.writeFileSync(SP_TOKEN, JSON.stringify(spTok));
      log('Spotify conectado');
      spPoll();
      return html('Listo: Spotify conectado al deck. Podés cerrar esta pestaña.');
    }
  }
  if (!tokenOk(req.headers['x-deck-token'])) return send(req, res, 401, { ok: false });

  if (req.method === 'GET' && url === '/api/config') {
    return send(req, res, 200, {
      slots: cfg.slots || cfg.shortcuts.length,
      shortcuts: cfg.shortcuts.map(({ id, label, short, icon, img, color, fg, hold }) => ({ id, label, short, icon, img, color, fg, hold })),
    });
  }
  if (req.method === 'GET' && url === '/api/state') {
    const pc = await hcmd('state');
    if (pc && pc.ok && meet && meet.meeting) {
      if (!pc.meeting) pc.meeting = 'meet';
      if (pc.meeting === 'meet' && meet.camOn != null) pc.camOn = meet.camOn;
      if (pc.meeting === 'meet' && meet.micOn != null) { pc.micMuted = !meet.micOn; pc.hasMic = true; }
    }
    return send(req, res, 200, {
      pc, music: music(), ext: !!ext,
      battery: { pc: pc && pc.ok ? pc.battery : null, tablet: tabletBattery },
      sys: { wifi, bt: mediaState ? mediaState.bt : null },
    });
  }
  if (req.method === 'GET' && url === '/api/queue') return send(req, res, 200, await spQueue());
  if (req.method === 'GET' && url === '/api/lyrics') return send(req, res, 200, await getLyrics());
  if (req.method === 'GET' && url === '/api/libdetail') return send(req, res, 200, await spDetail(new URL(req.url, 'http://x').searchParams));
  if (req.method === 'GET' && url === '/api/library') return send(req, res, 200, await spLibrary(new URL(req.url, 'http://x').searchParams));
  if (req.method === 'POST' && url.startsWith('/api/action/')) {
    const id = decodeURIComponent(url.slice('/api/action/'.length));
    const fn = actions[id];
    if (!fn) return send(req, res, 404, { ok: false });
    if (!quiet.has(id)) log('acción', id);
    return send(req, res, 200, await fn(new URL(req.url, 'http://x').searchParams));
  }
  send(req, res, 404, { ok: false });
});
server.on('upgrade', acceptExtension);
server.listen(PORT, '0.0.0.0', () => log(`Deck escuchando en :${PORT}`));
