"""
Bulk edits started from a Gallery selection.

Nothing here touches files on disk. Every change is recorded so the last
edit (or any earlier batch that was not undone) can be reverted exactly.
"""
from datetime import datetime

from db import get_conn

CHUNK = 500
EVENT_TEXT_MAX = 30          # same limit as the single-file event editor
LOCATION_TEXT_MAX = 200
FIELDS = {
    "date": ("true_datetime", "date_debug"),
    "location": ("location_text", "location_is_manual", "location_reviewed"),
    "event": ("event_text",),
}


def _chunks(seq, n=CHUNK):
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def resolve_selection(conn, file_ids, group_wheres, exclude_ids):
    """file_ids: explicit ids; group_wheres: [(where_sql, params)] from the
    Gallery filter; exclude_ids: ids clicked off inside a group.
    Returns a sorted list of live (not deleted, not duplicate) file ids."""
    ids = set()
    for chunk in _chunks(sorted({int(i) for i in file_ids or []})):
        marks = ",".join("?" * len(chunk))
        ids.update(r[0] for r in conn.execute(
            f"SELECT id FROM files WHERE id IN ({marks}) AND is_deleted = 0 AND is_duplicate = 0", chunk))
    for where, params in group_wheres:
        ids.update(r[0] for r in conn.execute(f"SELECT f.id FROM files f WHERE {where}", params))
    ids.difference_update(int(i) for i in exclude_ids or [])
    return sorted(ids)


def _validate(kind, value):
    if kind == "date":
        try:
            datetime.strptime(value or "", "%Y-%m-%d")
        except ValueError:
            raise ValueError("Date must be in YYYY-MM-DD format")
        return value
    text = (value or "").strip()
    if kind == "location":
        if not text:
            raise ValueError("Enter a location")
        if len(text) > LOCATION_TEXT_MAX:
            raise ValueError(f"Location is limited to {LOCATION_TEXT_MAX} characters.")
        return text
    if kind == "event":
        if len(text) > EVENT_TEXT_MAX:
            raise ValueError(f"Event name is limited to {EVENT_TEXT_MAX} characters.")
        return text or None
    raise ValueError(f"Unknown edit: {kind}")


def _new_datetime(old, date_str):
    """Keep the file's own time of day so files of one day keep their order;
    a file with no usable time gets 12:00:00 (as the single-file editor)."""
    time_part, sep = "12:00:00", " "
    if old and len(old) >= 19 and old[10] in (" ", "T"):
        # Keep the stored separator too: extracted dates use "T", manual ones
        # " ", and ORDER BY true_datetime compares the strings.
        time_part, sep = old[11:19], old[10]
    return f"{date_str}{sep}{time_part}"


def preview(conn, ids, kind, value):
    """How many files, and how many of them currently hold a different value."""
    if not ids:
        return {"count": 0, "differs": 0}
    differs = 0
    for chunk in _chunks(ids):
        marks = ",".join("?" * len(chunk))
        if kind == "date":
            differs += conn.execute(
                f"SELECT COUNT(*) FROM files WHERE id IN ({marks}) "
                f"AND (true_datetime IS NULL OR substr(true_datetime, 1, 10) != ?)", (*chunk, value)).fetchone()[0]
        elif kind == "location":
            differs += conn.execute(
                f"SELECT COUNT(*) FROM files WHERE id IN ({marks}) AND COALESCE(location_text, '') != ?",
                (*chunk, value or "")).fetchone()[0]
        else:
            differs += conn.execute(
                f"SELECT COUNT(*) FROM files WHERE id IN ({marks}) AND COALESCE(event_text, '') != ?",
                (*chunk, value or "")).fetchone()[0]
    return {"count": len(ids), "differs": differs}


def _exact_duplicate_ids(conn, ids):
    """Exact (SHA-256) duplicate copies of the given kept files (keeps a
    copy whose manual location differs from its original, so the location is
    copied to them too)."""
    out = []
    for chunk in _chunks(ids):
        marks = ",".join("?" * len(chunk))
        out += [r[0] for r in conn.execute(
            f"SELECT c.id FROM files c JOIN files k ON k.id = c.duplicate_of "
            f"WHERE c.duplicate_of IN ({marks}) AND c.is_duplicate = 1 AND c.is_deleted = 0 "
            f"AND c.file_hash IS NOT NULL AND c.file_hash = k.file_hash", chunk)]
    return out


def apply_bulk_edit(conn, ids, kind, value, progress=None):
    """Writes one batch. Returns {"batch_id", "count"}. Runs in the caller's
    connection; get_conn() commits on success and rolls back on an error,
    so a failure leaves nothing half-done."""
    value = _validate(kind, value)
    if not ids:
        raise ValueError("No files selected")
    targets = list(ids)
    if kind == "location":
        targets += [i for i in _exact_duplicate_ids(conn, ids) if i not in set(ids)]
    batch_id = conn.execute(
        "INSERT INTO edit_batches (kind, new_value, file_count) VALUES (?, ?, ?)",
        (kind, value, len(targets))).lastrowid
    cols = FIELDS[kind]
    done = 0
    for chunk in _chunks(targets):
        marks = ",".join("?" * len(chunk))
        rows = conn.execute(f"SELECT id, {', '.join(cols)} FROM files WHERE id IN ({marks})", chunk).fetchall()
        conn.executemany(
            "INSERT INTO edit_history (batch_id, file_id, field, old_value) VALUES (?, ?, ?, ?)",
            [(batch_id, r["id"], c, None if r[c] is None else str(r[c])) for r in rows for c in cols])
        if kind == "date":
            conn.executemany(
                "UPDATE files SET true_datetime = ?, date_debug = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                [(_new_datetime(r["true_datetime"], value), f"bulk set by user (batch {batch_id})", r["id"])
                 for r in rows])
        elif kind == "location":
            conn.execute(
                f"UPDATE files SET location_text = ?, location_is_manual = 1, location_reviewed = 1, "
                f"updated_at = CURRENT_TIMESTAMP WHERE id IN ({marks})", (value, *chunk))
        else:
            conn.execute(
                f"UPDATE files SET event_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({marks})",
                (value, *chunk))
        done += len(chunk)
        if progress:
            progress(done, len(targets))
    return {"batch_id": batch_id, "count": len(targets), "selected": len(ids)}


def last_batch(conn):
    row = conn.execute(
        "SELECT id, kind, new_value, file_count, created_at, undone_at FROM edit_batches "
        "ORDER BY id DESC LIMIT 1").fetchone()
    return dict(row) if row else None


def undo_batch(conn, batch_id):
    b = conn.execute("SELECT * FROM edit_batches WHERE id = ?", (batch_id,)).fetchone()
    if not b:
        raise LookupError("Edit not found")
    if b["undone_at"]:
        raise ValueError("This edit was already undone")
    rows = conn.execute(
        "SELECT file_id, field, old_value FROM edit_history WHERE batch_id = ?", (batch_id,)).fetchall()
    by_field = {}
    for r in rows:
        by_field.setdefault(r["field"], []).append((r["old_value"], r["file_id"]))
    for field, pairs in by_field.items():
        if field not in {c for cols in FIELDS.values() for c in cols}:
            continue  # never build SQL from anything but the known column names
        conn.executemany(f"UPDATE files SET {field} = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", pairs)
    conn.execute("UPDATE edit_batches SET undone_at = CURRENT_TIMESTAMP WHERE id = ?", (batch_id,))
    return {"batch_id": batch_id, "count": len({r["file_id"] for r in rows})}
