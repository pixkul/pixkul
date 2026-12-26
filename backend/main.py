# SHA-256 of an uploaded file, to recognise a re-upload by content.
import hashlib
import mimetypes
import re
import shutil
import threading
import uuid
from datetime import datetime
from pathlib import Path
from pydantic import BaseModel
from typing import Optional, List
from fastapi import FastAPI, Request, HTTPException, BackgroundTasks, UploadFile, File
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware

from db import init_db, get_conn
# A re-uploaded copy of a binned file restores that file.
from bin_management import restore_file
from thumbnails import thumbnail_path_for, regenerate_thumbnail
from faces import face_crop_path_for, regenerate_face_crop, regenerate_faces_for_file
from range_response import range_requests_response
from config import BASE_DIR, DELETED_DIR, INPUT_DIR, SUPPORTED_EXT
# RelationshipConflict becomes HTTP 409 in create_relationship().
from person_management import (
    RELATIONSHIP_TYPES, RelationshipConflict, rename_person, set_primary_face, get_person_faces,
    clear_face, delete_face, delete_face_and_similar, reassign_face,
    add_relationship, delete_relationship, get_relationships_for_person, get_all_relationships,
    AUTO_NAME_RE as _AUTO_NAME_RE,
)
from family_tree import build_family_tree
from gallery_query import build_filtered_file_query, get_gallery_summary
from smart_query import get_person_location_timeline, get_persons_at_location
from world_map import get_map_locations
import place_lookup  # Offline "Did you mean" for typed places
import repo_config
import socket
import background_jobs
import debug_logger

