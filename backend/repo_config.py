"""
repo_config.py

Backs the Configuration tab: managing registered repository (output)
directories, the current input (polling) directory, and browsing the
real filesystem so the user can pick folders visually rather than
typing paths.

Repository semantics (per the actual design agreed on):
  - Multiple repositories can be registered over time -- e.g. once a
    drive fills up, register a new repository on a different drive
    without touching the old one.
  - Exactly ONE repository is "active" at a time: new processing runs
    organize files into the active repository, and Memory generation
    also writes there. Switching which one is active requires a
    restart (see config.py's _resolve_from_db for why).
  - A repository's PATH, once registered, can never be edited/changed
    in place -- only additional repositories can be added alongside it.
  - Existing files already organized into a repository remain exactly
    where they are regardless of which repository is later made active
    -- browsing/reading (Gallery, Persons, etc.) doesn't depend on which
    one is "active", since files are found by their stored absolute
    path, not by re-deriving a path from the active repository.
    KNOWN LIMITATION: thumbnails and face crops are located by a
    file_id-based naming convention under the repository that was
    ACTIVE at the time they were generated, not an explicitly stored
    path -- so if the active repository changes, thumbnails generated
    under a previous one won't be found by that convention anymore,
    even though the underlying files still exist on disk. Not solved
    here; would need either storing explicit thumbnail/crop paths or a
    fallback search across all registered repositories.

The input directory, by contrast, is read FRESH at the moment
processing is triggered (see background_jobs.py) -- so changing it does
NOT require a restart, unlike switching the active repository.
"""
import os
import uuid
import shutil
from pathlib import Path
from db import get_conn


def _is_writable(path: Path) -> bool:
    """
    Safely tests whether a directory can actually be written to --
    NOT just whether it exists. A read-only mount (a common case: e.g.
    macOS mounts NTFS-formatted external drives read-only by default)
    reports as an existing, healthy-looking directory right up until
    the first write attempt fails. Never raises -- any failure here
    (permission denied, read-only filesystem, drive disconnected mid-
    check, or anything else) just means "not writable".

    The probe filename includes a UUID -- NOT a fixed name. This
    matters: the Configuration tab fires fetchRepositories() and
    fetchRepositoryHealth() concurrently on load, and both
    independently call this function for the same repository. With a
    shared fixed filename, this creates a genuine race: one call's
    unlink() would remove the file the other call had just created,
    so the second call's OWN unlink() would raise FileNotFoundError
    (a subclass of OSError) on a file that already did its job --
    causing a perfectly writable, actively-in-use repository to
    intermittently report as "not writable" depending on timing. A
    unique name per call means two concurrent checks never touch the
    same file at all. missing_ok=True on unlink is kept as defensive
    redundancy against any other edge case (e.g. something else
    touching the file mid-check), not as the primary fix.
    """
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / f".pixkul_write_test_{uuid.uuid4().hex}"
        probe.write_text("ok")
        probe.unlink(missing_ok=True)
        return True
    except OSError:
        return False


