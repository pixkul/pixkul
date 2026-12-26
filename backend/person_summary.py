"""
Optimize faces.

What is never changed by this module: the number of face rows, the person
of any face, relationships, files. Optimize writes only the summary
(person_prototypes, faces.is_rep, persons.optimized_at/faces_at_optimize).
Slim writes faces.embedding = NULL and faces.slimmed = 1 and deletes crop
files; Restore puts both back.
"""
import json
import threading
import time
from datetime import datetime
from pathlib import Path

import numpy as np

from db import get_conn

K_MAX = 8                  # looks per person (Q1)
REP_MAX = 200              # representative faces per person (Q1)
MIN_FACES_DEFAULT = 500    # people with this many faces are offered (Q2)
GROW_REBUILD = 1.10        # rebuild when a person has grown by 10 % since the last optimize (AC7)
FACES_PER_LOOK = 25        # K = min(K_MAX, good faces / FACES_PER_LOOK)
MIN_GOOD = 50              # fewer good (not blurry) faces than this -> all faces are used
JOB_KEY = "optimize_faces_job"
MIN_FACES_KEY = "optimize_min_faces"


def _flag(name):
    from face_quality import flag
    return flag(name)


def _now():
    return datetime.now().strftime("%Y-%m-%dT%H:%M:%S")


def get_min_faces():
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (MIN_FACES_KEY,)).fetchone()
    try:
        return max(1, int(row["value"])) if row else MIN_FACES_DEFAULT
    except (TypeError, ValueError):
        return MIN_FACES_DEFAULT


def set_min_faces(value):
    value = int(value)
    if not 1 <= value <= 1_000_000:
        raise ValueError("the number of faces must be between 1 and 1,000,000")
    with get_conn() as conn:
        conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?) "
                     "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (MIN_FACES_KEY, str(value)))
    return value


def optimized_ids(conn=None):
    sql = "SELECT id FROM persons WHERE optimized_at IS NOT NULL"
    if conn is not None:
        return {r["id"] for r in conn.execute(sql)}
    with get_conn() as c:
        return {r["id"] for r in c.execute(sql)}


def prototypes(conn=None):
    """{person_id: array (k, 512) of unit vectors} for every optimized person."""
    def read(c):
        out = {}
        # only people that still exist and are optimized (a person merged away leaves no stale looks behind)
        for r in c.execute("SELECT pp.person_id, pp.centroid FROM person_prototypes pp "
                           "JOIN persons p ON p.id = pp.person_id AND p.optimized_at IS NOT NULL "
                           "ORDER BY pp.person_id, pp.k"):
            out.setdefault(r["person_id"], []).append(np.frombuffer(r["centroid"], dtype=np.float32))
        return {pid: np.stack(v) for pid, v in out.items()}
    if conn is not None:
        return read(conn)
    with get_conn() as c:
        return read(c)


def _unit(m):
    m = np.asarray(m, dtype=np.float32)
    n = np.linalg.norm(m, axis=-1, keepdims=True)
    n[n == 0] = 1.0
    return m / n


# ---------------------------------------------------------------------
# Build one person's summary
# ---------------------------------------------------------------------
def _yaw_band(yaw):
    if yaw is None:
        return 3
    a = abs(float(yaw))
    return 0 if a < 15 else 1 if a < 35 else 2


