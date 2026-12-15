"""
On-demand playback copies. Nothing is converted until a video is
opened; the copy is reused afterwards.
"""
import queue
import subprocess
import threading
from pathlib import Path

from config import BROWSER_PLAYABLE_VIDEO_EXT, FFMPEG_PATH, THUMB_DIR
from debug_logger import log_file

PROXY_DIR = THUMB_DIR.parent / "proxies"

_lock = threading.Lock()
_queue = queue.Queue()
_pending = set()
_failed = {}
_worker = None


def needs_copy(path) -> bool:
    return Path(path).suffix.lower() not in BROWSER_PLAYABLE_VIDEO_EXT


def proxy_path(file_id: int) -> Path:
    return PROXY_DIR / f"{file_id // 1000:04d}" / f"{file_id}.pixkul_gen.mp4"


def _command(src, tmp):
    return [FFMPEG_PATH, "-y", "-loglevel", "error", "-i", str(src),
            "-map", "0:v:0", "-map", "0:a:0?",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
            # Square pixels at the real display shape (DVD is stored 720x576 at 16:9 or 4:3).
            "-vf", "scale=trunc(iw*sar/2)*2:trunc(ih/2)*2,setsar=1",
            "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(tmp)]


def _run(file_id, src):
    dest = proxy_path(file_id)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.stem + ".part.mp4")
    try:
        r = subprocess.run(_command(src, tmp), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False)
        if r.returncode != 0 or not tmp.exists() or tmp.stat().st_size == 0:
            raise RuntimeError((r.stderr or b"").decode("utf-8", "replace")[-400:] or f"ffmpeg exit {r.returncode}")
        tmp.replace(dest)
        log_file("playback", src, "OK", f"playback copy made for file id={file_id}")
    except Exception as e:
        _failed[file_id] = str(e)
        log_file("playback", src, "ERROR", f"playback copy failed: {e}")
        try:
            if tmp.exists():
                tmp.unlink()
        except Exception:
            pass


def _loop():
    while True:
        file_id, src = _queue.get()
        try:
            _run(file_id, src)
        finally:
            with _lock:
                _pending.discard(file_id)


def status(file_id: int, src) -> str:
    """direct = play the original; ready = copy exists; preparing; failed.
    Asking for a missing copy starts its conversion."""
    global _worker
    if not needs_copy(src):
        return "direct"
    if proxy_path(file_id).exists():
        return "ready"
    with _lock:
        if file_id in _pending:
            return "preparing"
        if file_id in _failed:
            return "failed"
        _pending.add(file_id)
        if _worker is None or not _worker.is_alive():
            _worker = threading.Thread(target=_loop, name="playback-proxy", daemon=True)
            _worker.start()
    _queue.put((file_id, str(src)))
    return "preparing"


def retry(file_id: int) -> None:
    _failed.pop(file_id, None)


def remove(file_id: int) -> None:
    try:
        p = proxy_path(file_id)
        if p.exists():
            p.unlink()
    except Exception:
        pass
