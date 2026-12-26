"""
Enhanced versions of a photo, kept as layers of the one photo.

A layer is only a picture file plus a file_layers row: it never gets a files
row, so it is not counted and not compared by Duplicates. Date, place, people
and event always come from the original. The original file is only read.
A version can also be a rotation, and every kept version is scanned
once for faces; a new face found there is added to the same files row.
"""
import hashlib
import shutil
import subprocess
import threading  # Background face scan of a kept version
from datetime import datetime, timedelta
from pathlib import Path

import cv2

from db import get_conn
from config import REPO_ROOT

LAYER_DIR = REPO_ROOT / ".repo_meta" / "enhanced"
LAYER_THUMB_DIR = LAYER_DIR / "thumbnails"
# Unsharp mask amount for each strength; "medium" is the Sharpen (1.6 / -0.6).
STRENGTHS = {"light": 0.35, "medium": 0.6, "strong": 1.0}
# "deblur" = AI motion deblur (deblur.py); stored in the same strength column, no schema change.
METHODS = tuple(STRENGTHS) + ("deblur",)
# Clockwise turns (degrees) -> cv2.rotate code. The 'rotate' method is stored in the strength column;
# file_layers.rotation holds the net turn of a version against the original's upright picture.
ROTATIONS = {90: cv2.ROTATE_90_CLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_COUNTERCLOCKWISE}


def _sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _p(row):
    """The layer file. Only the file name is trusted, so a moved library (repath) still finds it."""
    return LAYER_DIR / Path(str(row["path"]).replace("\\", "/")).name if row["path"] else None


def _row(conn, layer_id):
    return conn.execute("SELECT * FROM file_layers WHERE id = ?", (layer_id,)).fetchone()


def newest_kept(conn, file_id):
    return conn.execute("SELECT * FROM file_layers WHERE file_id = ? AND status = 'kept' ORDER BY id DESC LIMIT 1",
                        (file_id,)).fetchone()


def _remove_files(row):
    for p in (_p(row), LAYER_THUMB_DIR / f"{row['id']}.jpg"):
        if p is not None and p.exists():
            try:
                p.unlink()
            except Exception as e:
                print(f"  [layers] could not delete {p}: {e}")


def make_candidate(file_id, strength="medium"):
    """
    Writes a candidate picture for the user to check. Source = the newest kept version (Enhance again) or the
    original. Earlier undecided candidates of this photo are removed first. Returns the candidate's details.
    """
    strength = (strength or "medium").lower()
    if strength not in METHODS:
        raise ValueError("strength must be light, medium, strong or deblur")
    from faces import load_image_bgr
    with get_conn() as conn:
        f = conn.execute("SELECT id, current_path, file_type FROM files WHERE id = ? AND is_deleted = 0",
                         (file_id,)).fetchone()
        if not f or f["file_type"] != "image":
            raise ValueError("only photos can be sharpened")
        for old in conn.execute("SELECT * FROM file_layers WHERE file_id = ? AND status = 'candidate'",
                                (file_id,)).fetchall():
            _remove_files(old)
            conn.execute("DELETE FROM file_layers WHERE id = ?", (old["id"],))
        base = newest_kept(conn, file_id)
    original = Path(f["current_path"])
    if not original.exists():
        raise FileNotFoundError(str(original))
    if base is not None and _p(base) and _p(base).exists():
        src, source = _p(base), f"layer:{base['id']}"
    else:
        src, source = original, "original"

    before = _sha(original)
    img = load_image_bgr(str(src))
    if img is None:
        raise ValueError("this photo could not be read")
    if strength == "deblur":  # AI motion deblur instead of the unsharp mask
        import deblur
        out = deblur.run(img)
    else:
        amount = STRENGTHS[strength]
        blur = cv2.GaussianBlur(img, (0, 0), 2.0)
        out = cv2.addWeighted(img, 1 + amount, blur, -amount, 0)
    # An enhancement of a turned version is turned the same way (needed for face boxes and crops).
    rotation = int(base["rotation"] or 0) if source != "original" else 0
    return _write_candidate(file_id, original, before, out, strength, source, rotation,
                            base["id"] if base is not None else None)


