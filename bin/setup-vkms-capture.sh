#!/usr/bin/env bash
set -euo pipefail

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo"
fi

BIN_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/src/sidecar/capture/drm_tiles_capture"
if [ ! -x "$BIN_PATH" ]; then
  echo "Compiling drm_tiles_capture..."
  gcc -O3 -Wall -Wextra "${BIN_PATH}.c" -o "$BIN_PATH" -I/usr/include/libdrm -ldrm -ljpeg
fi

echo "1. Loading vkms kernel module and enabling on boot..."
$SUDO modprobe vkms
echo "vkms" | $SUDO tee /etc/modules-load.d/nearcade-vkms.conf >/dev/null

echo "2. Granting cap_sys_admin to $BIN_PATH (zero-picker DRM capture)..."
$SUDO setcap cap_sys_admin+ep "$BIN_PATH"

echo "3. Installing Android ADB udev rules & plugdev group..."
TARGET_USER="${SUDO_USER:-}"
if [ -z "$TARGET_USER" ] && [ -n "${PKEXEC_UID:-}" ]; then
  TARGET_USER="$(id -nu "$PKEXEC_UID" 2>/dev/null || true)"
fi
if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ]; then
  $SUDO groupadd -f plugdev || true
  $SUDO usermod -aG plugdev "$TARGET_USER" || true
fi
$SUDO tee /etc/udev/rules.d/51-android.rules >/dev/null <<'EOF'
SUBSYSTEM=="usb", ATTR{idVendor}=="1949", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="18d1", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="04e8", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="22b8", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="2717", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="2a70", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="0bb4", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="0fce", MODE="0666", GROUP="plugdev"
EOF
$SUDO udevadm control --reload-rules
$SUDO udevadm trigger --subsystem-match=usb || $SUDO udevadm trigger
if command -v adb >/dev/null 2>&1; then
  adb kill-server >/dev/null 2>&1 || true
fi

if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ]; then
  USER_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
  REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  EXEC_CMD="$REPO_DIR/node_modules/.bin/electron $REPO_DIR"
  if [ -n "${APPIMAGE:-}" ]; then
    EXEC_CMD="$APPIMAGE"
  fi
  mkdir -p "$USER_HOME/.config/autostart"
  cat > "$USER_HOME/.config/autostart/nearcade.desktop" <<AUTOSTART_EOF
[Desktop Entry]
Type=Application
Name=Nearcade
Comment=Nearcade Host & Virtual Display Companion
Exec=$EXEC_CMD
Path=$REPO_DIR
Terminal=false
X-GNOME-Autostart-enabled=true
AUTOSTART_EOF
  chown "$TARGET_USER:$TARGET_USER" "$USER_HOME/.config/autostart/nearcade.desktop" || true
fi

echo "Done! Verify with: getcap $BIN_PATH && adb devices -l"
