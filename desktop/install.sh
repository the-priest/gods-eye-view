#!/usr/bin/env bash
#
# Install the God's Eye View desktop app for the current user.
#
#   ./desktop/install.sh            install / refresh
#   ./desktop/install.sh --uninstall  remove what the installer placed
#
# What it places (all under $HOME, nothing system-wide):
#   ~/.local/bin/gods-eye-view                     launcher (starts the app)
#   ~/.local/share/applications/com.thepriest.gods-eye-view.desktop
#   ~/.local/share/icons/hicolor/{size}x{size}/apps/com.thepriest.gods-eye-view.png
#   ~/Desktop/God's Eye View.desktop               desktop icon
#   ~/.config/autostart/com.thepriest.gods-eye-view.desktop  (opt-in: --autostart)
#
# The app itself lives where this repository is checked out (or in
# ~/.local/share/gods-eye-view-desktop when `install.sh --copy` is used).
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
APP_ID="com.thepriest.gods-eye-view"
APP_NAME="God's Eye View"
APP_DIR="$HOME/.local/share/gods-eye-view-desktop"

DESKTOP_DIR="$HOME/.local/share/applications"
ICON_ROOT="$HOME/.local/share/icons/hicolor"
BIN_DIR="$HOME/.local/bin"
AUTOSTART_DIR="$HOME/.config/autostart"
DESKTOP_SCREEN_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"

UNINSTALL=0
AUTOSTART=0
COPY=0
for arg in "$@"; do
  case "$arg" in
    --uninstall) UNINSTALL=1 ;;
    --autostart) AUTOSTART=1 ;;
    --copy) COPY=1 ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '  %s\n' "$*"; }

if [[ $UNINSTALL -eq 1 ]]; then
  echo "Removing $APP_NAME desktop entries…"
  rm -f "$DESKTOP_DIR/$APP_ID.desktop" \
        "$AUTOSTART_DIR/$APP_ID.desktop" \
        "$BIN_DIR/gods-eye-view" \
        "$DESKTOP_SCREEN_DIR/$APP_NAME.desktop"
  for s in 512 256 128 64 48 32; do
    rm -f "$ICON_ROOT/${s}x${s}/apps/$APP_ID.png"
  done
  rm -rf "$APP_DIR"
  command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -f -q "$HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true
  command -v kbuildsycoca6 >/dev/null && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
  echo "  done (your project checkout is untouched)"
  exit 0
fi

if [[ $COPY -eq 1 ]]; then
  echo "Copying the app to $APP_DIR…"
  rm -rf "$APP_DIR"
  mkdir -p "$APP_DIR"
  for item in desktop dist build server src public node_modules package.json package-lock.json index.html vite.config.js; do
    [[ -e "$REPO/$item" ]] && cp -a "$REPO/$item" "$APP_DIR/$item"
  done
  APP_SOURCE="$APP_DIR"
else
  APP_SOURCE="$REPO"
fi

echo "Installing $APP_NAME desktop entry…"
mkdir -p "$BIN_DIR" "$DESKTOP_DIR" "$AUTOSTART_DIR" "$DESKTOP_SCREEN_DIR"
for s in 512 256 128 64 48 32; do
  mkdir -p "$ICON_ROOT/${s}x${s}/apps"
  cp -f "$HERE/icons/gods-eye-view-$s.png" "$ICON_ROOT/${s}x${s}/apps/$APP_ID.png"
done

# Launcher: thin wrapper so the Exec line stays simple and the path can be
# changed in one place.
cat > "$BIN_DIR/gods-eye-view" <<LAUNCHER
#!/usr/bin/env bash
# God's Eye View desktop launcher (written by desktop/install.sh)
exec python3 "$APP_SOURCE/desktop/shell.py" "\$@"
LAUNCHER
chmod 755 "$BIN_DIR/gods-eye-view"

# The .desktop file. StartupWMClass matches shell.py's app id so the dock
# groups the window with this icon.
cat > "$DESKTOP_DIR/$APP_ID.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Version=1.0
Name=$APP_NAME
Name[en]=$APP_NAME
Comment=Live 3D intelligence console for planet Earth — Recon
Exec=$BIN_DIR/gods-eye-view
TryExec=$BIN_DIR/gods-eye-view
Icon=$APP_ID
Terminal=false
Categories=Science;Geoscience;
StartupNotify=true
StartupWMClass=gods-eye-view
SingleMainWindow=true
Keywords=globe;map;flights;satellites;earthquakes;osint;intelligence;
DESKTOP
chmod 644 "$DESKTOP_DIR/$APP_ID.desktop"

cp -f "$DESKTOP_DIR/$APP_ID.desktop" "$DESKTOP_SCREEN_DIR/$APP_NAME.desktop"
chmod 755 "$DESKTOP_SCREEN_DIR/$APP_NAME.desktop" 2>/dev/null || true
# KDE: mark the desktop file trusted so it can be launched by click.
if command -v gio >/dev/null; then
  gio set "$DESKTOP_SCREEN_DIR/$APP_NAME.desktop" metadata::trusted true 2>/dev/null || true
fi

if [[ $AUTOSTART -eq 1 ]]; then
  cp -f "$DESKTOP_DIR/$APP_ID.desktop" "$AUTOSTART_DIR/$APP_ID.desktop"
  say "autostart entry added"
fi

command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -f -q "$HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true
# KDE menus: refresh now instead of waiting for the watcher.
command -v kbuildsycoca6 >/dev/null && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true

say "launcher:  $BIN_DIR/gods-eye-view"
say "desktop:   $DESKTOP_DIR/$APP_ID.desktop"
say "icon:      $ICON_ROOT/256x256/apps/$APP_ID.png"
say "shortcut:  $DESKTOP_SCREEN_DIR/$APP_NAME.desktop"
say ""
echo "Start it from your app launcher, the desktop icon, or: gods-eye-view"
