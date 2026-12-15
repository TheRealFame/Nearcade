: << 'BATCH_SECTION'
@echo off
setlocal EnableExtensions
goto :WINDOWS_ENTRY
BATCH_SECTION

# ==============================================================================
# Nearcade One-Command Interactive Polyglot Installer (Linux / macOS / Windows)
#   Linux / macOS:
#     curl -fsSL https://raw.githubusercontent.com/TheRealFame/Nearcade/main/nearcade-installer.sh | bash
#   Windows (cmd / PowerShell):
#     curl.exe -fsSL https://raw.githubusercontent.com/TheRealFame/Nearcade/main/nearcade-installer.sh -o %TEMP%\nearcade-installer.cmd && %TEMP%\nearcade-installer.cmd
# ==============================================================================

if [ -z "${BASH_VERSION:-}" ]; then
  if [ -f "$0" ]; then
    exec bash "$0" "$@"
  fi
  echo "Please run this installer with bash (e.g. curl -fsSL <url> | bash)."
  exit 1
fi

set -uo pipefail

REPO="TheRealFame/Nearcade"
API_LATEST="https://api.github.com/repos/${REPO}/releases/latest"
API_LINUX_EXTRAS="https://api.github.com/repos/${REPO}/releases/tags/linux-packages"
RAW_BASE="https://raw.githubusercontent.com/${REPO}/main"

# ── Terminal Formatting ───────────────────────────────────────────────────────
if command -v tput >/dev/null 2>&1 && [ -t 1 ]; then
  BOLD="$(tput bold)"; DIM="$(tput dim)"; RESET="$(tput sgr0)"
  GREEN="$(tput setaf 2)"; YELLOW="$(tput setaf 3)"; RED="$(tput setaf 1)"; CYAN="$(tput setaf 6)"
else
  BOLD=''; DIM=''; RESET=''; GREEN=''; YELLOW=''; RED=''; CYAN=''
fi

ok()   { echo -e "${GREEN}✓${RESET} $*"; }
warn() { echo -e "${YELLOW}!${RESET} $*"; }
fail() { echo -e "${RED}✗${RESET} $*"; }
info() { echo -e "${CYAN}•${RESET} $*"; }

prompt_read() {
  local __var="$1"
  local __prompt="$2"
  local __default="${3:-}"
  local __reply=""
  printf "%s" "$__prompt"
  if [ -r /dev/tty ]; then
    IFS= read -r __reply </dev/tty || __reply=""
  else
    IFS= read -r __reply || __reply=""
  fi
  if [ -z "$__reply" ] && [ -n "$__default" ]; then
    __reply="$__default"
  fi
  printf -v "$__var" '%s' "$__reply"
}

run_privileged() {
  local reason="$1"
  shift
  if [ "${EUID:-$(id -u)}" -eq 0 ]; then
    "$@"
    return $?
  fi
  echo ""
  warn "Privileged operation required: ${reason}"
  info "Command: sudo $*"
  local ans=""
  prompt_read ans "  Continue with sudo? [Y/n]: " "y"
  case "$ans" in
    [Yy]*) sudo "$@" ;;
    *) warn "Skipped privileged step: $reason"; return 1 ;;
  esac
}

# ── Release Asset Lookup Helpers ──────────────────────────────────────────────
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nearcade-installer.XXXXXX")"
cleanup_tmp() { rm -rf "$TMP_DIR"; }
trap cleanup_tmp EXIT

fetch_json() {
  local url="$1"
  curl -fsSL -H "Accept: application/vnd.github+json" "$url" 2>/dev/null || true
}

find_asset_url() {
  local json="$1"
  local pattern="$2"
  printf '%s\n' "$json" \
    | grep -Eo '"browser_download_url":[[:space:]]*"[^"]+"' \
    | sed -E 's/^"browser_download_url":[[:space:]]*"([^"]+)"/\1/' \
    | grep -E "$pattern" \
    | head -n 1 || true
}

download_file() {
  local url="$1"
  local dest="$2"
  info "Downloading $(basename "$dest")..."
  curl -fL --progress-bar "$url" -o "$dest"
}

# ── System Detection ──────────────────────────────────────────────────────────
OS_NAME="$(uname -s)"
ARCH="$(uname -m)"

DISTRO_ID="unknown"
DISTRO_LIKE=""
DISTRO_PRETTY="Linux"
PKG_FAMILY="unknown"
IS_IMMUTABLE=0
IS_STEAMOS=0
DE_NAME="${XDG_CURRENT_DESKTOP:-${DESKTOP_SESSION:-unknown}}"

