"""
debug_logger.py

Optional, off-by-default per-file debug logging across every pipeline
stage. When enabled, every file processed at every stage (metadata,
hashing, dedup, organize, thumbnails, geocoding, face detection) gets
its own line in a log file -- what happened, and why, for that
specific file. This is the thing to turn on when something needs
troubleshooting (a file silently failing a stage, an unexpected
duplicate flag, etc.) without wading back through terminal scrollback.

Off by default: this adds real overhead (a log line per file per
stage) that isn't worth paying on every normal run.

--------------------------------------------------------------------
HOW TO ENABLE (two ways, pick whichever is easier) -----------------
--------------------------------------------------------------------

1) EASIEST -- for anyone, no terminal needed:
   Create an empty file named exactly:
       DEBUG_MODE
   directly inside the PixKul install folder (next to manage.py).
   No file extension, no content needed -- just its presence turns
   debug logging on. Delete the file (or rename it) to turn it back
   off.

2) For terminal/advanced users:
   Set the environment variable PIXKUL_DEBUG=1 before running:
       Windows (PowerShell):  $env:PIXKUL_DEBUG="1"
       Mac/Linux:              export PIXKUL_DEBUG=1
   Then run `python manage.py run` as usual. This only applies to
   that terminal session unless set permanently.

Either way, when enabled, a new log file is created for that run at:
    data/logs/pixkul_debug_<YYYYMMDD_HHMMSS>.log
and the console prints its exact path at startup so it's easy to find.
--------------------------------------------------------------------
"""
import os
import re
import logging
from datetime import datetime
from config import BASE_DIR, DATA_DIR

_logger = None
_log_path = None


def is_debug_enabled():
    """
    Re-checks the flag file (and env var) every call, deliberately not
    cached -- a single Path.exists() call costs microseconds, and NOT
    re-checking would mean the Configuration tab's debug-mode checkbox
    could only ever take effect after a full server restart, which
    defeats the point of it being a live UI toggle.
    """
    flag_file = BASE_DIR / "DEBUG_MODE"
    return flag_file.exists() or os.environ.get("PIXKUL_DEBUG") == "1"


def set_debug_enabled(enabled: bool):
    """
    Programmatic equivalent of manually creating/deleting the
    DEBUG_MODE flag file -- what the Configuration tab's checkbox
    actually calls. Reuses the exact same mechanism documented above
    for manual/terminal use, rather than introducing a second,
    separate way to control this.
    """
    flag_file = BASE_DIR / "DEBUG_MODE"
    if enabled:
        flag_file.touch(exist_ok=True)
    else:
        flag_file.unlink(missing_ok=True)


def list_debug_logs(limit=5):
    """
    The most recent debug log files, newest first, each with a
    timestamp (parsed from the file's own name, which is how
    _init_logger() names them) and size. Powers the Configuration
    tab's debug-log list -- download/delete act on exactly these
    files, by name, nothing else in data/logs/.
    """
    log_dir = DATA_DIR / "logs"
    if not log_dir.exists():
        return []
    files = sorted(
        log_dir.glob("pixkul_debug_*.log"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )[:limit]
    result = []
    for f in files:
        stat = f.stat()
        result.append({
            "filename": f.name,
            "created_at": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
            "size_bytes": stat.st_size,
        })
    return result


def _is_safe_debug_log_filename(filename: str) -> bool:
    """
    Validates a user-supplied filename before it's used to build a
    filesystem path for download/delete -- the download and delete
    endpoints take a filename directly from the URL, so this is the
    one thing standing between that and a path-traversal read/delete
    of an arbitrary file elsewhere on disk. Deliberately strict: only
    the exact naming pattern _init_logger() itself produces is
    accepted, nothing looser.
    """
    return bool(re.fullmatch(r"pixkul_debug_\d{8}_\d{6}\.log", filename))


def get_log_path():
    return _log_path


def _init_logger():
    global _logger, _log_path
    if _logger is not None:
        return _logger

    log_dir = DATA_DIR / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    _log_path = log_dir / f"pixkul_debug_{timestamp}.log"

    logger = logging.getLogger("pixkul_debug")
    logger.setLevel(logging.DEBUG)
    logger.propagate = False
    handler = logging.FileHandler(_log_path, encoding="utf-8")
    handler.setFormatter(logging.Formatter(
        "%(asctime)s | %(message)s", datefmt="%Y-%m-%d %H:%M:%S"
    ))
    logger.addHandler(handler)
    _logger = logger

    print(f"  [debug] Debug mode is ON -- per-file log: {_log_path}")
    return _logger


def log_file(stage: str, file_path, status: str, detail: str = ""):
    """
    Records one line for one file at one stage. Safe to call even
    when debug mode is off -- it's a single boolean check and returns
    immediately, so leaving these calls in place across the codebase
    costs effectively nothing on a normal run.

    stage:  short stage name, e.g. "metadata", "hashing", "dedup",
            "organize", "thumbnail", "geocode", "faces"
    status: "OK", "SKIPPED", "ERROR", "FLAGGED_DUPLICATE", etc.
    detail: free-text specifics -- the reason, the error message,
            the destination path, whatever's useful for that stage.
    """
    if not is_debug_enabled():
        return
    logger = _init_logger()
    line = f"[{stage.upper():9}] [{status:9}] {file_path}"
    if detail:
        line += f" -- {detail}"
    logger.debug(line)


def log_summary(stage: str, message: str):
    """One-off summary line for a stage (e.g. batch totals), not tied
    to a specific file. Same on/off behavior as log_file()."""
    if not is_debug_enabled():
        return
    logger = _init_logger()
    logger.debug(f"[{stage.upper():9}] [SUMMARY  ] {message}")
