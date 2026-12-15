r"""
manage.py — the ONLY file you need to run.

Commands:
    python manage.py run                     Start the web app immediately; process data/input
                                              in the BACKGROUND (files MOVED into the repository
                                              by default) -- no more waiting for processing to
                                              finish before the app becomes usable. Check progress
                                              in the Configuration tab.
    python manage.py run --source /path      Process a different folder instead
    python manage.py run --copy              Copy instead of move (keeps originals; ~2x disk usage)
    python manage.py run --no-server         Process only, synchronously, no web app at all
                                              (for scripted/headless use -- e.g. cron)
    python manage.py serve                   Start the web app only (no processing)
    python manage.py status                  Show repository statistics
    python manage.py errors                  Show detailed error messages for failed files
    python manage.py duplicates              List pending suspected duplicates and reasons
    python manage.py duplicates --confirm ID Confirm a file as a real duplicate
    python manage.py duplicates --reject ID  Restore a file to the gallery
    python manage.py purge-duplicates         Permanently delete files confirmed as duplicates
    python manage.py purge-duplicates --dry-run   Preview what would be deleted, without deleting
    python manage.py clean-junk-files         Remove AppleDouble/.filesystem-artifact records
    python manage.py clean-junk-files --dry-run   Preview only
    python manage.py memories                List all memory generation jobs and their status
    python manage.py memories --date YYYY-MM-DD   Generate for one exact date, synchronously (debug)
    python manage.py memories --on-this-day        Generate today's "On This Day" memories, synchronously
    python manage.py memories --on-this-day --month-day MM-DD   Pick a specific month/day instead of today
    python manage.py recluster               Re-run face matching + clustering only (fast)
    python manage.py recluster --fresh       Clear all person assignments and recluster
    python manage.py refaces                 Clear + re-run face detection AND clustering
    python manage.py fix-face-crops          Regenerate any missing/broken face crop images
    python manage.py fix-thumbnails          Regenerate any missing/broken thumbnails
    python manage.py reset                   Wipe DB + generated repository (asks confirmation)
    python manage.py reset --yes             Skip confirmation
    python manage.py reset --include-input   Also clear data/input (careful!)
"""
import os
import sys
import shutil
import argparse
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent
BACKEND_DIR = PROJECT_ROOT / "backend"
sys.path.insert(0, str(BACKEND_DIR))

from config import (                                            # noqa: E402
    DATA_DIR, INPUT_DIR, REPO_ROOT, DB_PATH, DB_DIR,
    DUPLICATE_DIR, UNRESOLVED_DIR, DELETED_DIR, INCOMING_DIR,
    THUMB_DIR, MEMORIES_DIR, FACE_CROPS_DIR, EXIFTOOL_PATH, FFMPEG_PATH,
    SUPPORTED_EXT, ensure_directories,
)


def ensure_dirs():
    failures = ensure_directories()
    if failures:
        print("\nWARNING: could not create some required directories -- your active")
        print("repository may be on a read-only or disconnected drive:")
        for path, err in failures:
            print(f"  {path}: {err}")
        print("The app will still start, but processing may fail until this is fixed.")
        print("Check the Configuration tab to switch to a different repository.\n")


def check_tools():
    problems = []
    if not (shutil.which(EXIFTOOL_PATH) or Path(EXIFTOOL_PATH).exists()):
        problems.append(
            f"ExifTool not found (checked: {EXIFTOOL_PATH}).\n"
            f"  Windows: install from https://exiftool.org, add to PATH or place in {PROJECT_ROOT / 'tools'}\n"
            f"  macOS:   brew install exiftool\n"
            f"  Linux:   sudo apt install libimage-exiftool-perl"
        )
    if not (shutil.which(FFMPEG_PATH) or Path(FFMPEG_PATH).exists()):
        problems.append(
            f"FFmpeg not found (checked: {FFMPEG_PATH}).\n"
            f"  Windows: https://www.gyan.dev/ffmpeg/builds/, add to PATH or place in {PROJECT_ROOT / 'tools'}\n"
            f"  macOS:   brew install ffmpeg\n"
            f"  Linux:   sudo apt install ffmpeg"
        )
    if problems:
        print("=" * 60)
        print("\n".join(problems))
        print("=" * 60)
        sys.exit(1)