def _write_candidate(file_id, original, before, out, strength, source, rotation, base_layer_id):
    """The candidate writer shared by make_candidate() and make_rotation()."""
    LAYER_DIR.mkdir(parents=True, exist_ok=True)
    with get_conn() as conn:
        cur = conn.execute("INSERT INTO file_layers (file_id, kind, strength, source, status, rotation) "
                           "VALUES (?, 'enhanced', ?, ?, 'candidate', ?)", (file_id, strength, source, rotation))
        layer_id = cur.lastrowid
    dest = LAYER_DIR / f"{file_id}_{layer_id}.jpg"
    tmp = LAYER_DIR / f"{file_id}_{layer_id}.tmp.jpg"
    cv2.imwrite(str(tmp), out, [cv2.IMWRITE_JPEG_QUALITY, 95])
    try:
        from config import EXIFTOOL_PATH
        # Metadata always from the original (date, GPS, camera); orientation cleared, the pixels are upright.
        subprocess.run([EXIFTOOL_PATH, "-q", "-q", "-overwrite_original", "-TagsFromFile", str(original),
                        "-all:all", "-Orientation=", str(tmp)], check=True, capture_output=True, timeout=60)
    except Exception as e:
        print(f"  [layers] metadata not copied to {dest.name}: {e}")
    shutil.move(str(tmp), str(dest))
    if _sha(original) != before:  # never expected: the original is only read
        raise RuntimeError("the original changed while sharpening")
    with get_conn() as conn:
        conn.execute("UPDATE file_layers SET path = ?, sha256 = ? WHERE id = ?", (str(dest), _sha(dest), layer_id))
    return {"status": "candidate", "layer_id": layer_id, "file_id": file_id, "strength": strength,
            "source": source, "base_layer_id": base_layer_id, "rotation": rotation}


def make_rotation(file_id, angle, base=None):
    """
    A candidate turned by `angle` degrees clockwise (90, 180, 270) from the picture the user sees:
    base None / "newest" = the newest kept version (or the original when there is none), "original", or the id
    of a kept version of this photo. The picture is read upright (EXIF applied by load_image_bgr), so the turn
    is relative to the screen. If that picture is itself a rotation, the pixels come from its own source with
    the combined angle, so a photo is never re-encoded twice for turning alone.
    """
    try:
        angle = int(angle)
    except (TypeError, ValueError):
        angle = 0
    if angle not in ROTATIONS:
        raise ValueError("angle must be 90, 180 or 270")
    from faces import load_image_bgr
    with get_conn() as conn:
        f = conn.execute("SELECT id, current_path, file_type FROM files WHERE id = ? AND is_deleted = 0",
                         (file_id,)).fetchone()
        if not f or f["file_type"] != "image":
            raise ValueError("only photos can be rotated")
        if base in (None, "", "newest"):
            b = newest_kept(conn, file_id)
        elif base == "original":
            b = None
        else:
            try:
                b = _row(conn, int(base))
            except (TypeError, ValueError):
                b = None
            if not b or b["file_id"] != file_id or b["status"] != "kept":
                raise ValueError("that version is not a kept version of this photo")
        if b is not None and not (_p(b) and _p(b).exists()):
            b = None  # file gone (drive moved?): turn the original, as make_candidate does
        target = ((int(b["rotation"] or 0) if b is not None else 0) + angle) % 360
        # The picture whose pixels are turned: a rotation's own source, so turns add up without re-encoding.
        pix = b
        if b is not None and b["strength"] == "rotate":
            src_ref = b["source"] or "original"
            if src_ref == "original":
                pix = None
            elif src_ref.startswith("layer:"):
                r = _row(conn, int(src_ref.split(":", 1)[1]))
                if r is not None and _p(r) and _p(r).exists():
                    pix = r
        for old in conn.execute("SELECT * FROM file_layers WHERE file_id = ? AND status = 'candidate'",
                                (file_id,)).fetchall():
            _remove_files(old)
            conn.execute("DELETE FROM file_layers WHERE id = ?", (old["id"],))
    turn = (target - (int(pix["rotation"] or 0) if pix is not None else 0)) % 360
    if turn == 0:
        raise ValueError("That turns the photo back to how it was before, so there is nothing new to keep.")
    original = Path(f["current_path"])
    if not original.exists():
        raise FileNotFoundError(str(original))
    src = _p(pix) if pix is not None else original
    source = f"layer:{pix['id']}" if pix is not None else "original"
    before = _sha(original)
    img = load_image_bgr(str(src))
    if img is None:
        raise ValueError("this photo could not be read")
    out = cv2.rotate(img, ROTATIONS[turn])
    return _write_candidate(file_id, original, before, out, "rotate", source, target,
                            b["id"] if b is not None else None)


