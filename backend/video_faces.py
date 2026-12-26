"""
video_faces.py

Within one video the same person can give one face row per
sampled frame, and a turned or tilted head often did not match the
person's (mostly frontal) average, so the same person had to be tagged
several times per video. Here a video's faces are linked into "same
person" groups; each group shows ONE main face (in Persons and Needs
Tagging) and keeps the other detections as hidden angle faces
(faces.is_angle = 1, faces.video_group_id = the main face's id). Angle
faces always carry the main face's person, so naming the main face names
them all, and they still count in the person's average embedding (side
views then help to recognise that person elsewhere).

Safety rules:
  - a person is never deleted or renamed here; only faces.person_id,
    is_angle and video_group_id of faces in the video being regrouped
    change, so names and family-tree links (stored per person) stay;
  - a face tagged with a real name is never moved to another person;
  - a group holding two different names is left exactly as it is and
    reported;
  - a library run makes a full database copy first and refuses to start
    if it cannot; every change is written to changes.jsonl, which undo
    replays backwards (only for faces nobody changed since).
"""
import base64  # Deletion memory saved for undo
import json
import math
import shutil
import sqlite3
import threading
import time
import traceback
from datetime import datetime
from pathlib import Path

import numpy as np

from config import DB_DIR, DB_PATH
from db import get_conn
from person_management import AUTO_NAME_RE

# Two faces of one video are linked when their cosine distance is at most this (consecutive frames of the
# same person are usually far below it). Chosen by measuring test videos.
VIDEO_LINK_DISTANCE = 0.5
# ... and the two groups being joined must be this close on average (stops a chain A~B~C joining two people).
VIDEO_GROUP_AVG_DISTANCE = 0.6
# Short videos: one frame per second, but never fewer than this many frames.
MIN_VIDEO_FRAMES = 8

BACKUP_ROOT = Path(DB_DIR) / "backups"
_JOB_KEY = "video_rescan_job"
_LAST_RUN_KEY = "video_rescan_last_run"
_SPF_KEY = "video_face_seconds_per_frame"


# ---------------------------------------------------------------------
# Frames and timing
# ---------------------------------------------------------------------
def sample_frame_indices(total_frames, fps, max_frames):
    """
    Which frames a video scan reads. Under max_frames seconds: one per
    second, at least MIN_VIDEO_FRAMES; longer videos: max_frames spread
    evenly over the whole video (interval = duration / max_frames). An
    unknown frame rate falls back to max_frames spread evenly. Never more
    frames than the video has.
    """
    if total_frames <= 0:
        return []
    max_frames = max(1, int(max_frames))
    if fps and fps > 0:
        duration = total_frames / float(fps)
        wanted = max_frames if duration >= max_frames else max(MIN_VIDEO_FRAMES, int(math.ceil(duration)))
        wanted = min(wanted, max_frames) if max_frames >= MIN_VIDEO_FRAMES else max_frames
    else:
        wanted = max_frames
    wanted = min(wanted, total_frames)
    return sorted(set(int(i) for i in np.linspace(0, total_frames - 1, num=wanted, dtype=int)))


def record_seconds_per_frame(seconds):
    """Running average of the face-detection time per video frame on this computer (time hint)."""
    try:
        with get_conn() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (_SPF_KEY,)).fetchone()
            old = float(row["value"]) if row else None
            new = seconds if old is None else old * 0.8 + seconds * 0.2
            conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?) "
                         "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (_SPF_KEY, f"{new:.4f}"))
    except Exception as e:  # a timing note must never break a scan
        print(f"  [video-faces] could not record timing: {e}")


def get_seconds_per_frame():
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (_SPF_KEY,)).fetchone()
    try:
        return float(row["value"]) if row else None
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------
# Grouping one video's faces
# ---------------------------------------------------------------------
def _width(bbox):
    try:
        x1, _, x2, _ = [float(v) for v in str(bbox).split(",")]
        return max(0.0, x2 - x1)
    except Exception:
        return 0.0


def _score(face, centre=None):
    """
    Main-face choice: the most typical face of the group (closest to the
    group's average look, so it matches the person best elsewhere), that
    is also confident and big enough (a crop of 80 px or more counts fully).
    """
    typical = float(face["emb"] @ centre) if centre is not None else 1.0
    base = typical * float(face["confidence"] or 0) * min(1.0, _width(face["bbox"]) / 80.0)
    if face.get("q_factor") is None:
        return base  # Choice (Face quality switch off, or the face is not scored yet)
    # With Face quality on, sharpness and head turn (q_factor) lead; a face must still look typical of the
    # Group and be a confident detection (both gates reach 1.0 at 0.7); the score only breaks ties.
    gate = min(1.0, max(0.0, typical) / 0.7) * min(1.0, float(face["confidence"] or 0) / 0.7)
    return face["q_factor"] * gate + 0.001 * base


