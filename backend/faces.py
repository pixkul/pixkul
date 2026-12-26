import cv2
import numpy as np
from pathlib import Path
from PIL import Image
from insightface.app import FaceAnalysis
from db import get_conn
from config import FACE_CROPS_DIR
from thumbnails import GENERATED_MARKER
from debug_logger import log_file, log_summary

_face_app = None
_current_det_size = None
_heif_registered = False


def get_face_app(det_size=640):
    """
    The FaceAnalysis instance is a genuine singleton -- its model
    weights are loaded from disk exactly once, the first time this is
    called, regardless of what det_size is requested. Only the
    detector's configured INPUT resolution changes on a re-prepare
    (re-calling .prepare() with a different det_size), which is cheap
    compared to a full reload -- so re-preparing is only actually done
    when the requested size differs from whatever's currently
    configured, not on every single call. During normal bulk
    processing this means zero extra re-prepares at all, since the
    configured global size stays constant across the whole batch; it
    only re-prepares when a High-Detail Rescan explicitly requests a
    different size, and again when normal processing resumes
    afterward.
    """
    global _face_app, _current_det_size
    if _face_app is None:
        _face_app = FaceAnalysis(name="buffalo_l", providers=["CPUExecutionProvider"])
        _face_app.prepare(ctx_id=0, det_size=(det_size, det_size))
        _current_det_size = det_size
    elif det_size != _current_det_size:
        _face_app.prepare(ctx_id=0, det_size=(det_size, det_size))
        _current_det_size = det_size
    return _face_app


def _ensure_heif_support():
    global _heif_registered
    if not _heif_registered:
        import pillow_heif
        pillow_heif.register_heif_opener()
        _heif_registered = True


def load_image_bgr(path):
    """
    Loads an image as BGR. Falls back to Pillow+HEIF for formats
    OpenCV cannot decode natively (e.g. iPhone HEIC photos).

    Defensive check: rejects suspiciously tiny files outright (< 4KB)
    before attempting to decode them -- catches AppleDouble/junk files
    that might slip through with a real media extension.
    """
    try:
        if Path(path).stat().st_size < 4096:
            return None
    except Exception:
        return None

    # RAW goes straight to its embedded preview (cv2 can read a RAW's
    # tiny TIFF thumbnail and report success); other pictures as before.
    from media_formats import is_raw, open_image
    img = None if is_raw(path) else cv2.imread(str(path))
    if img is not None:
        return img
    try:
        _ensure_heif_support()
        with open_image(path) as pil_img:
            pil_img = pil_img.convert("RGB")
            rgb = np.array(pil_img)
            return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    except Exception:
        return None


def _open_video(path):
    """
    Opens a video for frame reading with its rotation metadata
    applied (CAP_PROP_ORIENTATION_AUTO), so a portrait phone video stored
    sideways yields upright frames. Detection and get_video_frame_bgr()
    must both use this: a face crop is cut from the stored bbox, which is
    only valid on a frame with the same orientation it was detected on.
    Input: a path. Returns a cv2.VideoCapture (check isOpened()).
    """
    cap = cv2.VideoCapture(str(path))
    if cap.isOpened():
        cap.set(cv2.CAP_PROP_ORIENTATION_AUTO, 1)
    return cap


def get_video_frame_bgr(path, position_ratio=0.15):
    # Upright frames, matching detect_faces_in_video().
    cap = _open_video(path)
    if not cap.isOpened():
        return None
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    if total_frames <= 0:
        cap.release()
        return None
    target_idx = int(total_frames * position_ratio)
    cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
    ret, frame = cap.read()
    cap.release()
    return frame if ret else None


def face_crop_path_for(face_id: int) -> Path:
    """Fallback-aware, same reasoning as thumbnail_path_for() -- see there."""
    bucket = f"{face_id // 1000:04d}"
    marked = FACE_CROPS_DIR / bucket / f"{face_id}{GENERATED_MARKER}.jpg"
    if marked.exists():
        return marked
    legacy = FACE_CROPS_DIR / bucket / f"{face_id}.jpg"
    if legacy.exists():
        return legacy
    return marked


def delete_face_crop_file(face_id: int):
    try:
        path = face_crop_path_for(face_id)
        if path.exists():
            path.unlink()
    except Exception as e:
        print(f"  [faces] Could not delete crop file for face_id={face_id}: {e}")


