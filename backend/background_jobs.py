"""
background_jobs.py

Runs the processing pipeline in a background THREAD instead of
blocking the server -- this is the core fix for the "blackout period"
where the whole app was unusable until every file finished processing.
The server (main.py, via manage.py serve) now starts and responds to
every page immediately; processing only happens when explicitly
triggered (from the Configuration tab's OK button, or the equivalent
API call), and the Configuration tab polls progress via a manual
Refresh button rather than needing websockets or auto-polling.

Only one job can run at a time -- the pipeline's own stages aren't
designed for concurrent execution against the same database. A start
request while a job is running is not run concurrently; instead one
follow-up run is queued and started when the current run ends.
"""
import threading
import traceback
from datetime import datetime

_lock = threading.Lock()
_state = {
    "status": "idle",          # idle | running | done | error
    "stage": None,
    "count_this_stage": 0,
    "total_files": 0,
    "started_at": None,
    "finished_at": None,
    "error": None,
}

# (source_dir, move_files) of a start request that arrived while a run
# was in progress, or None. At most one follow-up is kept: one more run picks up
# every file that arrived meanwhile, so later requests only refresh it.
_rerun_request = None


def get_status():
    with _lock:
        return dict(_state)


def is_running():
    with _lock:
        return _state["status"] == "running"


def _progress_callback(stage, count_this_stage, total_files):
    with _lock:
        _state["stage"] = stage
        _state["count_this_stage"] = count_this_stage
        _state["total_files"] = total_files
        if stage == "done":
            _state["status"] = "done"
            _state["finished_at"] = datetime.now().isoformat()


def _reset_state_for_run():
    # Shared by a fresh start and a queued follow-up run. Call with _lock held.
    _state["status"] = "running"
    _state["stage"] = "starting"
    _state["count_this_stage"] = 0
    _state["total_files"] = 0
    _state["started_at"] = datetime.now().isoformat()
    _state["finished_at"] = None
    _state["error"] = None


def _run_in_thread(source_dir, move_files):
    """
    Runs the pipeline, then runs it again while a follow-up was queued
    by start_processing_job() during the run. Inputs: the first run's
    source_dir and move_files; a follow-up uses the queued request's own.
    """
    global _rerun_request
    from pipeline import run_pipeline
    while True:
        failed = False
        try:
            run_pipeline(source_dir=source_dir, move_files=move_files, progress_callback=_progress_callback)
        except Exception as e:
            failed = True
            with _lock:
                _state["status"] = "error"
                _state["error"] = f"{type(e).__name__}: {e}"
                _state["finished_at"] = datetime.now().isoformat()
            traceback.print_exc()
        with _lock:
            # Another thread may have started a run after this one reported
            # "done"; a request queued since then belongs to that run, so leave it.
            if _state["status"] == "running":
                return
            request, _rerun_request = _rerun_request, None
            # No follow-up after a failure -- it would likely fail the same
            # way, in a loop. The error stays visible in the processing status.
            if request is None or failed:
                return
            _reset_state_for_run()
        source_dir, move_files = request


def start_processing_job(source_dir=None, move_files=True):
    global _rerun_request
    with _lock:
        if _state["status"] == "running":
            # Queue one follow-up run instead of dropping the request, so a
            # file uploaded during this run is processed when it ends.
            _rerun_request = (source_dir, move_files)
            return {"status": "already_running", "rerun_queued": True}
        _reset_state_for_run()

    thread = threading.Thread(target=_run_in_thread, args=(source_dir, move_files), daemon=True)
    thread.start()
    return {"status": "started"}


# ---------------------------------------------------------------------
# Bulk "re-scan every file with zero detected faces" -- a deliberately
# separate lock/state from the main processing pipeline above, not a
# reuse of it. These are conceptually different operations (one brings
# in new files, the other retries detection on files already in the
# library) and there's no reason a long-running rescan should be
# blocked by, or block, a normal processing run. Follows the exact
# same proven shape as the pipeline job above: a lock-protected state
# dict, a background thread, a manually-polled status endpoint -- no
# websockets, no auto-polling, consistent with the rest of this file.
# ---------------------------------------------------------------------
_rescan_lock = threading.Lock()
_rescan_state = {
    "status": "idle",          # idle | running | done | error
    "processed": 0,
    "total": 0,
    "files_with_new_faces": 0,
    "new_faces_found": 0,
    "started_at": None,
    "finished_at": None,
    "error": None,
}


def get_rescan_status():
    with _rescan_lock:
        return dict(_rescan_state)


def is_rescan_running():
    with _rescan_lock:
        return _rescan_state["status"] == "running"


