from db import get_files_by_status, update_metadata, mark_status, get_conn
from hashing import compute_sha256, compute_phash, is_image
from debug_logger import log_file, log_summary


def _find_existing_match(conn, file_hash, current_file_id):
    """
    Checks whether this exact file hash already exists among files that
    have ALREADY been organized/indexed in a PREVIOUS run -- catches
    the case where the same file gets copied into a different
    subfolder under data/input and re-processed later.
    """
    row = conn.execute(
        "SELECT id, current_path, original_path, width, height FROM files "
        "WHERE file_hash = ? AND id != ? "
        "AND processing_status IN ('organized', 'indexed') "
        "AND is_duplicate = 0 "
        # A binned file is not a live original; see _restore_binned_match().
        "AND is_deleted = 0 "
        "ORDER BY id LIMIT 1",
        (file_hash, current_file_id)
    ).fetchone()
    return row


def _restore_binned_match(file_hash, current_file_id):
    """
    When the only earlier file with this content is in the Bin, restore it
    (restore_file keeps its tags, faces, names and location) and return its
    row, so the caller flags the new copy a duplicate of it. Returns None
    when there is no binned match whose file is still on disk, or the
    restore fails -- the copy is then processed as a new file.
    """
    from pathlib import Path
    from bin_management import restore_file
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, current_path FROM files WHERE file_hash = ? AND id != ? "
            "AND is_deleted = 1 AND is_duplicate = 0 ORDER BY id DESC",
            (file_hash, current_file_id)
        ).fetchall()
    for r in rows:
        if r["current_path"] and Path(r["current_path"]).exists():
            if restore_file(r["id"]).get("status") == "restored":
                with get_conn() as conn:
                    return conn.execute(
                        "SELECT id, current_path, original_path, width, height FROM files WHERE id = ?",
                        (r["id"],)
                    ).fetchone()
    return None


def process_hashing_stage(limit=1000):
    rows = get_files_by_status("metadata_done", limit=limit)
    count = 0
    dup_count = 0
    error_count = 0
    for row in rows:
        path = row["current_path"] or row["original_path"]
        try:
            sha = compute_sha256(path)
            phash = compute_phash(path) if is_image(row["extension"]) else None
            update_metadata(row["id"], file_hash=sha, phash=phash)

            with get_conn() as conn:
                existing = _find_existing_match(conn, sha, row["id"])
            # No live original: a binned one is restored and becomes the original.
            if not existing:
                existing = _restore_binned_match(sha, row["id"])
            with get_conn() as conn:
                if existing:
                    from pathlib import Path
                    existing_name = Path(existing["original_path"] or "").name or f"id={existing['id']}"
                    reason = (
                        f'Identical file content (SHA256 match) as an already-organized file '
                        f'"{existing_name}" (id={existing["id"]}) from a previous run. This file '
                        f'was likely copied into the input folder again under a different '
                        f'subfolder or name.'
                    )
                    conn.execute("""
                        UPDATE files
                        SET is_duplicate = 1, duplicate_of = ?, duplicate_reason = ?,
                            review_status = 'pending', processing_status = 'deduped',
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                    """, (existing["id"], reason, row["id"]))
                else:
                    mark_status(row["id"], "hashed")
        except Exception as e:
            mark_status(row["id"], "error", error=str(e))
        count += 1
    return count
