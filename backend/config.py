import shutil
import sqlite3
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

DATA_DIR = BASE_DIR / "data"
_DEFAULT_INPUT_DIR = DATA_DIR / "input"
_DEFAULT_REPO_ROOT = DATA_DIR / "repository"
DB_DIR = DATA_DIR / "db"
DB_PATH = str(DB_DIR / "repository.db")


def _resolve_from_db():
    """
    Reads the currently ACTIVE repository path and the configured input
    directory from the database, falling back to the original fixed
    defaults (data/input, data/repository) if the database file, the
    repositories/app_settings tables, or any rows in them don't exist
    yet -- this keeps a completely fresh install working exactly as
    before, with no Configuration tab interaction required.

    Queries SQLite directly rather than importing db.py: db.py imports
    DB_PATH from this module, so importing db.py here would create a
    circular import.

    Resolved ONCE, at server startup (module import time) -- switching
    the active repository, or adding a new one, requires a restart to
    take effect. This mirrors how several other PixKul settings already
    work, and avoids needing every module that derives a path from
    REPO_ROOT (thumbnails, face crops, memories, and more) to switch
    from a simple constant to a function call on every use.

    Includes retry logic for a specific timing case: this runs at
    module import time, which happens before main.py's own top-level
    init_db() call. On an established install (not a fresh one), this
    can race a lock still held by the previous server process's SQLite
    connection if it hasn't fully released yet. A few short retries
    handle that transient case; a genuinely fresh install (no db file,
    no tables yet) fails fast on the first attempt and falls back
    immediately, since retrying can't fix a case where the tables
    don't exist yet.
    """
    import time

    input_dir = _DEFAULT_INPUT_DIR
    repo_root = _DEFAULT_REPO_ROOT
    resolved_from = "default (no active repository found)"

    last_error = None
    for attempt in range(3):
        try:
            conn = sqlite3.connect(DB_PATH, timeout=5)
            conn.row_factory = sqlite3.Row
            try:
                row = conn.execute(
                    "SELECT path FROM repositories WHERE is_active = 1 LIMIT 1"
                ).fetchone()
                if row and row["path"]:
                    repo_root = Path(row["path"])
                    resolved_from = f"database (active repository: {repo_root})"

                row = conn.execute(
                    "SELECT value FROM app_settings WHERE key = 'input_directory'"
                ).fetchone()
                if row and row["value"]:
                    input_dir = Path(row["value"])
            finally:
                conn.close()
            last_error = None
            break
        except sqlite3.OperationalError as e:
            # The specific, retry-worthy case: "database is locked" from a
            # previous process's connection not yet fully released. Not
            # logged per-attempt -- only the final outcome matters.
            last_error = e
            if attempt < 2:
                time.sleep(0.5)
        except Exception as e:
            # Anything else (file genuinely doesn't exist, tables don't
            # exist yet, etc.) -- a fresh install, not a race. No point
            # retrying something retrying can't fix.
            last_error = e
            break

    if last_error is not None:
        print(f"[config] Could not read active repository from the database "
              f"({last_error}) -- falling back to the default location. If "
              f"this wasn't a fresh install, restart the server; if it keeps "
              f"happening, this is worth reporting.")
    print(f"[config] Resolved repository from {resolved_from}")

    return input_dir, repo_root


INPUT_DIR, REPO_ROOT = _resolve_from_db()

DUPLICATE_DIR = REPO_ROOT / "__duplicates__"
UNRESOLVED_DIR = REPO_ROOT / "__unresolved__"
DELETED_DIR = REPO_ROOT / "__deleted__"
INCOMING_DIR = REPO_ROOT / "incoming"
THUMB_DIR = REPO_ROOT / ".repo_meta" / "thumbnails"
MEMORIES_DIR = REPO_ROOT / ".repo_meta" / "memories"
FACE_CROPS_DIR = REPO_ROOT / ".repo_meta" / "face_crops"

TOOLS_DIR = BASE_DIR / "tools"
MUSIC_DIR = BASE_DIR / "music"


def _find_tool(exe_name: str, bundled_filename: str) -> str:
    found = shutil.which(exe_name)
    if found:
        return found
    bundled = TOOLS_DIR / bundled_filename
    if bundled.exists():
        return str(bundled)
    return exe_name


EXIFTOOL_PATH = _find_tool("exiftool", "exiftool.exe")
FFMPEG_PATH = _find_tool("ffmpeg", "ffmpeg.exe")

# every picture and video type ExifTool (13.x) reads that is a photo or
# a video. Grouped by how PixKul shows them; SUPPORTED_EXT is their union.
# Pictures Pillow / pillow-heif can decode:
IMAGE_EXT = {
    ".jpg", ".jpeg", ".jpe", ".png", ".heic", ".heif", ".hif", ".bmp", ".dib",
    ".tif", ".tiff", ".gif", ".webp", ".avif", ".jp2", ".j2k", ".jpf", ".jpx", ".mpo",
}
# Camera RAW: shown from the JPEG preview embedded in the file (media_formats.py).
RAW_EXT = {
    ".dng", ".cr2", ".cr3", ".crw", ".nef", ".nrw", ".arw", ".srf", ".sr2", ".raf",
    ".orf", ".rw2", ".rwl", ".pef", ".srw", ".x3f", ".3fr", ".erf", ".kdc", ".dcr",
    ".mrw", ".mos", ".mef", ".iiq", ".gpr",
}
# Videos browsers play as they are (Lightbox, slideshow, Android viewer):
BROWSER_PLAYABLE_VIDEO_EXT = {".mp4", ".m4v", ".mov", ".webm"}
# Every video; the ones not above get a playback copy (playback_proxy.py).
VIDEO_EXT = BROWSER_PLAYABLE_VIDEO_EXT | {
    ".avi", ".mkv", ".3gp", ".3g2", ".3gpp", ".vob", ".mpg", ".mpeg", ".m2v",
    ".mts", ".m2ts", ".m2t", ".ts", ".wmv", ".asf", ".flv", ".f4v", ".ogv",
    ".divx", ".dv", ".qt",
}
# is_image() covers RAW too (a RAW photo is a photo: thumbnails, pHash, faces).
IMAGE_EXT = IMAGE_EXT | RAW_EXT
SUPPORTED_EXT = IMAGE_EXT | VIDEO_EXT

PHASH_THRESHOLD = 5
DATETIME_BUCKET_SECONDS = 5

SERVER_HOST = "0.0.0.0"
SERVER_PORT = 8000


def ensure_directories():
    """
    Creates every directory PixKul needs. Returns a list of (path,
    error) for any that couldn't be created -- NEVER raises. This
    matters: ensure_directories() runs at the top of virtually every
    CLI command, including server startup. If the active repository
    points somewhere unwritable (a read-only mount is a real, common
    case -- e.g. macOS mounts NTFS-formatted external drives read-only
    by default) and this raised, the server would never even start,
    locking the user out of the Configuration tab they'd need to fix
    it. Letting startup continue with a clear warning instead is the
    only way that recovery path stays reachable.
    """
    failures = []
    for d in [DATA_DIR, INPUT_DIR, REPO_ROOT, DB_DIR, DUPLICATE_DIR,
              UNRESOLVED_DIR, DELETED_DIR, INCOMING_DIR, THUMB_DIR,
              MEMORIES_DIR, FACE_CROPS_DIR, MUSIC_DIR]:
        try:
            d.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            failures.append((d, e))
    return failures
