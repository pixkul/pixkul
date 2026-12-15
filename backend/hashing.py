import hashlib
import pillow_heif
from PIL import Image, ImageOps
import imagehash
from config import IMAGE_EXT, VIDEO_EXT

pillow_heif.register_heif_opener()


def compute_sha256(file_path: str, chunk_size=1024 * 1024):
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(chunk_size), b""):
            h.update(chunk)
    return h.hexdigest()


def compute_phash(file_path: str):
    try:
        # open_image() = same picture as before (upright), plus RAW via its preview.
        from media_formats import open_image
        with open_image(file_path) as img:
            return str(imagehash.phash(img))
    except Exception:
        return None


def is_image(ext: str):
    return ext.lower() in IMAGE_EXT


def is_video(ext: str):
    return ext.lower() in VIDEO_EXT
