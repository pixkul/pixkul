#!/usr/bin/env bash
# PixKul uninstaller for Linux. The installer copies it into the install folder:
#     <install folder>/uninstall.sh
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$DIR/manage.py" ] || [ ! -f "$DIR/.pixkul_install" ]; then
  printf 'This uninstall.sh is not inside a PixKul install folder, so nothing was removed.\n' >&2
  exit 1
fi

printf 'Remove PixKul from %s?\n' "$DIR"
read -r -p "Type 'yes' to continue: " REPLY || true
[ "$REPLY" = "yes" ] || { printf 'Nothing was removed.\n'; exit 0; }

# The library (data/) is kept unless the user types DELETE.
KEEP_DATA=1
if [ -d "$DIR/data" ]; then
  printf '\nYour library (photos, videos and the database) is in %s/data.\n' "$DIR"
  printf 'It is KEPT unless you type DELETE. A later install into the same folder picks it up again.\n'
  read -r -p "Type DELETE to remove your library too, or press Enter to keep it: " REPLY || true
  [ "$REPLY" = "DELETE" ] && KEEP_DATA=0
fi

# Stop the background service, if the installer created one.
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/pixkul.service"
if [ -f "$UNIT" ] && grep -q "WorkingDirectory=$DIR\$" "$UNIT"; then
  systemctl --user disable --now pixkul.service >/dev/null 2>&1 || true
  rm -f "$UNIT"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi
# The applications-menu entry, if it points to this install.
DESKTOP="${XDG_DATA_HOME:-$HOME/.local/share}/applications/pixkul.desktop"
if [ -f "$DESKTOP" ] && grep -q "$DIR/run_server.sh" "$DESKTOP"; then rm -f "$DESKTOP"; fi

# Remove everything in the install folder except data/ when it is kept.
cd "$DIR"
shopt -s dotglob nullglob
for item in "$DIR"/*; do
  [ "$KEEP_DATA" -eq 1 ] && [ "$(basename "$item")" = "data" ] && continue
  rm -rf "$item"
done
shopt -u dotglob nullglob

if [ "$KEEP_DATA" -eq 1 ] && [ -d "$DIR/data" ]; then
  printf '\nPixKul was removed. Your library is still in %s/data.\n' "$DIR"
else
  cd / && rmdir "$DIR" 2>/dev/null || true
  printf '\nPixKul and its library were removed.\n'
fi