def _centre(faces):
    m = np.mean(np.stack([f["emb"] for f in faces]), axis=0)
    return m / (float(np.linalg.norm(m)) or 1.0)


def link_video_faces(faces):
    """
    faces: list of dicts with "emb" (normalised np.float32 vector) and
    "frame" (frame index or None for rows from older versions). Returns a
    list of groups, each a sorted list of indices into faces (single faces
    are groups of one). Pairs are joined closest first (single linkage
    with an average-distance check); two faces from the same frame can
    never end up in one group.
    """
    n = len(faces)
    if n < 2:
        return [[i] for i in range(n)]
    emb = np.stack([f["emb"] for f in faces]).astype(np.float32)
    dist = 1.0 - emb @ emb.T
    parent = list(range(n))
    members = {i: [i] for i in range(n)}
    frames = {i: ({faces[i]["frame"]} if faces[i]["frame"] is not None else set()) for i in range(n)}

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    ii, jj = np.where(np.triu(dist <= VIDEO_LINK_DISTANCE, k=1))
    order = np.argsort(dist[ii, jj], kind="stable")
    for k in order:
        a, b = root(int(ii[k])), root(int(jj[k]))
        if a == b or (frames[a] & frames[b]):
            continue
        if float(dist[np.ix_(members[a], members[b])].mean()) > VIDEO_GROUP_AVG_DISTANCE:
            continue
        parent[b] = a
        members[a].extend(members.pop(b))
        frames[a] |= frames.pop(b)
    return [sorted(m) for m in members.values()]


def _load_video_faces(conn, file_id):
    from face_quality import flag, quality, FACE_SHARP_GOOD
    use_quality = flag("face_quality")
    rows = conn.execute(
        "SELECT f.id, f.embedding, f.bbox, f.confidence, f.person_id, f.frame_index, f.video_group_id, "
        "f.is_angle, f.sharpness, f.yaw, "  # Sharpness and head turn for the main-face choice
        "p.name AS person_name FROM faces f LEFT JOIN persons p ON p.id = f.person_id "
        "WHERE f.file_id = ? AND f.embedding IS NOT NULL "  # Slimmed faces are left as they are
        "ORDER BY f.id", (file_id,)).fetchall()
    faces = []
    for r in rows:
        v = np.frombuffer(r["embedding"], dtype=np.float32)
        nrm = float(np.linalg.norm(v)) or 1.0
        d = dict(r)
        d.pop("embedding")
        d["emb"] = v / nrm
        d["frame"] = r["frame_index"]
        d["named"] = bool(r["person_id"] is not None and r["person_name"] and not AUTO_NAME_RE.match(r["person_name"]))
        # Never 0 (a blurry face can still be the only one); quality(..., 1, 80, yaw) = sharpness x head turn.
        d["q_factor"] = (max(0.05, quality(r["sharpness"], 1.0, 80.0, r["yaw"]))
                         if use_quality and r["sharpness"] is not None else None)
        faces.append(d)
    return faces


def _state(face):
    return [face["person_id"], int(face["is_angle"] or 0), face["video_group_id"]]


def _untagged_visible(faces, states=None):
    """Faces someone would still have to tag: visible (not an angle) and with no real name."""
    named_person = {f["person_id"]: f["named"] for f in faces if f["person_id"] is not None}
    n = 0
    for f in faces:
        person_id, is_angle, _ = states[f["id"]] if states else _state(f)
        if not is_angle and (person_id is None or not named_person.get(person_id, False)):
            n += 1
    return n


