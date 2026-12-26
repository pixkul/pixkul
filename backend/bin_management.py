"""
bin_management.py

The "bin" for files deleted from Gallery -- soft-deleted (files.is_deleted
= 1, physically moved to DELETED_DIR) rather than removed outright, with
manual restore, manual permanent-purge, and an auto-purge after 30 days.

Every OTHER tab that shows files (Gallery, Locations, Map, Memories,
Smart Query) already correctly excludes is_deleted=1 files in its own
query -- confirmed by reading each one directly, not assumed. Two real
gaps existed and are fixed alongside this module: /api/persons' face
count/listing didn't join against files at all (a deleted file's faces
kept counting and showing), and duplicate_review.py's queries didn't
exclude a deleted file on either side of a suspected-duplicate pairing.
Both fixes mean restoring a file needs no separate "resync" step of its
own -- every one of these queries checks is_deleted live, so flipping
the flag back to 0 on restore is already sufficient for every tab to
correctly show the file (and its faces/location/duplicate status)
again, automatically.
"""
from pathlib import Path
from datetime import datetime, timedelta
import shutil
from db import get_conn
from config import DELETED_DIR


def soft_delete_file(file_id):
    """
    The one, shared soft-delete: moves a file's physical copy into
    DELETED_DIR, records path_before_delete (so restore knows exactly
    where it belongs back in the organized repository -- not
    original_path, which is its pre-import location), and sets
    is_deleted=1.

    Both Gallery's own delete (main.py's /api/media/{id} endpoint) and
    Duplicates' "Purge Confirmed" action call this same function now,
    rather than each having its own separate deletion logic -- a
    duplicate purged this way lands in the Bin exactly like any other
    deleted file, restorable and auto-purged on the same 30-day clock,
    instead of the harder, immediate, unrecoverable delete duplicates
    used before this.

    Returns True if the file was found and soft-deleted, False if no
    file with this id exists. safe to call on an already-deleted
    file (is_deleted=1): it returns True and changes nothing.
    """
    with get_conn() as conn:
        row = conn.execute("SELECT current_path, is_deleted FROM files WHERE id = ?", (file_id,)).fetchone()
        if not row:
            return False
        # Already in the Bin -> nothing to do. Re-running the update
        # below would overwrite path_before_delete with the __deleted__ path
        # and restore could no longer put the file back where it belongs.
        if row["is_deleted"]:
            return True
        src = Path(row["current_path"]) if row["current_path"] else None
        original_current_path = row["current_path"]
        dest = row["current_path"]
        if src and src.exists():
            DELETED_DIR.mkdir(parents=True, exist_ok=True)
            # Unique name in the Bin, so a same-named file already there is
            # never replaced; same names are common among exact duplicates.
            from organizer import _unique_path
            dest = _unique_path(DELETED_DIR / src.name)
            shutil.move(str(src), str(dest))
        conn.execute(
            "UPDATE files SET is_deleted = 1, current_path = ?, "
            "path_before_delete = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (str(dest) if dest else None, original_current_path, file_id))
    return True


def list_binned_files():
    """
    Returns every currently-binned file, each with days_remaining
    until it's eligible for auto-purge (30 days from when it was
    deleted, i.e. from updated_at at the time is_deleted was set --
    no separate "deleted_at" column needed, since delete_media()
    already stamps updated_at when it sets is_deleted=1, and nothing
    else updates a deleted file's row afterward).
    """
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, original_path, updated_at, file_type, true_datetime "
            "FROM files WHERE is_deleted = 1 ORDER BY updated_at DESC"
        ).fetchall()

    results = []
    now = datetime.utcnow()
    for r in rows:
        d = dict(r)
        d["filename"] = Path(d["original_path"]).name if d["original_path"] else f"file id={d['id']}"
        del d["original_path"]
        try:
            deleted_at = datetime.strptime(d["updated_at"], "%Y-%m-%d %H:%M:%S")
            days_elapsed = (now - deleted_at).total_seconds() / 86400
            d["days_remaining"] = max(0, round(30 - days_elapsed))
        except (TypeError, ValueError):
            # A malformed/missing timestamp shouldn't crash the whole
            # bin listing -- treat it conservatively as due for purge
            # soon rather than hide it or block the rest of the list.
            d["days_remaining"] = 0
        results.append(d)
    return results