def _run_rescan_in_thread():
    from faces import regenerate_faces_for_file
    from db import get_conn
    try:
        with get_conn() as conn:
            rows = conn.execute(
                "SELECT f.id FROM files f "
                "LEFT JOIN faces fc ON fc.file_id = f.id "
                "WHERE f.is_deleted = 0 AND f.is_duplicate = 0 "
                "AND f.processing_status = 'indexed' "
                "AND fc.id IS NULL"
            ).fetchall()
        file_ids = [r["id"] for r in rows]

        with _rescan_lock:
            _rescan_state["total"] = len(file_ids)

        for file_id in file_ids:
            try:
                added = regenerate_faces_for_file(file_id)
            except Exception:
                added = 0
                traceback.print_exc()
            with _rescan_lock:
                _rescan_state["processed"] += 1
                if added > 0:
                    _rescan_state["files_with_new_faces"] += 1
                    _rescan_state["new_faces_found"] += added

        with _rescan_lock:
            _rescan_state["status"] = "done"
            _rescan_state["finished_at"] = datetime.now().isoformat()
    except Exception as e:
        with _rescan_lock:
            _rescan_state["status"] = "error"
            _rescan_state["error"] = f"{type(e).__name__}: {e}"
            _rescan_state["finished_at"] = datetime.now().isoformat()
        traceback.print_exc()


def start_rescan_zero_faces_job():
    with _rescan_lock:
        if _rescan_state["status"] == "running":
            return {"status": "already_running"}
        _rescan_state["status"] = "running"
        _rescan_state["processed"] = 0
        _rescan_state["total"] = 0
        _rescan_state["files_with_new_faces"] = 0
        _rescan_state["new_faces_found"] = 0
        _rescan_state["started_at"] = datetime.now().isoformat()
        _rescan_state["finished_at"] = None
        _rescan_state["error"] = None

    thread = threading.Thread(target=_run_rescan_in_thread, daemon=True)
    thread.start()
    return {"status": "started"}


# ---------------------------------------------------------------------
# "Move all exact duplicates to Bin" (and its dry-run preview),
# same shape as the rescan job: lock-protected state, one thread, polled
# status. mode = "preview" (dry run, writes nothing) or "bin".
# ---------------------------------------------------------------------
_exact_lock = threading.Lock()
_exact_cancel = threading.Event()
_exact_state = {
    "status": "idle",          # idle | running | done | cancelled | error
    "mode": None,              # preview | bin
    "stats": None,             # latest result of bin_exact_duplicates()
    "started_at": None,
    "finished_at": None,
    "error": None,
}


def get_exact_bin_status():
    """copy of the job state for GET /api/duplicates/exact-bin/status."""
    with _exact_lock:
        d = dict(_exact_state)
        d["stats"] = dict(d["stats"]) if d["stats"] else None
        return d


def _exact_progress(stats):
    with _exact_lock:
        _exact_state["stats"] = stats


def _run_exact_bin_in_thread(dry_run):
    from duplicate_review import bin_exact_duplicates
    try:
        stats = bin_exact_duplicates(dry_run=dry_run, progress=_exact_progress,
                                     should_cancel=_exact_cancel.is_set)
        with _exact_lock:
            _exact_state["stats"] = stats
            _exact_state["status"] = "cancelled" if stats.get("cancelled") else "done"
            _exact_state["finished_at"] = datetime.now().isoformat()
    except Exception as e:
        with _exact_lock:
            _exact_state["status"] = "error"
            _exact_state["error"] = f"{type(e).__name__}: {e}"
            _exact_state["finished_at"] = datetime.now().isoformat()
        traceback.print_exc()


def start_exact_bin_job(dry_run=True):
    """
    starts the preview (dry_run=True) or the real run. Returns
    {"status": "started"}, {"status": "already_running"} or
    {"status": "blocked", "reason": "processing"} when the pipeline runs
    (it may be flagging new duplicates and moving files right now).
    """
    if is_running():
        return {"status": "blocked", "reason": "processing"}
    with _exact_lock:
        if _exact_state["status"] == "running":
            return {"status": "already_running", "mode": _exact_state["mode"]}
        _exact_cancel.clear()
        _exact_state.update({
            "status": "running", "mode": "preview" if dry_run else "bin", "stats": None,
            "started_at": datetime.now().isoformat(), "finished_at": None, "error": None,
        })
    thread = threading.Thread(target=_run_exact_bin_in_thread, args=(bool(dry_run),), daemon=True)
    thread.start()
    return {"status": "started", "mode": "preview" if dry_run else "bin"}


def cancel_exact_bin_job():
    """asks a running job to stop after its current batch."""
    with _exact_lock:
        if _exact_state["status"] != "running":
            return {"status": _exact_state["status"]}
    _exact_cancel.set()
    return {"status": "cancelling"}
