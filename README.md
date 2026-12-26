# PixKul

PixKul is a fully local, privacy-first photo and video manager. It organises
your library by date, place, people and events, finds faces and duplicates,
builds family trees and memory videos, and runs entirely on your own computer:
no cloud, no account, no subscription.

- **Free and open source** under the GNU Affero General Public License v3.0
  (see [LICENSE](LICENSE)). There is no paid tier.
- **Runs on** Windows 10/11, macOS and Linux, with an Android companion app
  (source in [android/](android/)) that talks to your own PixKul computer
  over your home network.
- **Website:** https://pixkul.com
- **Documentation:** https://pixkul.com/docs/
- **Downloads:** ready-made installers (Windows, Mac), the Linux kit and the
  Android APK are on the [Releases](../../releases) page and on pixkul.com.
- **What's new in 1.06:** sharpen and AI deblur with versions kept under one
  tile, photo rotation, a smarter map with country totals, a clearer family
  tree (one line per family), Blurry faces review and Optimize faces,
  connecting the phone app with a QR code, and Linux. Video:
  https://youtu.be/TAxCjeVpdxg
- **Build it yourself:** see [BUILD_INSTRUCTIONS.md](BUILD_INSTRUCTIONS.md)
  (desktop), [installers/](installers/) (Windows, Mac and Linux installers) and
  [android/BUILD_INSTRUCTIONS.md](android/BUILD_INSTRUCTIONS.md) (Android).
- **Feedback:** feedback@pixkul.com
- PixKul is developed with the help of AI coding tools.

### Face recognition models

Face detection uses the [InsightFace](https://github.com/deepinsight/insightface)
library. Its `buffalo_l` model pack is not part of this repository: the
insightface library downloads it automatically the first time PixKul looks
for faces (into `~/.insightface/models`). The models are provided by
InsightFace under InsightFace's own terms, which are separate from PixKul's
licence; please read them before use.

### AI deblur model

AI deblur (a Configuration switch, off by default) uses the NAFNet deblurring
model from OpenCV's model collection on Hugging Face. It is not part of this
repository: PixKul downloads it once, the first time AI deblur is used, and
checks its size and SHA-256 before using it. It then runs on your own computer;
no photo is uploaded. The model is provided under its own terms.

## Run from source

The `data/` folder holds only an empty skeleton; drop your own photos and
videos into `data/input/`. `backend/static/` stays empty until you build the
frontend (step 3 below).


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

- **Windows**: place `exiftool.exe` and `ffmpeg.exe` under `tools/` (auto-detected), or install them system-wide and ensure they're on PATH.
- **macOS**: `brew install exiftool ffmpeg`
- **Linux**: `sudo apt install libimage-exiftool-perl ffmpeg` (or your distro's equivalent)

### 3. Build the frontend

```bash
cd frontend
npm install
npm install react-window@1.8.10 --legacy-peer-deps
npm run build
cd ..
```

This populates `backend/static/` with the built React app.

### 4. Verify dependencies

```bash
python -c "
import importlib
mods = ['exiftool','PIL','pillow_heif','imagehash','dateutil','fastapi','uvicorn','watchdog','apscheduler','insightface','onnxruntime','cv2','sklearn','numpy','reverse_geocoder','moviepy','segno']
for m in mods:
    try:
        importlib.import_module(m); print('OK   ', m)
    except Exception as e:
        print('FAIL ', m, '->', e)
"
```

### 5. Add your media

Drop photos/videos into `data/input/` (subfolders are fine — it scans recursively).

### 6. Run the pipeline

```bash
python manage.py run
```

Runs all 8 pipeline stages: metadata extraction, hashing, deduplication, organization, thumbnails, reverse geocoding, face detection, and face clustering. Face detection runs on CPU — this is the slowest stage for large libraries; expect roughly 0.5-1.5 seconds per photo depending on your CPU, more for videos.

### 7. Start the app

```bash
python manage.py serve
```

Open **http://localhost:8000** in your browser. To access from your phone on the same Wi-Fi, find your PC's LAN IP (`ipconfig` / `ipconfig getifaddr en0` / `hostname -I`) and browse to `http://<that-ip>:8000`.

## Everything runs through `manage.py`

```bash
python manage.py serve                          # start the app
python manage.py run                             # run the full pipeline
python manage.py duplicates                       # review pending duplicates
python manage.py purge-duplicates                 # permanently delete confirmed duplicates
python manage.py clean-junk-files --dry-run        # preview stale junk DB rows
python manage.py clean-junk-files                  # purge them
python manage.py fix-face-crops                    # repair missing face crop images
```

## Debug mode (detailed per-file logs)

Off by default. To turn it on, either:
- Create an empty file named `DEBUG_MODE` in the project root (no
  extension, no content needed) — delete it to turn back off, or
- Set the environment variable `PIXKUL_DEBUG=1` before running

Either way, every file gets a logged line at every pipeline stage
(metadata, hashing, dedup, organize, thumbnails, geocoding, faces) under
`data/logs/pixkul_debug_<timestamp>.log`. See `backend/debug_logger.py`
for the full format.

## Folder structure

```
PixKul/
├── manage.py                  ⭐ the only file you run
├── requirements.txt
├── tools/                     optional: bundled exiftool/ffmpeg binaries (Windows)
├── music/                     optional: .mp3 files for Memories background audio
├── venv/                      created by you -- never committed
├── backend/                   Python/FastAPI backend (see backend files below)
│   └── static/                built React app -- generated by `npm run build`
├── frontend/                  React + Vite source
│   └── src/components/
└── data/                      auto-populated as you use the app
    ├── input/                 📥 drop source files here
    ├── db/                    SQLite database
    └── repository/            organized Make/Model/YYYY/MM structure, plus
                                __duplicates__/, __unresolved__/, __deleted__/,
                                incoming/, and .repo_meta/ (thumbnails, face
                                crops, memories)
```

## Documentation

User guide, mobile guide, architecture and developer guide: https://pixkul.com/docs/

## Licence

Copyright (C) 2026 Sandip Chakraborty

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU Affero General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version.

This program is distributed in the hope that it will be useful, but WITHOUT
ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
details. You should have received a copy of it along with this program (see
[LICENSE](LICENSE)); if not, see <https://www.gnu.org/licenses/>.
