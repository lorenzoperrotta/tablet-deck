#!/usr/bin/env bash
# Instala Tablet Deck en Ubuntu (probado para 24.04 con GNOME).
# - Instala las herramientas que usa el helper de Linux.
# - Da permiso para simular teclas en Wayland (ydotool usa /dev/uinput).
# - Crea servicios de usuario de systemd: el deck arranca solo al iniciar sesión y se relanza si se cae.
# Uso: ./linux/install.sh   (pide la contraseña para sudo)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

echo "==> Paquetes"
sudo apt-get update
sudo apt-get install -y adb playerctl wmctrl xdotool ydotool brightnessctl pulseaudio-utils \
  wireplumber bluez network-manager libglib2.0-bin curl

# Node 18 o más nuevo (el servidor usa fetch). Si no está, el de Ubuntu 24.04 (v18) alcanza.
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  sudo apt-get install -y nodejs
fi
NODE="$(command -v node)"
echo "    node: $NODE ($(node -v))"

echo "==> Permiso para simular teclas (/dev/uinput) y para el brillo"
echo 'KERNEL=="uinput", GROUP="input", MODE="0660", OPTIONS+="static_node=uinput"' |
  sudo tee /etc/udev/rules.d/80-tablet-deck-uinput.rules >/dev/null
sudo udevadm control --reload-rules
sudo udevadm trigger --sysname-match=uinput || true
NEED_RELOGIN=0
for g in input video; do
  if ! id -nG "$USER" | grep -qw "$g"; then sudo usermod -aG "$g" "$USER"; NEED_RELOGIN=1; fi
done

echo "==> Servicios de usuario"
mkdir -p "$UNITS"
sed -e "s|@DIR@|$DIR|g" -e "s|@NODE@|$NODE|g" "$DIR/linux/tablet-deck.service" > "$UNITS/tablet-deck.service"
if command -v ydotoold >/dev/null; then
  sed -e "s|@YDOTOOLD@|$(command -v ydotoold)|g" "$DIR/linux/ydotoold.service" > "$UNITS/ydotoold.service"
fi
systemctl --user daemon-reload
systemctl --user enable tablet-deck.service
[ -f "$UNITS/ydotoold.service" ] && systemctl --user enable ydotoold.service

chmod +x "$DIR/linux/"*.sh

if [ "$NEED_RELOGIN" = 1 ]; then
  echo
  echo "Listo. Cerrá sesión y volvé a entrar (o reiniciá) para que tomen efecto los permisos;"
  echo "el deck arranca solo al iniciar sesión."
else
  systemctl --user restart ydotoold.service 2>/dev/null || true
  systemctl --user restart tablet-deck.service
  echo
  echo "Listo: el deck está corriendo. Ver el log con: journalctl --user -u tablet-deck -f"
fi
echo "Falta cargar la extensión de Chrome (ver README, sección Linux)."
