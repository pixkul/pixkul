"""
Face quality, and the Sharpen helper for photos.

Sharpness is the variance of the Laplacian of a grey copy scaled to a fixed
size (112 px for a face box), so big and small faces are compared on the
same scale: a small face is enlarged to 112 px and therefore scores low,
which is what makes it look soft on a person card too.
"""
import json
import threading
import time
from pathlib import Path

import cv2
import numpy as np

from db import get_conn

FACE_SIZE = 112
# Below this a face counts as blurry (112 px scale). Set from the test library: sharp video faces score
# about 100-300, motion-blurred ones under 40. Changeable in Configuration (face_blur_threshold).
FACE_BLUR_DEFAULT = 40.0
# A face box narrower than this (pixels in the original frame) is too small to be useful and counts as blurry.
MIN_FACE_WIDTH = 40
# Sharpness at which the quality's sharpness factor reaches 1.
FACE_SHARP_GOOD = 150.0
# Sharp video frames: each sampled frame index i is replaced by the sharpest of i .. i + SHARP_WINDOW - 1.
SHARP_WINDOW = 5

_FLAG_KEYS = ("face_quality", "sharp_video_frames", "blurry_faces_ungrouped", "blur_finder")


def flag(name):
    """One/049/050 switch from Configuration (repo_config.FEATURE_FLAGS). Off when anything fails."""
    try:
        from repo_config import get_feature_flags
        return bool(get_feature_flags().get(name, {}).get("enabled", False))
    except Exception:
        return False


def _setting(key, default):
    try:
        with get_conn() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
        return float(row["value"]) if row else default
    except (TypeError, ValueError):
        return default


def get_thresholds():
    return {"face": _setting("face_blur_threshold", FACE_BLUR_DEFAULT)}


def set_thresholds(face=None):
    with get_conn() as conn:
        for key, value in (("face_blur_threshold", face),):
            if value is None:
                continue
            value = float(value)
            if not (0 < value < 10000):
                raise ValueError("threshold must be between 0 and 10000")
            conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?) "
                         "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, str(value)))
        # A new face threshold re-marks every scored face that the user did not mark by hand (blur_state 2 stays).
        if face is not None:
            _remark_faces(conn, float(face))
    return get_thresholds()


def _remark_faces(conn, face_threshold):
    rows = conn.execute("SELECT id, bbox, sharpness FROM faces WHERE sharpness IS NOT NULL "
                        "AND COALESCE(blur_state, 0) != 2").fetchall()
    updates = [(1 if is_blurry(r["sharpness"], _bbox_width(r["bbox"]), face_threshold) else 0, r["id"]) for r in rows]
    conn.executemany("UPDATE faces SET blur_state = ? WHERE id = ?", updates)


# ---------------------------------------------------------------------
# Measures
# ---------------------------------------------------------------------
def _laplacian_var(grey):
    return float(cv2.Laplacian(grey, cv2.CV_64F).var())


def _bbox_width(bbox):
    try:
        if isinstance(bbox, str):
            bbox = [float(v) for v in bbox.split(",")]
        return max(0.0, float(bbox[2]) - float(bbox[0]))
    except Exception:
        return 0.0