detect_linux_env() {
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    DISTRO_ID="${ID:-unknown}"
    DISTRO_LIKE="${ID_LIKE:-}"
    DISTRO_PRETTY="${PRETTY_NAME:-$DISTRO_ID}"
  fi

  if echo "$DISTRO_ID $DISTRO_LIKE" | grep -qi "steamos"; then
    IS_STEAMOS=1
  fi
  if command -v rpm-ostree >/dev/null 2>&1 || [ "$IS_STEAMOS" -eq 1 ]; then
    IS_IMMUTABLE=1
  fi

  if command -v apt-get >/dev/null 2>&1 || echo "$DISTRO_ID $DISTRO_LIKE" | grep -qiE "debian|ubuntu|pop|mint"; then
    PKG_FAMILY="deb"
  elif command -v dnf >/dev/null 2>&1 || command -v zypper >/dev/null 2>&1 || command -v rpm-ostree >/dev/null 2>&1 || echo "$DISTRO_ID $DISTRO_LIKE" | grep -qiE "fedora|rhel|centos|nobara|bazzite|opensuse|suse"; then
    PKG_FAMILY="rpm"
  elif command -v pacman >/dev/null 2>&1 || echo "$DISTRO_ID $DISTRO_LIKE" | grep -qiE "arch|manjaro|cachyos|endeavouros|steamos"; then
    PKG_FAMILY="pacman"
  elif command -v xbps-install >/dev/null 2>&1; then
    PKG_FAMILY="xbps"
  fi
}

# ── Linux Dependency & System Configuration ───────────────────────────────────
check_linux_deps() {
  local missing=0
  command -v pipewire >/dev/null 2>&1 || missing=1
  command -v pactl >/dev/null 2>&1 || missing=1
  command -v python3 >/dev/null 2>&1 || missing=1
  python3 -c "import pyaudio" >/dev/null 2>&1 || missing=1
  return $missing
}

install_linux_deps() {
  if check_linux_deps && python3 -c "import uinput" >/dev/null 2>&1; then
    ok "All base audio and Python dependencies are already installed."
    return 0
  fi

  info "Nearcade uses PipeWire/PulseAudio for virtual audio isolation and Python (pyaudio + uinput) for controller/audio sidecars."
  case "$PKG_FAMILY" in
    deb)
      run_privileged "Install PipeWire, PulseAudio utilities, Python3, PortAudio, and PyAudio via apt-get" \
        bash -c "apt-get update && apt-get install -y pipewire pipewire-pulse pulseaudio-utils python3 python3-pip portaudio19-dev python3-pyaudio" || return 1
      ;;
    rpm)
      if command -v rpm-ostree >/dev/null 2>&1; then
        run_privileged "Layer PipeWire/Python dependencies via rpm-ostree (reboot required to apply)" \
          rpm-ostree install -y pipewire pipewire-pulseaudio pulseaudio-utils python3 python3-pip portaudio-devel python3-pyaudio || true
      elif command -v zypper >/dev/null 2>&1; then
        run_privileged "Install PipeWire/Python dependencies via zypper" \
          zypper install -y pipewire pipewire-pulseaudio pulseaudio-utils python3 python3-pip portaudio-devel python3-PyAudio || return 1
      else
        run_privileged "Install PipeWire/Python dependencies via dnf" \
          dnf install -y pipewire pipewire-pulseaudio pulseaudio-utils python3 python3-pip portaudio-devel python3-pyaudio || return 1
      fi
      ;;
    pacman)
      if [ "$IS_STEAMOS" -eq 1 ]; then
        run_privileged "Temporarily unlock SteamOS rootfs, install PipeWire/Python deps, and re-lock rootfs" \
          bash -c "steamos-readonly disable || true; pacman -Sy --noconfirm --needed pipewire pipewire-pulse wireplumber python python-pip portaudio python-pyaudio; steamos-readonly enable || true" || return 1
      else
        run_privileged "Install PipeWire, WirePlumber, and Python deps via pacman" \
          pacman -Sy --noconfirm --needed pipewire pipewire-pulse wireplumber python python-pip portaudio python-pyaudio || return 1
      fi
      ;;
    xbps)
      run_privileged "Install PipeWire and Python deps via xbps-install" \
        xbps-install -Sy pipewire wireplumber pipewire-pulse python3 python3-pip portaudio-devel python3-pyaudio || return 1
      ;;
    *)
      warn "Unknown package manager. Please ensure pipewire, pactl, python3, pyaudio, and python-uinput are installed."
      ;;
  esac

  if command -v python3 >/dev/null 2>&1 && ! python3 -c "import uinput" >/dev/null 2>&1; then
    info "Installing python-uinput in user site-packages..."
    python3 -m pip install --user --quiet python-uinput 2>/dev/null \
      || python3 -m pip install --user --break-system-packages --quiet python-uinput 2>/dev/null \
      || warn "Could not install python-uinput via pip (native Rust/C sidecar will still work if bundled)."
  fi
}