def save_face_crop(frame_bgr, bbox, face_id: int, padding_ratio=0.3, size=200):
    try:
        h, w = frame_bgr.shape[:2]
        x1, y1, x2, y2 = bbox
        bw, bh = x2 - x1, y2 - y1
        pad_x, pad_y = int(bw * padding_ratio), int(bh * padding_ratio)
        x1 = max(0, int(x1) - pad_x)
        y1 = max(0, int(y1) - pad_y)
        x2 = min(w, int(x2) + pad_x)
        y2 = min(h, int(y2) + pad_y)
        crop = frame_bgr[y1:y2, x1:x2]
        if crop.size == 0:
            return False
        crop = cv2.resize(crop, (size, size), interpolation=cv2.INTER_AREA)
        dest = face_crop_path_for(face_id)
        dest.parent.mkdir(parents=True, exist_ok=True)
        # cv2.imwrite can't write custom EXIF tags, so the final save
        # goes through PIL instead, specifically to carry the same
        # Make=PixKul defense-in-depth marker thumbnails.py writes --
        # see GENERATED_MARKER's docstring for the full reasoning.
        crop_rgb = cv2.cvtColor(crop, cv2.COLOR_BGR2RGB)
        pil_img = Image.fromarray(crop_rgb)
        exif = Image.Exif()
        exif[271] = "PixKul"
        pil_img.save(str(dest), "JPEG", quality=90, exif=exif)
        return True
    except Exception as e:
        print(f"  [faces] Could not save crop for face_id={face_id}: {e}")
        return False


def regenerate_face_crop(face_id: int):
    with get_conn() as conn:
        # Frame_index = the frame a video face was found on (crop cut from that frame).
        # file_id too, to find the photo's newest turned version.
        row = conn.execute("""
            SELECT f.id, f.file_id, f.bbox, f.frame_index, fl.current_path, fl.file_type
            FROM faces f JOIN files fl ON fl.id = f.file_id
            WHERE f.id = ?
        """, (face_id,)).fetchone()

    if not row or not row["current_path"] or not Path(row["current_path"]).exists():
        return False

    try:
        stored_bbox = [int(x) for x in row["bbox"].split(",")]
    except Exception:
        return False

    if row["file_type"] == "image":
        # From the newest kept version when it is turned (upright crop); box mapped onto it.
        frame, stored_bbox = _image_crop_frame(row["file_id"], row["current_path"], stored_bbox)
    elif row["file_type"] == "video" and row["frame_index"] is not None:
        frame = _read_video_frame_at(row["current_path"], row["frame_index"])  # The face's own frame
    elif row["file_type"] == "video":
        frame = get_video_frame_bgr(row["current_path"])
    else:
        frame = None

    if frame is None:
        return False

    return save_face_crop(frame, stored_bbox, face_id)


def _image_crop_frame(file_id, current_path, bbox, frame=None, source=False):
    """(picture, box on it) for a photo's face crop. The newest kept version is used when it is turned
    (layers.crop_source), with the stored box (original's coordinates) mapped onto it; else the original.
    Pass frame (and source=the crop_source result) to reuse one decoded picture for several faces."""
    import layers
    src = layers.crop_source(file_id) if source is False else source
    if frame is None:
        frame = load_image_bgr(src[0] if src else current_path)
    if frame is None or not src:
        return frame, bbox
    h, w = frame.shape[:2]
    ow, oh = (h, w) if src[1] in (90, 270) else (w, h)  # the original's upright size
    return frame, [int(round(v)) for v in layers.box_to_version(bbox, src[1], ow, oh)]


def recut_face_crops_for_file(file_id: int):
    """Re-cut every face crop of one photo from its current crop source (one decode)."""
    import layers
    with get_conn() as conn:
        f = conn.execute("SELECT current_path, file_type FROM files WHERE id = ?", (file_id,)).fetchone()
        rows = conn.execute("SELECT id, bbox FROM faces WHERE file_id = ?", (file_id,)).fetchall()
    if not f or f["file_type"] != "image" or not rows:
        return 0
    src = layers.crop_source(file_id)
    frame = load_image_bgr(src[0] if src else f["current_path"])
    if frame is None:
        return 0
    done = 0
    for r in rows:
        try:
            box = [int(x) for x in r["bbox"].split(",")]
        except Exception:
            continue
        _, vbox = _image_crop_frame(file_id, f["current_path"], box, frame=frame, source=src)
        done += 1 if save_face_crop(frame, vbox, r["id"]) else 0
    return done


