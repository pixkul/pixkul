"""
repath.py — one-time fix after moving the PixKul folder to a new
location. Rewrites absolute paths stored in the database so they point
at the new project location, preserving all labels, faces,
relationships, duplicate-review decisions, and memories.

Run from the project root AFTER moving, passing the OLD base path:
    Windows: python backend\repath.py "E:\PIC\PixKul"
    Mac/Linux: python backend/repath.py "/Volumes/OldDisk/PixKul"
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from config import BASE_DIR
from db import get_conn


def repath(old_base: str):
    old_base = str(old_base).rstrip("/\\")
    new_base = str(BASE_DIR).rstrip("/\\")
    if old_base == new_base:
        print("Old and new base paths are identical — nothing to do.")
        return
    print(f"Rewriting paths:\n  FROM: {old_base}\n  TO  : {new_base}\n")

    def fix(value):
        if not value:
            return value
        if value.startswith(old_base):
            return new_base + value[len(old_base):]
        alt_old = old_base.replace("\\", "/")
        alt_val = value.replace("\\", "/")
        if alt_val.startswith(alt_old):
            return new_base.replace("\\", "/") + value.replace("\\", "/")[len(alt_old):]
        return value

    with get_conn() as conn:
        rows = conn.execute("SELECT id, original_path, current_path FROM files").fetchall()
        updated = 0
        for r in rows:
            no, nc = fix(r["original_path"]), fix(r["current_path"])
            if no != r["original_path"] or nc != r["current_path"]:
                conn.execute("UPDATE files SET original_path = ?, current_path = ? WHERE id = ?",
                             (no, nc, r["id"]))
                updated += 1
        mrows = conn.execute("SELECT id, video_path FROM memories").fetchall()
        m_updated = 0
        for r in mrows:
            nv = fix(r["video_path"])
            if nv != r["video_path"]:
                conn.execute("UPDATE memories SET video_path = ? WHERE id = ?", (nv, r["id"]))
                m_updated += 1

    print(f"Updated {updated} file path(s) and {m_updated} memory path(s).")
    print("Done. Start with: python manage.py serve")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print('Usage: python backend/repath.py "OLD_ABSOLUTE_BASE_PATH"')
        sys.exit(1)
    repath(sys.argv[1])
