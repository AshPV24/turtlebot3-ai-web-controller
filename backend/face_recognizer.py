"""Face recognition using InsightFace (buffalo_l).

Runs on the PC (same process as detector.py). Enroll known people from
uploaded photos via /api/faces/enroll, then match faces cropped from YOLO
"person" detections against the enrolled roster.

Gracefully disables itself if insightface/onnxruntime aren't installed:
    pip install insightface onnxruntime
"""

import base64
import json
import threading
from pathlib import Path
from typing import Optional

try:
    import numpy as np
    import cv2
    from insightface.app import FaceAnalysis
    _AVAILABLE = True
except ImportError:
    _AVAILABLE = False

from config import FACE_MATCH_THRESHOLD

AVAILABLE = _AVAILABLE

_DATA_DIR = Path(__file__).parent / "known_faces"
_EMB_FILE = _DATA_DIR / "embeddings.json"


class FaceRecognizer:
    """Enrolls and matches faces. Embeddings + thumbnails persist to disk
    as JSON so the roster survives a backend restart."""

    def __init__(self):
        self._app = None
        self._known: dict = {}   # name -> {"embedding": list[float], "thumb": base64 str}
        self._lock = threading.Lock()
        self._loaded = False

    def _ensure_loaded(self):
        if self._loaded or not AVAILABLE:
            return
        self._loaded = True
        _DATA_DIR.mkdir(exist_ok=True)
        print("[face_recognizer] Loading InsightFace buffalo_l model (first run downloads it)...")
        self._app = FaceAnalysis(name="buffalo_l", providers=["CPUExecutionProvider"])
        self._app.prepare(ctx_id=0, det_size=(320, 320))
        print("[face_recognizer] Model loaded")
        if _EMB_FILE.exists():
            try:
                with open(_EMB_FILE) as f:
                    self._known = json.load(f)
            except (json.JSONDecodeError, OSError):
                self._known = {}

    def _save(self):
        _DATA_DIR.mkdir(exist_ok=True)
        with open(_EMB_FILE, "w") as f:
            json.dump(self._known, f)

    def _largest_face(self, faces):
        return max(faces, key=lambda f: (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]))

    def enroll(self, name: str, image_bytes: bytes) -> dict:
        """Detect the largest face in `image_bytes` and enroll/average it
        into the roster under `name`."""
        if not AVAILABLE:
            return {"status": "error", "message": "insightface not installed"}
        self._ensure_loaded()
        arr = np.frombuffer(image_bytes, dtype=np.uint8)
        frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if frame is None:
            return {"status": "error", "message": "Could not decode image"}
        faces = self._app.get(frame)
        if not faces:
            return {"status": "error", "message": "No face found in image"}

        face = self._largest_face(faces)
        emb = face.normed_embedding.tolist()

        x1, y1, x2, y2 = [int(v) for v in face.bbox]
        h, w = frame.shape[:2]
        x1, y1 = max(0, x1), max(0, y1)
        x2, y2 = min(w, x2), min(h, y2)
        crop = frame[y1:y2, x1:x2]
        thumb_b64 = ""
        if crop.size:
            _, buf = cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, 80])
            thumb_b64 = base64.b64encode(buf).decode("ascii")

        with self._lock:
            existing = self._known.get(name)
            if existing:
                merged = [(a + b) / 2 for a, b in zip(existing["embedding"], emb)]
                norm = sum(v * v for v in merged) ** 0.5
                merged = [v / norm for v in merged] if norm else merged
                self._known[name] = {"embedding": merged, "thumb": thumb_b64 or existing["thumb"]}
            else:
                self._known[name] = {"embedding": emb, "thumb": thumb_b64}
            self._save()
        return {"status": "ok", "name": name}

    def list_known(self) -> list:
        with self._lock:
            return [{"name": n, "thumb": v.get("thumb", "")} for n, v in sorted(self._known.items())]

    def delete(self, name: str) -> bool:
        with self._lock:
            if name in self._known:
                del self._known[name]
                self._save()
                return True
        return False

    def identify(self, frame_bgr) -> Optional[tuple]:
        """Identify the largest face in a BGR image crop.

        Returns (name, confidence) if it matches a known person above
        FACE_MATCH_THRESHOLD, otherwise None.
        """
        if not AVAILABLE or frame_bgr is None:
            return None
        self._ensure_loaded()
        with self._lock:
            if not self._known:
                return None
        faces = self._app.get(frame_bgr)
        if not faces:
            return None
        face = self._largest_face(faces)
        emb = face.normed_embedding

        best_name, best_score = None, -1.0
        with self._lock:
            for name, entry in self._known.items():
                score = float(np.dot(emb, entry["embedding"]))
                if score > best_score:
                    best_name, best_score = name, score

        if best_name and best_score >= FACE_MATCH_THRESHOLD:
            return best_name, round(best_score, 2)
        return None


face_recognizer = FaceRecognizer()