def scan_layer_faces(layer_id: int):
    """
    Faces on a kept version of a photo. Only genuinely new faces are added, to the same files row, so the
    whole tile shares them; boxes are stored in the original's coordinates and source_layer_id names the
    version. Existing faces, names and persons are never touched. Returns the number of faces added.
    """
    import layers
    with get_conn() as conn:
        lr = conn.execute("SELECT * FROM file_layers WHERE id = ?", (layer_id,)).fetchone()
        row = conn.execute("SELECT * FROM files WHERE id = ?", (lr["file_id"],)).fetchone() if lr else None
    if not lr or lr["status"] != "kept" or not row or row["file_type"] != "image":
        return 0
    path = layers.layer_image_path(layer_id)
    if not path:
        return 0
    from repo_config import get_face_detection_size
    detections = detect_faces_in_image(path, det_size=get_face_detection_size())
    if not detections:
        log_file("faces", path, "OK", "layer scan: 0 detections")
        return 0
    vh, vw = detections[0][1].shape[:2]
    rotation = int(lr["rotation"] or 0)
    with get_conn() as conn:
        existing = []
        for e in conn.execute("SELECT bbox FROM faces WHERE file_id = ?", (row["id"],)).fetchall():
            try:
                existing.append([float(x) for x in e["bbox"].split(",")])
            except Exception:
                continue
    from deleted_faces import was_previously_deleted
    from face_quality import face_columns, flag as quality_flag, get_thresholds
    blur_threshold = get_thresholds()["face"] if quality_flag("face_quality") else None
    added = 0
    with get_conn() as conn:
        for f, frame in detections:
            box = layers.box_to_original(f.bbox, rotation, vw, vh)
            if any(_bbox_iou(box, eb) >= IOU_DUPLICATE_THRESHOLD for eb in existing):
                continue  # the same face, already on the photo
            embedding_arr = f.normed_embedding.astype(np.float32)
            if was_previously_deleted(row["file_hash"], embedding_arr):
                continue
            q_sharp, q_quality, q_yaw, q_blur = face_columns(f, frame, blur_threshold, enabled=blur_threshold is not None)
            cur = conn.execute(
                "INSERT INTO faces (file_id, embedding, bbox, confidence, sharpness, quality, yaw, blur_state, "
                "source_layer_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (row["id"], embedding_arr.tobytes(), ",".join(str(int(round(x))) for x in box), float(f.det_score),
                 q_sharp, q_quality, q_yaw, q_blur, layer_id))
            save_face_crop(frame, f.bbox, cur.lastrowid)  # upright: cut from the version itself
            existing.append(box)
            added += 1
    if added:
        from face_clustering import cluster_faces
        cluster_faces(file_id=row["id"])
    log_file("faces", path, "OK", f"layer scan: {len(detections)} detection(s), {added} new face(s) added to file {row['id']}")
    return added


def _read_video_frame_at(path, frame_index):
    """One upright frame by index (the frame a video face was found on)."""
    cap = _open_video(path)
    if not cap.isOpened():
        return None
    cap.set(cv2.CAP_PROP_POS_FRAMES, int(frame_index))
    ret, frame = cap.read()
    cap.release()
    return frame if ret else None


def repair_missing_face_crops():
    with get_conn() as conn:
        all_faces = conn.execute("SELECT id FROM faces").fetchall()

    fixed, failed = 0, 0
    for row in all_faces:
        face_id = row["id"]
        path = face_crop_path_for(face_id)
        if path.exists() and path.stat().st_size > 0:
            continue
        if regenerate_face_crop(face_id):
            fixed += 1
            print(f"  [fix-crops] Repaired face_id={face_id}")
        else:
            failed += 1
            print(f"  [fix-crops] Could not repair face_id={face_id} (source file missing?)")
    return fixed, failed


def detect_faces_in_image(path, det_size=640):
    frame = load_image_bgr(path)
    if frame is None:
        return []
    try:
        faces = get_face_app(det_size).get(frame)
    except Exception:
        return []
    return [(f, frame) for f in faces]