def plan_video(file_id, conn=None, skip_persons=frozenset()):  # Skip_persons = optimized people
    """
    The carry-over rules for one video, computed
    without writing: returns {"changes": {face_id: [person_id, is_angle,
    video_group_id]}, "conflicts": [...], "stats": {...}}.
    """
    own = conn is None
    if own:
        ctx = get_conn()
        conn = ctx.__enter__()
    try:
        faces = _load_video_faces(conn, file_id)
    finally:
        if own:
            ctx.__exit__(None, None, None)
    new_state = {f["id"]: _state(f) for f in faces}
    requalified = False  # Set when a main face moved to a sharper face
    conflicts = []
    groups_formed = faces_named = faces_hidden = 0
    for group in link_video_faces(faces):
        if len(group) < 2:
            continue  # a face the re-scan cannot place: left exactly as it is
        gf = [faces[i] for i in group]
        named_ids = sorted({f["person_id"] for f in gf if f["named"]})
        if len(named_ids) >= 2:
            names = sorted({f["person_name"] for f in gf if f["named"]})
            conflicts.append({"file_id": file_id, "face_ids": [f["id"] for f in gf], "names": names})
            continue  # two names: nothing in the group changes
        if len(named_ids) == 1 and named_ids[0] in skip_persons:
            continue  # An optimized person is not reshuffled by the library run
        groups_formed += 1
        if len(named_ids) == 1:
            target = named_ids[0]
            own_faces = [f for f in gf if f["person_id"] == target]
            visible = [f for f in own_faces if not f["is_angle"]] or own_faces
            # With Face quality on (every face scored), the sharpest of all the person's faces here may take
            # over as main; the old main and its angles then point at it. person_id never changes.
            requalify = all(f.get("q_factor") is not None for f in own_faces)
            c = _centre(gf)
            main = max(own_faces if requalify else visible, key=lambda f: _score(f, c))
            if main["is_angle"]:
                new_state[main["id"]] = [target, 0, main["id"] if requalify else main["video_group_id"]]
                requalified = requalified or requalify
            for f in gf:
                if f["person_id"] == target:
                    if requalify and f is not main:
                        new_state[f["id"]] = [target, 1, main["id"]]  # Follows the new main face
                    continue  # Already carries the name: untouched
                new_state[f["id"]] = [target, 1, main["id"]]
                faces_named += 1
                if not f["is_angle"]:
                    faces_hidden += 1
        else:
            counts = {}
            for f in gf:
                if f["person_id"] is not None:
                    counts[f["person_id"]] = counts.get(f["person_id"], 0) + 1
            target = min(counts, key=lambda pid: (-counts[pid], pid)) if counts else None
            c = _centre(gf)
            main = max(gf, key=lambda f: _score(f, c))
            for f in gf:
                if f is main:
                    new_state[f["id"]] = [target, 0, main["id"]]
                else:
                    new_state[f["id"]] = [target, 1, main["id"]]
                    if not f["is_angle"]:
                        faces_hidden += 1
    if requalified:
        # An angle that pointed at a face which is now itself an angle follows that face's new main.
        for fid, st in new_state.items():
            if st[1] and st[2] in new_state and new_state[st[2]][1] and new_state[st[2]][2] != st[2]:
                new_state[fid] = [st[0], 1, new_state[st[2]][2]]
    # One entry per person in this video. Every visible face of a person who has more than
    # one visible face here (named or "Person N") becomes a hidden angle of that person's best face. Only is_angle and
    # video_group_id change; person_id never does, so names and family-tree links are untouched.
    old_state = {f["id"]: _state(f) for f in faces}
    same_person_hidden = 0
    for pid in sorted({st[0] for st in new_state.values() if st[0] is not None and st[0] not in skip_persons}):
        own_faces = [f for f in faces if new_state[f["id"]][0] == pid]
        for main_id, folded in _fold_same_person(own_faces, lambda f: new_state[f["id"]]):
            for f in folded:
                if not old_state[f["id"]][1]:
                    same_person_hidden += 1
                new_state[f["id"]] = [pid, 1, main_id]
    changes = {fid: st for fid, st in new_state.items() if st != old_state[fid]}
    stats = {
        "faces": len(faces),
        "groups": groups_formed,
        "faces_named": faces_named,
        "faces_hidden": faces_hidden,
        "conflicts": len(conflicts),
        "same_person_hidden": same_person_hidden,
        "to_tag_before": _untagged_visible(faces),
        "to_tag_after": _untagged_visible(faces, new_state),
    }
    return {"changes": changes, "conflicts": conflicts, "stats": stats}


def propagate_angles(conn, file_id=None):
    """
    Angle faces always carry their main face's person. An angle whose main
    face no longer exists becomes a normal visible face again (never lost).
    """
    scope = " AND file_id = ?" if file_id is not None else ""
    args = (file_id,) if file_id is not None else ()
    conn.execute(
        "UPDATE faces SET is_angle = 0, video_group_id = NULL WHERE is_angle = 1" + scope +
        " AND (video_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM faces m WHERE m.id = faces.video_group_id))", args)
    conn.execute(
        "UPDATE faces SET person_id = (SELECT m.person_id FROM faces m WHERE m.id = faces.video_group_id) "
        "WHERE is_angle = 1" + scope +
        " AND person_id IS NOT (SELECT m.person_id FROM faces m WHERE m.id = faces.video_group_id)", args)


