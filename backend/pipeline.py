import time
from pathlib import Path
from config import INPUT_DIR, SUPPORTED_EXT
from thumbnails import GENERATED_MARKER
from db import init_db, insert_new_files, get_conn
from metadata_processing import process_metadata_stage
from hashing_stage import process_hashing_stage
from dedup import run_dedup_pass
from organizer import organize_files
from thumbnails import process_thumbnail_stage
from geocoding import reverse_geocode_stage
from faces import process_face_detection_stage
from face_clustering import cluster_faces
from debug_logger import log_file, log_summary


def _is_junk_file(path: Path) -> bool:
    """
    Filesystem artifacts that are never real photos/videos, even if
    their extension matches SUPPORTED_EXT:
      Any dot-prefixed hidden file (e.g. "._IMG_0001.HEIC"
                macOS AppleDouble sidecars, ".IMG_1234.HEIC" iPhone/
                iCloud sync artifacts, ".DS_Store") -> broadened from
                only "._" to any leading "." per Unix/macOS hidden-file
                convention, since narrower matching let other
                iPhone-sourced dot-files reach the pipeline and error.
      Thumbs.db / desktop.ini -> Windows OS metadata files (no
      leading dot, so checked separately).
      Anything inside a ".repo_meta" folder anywhere in the path --
                PixKul's own generated thumbnails, face crops, and
                memory videos. Necessary because copying a full
                existing repository (organized files AND .repo_meta
                together) as a new Bulk Load source would otherwise
                make PixKul try to re-import its own generated
                artifacts as if they were new photos, sending tiny
                200x200 face crops through ExifTool and failing on all
                of them.
                rglob("*") walks into dot-prefixed directories even
                though it recognizes dot-prefixed *files* above, so
                this needs its own explicit check against every path
                component, not just the filename.
      [defense in depth] A file whose name carries the "pixkul_gen"
                marker (see thumbnails.py/faces.py) -- catches a
                generated file even if it's been copied somewhere
                other than .repo_meta by hand. See also
                get_feature_flags()-adjacent Make=PixKul EXIF tag,
                checked separately in scan_source() below for files
                this name-based check alone doesn't catch.
    """
    if ".repo_meta" in path.parts:
        return True
    # system and recycle folders of exFAT/FAT/NTFS/macOS drives and
    # Android (.Trashes, .Spotlight-V100, .fseventsd, .thumbnails, $RECYCLE.BIN,
    # System Volume Information, RECYCLER): anything inside them is junk, even
    # when the file's own name has no leading dot.
    for part in path.parts[:-1]:
        if part.startswith((".", "$")) or part in ("System Volume Information", "RECYCLER"):
            return True
    if GENERATED_MARKER in path.stem:
        return True
    name = path.name
    if name.startswith("."):
        return True
    if name in ("Thumbs.db", "desktop.ini"):
        return True
    return False


# helpers for the scan filter below.
def _is_dvd_menu(path: Path) -> bool:
    name = path.name.upper()
    return name == "VIDEO_TS.VOB" or (name.startswith("VTS_") and name.endswith("_0.VOB"))


def _is_mpeg_ts(path: Path) -> bool:
    """MPEG-TS packets are 188 bytes starting 0x47 (192 with a 4-byte timecode, as AVCHD .m2ts)."""
    try:
        with open(path, "rb") as fh:
            head = fh.read(192 * 3)
        return any(len(head) > off + 2 * step and all(head[off + k * step] == 0x47 for k in range(3))
                   for step, off in ((188, 0), (192, 4)))
    except Exception:
        return False