def check_python_deps():
    import importlib
    required = [
        ("exiftool", "pyexiftool"), ("PIL", "Pillow"), ("pillow_heif", "pillow-heif"),
        ("imagehash", "imagehash"), ("dateutil", "python-dateutil"), ("fastapi", "fastapi"),
        ("uvicorn", "uvicorn"), ("watchdog", "watchdog"), ("apscheduler", "APScheduler"),
        ("insightface", "insightface"), ("onnxruntime", "onnxruntime"),
        ("cv2", "opencv-python-headless"), ("sklearn", "scikit-learn"), ("numpy", "numpy"),
        ("reverse_geocoder", "reverse_geocoder"), ("moviepy", "moviepy"),
    ]
    missing = []
    for module_name, pip_name in required:
        try:
            importlib.import_module(module_name)
        except Exception:
            missing.append(pip_name)
    if missing:
        print("=" * 60)
        print("Missing/broken required Python packages:")
        for m in missing:
            print(f"   - {m}")
        print(f"\nFix with:\n   python -m pip install {' '.join(missing)}")
        print("Make sure your venv is activated and using Python 3.11.")
        print("=" * 60)
        sys.exit(1)


# The installers' launchers set PIXKUL_PORT to the port chosen during install
# (run_server.command on Mac, run_server.bat on Windows); this makes it the default.
def _default_port():
    """
    Default for --port. Returns PIXKUL_PORT if it is a whole number from
    1 to 65535, otherwise 8000 (with a warning if it was set but invalid, so a
    typo never stops the app from starting).
    """
    raw = os.environ.get("PIXKUL_PORT", "").strip()
    if not raw:
        return 8000
    if raw.isdigit() and 1 <= int(raw) <= 65535:
        return int(raw)
    print(f"[port] PIXKUL_PORT={raw!r} is not a valid port -- using 8000.")
    return 8000


def start_server(port):
    import uvicorn
    print("\nStarting web app...")
    print(f"  Local (this machine): http://localhost:{port}")
    print(f"  Phone (same WiFi)   : http://<this-machine-LAN-IP>:{port}")
    print("  Press CTRL+C to stop.\n")
    uvicorn.run("main:app", host="0.0.0.0", port=port)


def cmd_run(args):
    ensure_dirs()
    check_tools()
    check_python_deps()

    source = Path(args.source).resolve() if args.source else INPUT_DIR
    if not source.exists():
        print(f"Source folder does not exist: {source}")
        return

    file_count = sum(1 for p in source.rglob("*")
                      if p.is_file() and p.suffix.lower() in SUPPORTED_EXT)
    move_files = not args.copy

    if file_count == 0:
        print(f"No supported files found in: {source}")
    else:
        print(f"Found {file_count} candidate files in {source}.")
        print(f"Mode: {'COPY (originals kept, ~2x disk usage)' if args.copy else 'MOVE (originals relocated)'}\n")

    if args.no_server:
        # --no-server has no running web app to keep the process alive
        # afterward, so there's no benefit to backgrounding this --
        # preserved as a fully synchronous, blocking run, exactly as
        # before. This is the right shape for scripted/headless/cron use.
        if file_count > 0:
            from pipeline import run_pipeline
            try:
                run_pipeline(source_dir=source, move_files=move_files)
            except Exception as e:
                import traceback
                print(f"\nPIPELINE CRASHED: {type(e).__name__}: {e}")
                traceback.print_exc()
                sys.exit(1)
        return

    # THE FIX: the server used to only start AFTER the entire pipeline
    # finished processing every file -- a real "blackout period" where
    # the app was completely unusable for however long a large batch
    # took. Now the server starts immediately and accepts requests right
    # away; processing (if there's anything to process) runs in a
    # background thread in parallel, with live-ish progress visible in
    # the Configuration tab (manual Refresh button, not auto-polling).
    if file_count > 0:
        import background_jobs
        background_jobs.start_processing_job(source_dir=str(source), move_files=move_files)
        print(f"Processing {file_count} file(s) in the background -- "
              f"check the Configuration tab for progress. The app is ready now.\n")

    start_server(args.port)


def cmd_serve(args):
    ensure_dirs()
    check_tools()
    start_server(args.port)


def cmd_status(args):
    ensure_dirs()
    from db import init_db
    from pipeline import print_summary
    init_db()
    print_summary()