def _fold_same_person(own_faces, state_of):
    """
    own_faces: one video's faces of ONE person; state_of(face) -> [person_id, is_angle,
    video_group_id]. Visible faces are taken best first; a visible face (with its angles) joins the best one unless
    they share a frame (two faces seen at the same moment are two people, e.g. a wrong match: both stay visible so
    the user can fix the tag). Returns [(main_id, [faces to hide under it]), ...].
    """
    vis = [f for f in own_faces if not state_of(f)[1]]
    if len(vis) < 2:
        return []
    c = _centre(own_faces)
    vis.sort(key=lambda f: -_score(f, c))
    members = {f["id"]: [f] + [a for a in own_faces if state_of(a)[1] and state_of(a)[2] == f["id"]] for f in vis}
    frames = lambda fs: {x["frame"] for x in fs if x["frame"] is not None}
    mains = []  # [main face, frames taken, faces folded in]
    for f in vis:
        ff = frames(members[f["id"]])
        for m in mains:
            if not (m[1] & ff):
                m[1] |= ff
                m[2].extend(members[f["id"]])
                break
        else:
            mains.append([f, ff, []])
    return [(m[0]["id"], m[2]) for m in mains if m[2]]


def collapse_same_person(conn, file_id=None, person_id=None):
    """
    After tagging: in every video (or one file / one
    person) where a person has more than one visible face, the best one
    stays visible and the others become its hidden angles (their angles
    follow). person_id never changes. Returns the number of faces hidden.
    """
    where, args = "", []
    if file_id is not None:
        where += " AND f.file_id = ?"
        args.append(file_id)
    if person_id is not None:
        where += " AND f.person_id = ?"
        args.append(person_id)
    pairs = conn.execute(
        "SELECT f.file_id, f.person_id FROM faces f JOIN files fl ON fl.id = f.file_id "
        "WHERE fl.file_type = 'video' AND f.person_id IS NOT NULL AND f.is_angle = 0" + where +
        " GROUP BY f.file_id, f.person_id HAVING COUNT(*) > 1", args).fetchall()
    hidden = 0
    for fid, pid in pairs:
        faces = [f for f in _load_video_faces(conn, fid) if f["person_id"] == pid]
        for main_id, folded in _fold_same_person(faces, _state):
            conn.executemany("UPDATE faces SET is_angle = 1, video_group_id = ? WHERE id = ?",
                             [(main_id, f["id"]) for f in folded])
            hidden += sum(1 for f in folded if not f["is_angle"])
    if hidden:
        print(f"  [video-faces] same person shown once: {hidden} face(s) hidden as angles")
    return hidden


def regroup_video(file_id, apply=True, skip_persons=frozenset()):  # Skip_persons (library run)
    """
    Plans one video and, with apply=True, writes the plan (faces of this
    file only) and makes every angle follow its main face. Main faces with
    no person yet are left for the normal clustering (cluster_faces). Returns
    the plan's conflicts and stats.
    """
    with get_conn() as conn:
        plan = plan_video(file_id, conn, skip_persons)
        if apply and plan["changes"]:
            conn.executemany(
                "UPDATE faces SET person_id = ?, is_angle = ?, video_group_id = ? WHERE id = ? AND file_id = ?",
                [(st[0], st[1], st[2], fid, file_id) for fid, st in plan["changes"].items()])
            propagate_angles(conn, file_id)
    s = plan["stats"]
    print(f"  [video-faces] file {file_id}: {s['faces']} face(s), {s['groups']} group(s), "
          f"{s['faces_named']} named by carry-over, {s['faces_hidden']} hidden as angles, "
          f"{s['same_person_hidden']} hidden as the same person, "
          f"{s['conflicts']} conflict(s){'' if apply else ' (dry run)'}")
    return {"conflicts": plan["conflicts"], "stats": plan["stats"]}


# ---------------------------------------------------------------------
# Snapshots, change log, undo
# ---------------------------------------------------------------------
def _face_states(conn, file_id):
    return {r["id"]: [r["person_id"], int(r["is_angle"] or 0), r["video_group_id"]] for r in conn.execute(
        "SELECT id, person_id, is_angle, video_group_id FROM faces WHERE file_id = ?", (file_id,))}


