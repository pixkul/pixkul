"""
junk_cleanup.py

Finds and removes database records for filesystem-artifact files
(macOS AppleDouble sidecars like "._IMG_0001.HEIC", .DS_Store,
Thumbs.db) that were mistakenly ingested by earlier pipeline runs
before scan-time filtering existed. One-time cleanup tool; going
forward, pipeline.py's scan_source() filters these out before they're
ever inserted.
"""
from pathlib import Path
from db import get_conn

JUNK_NAMES = {".DS_Store", "Thumbs.db", "desktop.ini"}


def _is_junk_filename(filename: str) -> bool:
    if filename.startswith("._"):
        return True
    if filename in JUNK_NAMES:
        return True
    return False


def find_junk_file_records():
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM files").fetchall()

    junk_rows = []
    for row in rows:
        orig_name = Path(row["original_path"]).name if row["original_path"] else ""
        curr_name = Path(row["current_path"]).name if row["current_path"] else ""
        if _is_junk_filename(orig_name) or _is_junk_filename(curr_name):
            junk_rows.append(row)
    return junk_rows


def purge_junk_file_records(dry_run=False):
    junk_rows = find_junk_file_records()
    if not junk_rows:
        return {"found": 0, "removed": 0, "files_deleted_from_disk": 0, "items": []}

    removed, disk_deletes = 0, 0
    items = []

    for row in junk_rows:
        filename = Path(row["current_path"] or row["original_path"] or "").name
        disk_path = Path(row["current_path"]) if row["current_path"] else None
        action = "would_remove" if dry_run else "removed"

        if not dry_run:
            if disk_path and disk_path.exists():
                try:
                    disk_path.unlink()
                    disk_deletes += 1
                except Exception as e:
                    action = f"db_removed_but_disk_delete_failed: {e}"

            with get_conn() as conn:
                conn.execute("DELETE FROM faces WHERE file_id = ?", (row["id"],))
                conn.execute("DELETE FROM files WHERE id = ?", (row["id"],))

        removed += 1
        items.append({"id": row["id"], "filename": filename, "action": action})

    return {
        "found": len(junk_rows),
        "removed": removed if not dry_run else 0,
        "files_deleted_from_disk": disk_deletes,
        "items": items,
    }
