# Building / Running PixKul From Source

This covers running PixKul directly from this source tree — for
development, or for anyone who'd rather build and run it by hand
instead of using a pre-built installer.

**Want a distributable installer instead** (a `.exe` for Windows, or
a `.app` for Mac, that a non-technical user can just run)? That's a
separate package — the Windows/Mac installer source, which includes
this same application source plus the actual installer-building
scripts (`installer.iss` for Windows, three `.applescript` files for
Mac) and its own `BUILD_INSTRUCTIONS.md` walking through that process.
This document only covers running PixKul directly, without building
an installer around it.

---

## Prerequisites

Python 3.11, Node.js (current LTS), ExifTool, FFmpeg.

## First-time setup

```bash
cd PixKul

# --- Windows ---
py -3.11 -m venv venv
venv\Scripts\activate

# --- macOS/Linux ---
python3.11 -m venv venv
source venv/bin/activate
```

### 1. Install Python dependencies

```bash
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
```

### 2. Install ExifTool and FFmpeg

- **Windows**: place `exiftool.exe` and `ffmpeg.exe` under `tools/`
  (auto-detected), or install them system-wide and ensure they're on
  PATH.
- **macOS**: `brew install exiftool ffmpeg`
- **Linux**: `sudo apt install libimage-exiftool-perl ffmpeg` (or your
  distro's equivalent)

### 3. Build the frontend

```bash
cd frontend
npm install
npm install react-window@1.8.10 --legacy-peer-deps
npm run build
cd ..
```

This populates `backend/static/` with the built React app — the
actual thing `manage.py serve` serves.

### 4. Verify dependencies (optional, but catches problems early)

```bash
python -c "
import importlib
mods = ['exiftool','PIL','pillow_heif','imagehash','dateutil','fastapi','uvicorn','watchdog','apscheduler','insightface','onnxruntime','cv2','sklearn','numpy','reverse_geocoder','moviepy']
for m in mods:
    try:
        importlib.import_module(m); print('OK   ', m)
    except Exception as e:
        print('FAIL ', m, '->', e)
"
```

### 5. Add your media

Drop photos/videos into `data/input/` (subfolders are fine — it scans
recursively).

### 6. Run the pipeline

```bash
python manage.py run
```

Runs all 8 pipeline stages: metadata extraction, hashing,
deduplication, organization, thumbnails, reverse geocoding, face
detection, and face clustering. Face detection runs on CPU — this is
the slowest stage for large libraries; expect roughly 0.5–1.5 seconds
per photo depending on your CPU, more for videos.

### 7. Start the app

```bash
python manage.py serve
```

Open **http://localhost:8000** in your browser. To access from your
phone on the same Wi-Fi, find your PC's LAN IP (`ipconfig` /
`ipconfig getifaddr en0` / `hostname -I`) and browse to
`http://<that-ip>:8000`.

## After changing frontend code (any `.jsx` or `.css` file)

```bash
cd frontend
npm run build
```

Then restart `manage.py serve`.

## After changing backend code (any `.py` file)

Just restart `manage.py serve` — no build step. Python doesn't
hot-reload, so a **full stop and restart** of the process is required,
not just a browser refresh — a browser refresh alone will keep showing
old behavior even after a backend file is correctly replaced.

## Everything runs through `manage.py`

```bash
python manage.py serve                          # start the app
python manage.py run                             # process + serve
python manage.py reset                            # wipe DB + repository
python manage.py reset --include-input              # also clear data/input
python manage.py status                               # pipeline status
python manage.py errors                                 # files with errors
python manage.py duplicates                               # review pending duplicates
python manage.py purge-duplicates                          # permanently delete confirmed
python manage.py clean-junk-files --dry-run                  # preview stale junk rows
python manage.py clean-junk-files                              # purge them
python manage.py memories                                        # memory generation
python manage.py recluster                                         # re-run face clustering
python manage.py refaces                                             # re-run face detection
python manage.py fix-face-crops                                        # repair missing crops
python manage.py fix-thumbnails                                          # repair missing thumbnails
python manage.py merge-similar                                             # preview unnamed clusters matching a named person
python manage.py merge-similar --apply                                       # actually apply those merges
```

## Debug mode (detailed per-file logs)

Off by default. To turn it on, either:
- Create an empty file named `DEBUG_MODE` in the project root (no
  extension, no content needed) — delete it to turn back off, or
- Set the environment variable `PIXKUL_DEBUG=1` before running

Either way, every file gets a logged line at every pipeline stage
(metadata, hashing, dedup, organize, thumbnails, geocoding, faces)
under `data/logs/pixkul_debug_<timestamp>.log`. See
`backend/debug_logger.py` for the full format.

## Folder structure

```
PixKul/
├── manage.py                  ⭐ the only file you run
├── requirements.txt
├── LICENSE                    AGPL-3.0, verbatim
├── tools/                     optional: bundled exiftool/ffmpeg binaries (Windows)
├── music/                     optional: .mp3 files for Memories background audio
├── venv/                      created by you -- never committed
├── backend/                   Python/FastAPI backend
│   └── static/                built React app -- generated by `npm run build`
├── frontend/                  React + Vite source
│   └── src/components/
└── data/                      auto-populated as you use the app
    ├── input/                 📥 drop source files here
    ├── db/                    SQLite database
    ├── models/                optional: the AI deblur model, downloaded from Configuration
    └── repository/            organized Make/Model/YYYY/MM structure, plus
                                __duplicates__/, __unresolved__/, __deleted__/,
                                incoming/, and .repo_meta/ (thumbnails, face
                                crops, memories)
```

## Third-party model: AI deblur (optional)

AI deblur (Configuration, "Face quality and blur finder", switch "AI deblur") uses the NAFNet motion-deblur model
from the OpenCV model zoo. It is **not** part of PixKul or of any PixKul package. When the user clicks "Download the
AI deblur model", PixKul downloads it once from
`https://huggingface.co/opencv/deblurring_nafnet/resolve/main/deblurring_nafnet_2025may.onnx` into `data/models/`
and accepts it only with this size and SHA-256:

- size 91,736,251 bytes
- SHA-256 `07263f416febecce10193dd648e950b22e397cf521eedab1a114ef77b2bc9587`

Where that download is blocked, save the same file there by hand. The model is licensed under the MIT License,
Copyright (c) 2022 megvii-model (https://github.com/megvii-research/NAFNet). It runs with onnxruntime, which is
already in `requirements.txt`; nothing else is installed.

## More documentation

See `PixKul_Architecture.md` for how the system is actually built,
`PixKul_User_Guide.md` for end-user feature documentation, and
`PixKul_Decisions_Log.md` for what's been tried, what changed, and why.