def detect_faces_in_video(path, det_size=640, num_samples=None):
    """
    Returns [(face, frame, frame_index)]. num_samples None = the
    "Video faces" setting (repo_config.get_video_face_frames()); the frames
    themselves come from video_faces.sample_frame_indices() (short videos 1
    per second with at least 8, longer ones spread evenly). The time spent
    per frame is recorded for the Configuration page's time hint.
    """
    import time
    from video_faces import sample_frame_indices, record_seconds_per_frame
    if num_samples is None:
        from repo_config import get_video_face_frames
        num_samples = get_video_face_frames()
    results = []
    # Rotation applied: frames read sideways find no faces.
    cap = _open_video(path)
    if not cap.isOpened():
        return results
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    if total_frames <= 0:
        cap.release()
        return results
    fps = cap.get(cv2.CAP_PROP_FPS) or 0
    sample_indices = sample_frame_indices(total_frames, fps, num_samples)
    started, frames_read = time.monotonic(), 0
    # "Sharp video frames" switch -> each sampled frame is the sharpest of a few neighbours.
    from face_quality import flag, pick_sharp_frames
    sharp = flag("sharp_video_frames")
    if sharp:
        frames_iter = pick_sharp_frames(cap, sample_indices, total_frames)
    else:
        frames_iter = _plain_frames(cap, sample_indices)
    for idx, frame in frames_iter:
        frames_read += 1
        try:
            faces = get_face_app(det_size).get(frame)
            for f in faces:
                results.append((f, frame, int(idx)))  # Frame index kept
        except Exception:
            continue
    cap.release()
    if frames_read:
        # Measured on this computer, shown as the time hint in Configuration.
        record_seconds_per_frame((time.monotonic() - started) / frames_read)
        print(f"  [video-faces] frames {frames_read} of {len(sample_indices)} read"
              f"{' (sharp frames)' if sharp else ''}, {len(results)} face(s): {Path(path).name}")
    return results


def _plain_frames(cap, sample_indices):
    """The 1.03 frame reading, unchanged (one frame at each sampled index), as a generator."""
    for idx in sample_indices:
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(idx))
        ret, frame = cap.read()
        if not ret or frame is None:
            continue
        yield int(idx), frame


def _bbox_iou(bbox1, bbox2):
    """Intersection-over-Union of two [x1,y1,x2,y2] bounding boxes,
    used to tell whether a freshly-detected face is the same physical
    face as an already-stored one, or a genuinely different face."""
    x1 = max(bbox1[0], bbox2[0])
    y1 = max(bbox1[1], bbox2[1])
    x2 = min(bbox1[2], bbox2[2])
    y2 = min(bbox1[3], bbox2[3])
    if x2 <= x1 or y2 <= y1:
        return 0.0
    intersection = (x2 - x1) * (y2 - y1)
    area1 = (bbox1[2] - bbox1[0]) * (bbox1[3] - bbox1[1])
    area2 = (bbox2[2] - bbox2[0]) * (bbox2[3] - bbox2[1])
    union = area1 + area2 - intersection
    return intersection / union if union > 0 else 0.0


# Deliberately on the more-conservative side: it's acceptable to
# occasionally skip a genuinely new face that happens to sit close to
# an existing one, but never acceptable to silently duplicate or
# disturb an already-tagged one -- matching the explicit priority of
# "regenerate" (find anything missed) over "re-detect from scratch"
# (which would duplicate everything already correctly tagged).
IOU_DUPLICATE_THRESHOLD = 0.4


MAX_HIGH_DETAIL_DET_SIZE = 4096


