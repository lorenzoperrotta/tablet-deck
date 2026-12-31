# Tablet Deck

Convierte una tablet Android en un panel de control para la PC, al estilo Stream Deck. Tiene atajos a apps y pestañas, micrófono y cámara de la reunión, volumen, brillo, Spotify con tapa, letra y cola, Wi‑Fi, Bluetooth y modo claro u oscuro. También muestra la batería de la PC y de la tablet.

Funciona en **Windows** y en **Linux** (Ubuntu 24.04 con GNOME).

![Pantalla principal del deck: música, micrófono y cámara, brillo y volumen, y atajos](docs/img/deck-main.png)

| Letra sincronizada | Cola | Biblioteca |
|---|---|---|
| ![Letra del tema a tarjeta completa](docs/img/deck-lyrics.png) | ![Cola de reproducción](docs/img/deck-queue.png) | ![Biblioteca de Spotify](docs/img/deck-library.png) |

<sub>Las capturas salen del modo demo, con canciones y artistas inventados.</sub>

## Probarlo sin tablet

El modo demo muestra la interfaz real en el navegador, con datos de ejemplo. Los botones responden, pero no controlan nada:

```bash
node tools/demo.js
```

Abrí http://localhost:8799 en una ventana de unos 1280×800. Con `?view=lyrics`, `?view=queue` o `?view=library` se abre directamente esa vista.

**Documentación:**
- [docs/instalacion-ubuntu.md](docs/instalacion-ubuntu.md): instalación en Ubuntu paso a paso, con problemas comunes.
- [docs/tablet-deck.html](docs/tablet-deck.html): guía completa del proyecto. Cubre cómo funciona, los gestos, la batería, la instalación en Windows y en Ubuntu, otras tablets y las ideas a futuro. Hay que bajarla y abrirla en el navegador, porque GitHub muestra el código y no la página.

## Cómo funciona

```
 Tablet (Chrome, http://localhost:8080)  ──adb reverse──▶  PC: node server.js (:8777)
            ▲                                                 │
            └──── ADB por Wi‑Fi (5555) ◀──────────────────────┤
                                                              ├─ helper del sistema (audio, teclas, ventanas, brillo…)
                                                              ├─ helper de música (sesión de Spotify / MPRIS)
                                                              └─ extensión de Chrome (pestañas y Google Meet)
```

- **La PC y la tablet** se comunican por ADB sobre Wi‑Fi, en el puerto 5555 y solo con claves autorizadas. Si la PC no conoce la IP de la tablet, la busca en la red.
- **El servidor no abre el firewall:** con `adb reverse`, la tablet llega a él en `http://localhost:8777`.
- **La interfaz** está en [public/](public/). El servidor la copia a la tablet, donde la sirve busybox `httpd`, y la vuelve a copiar sola cuando cambia.
- **La API** pide el token de `token.txt`, que se genera solo en el primer arranque.
- **Los helpers** son lo que cambia entre sistemas. Hablan el mismo protocolo: un comando por línea con campos separados por tabulación, y una línea JSON de respuesta.

