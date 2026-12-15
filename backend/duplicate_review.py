from pathlib import Path
from db import get_conn
from faces import detect_and_store_faces_for_row
from geocoding import geocode_single_file


# limit/offset are optional; None keeps the full, unpaged list.
def get_duplicates_by_status(status="pending", limit=None, offset=0):
    """
    Returns suspected-duplicate files with the given review_status,
    each paired with the file it was matched against (the one kept /
    not flagged), for the Duplicate Review tab.

    Excludes a pairing where EITHER side has since been deleted (moved
    to the bin) -- without this, a suspected duplicate could still show
    up for review pointing at a "kept" original that's no longer
    really there, or a duplicate that was itself binned could still
    appear waiting for a decision that no longer makes sense.
    """
    with get_conn() as conn:
        rows = conn.execute("""
            SELECT
                f.id, f.original_path, f.true_datetime, f.duplicate_of, f.duplicate_reason,
                f.make, f.model, f.gps_lat, f.gps_lon, f.location_text, f.width, f.height, f.file_type,
                k.original_path AS keep_original_path, k.true_datetime AS keep_true_datetime,
                k.make AS keep_make, k.model AS keep_model, k.gps_lat AS keep_gps_lat,
                k.gps_lon AS keep_gps_lon, k.location_text AS keep_location_text,
                k.width AS keep_width, k.height AS keep_height, k.file_type AS keep_file_type
            FROM files f
            LEFT JOIN files k ON k.id = f.duplicate_of
            WHERE f.is_duplicate = 1 AND f.review_status = ?
              AND f.is_deleted = 0 AND (k.id IS NULL OR k.is_deleted = 0)
            ORDER BY f.true_datetime ASC, f.id ASC
        """ + (
            # optional page (limit/offset). id breaks ties so pages
            # never overlap or skip when several files share a datetime.
            " LIMIT ? OFFSET ?" if limit is not None else ""
        ), (status, limit, offset) if limit is not None else (status,)).fetchall()

    results = []
    for r in rows:
        d = dict(r)
        d["filename"] = Path(d["original_path"]).name if d["original_path"] else f"file id={d['id']}"
        d["keep_filename"] = Path(d["keep_original_path"]).name if d["keep_original_path"] else None
        del d["original_path"]
        del d["keep_original_path"]
        results.append(d)
    return results


def get_pending_duplicate_count():
    with get_conn() as conn:
        row = conn.execute("""
            SELECT COUNT(*) AS c FROM files f
            LEFT JOIN files k ON k.id = f.duplicate_of
            WHERE f.is_duplicate = 1 AND f.review_status = 'pending'
              AND f.is_deleted = 0 AND (k.id IS NULL OR k.is_deleted = 0)
        """).fetchone()
    return row["c"]


def confirm_duplicate(file_id: int):
    """
    User confirms this file really IS a duplicate. Leaves is_duplicate=1
    so it stays hidden from the Gallery; purge_confirmed_duplicates()
    can later permanently delete it from disk.
    """
    with get_conn() as conn:
        conn.execute(
            "UPDATE files SET review_status = 'confirmed', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (file_id,)
        )
    return {"status": "confirmed", "id": file_id}


def reject_duplicate(file_id: int):
    """
    User says this was flagged incorrectly -- restore it to the Gallery
    as a normal, non-duplicate file. Since duplicate-flagged files skip
    face detection and geocoding during the pipeline, those stages are
    run now via process_restored_file() so the restored file isn't
    missing data other Gallery items have.
    """
    with get_conn() as conn:
        conn.execute(
            "UPDATE files SET is_duplicate = 0, review_status = 'rejected', duplicate_of = NULL, "
            "processing_status = 'indexed', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (file_id,)
        )
    process_restored_file(file_id)
    return {"status": "restored", "id": file_id}


def process_restored_file(file_id: int):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()

    if not row:
        print(f"  [restore] file_id={file_id} not found")
        return

    try:
        n_faces = detect_and_store_faces_for_row(row)
        print(f"  [restore] file_id={file_id}: {n_faces} face(s) detected")
    except Exception as e:
        print(f"  [restore] Face detection failed for file_id={file_id}: {e}")

    try:
        if geocode_single_file(file_id):
            print(f"  [restore] file_id={file_id}: location geocoded")
    except Exception as e:
        print(f"  [restore] Geocoding failed for file_id={file_id}: {e}")