def list_repositories():
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, path, label, is_active, status, created_at FROM repositories ORDER BY id"
        ).fetchall()
    results = []
    for r in rows:
        d = dict(r)
        # Live-check: does the path still actually exist on disk? This
        # is what powers the "moved/deleted repository" warning -- see
        # main.py's repository endpoints for the corresponding recovery
        # flow (marking it broken, offering to purge it and its data).
        d["path_exists"] = Path(d["path"]).is_dir()
        # Separate check: does it exist BUT can't actually be written
        # to (e.g. a read-only mount)? This looks "healthy" by
        # path_exists alone but will crash real processing the moment
        # it tries to create a file there -- caught here instead, so
        # it surfaces as a clear warning in the Configuration tab
        # rather than an unhandled OSError mid-pipeline.
        d["is_writable"] = _is_writable(Path(d["path"])) if d["path_exists"] else False

        # Disk space, for planning a new repository addition -- two
        # deliberately distinct numbers, not one blended figure:
        # - free/total/used_percent come from shutil.disk_usage(), a
        #   fast syscall reflecting the REAL state of the whole volume
        #   this repository's path lives on, independent of PixKul
        #   entirely (other data on the same drive counts too).
        # - repo_size_bytes is PixKul's own footprint specifically --
        #   summed from the database (file_size for active, non-
        #   deleted files under this repository), not a directory walk,
        #   since walking a real library's worth of files on every
        #   Configuration tab load would be needlessly slow. This is
        #   original-media size specifically; it doesn't separately
        #   account for thumbnails/face-crop/database overhead, which
        #   is normally a small fraction of a real library's total.
        if d["path_exists"]:
            try:
                usage = shutil.disk_usage(d["path"])
                d["disk_total_bytes"] = usage.total
                d["disk_free_bytes"] = usage.free
                d["disk_used_percent"] = round((usage.used / usage.total) * 100, 1) if usage.total else None
            except OSError:
                d["disk_total_bytes"] = None
                d["disk_free_bytes"] = None
                d["disk_used_percent"] = None
        else:
            d["disk_total_bytes"] = None
            d["disk_free_bytes"] = None
            d["disk_used_percent"] = None

        with get_conn() as conn:
            # A plain prefix match (path + "%") would incorrectly also
            # match a sibling directory sharing the same prefix (e.g.
            # a repository at /data/photos matching files actually
            # under /data/photos2) -- requiring a path separator right
            # after the repo's own root avoids that boundary bug.
            repo_root = d["path"].rstrip("/\\")
            size_row = conn.execute(
                "SELECT COALESCE(SUM(file_size), 0) AS total FROM files "
                "WHERE (current_path LIKE ? OR current_path LIKE ?) AND is_deleted = 0",
                (repo_root + "/%", repo_root + "\\%")
            ).fetchone()
        d["repo_size_bytes"] = size_row["total"]

        results.append(d)
    return results


def add_repository(path: str, label: str = None):
    resolved = str(Path(path).expanduser().resolve())

    if not _is_writable(Path(resolved)):
        return {
            "status": "error",
            "message": f"This location isn't writable: {resolved}. It may be a "
                       f"read-only mount (common with NTFS-formatted external "
                       f"drives on macOS) or you may lack permission here. "
                       f"Choose a different location.",
        }

    with get_conn() as conn:
        existing = conn.execute(
            "SELECT id FROM repositories WHERE path = ?", (resolved,)
        ).fetchone()
        if existing:
            return {"status": "already_registered", "id": existing["id"], "path": resolved}

        any_active = conn.execute(
            "SELECT COUNT(*) as c FROM repositories WHERE is_active = 1"
        ).fetchone()["c"]
        # The very first repository ever registered becomes active
        # automatically. Every subsequent one is registered inactive --
        # switching which one is active is a separate, deliberate step
        # (see set_active_repository), never implicit on add.
        make_active = 1 if any_active == 0 else 0

        cur = conn.execute(
            "INSERT INTO repositories (path, label, is_active, status) VALUES (?, ?, ?, 'ok')",
            (resolved, label, make_active)
        )
    return {"status": "added", "id": cur.lastrowid, "path": resolved, "is_active": bool(make_active)}


def set_active_repository(repo_id: int):
    with get_conn() as conn:
        row = conn.execute("SELECT id, path FROM repositories WHERE id = ?", (repo_id,)).fetchone()
        if not row:
            return {"status": "not_found"}
        conn.execute("UPDATE repositories SET is_active = 0")
        conn.execute("UPDATE repositories SET is_active = 1 WHERE id = ?", (repo_id,))
    return {"status": "activated", "path": row["path"],
            "note": "Restart PixKul for this change to take effect."}