configure_linux_uinput_udev() {
  local rule_file="/etc/udev/rules.d/99-nearcade-input.rules"
  local tmp_rule="${TMP_DIR}/99-nearcade-input.rules"

  cat > "$tmp_rule" << 'RULES'
# Nearcade — virtual controller udev rules
KERNEL=="uinput", MODE="0666", GROUP="input", OPTIONS+="static_node=uinput"

# Xbox 360 / One / Series Virtual Pads
SUBSYSTEM=="input", ATTRS{idVendor}=="045e", ATTRS{idProduct}=="028e", TAG+="uaccess"
SUBSYSTEM=="input", ATTRS{idVendor}=="045e", ATTRS{idProduct}=="02ea", TAG+="uaccess"
SUBSYSTEM=="input", ATTRS{idVendor}=="045e", ATTRS{idProduct}=="0b12", TAG+="uaccess"
# PS4 DualShock 4 / PS5 DualSense Virtual Pads
SUBSYSTEM=="input", ATTRS{idVendor}=="054c", ATTRS{idProduct}=="09cc", TAG+="uaccess"
SUBSYSTEM=="input", ATTRS{idVendor}=="054c", ATTRS{idProduct}=="0ce6", TAG+="uaccess"
# Force joystick identity so desktop environments don't treat virtual pads as mice
SUBSYSTEM=="input", ATTRS{name}=="Microsoft Xbox*", ENV{ID_INPUT_JOYSTICK}="1", ENV{ID_INPUT_MOUSE}="0", ENV{ID_INPUT_KEY}="0"
SUBSYSTEM=="input", ATTRS{name}=="Sony *Controller", ENV{ID_INPUT_JOYSTICK}="1", ENV{ID_INPUT_MOUSE}="0", ENV{ID_INPUT_KEY}="0"
RULES

  if [ -f "$rule_file" ] && cmp -s "$tmp_rule" "$rule_file"; then
    ok "udev rules already up to date ($rule_file)"
  else
    run_privileged "Write virtual controller udev rules ($rule_file) and load uinput module" \
      bash -c "install -Dm644 '$tmp_rule' '$rule_file' && echo 'uinput' > /etc/modules-load.d/uinput.conf && (modprobe uinput || [ -e /dev/uinput ]) && udevadm control --reload-rules && udevadm trigger" || return 1
    ok "udev rules installed and uinput configured."
  fi

  if [ ! -e /dev/uinput ]; then
    run_privileged "Load uinput kernel module" modprobe uinput || true
  fi
}

