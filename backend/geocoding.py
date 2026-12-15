import reverse_geocoder as rg
from db import get_conn
from debug_logger import log_file, log_summary


def _build_location_text(res):
    return f"{res['name']}, {res.get('admin1', '')}, {res['cc']}".strip(", ")


def reverse_geocode_stage(batch_size=5000):
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, gps_lat, gps_lon FROM files "
            "WHERE gps_lat IS NOT NULL AND gps_lon IS NOT NULL "
            # (0, 0) is the "no fix" placeholder, not a place: never geocode it.
            "AND NOT (gps_lat = 0 AND gps_lon = 0) "
            "AND location_text IS NULL AND location_is_manual = 0 "
            "AND is_duplicate = 0 LIMIT ?",
            (batch_size,)
        ).fetchall()
    if not rows:
        return 0

    coords = [(r["gps_lat"], r["gps_lon"]) for r in rows]
    results = rg.search(coords)

    with get_conn() as conn:
        for row, res in zip(rows, results):
            location_text = _build_location_text(res)
            conn.execute(
                "UPDATE files SET location_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                (location_text, row["id"])
            )
            log_file("geocode", f"file id={row['id']}", "OK",
                     f"({row['gps_lat']}, {row['gps_lon']}) -> {location_text}")
    log_summary("geocode", f"{len(rows)} file(s) geocoded")
    return len(rows)


def geocode_single_file(file_id: int):
    with get_conn() as conn:
        row = conn.execute("SELECT gps_lat, gps_lon FROM files WHERE id = ?", (file_id,)).fetchone()
    if not row or row["gps_lat"] is None or row["gps_lon"] is None:
        return False
    try:
        results = rg.search([(row["gps_lat"], row["gps_lon"])])
        location_text = _build_location_text(results[0])
        with get_conn() as conn:
            conn.execute(
                "UPDATE files SET location_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                (location_text, file_id)
            )
        return True
    except Exception as e:
        print(f"  [geocode] Failed for file_id={file_id}: {e}")
        log_file("geocode", f"file id={file_id}", "ERROR", f"{type(e).__name__}: {e}")
        return False
