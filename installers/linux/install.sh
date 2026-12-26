#!/usr/bin/env bash
# PixKul installer for Linux. Run it from the extracted download folder:
#     ./install.sh
# Nothing in your photo library is sent anywhere; everything is set up on this machine.
set -euo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$KIT_DIR/PixKul_src"

say()  { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die()  { printf '\nPixKul was not installed: %s\n' "$*" >&2; exit 1; }
ask()  { # ask "question" default -> answer in REPLY
  local q="$1" d="${2:-}"
  if [ -n "$d" ]; then read -r -p "$q [$d]: " REPLY || true; REPLY="${REPLY:-$d}"
  else read -r -p "$q: " REPLY || true; fi
}
yes_no() { # yes_no "question" Y|N -> 0 for yes
  local q="$1" d="$2" hint="[y/N]"; [ "$d" = "Y" ] && hint="[Y/n]"
  read -r -p "$q $hint " REPLY || true
  REPLY="${REPLY:-$d}"
  case "$REPLY" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

[ "$(uname -s)" = "Linux" ] || die "this installer is for Linux. Use the Mac or Windows download instead."
[ "$(id -u)" -ne 0 ] || die "please run it as your normal user, not as root (it asks for your password only to install system packages)."
[ -d "$SRC_DIR" ] || die "the PixKul_src folder is missing next to install.sh. Download the Linux file from pixkul.com again and extract all of it."
[ -f "$SRC_DIR/LICENSE" ] || die "the license file (PixKul_src/LICENSE) is missing. Download the Linux file from pixkul.com again."
VERSION="$(head -n 1 "$SRC_DIR/VERSION" 2>/dev/null || echo "?")"

say "Welcome to PixKul $VERSION"
say "A fully local, privacy-first photo and video manager. This installer sets everything up on this"
say "computer: no cloud, no account, nothing leaves your computer."

# ---------- License ----------
step "License"
say "PixKul is free software, licensed under the GNU Affero General Public License, version 3 (AGPL-3.0)."
say "It comes with NO WARRANTY, to the extent permitted by law. The full text is in PixKul_src/LICENSE."
while true; do
  ask "Type 'agree' to accept it, 'read' to read it, or 'no' to stop" "read"
  case "$REPLY" in
    agree|Agree|AGREE) break ;;
    read|Read|READ) ${PAGER:-less} "$SRC_DIR/LICENSE" || cat "$SRC_DIR/LICENSE" ;;
    *) say "PixKul was not installed."; exit 0 ;;
  esac
done

# ---------- Install folder and port ----------
step "Install folder"
ask "Where should PixKul be installed?" "$HOME/PixKul"
INSTALL_DIR="${REPLY/#\~/$HOME}"
case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
[ "$INSTALL_DIR" != "/" ] && [ "$INSTALL_DIR" != "$HOME" ] || die "choose a folder of its own, such as $HOME/PixKul."
if [ -s "$INSTALL_DIR/data/db/repository.db" ]; then
  say "An existing PixKul library was found in this folder. Installing here updates PixKul itself;"
  say "your photos, videos and database are never modified, moved or deleted."
fi

step "Port"
say "PixKul will be reachable at http://localhost:<port>. Only change the default if something else"
say "on this computer already uses port 8000."
ask "Port" "8000"
PORT="$REPLY"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
  say "That is not a usable port number (1024 to 65535) -- using 8000."
  PORT=8000
fi

# ---------- System packages ----------
step "Checking what PixKul needs (Python 3, Node.js, ExifTool, FFmpeg, a C++ compiler)"
PM=""
for c in apt-get dnf pacman zypper; do command -v "$c" >/dev/null 2>&1 && { PM="$c"; break; }; done

