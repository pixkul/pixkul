import os
import json
import traceback
from pathlib import Path

from db import get_files_by_status, update_metadata, mark_status
from exiftool_wrapper import extract_batch_metadata
from date_utils import extract_true_datetime
from hashing import is_image, is_video
from debug_logger import log_file, log_summary


def _norm(p: str) -> str:
    return os.path.normcase(os.path.normpath(str(p)))


def infer_make_model(meta: dict):
    try:
        make = meta.get("EXIF:Make") or meta.get("QuickTime:Make") or meta.get("Keys:Make")
        model = (meta.get("EXIF:Model") or meta.get("QuickTime:Model")
                 or meta.get("Keys:Model") or meta.get("QuickTime:AndroidModel"))
        if not make and meta.get("QuickTime:AndroidManufacturer"):
            make = meta.get("QuickTime:AndroidManufacturer")
        if not make and not model and meta.get("QuickTime:AndroidVersion"):
            make = "Android(Unknown-Make)"
            model = f"Android-{meta.get('QuickTime:AndroidVersion')}"
        make = str(make) if make else "Unknown"
        model = str(model) if model else "Unknown"
        return make, model
    except Exception:
        return "Unknown", "Unknown"


def get_gps(meta: dict):
    try:
        lat = meta.get("Composite:GPSLatitude") or meta.get("EXIF:GPSLatitude")
        lon = meta.get("Composite:GPSLongitude") or meta.get("EXIF:GPSLongitude")
        return float(lat), float(lon)
    except (TypeError, ValueError):
        return None, None


def _safe_int(value):
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        try:
            return int(float(value))
        except (TypeError, ValueError):
            return None


def _safe_float(value):
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def process_metadata_stage(batch_size=100, verbose=True):
    rows = get_files_by_status("new")
    if not rows:
        return 0

    path_map = {_norm(row["original_path"]): row["id"] for row in rows}
    file_paths = [row["original_path"] for row in rows]

    processed = 0
    skipped_unmatched = 0
    failed = 0

    try:
        metadata_iter = extract_batch_metadata(file_paths, batch_size=batch_size)
    except Exception as e:
        print("[FATAL] Could not start ExifTool batch extraction.")
        print(f"        {type(e).__name__}: {e}")
        traceback.print_exc()
        for row in rows:
            mark_status(row["id"], "error", error=f"ExifTool batch start failed: {e}")
        return 0

    for source_file, meta in metadata_iter:
        if not source_file:
            skipped_unmatched += 1
            continue
        norm_source = _norm(source_file)
        if norm_source not in path_map:
            skipped_unmatched += 1
            log_file("metadata", source_file, "ERROR", "could not match ExifTool result back to a DB row")
            if verbose:
                print(f"  [warning] Could not match ExifTool result back to a DB row: {source_file}")
            continue

        file_id = path_map[norm_source]
        ext = Path(source_file).suffix.lower()

        try:
            if "__error__" in meta:
                raise RuntimeError(f"ExifTool reported an error for this file: {meta['__error__']}")

            true_dt, debug = extract_true_datetime(meta, filename_hint=Path(source_file).name)
            make, model = infer_make_model(meta)
            lat, lon = get_gps(meta)
            file_type = "image" if is_image(ext) else ("video" if is_video(ext) else "other")

            try:
                debug_json = json.dumps(debug)
            except (TypeError, ValueError) as json_err:
                debug_json = json.dumps({"_serialization_error": str(json_err)})

            update_metadata(
                file_id,
                make=make, model=model,
                true_datetime=true_dt.isoformat() if true_dt else None,
                date_debug=debug_json,
                gps_lat=lat, gps_lon=lon,
                orientation=_safe_int(meta.get("EXIF:Orientation")),
                width=_safe_int(meta.get("EXIF:ImageWidth") or meta.get("QuickTime:ImageWidth")),
                height=_safe_int(meta.get("EXIF:ImageHeight") or meta.get("QuickTime:ImageHeight")),
                duration=_safe_float(meta.get("QuickTime:Duration")),
                file_type=file_type,
                file_size=_safe_int(meta.get("File:FileSize")),
            )
            mark_status(file_id, "metadata_done" if true_dt else "needs_review")
            log_file("metadata", source_file, "OK" if true_dt else "NEEDS_REVIEW",
                     f"make={make} model={model} datetime={true_dt}" if true_dt
                     else "no reliable datetime found in metadata")
            processed += 1
        except Exception as e:
            failed += 1
            error_detail = f"{type(e).__name__}: {e}"
            log_file("metadata", source_file, "ERROR", error_detail)
            if verbose:
                print(f"  [ERROR] Failed processing: {source_file}")
                print(f"          {error_detail}")
                traceback.print_exc()
            mark_status(file_id, "error", error=error_detail)

    if skipped_unmatched:
        print(f"  [warning] {skipped_unmatched} ExifTool result(s) could not be matched to a source file.")
    if failed:
        print(f"  [warning] {failed} file(s) failed metadata extraction. Run 'python manage.py errors'.")

    log_summary("metadata", f"{processed} processed, {skipped_unmatched} unmatched, {failed} failed")
    return processed