def purge_confirmed_duplicates(dry_run=False):
    """
    "Purge Confirmed" in the Duplicates tab. Previously an immediate,
    unrecoverable delete straight off disk -- now routes through the
    exact same soft-delete the Bin uses everywhere else (see
    bin_management.soft_delete_file), so a confirmed duplicate lands
    in the Bin restorable and on the same 30-day auto-purge clock as
    anything deleted from Gallery, rather than being gone the instant
    this runs.
    """
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, current_path, original_path FROM files "
            "WHERE is_duplicate = 1 AND review_status = 'confirmed' AND is_deleted = 0"
        ).fetchall()

    if not rows:
        return {"purged": 0, "freed_bytes": 0, "failed": 0, "items": []}

    from bin_management import soft_delete_file

    purged, failed, freed_bytes = 0, 0, 0
    items = []

    for row in rows:
        path_str = row["current_path"] or row["original_path"]
        path = Path(path_str) if path_str else None
        size = path.stat().st_size if path and path.exists() else 0

        if dry_run:
            items.append({"id": row["id"], "path": str(path) if path else None,
                          "status": "would_delete", "size_bytes": size})
            purged += 1
            freed_bytes += size
            continue

        if soft_delete_file(row["id"]):
            purged += 1
            freed_bytes += size
            items.append({"id": row["id"], "path": str(path) if path else None,
                          "status": "moved_to_bin", "size_bytes": size})
        else:
            failed += 1
            items.append({"id": row["id"], "path": str(path) if path else None,
                          "status": "failed", "error": "file record not found"})

    return {"purged": purged, "freed_bytes": freed_bytes, "failed": failed, "items": items}


# ---------------------------------------------------------------------------
# bulk "move every exact duplicate to the Bin".
#
# Only the flagged copy (is_duplicate = 1, its file in __duplicates__) is ever
# moved; the file it points at (duplicate_of, a normal library file with
# is_duplicate = 0) is always kept. Because a moved row must be a duplicate
# and its kept row must be live and not a duplicate, every content hash keeps
# at least one live file. "Exact" means the two stored SHA-256 values are
# equal; the duplicate_reason text is not parsed, and near-duplicates
# (perceptual match, different bytes) never qualify.
# ---------------------------------------------------------------------------
EXACT_BATCH_SIZE = 500
EXACT_SAMPLE_SIZE = 20

# skip reasons, as shown to the user in the preview and the result.
SKIP_REASONS = {
    "keep_binned": "original is in the Bin",
    "keep_is_duplicate": "original is itself flagged as a duplicate",
    "keep_missing_on_disk": "original file not found on disk",
    "size_differs": "original and copy differ in size on disk",
    "copy_has_own_data": "copy has its own faces, event or manual location",
    "changed": "pair changed since the scan started",
}


def find_exact_duplicate_candidates():
    """
    ids of pending flagged copies whose stored file_hash equals
    their kept file's (any state of the kept file; _check_pair() decides).
    Returns (ids ordered by id, near_duplicates_excluded) where the second
    value counts pending pairs that are NOT exact, for the preview text.
    One pass over files with a primary-key join; no index needed.
    """
    with get_conn() as conn:
        ids = [r["id"] for r in conn.execute("""
            SELECT f.id FROM files f
            JOIN files k ON k.id = f.duplicate_of
            WHERE f.is_duplicate = 1 AND f.review_status = 'pending' AND f.is_deleted = 0
              AND f.file_hash IS NOT NULL AND f.file_hash != '' AND k.file_hash = f.file_hash
            ORDER BY f.id
        """).fetchall()]
        # Pending pairs as the tab counts them, whose hashes differ (or are missing).
        near = conn.execute("""
            SELECT COUNT(*) AS c FROM files f
            LEFT JOIN files k ON k.id = f.duplicate_of
            WHERE f.is_duplicate = 1 AND f.review_status = 'pending'
              AND f.is_deleted = 0 AND (k.id IS NULL OR k.is_deleted = 0)
              AND NOT (f.file_hash IS NOT NULL AND f.file_hash != '' AND k.file_hash IS NOT NULL
                       AND k.file_hash = f.file_hash)
        """).fetchone()["c"]
    return ids, near


def _disk_size(path_str):
    # size on disk, or None when the path is empty or missing.
    # files.file_size is not used: it comes from exiftool text output.
    if not path_str:
        return None
    try:
        p = Path(path_str)
        return p.stat().st_size if p.is_file() else None
    except OSError:
        return None


def _check_pair(row, face_count):
    """
    decides one candidate, read fresh from the database just
    before it would be moved. Returns (None, size_bytes) when it may be
    binned, or (reason_key, 0) when it must be skipped. Inputs: a row from
    the batch query in bin_exact_duplicates(); face_count = faces on the copy.
    """
    if (row["is_duplicate"] != 1 or row["review_status"] != "pending" or row["is_deleted"]
            or not row["file_hash"] or row["k_hash"] != row["file_hash"]):
        return "changed", 0
    if row["k_is_deleted"]:
        return "keep_binned", 0
    if row["k_is_duplicate"]:
        return "keep_is_duplicate", 0
    keep_size = _disk_size(row["k_path"])
    if keep_size is None:
        return "keep_missing_on_disk", 0
    copy_size = _disk_size(row["current_path"])
    # A copy whose own file is already gone has nothing to lose; its row is
    # binned like any other. A copy that exists must match the kept size.
    if copy_size is not None and copy_size != keep_size:
        return "size_differs", 0
    own_event = (row["event_text"] or "").strip()
    keep_event = (row["k_event"] or "").strip()
    manual_loc_lost = bool(row["location_is_manual"]) and (
        (row["location_text"] or "") != (row["k_location_text"] or ""))
    if face_count > 0 or (own_event and own_event != keep_event) or manual_loc_lost:
        return "copy_has_own_data", 0
    return None, copy_size or 0


