import os
import re
import random
import traceback
from pathlib import Path
from datetime import datetime

from config import MEMORIES_DIR, MUSIC_DIR, FFMPEG_PATH
import repo_config

os.environ["IMAGEIO_FFMPEG_EXE"] = FFMPEG_PATH

try:
    from moviepy import ImageClip, VideoFileClip, concatenate_videoclips, AudioFileClip, CompositeVideoClip
    _MOVIEPY_V2 = True
except ImportError:
    from moviepy.editor import ImageClip, VideoFileClip, concatenate_videoclips, AudioFileClip, CompositeVideoClip
    _MOVIEPY_V2 = False

import numpy as np
from PIL import Image, ImageOps
import pillow_heif
from db import get_conn
from gallery_query import build_filtered_file_query

pillow_heif.register_heif_opener()

CLIP_DURATION = 3
MAX_IMAGE_DIMENSION = 1280
MAX_VIDEO_HEIGHT = 720
MIN_FILES_FOR_MEMORY = 2


def _set_duration(clip, d): return clip.with_duration(d) if _MOVIEPY_V2 else clip.set_duration(d)
def _set_audio(clip, a): return clip.with_audio(a) if _MOVIEPY_V2 else clip.set_audio(a)
def _without_audio(clip): return clip.without_audio() if _MOVIEPY_V2 else clip.set_audio(None)
def _subclip(clip, s, e): return clip.subclipped(s, e) if _MOVIEPY_V2 else clip.subclip(s, e)
def _resize_animated(clip, fn): return clip.resized(fn) if _MOVIEPY_V2 else clip.resize(fn)
def _resize_static(clip, **kw): return clip.resized(**kw) if _MOVIEPY_V2 else clip.resize(**kw)
def _with_position(clip, pos): return clip.with_position(pos) if _MOVIEPY_V2 else clip.set_position(pos)


def _ken_burns(clip, duration):
    return _set_duration(_resize_animated(clip, lambda t: 1 + 0.04 * t), duration)


# Effect variety for image clips -- previously every photo got the
# same slow zoom (Ken Burns) with no exceptions. One of these is
# chosen at random per photo now, for visual variety across a memory.
def _fade(clip, duration):
    """Fades in from black and out to black. The exact MoviePy v2
    effects API (vfx.FadeIn/FadeOut via with_effects) couldn't be
    verified against a real install in this environment -- moviepy
    isn't available here and there's no network access to install it
    -- so this specific effect is more likely than the others to need
    a small adjustment on first real run; the per-clip try/except this
    is called within will catch and skip it rather than fail the whole
    memory if so."""
    fade_dur = min(0.6, duration / 3)
    if _MOVIEPY_V2:
        from moviepy import vfx
        return clip.with_effects([vfx.FadeIn(fade_dur), vfx.FadeOut(fade_dur)])
    else:
        return clip.fadein(fade_dur).fadeout(fade_dur)


def _pan(clip, duration):
    """Slides across a slightly-larger-than-frame version of the
    image, giving the illusion of camera movement across the scene --
    genuinely different from Ken Burns' pure zoom-in-place. Direction
    (which corner to which corner) is randomized per use, not just
    always left-to-right."""
    w, h = clip.size
    scale = 1.25
    big = _set_duration(_resize_static(clip, newsize=(int(w * scale), int(h * scale))), duration)
    max_dx = big.w - w
    max_dy = big.h - h
    dx_start, dx_end = random.choice([(0, -max_dx), (-max_dx, 0)])
    dy_start, dy_end = random.choice([(0, -max_dy), (-max_dy, 0)])

    def pos(t):
        frac = t / duration if duration else 0
        return (dx_start + (dx_end - dx_start) * frac, dy_start + (dy_end - dy_start) * frac)

    positioned = _with_position(big, pos)
    return CompositeVideoClip([positioned], size=(w, h))