def build_person(person_id):
    """Prototypes and representatives for one person. Returns a small report, or None if the person has no faces."""
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT f.id, f.embedding, f.quality, f.confidence, f.yaw, f.blur_state, fl.true_datetime "
            "FROM faces f JOIN files fl ON fl.id = f.file_id "
            "WHERE f.person_id = ? AND f.is_angle = 0 AND f.embedding IS NOT NULL AND fl.is_deleted = 0 "
            "ORDER BY f.id", (person_id,)).fetchall()
        visible = conn.execute(
            "SELECT COUNT(*) c FROM faces f JOIN files fl ON fl.id = f.file_id "
            "WHERE f.person_id = ? AND f.is_angle = 0 AND fl.is_deleted = 0", (person_id,)).fetchone()["c"]
    if not rows:
        return None
    good = [r for r in rows if r["blur_state"] != 1]
    if len(good) < MIN_GOOD:
        good = list(rows)
    X = _unit(np.stack([np.frombuffer(r["embedding"], dtype=np.float32) for r in good]))
    k = max(1, min(K_MAX, len(good) // FACES_PER_LOOK))
    if k == 1:
        centres = _unit(X.mean(axis=0, keepdims=True))
        labels = np.zeros(len(good), dtype=int)
    else:
        from sklearn.cluster import MiniBatchKMeans
        km = MiniBatchKMeans(n_clusters=k, random_state=0, batch_size=2048, n_init=3).fit(X)
        centres, labels = _unit(km.cluster_centers_), km.labels_
    counts = np.bincount(labels, minlength=len(centres))

    # Representatives: the best face of each look first, then round-robin over (year, head-turn band) buckets.
    score = lambda r: (r["quality"] if r["quality"] is not None else 0.5 * float(r["confidence"] or 0))
    reps = []
    for j in range(len(centres)):
        members = [good[i] for i in np.where(labels == j)[0]]
        if members:
            reps.append(max(members, key=score)["id"])
    chosen = set(reps)
    buckets = {}
    for r in sorted(rows, key=score, reverse=True):
        if r["id"] in chosen:
            continue
        year = (r["true_datetime"] or "")[:4]
        buckets.setdefault((year, _yaw_band(r["yaw"])), []).append(r["id"])
    order = sorted(buckets.values(), key=len, reverse=True)
    while len(reps) < REP_MAX and any(order):
        for b in order:
            if b and len(reps) < REP_MAX:
                reps.append(b.pop(0))
        order = [b for b in order if b]

    with get_conn() as conn:
        conn.execute("DELETE FROM person_prototypes WHERE person_id = ?", (person_id,))
        conn.executemany("INSERT INTO person_prototypes (person_id, k, centroid, count) VALUES (?, ?, ?, ?)",
                         [(person_id, j, centres[j].astype(np.float32).tobytes(), int(counts[j]))
                          for j in range(len(centres))])
        conn.execute("UPDATE faces SET is_rep = 0 WHERE person_id = ? AND is_rep = 1", (person_id,))
        conn.executemany("UPDATE faces SET is_rep = 1 WHERE id = ?", [(i,) for i in reps])
        conn.execute("UPDATE persons SET optimized_at = ?, faces_at_optimize = ? WHERE id = ?",
                     (_now(), visible, person_id))
    return {"person_id": person_id, "faces": visible, "looks": len(centres), "representatives": len(reps)}


def undo_person(person_id, conn=None):
    """Removes one person's summary. Refused while the person has slimmed faces (Restore them first)."""
    def run(c):
        if c.execute("SELECT 1 FROM faces WHERE person_id = ? AND slimmed = 1 LIMIT 1", (person_id,)).fetchone():
            raise ValueError("this person has slimmed faces: restore them first")
        c.execute("DELETE FROM person_prototypes WHERE person_id = ?", (person_id,))
        c.execute("UPDATE faces SET is_rep = 0 WHERE person_id = ? AND is_rep = 1", (person_id,))
        c.execute("UPDATE persons SET optimized_at = NULL, faces_at_optimize = NULL WHERE id = ?", (person_id,))
    if conn is not None:
        return run(conn)
    with get_conn() as c:
        return run(c)


def undo_all():
    """Undo optimize for everyone (AC6). Refused while any face is slimmed."""
    if job_status()["status"] in ("running", "pausing"):
        raise ValueError("a run is in progress: pause it first")
    with get_conn() as conn:
        n_slim = conn.execute("SELECT COUNT(*) c FROM faces WHERE slimmed = 1").fetchone()["c"]
        if n_slim:
            raise ValueError(f"{n_slim:,} faces are slimmed: restore them first")
        people = conn.execute("SELECT COUNT(*) c FROM persons WHERE optimized_at IS NOT NULL").fetchone()["c"]
        conn.execute("DELETE FROM person_prototypes")
        conn.execute("UPDATE faces SET is_rep = 0 WHERE is_rep = 1")
        conn.execute("UPDATE persons SET optimized_at = NULL, faces_at_optimize = NULL WHERE optimized_at IS NOT NULL")
    return {"status": "undone", "people": people}


# ---------------------------------------------------------------------
# Keeping the summary current (AC7, AC11)
# ---------------------------------------------------------------------
def add_matched(conn, pairs):
    """Running update: each (person_id, unit vector) newly matched to an optimized person joins its nearest look."""
    protos = {}
    for pid, vec in pairs:
        if pid not in protos:
            rows = conn.execute("SELECT k, centroid, count FROM person_prototypes WHERE person_id = ? ORDER BY k",
                                (pid,)).fetchall()
            if not rows:
                continue
            protos[pid] = [[r["k"], np.frombuffer(r["centroid"], dtype=np.float32).copy(), r["count"]] for r in rows]
        looks = protos[pid]
        j = int(np.argmax([float(c @ vec) for _, c, _ in looks]))
        k, c, n = looks[j]
        looks[j] = [k, _unit(c * n + vec), n + 1]
    for pid, looks in protos.items():
        conn.executemany("UPDATE person_prototypes SET centroid = ?, count = ? WHERE person_id = ? AND k = ?",
                         [(c.astype(np.float32).tobytes(), int(n), pid, k) for k, c, n in looks])


def grown_people():
    """Optimized people with 10 % or more visible faces than at their last optimize."""
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT p.id, p.faces_at_optimize, COUNT(f.id) c FROM persons p "
            "JOIN faces f ON f.person_id = p.id AND f.is_angle = 0 "
            "WHERE p.optimized_at IS NOT NULL GROUP BY p.id").fetchall()
    return [r["id"] for r in rows if r["c"] >= (r["faces_at_optimize"] or 0) * GROW_REBUILD and r["c"] > 0]


def after_import():
    """Pipeline hook after the clustering stage (switch on): rebuild people who grew by 10 % or more."""
    if not _flag("optimize_faces"):
        return 0
    rebuilt = 0
    for pid in grown_people():
        try:
            if build_person(pid):
                rebuilt += 1
        except Exception as e:
            print(f"  [optimize-faces] person {pid} not rebuilt: {e}")
    if rebuilt:
        print(f"  [optimize-faces] summary rebuilt for {rebuilt} person(s) who grew by 10 % or more")
    return rebuilt


# ---------------------------------------------------------------------
# Who to optimize (dry run)
# ---------------------------------------------------------------------
def candidates(min_faces=None, person_id=None):
    from person_management import AUTO_NAME_RE
    min_faces = get_min_faces() if min_faces is None else int(min_faces)
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT p.id, p.name, p.optimized_at, p.faces_at_optimize, COUNT(f.id) c FROM persons p "
            "JOIN faces f ON f.person_id = p.id AND f.is_angle = 0 "
            + ("WHERE p.id = ? " if person_id is not None else "") +
            "GROUP BY p.id ORDER BY c DESC", (person_id,) if person_id is not None else ()).fetchall()
    out = []
    for r in rows:
        if AUTO_NAME_RE.match(r["name"] or ""):
            continue  # only named people ("Person N" groups are still being sorted out)
        grown = r["optimized_at"] is not None and r["c"] >= (r["faces_at_optimize"] or 0) * GROW_REBUILD
        if person_id is not None or (r["c"] >= min_faces and (r["optimized_at"] is None or grown)):
            out.append({"person_id": r["id"], "name": r["name"], "faces": r["c"],
                        "already_optimized": r["optimized_at"] is not None})
    return out


