"""Object detection for TurtleBot3 camera feed using YOLOv8n.

Runs on the PC (not the robot). Requires: pip install ultralytics opencv-python-headless
If ultralytics is not installed, detection is gracefully disabled.

During Auto Map, detected objects are accumulated with cropped images and
estimated world positions. After mapping, these are presented to the user
for annotation (avoid / bypass).
"""

import base64
import math
import threading
import time
import uuid
from typing import Callable, Optional

try:
    import numpy as np
    import cv2
    _CV2 = True
except ImportError:
    _CV2 = False

try:
    from ultralytics import YOLO
    _YOLO = True
except ImportError:
    _YOLO = False

from config import FACE_RECHECK_INTERVAL_S
from face_recognizer import face_recognizer

AVAILABLE = _CV2 and _YOLO

OBSTACLE_CLASSES = {
    "person", "cat", "dog", "chair", "couch", "potted plant",
    "bed", "dining table", "toilet", "tv", "laptop", "backpack",
    "suitcase", "bottle", "cup", "book", "vase", "scissors",
    "teddy bear", "umbrella", "sports ball", "bicycle",
    "handbag", "bench", "refrigerator", "oven", "microwave",
    "toaster", "sink", "clock", "mouse", "keyboard",
}

CLUSTER_DIST = 0.5


class DetectedObject:
    __slots__ = ("id", "label", "confidence", "crop_b64", "x", "y", "count", "action",
                 "face_name", "face_conf", "face_checked_t")

    def __init__(self, label, confidence, crop_b64, x, y):
        self.id = uuid.uuid4().hex[:8]
        self.label = label
        self.confidence = confidence
        self.crop_b64 = crop_b64
        self.x = x
        self.y = y
        self.count = 1
        self.action = "pending"
        self.face_name = None
        self.face_conf = None
        self.face_checked_t = 0.0

    def to_dict(self):
        d = {
            "id": self.id,
            "label": self.label,
            "confidence": round(self.confidence, 2),
            "crop": self.crop_b64,
            "x": round(self.x, 2),
            "y": round(self.y, 2),
            "count": self.count,
            "action": self.action,
        }
        if self.face_name:
            d["face_name"] = self.face_name
            d["face_confidence"] = self.face_conf
        return d