app = FastAPI(title="PixKul API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
init_db()

# Read the offline city list in the background at start, so the first Map load does not wait for it
# (about 0.9 s and ~90 MB once per process, measured 2026-12-25). Any error leaves the lazy load to the first lookup.
threading.Thread(target=place_lookup._load, name="place-lookup-preload", daemon=True).start()


# ---------------- CONFIGURATION (repositories, input directory, processing) ----------------
# NOTE: literal-path routes (e.g. .../health) are registered BEFORE any
# {id}-parameterized route sharing the same prefix and method -- FastAPI
# matches routes in registration order, and getting this backwards
# previously caused a real 422 bug (a literal path being incorrectly
# parsed as an integer path parameter). See PixKul_Decisions_Log.md.

class RepositoryAdd(BaseModel):
    path: str
    label: Optional[str] = None

class InputDirectoryUpdate(BaseModel):
    path: str

class StartProcessingBody(BaseModel):
    source_dir: Optional[str] = None
    move_files: bool = True


@app.get("/api/config/repositories/health")
def get_repository_health():
    return {"unhealthy": repo_config.check_repository_health()}

@app.get("/api/config/repositories")
def get_repositories():
    return {"repositories": repo_config.list_repositories()}

@app.get("/api/config/tier")
def get_tier():
    """
    Kept for backward compatibility with clients (desktop web frontend,
    mobile app) that still query it. It gates nothing: every feature is
    available to everyone, and the fixed value keeps older clients from
    showing a restriction message.
    """
    return {"tier": "pro"}

@app.post("/api/config/repositories")
def post_repository(body: RepositoryAdd):
    try:
        result = repo_config.add_repository(body.path, body.label)
    except Exception as e:
        raise HTTPException(400, str(e))
    if result.get("status") == "error":
        raise HTTPException(400, result["message"])
    return result

@app.post("/api/config/repositories/{repo_id}/activate")
def activate_repository(repo_id: int):
    result = repo_config.set_active_repository(repo_id)
    if result["status"] == "not_found":
        raise HTTPException(404, "Repository not found")
    return result

@app.delete("/api/config/repositories/{repo_id}")
def remove_repository(repo_id: int, delete_files: bool = False):
    result = repo_config.delete_repository(repo_id, delete_files=delete_files)
    if result["status"] == "not_found":
        raise HTTPException(404, "Repository not found")
    return result

@app.get("/api/config/input-directory")
def get_input_dir():
    return {"path": repo_config.get_input_directory()}

@app.post("/api/config/input-directory")
def post_input_dir(body: InputDirectoryUpdate):
    try:
        return repo_config.set_input_directory(body.path)
    except ValueError as e:
        raise HTTPException(400, str(e))

@app.get("/api/config/browse")
def get_browse(path: Optional[str] = None):
    try:
        return repo_config.browse_directory(path)
    except ValueError as e:
        raise HTTPException(400, str(e))

@app.post("/api/config/start-processing")
def post_start_processing(body: StartProcessingBody):
    return background_jobs.start_processing_job(source_dir=body.source_dir, move_files=body.move_files)

def _match_uploaded_content(sha):
    """
    Finds a library file with exactly this content (SHA-256), for
    /api/upload. Returns ("live", id) for a file in the library, ("bin", id)
    for a file in the Bin whose file is still on disk (so it can be restored),
    or (None, None). Duplicates are ignored: they point at an original.
    """
    with get_conn() as conn:
        live = conn.execute(
            "SELECT id FROM files WHERE file_hash = ? AND is_deleted = 0 AND is_duplicate = 0 "
            "AND processing_status IN ('organized', 'indexed') ORDER BY id LIMIT 1", (sha,)
        ).fetchone()
        if live:
            return "live", live["id"]
        binned = conn.execute(
            "SELECT id, current_path FROM files WHERE file_hash = ? AND is_deleted = 1 "
            "AND is_duplicate = 0 ORDER BY id DESC", (sha,)
        ).fetchall()
    for row in binned:
        if row["current_path"] and Path(row["current_path"]).exists():
            return "bin", row["id"]
    return None, None


@app.post("/api/upload")
async def upload_files(files: List[UploadFile] = File(...)):
    """
    Accepts one or more photo/video files uploaded directly from a
    browser -- typically a phone's own native photo picker, over the
    same LAN connection already used for mobile browsing/tagging.
    Writes each into the currently active Input Directory, then lets
    the exact same pipeline every other file already goes through
    pick them up -- no separate/parallel processing path. The
    uploaded bytes are inherently a copy: reading a file through a
    browser's upload API and writing that copy here never touches
    the original on the device the file came from, on the other end
    of the request -- there's no browser or server mechanism that
    could reach back and delete it even if this endpoint wanted to.
    No file-size cap -- a single 4K video can easily run well past
    1GB, and uvicorn (run directly here, with no reverse proxy in
    front of it) imposes no request-body-size limit of its own that
    would need working around.
    """
    saved = []
    rejected = []
    # One entry per accepted file: {filename, status, id?, saved_as?}.
    results = []
    for f in files:
        ext = Path(f.filename or "").suffix.lower()
        if ext not in SUPPORTED_EXT:
            rejected.append({"filename": f.filename, "reason": f"Unsupported file type ({ext or 'no extension'})"})
            continue
        # stream the upload to a hidden part file (a dot name, so a scan
        # running meanwhile skips it) while hashing, instead of holding the
        # whole file in memory -- a DVD .vob can be 1 GB on an 8 GB machine.
        INPUT_DIR.mkdir(parents=True, exist_ok=True)
        part_path = INPUT_DIR / f".upload-{uuid.uuid4().hex}.part"
        digest = hashlib.sha256()
        size = 0
        with open(part_path, "wb") as out:
            while True:
                chunk = await f.read(4 * 1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
                out.write(chunk)
                size += len(chunk)
        if size == 0:
            part_path.unlink(missing_ok=True)
            rejected.append({"filename": f.filename, "reason": "Empty file"})
            continue
        # Recognise a re-upload by content before saving anything.
        # Already in the library: nothing to add. In the Bin: bring that
        # file back (it keeps its tags, faces, names and location). Purged
        # files have no row, so they fall through and are processed as new.
        kind, match_id = _match_uploaded_content(digest.hexdigest())  # hash computed while streaming
        if kind == "live":
            part_path.unlink(missing_ok=True)
            results.append({"filename": f.filename, "status": "already_in_library", "id": match_id})
            continue
        if kind == "bin" and restore_file(match_id).get("status") == "restored":
            part_path.unlink(missing_ok=True)
            results.append({"filename": f.filename, "status": "restored_from_bin", "id": match_id})
            continue
        # Collision-safe: a same-named file already sitting in Input
        # Directory (not yet processed, or from an earlier upload)
        # must never be silently overwritten.
        dest_name = f.filename
        dest_path = INPUT_DIR / dest_name
        # Also avoid a name that already has a files row (an earlier upload
        # under the same name, since moved into the library): the scan
        # registers files with INSERT OR IGNORE on original_path, so a reused
        # path would be skipped and the file would stay in data/input.
        with get_conn() as conn:
            path_known = conn.execute(
                "SELECT 1 FROM files WHERE original_path = ?", (str(dest_path),)
            ).fetchone() is not None
        if dest_path.exists() or path_known:
            dest_name = f"{uuid.uuid4().hex[:8]}_{f.filename}"
            dest_path = INPUT_DIR / dest_name
        part_path.replace(dest_path)  # the streamed part file becomes the upload
        saved.append(dest_name)
        results.append({"filename": f.filename, "status": "uploaded", "saved_as": dest_name})

    if saved:
        # Same call the Configuration tab's own Start Processing button
        # makes, with the same defaults. If a run is already in progress
        # it never starts a conflicting second one.
        # It queues one follow-up run instead (the phone uploads files one
        # at a time), so files saved during a run are processed too.
        background_jobs.start_processing_job()

    # "results" added; "saved"/"rejected" unchanged for older clients.
    return {"saved": saved, "rejected": rejected, "results": results}

@app.get("/api/config/processing-status")
def get_processing_status():
    return background_jobs.get_status()


@app.get("/api/config/errors-summary")
def get_errors_summary():
    """
    View-only breakdown of every file currently stuck in
    processing_status='error', grouped by its actual stored error
    message, most common first -- with a handful of real file paths
    per group so you can see WHERE they actually live, not just how
    many and what kind. This matters specifically because a file only
    gets a fresh retry when its path is found during a scan of the
    CURRENT input directory (see insert_new_files in db.py) -- errors
    left over from a source directory that isn't being scanned anymore
    are invisible to every later run and just sit here forever unless
    you can see their actual paths and go point a scan at them
    directly. No retry action here on purpose: re-scanning the
    relevant source directory already retries these automatically.
    """
    with get_conn() as conn:
        groups = conn.execute(
            "SELECT error_message, COUNT(*) as count FROM files "
            "WHERE processing_status = 'error' "
            "GROUP BY error_message ORDER BY count DESC"
        ).fetchall()
        breakdown = []
        for g in groups:
            if g["error_message"] is None:
                sample_rows = conn.execute(
                    "SELECT original_path FROM files "
                    "WHERE processing_status = 'error' AND error_message IS NULL "
                    "LIMIT 5"
                ).fetchall()
            else:
                sample_rows = conn.execute(
                    "SELECT original_path FROM files "
                    "WHERE processing_status = 'error' AND error_message = ? "
                    "LIMIT 5",
                    (g["error_message"],)
                ).fetchall()
            breakdown.append({
                "error_message": g["error_message"],
                "count": g["count"],
                "sample_paths": [r["original_path"] for r in sample_rows],
            })
        total = conn.execute(
            "SELECT COUNT(*) as c FROM files WHERE processing_status = 'error'"
        ).fetchone()["c"]
    return {"total_errors": total, "breakdown": breakdown}


@app.post("/api/faces/rescan-zero-faces")
def post_rescan_zero_faces():
    """
    Re-runs face detection on every file currently showing zero
    detected faces -- built specifically for the case where a large
    bulk import from unreliable external/removable media caused
    transient read failures that silently look identical to "this
    photo genuinely has no faces" in the log, since a failed read and
    a real zero both currently produce the exact same result. Reuses
    regenerate_faces_for_file() per file, the same logic the
    single-photo Re-scan Faces button already uses -- this is a bulk
    entry point into that same operation, not new detection logic.
    """
    return background_jobs.start_rescan_zero_faces_job()

@app.get("/api/faces/rescan-zero-faces/status")
def get_rescan_zero_faces_status():
    return background_jobs.get_rescan_status()


@app.get("/api/config/slideshow-duration")
def get_slideshow_duration_endpoint():
    return {"seconds": repo_config.get_slideshow_duration()}


class SlideshowDurationUpdate(BaseModel):
    seconds: int


@app.post("/api/config/slideshow-duration")
def post_slideshow_duration(body: SlideshowDurationUpdate):
    try:
        return repo_config.set_slideshow_duration(body.seconds)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/config/show-thumbnail-tags")
def get_show_thumbnail_tags_endpoint():
    return {"enabled": repo_config.get_show_thumbnail_tags()}


class ShowThumbnailTagsUpdate(BaseModel):
    enabled: bool


@app.post("/api/config/show-thumbnail-tags")
def post_show_thumbnail_tags(body: ShowThumbnailTagsUpdate):
    repo_config.set_show_thumbnail_tags(body.enabled)
    return {"enabled": body.enabled}


@app.get("/api/config/max-files-per-memory")
def get_max_files_per_memory():
    return {"value": repo_config.get_max_files_per_memory()}


class MaxFilesPerMemoryUpdate(BaseModel):
    value: int


@app.post("/api/config/max-files-per-memory")
def post_max_files_per_memory(body: MaxFilesPerMemoryUpdate):
    try:
        return repo_config.set_max_files_per_memory(body.value)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/config/feature-flags")
def get_feature_flags():
    """
    Every known feature flag with its current state -- generic and
    extensible on purpose: adding a new flag to repo_config.py's
    FEATURE_FLAGS registry is the only backend change needed for it to
    show up here and in Configuration's UI, no new endpoint required.
    """
    return repo_config.get_feature_flags()


class FeatureFlagUpdate(BaseModel):
    enabled: bool


@app.post("/api/config/feature-flags/{flag_name}")
def post_feature_flag(flag_name: str, body: FeatureFlagUpdate):
    try:
        return repo_config.set_feature_flag(flag_name, body.enabled)
    except ValueError as e:
        raise HTTPException(404, str(e))


@app.get("/api/config/face-detection-size")
def get_face_detection_size_endpoint():
    return {
        "size": repo_config.get_face_detection_size(),
        "choices": repo_config.FACE_DETECTION_SIZE_CHOICES,
    }


class FaceDetectionSizeUpdate(BaseModel):
    size: int


@app.post("/api/config/face-detection-size")
def post_face_detection_size(body: FaceDetectionSizeUpdate):
    try:
        return repo_config.set_face_detection_size(body.size)
    except ValueError as e:
        raise HTTPException(400, str(e))


# "Video faces" setting (frames read per video) -- one setting on the computer for every client.
@app.get("/api/config/video-face-frames")
def get_video_face_frames_endpoint():
    from video_faces import get_seconds_per_frame
    return {
        "frames": repo_config.get_video_face_frames(),
        "choices": repo_config.VIDEO_FACE_FRAMES_CHOICES,
        "default": repo_config.DEFAULT_VIDEO_FACE_FRAMES,
        "seconds_per_frame": get_seconds_per_frame(),  # measured on this computer; null until a video was scanned
    }


class VideoFaceFramesUpdate(BaseModel):
    frames: int


@app.post("/api/config/video-face-frames")
def post_video_face_frames(body: VideoFaceFramesUpdate):
    try:
        return repo_config.set_video_face_frames(body.frames)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/config/debug-mode")
def get_debug_mode():
    return {"enabled": debug_logger.is_debug_enabled()}


class DebugModeToggle(BaseModel):
    enabled: bool


@app.post("/api/config/debug-mode")
def post_debug_mode(body: DebugModeToggle):
    debug_logger.set_debug_enabled(body.enabled)
    return {"enabled": debug_logger.is_debug_enabled()}


@app.get("/api/config/debug-logs")
def get_debug_logs():
    return {"logs": debug_logger.list_debug_logs(limit=5)}


@app.get("/api/config/debug-logs/{filename}")
def download_debug_log(filename: str):
    if not debug_logger._is_safe_debug_log_filename(filename):
        raise HTTPException(400, "Invalid log filename")
    path = debug_logger.DATA_DIR / "logs" / filename
    if not path.exists():
        raise HTTPException(404, "Log file not found")
    return FileResponse(path, media_type="text/plain", filename=filename)


@app.delete("/api/config/debug-logs/{filename}")
def delete_debug_log(filename: str):
    if not debug_logger._is_safe_debug_log_filename(filename):
        raise HTTPException(400, "Invalid log filename")
    path = debug_logger.DATA_DIR / "logs" / filename
    if not path.exists():
        raise HTTPException(404, "Log file not found")
    path.unlink()
    return {"status": "deleted"}


def _detect_lan_ip():
    """
    Finds the IP address other devices on the same local network would
    use to reach this machine. Uses the standard UDP-socket trick:
    connect() on a UDP socket never actually sends a packet or requires
    the target to be reachable -- it just asks the OS which local
    interface it WOULD route through to get there, which is exactly
    the LAN-facing IP we want. 10.255.255.255 is a reserved, unroutable
    address chosen specifically so this can never generate real
    traffic -- stays fully offline, consistent with the rest of PixKul.
    Returns None if detection fails for any reason (e.g. no network
    interface at all) rather than raising.
    """
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
        finally:
            s.close()
    except OSError:
        return None

@app.get("/api/network-info")
def get_network_info(request: Request):
    # The port THIS request came in on is, by definition, the correct
    # port for other devices to use too (PixKul is one server bound to
    # 0.0.0.0) -- reading it straight from the live request means this
    # is always accurate, whether the default port or a custom one
    # chosen during install, with no extra config plumbing needed.
    port = request.url.port or 80
    # gethostname() + ".local" is the standard mDNS/Bonjour name for
    # this machine on its local network -- unlike the LAN IP, it stays
    # correct even after a DHCP lease renewal hands out a different
    # address, since it's resolved by name, not a cached number. Not
    # guaranteed on every setup (reliable on Mac out of the box;
    # Windows and Linux support varies by what's installed), so this
    # is offered as an alternative alongside the IP, not a replacement
    # for it.
    try:
        hostname = socket.gethostname()
    except OSError:
        hostname = None
    return {"lan_ip": _detect_lan_ip(), "port": port, "hostname": hostname}


# ---------------- PHONE QR CODE ----------------
QR_LOGO_SHARE = 0.20  # the logo covers at most this share of the code's width (level H corrects up to 30 %)


def _phone_qr_text(request: Request):
    """The text inside the QR code, from the same values the Gallery banner shows."""
    from urllib.parse import quote
    info = get_network_info(request)
    if not info["lan_ip"]:
        raise HTTPException(503, "No local network address found (is the computer on WiFi or a network cable?)")
    url = f"http://{info['lan_ip']}:{info['port']}"
    text = "pixkul://connect?url=" + quote(url, safe="")
    alt = None
    if info["hostname"]:
        host = info["hostname"] if info["hostname"].lower().endswith(".local") else f"{info['hostname']}.local"
        alt = f"http://{host}:{info['port']}"
        text += "&alt=" + quote(alt, safe="")
    return text + "&v=1", url, alt


def _qr_logo_data_uri():
    """The PixKul icon as a small PNG data URI (from the built app, else the source's public folder)."""
    import base64
    import io
    from PIL import Image as _Image
    for p in (FRONTEND_DIST / "icon-192.png", BASE_DIR / "frontend" / "public" / "icon-192.png"):
        if p.exists():
            with _Image.open(p) as im:
                im = im.convert("RGBA")
                im.thumbnail((96, 96))
                buf = io.BytesIO()
                im.save(buf, "PNG")
            return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    return None


def _require_qr_switch():
    flags = repo_config.get_feature_flags()
    if not flags.get("phone_qr_code", {}).get("enabled"):
        raise HTTPException(409, "Switched off in Configuration (phone_qr_code)")


@app.get("/api/network-info/qr")
def get_network_qr(request: Request):
    _require_qr_switch()
    text, url, alt = _phone_qr_text(request)
    return {"text": text, "url": url, "alt": alt}


@app.get("/api/network-info/qr.svg")
def get_network_qr_svg(request: Request):
    _require_qr_switch()
    try:
        import segno
    except ImportError:
        raise HTTPException(503, "The QR code library (segno) is not installed: run pip install -r requirements.txt")
    import io
    text, _, _ = _phone_qr_text(request)
    qr = segno.make(text, error="h", micro=False, boost_error=False)
    scale, border = 8, 4
    buf = io.BytesIO()
    qr.save(buf, kind="svg", scale=scale, border=border, xmldecl=False, svgns=True, dark="#000", light="#fff")
    svg = buf.getvalue().decode()
    logo = _qr_logo_data_uri()
    if logo:
        modules = qr.symbol_size(scale=1, border=0)[0]
        side = (modules + 2 * border) * scale
        logo_w = int(modules * scale * QR_LOGO_SHARE)
        pad = scale  # one module of white around the logo
        x = (side - logo_w) / 2
        overlay = (f'<rect x="{x - pad}" y="{x - pad}" width="{logo_w + 2 * pad}" height="{logo_w + 2 * pad}" '
                   f'fill="#fff" rx="{pad}"/><image x="{x}" y="{x}" width="{logo_w}" height="{logo_w}" '
                   f'href="{logo}"/>')
        svg = svg.replace("</svg>", overlay + "</svg>")
    return Response(content=svg, media_type="image/svg+xml", headers={"Cache-Control": "no-store"})


# Version shown on the Configuration tab. VERSION sits in the root
# (BASE_DIR, the folder that holds backend/), in a source checkout and in the
# Windows and Mac installs alike; both installers overwrite it on reinstall.
# Only line 1 is the version ("1.04"); the rest of the file is a description.
VERSION_FILE = BASE_DIR / "VERSION"
VERSION_MAX_BYTES = 4096
_VERSION_RE = re.compile(r"^\d+\.\d+$")
_version_lock = threading.Lock()
_version_cache = None


def _read_version():
    """
    Reads and validates VERSION once per server start, then serves
    the cached answer. Never raises: a missing or broken VERSION must not
    stop the server or the Configuration tab, so every failure becomes a
    status ("missing" or "invalid") plus one console warning. Reads at most
    VERSION_MAX_BYTES; a larger file is rejected as invalid without reading it.
    Returns {"version": "1.04" | None, "status": "ok" | "missing" | "invalid"}.
    """
    global _version_cache
    with _version_lock:
        if _version_cache is not None:
            return _version_cache
        version, status = None, "invalid"
        try:
            if not VERSION_FILE.is_file():
                status = "missing"
            elif VERSION_FILE.stat().st_size <= VERSION_MAX_BYTES:
                with open(VERSION_FILE, "rb") as f:
                    raw = f.read(VERSION_MAX_BYTES)
                # utf-8-sig: a VERSION saved by a Windows editor may start with a BOM.
                lines = raw.decode("utf-8-sig").splitlines()
                first = lines[0].strip() if lines else ""
                if _VERSION_RE.match(first):
                    version, status = first, "ok"
        except (OSError, UnicodeDecodeError):
            status = "invalid"
        if status != "ok":
            print(f"[version] VERSION file {status}; /api/version reports status '{status}' "
                  f"(server starting normally regardless)")
        _version_cache = {"version": version, "status": status}
        return _version_cache


@app.get("/api/version")
def get_version():
    # Read-only. Returns only the version string and a status --
    # never a path or other system information.
    return _read_version()


# Read VERSION once at startup so a missing or broken file is reported
# in the console right away. _read_version() never raises, so this cannot stop
# the server from starting.
_read_version()


# ---------------- GALLERY & SMART SEARCH ----------------

@app.get("/api/timeline")
def get_timeline():
    with get_conn() as conn:
        rows = conn.execute("""
            SELECT strftime('%Y', true_datetime) AS year,
                   strftime('%Y-%m', true_datetime) AS ym, COUNT(*) AS cnt
            FROM files
            WHERE is_duplicate = 0 AND is_deleted = 0 AND processing_status = 'indexed'
            GROUP BY ym ORDER BY ym ASC
        """).fetchall()
    return [dict(r) for r in rows]


# Offline spelling suggestions for a typed place (never saves anything).
@app.get("/api/places/suggest")
def places_suggest(q: str = "", limit: int = 3):
    q = (q or "").strip()[:200]
    if len(q) < 3:
        return {"suggestions": []}
    return {"suggestions": place_lookup.suggest(q, limit=max(1, min(limit, 5)))}


@app.get("/api/search/suggestions")
def search_suggestions(kind: str, q: str = ""):
    like = f"%{q}%"
    with get_conn() as conn:
        if kind == "person":
            rows = conn.execute(
                "SELECT DISTINCT name FROM persons WHERE name IS NOT NULL AND name != '' "
                "AND name LIKE ? ORDER BY name LIMIT 20", (like,)).fetchall()
            return [r["name"] for r in rows]
        elif kind == "location":
            rows = conn.execute(
                "SELECT DISTINCT location_text FROM files WHERE location_text IS NOT NULL "
                "AND location_text != '' AND location_text LIKE ? "
                "AND is_duplicate = 0 AND is_deleted = 0 ORDER BY location_text LIMIT 20",
                (like,)).fetchall()
            return [r["location_text"] for r in rows]
        else:
            raise HTTPException(400, "kind must be 'person' or 'location'")


@app.get("/api/smart-query/person-locations")
def smart_query_person_locations(request: Request, person_logic: str = "and"):
    """
    Given one or more people's names, return every distinct location
    they appear in, chronologically, with first/last-seen dates and
    photo counts per location visit. Powers the "Person -> Locations
    visited" mode of the Smart Query panel under Gallery. Accepts
    repeated `person` query params for multiple people, consistent
    with how Gallery's own /api/gallery endpoint accepts repeated
    `person`/`location` params.
    """
    persons = request.query_params.getlist("person")
    persons = [p.strip() for p in persons if p and p.strip()]
    if not persons:
        raise HTTPException(400, "at least one person is required")
    return get_person_location_timeline(persons, person_logic=person_logic)


@app.get("/api/smart-query/location-persons")
def smart_query_location_persons(request: Request, start_date: str = None, end_date: str = None):
    """
    Given one or more locations (and optional date range), return
    every person tagged there, with first/last-seen dates and photo
    counts. Powers the "Location -> Persons present" mode of the
    Smart Query panel under Gallery. Accepts repeated `location`
    query params for multiple locations (always combined via OR,
    consistent with Gallery's own multi-location convention).
    """
    locations = request.query_params.getlist("location")
    locations = [l.strip() for l in locations if l and l.strip()]
    if not locations:
        raise HTTPException(400, "at least one location is required")
    return get_persons_at_location(locations, start_date, end_date)


@app.get("/api/map/locations")
def map_locations(request: Request, person_logic: str = "and"):
    """
    Distinct locations for the Map tab, each with a plottable lat/lon
    and photo count. Optional person/location filters, same repeated
    query-param convention as everywhere else (person=, location=).
    Powers the world map's token-search: no filters shown = every
    distinct location in the library.
    """
    persons = request.query_params.getlist("person")
    persons = [p.strip() for p in persons if p and p.strip()]
    locations = request.query_params.getlist("location")
    locations = [l.strip() for l in locations if l and l.strip()]
    return get_map_locations(
        persons=persons or None, person_logic=person_logic,
        locations=locations or None,
    )


@app.get("/api/gallery/summary")
def gallery_summary():
    """Total photo/video counts and distinct named-person count, for
    the small summary shown at the top of Gallery."""
    return get_gallery_summary()


# [start, end) bounds of one calendar year for the gallery's
# year filter. true_datetime is ISO text ("YYYY-MM-DDTHH:MM:SS"), so a
# plain text range matches exactly the rows strftime('%Y', ...) = year
# matched, and NULL dates are excluded by both. A year that is not four
# digits gives an empty range, matching the old behaviour (no rows).
def _year_bounds(year: str):
    if not re.fullmatch(r"\d{4}", year or ""):
        return ("1", "0")
    return (f"{year}-01-01", f"{int(year) + 1:04d}-01-01")


# "no location" = no location text (GPS not turned into a place, or none at
# all). Used by the Gallery filter and the bell count, so both show one set.
_NO_LOCATION_SQL = "(f.location_text IS NULL OR TRIM(f.location_text) = '')"


@app.get("/api/gallery")
def get_gallery(request: Request, year: str = None, start_date: str = None,
                end_date: str = None, q: str = None, person_logic: str = "and",
                file_type: str = None, page: int = 1, page_size: int = 100,
                with_total: bool = True, no_location: bool = False):
    # with_total=false skips the COUNT(*) ("total" is then null). The
    # Gallery sends it for pages after the first, which already gave the
    # total; on a 400K-file library the count alone is ~130 ms per page.
    persons = request.query_params.getlist("person")
    locations = request.query_params.getlist("location")
    # *event* search tokens from the Gallery search bar (repeated "event").
    events = request.query_params.getlist("event")

    # the WHERE clause is built by _gallery_where() so a bulk edit of
    # "everything matching" selects exactly the files this list shows.
    # no_location=true -> only files without a location (the old Locations tab's list).
    where_clause, params = _gallery_where(year, start_date, end_date, q, person_logic,
                                          file_type, persons, locations, events, no_location)

    offset = (page - 1) * page_size
    params["limit"] = page_size
    params["offset"] = offset
    return _gallery_page(where_clause, params, with_total, page, page_size)


def _gallery_where(year=None, start_date=None, end_date=None, q=None, person_logic="and",
                   file_type=None, persons=None, locations=None, events=None, no_location=False):
    """the Gallery's filter as (where_sql, params) -- moved out of
    get_gallery() unchanged, so the list and the bulk-edit selection share
    one definition of "matching"."""
    # "+" stops SQLite choosing idx_files_status (nearly every row
    # is 'indexed', so it filters nothing and forces a temp sort); the
    # planner then walks idx_files_datetime for both the filter and the
    # ORDER BY true_datetime DESC.
    base_conditions = ["f.is_duplicate = 0", "f.is_deleted = 0", "+f.processing_status = 'indexed'"]
    if year:
        # index-friendly year range instead of strftime('%Y', ...),
        # which could not use idx_files_datetime and read the whole library
        # on every page. See _year_bounds().
        base_conditions.append("f.true_datetime >= :year_start AND f.true_datetime < :year_end")
    if file_type in ("photo", "video"):
        base_conditions.append("f.file_type = :file_type")
    if no_location:
        # same set as the bell's "missing location" count (_NO_LOCATION_SQL).
        base_conditions.append(_NO_LOCATION_SQL)

    where_clause, params = build_filtered_file_query(
        persons=persons, locations=locations, q=q,
        start_date=start_date, end_date=end_date,
        person_logic=person_logic if person_logic in ("and", "or") else "and",
        extra_conditions=base_conditions,
        events=events,
    )
    if year:
        # bounds for the year range above.
        params["year_start"], params["year_end"] = _year_bounds(year)
    if file_type in ("photo", "video"):
        # The files table stores "image", not "photo" -- translated
        # here so the API's own vocabulary ("photo" alongside "video")
        # stays consistent with the rest of the app, without leaking
        # the database's internal naming into the public parameter.
        params["file_type"] = "image" if file_type == "photo" else "video"
    # end of the code moved out of get_gallery(); callers add limit/offset.
    return where_clause, params




def _gallery_page(where_clause, params, with_total, page, page_size):
    """the rest of get_gallery(), unchanged (query, count, rows)."""
    query = f"""
        SELECT f.id, f.file_type, f.true_datetime, f.location_text, f.width, f.height,
               f.event_text,  -- event name shown and edited in the Lightbox
               f.orientation, f.duration, f.make, f.model, f.current_path,
               (SELECT GROUP_CONCAT(pid_name, CHAR(31)) FROM (
                    SELECT DISTINCT p.id || '|' || p.name AS pid_name
                    FROM faces fc JOIN persons p ON p.id = fc.person_id
                    WHERE fc.file_id = f.id
                )) AS person_tags
        FROM files f WHERE {where_clause}
        ORDER BY f.true_datetime DESC LIMIT :limit OFFSET :offset
    """
    with get_conn() as conn:
        rows = conn.execute(query, params).fetchall()
        # count only when asked (see with_total above).
        total = (conn.execute(f"SELECT COUNT(*) as c FROM files f WHERE {where_clause}", params).fetchone()["c"]
                 if with_total else None)

    results = []
    for r in rows:
        d = dict(r)
        if d["person_tags"]:
            pairs = []
            for entry in d["person_tags"].split("\x1f"):
                pid, _, pname = entry.partition("|")
                pairs.append({"id": int(pid), "name": pname})
            d["persons"] = pairs
        else:
            d["persons"] = []
        del d["person_tags"]
        # Just the filename, not the full server-side path -- the
        # frontend has no legitimate use for the underlying directory
        # structure, only the name itself (shown in the Lightbox).
        # Normalizes backslashes before extracting, rather than relying
        # on pathlib's OS-dependent separator handling -- a path stored
        # with Windows-style separators must still resolve correctly
        # even if this ever runs somewhere that treats backslash as a
        # literal filename character, not a separator.
        if d["current_path"]:
            d["filename"] = Path(d["current_path"].replace("\\", "/")).name
        else:
            d["filename"] = None
        del d["current_path"]
        results.append(d)
    # Kept enhanced versions per photo (Layers badge) and the one the tile shows.
    import layers
    info = layers.layer_info([d["id"] for d in results])
    for d in results:
        n, shown = info.get(d["id"], (0, None))
        d["layer_count"] = n
        d["shown_layer_id"] = shown
    return {"total": total, "page": page, "page_size": page_size, "items": results}


# no_location as in /api/gallery.
@app.get("/api/gallery/position")
def get_gallery_position(request: Request, file_id: int, year: str = None, start_date: str = None,
                          end_date: str = None, q: str = None, person_logic: str = "and",
                          file_type: str = None, no_location: bool = False):
    """
    The 0-based offset of one specific file within the current
    filtered, newest-first ordering -- lets the slideshow start
    exactly at a user-marked photo by paginating forward from this
    offset via the normal /api/gallery endpoint, rather than needing
    to fetch the entire filtered set upfront (a real concern for an
    unfiltered slideshow over a very large library). 404s if the file
    isn't part of the current filtered set at all (e.g. it was deleted,
    or the filter changed since the photo was marked) -- the frontend
    falls back to starting from the first photo in that case.
    """
    persons = request.query_params.getlist("person")
    locations = request.query_params.getlist("location")
    # *event* search tokens from the Gallery search bar (repeated "event").
    events = request.query_params.getlist("event")

    # "+" stops SQLite choosing idx_files_status (nearly every row
    # is 'indexed', so it filters nothing and forces a temp sort); the
    # planner then walks idx_files_datetime for both the filter and the
    # ORDER BY true_datetime DESC.
    base_conditions = ["f.is_duplicate = 0", "f.is_deleted = 0", "+f.processing_status = 'indexed'"]
    if year:
        # index-friendly year range instead of strftime('%Y', ...),
        # which could not use idx_files_datetime and read the whole library
        # on every page. See _year_bounds().
        base_conditions.append("f.true_datetime >= :year_start AND f.true_datetime < :year_end")
    if file_type in ("photo", "video"):
        base_conditions.append("f.file_type = :file_type")
    if no_location:
        base_conditions.append(_NO_LOCATION_SQL)  # same filter as /api/gallery

    where_clause, params = build_filtered_file_query(
        persons=persons, locations=locations, q=q,
        start_date=start_date, end_date=end_date,
        person_logic=person_logic if person_logic in ("and", "or") else "and",
        extra_conditions=base_conditions,
        events=events,
    )
    if year:
        # bounds for the year range above.
        params["year_start"], params["year_end"] = _year_bounds(year)
    if file_type in ("photo", "video"):
        params["file_type"] = "image" if file_type == "photo" else "video"
    params["file_id"] = file_id

    with get_conn() as conn:
        target = conn.execute(
            f"SELECT true_datetime FROM files f WHERE f.id = :file_id AND {where_clause}", params
        ).fetchone()
        if not target:
            raise HTTPException(404, "File not found in the current filtered set")
        offset = conn.execute(
            f"SELECT COUNT(*) as c FROM files f WHERE {where_clause} AND f.true_datetime > :target_dt",
            {**params, "target_dt": target["true_datetime"]}
        ).fetchone()["c"]

    return {"offset": offset}


@app.get("/api/thumbnail/{file_id}")
def get_thumbnail(file_id: int, original: bool = False):
    # A photo with a kept enhanced version shows it (unless Show: Original or ?original=1).
    if not original:
        import layers
        shown = layers.shown_layer(file_id)
        if shown is not None:
            lpath = layers.layer_thumbnail_path(shown["id"])
            if lpath:
                return FileResponse(lpath, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})
    path = thumbnail_path_for(file_id)
    if not path.exists() or path.stat().st_size == 0:
        repaired = regenerate_thumbnail(file_id)
        if not repaired:
            raise HTTPException(
                404,
                "Thumbnail not found and could not be auto-repaired "
                "(source file may be missing). Run: python manage.py fix-thumbnails"
            )
    # Thumbnails never change content once generated for a given file_id,
    # so let the browser cache them indefinitely instead of re-fetching on
    # every page visit -- this matters a lot once a library has hundreds
    # of thumbnails rendering on one screen.
    return FileResponse(path, media_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=86400"})


@app.get("/api/media/{file_id}/playback-status")
def get_playback_status(file_id: int, retry: bool = False):
    """direct | ready | preparing | failed for a video (images: direct).
    Asking starts the playback copy when one is needed; retry=true clears a failure."""
    import playback_proxy
    with get_conn() as conn:
        row = conn.execute("SELECT current_path, file_type FROM files WHERE id = ?", (file_id,)).fetchone()
    if not row or not row["current_path"] or not Path(row["current_path"]).exists():
        raise HTTPException(404, "File not found")
    if row["file_type"] != "video":
        return {"status": "direct"}
    if retry:
        playback_proxy.retry(file_id)
    return {"status": playback_proxy.status(file_id, row["current_path"])}


@app.get("/api/media/{file_id}")
def get_media(file_id: int, request: Request, original: bool = False):  # original=1 skips the shown version
    """
    Serves the media file for display/playback.

    IMPORTANT: HEIC/HEIF images are transcoded to JPEG on-the-fly here,
    because no major desktop browser can render HEIC natively via an
    <img> tag. The original HEIC file on disk is NEVER modified.
    """
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
    if not row or not row["current_path"] or not Path(row["current_path"]).exists():
        raise HTTPException(404, "File not found")

    path = row["current_path"]
    ext = Path(path).suffix.lower()

    if row["file_type"] == "video":
        # a video browsers cannot play is served from its playback copy;
        # while the copy is being made the answer is 202 {"status": "preparing"}
        # (the viewers ask /playback-status first and wait).
        import playback_proxy
        st = playback_proxy.status(file_id, path)
        if st == "ready":
            return range_requests_response(request, str(playback_proxy.proxy_path(file_id)), "video/mp4")
        if st in ("preparing", "failed"):
            from fastapi.responses import JSONResponse
            return JSONResponse({"status": st}, status_code=202 if st == "preparing" else 500)
        content_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
        return range_requests_response(request, path, content_type)

    # The shown enhanced version (slideshow, phone viewer); ?original=1 gives the original file.
    if not original:
        import layers
        shown = layers.shown_layer(file_id)
        if shown is not None:
            return FileResponse(layers.layer_image_path(shown["id"]), media_type="image/jpeg",
                                headers={"Cache-Control": "no-cache"})

    # RAW photos are shown as the JPEG preview embedded in them.
    from media_formats import is_raw, raw_preview_jpeg
    if is_raw(path):
        data = raw_preview_jpeg(path)
        if not data:
            raise HTTPException(500, "This RAW file has no embedded preview to show")
        return Response(content=data, media_type="image/jpeg")

    if ext in (".heic", ".heif"):
        try:
            import pillow_heif
            from PIL import Image, ImageOps
            import io
            pillow_heif.register_heif_opener()
            with Image.open(path) as img:
                img = ImageOps.exif_transpose(img).convert("RGB")
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=90)
                buf.seek(0)
                return Response(content=buf.getvalue(), media_type="image/jpeg")
        except Exception as e:
            raise HTTPException(500, f"Could not convert HEIC for display: {e}")

    content_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
    return FileResponse(path, media_type=content_type)


@app.get("/api/slideshow/music")
def get_slideshow_music(request: Request):
    """
    One randomly-picked track, streamed directly for the slideshow's
    <audio> element -- shares pick_random_music()'s shuffle-bag state
    with Memories, so starting a slideshow right after generating a
    memory won't immediately repeat the same track. Range-request
    support (the same mechanism video playback already uses) isn't
    strictly needed for a slideshow, but costs nothing extra and keeps
    audio seeking working correctly if a user does try to scrub it.
    """
    from memories import pick_random_music
    path = pick_random_music()
    if not path:
        raise HTTPException(404, "No music files found in the music folder")
    content_type = mimetypes.guess_type(str(path))[0] or "audio/mpeg"
    return range_requests_response(request, str(path), content_type)


@app.delete("/api/media/{file_id}")
def delete_media(file_id: int):
    from bin_management import soft_delete_file
    if not soft_delete_file(file_id):
        raise HTTPException(404, "Not found")
    return {"status": "deleted", "id": file_id}


@app.get("/api/bin")
def get_bin():
    """
    Lists everything currently in the bin. Also opportunistically
    purges anything past the 30-day mark first -- see
    bin_management.purge_expired()'s own docstring for why this is a
    lazy check on natural touchpoints (viewing the bin, server
    startup) rather than a true background scheduler.
    """
    from bin_management import purge_expired, list_binned_files
    purge_expired()
    # Enhanced versions in the Bin come after the files, each with its layer_id.
    from layers import list_binned_layers
    return list_binned_files() + list_binned_layers()


# Restore / purge one enhanced version from the Bin.
@app.post("/api/bin/layers/{layer_id}/restore")
def restore_binned_layer(layer_id: int):
    from layers import restore_layer
    r = restore_layer(layer_id)
    if not r:
        raise HTTPException(404, "Not found in bin")
    return r


@app.delete("/api/bin/layers/{layer_id}")
def purge_binned_layer(layer_id: int):
    from layers import purge_layer
    if not purge_layer(layer_id):
        raise HTTPException(404, "Not found in bin")
    return {"status": "purged", "layer_id": layer_id}


@app.post("/api/bin/{file_id}/restore")
def restore_binned_file(file_id: int):
    from bin_management import restore_file
    result = restore_file(file_id)
    if result["status"] == "not_found":
        raise HTTPException(404, "Not found in bin")
    if result["status"] == "error":
        raise HTTPException(500, result["message"])
    return result


@app.delete("/api/bin/{file_id}")
def purge_one_binned_file(file_id: int):
    from bin_management import purge_file
    if not purge_file(file_id):
        raise HTTPException(404, "Not found in bin")
    return {"status": "purged", "id": file_id}


@app.delete("/api/bin")
def empty_bin():
    from bin_management import purge_all_binned
    count = purge_all_binned()
    return {"status": "emptied", "purged": count}


# ---------------- DUPLICATES REVIEW ----------------

@app.get("/api/duplicates")
def list_duplicates(status: str = "pending", limit: int = None, offset: int = 0):
    # optional paging for the Duplicates tab (limit 1 to 200, offset >= 0).
    # Without limit the full list is returned, as before.
    from duplicate_review import get_duplicates_by_status
    if limit is not None:
        limit = max(1, min(int(limit), 200))
    return get_duplicates_by_status(status, limit=limit, offset=max(0, int(offset or 0)))

@app.get("/api/duplicates/count")
def duplicate_count():
    from duplicate_review import get_pending_duplicate_count
    return {"pending": get_pending_duplicate_count()}

@app.get("/api/notifications/summary")
def get_notifications_summary():
    """
    One combined, lightweight endpoint for the bell icon -- three
    counts in a single call/poll rather than three separate ones.
    needs_tagging reuses the exact same AUTO_NAME_RE check the
    Persons tab itself uses to decide what counts as "unnamed", so
    this can never drift out of sync with what Needs Tagging actually
    shows. missing_locations and pending_duplicates reuse the same
    queries their own tabs already use for pagination totals.
    """
    from duplicate_review import get_pending_duplicate_count
    with get_conn() as conn:
        person_names = conn.execute("SELECT name FROM persons").fetchall()
        needs_tagging = sum(
            1 for r in person_names if r["name"] and _AUTO_NAME_RE.match(r["name"])
        )
        # same set as the Gallery's "No location" filter (the bell opens it).
        missing_locations = conn.execute(
            f"SELECT COUNT(*) as c FROM files f WHERE {_NO_LOCATION_SQL} "
            "AND f.is_deleted = 0 AND f.is_duplicate = 0 AND f.processing_status = 'indexed'"
        ).fetchone()["c"]
    return {
        "needs_tagging": needs_tagging,
        "missing_locations": missing_locations,
        "pending_duplicates": get_pending_duplicate_count(),
    }

@app.post("/api/duplicates/{file_id}/confirm")
def confirm_duplicate(file_id: int):
    from duplicate_review import confirm_duplicate as _confirm
    return _confirm(file_id)

@app.post("/api/duplicates/{file_id}/reject")
def reject_duplicate(file_id: int):
    from duplicate_review import reject_duplicate as _reject
    return _reject(file_id)

@app.get("/api/duplicates/purge-preview")
def preview_purge():
    from duplicate_review import purge_confirmed_duplicates
    return purge_confirmed_duplicates(dry_run=True)


@app.post("/api/duplicates/purge")
def purge_duplicates():
    from duplicate_review import purge_confirmed_duplicates
    return purge_confirmed_duplicates(dry_run=False)


# bulk "move every exact (SHA-256) duplicate to the Bin". Both
# start a background job and return at once; the tab polls the status.
@app.post("/api/duplicates/exact-preview")
def exact_preview():
    return background_jobs.start_exact_bin_job(dry_run=True)


@app.post("/api/duplicates/exact-bin")
def exact_bin():
    return background_jobs.start_exact_bin_job(dry_run=False)


@app.get("/api/duplicates/exact-bin/status")
def exact_bin_status():
    return background_jobs.get_exact_bin_status()


@app.post("/api/duplicates/exact-bin/cancel")
def exact_bin_cancel():
    return background_jobs.cancel_exact_bin_job()


# ---------------- PERSONS ----------------

class PersonUpdate(BaseModel):
    name: str

@app.get("/api/persons")
def list_persons():
    with get_conn() as conn:
        rows = conn.execute("""
            SELECT p.id, p.name,
                   COUNT(CASE WHEN fl.id IS NOT NULL OR f.id IS NULL THEN f.id END) as face_count,
                   MIN(CASE WHEN fl.id IS NOT NULL THEN f.id END) as sample_face_id
            FROM persons p LEFT JOIN faces f ON f.person_id = p.id AND f.is_angle = 0  -- Angles hidden
            LEFT JOIN files fl ON fl.id = f.file_id AND fl.is_deleted = 0
            GROUP BY p.id ORDER BY p.name
        """).fetchall()
        override_rows = conn.execute(
            "SELECT id, representative_face_id FROM persons WHERE representative_face_id IS NOT NULL").fetchall()
    overrides = {r["id"]: r["representative_face_id"] for r in override_rows}
    best_faces = _best_face_per_person()  # {} while the Face quality switch is off
    results = []
    for r in rows:
        d = dict(r)
        is_unnamed = bool(d["name"] and _AUTO_NAME_RE.match(d["name"]))
        if is_unnamed and d["face_count"] == 0:
            # An unnamed "Person N" with every face deleted has nothing
            # left to show or tag -- without this, it lingers forever
            # as an empty phantom card in Needs Tagging (this is the
            # actual bug: deleting a face doesn't clean up the person
            # row it leaves behind if that was their last one). A NAMED
            # person is never excluded this way, even at zero faces --
            # they may still hold relationship/family-tree data worth
            # keeping regardless of current face count.
            continue
        if d["id"] in best_faces:
            d["sample_face_id"] = best_faces[d["id"]]  # Best-quality face instead of the first one
        if d["id"] in overrides:
            d["sample_face_id"] = overrides[d["id"]]
        d["needs_tagging"] = is_unnamed
        results.append(d)
    return results

@app.post("/api/persons/{person_id}")
def update_person(person_id: int, body: PersonUpdate):
    return {"status": "saved", **rename_person(person_id, body.name)}

@app.delete("/api/persons/{person_id}")
def delete_person(person_id: int):
    """
    Deleting a person deletes and tombstones EVERY one of their faces,
    reusing delete_face()'s exact per-face logic (scoped-by-photo
    tombstone, primary-face reassignment, unnamed-orphan cleanup) --
    not just orphaning them.

    This matters because simply setting person_id = NULL on their
    faces would leave the face rows (and their embeddings) sitting in
    the database, untombstoned. The next pipeline run's clustering step
    operates on every unassigned face library-wide, and would re-
    cluster those same embeddings back together into a brand new
    "Person N" -- from the user's perspective, a deleted person
    silently reappearing every time a new batch of files was
    processed. Consistent with delete_face's established semantics:
    tombstoning is scoped per-photo, so a genuinely new, not-yet-
    processed photo of the same person later is still detected
    normally -- this isn't a blanket ban on the face ever appearing
    again, just on these specific already-processed photos silently
    resurrecting the deleted person.
    """
    with get_conn() as conn:
        face_ids = [r["id"] for r in conn.execute(
            "SELECT id FROM faces WHERE person_id = ?", (person_id,)
        ).fetchall()]

    for face_id in face_ids:
        delete_face(face_id)

    with get_conn() as conn:
        conn.execute("DELETE FROM relationships WHERE person_id = ? OR related_person_id = ?",
                     (person_id, person_id))
        conn.execute("DELETE FROM persons WHERE id = ?", (person_id,))
        # deleting the "Me" person clears the anchor (clusters go back to "choose who you are").
        conn.execute("DELETE FROM app_settings WHERE key = 'persons_anchor_id' AND value = ?",
                     (str(person_id),))
    return {"status": "deleted"}

@app.get("/api/persons/{person_id}/faces")
def list_person_faces(person_id: int, page: Optional[int] = None, page_size: int = 60, view: str = "all"):
    # With page -> one page from the server ("best" or "all"); without -> the old full list (Android, 1.03).
    if page is not None:
        from person_management import get_person_faces_page
        return get_person_faces_page(person_id, page, page_size, "best" if view == "best" else "all")
    return get_person_faces(person_id)


# ---------------- OPTIMIZE FACES ----------------
@app.get("/api/optimize-faces/status")
def optimize_faces_status():
    import person_summary
    with get_conn() as conn:
        people = conn.execute("SELECT COUNT(*) c FROM persons WHERE optimized_at IS NOT NULL").fetchone()["c"]
        slimmed = conn.execute("SELECT COUNT(*) c FROM faces WHERE slimmed = 1").fetchone()["c"]
    return {"job": person_summary.job_status(), "optimized_people": people, "slimmed_faces": slimmed,
            "min_faces": person_summary.get_min_faces()}


@app.post("/api/optimize-faces/start")
def optimize_faces_start(action: str = "optimize", dry_run: bool = True, person_id: Optional[int] = None):
    import person_summary
    try:
        return person_summary.start_job(action, dry_run=dry_run, person_id=person_id)
    except ValueError as e:
        raise HTTPException(400, str(e))


# Declared before /api/optimize-faces/{action}, which would otherwise catch it.
class MinFacesRequest(BaseModel):
    value: int


@app.post("/api/optimize-faces/min-faces")
def optimize_faces_min_faces(body: MinFacesRequest):
    import person_summary
    try:
        return {"min_faces": person_summary.set_min_faces(body.value)}
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/optimize-faces/{action}")
def optimize_faces_action(action: str):
    import person_summary
    fn = {"pause": person_summary.pause_job, "resume": person_summary.resume_job,
          "clear": person_summary.clear_job, "undo": person_summary.undo_all}.get(action)
    if fn is None:
        raise HTTPException(404, "Unknown action")
    try:
        return fn()
    except ValueError as e:
        raise HTTPException(409, str(e))


@app.post("/api/persons/{person_id}/optimize-undo")
def optimize_faces_undo_person(person_id: int):
    import person_summary
    try:
        person_summary.undo_person(person_id)
    except ValueError as e:
        raise HTTPException(409, str(e))
    return {"status": "undone", "person_id": person_id}

class SetPrimaryFaceRequest(BaseModel):
    face_id: int

@app.post("/api/persons/{person_id}/primary-face")
def set_person_primary_face(person_id: int, body: SetPrimaryFaceRequest):
    if not set_primary_face(person_id, body.face_id):
        raise HTTPException(400, "That face does not belong to this person")
    return {"status": "saved"}

@app.post("/api/faces/{face_id}/unassign")
def unassign_face(face_id: int):
    if not clear_face(face_id):
        raise HTTPException(404, "Face not found")
    return {"status": "cleared", "id": face_id}


class ReassignFaceRequest(BaseModel):
    target_name: str


@app.post("/api/faces/{face_id}/reassign")
def reassign_face_endpoint(face_id: int, body: ReassignFaceRequest):
    """
    "This isn't [Name]" -- moves this one face directly to a different
    (existing or brand new) person, atomically, without it ever passing
    through an unassigned state where automatic clustering could grab
    it and silently re-merge it back into the person it was just
    corrected away from.
    """
    result = reassign_face(face_id, body.target_name)
    if result["status"] == "error":
        raise HTTPException(400, result["message"])
    return result

@app.delete("/api/faces/{face_id}")
def remove_face(face_id: int):
    """
    Deletes this face -- and, if it's genuinely part of the pending
    Needs Tagging flow (unassigned, or in a still-unnamed "Person N"
    cluster), also finds and deletes similar-looking faces still
    sitting in OTHER unnamed clusters pending tagging. A face that
    already belongs to a NAMED person never triggers this -- deleting
    a correctly-identified person's own face shouldn't go hunting for
    "similar" faces elsewhere.
    """
    from faces import delete_face_crop_file
    result = delete_face_and_similar(face_id)
    if not result["deleted_primary"]:
        raise HTTPException(404, "Face not found")
    delete_face_crop_file(face_id)
    for c in result["cascaded"]:
        delete_face_crop_file(c["face_id"])
    return {
        "status": "deleted",
        "id": face_id,
        "also_deleted": [c["face_id"] for c in result["cascaded"]],
    }

@app.get("/api/faces/{face_id}/crop")
def get_face_crop(face_id: int):
    path = face_crop_path_for(face_id)
    if not path.exists() or path.stat().st_size == 0:
        repaired = regenerate_face_crop(face_id)
        if not repaired:
            raise HTTPException(
                404,
                "Face crop not found and could not be auto-repaired "
                "(source file may be missing). Run: python manage.py fix-face-crops"
            )
    # Same reasoning as thumbnails -- a given face_id's crop never
    # changes content, so cache it aggressively client-side.
    return FileResponse(path, media_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=86400"})


# ---------------- FACE QUALITY AND BLUR FINDER ----------------
def _best_face_per_person():
    """ {person_id: visible face with the highest quality} (covering index idx_faces_person_quality);
    {} while the Face quality switch is off, so the cards stay as in 1.03."""
    from face_quality import flag
    if not flag("face_quality"):
        return {}
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT f.person_id, f.id, MAX(f.quality) AS q FROM faces f JOIN files fl ON fl.id = f.file_id "
            "WHERE f.person_id IS NOT NULL AND f.is_angle = 0 AND f.quality IS NOT NULL AND fl.is_deleted = 0 "
            "GROUP BY f.person_id").fetchall()
    return {r["person_id"]: r["id"] for r in rows}


def _require_flag(name):
    from face_quality import flag
    if not flag(name):
        raise HTTPException(409, f"Switched off in Configuration ({name})")


@app.get("/api/face-quality/blurry-faces")
def get_blurry_faces(page: int = 1, page_size: int = 60):
    """Blurry faces review, newest first, one page at a time."""
    _require_flag("face_quality")
    page, page_size = max(1, page), min(max(1, page_size), 200)
    with get_conn() as conn:
        total = conn.execute(
            "SELECT COUNT(*) c FROM faces f JOIN files fl ON fl.id = f.file_id "
            "WHERE f.blur_state = 1 AND f.is_angle = 0 AND fl.is_deleted = 0").fetchone()["c"]
        rows = conn.execute(
            "SELECT f.id AS face_id, f.file_id, f.sharpness, f.quality, f.confidence, f.bbox, f.person_id, "
            "p.name AS person_name, fl.file_type, fl.true_datetime FROM faces f "
            "JOIN files fl ON fl.id = f.file_id LEFT JOIN persons p ON p.id = f.person_id "
            "WHERE f.blur_state = 1 AND f.is_angle = 0 AND fl.is_deleted = 0 "
            "ORDER BY f.id DESC LIMIT ? OFFSET ?", (page_size, (page - 1) * page_size)).fetchall()
    return {"total": total, "page": page, "page_size": page_size, "items": [dict(r) for r in rows]}


@app.post("/api/faces/{face_id}/not-blurry")
def post_face_not_blurry(face_id: int):
    """The user says this face is fine: blur_state 2 is never changed by a threshold or a scoring run."""
    _require_flag("face_quality")
    with get_conn() as conn:
        cur = conn.execute("UPDATE faces SET blur_state = 2 WHERE id = ?", (face_id,))
    if not cur.rowcount:
        raise HTTPException(404, "Face not found")
    return {"status": "ok", "face_id": face_id, "blur_state": 2}


class BlurThresholds(BaseModel):
    face: Optional[float] = None


@app.get("/api/face-quality/thresholds")
def get_blur_thresholds():
    from face_quality import get_thresholds, FACE_BLUR_DEFAULT
    return {**get_thresholds(), "face_default": FACE_BLUR_DEFAULT}


@app.post("/api/face-quality/thresholds")
def post_blur_thresholds(body: BlurThresholds):
    from face_quality import set_thresholds
    try:
        return set_thresholds(face=body.face)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/face-quality/job/{kind}/status")
def get_face_quality_job(kind: str):
    import face_quality
    if kind != "faces":
        raise HTTPException(404, "Unknown job")
    return face_quality.job_status(kind)


@app.post("/api/face-quality/job/{kind}/{action}")
def post_face_quality_job(kind: str, action: str):
    """Score an existing library's faces from their stored crops."""
    import face_quality
    if kind != "faces" or action not in ("start", "pause"):
        raise HTTPException(404, "Unknown job or action")
    if action == "start":
        return face_quality.start_job(kind)
    return face_quality.pause_job(kind)


@app.post("/api/files/{file_id}/enhance")
def enhance_file(file_id: int, strength: str = "medium"):
    """Sharpen. makes a candidate version for the user to check (Keep / Discard), from the newest
    kept version or the original; nothing is imported, so no new photo, faces or duplicates.
 strength=deblur is the AI motion deblur; it also needs the ai_deblur switch and the downloaded model."""
    _require_flag("blur_finder")
    import layers
    if (strength or "").lower() == "deblur":
        import deblur
        _require_flag("ai_deblur")
        if not deblur.model_present():
            raise HTTPException(409, "The AI deblur model is not downloaded (Configuration, AI deblur)")
    try:
        return layers.make_candidate(file_id, strength)
    except FileNotFoundError:
        raise HTTPException(404, "The original file is not on disk (drive unplugged?)")
    except ValueError as e:
        raise HTTPException(400, str(e))


# Rotate (no switch). angle = clockwise degrees; base = the version on screen (default the newest kept).
@app.post("/api/files/{file_id}/rotate")
def rotate_file(file_id: int, angle: int = 90, base: str = None):
    import layers
    try:
        return layers.make_rotation(file_id, angle, base)
    except FileNotFoundError:
        raise HTTPException(404, "The original file is not on disk (drive unplugged?)")
    except ValueError as e:
        raise HTTPException(400, str(e))


# ---------------- AI deblur model (downloaded once, on the user's click) ----------------
@app.get("/api/deblur/model")
def get_deblur_model():
    import deblur
    return deblur.model_status()


@app.post("/api/deblur/model/download")
def post_deblur_model_download():
    """The only network call of AI deblur; fixed address, size and SHA-256 checked."""
    _require_flag("ai_deblur")
    import deblur
    return deblur.download_model()


# ---------------- enhanced versions (layers) ----------------
@app.get("/api/files/{file_id}/layers")
def get_file_layers(file_id: int):
    import layers
    r = layers.list_layers(file_id)
    if r is None:
        raise HTTPException(404, "File not found")
    return r


@app.post("/api/files/{file_id}/layers/show")
def set_file_layer_show(file_id: int, body: dict):
    import layers
    return layers.set_show(file_id, bool(body.get("enhanced", True)))


@app.get("/api/layers/{layer_id}/image")
def get_layer_image(layer_id: int):
    import layers
    p = layers.layer_image_path(layer_id)
    if not p:
        raise HTTPException(404, "Version not found")
    return FileResponse(p, media_type="image/jpeg")


@app.get("/api/layers/{layer_id}/thumbnail")
def get_layer_thumbnail(layer_id: int):
    import layers
    p = layers.layer_thumbnail_path(layer_id)
    if not p:
        raise HTTPException(404, "Version not found")
    return FileResponse(p, media_type="image/jpeg")


@app.post("/api/layers/{layer_id}/{action}")
def post_layer_action(layer_id: int, action: str):
    import layers
    if action not in ("keep", "discard"):
        raise HTTPException(404, "Unknown action")
    r = layers.keep(layer_id) if action == "keep" else layers.discard(layer_id)
    if not r:
        raise HTTPException(409, "This version is no longer waiting for a choice")
    return r


@app.delete("/api/layers/{layer_id}")
def delete_layer(layer_id: int):
    import layers
    r = layers.bin_layer(layer_id)
    if not r:
        raise HTTPException(404, "Version not found")
    return r

@app.get("/api/files/{file_id}/faces")
def get_file_faces(file_id: int):
    """
    Every face detected in ONE specific photo/video, each with its
    current person assignment (or none, if never tagged/clustered) --
    powers the Gallery/Lightbox "Show Faces" panel, letting someone
    name, correct, or delete a face directly from the photo they're
    already looking at, rather than needing to go find it in the
    Persons tab. Naming/correcting a face here uses the exact same
    reassign_face() (POST /api/faces/{id}/reassign) the Persons tab's
    "This isn't [Name]" already uses -- one underlying operation,
    two entry points into it -- so a change made here is immediately
    reflected in the Persons tab too, not a separate, parallel record.
    """
    with get_conn() as conn:
        rows = conn.execute(
            # Hidden angle faces are not listed; each main face says how many it stands for.
            "SELECT f.id, f.person_id, p.name AS person_name, "
            "f.blur_state, "  # The panel marks blurry faces (NULL = not scored)
            "(SELECT COUNT(*) FROM faces a WHERE a.video_group_id = f.id AND a.is_angle = 1) AS hidden_angles "
            "FROM faces f LEFT JOIN persons p ON p.id = f.person_id "
            "WHERE f.file_id = ? AND f.is_angle = 0 ORDER BY f.id", (file_id,)
        ).fetchall()
    return {"faces": [dict(r) for r in rows]}

@app.post("/api/faces/run-detection")
def run_face_detection(background_tasks: BackgroundTasks):
    from faces import process_face_detection_stage
    background_tasks.add_task(process_face_detection_stage, 2000)
    return {"status": "started"}

@app.post("/api/faces/run-clustering")
def run_face_clustering(background_tasks: BackgroundTasks):
    from face_clustering import cluster_faces
    background_tasks.add_task(cluster_faces)
    return {"status": "started"}


@app.post("/api/files/{file_id}/regenerate-faces")
def regenerate_faces(file_id: int, include_previously_deleted: bool = False, det_size: int = None):
    """
    Re-runs face detection for ONE photo/video, preserving every
    already-tagged person exactly as they are -- only looks for faces
    the original pass missed. A face merely CLEARED (unassigned, not
    deleted) automatically gets a chance to re-match its person. A
    face explicitly DELETED stays gone by default (respecting that
    choice), unless include_previously_deleted=True is passed, which
    clears this file's deletion history and lets it come back fresh
    for re-tagging. Scoped to a single file, so this runs
    synchronously rather than as a background task.

    det_size: omitted (the default) uses the configured global
    detection size. An explicit value here is the High-Detail Rescan
    override, for one specific photo, up to 4096 ("4K") -- without
    changing the global default the rest of the library uses.
    """
    try:
        added = regenerate_faces_for_file(file_id, include_previously_deleted=include_previously_deleted, det_size=det_size)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"new_faces_added": added}