def scan_source(source_dir):
    import shutil
    from config import DELETED_DIR

    source_dir = Path(source_dir)
    # files of other types are no longer dropped silently: they are
    # counted per extension for the scan summary and the scan log. Junk
    # folders (see _is_junk_file) are not counted.
    all_candidates, unsupported = [], {}
    for p in source_dir.rglob("*"):
        if not p.is_file():
            continue
        if p.suffix.lower() in SUPPORTED_EXT:
            all_candidates.append(p)
        elif not _is_junk_file(p):
            ext = p.suffix.lower() or "(none)"
            unsupported[ext] = unsupported.get(ext, 0) + 1
    # DVD menu clips (VIDEO_TS.VOB, VTS_nn_0.VOB) are skipped; .ts is
    # accepted only when it really is an MPEG transport stream (it is also the
    # TypeScript source extension).
    dvd_menus = [p for p in all_candidates if _is_dvd_menu(p)]
    not_video_ts = [p for p in all_candidates if p.suffix.lower() == ".ts" and not _is_mpeg_ts(p)]
    for p in dvd_menus:
        log_file("scan", p, "SKIPPED", "DVD menu clip (VIDEO_TS.VOB / VTS_nn_0.VOB)")
    for p in not_video_ts:
        log_file("scan", p, "SKIPPED", ".ts file that is not an MPEG transport stream")
    skip = set(dvd_menus) | set(not_video_ts)
    all_candidates = [p for p in all_candidates if p not in skip]
    for ext, n in sorted(unsupported.items()):
        log_file("scan", source_dir, "SKIPPED", f"{n} file(s) of unsupported type {ext}")

    # A generated file found OUTSIDE .repo_meta is a different case from
    # ordinary junk (dot-files, Thumbs.db) or a file properly living
    # inside .repo_meta -- those two are just skipped, untouched. This
    # one means a PixKul-generated thumbnail/face-crop somehow ended up
    # somewhere it shouldn't (manually copied, moved by some other
    # tool), so it gets physically relocated to the Bin rather than
    # silently left in place or, worse, imported as if it were a real
    # photo. No database row is created for it -- it was never
    # legitimate library content to begin with.
    misplaced_generated = [
        p for p in all_candidates
        if GENERATED_MARKER in p.stem and ".repo_meta" not in p.parts
    ]
    for p in misplaced_generated:
        try:
            DELETED_DIR.mkdir(parents=True, exist_ok=True)
            dest = DELETED_DIR / p.name
            counter = 1
            while dest.exists():
                dest = DELETED_DIR / f"{p.stem}_{counter}{p.suffix}"
                counter += 1
            shutil.move(str(p), str(dest))
            log_file("scan", p, "MOVED_TO_BIN",
                     "PixKul-generated file found outside .repo_meta -- moved rather than imported")
        except Exception as e:
            log_file("scan", p, "ERROR", f"could not move misplaced generated file to Bin: {e}")

    all_candidates = [p for p in all_candidates if p not in misplaced_generated]
    junk = [p for p in all_candidates if _is_junk_file(p)]
    real_files = [str(p) for p in all_candidates if not _is_junk_file(p)]

    for j in junk:
        log_file("scan", j, "SKIPPED", "filesystem/repo-metadata artifact (not a photo or video)")
    for f in real_files:
        log_file("scan", f, "FOUND", "queued for processing")

    if misplaced_generated:
        print(f"[scan] Moved {len(misplaced_generated)} misplaced PixKul-generated "
              f"file(s) to the Bin instead of importing them.")
    if junk:
        print(f"[scan] Skipped {len(junk)} filesystem/repo-metadata artifact(s) "
              f"(e.g. macOS '._' AppleDouble sidecars, iPhone/iCloud sync artifacts, "
              f"or PixKul's own generated files sitting inside .repo_meta).")
        for j in junk[:10]:
            print(f"         - {j.name}")
        if len(junk) > 10:
            print(f"         ... and {len(junk) - 10} more")

    # one summary line for skipped types (details per extension in the scan log).
    n_unsupported = sum(unsupported.values()) + len(skip)
    if n_unsupported:
        top = ", ".join(f"{e} x{n}" for e, n in sorted(unsupported.items(), key=lambda t: -t[1])[:8])
        print(f"[scan] {n_unsupported} file(s) of unsupported type skipped" + (f" ({top})" if top else ""))
    print(f"[scan] Found {len(real_files)} real candidate files under {source_dir}")
    log_summary("scan", f"{len(real_files)} real file(s) found, {len(junk)} junk file(s) skipped, "
                         f"{len(misplaced_generated)} misplaced generated file(s) moved to Bin under {source_dir}")
    insert_new_files(real_files)
    return len(real_files)