# ── Desktop Entry & Portable Install (Linux) ──────────────────────────────────
install_linux_portable() {
  local release_json="$1"
  local appimage_url
  appimage_url="$(find_asset_url "$release_json" 'Nearcade-Linux\.AppImage$')"
  if [ -z "$appimage_url" ]; then
    fail "Could not find Nearcade-Linux.AppImage in the latest GitHub release."
    return 1
  fi

  local bin_dir="${HOME}/.local/bin"
  local app_dir="${HOME}/.local/share/applications"
  local icon_dir="${HOME}/.local/share/icons/hicolor/256x256/apps"
  local appimage_path="${bin_dir}/Nearcade.AppImage"
  local icon_path="${icon_dir}/nearcade.png"
  local desktop_path="${app_dir}/nearcade.desktop"

  mkdir -p "$bin_dir" "$app_dir" "$icon_dir"
  download_file "$appimage_url" "${appimage_path}.tmp" || return 1
  mv -f "${appimage_path}.tmp" "$appimage_path"
  chmod +x "$appimage_path"
  ok "Installed Portable AppImage to $appimage_path"

  # Icon
  if [ -f "./assets/NearcadeLogo.png" ]; then
    cp "./assets/NearcadeLogo.png" "$icon_path"
  else
    curl -fsSL "${RAW_BASE}/assets/NearcadeLogo.png" -o "$icon_path" 2>/dev/null || true
  fi

  # Determine launch flags based on DE / userns sandbox restrictions
  local launch_args=""
  if [ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] && \
     [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = "1" ]; then
    launch_args="--no-sandbox"
  fi
  if [ "${XDG_SESSION_TYPE:-}" = "wayland" ] || echo "$DE_NAME" | grep -qiE "kde|plasma|gnome|hyprland|sway|gamescope"; then
    launch_args="${launch_args:+$launch_args }--ozone-platform-hint=auto"
  fi

  cat > "$desktop_path" << DESKTOP
[Desktop Entry]
Version=1.0
Type=Application
Name=Nearcade
GenericName=Remote Play & Couch Co-op Host
Comment=Low-latency remote play and local co-op streaming host
Exec=${appimage_path}${launch_args:+ $launch_args} %U
Icon=${icon_path}
Terminal=false
Categories=Game;Network;RemoteAccess;
StartupNotify=true
StartupWMClass=Nearcade
DESKTOP
  chmod +x "$desktop_path"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$app_dir" 2>/dev/null || true
  ok "Created desktop entry at $desktop_path (DE: ${DE_NAME})"

  if [ -d "${HOME}/Desktop" ]; then
    local desk_shortcut=""
    prompt_read desk_shortcut "Create a Desktop shortcut as well? [y/N]: " "n"
    if [[ "$desk_shortcut" =~ ^[Yy]$ ]]; then
      cp "$desktop_path" "${HOME}/Desktop/Nearcade.desktop"
      chmod +x "${HOME}/Desktop/Nearcade.desktop"
      ok "Created Desktop shortcut."
    fi
  fi

  echo ""
  local do_sys=""
  prompt_read do_sys "Install missing dependencies and configure udev/uinput controller rules now? [Y/n]: " "y"
  if [[ "$do_sys" =~ ^[Yy]$ ]]; then
    install_linux_deps || warn "Some dependencies could not be installed."
    configure_linux_uinput_udev || warn "udev/uinput setup skipped or failed."
  fi
}

install_linux_full() {
  local release_json="$1"
  local extras_json="$2"

  install_linux_deps || warn "Continuing even though some dependencies reported warnings."
  configure_linux_uinput_udev || warn "udev/uinput setup incomplete."

  if [ "$PKG_FAMILY" = "deb" ]; then
    local deb_url
    deb_url="$(find_asset_url "$release_json" 'Nearcade-Linux\.deb$')"
    if [ -z "$deb_url" ]; then
      fail "Could not find Nearcade-Linux.deb in latest release."
      return 1
    fi
    local deb_file="${TMP_DIR}/Nearcade-Linux.deb"
    download_file "$deb_url" "$deb_file" || return 1
    run_privileged "Install Nearcade-Linux.deb via apt-get" apt-get install -y "$deb_file" || return 1
    ok "Nearcade .deb installed."
    return 0
  fi

  if [ "$PKG_FAMILY" = "rpm" ]; then
    local rpm_url
    rpm_url="$(find_asset_url "$release_json" '\.rpm$')"
    [ -z "$rpm_url" ] && rpm_url="$(find_asset_url "$extras_json" '\.rpm$')"

    if [ -n "$rpm_url" ]; then
      local rpm_file="${TMP_DIR}/Nearcade-Linux.rpm"
      download_file "$rpm_url" "$rpm_file" || return 1
      if command -v rpm-ostree >/dev/null 2>&1; then
        run_privileged "Install Nearcade RPM via rpm-ostree" rpm-ostree install -y "$rpm_file" || return 1
      elif command -v zypper >/dev/null 2>&1; then
        run_privileged "Install Nearcade RPM via zypper" zypper install -y --allow-unsigned-rpm "$rpm_file" || return 1
      else
        run_privileged "Install Nearcade RPM via dnf" dnf install -y "$rpm_file" || return 1
      fi
      ok "Nearcade .rpm installed."
      return 0
    fi

    warn "No .rpm package was found in the current release yet."
    if command -v flatpak >/dev/null 2>&1; then
      local use_fp=""
      prompt_read use_fp "Install via Flatpak (io.github.therealfame.Nearcade) or fall back to Portable AppImage? [F/p]: " "f"
      if [[ "$use_fp" =~ ^[Ff]$ ]]; then
        flatpak install -y flathub io.github.therealfame.Nearcade && return 0
      fi
    fi
    info "Falling back to Portable AppImage installation..."
    install_linux_portable "$release_json"
    return $?
  fi

  if [ "$PKG_FAMILY" = "pacman" ]; then
    local pac_url
    pac_url="$(find_asset_url "$release_json" '\.pacman$')"
    [ -z "$pac_url" ] && pac_url="$(find_asset_url "$extras_json" '\.pacman$')"

    if [ -n "$pac_url" ]; then
      local pac_file="${TMP_DIR}/Nearcade-Linux.pacman"
      download_file "$pac_url" "$pac_file" || return 1
      if [ "$IS_STEAMOS" -eq 1 ]; then
        run_privileged "Install Nearcade .pacman package on SteamOS" \
          bash -c "steamos-readonly disable || true; pacman -U --noconfirm '$pac_file'; steamos-readonly enable || true" || return 1
      else
        run_privileged "Install Nearcade .pacman package" pacman -U --noconfirm "$pac_file" || return 1
      fi
      ok "Nearcade .pacman installed."
      return 0
    fi

    if command -v yay >/dev/null 2>&1; then
      local use_aur=""
      prompt_read use_aur "No .pacman asset found. Install from AUR with yay (nearcade-bin)? [Y/n]: " "y"
      if [[ "$use_aur" =~ ^[Yy]$ ]]; then
        yay -S --noconfirm nearcade-bin && return 0
      fi
    elif command -v paru >/dev/null 2>&1; then
      local use_aur=""
      prompt_read use_aur "No .pacman asset found. Install from AUR with paru (nearcade-bin)? [Y/n]: " "y"
      if [[ "$use_aur" =~ ^[Yy]$ ]]; then
        paru -S --noconfirm nearcade-bin && return 0
      fi
    fi

    info "Falling back to Portable AppImage installation..."
    install_linux_portable "$release_json"
    return $?
  fi

  info "Distro package format not matched directly; installing Portable AppImage..."
  install_linux_portable "$release_json"
}