# "Re-scan faces in videos" -- the library run (Configuration) and one video (viewer).
class VideoRescanStart(BaseModel):
    scope: str = "untagged"   # untagged | all
    dry_run: bool = True


@app.post("/api/faces/video-rescan/start")
def post_video_rescan_start(body: VideoRescanStart):
    import video_faces
    try:
        return video_faces.start_job(scope=body.scope, dry_run=body.dry_run)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/faces/video-rescan/status")
def get_video_rescan_status():
    import video_faces
    return video_faces.get_job_status()


@app.post("/api/faces/video-rescan/pause")
def post_video_rescan_pause():
    import video_faces
    return video_faces.pause_job()


@app.post("/api/faces/video-rescan/resume")
def post_video_rescan_resume():
    import video_faces
    return video_faces.resume_job()


@app.post("/api/faces/video-rescan/stop")
def post_video_rescan_stop():
    import video_faces
    return video_faces.stop_job()


@app.post("/api/faces/video-rescan/clear")
def post_video_rescan_clear():
    import video_faces
    return video_faces.clear_finished_job()


@app.post("/api/faces/video-rescan/undo")
def post_video_rescan_undo():
    import video_faces
    return video_faces.undo_last_run()


@app.post("/api/files/{file_id}/video-rescan")
def post_one_video_rescan(file_id: int, dry_run: bool = True, redetect: bool = False, include_deleted: bool = False):
    # Include_deleted = the viewer's "bring back faces I previously deleted" box (videos too).
    import video_faces
    try:
        return video_faces.rescan_one_video(file_id, dry_run=dry_run, redetect=redetect, include_deleted=include_deleted)
    except ValueError as e:
        raise HTTPException(400, str(e))