class Detector:
    """Runs YOLOv8n inference on camera frames in a background thread."""

    def __init__(self):
        self.on_detections: Optional[Callable] = None
        self.get_pose: Optional[Callable] = None
        self.confidence = 0.40
        self.active = False
        self.objects: list[DetectedObject] = []
        self._model = None
        self._frame: Optional[str] = None
        self._lock = threading.Lock()
        self._obj_lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None

    def start(self) -> bool:
        if not AVAILABLE:
            print("[detector] ultralytics or opencv not installed — detection disabled")
            return False
        if self.active:
            return True
        self.active = True
        if self._model is None:
            print("[detector] Loading YOLOv8n model (first run downloads ~6 MB)...")
            self._model = YOLO("yolov8n.pt")
            print("[detector] Model loaded")
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()
        return True

    def stop(self):
        self.active = False

    def reset_objects(self):
        with self._obj_lock:
            self.objects.clear()

    def get_objects(self) -> list[dict]:
        with self._obj_lock:
            return [o.to_dict() for o in self.objects]

    def annotate(self, obj_id: str, action: str) -> bool:
        with self._obj_lock:
            for o in self.objects:
                if o.id == obj_id:
                    o.action = action
                    return True
        return False

    def get_avoid_zones(self) -> list[dict]:
        with self._obj_lock:
            return [
                {"id": o.id, "label": o.label, "x": o.x, "y": o.y}
                for o in self.objects if o.action == "avoid"
            ]

    def feed(self, b64_jpeg: str):
        with self._lock:
            self._frame = b64_jpeg

    def _estimate_position(self, bbox_cx_norm: float) -> Optional[dict]:
        if not self.get_pose:
            return None
        pose = self.get_pose()
        if not pose:
            return None
        rx, ry, theta = pose["x"], pose["y"], pose["theta"]
        cam_fov = 1.1
        angle_offset = (bbox_cx_norm - 0.5) * cam_fov
        obj_angle = theta + angle_offset
        est_dist = 1.0
        ox = rx + est_dist * math.cos(obj_angle)
        oy = ry + est_dist * math.sin(obj_angle)
        return {"x": ox, "y": oy}

    def _find_cluster(self, label: str, x: float, y: float) -> Optional[DetectedObject]:
        for o in self.objects:
            if o.label == label:
                dx = o.x - x
                dy = o.y - y
                if math.sqrt(dx * dx + dy * dy) < CLUSTER_DIST:
                    return o
        return None

    def _crop_raw(self, frame, bbox_px):
        x1, y1, x2, y2 = [int(v) for v in bbox_px]
        h, w = frame.shape[:2]
        x1, y1 = max(0, x1), max(0, y1)
        x2, y2 = min(w, x2), min(h, y2)
        crop = frame[y1:y2, x1:x2]
        return crop if crop.size else None

    def _crop_object(self, frame, bbox_px):
        crop = self._crop_raw(frame, bbox_px)
        if crop is None:
            return ""
        _, buf = cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, 75])
        return base64.b64encode(buf).decode("ascii")

    def _loop(self):
        while self.active:
            with self._lock:
                raw = self._frame
                self._frame = None
            if raw is None:
                time.sleep(0.05)
                continue
            try:
                img_bytes = base64.b64decode(raw)
                arr = np.frombuffer(img_bytes, dtype=np.uint8)
                frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if frame is None:
                    continue
                h, w = frame.shape[:2]
                results = self._model(frame, conf=self.confidence, verbose=False)
                detections = []
                for r in results:
                    for box in r.boxes:
                        x1, y1, x2, y2 = box.xyxy[0].tolist()
                        cls = int(box.cls[0])
                        conf = float(box.conf[0])
                        label = self._model.names[cls]
                        bbox_norm = [
                            round(x1 / w, 3), round(y1 / h, 3),
                            round(x2 / w, 3), round(y2 / h, 3),
                        ]
                        det_entry = {
                            "label": label,
                            "confidence": round(conf, 2),
                            "bbox": bbox_norm,
                            "obstacle": label in OBSTACLE_CLASSES,
                        }
                        bbox_cx = ((x1 + x2) / 2) / w
                        pos = self._estimate_position(bbox_cx)
                        tracked = None
                        if pos and label in OBSTACLE_CLASSES:
                            with self._obj_lock:
                                tracked = self._find_cluster(label, pos["x"], pos["y"])
                                if tracked:
                                    tracked.count += 1
                                    if conf > tracked.confidence:
                                        tracked.confidence = conf
                                        tracked.crop_b64 = self._crop_object(frame, (x1, y1, x2, y2))
                                else:
                                    crop = self._crop_object(frame, (x1, y1, x2, y2))
                                    tracked = DetectedObject(label, conf, crop, pos["x"], pos["y"])
                                    self.objects.append(tracked)

                        if label == "person" and face_recognizer.AVAILABLE:
                            now = time.monotonic()
                            due = tracked is None or (now - tracked.face_checked_t) > FACE_RECHECK_INTERVAL_S
                            if due:
                                face_crop = self._crop_raw(frame, (x1, y1, x2, y2))
                                result = face_recognizer.identify(face_crop) if face_crop is not None else None
                                if tracked is not None:
                                    tracked.face_checked_t = now
                                    tracked.face_name, tracked.face_conf = result if result else (None, None)
                                if result:
                                    det_entry["face_name"], det_entry["face_confidence"] = result
                            elif tracked.face_name:
                                det_entry["face_name"] = tracked.face_name
                                det_entry["face_confidence"] = tracked.face_conf

                        detections.append(det_entry)
                if self.on_detections:
                    self.on_detections(detections)
            except Exception as e:
                print(f"[detector] Error: {e}")
            time.sleep(0.18)


detector = Detector()