run_repo_script() {
  local rel_path="$1"
  local desc="$2"
  local use_sudo="${3:-0}"
  echo ""
  info "Running: ${desc} (${rel_path})"

  local local_script="./${rel_path}"
  local target="$local_script"
  if [ ! -f "$local_script" ]; then
    target="${TMP_DIR}/$(basename "$rel_path")"
    curl -fsSL "${RAW_BASE}/${rel_path}" -o "$target" || { fail "Failed to download ${rel_path}"; return 1; }
    chmod +x "$target"
  fi

  if [ "$use_sudo" -eq 1 ]; then
    run_privileged "$desc" bash "$target"
  else
    bash "$target"
  fi
}

install_linux_custom() {
  local release_json="$1"
  echo ""
  echo "${BOLD}Customized Install — Choose Components${RESET}"
  echo "  1) Base Audio & Python Dependencies (PipeWire, pactl, python3, pyaudio, python-uinput)"
  echo "  2) Virtual Controller System Rules (/etc/udev/rules.d/99-nearcade-input.rules + uinput)"
  echo "  3) Portable AppImage + Desktop Entry (~/.local/bin/Nearcade.AppImage)"
  echo "  4) Run repo's bin/setup/linux_setup.sh (legacy full Linux setup script)"
  echo "  5) Run repo's bin/setup-vkms-capture.sh (virtual display VKMS capture helper)"
  echo "  6) Run repo's bin/fix_steam_input.sh (prevent Steam Input hijacking virtual pads)"
  echo "  7) Run repo's bin/setup/linux_advanced_setup.sh (experimental SteamVR driver setup)"
  echo ""
  local choices=""
  prompt_read choices "Enter space-separated numbers to run (e.g. '1 2 3'): " "1 2 3"

  for c in $choices; do
    case "$c" in
      1) install_linux_deps ;;
      2) configure_linux_uinput_udev ;;
      3) install_linux_portable "$release_json" ;;
      4) run_repo_script "bin/setup/linux_setup.sh" "Nearcade legacy Linux setup script" 1 ;;
      5) run_repo_script "bin/setup-vkms-capture.sh" "VKMS virtual display capture setup" 1 ;;
      6) run_repo_script "bin/fix_steam_input.sh" "Steam Input virtual pad fix" 0 ;;
      7) run_repo_script "bin/setup/linux_advanced_setup.sh" "Experimental SteamVR setup" 0 ;;
      *) warn "Ignoring unknown option: $c" ;;
    esac
  done
}

