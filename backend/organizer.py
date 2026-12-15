import re
import shutil
from pathlib import Path
from datetime import datetime
from db import get_conn
from config import REPO_ROOT, DUPLICATE_DIR, UNRESOLVED_DIR
from debug_logger import log_file, log_summary

UNKNOWN_MAKE = "Unknown-Make"
UNKNOWN_MODEL = "Unknown-Model"


def _sanitize_component(value: str) -> str:
    if not value:
        return "Unknown"
    value = str(value).strip()
    value = re.sub(r'[\\/:*?"<>|]', "_", value)
    value = re.sub(r"\s+", " ", value).strip()
    value = value.rstrip(". ")
    return value if value else "Unknown"


def _resolve_make_model(row) -> tuple:
    make = row["make"]
    model = row["model"]
    if not make or make == "Unknown":
        make = UNKNOWN_MAKE
    if not model or model == "Unknown":
        model = UNKNOWN_MODEL
    return _sanitize_component(make), _sanitize_component(model)


def _target_path_for(row):
    if not row["true_datetime"]:
        return UNRESOLVED_DIR / Path(row["original_path"]).name

    make_folder, model_folder = _resolve_make_model(row)
    dt = datetime.fromisoformat(row["true_datetime"])
    folder = (REPO_ROOT / make_folder / model_folder /
              f"{dt.year:04d}" / f"{dt.month:02d}")
    return folder / Path(row["original_path"]).name


def _unique_path(target: Path):
    if not target.exists():
        return target
    stem, suffix = target.stem, target.suffix
    i = 1
    while True:
        candidate = target.with_name(f"{stem}_{i}{suffix}")
        if not candidate.exists():
            return candidate
        i += 1


def organize_files(move=True):
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM files WHERE processing_status = 'deduped'").fetchall()

    moved = 0
    missing = 0
    errors = 0
    for row in rows:
        src = Path(row["original_path"])
        if not src.exists():
            missing += 1
            log_file("organize", src, "ERROR", "source file no longer exists at this path")
            continue

        dest = _unique_path(DUPLICATE_DIR / src.name) if row["is_duplicate"] \
               else _unique_path(_target_path_for(row))
        dest.parent.mkdir(parents=True, exist_ok=True)

        try:
            if move:
                shutil.move(str(src), str(dest))
            else:
                shutil.copy2(str(src), str(dest))
            with get_conn() as conn:
                conn.execute(
                    "UPDATE files SET current_path = ?, processing_status = 'organized', "
                    "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                    (str(dest), row["id"])
                )
            moved += 1
            log_file("organize", src, "OK", f"{'moved' if move else 'copied'} to {dest}")
        except Exception as e:
            errors += 1
            with get_conn() as conn:
                conn.execute(
                    "UPDATE files SET processing_status = 'error', error_message = ? WHERE id = ?",
                    (str(e), row["id"])
                )
            log_file("organize", src, "ERROR", f"{type(e).__name__}: {e}")
    log_summary("organize", f"{moved} {'moved' if move else 'copied'}, {missing} missing, {errors} errors")
    return moved