# ---------------------------------------------------------------------
# Slim and restore (section 4b, option B)
# ---------------------------------------------------------------------
_SLIM_WHERE = (
    "f.person_id = ? AND f.is_rep = 0 AND f.embedding IS NOT NULL AND COALESCE(f.slimmed, 0) = 0 "
    "AND f.id != COALESCE((SELECT representative_face_id FROM persons WHERE id = f.person_id), -1) "
    # never a video main face that stands for angles, never an old video row without its frame
    "AND NOT EXISTS (SELECT 1 FROM faces a WHERE a.video_group_id = f.id AND a.is_angle = 1 AND a.id != f.id) "
    "AND (fl.file_type = 'image' OR f.frame_index IS NOT NULL)"
)


def slim_preview(person_ids=None):
    """Dry run: faces that would be slimmed for each optimized person and the space freed (crops + embeddings)."""
    from faces import face_crop_path_for
    with get_conn() as conn:
        pids = sorted(person_ids if person_ids is not None else optimized_ids(conn))
        people, total_faces, total_bytes = [], 0, 0
        for pid in pids:
            ids = [r["id"] for r in conn.execute(
                "SELECT f.id FROM faces f JOIN files fl ON fl.id = f.file_id WHERE " + _SLIM_WHERE, (pid,))]
            if not ids:
                continue
            size = 0
            for fid in ids:
                p = face_crop_path_for(fid)
                try:
                    size += p.stat().st_size
                except OSError:
                    pass
            size += 2048 * len(ids)  # 512 float32 values per embedding
            name = conn.execute("SELECT name FROM persons WHERE id = ?", (pid,)).fetchone()["name"]
            people.append({"person_id": pid, "name": name, "faces": len(ids), "bytes": size})
            total_faces += len(ids)
            total_bytes += size
    return {"people": people, "faces": total_faces, "bytes": total_bytes,
            "mb": round(total_bytes / (1024 * 1024), 1)}