verify_linux_install() {
  echo ""
  echo "${BOLD}Verifying Installation...${RESET}"
  local errors=0

  if command -v nearcade >/dev/null 2>&1 || [ -x "${HOME}/.local/bin/Nearcade.AppImage" ]; then
    ok "Nearcade binary/AppImage is present."
  else
    fail "Nearcade executable not found in PATH or ~/.local/bin/Nearcade.AppImage."
    errors=1
  fi

  if [ -e /dev/uinput ]; then
    ok "/dev/uinput is available."
  else
    warn "/dev/uinput is not active (controller injection may require 'sudo modprobe uinput')."
  fi

  if [ -f /etc/udev/rules.d/99-nearcade-input.rules ]; then
    ok "udev rules present (/etc/udev/rules.d/99-nearcade-input.rules)."
  else
    warn "udev rules not installed yet (virtual controllers may require root)."
  fi

  if command -v pactl >/dev/null 2>&1 && command -v pipewire >/dev/null 2>&1; then
    ok "PipeWire & pactl are installed."
  else
    warn "PipeWire or pactl missing (virtual audio isolation may be degraded)."
  fi

  echo ""
  if [ "$errors" -eq 0 ]; then
    echo "${GREEN}${BOLD}Good to go!${RESET} Nearcade is installed and verified."
    echo "Launch it from your application menu or terminal when you're ready (not auto-launched)."
    return 0
  else
    echo "${RED}${BOLD}Installation incomplete or failed.${RESET} Review the errors above and re-run safely anytime."
    return 1
  fi
}

# ── macOS Installer ───────────────────────────────────────────────────────────
install_macos() {
  echo ""
  echo "${BOLD}Nearcade Installer — macOS (${ARCH})${RESET}"
  echo "────────────────────────────────────────────────"
  warn "macOS support is Experimental (Community-Supported): KBM passthrough works; gamepad injection is unsupported on macOS."

  local release_json dmg_url
  release_json="$(fetch_json "$API_LATEST")"
  if [ "$ARCH" = "arm64" ]; then
    dmg_url="$(find_asset_url "$release_json" 'arm64.*\.dmg$')"
  else
    dmg_url="$(find_asset_url "$release_json" '(x64|x86_64).*\.dmg$')"
  fi
  [ -z "$dmg_url" ] && dmg_url="$(find_asset_url "$release_json" '\.dmg$')"

  if [ -z "$dmg_url" ]; then
    fail "Could not find a macOS .dmg asset in the latest GitHub release."
    exit 1
  fi

  local dmg_file="${TMP_DIR}/Nearcade.dmg"
  download_file "$dmg_url" "$dmg_file" || exit 1

  local mount_dir="${TMP_DIR}/mnt"
  mkdir -p "$mount_dir"
  info "Mounting DMG..."
  hdiutil attach "$dmg_file" -mountpoint "$mount_dir" -nobrowse -quiet || { fail "Failed to mount DMG."; exit 1; }

  local app_src=""
  app_src="$(find "$mount_dir" -maxdepth 2 -name "Nearcade.app" | head -n 1 || true)"
  if [ -z "$app_src" ]; then
    hdiutil detach "$mount_dir" -quiet || true
    fail "Nearcade.app not found inside DMG."
    exit 1
  fi

  local dest_dir="/Applications"
  if [ ! -w "$dest_dir" ]; then
    dest_dir="${HOME}/Applications"
    mkdir -p "$dest_dir"
  fi
  rm -rf "${dest_dir}/Nearcade.app"
  cp -R "$app_src" "${dest_dir}/Nearcade.app"
  hdiutil detach "$mount_dir" -quiet || true
  ok "Installed Nearcade.app to ${dest_dir}/Nearcade.app"

  if command -v brew >/dev/null 2>&1 && ! command -v cloudflared >/dev/null 2>&1; then
    local inst_cf=""
    prompt_read inst_cf "Install optional Cloudflare tunnel helper (brew install cloudflared)? [y/N]: " "n"
    if [[ "$inst_cf" =~ ^[Yy]$ ]]; then
      brew install cloudflared || warn "cloudflared install failed (optional)."
    fi
  fi

  echo ""
  info "macOS Permission Note: For Keyboard/Mouse passthrough, enable Nearcade under:"
  info "  System Settings -> Privacy & Security -> Accessibility"
  echo ""
  if [ -d "${dest_dir}/Nearcade.app" ]; then
    echo "${GREEN}${BOLD}Good to go!${RESET} Open Nearcade from ${dest_dir}/Nearcade.app when you're ready."
  else
    echo "${RED}${BOLD}Failed:${RESET} Nearcade.app was not found at ${dest_dir}/Nearcade.app."
    exit 1
  fi
}

