import sqlite3
from pathlib import Path
from contextlib import contextmanager
from config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    original_path TEXT UNIQUE,
    current_path TEXT,
    file_type TEXT,
    extension TEXT,
    file_size INTEGER,
    file_hash TEXT,
    phash TEXT,
    make TEXT,
    model TEXT,
    true_datetime TEXT,
    date_debug TEXT,
    gps_lat REAL,
    gps_lon REAL,
    location_text TEXT,
    location_is_manual INTEGER DEFAULT 0,
    orientation INTEGER,
    width INTEGER,
    height INTEGER,
    duration REAL,
    is_duplicate INTEGER DEFAULT 0,
    duplicate_of INTEGER,
    duplicate_reason TEXT,
    review_status TEXT,
    is_deleted INTEGER DEFAULT 0,
    face_processed INTEGER DEFAULT 0,
    processing_status TEXT DEFAULT 'new',
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_files_status ON files(processing_status);
CREATE INDEX IF NOT EXISTS idx_files_hash ON files(file_hash);
CREATE INDEX IF NOT EXISTS idx_files_phash ON files(phash);
CREATE INDEX IF NOT EXISTS idx_files_datetime ON files(true_datetime);
CREATE INDEX IF NOT EXISTS idx_files_makemodel ON files(make, model);

CREATE TABLE IF NOT EXISTS persons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    representative_face_id INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS faces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id INTEGER REFERENCES files(id),
    embedding BLOB,
    bbox TEXT,
    person_id INTEGER REFERENCES persons(id),
    confidence REAL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_faces_person ON faces(person_id);
CREATE INDEX IF NOT EXISTS idx_faces_file ON faces(file_id);
-- Covering index for GET /api/persons (person -> faces -> file), so the
-- face counts never read the faces rows with their embeddings.
CREATE INDEX IF NOT EXISTS idx_faces_person_file ON faces(person_id, file_id);

CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    memory_date TEXT,
    memory_type TEXT DEFAULT 'date',
    video_path TEXT,
    file_ids TEXT,
    status TEXT DEFAULT 'pending',
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS relationships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER REFERENCES persons(id),
    related_person_id INTEGER REFERENCES persons(id),
    relationship_type TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(person_id, related_person_id, relationship_type)
);
CREATE INDEX IF NOT EXISTS idx_rel_person ON relationships(person_id);

CREATE TABLE IF NOT EXISTS repositories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT UNIQUE NOT NULL,
    label TEXT,
    is_active INTEGER DEFAULT 0,
    status TEXT DEFAULT 'ok',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- one row per bulk edit from the Gallery; edit_history keeps each
-- file's previous value so the batch can be undone exactly.
CREATE TABLE IF NOT EXISTS edit_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT,
    new_value TEXT,
    file_count INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    undone_at TIMESTAMP
);
CREATE TABLE IF NOT EXISTS edit_history (
    batch_id INTEGER REFERENCES edit_batches(id),
    file_id INTEGER,
    field TEXT,
    old_value TEXT
);
CREATE INDEX IF NOT EXISTS idx_edit_history_batch ON edit_history(batch_id);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS deleted_face_embeddings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_hash TEXT NOT NULL,
    embedding BLOB NOT NULL,
    deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_deleted_faces_hash ON deleted_face_embeddings(file_hash);