def _new_run_folder(kind):
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    folder = BACKUP_ROOT / f"video-rescan-{stamp}-{kind}"
    n = 1
    while folder.exists():
        n += 1
        folder = BACKUP_ROOT / f"video-rescan-{stamp}-{kind}-{n}"
    folder.mkdir(parents=True)
    return folder


def backup_database(folder):
    """Full copy of the database (SQLite online backup). Raises if there is not enough room or it fails."""
    size = Path(DB_PATH).stat().st_size
    free = shutil.disk_usage(folder).free
    if free < size * 1.2 + 50 * 1024 * 1024:
        raise RuntimeError(f"not enough free space for the database backup ({free // (1024 * 1024)} MB free, "
                           f"about {size * 12 // 10 // (1024 * 1024) + 50} MB needed)")
    dest = folder / "repository-before.db"
    src = sqlite3.connect(DB_PATH, timeout=30)
    dst = sqlite3.connect(str(dest))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    check = sqlite3.connect(str(dest))
    try:
        if check.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise RuntimeError("the database backup did not pass its check")
    finally:
        check.close()
    return dest


def _write_log(folder, file_id, before, after):
    """Appends every face of file_id whose state changed, or that was added, to changes.jsonl."""
    lines = []
    for fid, new in after.items():
        old = before.get(fid)
        if old != new:
            lines.append({"file_id": file_id, "face_id": fid, "old": old, "new": new})
    if lines:
        with open(folder / "changes.jsonl", "a", encoding="utf-8") as fh:
            for line in lines:
                fh.write(json.dumps(line) + "\n")
    return len(lines)


def _set_last_run(folder):
    with get_conn() as conn:
        conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?) "
                     "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (_LAST_RUN_KEY, str(folder)))


def last_run_info():
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (_LAST_RUN_KEY,)).fetchone()
    if not row:
        return None
    folder = Path(row["value"])
    log = folder / "changes.jsonl"
    if not log.exists():
        return None
    with open(log, encoding="utf-8") as fh:
        n = sum(1 for _ in fh)
    return {"folder": str(folder), "changes": n}


def undo_last_run():
    """
    Puts back every face the last applied re-scan changed, newest change
    first, but only where the face is still exactly as the re-scan left
    it (a face tagged or changed since is skipped and counted). Faces the
    re-scan added (re-detect) are removed again with their crops.
    """
    if is_job_active():
        return {"status": "blocked", "reason": "a re-scan is running or paused"}
    info = last_run_info()
    if not info:
        return {"status": "nothing_to_undo"}
    folder = Path(info["folder"])
    log = folder / "changes.jsonl"
    entries = []
    if log.exists():  # A run may have only cleared deletion memory
        with open(log, encoding="utf-8") as fh:
            entries = [json.loads(line) for line in fh if line.strip()]
    restored = removed = skipped = 0
    removed_ids = []
    with get_conn() as conn:
        for e in reversed(entries):
            row = conn.execute("SELECT person_id, is_angle, video_group_id FROM faces WHERE id = ?",
                               (e["face_id"],)).fetchone()
            if row is None:
                skipped += 1
                continue
            if [row["person_id"], int(row["is_angle"] or 0), row["video_group_id"]] != e["new"]:
                skipped += 1
                continue
            if e["old"] is None:
                conn.execute("DELETE FROM faces WHERE id = ?", (e["face_id"],))
                removed_ids.append(e["face_id"])
                removed += 1
            else:
                conn.execute("UPDATE faces SET person_id = ?, is_angle = ?, video_group_id = ? WHERE id = ?",
                             (e["old"][0], e["old"][1], e["old"][2], e["face_id"]))
                restored += 1
        conn.execute("DELETE FROM app_settings WHERE key = ?", (_LAST_RUN_KEY,))
        # Deletion memory cleared by "bring back faces I previously deleted" comes back.
        for tomb_file in folder.glob("file_*_tombstones_before.json"):
            tombs = json.loads(tomb_file.read_text())
            for t in tombs["tombstones"]:
                conn.execute("INSERT INTO deleted_face_embeddings (file_hash, embedding) VALUES (?, ?)",
                             (tombs["file_hash"], base64.b64decode(t)))
    from deleted_faces import invalidate_cache
    invalidate_cache()
    from faces import delete_face_crop_file
    for fid in removed_ids:
        delete_face_crop_file(fid)
    if log.exists():
        log.rename(folder / "changes.undone.jsonl")
    for tomb_file in folder.glob("file_*_tombstones_before.json"):
        tomb_file.rename(tomb_file.with_suffix(".undone.json"))
    print(f"  [video-faces] undo {folder.name}: {restored} restored, {removed} removed, {skipped} skipped")
    return {"status": "undone", "restored": restored, "removed": removed, "skipped": skipped,
            "folder": str(folder)}