def keep(layer_id):
    """Candidate -> kept. The photo then shows its newest version (show_enhanced = 1)."""
    with get_conn() as conn:
        row = _row(conn, layer_id)
        if not row or row["status"] != "candidate":
            return None
        conn.execute("UPDATE file_layers SET status = 'kept', created_at = CURRENT_TIMESTAMP, face_scan = 'pending' "
                     "WHERE id = ?", (layer_id,))
        conn.execute("UPDATE files SET show_enhanced = 1 WHERE id = ?", (row["file_id"],))
    start_face_scan(layer_id)  # New faces on the kept version join the photo (background)
    return {"status": "kept", "layer_id": layer_id, "file_id": row["file_id"]}


def discard(layer_id):
    """Candidate -> gone (file and row). Nothing else changes."""
    with get_conn() as conn:
        row = _row(conn, layer_id)
        if not row or row["status"] != "candidate":
            return None
        _remove_files(row)
        conn.execute("DELETE FROM file_layers WHERE id = ?", (layer_id,))
    return {"status": "discarded", "layer_id": layer_id}


def bin_layer(layer_id):
    """Kept -> binned (restorable for 30 days). The original and its other versions are untouched."""
    with get_conn() as conn:
        row = _row(conn, layer_id)
        if not row or row["status"] != "kept":
            return None
        conn.execute("UPDATE file_layers SET status = 'binned', binned_at = CURRENT_TIMESTAMP WHERE id = ?",
                     (layer_id,))
    # Faces found on this version stay. The crops follow the newest kept version.
    _recut_if_turned(row["file_id"])
    return {"status": "binned", "layer_id": layer_id, "file_id": row["file_id"]}


def restore_layer(layer_id):
    with get_conn() as conn:
        row = _row(conn, layer_id)
        if not row or row["status"] != "binned":
            return None
        conn.execute("UPDATE file_layers SET status = 'kept', binned_at = NULL WHERE id = ?", (layer_id,))
    _recut_if_turned(row["file_id"])
    return {"status": "restored", "layer_id": layer_id, "file_id": row["file_id"]}


def purge_layer(layer_id, only_binned=True):
    with get_conn() as conn:
        row = _row(conn, layer_id)
        if not row or (only_binned and row["status"] != "binned"):
            return False
        _remove_files(row)
        conn.execute("DELETE FROM file_layers WHERE id = ?", (layer_id,))
    return True


def purge_for_file(file_id):
    """Every layer of a photo that is purged from the Bin goes with it."""
    with get_conn() as conn:
        ids = [r["id"] for r in conn.execute("SELECT id FROM file_layers WHERE file_id = ?", (file_id,))]
    for lid in ids:
        purge_layer(lid, only_binned=False)
    return len(ids)


def set_show(file_id, enhanced):
    with get_conn() as conn:
        conn.execute("UPDATE files SET show_enhanced = ? WHERE id = ?", (1 if enhanced else 0, file_id))
    return {"file_id": file_id, "show_enhanced": bool(enhanced)}