def cmd_errors(args):
    ensure_dirs()
    from db import init_db, get_conn
    init_db()
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, original_path, file_type, processing_status, error_message FROM files "
            "WHERE processing_status IN ('error','needs_review') "
            "OR (error_message IS NOT NULL AND error_message != '') ORDER BY id"
        ).fetchall()
    if not rows:
        print("No errors recorded.")
        return
    for r in rows:
        print(f"[id={r['id']}] {r['original_path']}")
        print(f"    status: {r['processing_status']}  error: {r['error_message']}")
        print()


def cmd_duplicates(args):
    ensure_dirs()
    from db import init_db, get_conn
    init_db()

    if args.confirm is not None:
        with get_conn() as conn:
            conn.execute(
                "UPDATE files SET review_status='confirmed', updated_at=CURRENT_TIMESTAMP WHERE id=?",
                (args.confirm,)
            )
        print(f"File id={args.confirm} confirmed as duplicate.")
        print("Run 'python manage.py purge-duplicates' to permanently free disk space.")
        return

    if args.reject is not None:
        with get_conn() as conn:
            row = conn.execute("SELECT * FROM files WHERE id=?", (args.reject,)).fetchone()
        if not row:
            print(f"File id={args.reject} not found.")
            return
        with get_conn() as conn:
            conn.execute("""
                UPDATE files SET is_duplicate=0, review_status='rejected', duplicate_of=NULL,
                       updated_at=CURRENT_TIMESTAMP WHERE id=?
            """, (args.reject,))
        from duplicate_review import process_restored_file
        process_restored_file(args.reject)
        print(f"File id={args.reject} restored to gallery.")
        return

    with get_conn() as conn:
        rows = conn.execute("""
            SELECT f.id, f.original_path, f.current_path, f.true_datetime, f.duplicate_reason,
                   f.duplicate_of, k.original_path as keep_original_path
            FROM files f LEFT JOIN files k ON k.id = f.duplicate_of
            WHERE f.is_duplicate = 1 AND (f.review_status IS NULL OR f.review_status = 'pending')
            ORDER BY f.id
        """).fetchall()

    if not rows:
        print("No pending duplicates to review.")
        return

    print(f"Found {len(rows)} suspected duplicate(s):\n")
    for r in rows:
        path = r["current_path"] or r["original_path"]
        print(f"[id={r['id']}] {Path(path).name if path else '(unknown)'}")
        print(f"    Duplicate of id={r['duplicate_of']} "
              f"({Path(r['keep_original_path']).name if r['keep_original_path'] else '?'})")
        print(f"    Reason: {r['duplicate_reason']}\n")

    print("python manage.py duplicates --confirm <id>   (keep hidden)")
    print("python manage.py duplicates --reject <id>    (restore to gallery)")


def cmd_purge_duplicates(args):
    ensure_dirs()
    from db import init_db
    from duplicate_review import purge_confirmed_duplicates
    init_db()

    result = purge_confirmed_duplicates(dry_run=args.dry_run)

    if result["purged"] == 0:
        print("No confirmed duplicates found to purge.")
        print("Duplicates must first be reviewed and confirmed via the Duplicates tab, "
              "or: python manage.py duplicates --confirm <id>")
        return

    verb = "Would delete" if args.dry_run else "Deleted"
    mb_freed = result["freed_bytes"] / (1024 * 1024)
    print(f"{verb} {result['purged']} file(s), freeing {mb_freed:.1f} MB.")
    if result["failed"]:
        print(f"WARNING: {result['failed']} file(s) could not be deleted (see details below).")

    for item in result["items"]:
        print(f"  [id={item['id']}] {item.get('status')} - {item.get('path')}")

    if args.dry_run:
        print("\nThis was a DRY RUN — no files were actually deleted.")
        print("Re-run without --dry-run to perform the deletion.")


def cmd_clean_junk_files(args):
    ensure_dirs()
    from db import init_db
    from junk_cleanup import purge_junk_file_records
    init_db()

    result = purge_junk_file_records(dry_run=args.dry_run)

    if result["found"] == 0:
        print("No filesystem-artifact records found (e.g. '._' AppleDouble sidecars). Nothing to clean.")
        return

    verb = "Would remove" if args.dry_run else "Removed"
    print(f"{verb} {result['found']} junk file record(s) "
          f"({result['files_deleted_from_disk']} file(s) also deleted from disk).")
    for item in result["items"]:
        print(f"  [id={item['id']}] {item['filename']} -> {item['action']}")

    if args.dry_run:
        print("\nThis was a DRY RUN — nothing was deleted.")
        print("Re-run without --dry-run to perform the cleanup.")


