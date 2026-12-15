from collections import defaultdict
from pathlib import Path
from datetime import datetime
import imagehash
from db import get_conn
from config import PHASH_THRESHOLD, DATETIME_BUCKET_SECONDS
from debug_logger import log_file, log_summary


def _round_dt(dt_str, bucket_seconds):
    if not dt_str:
        return None
    try:
        dt = datetime.fromisoformat(dt_str)
        epoch = int(dt.timestamp())
        return epoch - (epoch % bucket_seconds)
    except ValueError:
        return None


def _select_keep(group):
    """
    Which copy survives when several are flagged as duplicates of each
    other. Metadata completeness comes first, deliberately ahead of
    resolution: genuine copies of the same photo are usually the same
    resolution anyway, and the real, common case this needs to handle
    is several copies that differ only in which metadata survived
    whatever upload/export path each one went through -- e.g. one with
    no camera info at all, one with make/model but no GPS, one with
    everything intact. The one with the most present wins; resolution
    only breaks a tie when metadata completeness is equal.
    """
    def score(r):
        completeness = sum([
            bool(r["gps_lat"] and r["gps_lon"]),
            bool(r["make"]),
            bool(r["model"]),
        ])
        res = (r["width"] or 0) * (r["height"] or 0)
        return (completeness, res, -r["id"])
    return max(group, key=score)


def _filename(row):
    path = row["original_path"] or ""
    return Path(path).name if path else f"file id={row['id']}"


def run_dedup_pass():
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, original_path, file_hash, phash, make, model, true_datetime, "
            "width, height, gps_lat, gps_lon "
            "FROM files WHERE processing_status = 'hashed'"
        ).fetchall()

    duplicate_updates = []
    handled_ids = set()

    exact_groups = defaultdict(list)
    for r in rows:
        if r["file_hash"]:
            exact_groups[r["file_hash"]].append(r)

    for group in exact_groups.values():
        if len(group) <= 1:
            continue
        keep = _select_keep(group)
        for r in group:
            if r["id"] != keep["id"]:
                reason = (f'Identical file content (SHA256 match) as "{_filename(keep)}" '
                          f'(id={keep["id"]}). The files are byte-for-byte the same.')
                duplicate_updates.append((r["id"], keep["id"], reason))
                handled_ids.add(r["id"])
                log_file("dedup", r["original_path"], "FLAGGED_DUPLICATE", reason)

    remaining = [r for r in rows if r["id"] not in handled_ids and r["phash"]]
    buckets = defaultdict(list)
    for r in remaining:
        # Bucketed by timestamp alone now, not also requiring an exact
        # make/model/GPS match -- those fields can legitimately differ
        # between genuine copies of the same photo (e.g. one exported
        # with full EXIF intact, another stripped of it along the way),
        # so requiring them to match exactly meant such copies were
        # never even compared against each other at all. The perceptual
        # hash comparison below is what actually confirms "these are
        # the same photo" -- metadata agreement is corroborating
        # evidence in the reason text, not a gate on grouping.
        key = _round_dt(r["true_datetime"], DATETIME_BUCKET_SECONDS)
        buckets[key].append(r)

    for key, group in buckets.items():
        if len(group) <= 1 or key is None:
            continue
        used = set()
        for i in range(len(group)):
            if group[i]["id"] in used or group[i]["id"] in handled_ids:
                continue
            cluster = [group[i]]
            hash_i = imagehash.hex_to_hash(group[i]["phash"])
            cluster_distances = {}
            for j in range(i + 1, len(group)):
                if group[j]["id"] in used or group[j]["id"] in handled_ids:
                    continue
                hash_j = imagehash.hex_to_hash(group[j]["phash"])
                dist = hash_i - hash_j
                if dist <= PHASH_THRESHOLD:
                    cluster.append(group[j])
                    cluster_distances[group[j]["id"]] = dist
                    used.add(group[j]["id"])
            if len(cluster) > 1:
                keep = _select_keep(cluster)
                for r in cluster:
                    if r["id"] != keep["id"]:
                        dist = cluster_distances.get(r["id"], "N/A")
                        evidence = [f"taken within {DATETIME_BUCKET_SECONDS} seconds of each other"]
                        if keep["make"] and r["make"] and keep["make"] == r["make"]:
                            evidence.append("same camera make")
                            if keep["model"] and r["model"] and keep["model"] == r["model"]:
                                evidence[-1] = "same camera make and model"
                        if (keep["gps_lat"] and r["gps_lat"] and keep["gps_lon"] and r["gps_lon"]
                                and round(keep["gps_lat"], 3) == round(r["gps_lat"], 3)
                                and round(keep["gps_lon"], 3) == round(r["gps_lon"], 3)):
                            evidence.append("same GPS location")
                        metadata_note = ", ".join(evidence)
                        reason = (
                            f'Visually near-identical to "{_filename(keep)}" (id={keep["id"]}) — '
                            f'{metadata_note}. Image similarity distance={dist} '
                            f'(flagged if <= {PHASH_THRESHOLD}). Often a resized/re-saved copy, or the '
                            f'same photo with different metadata (e.g. one has GPS, one doesn\'t) — '
                            f'but could be two separate photos taken back-to-back — please review.'
                        )
                        duplicate_updates.append((r["id"], keep["id"], reason))
                        handled_ids.add(r["id"])
                        log_file("dedup", r["original_path"], "FLAGGED_DUPLICATE", reason)

    with get_conn() as conn:
        conn.executemany(
            "UPDATE files SET is_duplicate = 1, duplicate_of = ?, duplicate_reason = ?, "
            "review_status = 'pending', processing_status = 'deduped' WHERE id = ?",
            [(keep_id, reason, dup_id) for dup_id, keep_id, reason in duplicate_updates]
        )
        conn.execute(
            "UPDATE files SET processing_status = 'deduped' "
            "WHERE processing_status = 'hashed' AND is_duplicate = 0"
        )
    log_summary("dedup", f"{len(duplicate_updates)} file(s) flagged as duplicates this pass")
    return len(duplicate_updates)