def _side_by_side(clip1, clip2, duration):
    """Composites two photos side by side into a single frame --
    scaled to a shared height (preserving each photo's own aspect
    ratio) with a thin gap between them, rather than showing them as
    two separate sequential clips."""
    target_h = min(clip1.h, clip2.h, 720)
    c1 = _resize_static(clip1, height=target_h)
    c2 = _resize_static(clip2, height=target_h)
    gap = 8
    c1 = _with_position(c1, (0, 0))
    c2 = _with_position(c2, (c1.w + gap, 0))
    combined = CompositeVideoClip([c1, c2], size=(c1.w + c2.w + gap, target_h))
    return _set_duration(combined, duration)


def _load_downscaled_image_array(path):
    # RAW photos through their embedded preview (open_image is upright already).
    from media_formats import open_image
    with open_image(path) as img:
        img = img.convert("RGB")
        w, h = img.size
        if max(w, h) > MAX_IMAGE_DIMENSION:
            scale = MAX_IMAGE_DIMENSION / float(max(w, h))
            img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
        return np.array(img)


def _update_memory_row(memory_id, **fields):
    cols = ", ".join(f"{k} = ?" for k in fields)
    with get_conn() as conn:
        conn.execute(f"UPDATE memories SET {cols}, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                     (*fields.values(), memory_id))


def _validate_month_day(month_day):
    if not month_day:
        return None
    try:
        parts = month_day.split("-")
        if len(parts) != 2:
            raise ValueError("Expected MM-DD format")
        month, day = int(parts[0]), int(parts[1])
        datetime(2000, month, day)
        return f"{month:02d}-{day:02d}"
    except Exception:
        raise ValueError(f"Invalid month_day value: {month_day!r} (expected 'MM-DD')")


_music_bag = []
_last_music_played = None


def pick_random_music():
    """
    Shuffle-bag random track selection, shared by Memories and the
    slideshow feature -- both draw from the same _music_bag/
    _last_music_played state, so starting a slideshow right after
    generating a memory won't immediately repeat the same track
    either. Avoids repeats until every track has played once; when
    only one track exists, always returns it.
    """
    global _music_bag, _last_music_played
    if not MUSIC_DIR.exists():
        return None
    all_tracks = list(MUSIC_DIR.glob("*.mp3"))
    if not all_tracks:
        return None
    if len(all_tracks) == 1:
        return all_tracks[0]

    if not _music_bag:
        _music_bag = all_tracks.copy()
        random.shuffle(_music_bag)
        if _music_bag[0] == _last_music_played and len(_music_bag) > 1:
            _music_bag[0], _music_bag[1] = _music_bag[1], _music_bag[0]

    chosen = _music_bag.pop()
    _last_music_played = chosen
    return chosen


def list_music_tracks():
    """Every .mp3 in the music folder, by filename -- powers the
    Memory Configurator's explicit track picker, as opposed to
    pick_random_music()'s automatic selection."""
    if not MUSIC_DIR.exists():
        return []
    return sorted(p.name for p in MUSIC_DIR.glob("*.mp3"))


def create_pending_memory_row(label, memory_type="date"):
    with get_conn() as conn:
        cur = conn.execute(
            "INSERT INTO memories (title, memory_date, memory_type, video_path, file_ids, status) "
            "VALUES (?, ?, ?, NULL, NULL, 'processing')",
            (label, label, memory_type)
        )
        return cur.lastrowid


def _resolve_effect(row, next_row, requested):
    """
    Picks the effect for one image row. requested is the user's
    explicit choice from the Memory Configurator ("zoom"/"fade"/
    "pan"/"merge"/"random"/None) -- None or "random" falls back to
    the exact same automatic random choice normal memory generation
    already uses. An explicit "merge" request degrades gracefully to
    "zoom" if there's no valid next image to merge with (the last item
    in the queue, or the next one being a video) rather than silently
    ignoring the user's choice or crashing.
    """
    next_is_mergeable = (
        next_row is not None and next_row["file_type"] == "image"
        and next_row["current_path"] and Path(next_row["current_path"]).exists()
    )
    if requested and requested != "random":
        if requested == "merge" and not next_is_mergeable:
            return "zoom"
        return requested
    choices = ["zoom", "fade", "pan"]
    if next_is_mergeable:
        choices.append("merge")
    return random.choice(choices)


def _build_video_from_rows(memory_id, file_rows, title, effect_overrides=None,
                            music_path=None, video_audio_choices=None):
    """
    effect_overrides: optional {file_id: "zoom"|"fade"|"pan"|"merge"|
        "random"} from the Memory Configurator. None (the default, used
        by On This Day and criteria-based generation) means every
        image gets the existing automatic random choice, unchanged.
    music_path: optional explicit Path to a specific track, picked by
        the user in the Configurator instead of the usual random pick.
        None (the default) preserves the existing pick_random_music()
        behavior.
    video_audio_choices: optional {file_id: "native"|"music"} for
        videos specifically -- "music" mutes that clip's own audio so
        it doesn't play simultaneously with the background track.
        None (the default) keeps every video's native audio, exactly
        as before this parameter existed.
    """
    effect_overrides = effect_overrides or {}
    video_audio_choices = video_audio_choices or {}
    # A photo with a kept enhanced version uses the version it shows (Show: Enhanced / Original).
    import layers
    file_rows = [dict(r, current_path=layers.shown_path(r["id"], r["current_path"]))
                 if r["file_type"] == "image" else r for r in file_rows]

    print(f"[memories] Starting build '{title}' ({len(file_rows)} file(s))...")
    _update_memory_row(memory_id, status="processing")

    clips = []
    n = len(file_rows)
    i = 0
    clip_num = 0
    while i < n:
        row = file_rows[i]
        clip_num += 1
        path = row["current_path"]
        if not path or not Path(path).exists():
            print(f"[memories]   [{clip_num}] Missing file, skipping: {path}")
            i += 1
            continue
        try:
            print(f"[memories]   [{clip_num}] Loading {Path(path).name}...")
            if row["file_type"] == "video":
                vc = VideoFileClip(path)
                vc = _subclip(vc, 0, min(5, vc.duration))
                try:
                    if vc.h and vc.h > MAX_VIDEO_HEIGHT:
                        vc = _resize_static(vc, height=MAX_VIDEO_HEIGHT)
                except Exception as re:
                    print(f"[memories]     (video downscale skipped: {re})")
                if video_audio_choices.get(row["id"]) == "music":
                    vc = _without_audio(vc)
                    print(f"[memories]   [{clip_num}]   (muted -- using selected background music instead)")
                clips.append(vc)
                print(f"[memories]   [{clip_num}] Loaded OK (video).")
                i += 1
            else:
                next_row = file_rows[i + 1] if i + 1 < n else None
                effect = _resolve_effect(row, next_row, effect_overrides.get(row["id"]))

                if effect == "merge":
                    arr1 = _load_downscaled_image_array(path)
                    arr2 = _load_downscaled_image_array(next_row["current_path"])
                    c1 = ImageClip(arr1)
                    c2 = ImageClip(arr2)
                    clips.append(_side_by_side(c1, c2, CLIP_DURATION))
                    print(f"[memories]   [{clip_num}] Loaded OK (merge, paired with next photo).")
                    i += 2
                else:
                    arr = _load_downscaled_image_array(path)
                    ic = _set_duration(ImageClip(arr), CLIP_DURATION)
                    if effect == "zoom":
                        clips.append(_ken_burns(ic, CLIP_DURATION))
                    elif effect == "fade":
                        clips.append(_fade(ic, CLIP_DURATION))
                    elif effect == "pan":
                        clips.append(_pan(ic, CLIP_DURATION))
                    print(f"[memories]   [{clip_num}] Loaded OK ({effect}).")
                    i += 1
        except Exception as e:
            print(f"[memories]   [{clip_num}] FAILED: {e}")
            traceback.print_exc()
            i += 1
            continue

    if not clips:
        msg = "No usable photos/videos could be loaded."
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    try:
        print(f"[memories] Concatenating {len(clips)} clip(s)...")
        final = concatenate_videoclips(clips, method="compose", padding=-0.5)

        chosen_music = music_path if music_path else pick_random_music()
        if chosen_music:
            try:
                print(f"[memories] Attaching background music: {chosen_music.name}")
                music = _subclip(AudioFileClip(str(chosen_music)), 0, final.duration)
                final = _set_audio(final, music)
            except Exception as e:
                print(f"[memories] Music skipped: {e}")
        else:
            print("[memories] No music files found — generating without audio.")

        MEMORIES_DIR.mkdir(parents=True, exist_ok=True)
        out_path = MEMORIES_DIR / f"memory_{memory_id}.mp4"
        print(f"[memories] Writing final video to {out_path}...")
        final.write_videofile(str(out_path), fps=24, codec="libx264",
                               audio_codec="aac", preset="fast", logger=None)
        print(f"[memories] Done: {out_path}")
        _update_memory_row(memory_id, title=title, video_path=str(out_path),
                           status="done", error_message=None)
        return out_path
    except Exception as e:
        detail = f"{type(e).__name__}: {e}"
        print(f"[memories] FAILED building video: {detail}")
        traceback.print_exc()
        _update_memory_row(memory_id, status="failed", error_message=detail)
        return None
    finally:
        for c in clips:
            try:
                c.close()
            except Exception:
                pass


def generate_memory_for_specific_date(memory_id, date_str, file_ids=None):
    base_conditions = "date(true_datetime) = ? AND is_duplicate = 0 AND is_deleted = 0"
    if file_ids:
        placeholders = ",".join("?" * len(file_ids))
        query = f"SELECT * FROM files WHERE {base_conditions} AND id IN ({placeholders})"
        with get_conn() as conn:
            rows = conn.execute(query, [date_str] + list(file_ids)).fetchall()
    else:
        with get_conn() as conn:
            rows = conn.execute(
                f"SELECT * FROM files WHERE {base_conditions}",
                (date_str,)
            ).fetchall()

    if len(rows) < MIN_FILES_FOR_MEMORY:
        msg = f"Not enough files on {date_str} (found {len(rows)}, need at least {MIN_FILES_FOR_MEMORY})."
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    max_files = repo_config.get_max_files_per_memory()
    if len(rows) > max_files:
        msg = (f"{date_str} has {len(rows)} files, more than the {max_files}-file "
               f"limit for a single memory (Configuration → Memories).")
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    with get_conn() as conn:
        conn.execute("UPDATE memories SET file_ids = ? WHERE id = ?",
                      (",".join(str(r["id"]) for r in rows), memory_id))

    return _build_video_from_rows(memory_id, rows, title=f"Memory of {date_str}")


def get_on_this_day_overview(month_day=None):
    if month_day:
        md = _validate_month_day(month_day)
        display_label = datetime(2000, int(md[:2]), int(md[3:])).strftime("%B %d")
    else:
        today = datetime.now()
        md = today.strftime("%m-%d")
        display_label = today.strftime("%B %d")

    with get_conn() as conn:
        file_rows = conn.execute(
            "SELECT id, true_datetime, file_type FROM files "
            "WHERE strftime('%m-%d', true_datetime) = ? "
            "AND is_duplicate = 0 AND is_deleted = 0 AND processing_status = 'indexed' "
            "ORDER BY true_datetime ASC",
            (md,)
        ).fetchall()

    by_year = {}
    by_year_files = {}
    for r in file_rows:
        year = r["true_datetime"][:4]
        by_year.setdefault(year, []).append(r["id"])
        by_year_files.setdefault(year, []).append(
            {"id": r["id"], "true_datetime": r["true_datetime"], "file_type": r["file_type"]}
        )

    with get_conn() as conn:
        existing = conn.execute(
            "SELECT id, memory_date, status FROM memories "
            "WHERE memory_type = 'on_this_day' AND memory_date LIKE ?",
            (f"%-{md}",)
        ).fetchall()
    existing_by_year = {}
    for r in existing:
        year = r["memory_date"][:4]
        existing_by_year[year] = {"memory_id": r["id"], "status": r["status"]}

    results = []
    for year in sorted(by_year.keys()):
        file_count = len(by_year[year])
        entry = {
            "year": year, "date": f"{year}-{md}", "file_count": file_count,
            "eligible": file_count >= MIN_FILES_FOR_MEMORY,
            "files": by_year_files[year],
        }
        if year in existing_by_year:
            entry["memory_id"] = existing_by_year[year]["memory_id"]
            entry["status"] = existing_by_year[year]["status"]
        else:
            entry["memory_id"] = None
            entry["status"] = None
        results.append(entry)

    return {"month_day": md, "today_label": display_label, "years": results}


def create_on_this_day_jobs(month_day=None):
    overview = get_on_this_day_overview(month_day=month_day)
    jobs = []
    for entry in overview["years"]:
        if not entry["eligible"]:
            continue
        if entry["status"] == "done":
            continue
        memory_id = create_pending_memory_row(f"On This Day — {entry['date']}", memory_type="on_this_day")
        with get_conn() as conn:
            conn.execute("UPDATE memories SET memory_date = ? WHERE id = ?", (entry["date"], memory_id))
        jobs.append({"memory_id": memory_id, "date": entry["date"]})
    return jobs


def generate_on_this_day_memories(jobs):
    jobs_sorted = sorted(jobs, key=lambda j: j["date"])
    for job in jobs_sorted:
        date_str = job["date"]
        with get_conn() as conn:
            rows = conn.execute(
                "SELECT * FROM files WHERE date(true_datetime) = ? "
                "AND is_duplicate = 0 AND is_deleted = 0",
                (date_str,)
            ).fetchall()

        if len(rows) < MIN_FILES_FOR_MEMORY:
            _update_memory_row(job["memory_id"], status="failed",
                               error_message=f"Not enough files on {date_str}")
            continue

        max_files = repo_config.get_max_files_per_memory()
        if len(rows) > max_files:
            _update_memory_row(
                job["memory_id"], status="failed",
                error_message=(f"{date_str} has {len(rows)} files, more than the "
                                f"{max_files}-file limit for a single memory "
                                f"(Configuration → Memories).")
            )
            continue

        with get_conn() as conn:
            conn.execute("UPDATE memories SET file_ids = ? WHERE id = ?",
                         (",".join(str(r["id"]) for r in rows), job["memory_id"]))

        year = date_str[:4]
        _build_video_from_rows(job["memory_id"], rows, title=f"On This Day, {year}")


def generate_memory_from_filters(memory_id, filters, title, file_ids=None):
    """
    file_ids, when provided, is the user's own explicit selection made
    from the search preview grid -- restricts the query to exactly
    those files rather than every filter match, so what gets generated
    is exactly what was shown and picked, not silently re-derived from
    the filters a second time (which could theoretically drift if the
    underlying library changed between preview and generation).
    """
    base_conditions = ["f.is_duplicate = 0", "f.is_deleted = 0", "f.processing_status = 'indexed'"]
    where_clause, params = build_filtered_file_query(
        persons=filters.get("persons"), locations=filters.get("locations"),
        q=filters.get("q"), start_date=filters.get("start_date"),
        end_date=filters.get("end_date"), person_logic=filters.get("person_logic", "and"),
        extra_conditions=base_conditions,
        events=filters.get("events"),  # *event* patterns from Create From Search
    )

    if file_ids:
        # Still applies the same base conditions (not deleted, not a
        # duplicate, fully indexed) -- a file selected in the preview
        # that's since been deleted/superseded shouldn't silently sneak
        # into a memory.
        placeholders = ",".join("?" * len(file_ids))
        id_conditions = " AND ".join(base_conditions) + f" AND f.id IN ({placeholders})"
        query = f"SELECT * FROM files f WHERE {id_conditions} ORDER BY f.true_datetime ASC"
        with get_conn() as conn:
            rows = conn.execute(query, list(file_ids)).fetchall()
    else:
        query = f"SELECT * FROM files f WHERE {where_clause} ORDER BY f.true_datetime ASC"
        with get_conn() as conn:
            rows = conn.execute(query, params).fetchall()

    if len(rows) < MIN_FILES_FOR_MEMORY:
        msg = (f"Search matched only {len(rows)} file(s) — need at least "
               f"{MIN_FILES_FOR_MEMORY} to build a memory. Try widening your search.")
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    max_files = repo_config.get_max_files_per_memory()
    if len(rows) > max_files:
        msg = (f"Search matched {len(rows)} files, which is more than the "
               f"{max_files}-file limit for a single memory (Configuration → "
               f"Memories). Narrow the search, or use the Memory Configurator "
               f"to hand-pick which ones to include.")
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    with get_conn() as conn:
        conn.execute("UPDATE memories SET file_ids = ? WHERE id = ?",
                     (",".join(str(r["id"]) for r in rows), memory_id))

    return _build_video_from_rows(memory_id, rows, title=title)


def generate_memory_from_selection(memory_id, items, title, music_filename=None):
    """
    The Memory Configurator's generation path -- an explicit, manually
    curated queue, not a filter query. Genuinely different from every
    other memory generation path in three ways:

    1. items: an ordered list of {"file_id": int, "effect": str|None,
       "audio_choice": str|None}. Order is preserved EXACTLY as given,
       never re-sorted by date -- a manually built queue may
       deliberately be in a different order than chronological, and
       silently re-sorting it would defeat the entire point of a
       manual configurator.
    2. effect/audio_choice per item feed directly into
       _build_video_from_rows()'s overrides, instead of every image
       getting an automatic random effect and every video always
       keeping its native audio.
    3. music_filename lets the user pick one specific track (from
       list_music_tracks()) instead of the usual random pick.
       Validated against path traversal before use, since it's a
       user-supplied string arriving via the API -- must be a bare
       filename with no path separators, and must resolve to a real
       file directly inside MUSIC_DIR, not somewhere reached via
       "..". An invalid or missing request falls back to the normal
       random pick rather than failing the whole generation.
    """
    file_ids = [it["file_id"] for it in items]
    if len(file_ids) < MIN_FILES_FOR_MEMORY:
        msg = f"Only {len(file_ids)} file(s) selected — need at least {MIN_FILES_FOR_MEMORY}."
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    max_files = repo_config.get_max_files_per_memory()
    if len(file_ids) > max_files:
        msg = (f"{len(file_ids)} files selected, more than the {max_files}-file "
               f"limit for a single memory (Configuration → Memories).")
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    placeholders = ",".join("?" * len(file_ids))
    with get_conn() as conn:
        rows = conn.execute(
            f"SELECT * FROM files WHERE id IN ({placeholders}) "
            f"AND is_duplicate = 0 AND is_deleted = 0 AND processing_status = 'indexed'",
            file_ids
        ).fetchall()

    rows_by_id = {r["id"]: r for r in rows}
    ordered_rows = [rows_by_id[fid] for fid in file_ids if fid in rows_by_id]

    if len(ordered_rows) < MIN_FILES_FOR_MEMORY:
        msg = (f"Only {len(ordered_rows)} of the {len(file_ids)} selected file(s) are still "
               f"available — need at least {MIN_FILES_FOR_MEMORY}.")
        print(f"[memories] {msg}")
        _update_memory_row(memory_id, status="failed", error_message=msg)
        return None

    effect_overrides = {it["file_id"]: it.get("effect") for it in items if it.get("effect")}
    video_audio_choices = {it["file_id"]: it.get("audio_choice") for it in items if it.get("audio_choice")}

    music_path = None
    if music_filename:
        if re.fullmatch(r"[^/\\]+\.mp3", music_filename):
            candidate = MUSIC_DIR / music_filename
            if candidate.exists() and candidate.parent.resolve() == MUSIC_DIR.resolve():
                music_path = candidate
        if music_path is None:
            print(f"[memories] Requested music '{music_filename}' not found or invalid -- falling back to random pick.")

    with get_conn() as conn:
        conn.execute("UPDATE memories SET file_ids = ?, memory_type = 'custom' WHERE id = ?",
                     (",".join(str(fid) for fid in file_ids), memory_id))

    return _build_video_from_rows(
        memory_id, ordered_rows, title=title,
        effect_overrides=effect_overrides,
        music_path=music_path,
        video_audio_choices=video_audio_choices,
    )