def list_layers(file_id):
    """Kept versions, newest first, and which one the photo shows (None = the original)."""
    with get_conn() as conn:
        f = conn.execute("SELECT show_enhanced FROM files WHERE id = ?", (file_id,)).fetchone()
        if not f:
            return None
        # Rotation (net clockwise turn) for the label, face_scan for the "faces found" note.
        rows = conn.execute("SELECT id, strength, source, created_at, rotation, face_scan FROM file_layers "
                            "WHERE file_id = ? AND status = 'kept' ORDER BY id DESC", (file_id,)).fetchall()
    layers = [dict(r) for r in rows]
    show = f["show_enhanced"] != 0
    return {"file_id": file_id, "show_enhanced": show, "layers": layers,
            "shown_layer_id": layers[0]["id"] if (show and layers) else None}


def shown_layer(file_id):
    """The kept version the photo shows, or None (no layer, or Show: Original)."""
    with get_conn() as conn:
        f = conn.execute("SELECT show_enhanced FROM files WHERE id = ?", (file_id,)).fetchone()
        if not f or f["show_enhanced"] == 0:
            return None
        row = newest_kept(conn, file_id)
    if row is None or not _p(row) or not _p(row).exists():
        return None
    return row


def shown_path(file_id, current_path):
    """Path used for display, slideshow and memories: the shown version, else the original."""
    row = shown_layer(file_id)
    return str(_p(row)) if row is not None else current_path


def layer_info(file_ids):
    """{file_id: (number of kept versions, shown layer id or None)} for a Gallery page."""
    if not file_ids:
        return {}
    marks = ",".join("?" * len(file_ids))
    with get_conn() as conn:
        rows = conn.execute(
            f"SELECT l.file_id, COUNT(*) AS n, MAX(l.id) AS newest, f.show_enhanced FROM file_layers l "
            f"JOIN files f ON f.id = l.file_id WHERE l.status = 'kept' AND l.file_id IN ({marks}) "
            f"GROUP BY l.file_id", list(file_ids)).fetchall()
    return {r["file_id"]: (r["n"], r["newest"] if r["show_enhanced"] != 0 else None) for r in rows}


def layer_image_path(layer_id):
    with get_conn() as conn:
        row = _row(conn, layer_id)
    if not row or not _p(row) or not _p(row).exists():
        return None
    return str(_p(row))


def layer_thumbnail_path(layer_id):
    """400 px thumbnail of a layer, made on first use."""
    path = layer_image_path(layer_id)
    if not path:
        return None
    dest = LAYER_THUMB_DIR / f"{layer_id}.jpg"
    if not dest.exists():
        from PIL import Image
        LAYER_THUMB_DIR.mkdir(parents=True, exist_ok=True)
        with Image.open(path) as img:
            img = img.convert("RGB")
            img.thumbnail((400, 400))
            img.save(dest, "JPEG", quality=85)
    return dest


def list_binned_layers():
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT l.id AS layer_id, l.file_id, l.binned_at, l.strength, f.original_path, f.true_datetime "
            "FROM file_layers l JOIN files f ON f.id = l.file_id WHERE l.status = 'binned' "
            "ORDER BY l.binned_at DESC").fetchall()
    out = []
    now = datetime.utcnow()
    for r in rows:
        d = dict(r)
        name = Path(d.pop("original_path") or f"file id={d['file_id']}").name
        # A rotation is named as such in the Bin.
        d["filename"] = f"{name} ({'rotated' if d.get('strength') == 'rotate' else 'enhanced'} version)"
        d["file_type"] = "image"
        try:
            age = (now - datetime.strptime(d["binned_at"], "%Y-%m-%d %H:%M:%S")).total_seconds() / 86400
            d["days_remaining"] = max(0, round(30 - age))
        except (TypeError, ValueError):
            d["days_remaining"] = 0
        out.append(d)
    return out


def purge_expired_layers(days=30):
    with get_conn() as conn:
        ids = [r["id"] for r in conn.execute(
            "SELECT id FROM file_layers WHERE status = 'binned' AND binned_at < datetime('now', ?)",
            (f"-{int(days)} days",))]
    for lid in ids:
        purge_layer(lid)
    return len(ids)


def purge_all_binned_layers():
    with get_conn() as conn:
        ids = [r["id"] for r in conn.execute("SELECT id FROM file_layers WHERE status = 'binned'")]
    for lid in ids:
        purge_layer(lid)
    return len(ids)