# ---------------- RELATIONSHIPS & FAMILY TREE ----------------

@app.get("/api/relationship-types")
def get_relationship_types():
    return RELATIONSHIP_TYPES

class RelationshipCreate(BaseModel):
    related_person_id: int
    relationship_type: str
    # true = replace an existing current/former marriage tag of the
    # same pair (the client sends it after the user confirmed the 409 prompt).
    replace_current: bool = False

@app.get("/api/persons/relationships")
def list_all_relationships():
    """
    Every relationship for every person, grouped by person_id, in one
    request -- what the Persons tab actually needs, replacing what was
    previously N separate requests (one per person) fired on every
    load.
    """
    return get_all_relationships()

@app.get("/api/persons/{person_id}/relationships")
def list_relationships(person_id: int):
    return get_relationships_for_person(person_id)

@app.post("/api/persons/{person_id}/relationships")
def create_relationship(person_id: int, body: RelationshipCreate):
    try:
        add_relationship(person_id, body.related_person_id, body.relationship_type,
                         replace_current=body.replace_current)
    except RelationshipConflict as e:
        # current vs former marriage tag for the same pair -> the
        # client asks the user and resends with replace_current=true.
        raise HTTPException(409, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"status": "saved"}

@app.delete("/api/relationships/{relationship_id}")
def remove_relationship(relationship_id: int):
    delete_relationship(relationship_id)
    return {"status": "deleted"}