def print_summary():
    with get_conn() as conn:
        total = conn.execute("SELECT COUNT(*) c FROM files").fetchone()["c"]
        indexed = conn.execute("SELECT COUNT(*) c FROM files WHERE processing_status='indexed'").fetchone()["c"]
        dup = conn.execute("SELECT COUNT(*) c FROM files WHERE is_duplicate=1").fetchone()["c"]
        dup_pending = conn.execute("SELECT COUNT(*) c FROM files WHERE is_duplicate=1 "
                                    "AND (review_status IS NULL OR review_status='pending')").fetchone()["c"]
        dup_confirmed = conn.execute("SELECT COUNT(*) c FROM files WHERE is_duplicate=1 "
                                      "AND review_status='confirmed'").fetchone()["c"]
        errors = conn.execute("SELECT COUNT(*) c FROM files WHERE processing_status='error'").fetchone()["c"]
        review = conn.execute("SELECT COUNT(*) c FROM files WHERE processing_status='needs_review'").fetchone()["c"]
        persons = conn.execute("SELECT COUNT(*) c FROM persons").fetchone()["c"]
        faces = conn.execute("SELECT COUNT(*) c FROM faces").fetchone()["c"]
        located = conn.execute("SELECT COUNT(*) c FROM files WHERE location_text IS NOT NULL").fetchone()["c"]
    print("\n--------- REPOSITORY SUMMARY ---------")
    print(f"Total files known         : {total}")
    print(f"Fully indexed             : {indexed}")
    print(f"Duplicates flagged        : {dup}  ({dup_pending} pending review, {dup_confirmed} confirmed)")
    print(f"Errors                    : {errors}")
    print(f"Needs manual date review  : {review}")
    print(f"Faces detected            : {faces}")
    print(f"Persons detected          : {persons}")
    print(f"Files with location       : {located}")
    print("---------------------------------------")
    if dup_pending:
        print(f"\n{dup_pending} suspected duplicate(s) awaiting review "
              f"(Duplicates tab, or: python manage.py duplicates)")
    if dup_confirmed:
        print(f"{dup_confirmed} confirmed duplicate(s) can be permanently deleted with:")
        print("  python manage.py purge-duplicates")


def run_pipeline(source_dir=None, move_files=False, progress_callback=None):
    """
    progress_callback, if given, is called as
    progress_callback(stage_name, count_this_stage, total_files) after
    each stage (and after each batch within a looping stage, for live
    progress on long-running stages). Optional and defaults to a no-op
    -- existing callers (the CLI's `manage.py run`) are unaffected.
    """
    def _report(stage, count):
        if progress_callback:
            progress_callback(stage, count, total_files)

    t0 = time.time()
    init_db()
    total_files = scan_source(source_dir or INPUT_DIR)
    _report("scan", total_files)

    print("\n=== Stage 1: Metadata extraction ===")
    n = process_metadata_stage(batch_size=100)
    print(f"  -> {n} files processed")
    _report("metadata", n)

    print("\n=== Stage 2: Hashing ===")
    total = 0
    while True:
        n = process_hashing_stage(limit=1000)
        total += n
        _report("hashing", total)
        if n == 0:
            break
    print(f"  -> {total} files hashed")

    print("\n=== Stage 3: Deduplication ===")
    n = run_dedup_pass()
    print(f"  -> {n} duplicates flagged")
    _report("deduplication", n)

    print("\n=== Stage 4: Folder organization ===")
    n = organize_files(move=move_files)
    print(f"  -> {n} files organized ({'moved' if move_files else 'copied'})")
    _report("organizing", n)

    print("\n=== Stage 5: Thumbnails ===")
    n = process_thumbnail_stage()
    print(f"  -> {n} thumbnails created")
    _report("thumbnails", n)

    print("\n=== Stage 6: Reverse geocoding ===")
    n = reverse_geocode_stage()
    print(f"  -> {n} files geocoded (duplicates skipped)")
    _report("geocoding", n)

    print("\n=== Stage 7: Face detection ===")
    tf = 0
    while True:
        n = process_face_detection_stage(limit=200)
        tf += n
        _report("face_detection", tf)
        if n == 0:
            break
    print(f"  -> face detection completed for {tf} files (duplicates skipped)")

    print("\n=== Stage 8: Face matching & clustering ===")
    print("  -> attempting to match new faces to existing named persons first...")
    # Report the grouping stage as "clustering" with faces grouped / faces to group (the
    # Configuration tab shows them as faces), instead of leaving the previous stage name up.
    _report("clustering", 0)
    n = cluster_faces(progress=lambda done, tot: progress_callback and progress_callback("clustering", done, tot))
    print(f"  -> {n} new person cluster(s) formed for faces that did not match anyone existing")
    _report("clustering", n)
    try:
        from person_summary import after_import  # Keep optimized people's summary current
        after_import()
    except Exception as e:
        print(f"  [optimize-faces] summary update skipped: {e}")

    print(f"\nPipeline finished in {time.time() - t0:.1f} seconds.")
    print_summary()
    _report("done", total_files)
