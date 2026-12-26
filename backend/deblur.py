"""
AI motion deblur for Sharpen / Enhance again.

Runs entirely on this computer. The only network use is the one-time model
download that the user starts from Configuration.
"""
import hashlib
import threading
import time
import urllib.request

import cv2
import numpy as np

from config import DATA_DIR

MODEL_NAME = "deblurring_nafnet_2025may.onnx"
MODEL_URL = "https://huggingface.co/opencv/deblurring_nafnet/resolve/main/" + MODEL_NAME
MODEL_SIZE = 91736251
MODEL_SHA256 = "07263f416febecce10193dd648e950b22e397cf521eedab1a114ef77b2bc9587"
MODEL_DIR = DATA_DIR / "models"
MODEL_PATH = MODEL_DIR / MODEL_NAME

WORK_SIDE = 1500   # long side the model works at: a shorter blur streak suits the model, and it is faster
TILE = 512         # the model fails on tiles under 512 px
OVERLAP = 32

_session = None
_run_lock = threading.Lock()
_dl_lock = threading.Lock()
_dl = {"downloading": False, "received": 0, "total": MODEL_SIZE, "error": None}
_verified = False


def _sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def model_present():
    """True when the model file is there with the right size; the SHA-256 is checked once before first use."""
    return MODEL_PATH.exists() and MODEL_PATH.stat().st_size == MODEL_SIZE


def model_status():
    # url and path let the user fetch the file by hand when this computer's download is blocked.
    return {"present": model_present(), "downloading": _dl["downloading"], "received": _dl["received"],
            "total": _dl["total"], "error": _dl["error"], "size_mb": round(MODEL_SIZE / 1e6),
            "url": MODEL_URL, "path": str(MODEL_PATH)}


def _download():
    tmp = MODEL_PATH.with_suffix(".part")
    try:
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(MODEL_URL, headers={"User-Agent": "PixKul"})
        with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as fh:
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                fh.write(chunk)
                _dl["received"] += len(chunk)
        if tmp.stat().st_size != MODEL_SIZE or _sha(tmp) != MODEL_SHA256:
            raise ValueError("the downloaded file is not the expected model (size or checksum differs)")
        tmp.replace(MODEL_PATH)
        print(f"  [deblur] model downloaded to {MODEL_PATH}")
    except Exception as e:
        _dl["error"] = str(e)
        print(f"  [deblur] model download failed: {e}")
        try:
            tmp.unlink()
        except Exception:
            pass
    finally:
        _dl["downloading"] = False


def download_model():
    """Starts the one-time download in the background (the user clicked Download in Configuration)."""
    with _dl_lock:
        if model_present() or _dl["downloading"]:
            return model_status()
        _dl.update(downloading=True, received=0, error=None)
        threading.Thread(target=_download, daemon=True).start()
    return model_status()


def _get_session():
    global _session, _verified
    if _session is None:
        if not model_present():
            raise FileNotFoundError("the AI deblur model is not downloaded")
        if not _verified:
            if _sha(MODEL_PATH) != MODEL_SHA256:
                raise ValueError("the AI deblur model file is damaged; delete it and download it again")
            _verified = True
        import onnxruntime as ort
        _session = ort.InferenceSession(str(MODEL_PATH), providers=["CPUExecutionProvider"])
    return _session


def _deblur_tiles(bgr):
    """NAFNet over the whole picture in overlapping tiles, blended with a linear ramp at the edges."""
    s = _get_session()
    name = s.get_inputs()[0].name
    h0, w0 = bgr.shape[:2]
    ph, pw = max(0, TILE - h0), max(0, TILE - w0)
    if ph or pw:
        bgr = cv2.copyMakeBorder(bgr, 0, ph, 0, pw, cv2.BORDER_REFLECT)
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    h, w = rgb.shape[:2]
    out = np.zeros_like(rgb)
    wsum = np.zeros((h, w, 1), np.float32)

    def ramp(n):
        i = np.arange(n)
        return np.minimum(np.minimum(i + 1, n - i), OVERLAP).astype(np.float32) / OVERLAP

    step, n = TILE - 2 * OVERLAP, 0
    for y in range(0, h, step):
        y0 = min(y, h - TILE)
        for x in range(0, w, step):
            x0 = min(x, w - TILE)
            tile = rgb[y0:y0 + TILE, x0:x0 + TILE]
            r = s.run(None, {name: tile.transpose(2, 0, 1)[None]})[0][0].transpose(1, 2, 0)
            wt = (ramp(TILE)[:, None] * ramp(TILE)[None, :])[..., None]
            out[y0:y0 + TILE, x0:x0 + TILE] += r * wt
            wsum[y0:y0 + TILE, x0:x0 + TILE] += wt
            n += 1
            if x0 + TILE >= w:
                break
        if y0 + TILE >= h:
            break
    res = np.clip(out / np.maximum(wsum, 1e-6) * 255.0, 0, 255).astype(np.uint8)
    return cv2.cvtColor(res[:h0, :w0], cv2.COLOR_RGB2BGR), n


def run(bgr):
    """Deblurred copy of a BGR picture, same size. One photo at a time (the model uses about 1.4 GB at most)."""
    with _run_lock:
        t = time.time()
        H, W = bgr.shape[:2]
        scale = min(1.0, WORK_SIDE / float(max(H, W)))
        if scale >= 1.0:
            out, n = _deblur_tiles(bgr)
        else:
            small = cv2.resize(bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
            d, n = _deblur_tiles(small)

            def up(im):
                return cv2.resize(im, (W, H), interpolation=cv2.INTER_CUBIC).astype(np.float32)
            # The original's own fine detail (what the small copy lost) is added back on top.
            detail = bgr.astype(np.float32) - up(small)
            out = np.clip(up(d) + detail, 0, 255).astype(np.uint8)
        print(f"  [deblur] {W}x{H} at scale {scale:.2f}: {n} tiles, {time.time() - t:.1f}s")
        return out