def face_sharpness(frame_bgr, bbox):
    """Sharpness of the face box (no padding) cut from the original frame, on a 112 px grey copy."""
    h, w = frame_bgr.shape[:2]
    x1, y1, x2, y2 = [int(round(float(v))) for v in bbox]
    x1, y1, x2, y2 = max(0, x1), max(0, y1), min(w, x2), min(h, y2)
    if x2 - x1 < 2 or y2 - y1 < 2:
        return 0.0
    box = cv2.cvtColor(frame_bgr[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
    interp = cv2.INTER_AREA if (x2 - x1) > FACE_SIZE else cv2.INTER_LINEAR
    return _laplacian_var(cv2.resize(box, (FACE_SIZE, FACE_SIZE), interpolation=interp))


def crop_sharpness(crop_path, padding_ratio=0.3):
    """
    Sharpness from a stored 200 px face crop (existing faces). The crop holds the box plus padding_ratio on each
    side squeezed into a square (faces.save_face_crop), so the face is the middle 1 / (1 + 2 x padding) of it.
    Approximate where the padding was cut by the frame edge; good enough to flag blurry faces.
    """
    img = cv2.imread(str(crop_path), cv2.IMREAD_GRAYSCALE)
    if img is None:
        return None
    n = img.shape[0]
    m = int(round(n * padding_ratio / (1 + 2 * padding_ratio)))
    inner = img[m:n - m, m:n - m] if n - 2 * m > 8 else img
    return _laplacian_var(cv2.resize(inner, (FACE_SIZE, FACE_SIZE), interpolation=cv2.INTER_AREA))


def frame_sharpness(frame_bgr, width=640):
    """Whole-frame sharpness on a grey copy at most `width` px wide (sharp-frame picking)."""
    h, w = frame_bgr.shape[:2]
    grey = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    if w > width:
        grey = cv2.resize(grey, (width, max(1, int(h * width / w))), interpolation=cv2.INTER_AREA)
    return _laplacian_var(grey)




def yaw_of(face):
    """Head turn in degrees from insightface's 1k3d68 model (face.pose = pitch, yaw, roll); None if absent."""
    try:
        pose = face.get("pose") if hasattr(face, "get") else getattr(face, "pose", None)
        return None if pose is None else float(pose[1])
    except Exception:
        return None


def quality(sharpness, confidence, width, yaw=None):
    """0..1: sharpness x confidence x size x head turn (1 up to 30 degrees, down to 0.5 at 75 degrees)."""
    s = min(1.0, max(0.0, float(sharpness or 0)) / FACE_SHARP_GOOD)
    size = min(1.0, max(0.0, float(width or 0)) / 80.0)
    pose = 1.0
    if yaw is not None:
        a = abs(float(yaw))
        pose = 1.0 if a <= 30 else max(0.5, 1.0 - 0.5 * (a - 30) / 45.0)
    return round(s * float(confidence or 0) * size * pose, 4)


def is_blurry(sharpness, width, threshold=None):
    if threshold is None:
        threshold = get_thresholds()["face"]
    return float(sharpness or 0) < threshold or float(width or 0) < MIN_FACE_WIDTH


def face_columns(face, frame_bgr, threshold=None, enabled=None):
    """(sharpness, quality, yaw, blur_state) for a new detection; all None while the Face quality switch is off.
    enabled: the switch as already read by the caller (None = read it here)."""
    if enabled is None:
        enabled = flag("face_quality")
    if not enabled:
        return None, None, None, None
    try:
        sharp = face_sharpness(frame_bgr, face.bbox)
        width = _bbox_width(face.bbox)
        yaw = yaw_of(face)
        return (round(sharp, 2), quality(sharp, face.det_score, width, yaw), None if yaw is None else round(yaw, 1),
                1 if is_blurry(sharp, width, threshold) else 0)
    except Exception as e:
        print(f"  [face-quality] could not score a face: {e}")
        return None, None, None, None


def pick_sharp_frames(cap, sample_indices, total_frames):
    """
    Sharp video frames: for each sampled index i, read frames i .. i + SHARP_WINDOW - 1 (never into the next
    sample) and keep the sharpest. Yields (frame index, frame). Only called while sharp_video_frames is on.
    """
    nxt = list(sample_indices[1:]) + [total_frames]
    for idx, stop in zip(sample_indices, nxt):
        end = min(int(stop), int(idx) + SHARP_WINDOW, total_frames)
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(idx))
        best, best_i, best_s = None, None, -1.0
        for i in range(int(idx), max(int(idx) + 1, end)):
            ret, frame = cap.read()
            if not ret or frame is None:
                break
            s = frame_sharpness(frame)
            if s > best_s:
                best, best_i, best_s = frame, i, s
        if best is not None:
            yield best_i, best


# ---------------------------------------------------------------------
# Sharpen (new copy)
# ---------------------------------------------------------------------
def sharpen_copy(file_id):
    """
    Blur finder: unsharp mask (radius 2, amount 0.6) written as <name>_enhanced.jpg next to the original, with the
    original's metadata copied by ExifTool. The original is only read; its SHA-256 is checked before and after.
    The copy goes into the Input Directory and is imported the normal way, so the organizer files it next to the
    original (same date and camera). Orientation is cleared because the pixels are already upright.
    """
    import hashlib
    import shutil
    from faces import load_image_bgr
    with get_conn() as conn:
        row = conn.execute("SELECT id, current_path, file_type FROM files WHERE id = ? AND is_deleted = 0",
                           (file_id,)).fetchone()
    if not row or row["file_type"] != "image":
        raise ValueError("only photos can be sharpened")
    src = Path(row["current_path"])
    if not src.exists():
        raise FileNotFoundError(str(src))

    def sha(p):
        h = hashlib.sha256()
        with open(p, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()

    before = sha(src)
    img = load_image_bgr(str(src))
    if img is None:
        raise ValueError("this photo could not be read")
    blur = cv2.GaussianBlur(img, (0, 0), 2.0)
    out = cv2.addWeighted(img, 1.6, blur, -0.6, 0)
    from config import INPUT_DIR
    input_dir = Path(INPUT_DIR)
    input_dir.mkdir(parents=True, exist_ok=True)
    name = f"{src.stem}_enhanced.jpg"
    dest = input_dir / name
    n = 2
    while dest.exists():
        dest = input_dir / f"{src.stem}_enhanced_{n}.jpg"
        n += 1
    tmp = dest.with_suffix(".tmp.jpg")
    cv2.imwrite(str(tmp), out, [cv2.IMWRITE_JPEG_QUALITY, 95])
    try:
        import subprocess
        from config import EXIFTOOL_PATH
        # Date, GPS, camera and the rest copied from the original; the original itself is only read.
        subprocess.run([EXIFTOOL_PATH, "-q", "-q", "-overwrite_original", "-TagsFromFile", str(src), "-all:all",
                        "-Orientation=", str(tmp)], check=True, capture_output=True, timeout=60)
    except Exception as e:
        print(f"  [face-quality] metadata not copied to {dest.name}: {e}")
    shutil.move(str(tmp), str(dest))
    after = sha(src)
    if before != after:  # never expected: the original is only read
        raise RuntimeError("the original changed while sharpening")
    return {"status": "ok", "saved_as": dest.name, "path": str(dest), "original_sha256": before}


# ---------------------------------------------------------------------
# Scoring jobs for an existing library (resumable, pausable)
# ---------------------------------------------------------------------
_JOBS = {"faces": "face_quality_job"}
_lock = threading.Lock()
_state = {}
_threads = {}


def _empty(kind):
    return {"kind": kind, "status": "idle", "total": 0, "processed": 0, "last_id": 0, "flagged": 0,
            "started_at": None, "finished_at": None, "error": None}


def _load(kind):
    if kind in _state:
        return _state[kind]
    st = _empty(kind)
    try:
        with get_conn() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (_JOBS[kind],)).fetchone()
        if row:
            st.update(json.loads(row["value"]))
            if st["status"] == "running":
                st["status"] = "paused"  # the program stopped during a run: it carries on from last_id
    except Exception:
        pass
    _state[kind] = st
    return st


def _save(kind):
    with get_conn() as conn:
        conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?) "
                     "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (_JOBS[kind], json.dumps(_state[kind])))


