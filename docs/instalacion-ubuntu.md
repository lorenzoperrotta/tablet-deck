# Instalar Tablet Deck en Ubuntu

Esta guía instala el deck en una PC con **Ubuntu 24.04 LTS** (escritorio GNOME). Toma unos 15 minutos.

Si la tablet ya funcionaba con la PC de Windows, ya tiene todo lo que necesita: root, los scripts de Magisk y ADB por Wi-Fi. Solo hay que autorizar la PC nueva (paso 4).

## Antes de empezar

- **PC:** Ubuntu 24.04 con la sesión de escritorio normal. Otras versiones con GNOME y PipeWire deberían andar, pero no están probadas.
- **Tablet:** Android rooteado con Magisk, con Chrome. Ver la sección "Instalación en Windows › Preparar la tablet" de la [guía del proyecto](tablet-deck.html) si es una tablet nueva.
- **Red:** la PC y la tablet en el mismo Wi-Fi.
- **Cable USB:** solo hace falta si la tablet nunca se configuró.
- **Una sola PC a la vez:** si el deck sigue corriendo en Windows, pará esa instalación con `detener-deck.cmd` o con "Salir" en el ícono de la bandeja. Si no, las dos PCs se pelean por la tablet.

## 1. Bajar el proyecto

```bash
sudo apt install -y git
git clone https://github.com/lorenzoperrotta/tablet-deck.git ~/tablet-deck
cd ~/tablet-deck
```

El repo es privado, así que `git clone` pide usuario y contraseña de GitHub. Como contraseña va un **token personal**, no la contraseña de la cuenta: crealo en GitHub › Settings › Developer settings › Personal access tokens, con permiso de lectura sobre el repo.

Otra opción es instalar `gh` (`sudo apt install gh`), correr `gh auth login` y después `gh repo clone lorenzoperrotta/tablet-deck ~/tablet-deck`.

## 2. Correr el instalador

```bash
./linux/install.sh
```

Pide tu contraseña de Ubuntu para `sudo`.

| Qué hace | Para qué |
|---|---|
| Instala `adb`, `playerctl`, `wmctrl`, `xdotool`, `ydotool`, `brightnessctl`, `pulseaudio-utils` y Node (si falta o es menor a 18) | Las herramientas con las que el deck maneja la PC |
| Agrega tu usuario a los grupos `input` y `video`, y una regla de udev para `/dev/uinput` | Simular teclas en Wayland y cambiar el brillo |
| Crea los servicios de usuario `tablet-deck` y `ydotoold` en `~/.config/systemd/user/` | Que el deck arranque solo al iniciar sesión y se vuelva a levantar si se cae |

> **Sobre el grupo `input`:** cualquier programa tuyo puede leer y simular el teclado. Es lo que necesita `ydotool`, porque Wayland no deja simular teclas de otra forma. Si no lo querés, sacate del grupo con `sudo gpasswd -d $USER input`. Los botones que mandan teclas (capturas, grabar, calendario) dejan de andar, y el resto sigue igual.

## 3. Cerrar sesión y volver a entrar

Así toman efecto los grupos nuevos. Al entrar, el deck arranca solo.

Para ver que esté corriendo:

```bash
./linux/deck.sh status
./linux/deck.sh log      # log en vivo (Ctrl+C para salir)
```

En el log tiene que aparecer `Deck escuchando en :8777`.

## 4. Autorizar la PC en la tablet

Cada PC tiene su propia clave de ADB (`~/.android/adbkey`), y la tablet solo acepta las que autorizaste.

**Si la tablet ya tenía ADB por Wi-Fi** (venía de Windows):

1. Con el deck corriendo, la PC busca la tablet en la red sola. También podés forzarlo con `adb connect <ip-de-la-tablet>:5555`. La IP está en la tablet, en Ajustes › Acerca del dispositivo › Estado.
2. En la tablet aparece "¿Permitir depuración USB?" con la huella de la PC. Marcá **Permitir siempre desde esta computadora** y tocá **Aceptar**.
3. En unos segundos el log dice `tablet conectada (Wi-Fi)` y después `tablet sincronizada`.

**Si es la primera vez que se configura la tablet:**

1. Conectala por USB y aceptá el mismo cartel.
2. El deck le instala los scripts de Magisk. Reiniciá la tablet una vez: desde ahí, ADB va por Wi-Fi y el cable ya no hace falta.

> **Atajo:** si querés que la tablet no pida autorización otra vez, copiá `adbkey` y `adbkey.pub` desde `C:\Users\<usuario>\.android\` (Windows) a `~/.android/` (Ubuntu), con el deck parado. Esa clave da control root sobre la tablet: no la subas a ningún lado.

Si la PC no encuentra la tablet: `adb devices` tiene que listarla como `device`. Si dice `unauthorized`, falta aceptar el cartel en la tablet.

## 5. Extensión de Chrome

Sirve para ir a pestañas que ya están abiertas y para manejar el micrófono y la cámara de Google Meet.

1. Abrí `chrome://extensions` en Google Chrome. Si Chrome no está instalado, bajalo de google.com/chrome; el Chromium de snap también funciona.
2. Activá **Modo de desarrollador** (arriba a la derecha).
3. Elegí **Cargar descomprimida** y seleccioná `~/tablet-deck/chrome-ext`.