def restore_file(file_id):
    """
    Moves a binned file back to exactly where it was in the organized
    repository before deletion (path_before_delete, captured by
    delete_media() at the moment it was binned -- NOT original_path,
    which is the file's pre-import location and not where it belongs
    in the organized library), and sets is_deleted back to 0.

    No separate "resync Faces/Locations/Map/Duplicates" step is needed
    here -- every one of those tabs' own queries checks is_deleted
    live (see this module's own docstring), so this flag flip alone
    is what makes the file, its faces, its location, and its
    duplicate-pairing status all reappear correctly and consistently.
    """
    with get_conn() as conn:
        row = conn.execute(
            "SELECT current_path, path_before_delete FROM files "
            "WHERE id = ? AND is_deleted = 1", (file_id,)
        ).fetchone()
    if not row:
        return {"status": "not_found"}

    src = Path(row["current_path"])
    dest_str = row["path_before_delete"]
    if not dest_str:
        # Shouldn't happen for anything deleted through delete_media()
        # after this feature shipped, but a file deleted by an older
        # version of the app (before path_before_delete existed)
        # could have this genuinely empty -- fail clearly rather than
        # guess at a destination and risk putting it somewhere wrong.
        return {"status": "error", "message": "No recorded original location for this file -- cannot restore automatically."}

    dest = Path(dest_str)
    if src.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dest))

    with get_conn() as conn:
        conn.execute(
            "UPDATE files SET is_deleted = 0, current_path = ?, "
            "path_before_delete = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (str(dest), file_id)
        )
    return {"status": "restored", "id": file_id}


def purge_file(file_id, verbose=True):
    """
    Permanently removes one binned file: every one of its faces
    (reusing person_management.delete_face() per face -- the exact
    same tombstone-scoped-by-photo, primary-face-reassignment,
    orphan-cleanup logic a normal single face delete already uses,
    not reimplemented here), its thumbnail, the physical file itself,
    and finally the file's own database row.

    Only operates on a file that's actually in the bin (is_deleted=1)
    -- this is a permanent-purge specifically for bin contents, not a
    general "delete any file outright" tool.
    """
    with get_conn() as conn:
        row = conn.execute(
            "SELECT current_path FROM files WHERE id = ? AND is_deleted = 1", (file_id,)
        ).fetchone()
    if not row:
        return False

    from person_management import delete_face
    with get_conn() as conn:
        face_ids = [r["id"] for r in conn.execute(
            "SELECT id FROM faces WHERE file_id = ?", (file_id,)
        ).fetchall()]
    for fid in face_ids:
        delete_face(fid)
        from faces import delete_face_crop_file
        delete_face_crop_file(fid)

    # generated playback copy and cached RAW preview go with the file.
    from playback_proxy import remove as remove_playback_copy
    from media_formats import remove_preview
    remove_playback_copy(file_id)
    if row["current_path"]:
        remove_preview(row["current_path"])

    from thumbnails import thumbnail_path_for
    thumb_path = thumbnail_path_for(file_id)
    if thumb_path.exists():
        try:
            thumb_path.unlink()
        except Exception as e:
            if verbose:
                print(f"  [bin] Could not delete thumbnail for file_id={file_id}: {e}")

    if row["current_path"]:
        path = Path(row["current_path"])
        if path.exists():
            try:
                path.unlink()
            except Exception as e:
                if verbose:
                    print(f"  [bin] Could not delete file on disk for file_id={file_id}: {e}")

    # The photo's enhanced versions go with it.
    from layers import purge_for_file
    purge_for_file(file_id)

    with get_conn() as conn:
        conn.execute("DELETE FROM files WHERE id = ?", (file_id,))

    if verbose:
        print(f"  [bin] Permanently purged file_id={file_id} ({len(face_ids)} face(s) with it).")
    return True


def purge_expired(days=30, verbose=True):
    """
    Permanently purges every binned file older than `days` since it
    was deleted. Called both when the bin is actually viewed
    (GET /api/bin) and once at server startup -- there's no true
    background scheduler in this app (APScheduler is a listed
    dependency but not actually wired up anywhere else either), so
    this is a deliberately simple, lower-risk lazy-check approach
    instead of standing up new always-on scheduling infrastructure:
    a file becomes eligible for purge at the 30-day mark, and is
    actually purged the next time one of these two moments happens
    after that -- not to the exact second, but not requiring a new,
    untested background process either.
    """
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, updated_at FROM files WHERE is_deleted = 1"
        ).fetchall()

    now = datetime.utcnow()
    cutoff = timedelta(days=days)
    purged = 0
    for row in rows:
        try:
            deleted_at = datetime.strptime(row["updated_at"], "%Y-%m-%d %H:%M:%S")
        except (TypeError, ValueError):
            continue  # malformed timestamp -- skip rather than guess
        if now - deleted_at >= cutoff:
            if purge_file(row["id"], verbose=verbose):
                purged += 1

    # Binned enhanced versions follow the same 30-day rule.
    from layers import purge_expired_layers
    purge_expired_layers(days)

    if verbose and purged:
        print(f"  [bin] Auto-purged {purged} file(s) past the {days}-day mark.")
    return purged


def purge_all_binned(verbose=True):
    """Empties the entire bin immediately -- the user-initiated 'Empty Bin' action."""
    with get_conn() as conn:
        file_ids = [r["id"] for r in conn.execute(
            "SELECT id FROM files WHERE is_deleted = 1"
        ).fetchall()]
    purged = 0
    for fid in file_ids:
        if purge_file(fid, verbose=verbose):
            purged += 1
    # Empty Bin also removes binned enhanced versions (counted with the files).
    from layers import purge_all_binned_layers
    purged += purge_all_binned_layers()
    return purged