# ---------------------------------------------------------------------
# One video (Lightbox / Android viewer)
# ---------------------------------------------------------------------
def rescan_one_video(file_id, dry_run=True, redetect=False, include_deleted=False):
    """
    The one-video re-scan. dry_run: counts only, nothing written (with
    redetect: the frames that would be read and the time estimate). Real
    run: a snapshot of this video's faces is saved first (its backup:
    only this video's face rows can change), then the faces are regrouped
    (redetect: new frames read first), unnamed main faces go through the
    normal matching, and every change is logged so "Undo" can put it back.
    include_deleted: the viewer's "bring back faces
    I previously deleted" box; it implies redetect, like the photo re-scan.
    """
    if include_deleted:
        redetect = True
    with get_conn() as conn:
        row = conn.execute("SELECT id, file_type, duration, current_path, file_hash FROM files WHERE id = ? AND is_deleted = 0",
                           (file_id,)).fetchone()
    if not row:
        raise ValueError("No such file")
    if row["file_type"] != "video":
        raise ValueError("This is not a video")
    if is_job_active():
        return {"status": "blocked", "reason": "the library re-scan is running or paused"}
    from repo_config import get_video_face_frames
    frames_setting = get_video_face_frames()

    if dry_run:
        if redetect:
            frames = _frames_for(row["current_path"], frames_setting)
            spf = get_seconds_per_frame()
            return {"status": "dry_run", "redetect": True, "frames": frames, "frames_setting": frames_setting,
                    "estimated_seconds": round(frames * spf, 1) if spf else None}
        result = regroup_video(file_id, apply=False)
        return {"status": "dry_run", "redetect": False, **result}

    folder = _new_run_folder(f"file{file_id}")
    with get_conn() as conn:
        before = _face_states(conn, file_id)
    (folder / f"file_{file_id}_before.json").write_text(json.dumps({"file_id": file_id, "faces": before}))
    added = 0
    if include_deleted and row["file_hash"]:
        # Keep the deletion memory this run clears, so undo can put it back.
        with get_conn() as conn:
            tombs = [base64.b64encode(r["embedding"]).decode() for r in conn.execute(
                "SELECT embedding FROM deleted_face_embeddings WHERE file_hash = ?", (row["file_hash"],))]
        if tombs:
            (folder / f"file_{file_id}_tombstones_before.json").write_text(
                json.dumps({"file_id": file_id, "file_hash": row["file_hash"], "tombstones": tombs}))
    if redetect:
        from faces import regenerate_faces_for_file
        added = regenerate_faces_for_file(file_id, include_previously_deleted=include_deleted)  # reads the new frames, regroups and matches
        result = regroup_video(file_id, apply=False)  # report of the final state (nothing left to change)
    else:
        result = regroup_video(file_id, apply=True)
        from face_clustering import cluster_faces
        cluster_faces(file_id=file_id)
    with get_conn() as conn:
        propagate_angles(conn, file_id)
        after = _face_states(conn, file_id)
    changed = _write_log(folder, file_id, before, after)
    report = {"file_id": file_id, "redetect": redetect, "include_deleted": include_deleted, "new_faces": added, "changed_faces": changed,
              "conflicts": result["conflicts"], "stats": result["stats"],
              "to_tag_before": _count_to_tag_states(file_id, before), "to_tag_after": _count_to_tag(file_id)}
    (folder / "report.json").write_text(json.dumps(report, indent=1))
    if changed or any(folder.glob("file_*_tombstones_before.json")):
        (folder / "changes.jsonl").touch()  # undo needs the log, even an empty one
        _set_last_run(folder)
    return {"status": "done", **report, "folder": str(folder)}


def _frames_for(path, frames_setting):
    from faces import _open_video
    import cv2
    cap = _open_video(path)
    try:
        if not cap.isOpened():
            return 0
        return len(sample_frame_indices(int(cap.get(cv2.CAP_PROP_FRAME_COUNT)), cap.get(cv2.CAP_PROP_FPS) or 0,
                                        frames_setting))
    finally:
        cap.release()


def _count_to_tag(file_id):
    with get_conn() as conn:
        return conn.execute(
            "SELECT COUNT(*) c FROM faces f LEFT JOIN persons p ON p.id = f.person_id "
            "WHERE f.file_id = ? AND f.is_angle = 0 AND (f.person_id IS NULL OR p.name GLOB 'Person [0-9]*')",
            (file_id,)).fetchone()["c"]