@app.get("/api/persons/{person_id}/family-tree")
def get_family_tree(person_id: int):
    return build_family_tree(person_id)


# ---------------- PERSONS CLUSTERS ----------------
# clusters from the "Me" anchor, plus per-person override. Literal
# routes only (no GET /api/persons/{person_id} exists that could shadow them).

class AnchorUpdate(BaseModel):
    person_id: Optional[int] = None  # None clears the anchor

class ClusterUpdate(BaseModel):
    cluster: Optional[str] = None    # None / "auto" = automatic

@app.get("/api/persons/clusters")
def list_person_clusters():
    from person_clusters import get_person_clusters
    return get_person_clusters()

@app.get("/api/settings/persons-anchor")
def get_persons_anchor():
    from person_clusters import get_anchor_id
    return {"person_id": get_anchor_id()}

@app.put("/api/settings/persons-anchor")
def put_persons_anchor(body: AnchorUpdate):
    from person_clusters import set_anchor_id
    if body.person_id is not None:
        with get_conn() as conn:
            if not conn.execute("SELECT 1 FROM persons WHERE id = ?", (body.person_id,)).fetchone():
                raise HTTPException(404, "Person not found")
    set_anchor_id(body.person_id)
    return {"person_id": body.person_id}

@app.put("/api/persons/{person_id}/cluster")
def put_person_cluster(person_id: int, body: ClusterUpdate):
    from person_clusters import set_cluster_override
    try:
        set_cluster_override(person_id, body.cluster)
    except LookupError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"status": "saved", "override": body.cluster if body.cluster not in (None, "", "auto") else None}