CREATE INDEX IF NOT EXISTS idx_rel_related ON relationships(related_person_id);
"""


def _column_exists(conn, table, column):
    cols = [r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]
    return column in cols


def _run_migrations(conn):
    migrations = [
        ("files", "duplicate_reason", "TEXT"),
        ("files", "review_status", "TEXT"),
        ("files", "location_reviewed", "INTEGER DEFAULT 0"),
        ("files", "path_before_delete", "TEXT"),
        # event name for a file (set from the Lightbox); NULL = none.
        ("files", "event_text", "TEXT"),
        # Persons cluster chosen by the user; NULL = automatic.
        ("persons", "cluster_override", "TEXT"),
        # Same person in one video: frame of a video face, its group's main face, hidden angle flag.
        ("faces", "frame_index", "INTEGER"),
        ("faces", "video_group_id", "INTEGER"),
        ("faces", "is_angle", "INTEGER DEFAULT 0"),
        # Face quality and blur finder; NULL = not scored.
        ("faces", "sharpness", "REAL"),
        ("faces", "quality", "REAL"),
        ("faces", "yaw", "REAL"),
        ("faces", "blur_state", "INTEGER"),
        ("files", "sharpness", "REAL"),
        # Optimize faces.
        ("persons", "optimized_at", "TEXT"),
        ("persons", "faces_at_optimize", "INTEGER"),
        ("faces", "is_rep", "INTEGER DEFAULT 0"),
        ("faces", "slimmed", "INTEGER DEFAULT 0"),
        # 1 = show the newest kept enhanced version (default), 0 = show the original.
        ("files", "show_enhanced", "INTEGER DEFAULT 1"),
        # Kept version a face was found on (NULL = the original).
        ("faces", "source_layer_id", "INTEGER"),
        ("memories", "status", "TEXT DEFAULT 'pending'"),
        ("memories", "error_message", "TEXT"),
        ("memories", "updated_at", "TIMESTAMP"),
        ("memories", "memory_type", "TEXT DEFAULT 'date'"),
    ]
    for table, column, coltype in migrations:
        if not _column_exists(conn, table, column):
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {coltype}")
            print(f"[db] Migrated: added column {table}.{column}")

    # Created here, not in SCHEMA, because the columns only exist after the migration above.
    conn.execute("CREATE INDEX IF NOT EXISTS idx_faces_person_visible ON faces(person_id, is_angle, file_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_faces_video_group ON faces(video_group_id)")
    # Best-quality face per person without reading the faces rows (embeddings).
    conn.execute("CREATE INDEX IF NOT EXISTS idx_faces_person_quality ON faces(person_id, is_angle, quality, file_id)")
    # Summary of optimized people and the paged "Best faces" view.
    conn.execute("""CREATE TABLE IF NOT EXISTS person_prototypes (
        person_id INTEGER NOT NULL, k INTEGER NOT NULL, centroid BLOB NOT NULL, count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (person_id, k))""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_faces_person_rep ON faces(person_id, is_angle, is_rep, quality)")
    # Enhanced versions of a photo (layers); see layers.py.
    conn.execute("""CREATE TABLE IF NOT EXISTS file_layers (
        id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'enhanced',
        path TEXT, sha256 TEXT, strength TEXT, source TEXT, status TEXT NOT NULL DEFAULT 'candidate',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, binned_at TIMESTAMP)""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_file_layers_file ON file_layers(file_id, status)")
    # Rotation and face scan state of a version. Added here, after the CREATE TABLE above, so a new
    # library (no file_layers yet when the migrations list runs) gets them too.
    for column, coltype in (("rotation", "INTEGER DEFAULT 0"), ("face_scan", "TEXT")):
        if not _column_exists(conn, "file_layers", column):
            conn.execute(f"ALTER TABLE file_layers ADD COLUMN {column} {coltype}")
            print(f"[db] Migrated: added column file_layers.{column}")

    conn.execute("""
        UPDATE memories SET status = 'failed',
               error_message = 'Interrupted by server restart. Please regenerate.'
        WHERE status = 'processing'
    """)


@contextmanager
def get_conn():
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)
    with get_conn() as conn:
        conn.executescript(SCHEMA)
        _run_migrations(conn)
        _seed_default_repository_and_input(conn)


def _seed_default_repository_and_input(conn):
    """
    On a fresh database, registers the CURRENT repository/input paths
    (whatever config.py already resolved -- the original data/repository
    and data/input defaults, on a truly fresh install) as the seeded,
    active configuration. This keeps existing behavior fully intact for
    anyone who never touches the new Configuration tab, and gives the
    Configuration tab something real to display and build on top of
    from the very first launch.
    """
    from config import REPO_ROOT, INPUT_DIR
    existing = conn.execute("SELECT COUNT(*) as c FROM repositories").fetchone()
    if existing["c"] == 0:
        conn.execute(
            "INSERT INTO repositories (path, label, is_active, status) VALUES (?, ?, 1, 'ok')",
            (str(REPO_ROOT), "Default")
        )
    existing_setting = conn.execute(
        "SELECT value FROM app_settings WHERE key = 'input_directory'"
    ).fetchone()
    if not existing_setting:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('input_directory', ?)",
            (str(INPUT_DIR),)
        )


def insert_new_files(file_paths):
    with get_conn() as conn:
        conn.executemany(
            "INSERT OR IGNORE INTO files (original_path, extension, processing_status) "
            "VALUES (?, ?, 'new')",
            [(p, Path(p).suffix.lower()) for p in file_paths]
        )
        # A file whose path is already known gets skipped entirely by
        # the INSERT OR IGNORE above -- its existing row, and whatever
        # status it's sitting in, is left completely untouched. Without
        # this, a file that previously failed (e.g. a transient read
        # error from an unreliable external drive) would stay stuck in
        # 'error' forever, even though it's still sitting right there
        # on disk and gets "found" again on every subsequent scan --
        # simply re-running Start Processing against the same source
        # directory would silently never retry it. This gives exactly
        # those already-known, currently-failed files a fresh attempt
        # as a normal part of the very next scan of that same
        # directory, with no separate action needed anywhere.
        if file_paths:
            placeholders = ",".join("?" * len(file_paths))
            conn.execute(
                f"UPDATE files SET processing_status = 'new', error_message = NULL, "
                f"updated_at = CURRENT_TIMESTAMP "
                f"WHERE original_path IN ({placeholders}) AND processing_status = 'error'",
                file_paths
            )


def get_files_by_status(status, limit=None):
    q = "SELECT * FROM files WHERE processing_status = ?"
    if limit:
        q += f" LIMIT {limit}"
    with get_conn() as conn:
        return conn.execute(q, (status,)).fetchall()


def update_metadata(file_id, **fields):
    cols = ", ".join(f"{k} = ?" for k in fields)
    values = list(fields.values())
    with get_conn() as conn:
        conn.execute(
            f"UPDATE files SET {cols}, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (*values, file_id)
        )


def mark_status(file_id, status, error=None):
    with get_conn() as conn:
        conn.execute(
            "UPDATE files SET processing_status = ?, error_message = ?, "
            "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (status, error, file_id)
        )