def slim_person(person_id):
    """Database first (one transaction), crop files after; returns faces slimmed."""
    from faces import face_crop_path_for
    with get_conn() as conn:
        if not conn.execute("SELECT 1 FROM persons WHERE id = ? AND optimized_at IS NOT NULL", (person_id,)).fetchone():
            return 0
        ids = [r["id"] for r in conn.execute(
            "SELECT f.id FROM faces f JOIN files fl ON fl.id = f.file_id WHERE " + _SLIM_WHERE, (person_id,))]
        conn.executemany("UPDATE faces SET embedding = NULL, slimmed = 1 WHERE id = ?", [(i,) for i in ids])
    for fid in ids:
        try:
            face_crop_path_for(fid).unlink()
        except OSError:
            pass
    return len(ids)


def _iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def restore_person(person_id, stop=None):
    """Re-detects each slimmed face of a person on its own photo or video frame and refills the same row.
    Returns (restored, not_restored). A face whose file is missing stays slimmed (try again when it is back)."""
    from faces import get_face_app, load_image_bgr, _read_video_frame_at, save_face_crop
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT f.id, f.bbox, f.frame_index, fl.current_path, fl.file_type FROM faces f "
            "JOIN files fl ON fl.id = f.file_id WHERE f.person_id = ? AND f.slimmed = 1 "
            "ORDER BY f.file_id, f.frame_index", (person_id,)).fetchall()
    from repo_config import get_face_detection_size
    det_size = get_face_detection_size()  # the size the library's faces were found at
    restored = failed = 0
    cache_key, frame, dets = None, None, []
    for r in rows:
        if stop is not None and stop():
            break
        key = (r["current_path"], r["frame_index"])
        if key != cache_key:
            cache_key, frame, dets = key, None, []
            if r["current_path"] and Path(r["current_path"]).exists():
                frame = (load_image_bgr(r["current_path"]) if r["file_type"] == "image"
                         else _read_video_frame_at(r["current_path"], r["frame_index"]))
            if frame is not None:
                try:
                    dets = get_face_app(det_size).get(frame)
                except Exception:
                    dets = []
        box = [float(v) for v in r["bbox"].split(",")]
        best = max(dets, key=lambda d: _iou(box, [float(x) for x in d.bbox]), default=None)
        if best is None or _iou(box, [float(x) for x in best.bbox]) < 0.5:
            failed += 1
            continue
        emb = best.normed_embedding.astype(np.float32).tobytes()
        with get_conn() as conn:
            conn.execute("UPDATE faces SET embedding = ?, slimmed = 0 WHERE id = ?", (emb, r["id"]))
        try:
            save_face_crop(frame, [int(v) for v in box], r["id"])
        except Exception:
            pass  # the crop is rebuilt on demand by GET /api/faces/{id}/crop
        restored += 1
    return restored, failed


# ---------------------------------------------------------------------
# Background job: optimize / slim / restore, one person at a time
# ---------------------------------------------------------------------
_lock = threading.Lock()
_state = None
_thread = None


def _empty():
    return {"status": "idle", "action": None, "queue": [], "done": 0, "total": 0, "faces": 0, "failed": 0,
            "current": None, "backup": None, "error": None, "started_at": None, "finished_at": None}


def _load():
    global _state
    if _state is not None:
        return _state
    _state = _empty()
    try:
        with get_conn() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (JOB_KEY,)).fetchone()
        if row:
            _state.update(json.loads(row["value"]))
            if _state["status"] in ("running", "pausing"):
                _state["status"] = "paused"  # the program stopped during a run: Resume carries on
    except Exception:
        pass
    return _state


def _save():
    with get_conn() as conn:
        conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?) "
                     "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (JOB_KEY, json.dumps(_state)))


def job_status():
    with _lock:
        return json.loads(json.dumps(_load()))


def _repository_present():
    try:
        from config import REPO_ROOT
        return Path(REPO_ROOT).is_dir()
    except Exception:
        return True


def _backup():
    from video_faces import BACKUP_ROOT, backup_database
    folder = BACKUP_ROOT / f"optimize-faces-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
    folder.mkdir(parents=True, exist_ok=True)
    return str(backup_database(folder))