def _count_to_tag_states(file_id, states):
    with get_conn() as conn:
        names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM persons")}
    return sum(1 for pid, angle, _ in states.values()
               if not angle and (pid is None or AUTO_NAME_RE.match(names.get(pid) or "Person 0")))


# ---------------------------------------------------------------------
# Library re-scan job (Configuration)
# ---------------------------------------------------------------------
_lock = threading.Lock()
_pause = threading.Event()
_job = None  # loaded from app_settings on first use


def _empty_job():
    return {"status": "idle", "run_id": None, "scope": None, "dry_run": None, "folder": None, "backup": None,
            "total": 0, "processed": 0, "remaining": [], "stats": _zero_stats(), "conflicts": [],
            "started_at": None, "finished_at": None, "error": None}


def _zero_stats():
    return {"videos_changed": 0, "groups": 0, "faces_named": 0, "faces_hidden": 0, "conflicts": 0,
            "same_person_hidden": 0, "to_tag_before": 0, "to_tag_after": 0}


def _load_job():
    global _job
    if _job is None:
        with get_conn() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (_JOB_KEY,)).fetchone()
        _job = json.loads(row["value"]) if row else _empty_job()
        if _job.get("status") == "running":
            _job["status"] = "paused"  # the program stopped during a run: finished videos stay done
            _save_job()
    return _job


_SAVE_EVERY = 25  # videos between two saves of the job state while running (a restart redoes at most these)


def _save_job():
    # Only the first 200 conflicts are kept in the saved state (the full list stays in memory and goes to
    # report.json); writing a growing list after every video made big runs slow.
    state = dict(_job)
    state["conflicts"] = _job["conflicts"][:200]
    with get_conn() as conn:
        conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?) "
                     "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (_JOB_KEY, json.dumps(state)))


def get_job_status():
    with _lock:
        job = dict(_load_job())
    job.pop("remaining", None)
    job["conflicts"] = job["conflicts"][:200]
    job["last_run"] = last_run_info()
    return job


def is_job_active():
    with _lock:
        return _load_job()["status"] in ("running", "paused")


def _video_ids(scope):
    """Videos to re-scan, by scope: "untagged" (default) = some visible face still without a real name;
    "all" = every video with two or more faces."""
    sql = ("SELECT f.id FROM files f WHERE f.file_type = 'video' AND f.is_deleted = 0 "
           "AND (SELECT COUNT(*) FROM faces x WHERE x.file_id = f.id) >= 2")
    if scope == "untagged":
        sql += (" AND EXISTS (SELECT 1 FROM faces x LEFT JOIN persons p ON p.id = x.person_id "
                "WHERE x.file_id = f.id AND x.is_angle = 0 AND (x.person_id IS NULL OR p.name GLOB 'Person [0-9]*'))")
    with get_conn() as conn:
        return [r["id"] for r in conn.execute(sql + " ORDER BY f.id")]


def start_job(scope="untagged", dry_run=True):
    from background_jobs import is_running
    if scope not in ("untagged", "all"):
        raise ValueError("scope must be untagged or all")
    if is_running():
        return {"status": "blocked", "reason": "processing"}
    with _lock:
        job = _load_job()
        if job["status"] in ("running", "paused"):
            return {"status": "already_active", "job_status": job["status"]}
    ids = _video_ids(scope)
    folder = backup = None
    if not dry_run:
        try:
            folder = _new_run_folder("library")
            backup = backup_database(folder)  # mandatory: no backup, no run
        except Exception as e:
            return {"status": "backup_failed", "error": f"{type(e).__name__}: {e}"}
    global _job
    with _lock:
        _job = _empty_job()
        _job.update({"status": "running", "run_id": datetime.now().strftime("%Y%m%d-%H%M%S"), "scope": scope,
                     "dry_run": bool(dry_run), "folder": str(folder) if folder else None,
                     "backup": str(backup) if backup else None, "total": len(ids), "remaining": ids,
                     "started_at": datetime.now().isoformat()})
        _save_job()
        _pause.clear()
    threading.Thread(target=_run_job, daemon=True).start()
    return {"status": "started", "total": len(ids), "dry_run": bool(dry_run), "backup": str(backup) if backup else None}


def pause_job():
    with _lock:
        if _load_job()["status"] != "running":
            return {"status": _job["status"]}
    _pause.set()
    return {"status": "pausing"}