Hacelo después de que el deck arrancó al menos una vez, porque el arranque genera `chrome-ext/token.js`. En el log aparece `extensión de Chrome conectada`.

## 6. Spotify (opcional)

- **Lo que suena:** el tema, la tapa, el avance y play / siguiente funcionan solos con la app de Spotify para Linux (`sudo snap install spotify`).
- **Biblioteca, cola, dispositivos y "Me gusta":**
  1. Copiá `spotify.json` desde la PC de Windows, o creá uno nuevo a partir de `spotify.example.json` con el Client ID de tu app de Spotify.
  2. Si es una app nueva, cargale el Redirect URI `http://127.0.0.1:8777/spotify/callback`.
  3. Reiniciá el deck: `./linux/deck.sh restart`.
  4. Tocá el "+" o la biblioteca en la tablet. Se abre el login en la PC.

## 7. Wayland o Xorg

Ubuntu arranca por defecto en **Wayland**. Ahí todo funciona, salvo dos cosas que GNOME no permite:

- **Traer al frente una app que ya está abierta.** Los atajos de apps la abren, y apps como VS Code o Spotify se traen al frente solas. Las pestañas de Chrome igual se enfocan, porque lo hace la extensión.
- **Botón de cámara en Zoom o Teams.** Con Meet funciona.

Si querés esas dos cosas, cerrá sesión, tocá el engranaje abajo a la derecha en la pantalla de inicio de sesión y elegí **Ubuntu sobre Xorg**. El deck lo detecta solo.

## Qué cambia respecto de Windows

| Botón del deck | En Ubuntu |
|---|---|
| Captura / Recorte / Grabar | Atajos de GNOME: <kbd>Shift</kbd>+<kbd>Impr Pant</kbd>, <kbd>Impr Pant</kbd>, <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>R</kbd> |
| Portapapeles | No existe en GNOME. En su lugar hay un botón **Archivos** |
| WhatsApp | WhatsApp Web (no hay app oficial para Linux) |
| Tareas / Configuración | Monitor del sistema / Configuración de GNOME |
| Hora (calendario) | Notificaciones y calendario de GNOME (<kbd>Super</kbd>+<kbd>V</kbd>) |
| Inicio (escritorio) | Vista de actividades (<kbd>Super</kbd>) |
| Wi-Fi / salida de audio | Abre la Configuración de GNOME en esa sección |
| Brillo | Solo pantallas con backlight (notebooks). Con monitor externo el control aparece deshabilitado |
| Modo claro u oscuro | Cambia el estilo de GNOME y el tema Yaru |

Los atajos de Ubuntu se editan en `config.linux.json`. Las teclas se escriben por nombre, por ejemplo `"keys": ["ctrl", "alt", "t"]`. Después de editar: `./linux/deck.sh restart`.

## Manejo diario

```bash
./linux/deck.sh start | stop | restart | status | log
```

Para actualizar a la última versión del repo:

```bash
cd ~/tablet-deck && git pull && ./linux/deck.sh restart
```

Los cambios de la interfaz se copian solos a la tablet.

Para desinstalar:

```bash
systemctl --user disable --now tablet-deck ydotoold
rm ~/.config/systemd/user/tablet-deck.service ~/.config/systemd/user/ydotoold.service
sudo rm /etc/udev/rules.d/80-tablet-deck-uinput.rules
```

## Problemas comunes

| Síntoma | Qué revisar |
|---|---|
| La tablet dice "Buscando PC…" | `./linux/deck.sh status`. Si está detenido: `./linux/deck.sh start` y mirar `./linux/deck.sh log` |
| El log dice `tablet desconectada` todo el tiempo | `adb devices`. Con `unauthorized`, aceptar el cartel en la tablet. Si no aparece, `adb connect <ip>:5555` |
| Los botones de teclas dicen "¿está corriendo ydotoold?" | `systemctl --user status ydotoold`. Si falla por permisos, revisar que `id` muestre el grupo `input` (hace falta cerrar sesión después de instalar) |
| No cambia el volumen o el micrófono | `wpctl status` tiene que mostrar los dispositivos. El deck usa la salida y la entrada predeterminadas |
| Spotify no aparece en la tarjeta | `playerctl -l` tiene que listar `spotify` con la app abierta |
| El brillo aparece deshabilitado | Normal con monitor externo. En notebook: `brightnessctl -c backlight` tiene que mostrar un dispositivo |
| La extensión no conecta | Recargarla en `chrome://extensions` después de que el deck arrancó (necesita `chrome-ext/token.js`) |