def start_job(action, dry_run=True, person_id=None):
    """action: optimize | slim | restore. dry_run returns what would happen and writes nothing."""
    if action not in ("optimize", "slim", "restore"):
        raise ValueError("unknown action")
    if action == "optimize" and not _flag("optimize_faces"):
        return {"status": "blocked", "reason": "switched off in Configuration (optimize_faces)"}
    if action == "slim" and not (_flag("optimize_faces") and _flag("slim_extra_faces")):
        return {"status": "blocked", "reason": "switched off in Configuration (slim_extra_faces)"}
    if action == "optimize":
        people = candidates(person_id=person_id)
        plan = {"people": people, "faces": sum(p["faces"] for p in people)}
        # measured on the 172K-face test library: 3,000 people, 137,000 faces in about 21 s (M1, CPU)
        plan["estimated_seconds"] = round(len(people) * 0.004 + plan["faces"] / 15000.0, 1)
    elif action == "slim":
        plan = slim_preview([person_id] if person_id is not None else None)
    else:
        with get_conn() as conn:
            rows = conn.execute("SELECT person_id, COUNT(*) c FROM faces WHERE slimmed = 1 "
                                + ("AND person_id = ? " if person_id is not None else "") +
                                "GROUP BY person_id", (person_id,) if person_id is not None else ()).fetchall()
        plan = {"people": [{"person_id": r["person_id"], "faces": r["c"]} for r in rows],
                "faces": sum(r["c"] for r in rows)}
        plan["estimated_seconds"] = round(plan["faces"] * 0.6, 1)  # measured: about 0.6 s a face (M1, CPU)
    if dry_run:
        return {"status": "dry_run", "action": action, **plan}
    with _lock:
        st = _load()
        if st["status"] in ("running", "pausing", "paused"):
            return {"status": "blocked", "reason": f"a {st['action']} run is {st['status']}: resume or clear it first"}
        if not plan["people"]:
            return {"status": "nothing_to_do", "action": action}
        if not _repository_present():
            return {"status": "blocked", "reason": "repository not found (drive unplugged?)"}
        st.clear()
        st.update(_empty())
        st.update({"status": "running", "action": action, "queue": [p["person_id"] for p in plan["people"]],
                   "total": len(plan["people"]), "started_at": _now()})
        try:
            if action != "restore":
                st["backup"] = _backup()  # Pattern: a full database copy before the first write
        except Exception as e:
            st.update(_empty())
            return {"status": "blocked", "reason": f"database backup failed: {e}"}
        _save()
    _spawn()
    return job_status()


def _spawn():
    global _thread
    _thread = threading.Thread(target=_run, daemon=True)
    _thread.start()


def pause_job():
    with _lock:
        st = _load()
        if st["status"] == "running":
            st["status"] = "pausing"
            _save()
    return job_status()


def resume_job():
    with _lock:
        st = _load()
        if st["status"] != "paused":
            return dict(st)
        if st["action"] == "optimize" and not _flag("optimize_faces"):
            return {"status": "blocked", "reason": "switched off in Configuration (optimize_faces)"}
        if st["action"] == "slim" and not _flag("slim_extra_faces"):
            return {"status": "blocked", "reason": "switched off in Configuration (slim_extra_faces)"}
        st["status"], st["error"] = "running", None
        _save()
    _spawn()
    return job_status()


def clear_job():
    with _lock:
        st = _load()
        if st["status"] in ("running", "pausing"):
            return {"status": "blocked", "reason": "pause the run first"}
        st.clear()
        st.update(_empty())
        _save()
    return job_status()


def _run():
    try:
        while True:
            with _lock:
                st = _load()
                if st["status"] != "running":
                    if st["status"] == "pausing":
                        st["status"] = "paused"
                        _save()
                    return
                if not st["queue"]:
                    st["status"], st["finished_at"], st["current"] = "done", _now(), None
                    _save()
                    print(f"  [optimize-faces] {st['action']} done: {st['done']} person(s), {st['faces']} face(s)")
                    return
                pid, action = st["queue"][0], st["action"]
                st["current"] = pid
            if not _repository_present():  # AC10: nothing is written while the drive is away
                with _lock:
                    st["status"], st["error"] = "paused", "repository not found (drive unplugged?)"
                    _save()
                return
            if action == "optimize":
                rep = build_person(pid)
                n, bad = (rep["faces"] if rep else 0), 0
            elif action == "slim":
                n, bad = slim_person(pid), 0
            else:
                n, bad = restore_person(pid, stop=lambda: job_status()["status"] != "running")
                if job_status()["status"] != "running":
                    with _lock:  # paused in the middle of a person: the rest of them is done after Resume
                        st["faces"] += n
                        st["status"] = "paused" if st["status"] == "pausing" else st["status"]
                        _save()
                    return
            with _lock:
                st["queue"].pop(0)
                st["done"] += 1
                st["faces"] += n
                st["failed"] += bad
                _save()
    except Exception as e:
        with _lock:
            st = _load()
            st["status"], st["error"] = "paused", f"{type(e).__name__}: {e}"
            _save()
        print(f"  [optimize-faces] run stopped: {e}")