def job_status(kind):
    with _lock:
        return dict(_load(kind))


def _todo_sql(kind):
    return "FROM faces WHERE sharpness IS NULL AND id > ?"


def start_job(kind):
    if kind not in _JOBS:
        raise ValueError("unknown job")
    if not flag("face_quality" if kind == "faces" else "blur_finder"):
        return {"status": "blocked", "reason": "switched off in Configuration"}
    with _lock:
        st = _load(kind)
        if st["status"] == "running":
            return dict(st)
        if st["status"] != "paused":
            st.clear()
            st.update(_empty(kind))
            st["started_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        with get_conn() as conn:
            remaining = conn.execute("SELECT COUNT(*) c " + _todo_sql(kind), (st["last_id"],)).fetchone()["c"]
        st["total"] = st["processed"] + remaining
        st["status"] = "running"
        _save(kind)
    t = threading.Thread(target=_run, args=(kind,), daemon=True)
    _threads[kind] = t
    t.start()
    return job_status(kind)


def pause_job(kind):
    with _lock:
        st = _load(kind)
        if st["status"] == "running":
            st["status"] = "pausing"
            _save(kind)
    return job_status(kind)


def _repository_present():
    try:
        from config import REPO_ROOT
        return Path(REPO_ROOT).is_dir()
    except Exception:
        return True


def _run(kind):
    from faces import face_crop_path_for, regenerate_face_crop
    threshold = get_thresholds()["face"]
    try:
        while True:
            with _lock:
                st = _load(kind)
                if st["status"] != "running":
                    if st["status"] == "pausing":
                        st["status"] = "paused"
                        _save(kind)
                    return
            if not _repository_present():
                with _lock:
                    st["status"], st["error"] = "paused", "repository not found (drive unplugged?)"
                    _save(kind)
                return
            cols = "id, bbox, confidence, yaw, blur_state"
            with get_conn() as conn:
                rows = conn.execute(f"SELECT {cols} " + _todo_sql(kind) + " ORDER BY id LIMIT 200",
                                    (st["last_id"],)).fetchall()
            if not rows:
                with _lock:
                    st["status"], st["finished_at"] = "done", time.strftime("%Y-%m-%dT%H:%M:%S")
                    _save(kind)
                print(f"  [face-quality] {kind} scoring done: {st['processed']} scored, {st['flagged']} blurry")
                return
            updates = []
            for r in rows:
                crop = face_crop_path_for(r["id"])
                if not crop.exists() or crop.stat().st_size == 0:
                    try:
                        regenerate_face_crop(r["id"])  # same repair as GET /api/faces/{id}/crop
                    except Exception:
                        pass
                s = crop_sharpness(crop) if crop.exists() else None
                if s is None:
                    s = 0.0  # no crop to measure: counted as not sharp, so it shows up for review
                w = _bbox_width(r["bbox"])
                blurry = 1 if is_blurry(s, w, threshold) else 0
                state = 2 if r["blur_state"] == 2 else blurry
                updates.append((round(s, 2), quality(s, r["confidence"], w, r["yaw"]), state, r["id"]))
                st["flagged"] += 1 if state == 1 else 0
            with get_conn() as conn:
                conn.executemany("UPDATE faces SET sharpness = ?, quality = ?, blur_state = ? WHERE id = ?", updates)
            with _lock:
                st["processed"] += len(rows)
                st["last_id"] = rows[-1]["id"]
                _save(kind)
    except Exception as e:
        with _lock:
            st = _load(kind)
            st["status"], st["error"] = "paused", f"{type(e).__name__}: {e}"
            _save(kind)
        print(f"  [face-quality] {kind} scoring stopped: {e}")