# ── Main Unix Entry ───────────────────────────────────────────────────────────
main_unix() {
  if [ "$OS_NAME" = "Darwin" ]; then
    install_macos
    exit $?
  fi

  if [ "$OS_NAME" != "Linux" ]; then
    fail "Unsupported OS: $OS_NAME"
    exit 1
  fi

  detect_linux_env

  echo ""
  echo "${BOLD}Nearcade — Interactive Installer (Linux)${RESET}"
  echo "────────────────────────────────────────────────"
  info "Distro:  ${DISTRO_PRETTY} (${PKG_FAMILY}, arch=${ARCH})"
  info "Desktop: ${DE_NAME}"
  [ "$IS_IMMUTABLE" -eq 1 ] && warn "Immutable OS detected — changes will use user paths or ostree/SteamOS-safe steps."
  echo ""

  local release_json extras_json
  release_json="$(fetch_json "$API_LATEST")"
  extras_json="$(fetch_json "$API_LINUX_EXTRAS")"
  if [ -z "$release_json" ]; then
    fail "Failed to query GitHub Releases (${API_LATEST}). Check your internet connection."
    exit 1
  fi

  echo "Select an installation mode:"
  if [ "$PKG_FAMILY" = "deb" ]; then
    echo "  1) Full Install (Recommended for ${DISTRO_ID} — installs native .deb + system setup)"
    echo "  2) Portable (AppImage + .desktop entry + icon + optional system setup)"
  else
    echo "  1) Portable (Recommended — AppImage + .desktop entry + icon + optional system setup)"
    echo "  2) Full Install (Native .rpm / .pacman / Flatpak / AUR + system setup)"
  fi
  echo "  3) Customized Install (Choose individual dependencies, udev/uinput, and repo setup scripts)"
  echo "  q) Quit"
  echo ""

  local mode=""
  prompt_read mode "Choose [1/2/3/q]: " "1"
  case "$mode" in
    1)
      if [ "$PKG_FAMILY" = "deb" ]; then
        install_linux_full "$release_json" "$extras_json"
      else
        install_linux_portable "$release_json"
      fi
      ;;
    2)
      if [ "$PKG_FAMILY" = "deb" ]; then
        install_linux_portable "$release_json"
      else
        install_linux_full "$release_json" "$extras_json"
      fi
      ;;
    3)
      install_linux_custom "$release_json"
      ;;
    [Qq]*)
      echo "Aborted."
      exit 0
      ;;
    *)
      fail "Invalid selection: $mode"
      exit 1
      ;;
  esac

  verify_linux_install
}

main_unix
exit $?