def cmd_memories(args):
    ensure_dirs()
    check_python_deps()
    from db import init_db, get_conn
    init_db()

    if args.on_this_day:
        from memories import create_on_this_day_jobs, generate_on_this_day_memories
        try:
            jobs = create_on_this_day_jobs(month_day=args.month_day)
        except ValueError as e:
            print(f"Error: {e}")
            return
        if not jobs:
            label = args.month_day or "today"
            print(f"No eligible 'On This Day' years found for {label}.")
            return
        print(f"Generating {len(jobs)} 'On This Day' memory(ies) synchronously, oldest year first...\n")
        generate_on_this_day_memories(jobs)
        return

    if args.date:
        from memories import create_pending_memory_row, generate_memory_for_specific_date
        print(f"Generating memory for {args.date} synchronously (console mode)...")
        print("Watch progress below.\n")
        memory_id = create_pending_memory_row(args.date)
        generate_memory_for_specific_date(memory_id, args.date)
        return

    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM memories ORDER BY id DESC").fetchall()
    if not rows:
        print("No memories recorded yet.")
        return
    for r in rows:
        line = f"[id={r['id']}] type={r['memory_type']} {r['memory_date']} - status={r['status']}"
        if r["error_message"]:
            line += f"  error={r['error_message']}"
        print(line)


def cmd_recluster(args):
    ensure_dirs()
    check_python_deps()
    from db import init_db, get_conn
    from face_clustering import cluster_faces
    init_db()
    with get_conn() as conn:
        face_count = conn.execute("SELECT COUNT(*) c FROM faces").fetchone()["c"]
    if face_count == 0:
        print("No faces found yet. Run 'python manage.py run' first.")
        return
    if args.fresh:
        with get_conn() as conn:
            conn.execute("UPDATE faces SET person_id = NULL")
            conn.execute("DELETE FROM persons")
        print("Cleared existing person assignments.")
    n = cluster_faces(distance_threshold=args.threshold)
    print(f"Formed/updated {n} new person cluster(s) (after matching against existing persons).")


def cmd_refaces(args):
    ensure_dirs()
    check_python_deps()
    from db import init_db, get_conn
    from faces import process_face_detection_stage
    from face_clustering import cluster_faces
    init_db()

    with get_conn() as conn:
        indexed_count = conn.execute(
            "SELECT COUNT(*) c FROM files WHERE processing_status='indexed'"
        ).fetchone()["c"]
    if indexed_count == 0:
        print("No indexed files found yet.")
        return

    with get_conn() as conn:
        conn.execute("DELETE FROM faces")
        conn.execute("DELETE FROM persons")
        conn.execute("UPDATE files SET face_processed = 0")

    if FACE_CROPS_DIR.exists():
        shutil.rmtree(FACE_CROPS_DIR, ignore_errors=True)
    FACE_CROPS_DIR.mkdir(parents=True, exist_ok=True)

    print("Cleared face/person data. Re-running detection...")
    total = 0
    while True:
        n = process_face_detection_stage(limit=200)
        total += n
        if n == 0:
            break
    print(f"Face detection completed for {total} file(s).")
    n = cluster_faces(distance_threshold=args.threshold)
    print(f"Formed {n} person cluster(s).")


def cmd_fix_face_crops(args):
    ensure_dirs()
    check_python_deps()
    from db import init_db
    from faces import repair_missing_face_crops
    init_db()
    print("Scanning for missing/broken face crop images...")
    fixed, failed = repair_missing_face_crops()
    print(f"Repaired {fixed} face crop(s). {failed} could not be repaired "
          f"(source file may be missing).")


def cmd_fix_thumbnails(args):
    ensure_dirs()
    check_python_deps()
    from db import init_db
    from thumbnails import repair_missing_thumbnails
    init_db()
    print("Scanning for missing/broken thumbnails...")
    fixed, failed = repair_missing_thumbnails()
    print(f"Repaired {fixed} thumbnail(s). {failed} could not be repaired "
          f"(source file may be missing).")