# Pick a Python that numpy < 2 has ready-made packages for (3.9 to 3.12).
pick_python() {
  local c v
  for c in python3.12 python3.11 python3.10 python3 python3.9; do
    command -v "$c" >/dev/null 2>&1 || continue
    v="$("$c" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)" || continue
    case "$v" in 3.9|3.10|3.11|3.12) PY="$(command -v "$c")"; PY_VER="$v"; return 0 ;; esac
  done
  return 1
}
python_ok() { pick_python && "$PY" -c 'import venv, ensurepip' >/dev/null 2>&1 && \
  [ -n "$("$PY" -c 'import sysconfig; print(sysconfig.get_paths()["include"])' 2>/dev/null)" ] && \
  [ -f "$("$PY" -c 'import sysconfig; print(sysconfig.get_paths()["include"])')/Python.h" ]; }
node_ok() { command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 && \
  [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; }

MISSING=""
python_ok || MISSING="$MISSING python"
node_ok || MISSING="$MISSING node"
command -v exiftool >/dev/null 2>&1 || MISSING="$MISSING exiftool"
command -v ffmpeg >/dev/null 2>&1 || MISSING="$MISSING ffmpeg"
{ command -v g++ >/dev/null 2>&1 || command -v c++ >/dev/null 2>&1; } || MISSING="$MISSING compiler"

pkgs_for() { # the package names for this package manager
  case "$PM" in
    apt-get) echo "python3 python3-venv python3-dev python3-pip build-essential nodejs npm libimage-exiftool-perl ffmpeg" ;;
    dnf)     echo "python3 python3-devel gcc gcc-c++ nodejs npm perl-Image-ExifTool ffmpeg-free" ;;
    pacman)  echo "python nodejs npm perl-image-exiftool ffmpeg base-devel" ;;
    zypper)  echo "python3 python3-devel gcc gcc-c++ nodejs npm exiftool ffmpeg" ;;
  esac
}

if [ -n "$MISSING" ]; then
  say "Missing or too old:$MISSING"
  if [ -n "$PM" ]; then
    PKGS="$(pkgs_for)"
    say "They can be installed now with: sudo $PM install $PKGS"
    if yes_no "Install them now? (asks for your password)" Y; then
      case "$PM" in
        apt-get) sudo apt-get update && sudo apt-get install -y $PKGS ;;
        dnf)     sudo dnf install -y $PKGS ;;
        pacman)  sudo pacman -S --needed --noconfirm $PKGS ;;
        zypper)  sudo zypper --non-interactive install $PKGS ;;
      esac || die "the system packages could not be installed. Install them yourself (see above), then run ./install.sh again."
    else
      die "install the packages above yourself, then run ./install.sh again."
    fi
  else
    die "no supported package manager (apt, dnf, pacman, zypper) was found. Install Python 3.9 to 3.12 with venv and headers, Node.js 18 or newer with npm, ExifTool, FFmpeg and a C++ compiler, then run ./install.sh again."
  fi
fi

if ! python_ok; then
  die "PixKul needs Python 3.9 to 3.12 with venv and its development headers (the image libraries it uses have no ready-made packages for newer Python yet). Install one, for example python3.12 and python3.12-devel / python3.12-dev / python3.12-venv, then run ./install.sh again."
fi
node_ok || die "PixKul needs Node.js 18 or newer with npm (found: $(node -v 2>/dev/null || echo none)). Install a current Node.js from https://nodejs.org or your distribution, then run ./install.sh again."
command -v exiftool >/dev/null 2>&1 || die "ExifTool is still missing. Install it, then run ./install.sh again."
command -v ffmpeg >/dev/null 2>&1 || die "FFmpeg is still missing. On Fedora it may need the RPM Fusion repository. Install it, then run ./install.sh again."
say "Using Python $PY_VER ($PY), Node.js $(node -v)."