: << 'WINDOWS_POLYGLOT_EOF'
:WINDOWS_ENTRY
set "PS_SCRIPT=%TEMP%\nearcade-installer-%RANDOM%.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-Content -Raw -LiteralPath '%~f0'; $m = '# === NEARCADE_POWERSHELL_START ==='; $e = '# === NEARCADE_POWERSHELL_END ==='; $i = $c.IndexOf($m); $j = $c.IndexOf($e); if ($i -lt 0 -or $j -le $i) { exit 1 }; Set-Content -LiteralPath '%PS_SCRIPT%' -Value $c.Substring($i, $j - $i) -Encoding UTF8"
if errorlevel 1 (
  echo Failed to initialize PowerShell installer payload.
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%"
set "RC=%ERRORLEVEL%"
del /q "%PS_SCRIPT%" >nul 2>&1
exit /b %RC%

# === NEARCADE_POWERSHELL_START ===
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = 'TheRealFame/Nearcade'
$ApiLatest = "https://api.github.com/repos/$Repo/releases/latest"

Write-Host ''
Write-Host 'Nearcade - Interactive Installer (Windows)' -ForegroundColor Cyan
Write-Host '------------------------------------------------'
Write-Host "Architecture : $($env:PROCESSOR_ARCHITECTURE)"
Write-Host 'Note         : Windows support is Experimental (Community-Supported).' -ForegroundColor Yellow
Write-Host ''

try {
    $release = Invoke-RestMethod -Uri $ApiLatest -Headers @{ 'User-Agent' = 'Nearcade-Installer' }
} catch {
    Write-Host "[x] Failed to query GitHub releases: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

$portableAsset = $release.assets | Where-Object { $_.name -match 'Portable\.exe$' } | Select-Object -First 1
$nsisAsset     = $release.assets | Where-Object { $_.name -match 'Setup.*\.exe$' } | Select-Object -First 1

Write-Host 'Select an installation mode:'
Write-Host '  1) Portable (Default - recommended for Windows handhelds like ROG Ally / Legion Go)' -ForegroundColor Green
Write-Host '  2) Full Install (Experimental - NSIS installer / System install)' -ForegroundColor Yellow
Write-Host '  q) Quit'
Write-Host ''

$choice = Read-Host 'Choose [1/2/q] (default: 1)'
if ([string]::IsNullOrWhiteSpace($choice)) { $choice = '1' }
if ($choice -match '^[Qq]$') { Write-Host 'Aborted.'; exit 0 }

$installedExe = $null

if ($choice -eq '1') {
    if (-not $portableAsset) {
        Write-Host '[x] Could not find Portable .exe in latest release.' -ForegroundColor Red
        exit 1
    }
    $targetDir = Join-Path $env:LOCALAPPDATA 'Nearcade'
    New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
    $installedExe = Join-Path $targetDir 'Nearcade-Portable.exe'
    Write-Host "• Downloading $($portableAsset.name) to $installedExe..."
    Invoke-WebRequest -Uri $portableAsset.browser_download_url -OutFile $installedExe

    $mkShortcut = Read-Host 'Create Desktop & Start Menu shortcuts? [Y/n] (default: Y)'
    if ([string]::IsNullOrWhiteSpace($mkShortcut) -or $mkShortcut -match '^[Yy]$') {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($dir in @(
            [Environment]::GetFolderPath('Desktop'),
            (Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs')
        )) {
            $sc = $shell.CreateShortcut((Join-Path $dir 'Nearcade.lnk'))
            $sc.TargetPath = $installedExe
            $sc.WorkingDirectory = $targetDir
            $sc.Description = 'Nearcade - Remote Play & Couch Co-op Host'
            $sc.Save()
        }
        Write-Host '[ok] Shortcuts created.' -ForegroundColor Green
    }
} elseif ($choice -eq '2') {
    if (-not $nsisAsset) {
        Write-Host '[x] Could not find Setup .exe in latest release.' -ForegroundColor Red
        exit 1
    }
    $setupExe = Join-Path $env:TEMP $nsisAsset.name
    Write-Host "• Downloading $($nsisAsset.name)..."
    Invoke-WebRequest -Uri $nsisAsset.browser_download_url -OutFile $setupExe
    Write-Host '• Running Nearcade Setup (experimental full install)...'
    $proc = Start-Process -FilePath $setupExe -Wait -PassThru
    if ($proc.ExitCode -ne 0) {
        Write-Host "[x] Setup exited with code $($proc.ExitCode)." -ForegroundColor Red
        exit 1
    }
    $installedExe = Join-Path $env:LOCALAPPDATA 'Programs\Nearcade\Nearcade.exe'
} else {
    Write-Host "[x] Invalid choice: $choice" -ForegroundColor Red
    exit 1
}

# Check ViGEmBus driver for virtual gamepads
$vigemSys = 'C:\Windows\System32\drivers\ViGEmBus.sys'
if (-not (Test-Path $vigemSys)) {
    Write-Host ''
    Write-Host '! ViGEmBus driver not detected (required for virtual Xbox/DualShock controllers).' -ForegroundColor Yellow
    $instVigem = Read-Host 'Download & run official ViGEmBus installer now (requires UAC admin prompt)? [Y/n] (default: Y)'
    if ([string]::IsNullOrWhiteSpace($instVigem) -or $instVigem -match '^[Yy]$') {
        $vigemUrl = "https://github.com/$Repo/raw/main/bin/setup/ViGEmBus_Setup.exe"
        $vigemTmp = Join-Path $env:TEMP 'ViGEmBus_Setup.exe'
        Invoke-WebRequest -Uri $vigemUrl -OutFile $vigemTmp
        $vproc = Start-Process -FilePath $vigemTmp -Verb RunAs -Wait -PassThru
        if ($vproc.ExitCode -eq 0) {
            Write-Host '[ok] ViGEmBus installed.' -ForegroundColor Green
        } else {
            Write-Host "! ViGEmBus installer exited with code $($vproc.ExitCode)." -ForegroundColor Yellow
        }
    }
} else {
    Write-Host '[ok] ViGEmBus driver already installed.' -ForegroundColor Green
}

Write-Host ''
Write-Host 'Verifying Installation...' -ForegroundColor Cyan
$okExe = ($installedExe -and (Test-Path $installedExe)) -or (Test-Path (Join-Path ${env:ProgramFiles} 'Nearcade\Nearcade.exe'))
if ($okExe) {
    Write-Host 'Good to go! Nearcade is installed and ready to launch manually (not auto-launched).' -ForegroundColor Green
    exit 0
} else {
    Write-Host 'Verification failed: Nearcade executable was not found at expected location.' -ForegroundColor Red
    exit 1
}
# === NEARCADE_POWERSHELL_END ===
WINDOWS_POLYGLOT_EOF