def regenerate_faces_for_file(file_id: int, include_previously_deleted: bool = False, det_size: int = None):
    """
    Re-runs face detection for ONE specific file, preserving every
    EXISTING face row untouched -- and by extension, whatever person
    tag and relationships that person carries, exactly as they were.
    Only adds genuinely NEW detections (faces the original pass
    missed); never replaces or re-links an already-tracked face.

    Deduplication is spatial (bounding-box overlap), not identity-
    based -- there's no reliable way to know "is this the same face I
    already have" other than position, since re-running detection
    doesn't know which embedding used to belong to which box. A fresh
    detection whose box substantially overlaps an EXISTING face's box
    is treated as that same physical face and skipped outright,
    regardless of whether the existing face is tagged yet.

    Handles two different prior-deletion scenarios distinctly, since
    "Clear" and "Delete" in the Persons tab's face view leave the
    system in genuinely different states:
      - A CLEARED face (person_id set to NULL, but the face row itself
        still exists) is left exactly as-is by the dedup pass above
        (it's still an existing bbox). What it was missing before this
        fix: cluster_faces() only ran when a brand NEW face was found
        this same pass, so a cleared face with no other new detections
        alongside it could sit unassigned forever with no chance to
        be re-matched. Now runs unconditionally, so any unassigned
        face for this file gets the same existing-person-matching pass
        normal pipeline processing uses -- reappearing under the
        correct person automatically if it still matches confidently,
        or landing in Needs Tagging for fresh tagging if it doesn't.
      - A DELETED face (row removed entirely, tombstoned so normal
        detection never silently resurrects it) is left alone by
        default -- respecting an explicit deletion is the entire
        reason the tombstone system exists. Only when the caller
        explicitly opts in via include_previously_deleted=True are
        this file's tombstones cleared first, giving its faces a
        genuine clean slate: anything redetected goes through as a
        brand new, unassigned face for fresh tagging, exactly as if
        it had never been deleted.

    det_size: None (the default) uses the configured global detection
    size, exactly like normal bulk processing. An explicit value here
    is the High-Detail Rescan override -- capped at
    MAX_HIGH_DETAIL_DET_SIZE (4096, "4K") -- letting one specific
    photo use a much higher detection resolution than the rest of the
    library without changing the global default everyone else's
    processing uses.

    Returns the number of NEW faces actually added.
    """
    if det_size is not None:
        if det_size < 640 or det_size > MAX_HIGH_DETAIL_DET_SIZE:
            raise ValueError(f"det_size must be between 640 and {MAX_HIGH_DETAIL_DET_SIZE}")
    else:
        from repo_config import get_face_detection_size
        det_size = get_face_detection_size()

    with get_conn() as conn:
        row = conn.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
    if not row:
        return 0

    from deleted_faces import was_previously_deleted, remove_tombstones_for_file_hash
    if include_previously_deleted and row["file_hash"]:
        remove_tombstones_for_file_hash(row["file_hash"])

    with get_conn() as conn:
        existing = conn.execute(
            "SELECT id, bbox, frame_index FROM faces WHERE file_id = ?", (file_id,)
        ).fetchall()
    # (frame_index, box). A video face found on another frame is not the same face: boxes are
    # compared only within one frame. Rows from older versions have no frame (None) and never match a
    # new video detection; the regrouping below makes such duplicates angle faces of one main face.
    existing_bboxes = []
    for e in existing:
        try:
            existing_bboxes.append((e["frame_index"], [float(x) for x in e["bbox"].split(",")]))
        except Exception:
            continue

    if row["file_type"] == "image":
        detections = [(f, fr, None) for f, fr in detect_faces_in_image(row["current_path"], det_size=det_size)]
    elif row["file_type"] == "video":
        detections = detect_faces_in_video(row["current_path"], det_size=det_size)  # (face, frame, index)
    else:
        detections = []

    # The Face quality switch is read once per file, not once per face.
    from face_quality import face_columns, flag as quality_flag, get_thresholds
    blur_threshold = get_thresholds()["face"] if quality_flag("face_quality") else None
    added = 0
    new_ids = []  # Returned through regenerate_faces_for_file.last_new_ids for the video re-scan undo
    with get_conn() as conn:
        for f, frame, frame_idx in detections:
            new_bbox = [float(x) for x in f.bbox]
            # Photos keep the old rule (frame None == None); video boxes only within the same frame.
            if any(fi == frame_idx and _bbox_iou(new_bbox, eb) >= IOU_DUPLICATE_THRESHOLD for fi, eb in existing_bboxes):
                continue  # overlaps an existing face -- already tracked, skip

            embedding_arr = f.normed_embedding.astype(np.float32)
            if not include_previously_deleted and was_previously_deleted(row["file_hash"], embedding_arr):
                continue

            embedding = embedding_arr.tobytes()
            bbox_str = ",".join(str(int(x)) for x in f.bbox)
            # Quality columns (all None while the Face quality switch is off -> 1.03 rows).
            q_sharp, q_quality, q_yaw, q_blur = face_columns(f, frame, blur_threshold, enabled=blur_threshold is not None)
            cur = conn.execute(
                "INSERT INTO faces (file_id, embedding, bbox, confidence, frame_index, "
                "sharpness, quality, yaw, blur_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (row["id"], embedding, bbox_str, float(f.det_score), frame_idx,  # Frame_index
                 q_sharp, q_quality, q_yaw, q_blur)
            )
            face_id = cur.lastrowid
            save_face_crop(frame, f.bbox, face_id)
            # Prevents a duplicate detection in the same frame from also
            # being added this same pass (per frame).
            existing_bboxes.append((frame_idx, new_bbox))
            new_ids.append(face_id)
            added += 1
    regenerate_faces_for_file.last_new_ids = new_ids

    if row["file_type"] == "video":
        # Link the same person across this video's frames (old and new rows), with the same
        # carry-over rules as the manual re-scan, before the existing-person matching below.
        from video_faces import regroup_video
        regroup_video(file_id, apply=True)

    # Unconditional now, not just "if added > 0" -- see the CLEARED
    # face case in the docstring above for why this matters even when
    # no brand-new face was found this pass. Scoped to file_id=row["id"]
    # specifically -- an earlier version of this call had no scoping
    # at all, meaning regenerating ONE photo could reshuffle unassigned
    # faces from completely unrelated photos elsewhere in the library
    # (re-matching them to existing persons, or forming new "Person N"
    # clusters out of faces that have nothing to do with this photo).
    # This action is meant to affect only the one photo the user
    # clicked -- never a wider side effect.
    from face_clustering import cluster_faces
    cluster_faces(file_id=row["id"])

    log_file("faces", row["current_path"], "OK",
             f"regenerate: {added} new face(s) added, {len(existing)} existing preserved untouched")
    return added