def delete_repository(repo_id: int, delete_files: bool = False):
    """
    Removes a repository's registration. If delete_files is True, ALSO
    permanently deletes every DB row (files, faces, memories) whose
    current_path falls under that repository's path -- this is the
    recovery path for a repository that was accidentally moved/deleted
    outside of PixKul: since the files are already gone or unreachable,
    this cleans up the now-orphaned database records so the user can
    reprocess from a fresh repository instead of seeing broken entries
    everywhere.
    """
    with get_conn() as conn:
        row = conn.execute("SELECT path, is_active FROM repositories WHERE id = ?", (repo_id,)).fetchone()
        if not row:
            return {"status": "not_found"}

        removed_files = 0
        if delete_files:
            path_prefix = row["path"].rstrip("/\\")
            file_rows = conn.execute(
                "SELECT id FROM files WHERE current_path LIKE ?", (path_prefix + "%",)
            ).fetchall()
            file_ids = [r["id"] for r in file_rows]
            removed_files = len(file_ids)
            if file_ids:
                placeholders = ",".join("?" * len(file_ids))
                conn.execute(f"DELETE FROM faces WHERE file_id IN ({placeholders})", file_ids)
                conn.execute(f"DELETE FROM memories WHERE file_id IN ({placeholders})", file_ids)
                conn.execute(f"DELETE FROM files WHERE id IN ({placeholders})", file_ids)

        conn.execute("DELETE FROM repositories WHERE id = ?", (repo_id,))

    return {"status": "deleted", "path": row["path"], "was_active": bool(row["is_active"]),
            "files_removed": removed_files}


def check_repository_health():
    """
    Returns any registered repository that's unhealthy in either of two
    distinct ways -- each surfaced with its own reason so the
    Configuration tab can show an accurate message and the right
    recovery option:
      - "missing": the path no longer exists on disk at all (moved,
        deleted, or an external drive that's simply not connected
        right now).
      - "read-only": the path exists but can't actually be written to
        (e.g. a read-only mount) -- this looks fine by existence alone
        but would otherwise crash real processing the moment it tries
        to create a file there.
    """
    unhealthy = []
    for r in list_repositories():
        if not r["path_exists"]:
            unhealthy.append({**r, "reason": "missing"})
        elif not r["is_writable"]:
            unhealthy.append({**r, "reason": "read-only"})
    return unhealthy


def get_input_directory():
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'input_directory'"
        ).fetchone()
    return row["value"] if row else None


def set_input_directory(path: str):
    resolved = str(Path(path).expanduser().resolve())
    if not Path(resolved).is_dir():
        raise ValueError(f"Not a directory (or doesn't exist): {resolved}")
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('input_directory', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (resolved,)
        )
    return {"status": "saved", "path": resolved}


DEFAULT_SLIDESHOW_DURATION = 4  # seconds per photo, when never explicitly set


def get_slideshow_duration():
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'slideshow_duration'"
        ).fetchone()
    return int(row["value"]) if row else DEFAULT_SLIDESHOW_DURATION


def set_slideshow_duration(seconds: int):
    if seconds < 1 or seconds > 60:
        raise ValueError("Slide duration must be between 1 and 60 seconds")
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('slideshow_duration', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(seconds),)
        )


def get_show_thumbnail_tags():
    """
    Whether Gallery thumbnails show their location/person tag chips at
    all. A simple on/off switch rather than trying to cleverly fit a
    variable, unbounded number of tags into a fixed-size thumbnail --
    on shows everything (however many rows that takes), off shows
    nothing on the thumbnail itself; opening the photo in Lightbox
    always shows every tag either way, since that view was never
    space-constrained.
    """
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'show_thumbnail_tags'"
        ).fetchone()
    return row["value"] == "1" if row else True


def set_show_thumbnail_tags(enabled: bool):
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('show_thumbnail_tags', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ("1" if enabled else "0",)
        )
    return {"status": "saved"}


DEFAULT_MAX_FILES_PER_MEMORY = 25