# ---------- Copy the program ----------
step "Copying PixKul to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
shopt -s dotglob nullglob
for item in "$SRC_DIR"/*; do
  name="$(basename "$item")"
  [ "$name" = "data" ] && continue
  rm -rf "${INSTALL_DIR:?}/$name"
  cp -a "$item" "$INSTALL_DIR/"
done
shopt -u dotglob nullglob
# data/: only what is not there yet, so an existing library is never overwritten.
# (A file-by-file copy: "cp -n" reports skipped files as an error on some systems.)
if [ -d "$SRC_DIR/data" ]; then
  ( cd "$SRC_DIR" && find data -type d | while IFS= read -r d; do mkdir -p "$INSTALL_DIR/$d"; done
    find data -type f | while IFS= read -r f; do [ -e "$INSTALL_DIR/$f" ] || cp -p "$f" "$INSTALL_DIR/$f"; done )
fi
mkdir -p "$INSTALL_DIR/data/input" "$INSTALL_DIR/data/db" "$INSTALL_DIR/data/repository"
cp "$KIT_DIR/uninstall.sh" "$INSTALL_DIR/uninstall.sh"; chmod +x "$INSTALL_DIR/uninstall.sh"
cp "$KIT_DIR/pixkul.png" "$INSTALL_DIR/pixkul.png"

# ---------- Python and the web interface ----------
step "Setting up PixKul (the slowest part: several minutes)"
cd "$INSTALL_DIR"
rm -rf venv
"$PY" -m venv venv || die "the Python environment could not be created."
./venv/bin/python -m pip install --upgrade pip || die "pip could not be updated."
./venv/bin/python -m pip install -r requirements.txt || die "the Python packages could not be installed (see the messages above)."
cd "$INSTALL_DIR/frontend"
npm install || die "npm install failed (see the messages above)."
npm install react-window@1.8.10 --legacy-peer-deps || die "npm could not install react-window."
npm run build || die "the web interface could not be built (see the messages above)."
cd "$INSTALL_DIR"

# ---------- Start script and launcher ----------
step "Creating the start script and the applications-menu entry"
cat > "$INSTALL_DIR/run_server.sh" <<EOF
#!/usr/bin/env bash
# Starts PixKul on port $PORT and opens it in the browser. Close this window (or press Ctrl+C) to stop it.
cd "$INSTALL_DIR"
export PIXKUL_PORT=$PORT
( sleep 4 && xdg-open "http://localhost:$PORT" >/dev/null 2>&1 ) &
exec ./venv/bin/python manage.py serve
EOF
chmod +x "$INSTALL_DIR/run_server.sh"

APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$APPS"
cat > "$APPS/pixkul.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=PixKul
Comment=Your photos and videos, on your own computer
Exec="$INSTALL_DIR/run_server.sh"
Icon=$INSTALL_DIR/pixkul.png
Terminal=true
Categories=Graphics;Photography;
EOF
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS" >/dev/null 2>&1 || true

# ---------- Optional: start at login ----------
SERVICE="no"
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  if yes_no "Start PixKul automatically in the background when you log in? (useful for the phone app)" N; then
    UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$UNIT_DIR"
    cat > "$UNIT_DIR/pixkul.service" <<EOF
[Unit]
Description=PixKul photo and video manager

[Service]
WorkingDirectory=$INSTALL_DIR
Environment=PIXKUL_PORT=$PORT
ExecStart=$INSTALL_DIR/venv/bin/python manage.py serve
Restart=on-failure

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload && systemctl --user enable --now pixkul.service && SERVICE="yes" || \
      say "The background service could not be started; use the PixKul launcher instead."
  fi
fi

cat > "$INSTALL_DIR/.pixkul_install" <<EOF
version=$VERSION
port=$PORT
python=$PY
service=$SERVICE
EOF

step "PixKul $VERSION is installed in $INSTALL_DIR"
say "Start it from your applications menu (PixKul), or run: $INSTALL_DIR/run_server.sh"
[ "$SERVICE" = "yes" ] && say "It is already running in the background: open http://localhost:$PORT"
say "To remove it later: $INSTALL_DIR/uninstall.sh (your library is kept unless you say otherwise)."