def detect_and_store_faces_for_row(row, det_size=640):
    if row["file_type"] == "image":
        detections = [(f, fr, None) for f, fr in detect_faces_in_image(row["current_path"], det_size=det_size)]
    elif row["file_type"] == "video":
        detections = detect_faces_in_video(row["current_path"], det_size=det_size)  # (face, frame, index)
    else:
        detections = []

    from deleted_faces import was_previously_deleted

    # The Face quality switch is read once per file, not once per face.
    from face_quality import face_columns, flag as quality_flag, get_thresholds
    blur_threshold = get_thresholds()["face"] if quality_flag("face_quality") else None
    stored = 0
    with get_conn() as conn:
        for f, frame, frame_idx in detections:
            embedding_arr = f.normed_embedding.astype(np.float32)
            if was_previously_deleted(row["file_hash"], embedding_arr):
                log_file("faces", row["current_path"], "SKIPPED",
                         "matches a face previously deleted from this SAME photo -- not re-added")
                continue
            embedding = embedding_arr.tobytes()
            bbox = ",".join(str(int(x)) for x in f.bbox)
            # Quality columns (all None while the Face quality switch is off -> 1.03 rows).
            q_sharp, q_quality, q_yaw, q_blur = face_columns(f, frame, blur_threshold, enabled=blur_threshold is not None)
            cur = conn.execute(
                "INSERT INTO faces (file_id, embedding, bbox, confidence, frame_index, "
                "sharpness, quality, yaw, blur_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (row["id"], embedding, bbox, float(f.det_score), frame_idx,  # Frame_index
                 q_sharp, q_quality, q_yaw, q_blur)
            )
            face_id = cur.lastrowid
            save_face_crop(frame, f.bbox, face_id)
            stored += 1
        conn.execute("UPDATE files SET face_processed = 1 WHERE id = ?", (row["id"],))
    if row["file_type"] == "video" and stored:
        # One main face per person in this video, the rest hidden as its angle faces. The
        # clustering stage later names or groups only the main faces; angle faces follow them.
        from video_faces import regroup_video
        regroup_video(row["id"], apply=True)
    return stored


def process_face_detection_stage(limit=200, verbose=True):
    from repo_config import get_face_detection_size
    det_size = get_face_detection_size()

    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM files WHERE processing_status = 'indexed' "
            "AND face_processed = 0 AND is_duplicate = 0 LIMIT ?", (limit,)
        ).fetchall()

    count, total_faces, errors = 0, 0, 0
    for row in rows:
        try:
            n_faces = detect_and_store_faces_for_row(row, det_size=det_size)
            total_faces += n_faces
            if verbose:
                print(f"  [faces] {Path(row['current_path']).name}: {n_faces} face(s) detected")
            log_file("faces", row["current_path"], "OK", f"{n_faces} face(s) detected")
            count += 1
        except Exception as e:
            errors += 1
            with get_conn() as conn:
                conn.execute(
                    "UPDATE files SET face_processed = 1, error_message = ? WHERE id = ?",
                    (f"face_detect_error: {e}", row["id"])
                )
            log_file("faces", row["current_path"], "ERROR", f"{type(e).__name__}: {e}")
            if verbose:
                print(f"  [faces] ERROR on {row['current_path']}: {e}")
    if verbose:
        print(f"  [faces] Total: {total_faces} face(s) found across {count} file(s)")
    log_summary("faces", f"{count} file(s) processed, {total_faces} total face(s) detected, {errors} error(s)")
    return count