def purge_stale_candidates(hours=24):
    """Candidates nobody kept or discarded (the viewer was closed) are removed at start-up."""
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM file_layers WHERE status = 'candidate' AND created_at < datetime('now', ?)",
                            (f"-{int(hours)} hours",)).fetchall()
        for r in rows:
            _remove_files(r)
            conn.execute("DELETE FROM file_layers WHERE id = ?", (r["id"],))
    return len(rows)


# ---------------- face boxes between the original and a turned version; face scan ----------------
def box_to_original(box, rotation, vw, vh):
    """A box [x1, y1, x2, y2] on a version turned `rotation` degrees clockwise (size vw x vh) -> the original's
    upright picture. Faces are always stored in the original's coordinates."""
    x1, y1, x2, y2 = [float(v) for v in box]
    r = int(rotation or 0) % 360
    if r == 90:     # version (u, v) = (H - y, x); H = vw
        pts = [(v, vw - u) for u, v in ((x1, y1), (x2, y2))]
    elif r == 180:  # (u, v) = (W - x, H - y)
        pts = [(vw - u, vh - v) for u, v in ((x1, y1), (x2, y2))]
    elif r == 270:  # (u, v) = (y, W - x); W = vh
        pts = [(vh - v, u) for u, v in ((x1, y1), (x2, y2))]
    else:
        return [x1, y1, x2, y2]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return [min(xs), min(ys), max(xs), max(ys)]


def box_to_version(box, rotation, ow, oh):
    """The inverse: a box on the original's upright picture (size ow x oh) -> the version turned `rotation`."""
    x1, y1, x2, y2 = [float(v) for v in box]
    r = int(rotation or 0) % 360
    if r == 90:
        pts = [(oh - y, x) for x, y in ((x1, y1), (x2, y2))]
    elif r == 180:
        pts = [(ow - x, oh - y) for x, y in ((x1, y1), (x2, y2))]
    elif r == 270:
        pts = [(y, ow - x) for x, y in ((x1, y1), (x2, y2))]
    else:
        return [x1, y1, x2, y2]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return [min(xs), min(ys), max(xs), max(ys)]


def crop_source(file_id):
    """(path, rotation) of the newest kept version when it is turned (Q7: upright face crops), else None."""
    with get_conn() as conn:
        row = newest_kept(conn, file_id)
    if row is None or not int(row["rotation"] or 0) or not _p(row) or not _p(row).exists():
        return None
    return str(_p(row)), int(row["rotation"])


def _recut_if_turned(file_id):
    """Re-cut the photo's face crops when any of its versions is turned (the crop source may have changed)."""
    with get_conn() as conn:
        turned = conn.execute("SELECT 1 FROM file_layers WHERE file_id = ? AND rotation != 0 AND status != 'candidate' "
                              "LIMIT 1", (file_id,)).fetchone()
    if turned:
        try:
            from faces import recut_face_crops_for_file
            recut_face_crops_for_file(file_id)
        except Exception as e:
            print(f"  [layers] face crops of file {file_id} not re-cut: {e}")


_scan_lock = threading.Lock()  # one version face scan at a time (the face model is shared)


def _scan_worker(layer_id):
    state = "error"
    try:
        with _scan_lock:
            from faces import scan_layer_faces
            added = scan_layer_faces(layer_id)
            state = f"done:{added}"
            with get_conn() as conn:
                row = _row(conn, layer_id)
            if row is not None:
                _recut_if_turned(row["file_id"])
        print(f"  [layers] face scan of version {layer_id}: {added} new face(s)")
    except Exception as e:
        print(f"  [layers] face scan of version {layer_id} failed: {type(e).__name__}: {e}")
    with get_conn() as conn:
        conn.execute("UPDATE file_layers SET face_scan = ? WHERE id = ?", (state, layer_id))


def start_face_scan(layer_id):
    """Scan a kept version for faces in the background (one at a time)."""
    threading.Thread(target=_scan_worker, args=(layer_id,), daemon=True, name=f"layer-faces-{layer_id}").start()
