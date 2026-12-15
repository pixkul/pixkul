"""
Shared picture opening for thumbnails, the Lightbox, pHash, faces and
Memories. HEIC/HEIF keep going through pillow-heif as before.
"""
import hashlib
import io
import subprocess
from pathlib import Path

from PIL import Image, ImageOps
import pillow_heif

from config import EXIFTOOL_PATH, RAW_EXT, THUMB_DIR

pillow_heif.register_heif_opener()

PREVIEW_DIR = THUMB_DIR.parent / "previews"
_PREVIEW_TAGS = ("JpgFromRaw", "PreviewImage", "ThumbnailImage")
# EXIF Orientation -> PIL transpose (applied to the extracted JPEG).
_ORIENT = {2: Image.FLIP_LEFT_RIGHT, 3: Image.ROTATE_180, 4: Image.FLIP_TOP_BOTTOM,
           5: Image.TRANSPOSE, 6: Image.ROTATE_270, 7: Image.TRANSVERSE, 8: Image.ROTATE_90}


def is_raw(path) -> bool:
    return Path(path).suffix.lower() in RAW_EXT


def _exiftool_bytes(args, path):
    try:
        r = subprocess.run([EXIFTOOL_PATH, *args, str(path)], stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=60, check=False)
        return r.stdout or b""
    except Exception:
        return b""


def _cache_path(path: Path) -> Path:
    st = path.stat()
    key = hashlib.sha1(f"{path.resolve()}|{st.st_size}|{int(st.st_mtime)}".encode("utf-8")).hexdigest()
    return PREVIEW_DIR / key[:2] / f"{key}.pixkul_gen.jpg"


def raw_preview_jpeg(path) -> bytes:
    """Upright JPEG bytes of the biggest preview embedded in a RAW file,
    or b"" when the file has none. Cached; the RAW file is only read."""
    path = Path(path)
    cached = _cache_path(path)
    if cached.exists():
        return cached.read_bytes()
    best = b""
    for tag in _PREVIEW_TAGS:
        data = _exiftool_bytes(["-b", f"-{tag}"], path)
        if data[:2] == b"\xff\xd8" and len(data) > len(best):
            best = data
    if not best:
        return b""
    orient = _exiftool_bytes(["-s3", "-n", "-Orientation"], path).strip()
    try:
        orient = int(orient or 1)
    except ValueError:
        orient = 1
    if orient in _ORIENT:
        with Image.open(io.BytesIO(best)) as im:
            buf = io.BytesIO()
            im.transpose(_ORIENT[orient]).convert("RGB").save(buf, "JPEG", quality=92)
            best = buf.getvalue()
    try:
        cached.parent.mkdir(parents=True, exist_ok=True)
        cached.write_bytes(best)
    except Exception:
        pass  # a cache that cannot be written only costs another ExifTool run next time
    return best


def open_image(path) -> Image.Image:
    """Upright PIL image (loaded, caller may close) for any supported picture."""
    if is_raw(path):
        data = raw_preview_jpeg(path)
        if not data:
            raise ValueError("RAW file has no embedded preview")
        img = Image.open(io.BytesIO(data))
        img.load()
        return img
    with Image.open(path) as img:
        img = ImageOps.exif_transpose(img)
        img.load()
        return img


def remove_preview(path) -> None:
    """Called when a file is purged from the Bin."""
    try:
        p = _cache_path(Path(path))
        if p.exists():
            p.unlink()
    except Exception:
        pass