| | Windows | Linux |
|---|---|---|
| Helper del sistema | `helper/deckhelper.exe` (C#) | `helper/linux/deckhelper.js` |
| Helper de música | `helper/mediahelper.exe` (C#, GSMTC) | `helper/linux/mediahelper.js` (playerctl / MPRIS) |
| Atajos | `config.json` | `config.linux.json` |
| Arranque | `iniciar-deck.vbs` (ícono en la bandeja) | servicio de usuario de systemd |

## Requisitos de la tablet

- Android **rooteado con Magisk**. El deck instala un script en `/data/adb/service.d/` que al arrancar la tablet activa ADB por Wi‑Fi, levanta la interfaz y mantiene la batería entre 40 y 80 %.
- Chrome instalado.
- La primera vez, conectala por USB a la PC con la depuración USB activada y aceptá el permiso que aparece en la tablet.

Cada PC tiene su propia clave de ADB. Si pasás la tablet a otra PC, hay que volver a aceptar el permiso en la tablet. Prendé el deck en una sola PC a la vez.

## Instalación en Windows

1. Instalá [Node.js](https://nodejs.org) 18 o más nuevo.
2. Bajá [Android platform-tools](https://developer.android.com/tools/releases/platform-tools) y descomprimilo en `platform-tools/`.
3. Doble clic en `iniciar-deck.vbs`. Aparece el ícono en la bandeja y el log queda en `deck.log`. Para pararlo, usá `detener-deck.cmd`.

Los `.exe` de `helper/` ya vienen compilados. Para recompilar la bandeja, el comando está en la cabecera de `helper/decktray.cs`.

## Instalación en Linux (Ubuntu 24.04)

El resumen está acá abajo. La guía completa, con la autorización de ADB, la extensión, Spotify y los problemas comunes, está en [docs/instalacion-ubuntu.md](docs/instalacion-ubuntu.md).

```bash
git clone https://github.com/lorenzoperrotta/tablet-deck.git ~/tablet-deck
cd ~/tablet-deck
./linux/install.sh
```

El script hace esto:

- **Paquetes:** instala `adb`, `playerctl`, `wmctrl`, `xdotool`, `ydotool`, `brightnessctl`, `pulseaudio-utils` y Node, si falta.
- **Permisos:** agrega tu usuario a los grupos `input` y `video`. Hacen falta para simular teclas en Wayland y para el brillo. Después hay que cerrar sesión y volver a entrar.
- **Arranque:** crea los servicios de usuario `tablet-deck` y `ydotoold`, que arrancan al iniciar sesión.

Para manejarlo, usá `./linux/deck.sh start|stop|restart|status|log`.

> El grupo `input` deja que tus programas lean y simulen el teclado. Es lo que necesita `ydotool`, porque Wayland no permite simular teclas de otra forma.

### Diferencias en Linux

- **Ventanas:** en **Wayland**, que es lo que Ubuntu usa por defecto, GNOME no deja que otra app enfoque ventanas.
  - Los atajos de apps las abren o las traen al frente si la app lo hace sola, como VS Code o Spotify.
  - Las pestañas de Chrome igual se enfocan, porque lo hace la extensión.
  - Si elegís **"Ubuntu sobre Xorg"** en la pantalla de inicio de sesión, el enfoque de ventanas funciona igual que en Windows.
- **Cámara en Zoom o Teams:** en Wayland solo funciona con Meet, porque se maneja desde la extensión. En Xorg funciona con las tres.
- **WhatsApp:** no hay app oficial para Linux, así que el atajo abre WhatsApp Web.
- **Atajos fijos del deck:**
  - El calendario abre notificaciones y calendario de GNOME con Super+V.
  - "Escritorio" abre la vista de actividades.
  - Wi‑Fi y salida de audio abren la Configuración de GNOME.
- **Brillo:** solo funciona en pantallas con backlight, como las de notebooks. En monitores externos el control no aparece.
- **Captura de pantalla y grabación:** usan los atajos de GNOME.
  - Shift+Impr Pant: captura de pantalla.
  - Impr Pant: recorte.
  - Ctrl+Alt+Shift+R: grabación.

## Configuración

Los atajos están en `config.json` (Windows) y `config.linux.json` (Linux). Cada atajo es de uno de estos tipos:

- **Pestaña web:** `"web": "https://…", "match": ["prefijo-de-url", "texto-en-la-url"]`. Si la pestaña ya está abierta la enfoca, y si no la abre.
- **App:** `"proc": "nombre-del-proceso", "title": "texto del título", "target": "ejecutable", "args": "…"`. Si la ventana está abierta la enfoca, y si no abre la app.
  - En Linux, `target` puede ser un ejecutable, una URL o un `.desktop`.
- **Teclas:** `"keys": [...]`.
  - En Windows son códigos virtuales: `91` es Win y `16` es Shift.
  - En Linux se pueden usar nombres, por ejemplo `["ctrl", "alt", "t"]`.

## Extensión de Chrome

Sirve para enfocar pestañas abiertas y para leer y manejar el micrófono y la cámara de Google Meet.

Para cargarla, andá a `chrome://extensions`, activá **Modo de desarrollador**, elegí **Cargar descomprimida** y seleccioná la carpeta `chrome-ext/`.

Hacelo después de arrancar el deck al menos una vez, porque el arranque genera `chrome-ext/token.js`.

## Spotify (opcional)

Lo que suena, la tapa y los controles funcionan sin configurar nada. Para "Me gusta", la biblioteca, la cola y Spotify Connect:

1. Creá una app en [developer.spotify.com](https://developer.spotify.com/dashboard) con Redirect URI `http://127.0.0.1:8777/spotify/callback`.
2. Copiá `spotify.example.json` a `spotify.json` y pegá el Client ID.
3. Tocá cualquier botón de Spotify en el deck. Se abre el login en la PC.

## Archivos que no van al repo

Estos archivos se generan en cada PC y están en `.gitignore`:

- `token.txt` y `chrome-ext/token.js`
- `spotify.json` y `spotify-token.json`
- Las cachés de Spotify
- `tablet-ip.txt`
- `deck.log`
- `platform-tools/`