def bin_exact_duplicates(dry_run=True, progress=None, should_cancel=None):
    """
    moves every eligible exact duplicate copy to the Bin, or with
    dry_run=True only reports what it would do (nothing is written).

    progress(stats) is called after each batch with the running result;
    should_cancel() is checked between batches and stops the run there.
    Each file is re-read and checked just before it is moved, and moved by
    the shared bin_management.soft_delete_file(), then marked 'confirmed'
    (so a restore from the Bin returns it as a confirmed duplicate, like the
    existing purge). A stop at any point leaves each file either binned or
    untouched; running again picks up the rest.

    Returns {dry_run, total, done, moved, skipped, failed, bytes,
    skip_reasons {key: count}, skip_labels, near_duplicates_excluded,
    sample [{id, filename, keep_id, keep_filename, size_bytes}], cancelled}.
    "moved" counts files that would be moved in a dry run.
    """
    from bin_management import soft_delete_file

    ids, near = find_exact_duplicate_candidates()
    stats = {
        "dry_run": bool(dry_run), "total": len(ids), "done": 0, "moved": 0, "skipped": 0,
        "failed": 0, "bytes": 0, "skip_reasons": {}, "skip_labels": SKIP_REASONS,
        "near_duplicates_excluded": near, "sample": [], "cancelled": False,
    }
    if progress:
        progress(dict(stats))

    for start in range(0, len(ids), EXACT_BATCH_SIZE):
        if should_cancel and should_cancel():
            stats["cancelled"] = True
            break
        batch = ids[start:start + EXACT_BATCH_SIZE]
        marks = ",".join("?" * len(batch))
        with get_conn() as conn:
            rows = conn.execute(f"""
                SELECT f.id, f.current_path, f.original_path, f.file_hash, f.is_duplicate,
                       f.review_status, f.is_deleted, f.event_text, f.location_is_manual,
                       f.location_text,
                       k.id AS k_id, k.current_path AS k_path, k.original_path AS k_original_path,
                       k.file_hash AS k_hash, k.is_deleted AS k_is_deleted,
                       k.is_duplicate AS k_is_duplicate, k.event_text AS k_event,
                       k.location_text AS k_location_text
                FROM files f JOIN files k ON k.id = f.duplicate_of
                WHERE f.id IN ({marks}) ORDER BY f.id
            """, batch).fetchall()
            faces = {r["file_id"]: r["c"] for r in conn.execute(
                f"SELECT file_id, COUNT(*) AS c FROM faces WHERE file_id IN ({marks}) GROUP BY file_id",
                batch).fetchall()}

        seen = set()
        for row in rows:
            seen.add(row["id"])
            reason, size = _check_pair(row, faces.get(row["id"], 0))
            if reason:
                stats["skipped"] += 1
                stats["skip_reasons"][reason] = stats["skip_reasons"].get(reason, 0) + 1
                continue
            if not dry_run:
                try:
                    ok = soft_delete_file(row["id"])
                except Exception as e:  # one bad file must not stop the run
                    print(f"  [exact-bin] file_id={row['id']} could not be binned: {e}")
                    ok = False
                if not ok:
                    stats["failed"] += 1
                    continue
                with get_conn() as conn:
                    conn.execute("UPDATE files SET review_status = 'confirmed', "
                                 "updated_at = CURRENT_TIMESTAMP WHERE id = ?", (row["id"],))
            stats["moved"] += 1
            stats["bytes"] += size
            if len(stats["sample"]) < EXACT_SAMPLE_SIZE:
                stats["sample"].append({
                    "id": row["id"],
                    "filename": Path(row["original_path"]).name if row["original_path"] else f"file id={row['id']}",
                    "keep_id": row["k_id"],
                    "keep_filename": Path(row["k_original_path"]).name if row["k_original_path"] else f"file id={row['k_id']}",
                    "size_bytes": size,
                })
        # a candidate whose row vanished (purged meanwhile) counts as changed.
        for _ in range(len(batch) - len(seen)):
            stats["skipped"] += 1
            stats["skip_reasons"]["changed"] = stats["skip_reasons"].get("changed", 0) + 1
        stats["done"] += len(batch)
        if progress:
            progress(dict(stats, skip_reasons=dict(stats["skip_reasons"]), sample=list(stats["sample"])))
    return stats