def resume_job():
    from background_jobs import is_running
    if is_running():
        return {"status": "blocked", "reason": "processing"}
    with _lock:
        job = _load_job()
        if job["status"] != "paused":
            return {"status": job["status"]}
        job["status"] = "running"
        _save_job()
        _pause.clear()
    threading.Thread(target=_run_job, daemon=True).start()
    return {"status": "resumed"}


def _needs_clustering(file_id):
    with get_conn() as conn:
        return conn.execute("SELECT 1 FROM faces WHERE file_id = ? AND person_id IS NULL AND is_angle = 0 LIMIT 1",
                            (file_id,)).fetchone() is not None


def _run_job():
    from face_clustering import cluster_faces, _get_person_average_embeddings
    averages = None  # every person's average look, read once per run (not once per video)
    from face_quality import flag  # Optimized people are left alone by the library run (Q3)
    skip = frozenset()
    if flag("optimize_faces"):
        from person_summary import optimized_ids
        skip = frozenset(optimized_ids())
    try:
        while True:
            with _lock:
                if _pause.is_set():
                    _job["status"] = "paused"
                    _save_job()
                    return
                if not _job["remaining"]:
                    break
                file_id = _job["remaining"][0]
                dry_run, folder = _job["dry_run"], _job["folder"]
            if dry_run:
                result = regroup_video(file_id, apply=False, skip_persons=skip)
                changed = bool(result["stats"]["faces_named"] or result["stats"]["faces_hidden"])
            else:
                with get_conn() as conn:
                    before = _face_states(conn, file_id)
                result = regroup_video(file_id, apply=True, skip_persons=skip)
                if _needs_clustering(file_id):
                    if averages is None:
                        averages = _get_person_average_embeddings()
                    cluster_faces(file_id=file_id, person_averages=averages)
                with get_conn() as conn:
                    propagate_angles(conn, file_id)
                    after = _face_states(conn, file_id)
                changed = _write_log(Path(folder), file_id, before, after) > 0
            with _lock:
                st = _job["stats"]
                for k in ("groups", "faces_named", "faces_hidden", "conflicts", "same_person_hidden",
                          "to_tag_before", "to_tag_after"):
                    st[k] = st.get(k, 0) + result["stats"][k]
                st["videos_changed"] += 1 if changed else 0
                _job["conflicts"].extend(result["conflicts"])
                _job["remaining"].pop(0)
                _job["processed"] += 1
                if _job["processed"] % _SAVE_EVERY == 0:
                    _save_job()
        with _lock:
            _job["status"] = "done"
            _job["finished_at"] = datetime.now().isoformat()
            _save_job()
            folder = _job["folder"]
            report = {k: _job[k] for k in ("run_id", "scope", "dry_run", "backup", "total", "processed",
                                            "stats", "conflicts", "started_at", "finished_at")}
        if folder:
            Path(folder, "report.json").write_text(json.dumps(report, indent=1))
            if Path(folder, "changes.jsonl").exists():
                _set_last_run(folder)
        print(f"  [video-faces] re-scan {'dry run ' if report['dry_run'] else ''}done: {report['stats']}")
    except Exception as e:
        traceback.print_exc()
        with _lock:
            _job["status"] = "error"
            _job["error"] = f"{type(e).__name__}: {e}"
            _job["finished_at"] = datetime.now().isoformat()
            _save_job()


def stop_job():
    """
    Ends a PAUSED library run for good: the videos already done stay done
    (and can be undone with "Undo last re-scan"), the rest are not touched.
    """
    with _lock:
        job = _load_job()
        if job["status"] != "paused":
            return {"status": job["status"]}
        job["status"] = "stopped"
        job["finished_at"] = datetime.now().isoformat()
        job["remaining"] = []
        _save_job()
        folder = job["folder"]
        report = {k: job[k] for k in ("run_id", "scope", "dry_run", "backup", "total", "processed",
                                       "stats", "conflicts", "started_at", "finished_at")}
    if folder:
        Path(folder, "report.json").write_text(json.dumps(report, indent=1))
        if Path(folder, "changes.jsonl").exists():
            _set_last_run(folder)
    return {"status": "stopped"}


def clear_finished_job():
    """Lets a finished, failed or dry-run job's report be dismissed (a paused job must be resumed or finished)."""
    global _job
    with _lock:
        if _load_job()["status"] in ("running", "paused"):
            return {"status": _job["status"]}
        _job = _empty_job()
        _save_job()
    return {"status": "idle"}
