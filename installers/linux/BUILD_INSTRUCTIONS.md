# PixKul for Linux: building and installing the kit

This folder holds the Linux installer: `install.sh`, `uninstall.sh` and the icon `pixkul.png`.
To just run PixKul from source for development, see `PixKul_src/README.md` instead.

## What the download contains

`PixKul-Linux-<version>.tar.gz` extracts to one folder:

| File | What it is |
|---|---|
| `install.sh` | the installer (run it as your normal user) |
| `uninstall.sh` | copied into the install folder by the installer |
| `pixkul.png` | the icon for the applications menu |
| `PixKul_src/` | the PixKul source, with `LICENSE` (AGPL-3.0) and `VERSION` |
| `LICENSE`, `VERSION`, `BUILD_INSTRUCTIONS.md` | the same license and version, and this file |

## Building the kit

There is nothing to compile: the kit is the source plus the two scripts. From a checkout of the
repository, on any machine with `git` and `tar`:

```bash
mkdir -p kit/PixKul-Linux-<version>/PixKul_src
git archive <tag> | tar -x -C kit/PixKul-Linux-<version>/PixKul_src
rm -rf kit/PixKul-Linux-<version>/PixKul_src/installers
cp installers/linux/install.sh installers/linux/uninstall.sh installers/linux/pixkul.png installers/linux/BUILD_INSTRUCTIONS.md kit/PixKul-Linux-<version>/
cp LICENSE VERSION kit/PixKul-Linux-<version>/
chmod +x kit/PixKul-Linux-<version>/*.sh
tar -C kit -czf PixKul-Linux-<version>.tar.gz PixKul-Linux-<version>
```

## Installing

```bash
tar xzf PixKul-Linux-<version>.tar.gz
cd PixKul-Linux-<version>
./install.sh
```

The installer:
1. Shows the AGPL-3.0 license and asks you to agree.
2. Asks for the install folder (default `~/PixKul`). An existing library there (`data/`) is never overwritten.
3. Asks for the port (default 8000).
4. Checks for Python 3.9 to 3.12 (with `venv` and its headers), Node.js 18 or newer with npm, ExifTool,
   FFmpeg and a C++ compiler, and offers to install what is missing with `apt`, `dnf`, `pacman` or
   `zypper` (this is the only step that asks for your password).
5. Creates a Python environment (`venv/`), installs the Python packages and builds the web interface with npm.
6. Writes `run_server.sh` and an applications-menu entry "PixKul" (it opens a terminal window that runs
   PixKul and opens it in your browser; close the window to stop PixKul).
7. Optionally sets up a systemd user service so PixKul starts in the background when you log in.

Python 3.13 or newer is not supported yet (the image libraries PixKul uses have no ready-made packages
for it). If your distribution only has a newer Python, install python3.12 next to it first.

On Fedora, FFmpeg comes from the `ffmpeg-free` package or the RPM Fusion repository.

## Uninstalling

```bash
<install folder>/uninstall.sh
```

It stops the background service (if any), removes the menu entry and the program files, and keeps
`data/` (your photos, videos and database) unless you type `DELETE`. Installing again into the same
folder picks the library up again.