def cmd_reset(args):
    ensure_dirs()
    print("This will permanently delete:")
    print(f"  - Database          : {DB_PATH}")
    print(f"  - Repository output : {REPO_ROOT}")
    if args.include_input:
        print(f"  - Input folder      : {INPUT_DIR}  <-- INCLUDED")
    else:
        print(f"  - Input folder ({INPUT_DIR}) will be left untouched")

    if not args.yes:
        answer = input("\nType RESET to confirm: ")
        if answer.strip() != "RESET":
            print("Aborted.")
            return

    db_file = Path(DB_PATH)
    for suffix in ["", "-wal", "-shm", "-journal"]:
        f = Path(str(db_file) + suffix)
        if f.exists():
            f.unlink()
            print(f"Deleted {f}")

    if REPO_ROOT.exists():
        shutil.rmtree(REPO_ROOT, ignore_errors=True)
        print(f"Deleted {REPO_ROOT}")

    if args.include_input and INPUT_DIR.exists():
        shutil.rmtree(INPUT_DIR, ignore_errors=True)
        print(f"Deleted {INPUT_DIR}")

    ensure_dirs()
    print(f"\nReset complete. Drop new files into: {INPUT_DIR}")


def main():
    parser = argparse.ArgumentParser(description="PixKul")
    sub = parser.add_subparsers(dest="command", required=True)
    # Resolved once, so an invalid PIXKUL_PORT warns once, not per subcommand.
    default_port = _default_port()

    p_run = sub.add_parser("run", help="Process files and start the web app")
    p_run.add_argument("--source", default=None)
    p_run.add_argument("--copy", action="store_true",
                        help="Copy instead of move (keeps originals; ~2x disk usage)")
    p_run.add_argument("--no-server", action="store_true")
    # Default from PIXKUL_PORT (the installer's chosen port), else 8000.
    p_run.add_argument("--port", type=int, default=default_port)
    p_run.set_defaults(func=cmd_run)

    p_serve = sub.add_parser("serve", help="Start web app only")
    # Default from PIXKUL_PORT (the installer's chosen port), else 8000.
    p_serve.add_argument("--port", type=int, default=default_port)
    p_serve.set_defaults(func=cmd_serve)

    p_reset = sub.add_parser("reset", help="Wipe database and repository")
    p_reset.add_argument("--yes", action="store_true")
    p_reset.add_argument("--include-input", action="store_true")
    p_reset.set_defaults(func=cmd_reset)

    p_status = sub.add_parser("status", help="Show statistics")
    p_status.set_defaults(func=cmd_status)

    p_errors = sub.add_parser("errors", help="Show error details")
    p_errors.set_defaults(func=cmd_errors)

    p_dup = sub.add_parser("duplicates", help="Review pending duplicates")
    p_dup.add_argument("--confirm", type=int, default=None, metavar="ID")
    p_dup.add_argument("--reject", type=int, default=None, metavar="ID")
    p_dup.set_defaults(func=cmd_duplicates)

    p_purge = sub.add_parser("purge-duplicates", help="Permanently delete confirmed duplicate files")
    p_purge.add_argument("--dry-run", action="store_true", help="Preview only, delete nothing")
    p_purge.set_defaults(func=cmd_purge_duplicates)

    p_cleanjunk = sub.add_parser("clean-junk-files", help="Remove AppleDouble/filesystem-artifact records")
    p_cleanjunk.add_argument("--dry-run", action="store_true", help="Preview only, delete nothing")
    p_cleanjunk.set_defaults(func=cmd_clean_junk_files)

    p_mem = sub.add_parser("memories", help="List memory jobs / generate synchronously")
    p_mem.add_argument("--date", default=None, metavar="YYYY-MM-DD")
    p_mem.add_argument("--on-this-day", action="store_true",
                        help="Generate On This Day memories across all years")
    p_mem.add_argument("--month-day", default=None, metavar="MM-DD",
                        help="Use with --on-this-day to pick a specific month/day instead of today")
    p_mem.set_defaults(func=cmd_memories)

    p_recluster = sub.add_parser("recluster", help="Re-run face matching + clustering only")
    p_recluster.add_argument("--fresh", action="store_true")
    p_recluster.add_argument("--threshold", type=float, default=0.6)
    p_recluster.set_defaults(func=cmd_recluster)

    p_refaces = sub.add_parser("refaces", help="Clear + re-run face detection & clustering")
    p_refaces.add_argument("--threshold", type=float, default=0.6)
    p_refaces.set_defaults(func=cmd_refaces)

    p_fixcrops = sub.add_parser("fix-face-crops", help="Regenerate missing/broken face crop images")
    p_fixcrops.set_defaults(func=cmd_fix_face_crops)

    p_fixthumbs = sub.add_parser("fix-thumbnails", help="Regenerate missing/broken thumbnails")
    p_fixthumbs.set_defaults(func=cmd_fix_thumbnails)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