# ---------------- LOCATIONS ----------------

class LocationUpdate(BaseModel):
    location_text: str

@app.get("/api/locations/missing")
def get_missing_locations(page: int = 1, page_size: int = 100):
    offset = (page - 1) * page_size
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, current_path, true_datetime, file_type FROM files "
            "WHERE (gps_lat IS NULL OR gps_lon IS NULL) AND location_text IS NULL "
            "AND location_reviewed = 0 AND is_deleted = 0 AND is_duplicate = 0 "
            "LIMIT ? OFFSET ?", (page_size, offset)).fetchall()
        total = conn.execute(
            "SELECT COUNT(*) as c FROM files WHERE (gps_lat IS NULL OR gps_lon IS NULL) "
            "AND location_text IS NULL AND location_reviewed = 0 "
            "AND is_deleted = 0 AND is_duplicate = 0").fetchone()["c"]
    return {"total": total, "items": [dict(r) for r in rows]}

@app.post("/api/locations/{file_id}/dismiss")
def dismiss_missing_location(file_id: int):
    """
    "Not Now" for a file with no location -- removes it from the
    missing-location queue WITHOUT touching the file itself in any
    way (never deletes it, never sets a location). Reuses
    location_reviewed rather than a new column: the same flag already
    means "reviewed, don't keep asking" for Section 2's manually-set
    locations, and the same meaning applies here -- reviewed and
    deliberately left without one.

    This exists specifically because the file-level "Delete Photo"
    button that used to live in this queue called the exact same
    whole-file delete Gallery uses -- a missing location was never a
    real reason to delete a photo, and this replaces that action.
    """
    with get_conn() as conn:
        row = conn.execute("SELECT id FROM files WHERE id = ?", (file_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Not found")
        conn.execute(
            "UPDATE files SET location_reviewed = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (file_id,)
        )
    return {"status": "dismissed", "id": file_id}

@app.get("/api/locations/pending-review")
def get_pending_review_locations(page: int = 1, page_size: int = 100):
    """
    Files with a manually-entered location that haven't been marked
    reviewed yet -- the "Section 2" list: recently saved, editable for
    correction, until bulk-confirmed into the regular Gallery flow.

    IMPORTANT: this and bulk-review below MUST be registered before
    the /api/locations/{file_id} routes further down. FastAPI matches
    routes in registration order -- a literal path like
    "/api/locations/bulk-review" would otherwise be caught by the
    earlier {file_id} route first, with "bulk-review" failing to
    parse as an integer file_id and producing a 422 error. This bit
    the first version of this feature.
    """
    offset = (page - 1) * page_size
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, current_path, true_datetime, file_type, location_text FROM files "
            "WHERE location_is_manual = 1 AND location_reviewed = 0 "
            "AND is_deleted = 0 AND is_duplicate = 0 "
            "ORDER BY updated_at DESC LIMIT ? OFFSET ?", (page_size, offset)).fetchall()
        total = conn.execute(
            "SELECT COUNT(*) as c FROM files WHERE location_is_manual = 1 "
            "AND location_reviewed = 0 AND is_deleted = 0 AND is_duplicate = 0").fetchone()["c"]
    return {"total": total, "items": [dict(r) for r in rows]}

@app.post("/api/locations/bulk-review")
def bulk_mark_locations_reviewed():
    """
    Marks every currently-pending manually-set location as reviewed in
    one shot -- the files were always visible in Gallery regardless
    (location status was never a gate on that), so this doesn't change
    what's shown there; it just clears Section 2's review queue so it
    doesn't grow indefinitely once you're satisfied with what's in it.
    """
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE files SET location_reviewed = 1, updated_at = CURRENT_TIMESTAMP "
            "WHERE location_is_manual = 1 AND location_reviewed = 0 "
            "AND is_deleted = 0 AND is_duplicate = 0"
        )
    return {"status": "reviewed", "count": cur.rowcount}