def get_max_files_per_memory():
    """
    The hard cap on how many photos/videos a single memory video can be
    built from. Without a limit, an unbounded file count sent into
    video generation can consume enough memory and CPU to make the
    server unresponsive or crash it outright -- rendering cost scales
    with file count, and nothing upstream otherwise bounds how large
    that count can get (a broad search or a large date range can
    easily match thousands of files). Applies identically to all three
    generation paths (On This Day, Create From Search, Memory
    Configurator) -- there's no reason for the limit to differ by
    which screen triggered it, since the underlying rendering cost per
    file is the same regardless of how the file list was assembled.
    """
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'max_files_per_memory'"
        ).fetchone()
    if not row:
        return DEFAULT_MAX_FILES_PER_MEMORY
    try:
        return max(1, int(row["value"]))
    except (TypeError, ValueError):
        return DEFAULT_MAX_FILES_PER_MEMORY


def set_max_files_per_memory(value: int):
    if value < 1:
        raise ValueError("Must be at least 1")
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('max_files_per_memory', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(value),)
        )
    return {"status": "saved", "value": value}


# Feature flags: a small, generic mechanism for optional/advanced
# features that stay hidden until explicitly turned on from
# Configuration -- built specifically so High-Detail Rescan (below)
# has a real, working example, but written to extend to future
# features without re-architecting anything. Each flag has a stable
# key (used in app_settings and the API, never renamed once shipped,
# since a renamed key would silently reset anyone who'd already
# enabled it back to the default) plus a human label and default
# state shown to the UI -- the UI never hardcodes labels or defaults
# itself, so adding a new flag here is the only change needed for it
# to show up correctly in Configuration.
FEATURE_FLAGS = {
    "high_detail_rescan": {
        "label": "High-Detail Rescan option in the photo/video viewer",
        "default": False,
    },
    # Shared on/off switch for the Android app's automatic upload. Off by default: nothing is sent
    # by itself until the user switches it on here or in the phone's Configuration screen.
    "android_auto_upload": {
        "label": "Automatic upload from the Android app",
        "default": False,
    },
    # Face quality and blur finder, each off until switched on in Configuration (1.03 behaviour when off).
    "face_quality": {
        "label": "Face quality: sharpest face shown, best face on person cards, Blurry faces review",
        "default": False,
    },
    "sharp_video_frames": {
        "label": "Sharp video frames: use the sharpest of the next few frames when reading videos",
        "default": False,
    },
    "blurry_faces_ungrouped": {
        "label": "Keep blurry faces out of automatic grouping and name matching",
        "default": False,
    },
    "blur_finder": {
        "label": "Blur finder: Sharpen (new copy) in the photo viewer",
        "default": False,
    },
    # Off until switched on in Configuration.
    "optimize_faces": {
        "label": "Optimize faces for people with many faces",
        "default": False,
    },
    "slim_extra_faces": {
        "label": "Free disk space: slim the extra faces of optimized people",
        "default": False,
    },
    # AI motion deblur (local NAFNet model, downloaded once from Configuration); off by default.
    "ai_deblur": {
        "label": "AI deblur: remove motion blur with a local AI model (downloads about 92 MB once)",
        "default": False,
    },
    # QR code on the desktop for the phone app (on by default).
    "phone_qr_code": {
        "label": "QR code for the phone app",
        "default": True,
    },
    # The computer's IP address in the Gallery banner and beside the QR code (off by default; a TV needs it).
    "show_ip_address": {
        "label": "Show IP address",
        "default": False,
    },
}


def get_feature_flags():
    """Every known flag, with its current state -- default if never explicitly set."""
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT key, value FROM app_settings WHERE key LIKE 'feature_flag_%'"
        ).fetchall()
    stored = {r["key"][len("feature_flag_"):]: r["value"] == "1" for r in rows}
    return {
        name: {
            "label": meta["label"],
            "enabled": stored.get(name, meta["default"]),
        }
        for name, meta in FEATURE_FLAGS.items()
    }


