"""
deleted_faces.py

Tombstones for explicitly-deleted faces -- scoped to the SPECIFIC
photo they were deleted from, not to that person globally.

Previously, deleting a face from the Persons tab only removed that one
row from `faces` -- nothing remembered WHAT was deleted. If the same
underlying photo was ever face-detected again for any reason (a
database reset, a duplicate copy re-added under a different path, a
restored file), the identical face would silently reappear as a brand
new, unnamed "Person N" with no link to the fact the user had already
explicitly rejected it.

IMPORTANT SCOPE: a tombstone is keyed by (file content hash, face
embedding) TOGETHER, not by embedding alone. This means:
  - Reprocessing the EXACT SAME photo (same file_hash) that a deleted
    face came from will correctly suppress that face from reappearing.
  - A genuinely NEW, different photo that happens to contain the same
    person is NEVER suppressed, even though the face embedding is
    similar -- it has a different file_hash, so it's treated as a
    fresh, legitimate detection the user would want to see and tag.
Tombstoning by embedding alone (an earlier version of this file did
this) would have incorrectly hidden that person from every future
photo forever, which is not what "delete this face" should mean.

The similarity threshold reuses face_clustering.EXISTING_PERSON_MATCH_THRESHOLD
-- the same one used to decide whether a new face matches an existing
NAMED person -- so "is this the same face" is judged consistently
everywhere in the app.
"""
import numpy as np
from db import get_conn
from face_clustering import EXISTING_PERSON_MATCH_THRESHOLD

_cache = None  # None = not loaded yet, or {file_hash: normalized (N, D) matrix}


def invalidate_cache():
    """Call after adding a new tombstone so the next check reloads it."""
    global _cache
    _cache = None


def _load():
    global _cache
    with get_conn() as conn:
        rows = conn.execute("SELECT file_hash, embedding FROM deleted_face_embeddings").fetchall()

    by_hash = {}
    for r in rows:
        vec = np.frombuffer(r["embedding"], dtype=np.float32)
        by_hash.setdefault(r["file_hash"], []).append(vec)

    _cache = {}
    for file_hash, vecs in by_hash.items():
        stacked = np.stack(vecs)
        _cache[file_hash] = stacked / np.linalg.norm(stacked, axis=1, keepdims=True)


def tombstone_face(file_hash, embedding_bytes):
    """
    Call this whenever a face is permanently deleted, to remember it
    -- scoped to the specific photo (by content hash) it came from.
    embedding_bytes: the raw float32 embedding as stored in faces.embedding.
    """
    if embedding_bytes is None:
        return  # A slimmed face has no embedding to remember
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO deleted_face_embeddings (file_hash, embedding) VALUES (?, ?)",
            (file_hash, embedding_bytes)
        )
    invalidate_cache()


def remove_tombstones_for_file_hash(file_hash):
    """
    Removes EVERY tombstone recorded for a specific file's content
    hash -- used when the user explicitly asks a "regenerate faces"
    pass to also bring back faces they'd previously deleted from this
    one photo. Deliberately clears all of them for this file rather
    than trying to track which single tombstone would have matched a
    given fresh detection: the user's intent in choosing this option
    is "give this photo's face detection a clean slate," not "restore
    exactly one specific face." Only ever called when the user has
    explicitly opted in -- the default regenerate behavior leaves
    tombstones alone, since respecting a deletion by default is the
    entire reason this table exists.

    Returns the number of tombstone rows removed.
    """
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM deleted_face_embeddings WHERE file_hash = ?", (file_hash,)
        )
        removed = cur.rowcount
    invalidate_cache()
    return removed


def was_previously_deleted(file_hash, embedding, threshold=EXISTING_PERSON_MATCH_THRESHOLD):
    """
    file_hash: the SHA256 content hash of the file currently being
    face-detected (files.file_hash).
    embedding: a raw (not yet normalized) float32 numpy array, as
    produced by InsightFace's normed_embedding.

    Returns True only if THIS SAME FILE previously had a face deleted
    that closely matches this one -- meaning it's a re-detection of
    something the user already explicitly rejected, not just someone
    who looks similar in a different photo.
    """
    global _cache
    if _cache is None:
        _load()
    if not file_hash or file_hash not in _cache:
        return False

    candidates = _cache[file_hash]
    face_norm = embedding / np.linalg.norm(embedding)
    similarities = candidates @ face_norm
    distances = 1.0 - similarities
    return bool(np.min(distances) <= threshold)