class BulkLocationUpdate(BaseModel):
    file_ids: List[int]
    location_text: str

@app.post("/api/locations/bulk-set")
def bulk_set_location(body: BulkLocationUpdate):
    """
    Applies ONE location to MANY files at once -- for a batch of scans
    or old photos where GPS was never captured and every file in the
    batch is genuinely from the same place. Same registration-order
    requirement as /api/locations/bulk-review above: this must be
    registered before /api/locations/{file_id}, or FastAPI matches
    "bulk-set" against that route first and fails trying to parse it
    as an integer file_id.
    """
    if not body.file_ids:
        raise HTTPException(400, "No files selected")
    with get_conn() as conn:
        placeholders = ",".join("?" * len(body.file_ids))
        conn.execute(
            f"UPDATE files SET location_text = ?, location_is_manual = 1, "
            f"location_reviewed = 0, updated_at = CURRENT_TIMESTAMP "
            f"WHERE id IN ({placeholders})",
            (body.location_text, *body.file_ids)
        )
    return {"status": "saved", "count": len(body.file_ids)}

@app.post("/api/locations/{file_id}")
def set_location(file_id: int, body: LocationUpdate):
    with get_conn() as conn:
        conn.execute("UPDATE files SET location_text = ?, location_is_manual = 1, "
                     "location_reviewed = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                     (body.location_text, file_id))
    return {"status": "saved"}

@app.delete("/api/locations/{file_id}")
def clear_location(file_id: int):
    with get_conn() as conn:
        conn.execute("UPDATE files SET location_text = NULL, location_is_manual = 0, "
                     "location_reviewed = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?", (file_id,))
    return {"status": "cleared"}

# event name for one file, set from the Gallery Lightbox. At most
# EVENT_TEXT_MAX characters after trimming; an empty value clears it (NULL).
EVENT_TEXT_MAX = 30

class EventUpdate(BaseModel):
    event_text: str = ""

@app.post("/api/files/{file_id}/event")
def set_event_text(file_id: int, body: EventUpdate):
    text = (body.event_text or "").strip()
    if len(text) > EVENT_TEXT_MAX:
        raise HTTPException(400, f"Event name is limited to {EVENT_TEXT_MAX} characters.")
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE files SET event_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (text or None, file_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "File not found.")
    return {"status": "saved" if text else "cleared", "event_text": text or None}

class TrueDateUpdate(BaseModel):
    true_date: str  # "YYYY-MM-DD"

@app.post("/api/files/{file_id}/true-date")
def set_true_date(file_id: int, body: TrueDateUpdate):
    """
    Manually overrides a file's display/sort date (true_datetime) --
    for old scanned photos where the original file's own metadata
    (EXIF, filename, mtime) is missing or simply wrong, and the actual
    date is only known from context. Deliberately does NOT touch the
    original file on disk at all -- only PixKul's own internal date
    field, which is what actually drives where a photo groups and
    sorts in Gallery. date_debug is updated to record this was a
    manual override, distinct from whatever the original EXIF/
    filename/mtime-derived source was.
    """
    try:
        datetime.strptime(body.true_date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "Date must be in YYYY-MM-DD format")
    true_datetime = f"{body.true_date} 12:00:00"
    with get_conn() as conn:
        conn.execute(
            "UPDATE files SET true_datetime = ?, date_debug = 'manually set by user', "
            "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (true_datetime, file_id)
        )
    return {"status": "saved", "true_datetime": true_datetime}

# ---------------- BULK EDIT FROM A GALLERY SELECTION ----------------
# a selection is explicit ids + "everything matching" groups (the
# Gallery filter, optionally one year) - excluded ids. Only the database
# changes; original files are never opened. Every batch can be undone.

class GalleryGroup(BaseModel):
    no_location: bool = False
    year: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    q: Optional[str] = None
    person_logic: str = "and"
    file_type: Optional[str] = None
    persons: List[str] = []
    locations: List[str] = []
    events: List[str] = []

class BulkSelection(BaseModel):
    file_ids: List[int] = []
    groups: List[GalleryGroup] = []
    exclude_ids: List[int] = []

class BulkEditRequest(BulkSelection):
    kind: str                     # "date" | "location" | "event"
    value: Optional[str] = None   # preview: may be empty (count only)

def _resolve_bulk_selection(conn, body: BulkSelection):
    from bulk_edit import resolve_selection
    wheres = [_gallery_where(g.year, g.start_date, g.end_date, g.q, g.person_logic, g.file_type,
                             g.persons, g.locations, g.events, g.no_location)
              for g in body.groups]
    return resolve_selection(conn, body.file_ids, wheres, body.exclude_ids)

@app.post("/api/files/bulk-preview")
def bulk_edit_preview(body: BulkEditRequest):
    """Counts for the confirmation: how many files, and (with a value) how
    many of them currently hold a different one."""
    from bulk_edit import preview, _validate
    with get_conn() as conn:
        ids = _resolve_bulk_selection(conn, body)
        if body.value in (None, "") and body.kind != "event":
            return {"count": len(ids), "differs": None}
        try:
            value = _validate(body.kind, body.value)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return preview(conn, ids, body.kind, value)

@app.post("/api/files/bulk-edit")
def bulk_edit_apply(body: BulkEditRequest):
    from bulk_edit import apply_bulk_edit
    try:
        with get_conn() as conn:
            ids = _resolve_bulk_selection(conn, body)
            return apply_bulk_edit(conn, ids, body.kind, body.value)
    except ValueError as e:
        raise HTTPException(400, str(e))

@app.get("/api/edits/last")
def last_bulk_edit():
    from bulk_edit import last_batch
    with get_conn() as conn:
        return {"batch": last_batch(conn)}

@app.post("/api/edits/{batch_id}/undo")
def undo_bulk_edit(batch_id: int):
    from bulk_edit import undo_batch
    try:
        with get_conn() as conn:
            return undo_batch(conn, batch_id)
    except LookupError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(409, str(e))

@app.post("/api/geocode/run")
def run_geocode(background_tasks: BackgroundTasks):
    from geocoding import reverse_geocode_stage
    background_tasks.add_task(reverse_geocode_stage, 20000)
    return {"status": "started"}


# ---------------- MEMORIES ----------------

class MemoryRequest(BaseModel):
    date: str

class SearchMemoryRequest(BaseModel):
    persons: Optional[List[str]] = []
    locations: Optional[List[str]] = []
    q: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    title: Optional[str] = None
    person_logic: Optional[str] = "and"
    file_ids: Optional[List[int]] = None
    events: Optional[List[str]] = []  # *event* patterns (Create From Search)


class SelectionMemoryItem(BaseModel):
    file_id: int
    effect: Optional[str] = None
    audio_choice: Optional[str] = None


class SelectionMemoryRequest(BaseModel):
    items: List[SelectionMemoryItem]
    title: Optional[str] = None
    music_filename: Optional[str] = None

class OnThisDayRequest(BaseModel):
    month_day: Optional[str] = None

@app.get("/api/memories")
def list_memories():
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM memories ORDER BY created_at DESC").fetchall()
    return [dict(r) for r in rows]

@app.get("/api/memories/on-this-day")
def get_on_this_day(month_day: str = None):
    from memories import get_on_this_day_overview
    try:
        return get_on_this_day_overview(month_day=month_day)
    except ValueError as e:
        raise HTTPException(400, str(e))

@app.get("/api/memories/{memory_id}/video")
def get_memory_video(memory_id: int, request: Request):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM memories WHERE id = ?", (memory_id,)).fetchone()
    if not row or not row["video_path"] or not Path(row["video_path"]).exists():
        raise HTTPException(404)
    return range_requests_response(request, row["video_path"], "video/mp4")

@app.post("/api/memories/generate")
def generate_memory(body: MemoryRequest, background_tasks: BackgroundTasks):
    from memories import create_pending_memory_row, generate_memory_for_specific_date
    memory_id = create_pending_memory_row(body.date, memory_type="date")
    background_tasks.add_task(generate_memory_for_specific_date, memory_id, body.date)
    return {"status": "started", "memory_id": memory_id, "date": body.date}

@app.post("/api/memories/generate-on-this-day")
def generate_on_this_day(body: OnThisDayRequest, background_tasks: BackgroundTasks):
    from memories import create_on_this_day_jobs, generate_on_this_day_memories
    try:
        memory_jobs = create_on_this_day_jobs(month_day=body.month_day)
    except ValueError as e:
        raise HTTPException(400, str(e))
    background_tasks.add_task(generate_on_this_day_memories, memory_jobs)
    return {"status": "started", "jobs": memory_jobs}


class OnThisDayYearRequest(BaseModel):
    date: str  # YYYY-MM-DD, a specific year's On This Day date
    file_ids: List[int]


@app.post("/api/memories/generate-on-this-day-year")
def generate_on_this_day_year(body: OnThisDayYearRequest, background_tasks: BackgroundTasks):
    """
    The selection-based counterpart to generate-on-this-day above --
    generates exactly one year's memory from the user's own explicit
    pick of that year's candidate photos, rather than every file that
    matched the date automatically.
    """
    from memories import create_pending_memory_row, generate_memory_for_specific_date
    memory_id = create_pending_memory_row(f"On This Day — {body.date}", memory_type="on_this_day")
    with get_conn() as conn:
        conn.execute("UPDATE memories SET memory_date = ? WHERE id = ?", (body.date, memory_id))
    background_tasks.add_task(generate_memory_for_specific_date, memory_id, body.date, body.file_ids)
    return {"status": "started", "memory_id": memory_id}

@app.post("/api/memories/generate-from-search")
def generate_from_search(body: SearchMemoryRequest, background_tasks: BackgroundTasks):
    from memories import create_pending_memory_row, generate_memory_from_filters
    filters = {
        "persons": body.persons or [], "locations": body.locations or [],
        "q": body.q, "start_date": body.start_date, "end_date": body.end_date,
        "person_logic": body.person_logic or "and",
        "events": body.events or [],
    }
    title = body.title or "Custom Memory"
    memory_id = create_pending_memory_row(title, memory_type="search")
    background_tasks.add_task(generate_memory_from_filters, memory_id, filters, title, body.file_ids)
    return {"status": "started", "memory_id": memory_id}


@app.get("/api/memories/music-tracks")
def get_music_tracks():
    from memories import list_music_tracks
    return {"tracks": list_music_tracks()}


@app.post("/api/memories/generate-from-selection")
def generate_from_selection(body: SelectionMemoryRequest, background_tasks: BackgroundTasks):
    """
    The Memory Configurator's endpoint -- an explicit, ordered,
    manually curated list of photos/videos, each with its own optional
    effect and (for videos) audio choice, plus an optional specific
    music track. Genuinely different from generate-from-search, which
    is filter-driven and always uses automatic random effects/music.

    Available to everyone, like On This Day and Create From Search.
    """
    from memories import create_pending_memory_row, generate_memory_from_selection
    if not body.items:
        raise HTTPException(400, "No photos or videos were selected")
    title = body.title or "Custom Memory"
    items = [it.model_dump() for it in body.items]
    memory_id = create_pending_memory_row(title, memory_type="custom")
    background_tasks.add_task(generate_memory_from_selection, memory_id, items, title, body.music_filename)
    return {"status": "started", "memory_id": memory_id}

@app.delete("/api/memories/{memory_id}")
def delete_memory(memory_id: int):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM memories WHERE id = ?", (memory_id,)).fetchone()
        if row and row["video_path"] and Path(row["video_path"]).exists():
            try:
                Path(row["video_path"]).unlink()
            except Exception:
                pass
        conn.execute("DELETE FROM memories WHERE id = ?", (memory_id,))
    return {"status": "deleted"}


# One-time, at-startup opportunistic purge of anything already past
# the 30-day bin mark -- see bin_management.purge_expired()'s own
# docstring for why this is a lazy check rather than a true background
# scheduler. Wrapped defensively: a problem in bin cleanup must never
# be the reason the whole server fails to start.
try:
    from bin_management import purge_expired
    purge_expired()
    from layers import purge_stale_candidates  # Undecided Sharpen results
    purge_stale_candidates()
except Exception as e:
    print(f"[startup] Bin auto-purge check failed (server starting normally regardless): {e}")

# Serve built frontend
FRONTEND_DIST = Path(__file__).parent / "static"
if FRONTEND_DIST.exists():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="static")