def set_feature_flag(name: str, enabled: bool):
    if name not in FEATURE_FLAGS:
        raise ValueError(f"Unknown feature flag: {name}")
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (f"feature_flag_{name}", "1" if enabled else "0")
        )
    return {"status": "saved", "flag": name, "enabled": enabled}


# The detection input resolution InsightFace resizes every photo/video
# frame down to before running its detector. Larger catches smaller
# faces more reliably (crucial for dense group photos, where each face
# occupies a much smaller fraction of the frame) but takes longer per
# file -- CPU-only, so this cost is paid on every photo processed
# while this setting is active, not just the ones that need it.
# 640 (the long-standing default, unchanged unless explicitly raised)
# is fastest and matches everyday 1-4 person photos well; higher
# values trade bulk-processing speed for catching more faces in dense
# group shots.
FACE_DETECTION_SIZE_CHOICES = [640, 800, 1024, 1280]
DEFAULT_FACE_DETECTION_SIZE = 640


def get_face_detection_size():
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'face_detection_size'"
        ).fetchone()
    return int(row["value"]) if row else DEFAULT_FACE_DETECTION_SIZE


def set_face_detection_size(size: int):
    if size not in FACE_DETECTION_SIZE_CHOICES:
        raise ValueError(f"Face detection size must be one of {FACE_DETECTION_SIZE_CHOICES}")
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('face_detection_size', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(size),)
        )
    return {"status": "saved", "size": size}



# Frames read per video when looking for faces (see video_faces.sample_frame_indices for the rule).
VIDEO_FACE_FRAMES_CHOICES = [8, 30, 60, 120]
DEFAULT_VIDEO_FACE_FRAMES = 60


def get_video_face_frames():
    """The "Video faces" setting; the default when never set or when a stored value is not a choice."""
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key = 'video_face_frames'").fetchone()
    try:
        value = int(row["value"]) if row else DEFAULT_VIDEO_FACE_FRAMES
    except (TypeError, ValueError):
        return DEFAULT_VIDEO_FACE_FRAMES
    return value if value in VIDEO_FACE_FRAMES_CHOICES else DEFAULT_VIDEO_FACE_FRAMES


def set_video_face_frames(frames: int):
    """Saves the "Video faces" setting; ValueError for a value outside the choices."""
    if frames not in VIDEO_FACE_FRAMES_CHOICES:
        raise ValueError(f"Video faces must be one of {VIDEO_FACE_FRAMES_CHOICES}")
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('video_face_frames', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(frames),)
        )
    return {"status": "saved", "frames": frames}

def browse_directory(path: str = None):
    """
    Lists the subdirectories of `path` for the folder-browser UI. With
    no path given, returns sensible starting points: available drives
    on Windows, or common root locations on Mac/Linux.
    """
    if not path:
        return {"path": None, "parent": None, "entries": _starting_points()}

    p = Path(path)
    if not p.is_dir():
        raise ValueError(f"Not a directory: {path}")

    entries = []
    try:
        for child in sorted(p.iterdir(), key=lambda x: x.name.lower()):
            if child.is_dir() and not child.name.startswith("."):
                try:
                    # Permission check -- skip folders we can't actually list,
                    # rather than showing them and failing when clicked.
                    next(child.iterdir(), None)
                    entries.append({"name": child.name, "path": str(child)})
                except PermissionError:
                    continue
    except PermissionError:
        raise ValueError(f"Permission denied: {path}")

    parent = str(p.parent) if p.parent != p else None
    return {"path": str(p), "parent": parent, "entries": entries}


def _starting_points():
    if os.name == "nt":
        import string
        drives = []
        for letter in string.ascii_uppercase:
            drive = f"{letter}:\\"
            if Path(drive).exists():
                drives.append({"name": drive, "path": drive})
        return drives
    else:
        candidates = [Path.home(), Path("/Volumes"), Path("/mnt"), Path("/media"), Path("/")]
        return [{"name": str(c), "path": str(c)} for c in candidates if c.exists()]
