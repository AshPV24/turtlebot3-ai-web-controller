"""TurtleBot3 Waffle Pi Web App - FastAPI Backend."""

import asyncio
import json
import math
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, validator

from config import (
    APP_HOST,
    APP_PORT,
    ROBOT_LINEAR_STEP,
    ROBOT_ANGULAR_STEP,
    ROBOT_MAX_LINEAR_VEL,
    ROBOT_MAX_ANGULAR_VEL,
    TRAY_SPEED,
    TRAY_OPEN_DURATION_S,
    TRAY_CLOSE_DURATION_S,
)
from ros_bridge import ros_bridge
from explorer import Explorer
from detector import detector, AVAILABLE as DETECTION_AVAILABLE
from simulator import simulator
from face_recognizer import face_recognizer, AVAILABLE as FACE_AVAILABLE
from voice_assistant import voice_session

# Store the running event loop so roslibpy callbacks (background thread)
# can safely schedule coroutines onto the uvicorn event loop.
_event_loop: Optional[asyncio.AbstractEventLoop] = None


@asynccontextmanager
async def lifespan(app):
    global _event_loop
    _event_loop = asyncio.get_running_loop()
    yield


app = FastAPI(title="TurtleBot3 Controller", version="1.0.0", lifespan=lifespan)

# CORS for local development
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Serve frontend static files
FRONTEND_DIR = Path(__file__).parent.parent / "frontend"
app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")

# ── State ────────────────────────────────────────────────────────────

# Store restricted zones, waypoints, and saved routes in memory
restricted_zones = []
saved_waypoints = []
saved_routes = []
current_linear_vel = 0.0
current_angular_vel = 0.0


# ── Models ───────────────────────────────────────────────────────────

class ConnectionRequest(BaseModel):
    host: str = "localhost"
    port: int = 9090


class VelocityCommand(BaseModel):
    linear_x: float = 0.0
    angular_z: float = 0.0


class NavigationGoal(BaseModel):
    x: float
    y: float
    theta: float = 0.0


class Waypoint(BaseModel):
    x: float
    y: float
    theta: float = 0.0


class RestrictedZone(BaseModel):
    id: str
    x: float
    y: float
    width: float
    height: float
    name: str = "Restricted Zone"


class SavedRoute(BaseModel):
    id: str
    name: str
    waypoints: list[Waypoint]


class PatrolRequest(BaseModel):
    waypoints: list[Waypoint]
    loops: int = 0  # 0 = infinite


class SavedPath(BaseModel):
    name: str
    waypoints: list[Waypoint]

    @validator("name")
    def name_not_empty(cls, v):
        if not v.strip():
            raise ValueError("name must not be empty")
        return v

    @validator("waypoints")
    def at_least_one_waypoint(cls, v):
        if not v:
            raise ValueError("waypoints must not be empty")
        return v


class ExploreRequest(BaseModel):
    strategy: str = "nearest"  # nearest, largest, weighted


# ── Patrol State ─────────────────────────────────────────────────────

patrol_active = False
patrol_task: Optional[asyncio.Task] = None

# ── Exploration State ───────────────────────────────────────────

explore_active = False
explore_task: Optional[asyncio.Task] = None
explorer_instance: Optional[Explorer] = None
_latest_map_msg: Optional[dict] = None
_latest_robot_pose: Optional[dict] = None


# ── REST Endpoints ───────────────────────────────────────────────────

@app.get("/")
async def root():
    """Serve the main frontend page."""
    return FileResponse(str(FRONTEND_DIR / "index.html"))


@app.post("/api/connect")
async def connect_robot(req: ConnectionRequest):
    """Connect to the TurtleBot via rosbridge."""
    if ros_bridge.is_connected:
        return {"status": "already_connected", "message": "Already connected to robot"}

    success = ros_bridge.connect(host=req.host, port=req.port)
    if success:
        return {"status": "connected", "message": f"Connected to {req.host}:{req.port}"}
    return {"status": "error", "message": f"Failed to connect to {req.host}:{req.port}"}


@app.post("/api/disconnect")
async def disconnect_robot():
    """Disconnect from the TurtleBot."""
    ros_bridge.disconnect()
    return {"status": "disconnected", "message": "Disconnected from robot"}


@app.get("/api/status")
async def robot_status():
    """Get robot connection status."""
    return {
        "connected": ros_bridge.is_connected or simulator.active,
        "sim": simulator.active,
        "linear_vel": current_linear_vel,
        "angular_vel": current_angular_vel,
    }


# ── Teleop ───────────────────────────────────────────────────────────

@app.post("/api/teleop/move")
async def teleop_move(cmd: VelocityCommand):
    """Send velocity command for manual control."""
    global current_linear_vel, current_angular_vel
    current_linear_vel = cmd.linear_x
    current_angular_vel = cmd.angular_z
    success = ros_bridge.send_velocity(cmd.linear_x, cmd.angular_z)
    return {"status": "ok" if success else "error"}


@app.post("/api/teleop/stop")
async def teleop_stop():
    """Emergency stop."""
    global current_linear_vel, current_angular_vel
    current_linear_vel = 0.0
    current_angular_vel = 0.0
    success = ros_bridge.stop()
    return {"status": "ok" if success else "error"}


@app.post("/api/teleop/{direction}")
async def teleop_direction(direction: str):
    """Move in a specific direction: forward, backward, left, right, stop."""
    global current_linear_vel, current_angular_vel

    commands = {
        "forward":  (ROBOT_LINEAR_STEP, 0.0),
        "backward": (-ROBOT_LINEAR_STEP, 0.0),
        "left":     (0.0, ROBOT_ANGULAR_STEP),
        "right":    (0.0, -ROBOT_ANGULAR_STEP),
        "stop":     (0.0, 0.0),
    }

    if direction not in commands:
        return {"status": "error", "message": f"Unknown direction: {direction}"}

    linear, angular = commands[direction]

    # Accumulate velocity for smooth control
    if direction in ("forward", "backward"):
        current_linear_vel = max(
            -ROBOT_MAX_LINEAR_VEL,
            min(ROBOT_MAX_LINEAR_VEL, current_linear_vel + linear)
        )
    elif direction in ("left", "right"):
        current_angular_vel = max(
            -ROBOT_MAX_ANGULAR_VEL,
            min(ROBOT_MAX_ANGULAR_VEL, current_angular_vel + angular)
        )
    else:
        current_linear_vel = 0.0
        current_angular_vel = 0.0

    success = ros_bridge.send_velocity(current_linear_vel, current_angular_vel)
    return {
        "status": "ok" if success else "error",
        "linear_vel": current_linear_vel,
        "angular_vel": current_angular_vel,
    }


# ── Servo ────────────────────────────────────────────────────────────

class ServoCommand(BaseModel):
    value: float = 0.0  # 1.0=forward, 0.0=stop, -1.0=reverse


@app.post("/api/servo/cmd")
async def servo_cmd(cmd: ServoCommand):
    """Send a servo command to the robot's GPIO servo on /servo_cmd topic."""
    success = ros_bridge.send_servo_cmd(cmd.value)
    return {"status": "ok" if success else "error", "value": cmd.value}


class Servo2Command(BaseModel):
    value: float = 0.0  # 1.0=one extreme, 0.0=centre, -1.0=other extreme


@app.post("/api/servo2/cmd")
async def servo2_cmd(cmd: Servo2Command):
    """Send a command to the ESP32-bridged head servo on /servo2_cmd topic."""
    success = ros_bridge.send_servo2_cmd(cmd.value)
    return {"status": "ok" if success else "error", "value": cmd.value}


# ── Tray (timed open/close on the same continuous-rotation motor) ────

_tray_busy = False
_tray_state = "closed"  # closed | open | opening | closing


async def _run_tray(direction: str, duration: float) -> dict:
    global _tray_busy, _tray_state
    if _tray_busy:
        return {"status": "error", "message": "Tray already moving"}
    if not ros_bridge.is_connected:
        return {"status": "error", "message": "Robot not connected"}
    _tray_busy = True
    _tray_state = "opening" if direction == "open" else "closing"
    _broadcast_ws({"type": "tray_status", "data": {"state": _tray_state}})
    try:
        speed = TRAY_SPEED if direction == "open" else -TRAY_SPEED
        if not ros_bridge.send_servo_cmd(speed):
            _tray_state = "closed" if direction == "open" else "open"
            return {"status": "error", "message": "Failed to send servo command"}
        await asyncio.sleep(duration)
        ros_bridge.send_servo_cmd(0.0)
        _tray_state = "open" if direction == "open" else "closed"
        _broadcast_ws({"type": "tray_status", "data": {"state": _tray_state}})
        return {"status": "ok", "state": _tray_state}
    finally:
        _tray_busy = False


@app.post("/api/tray/open")
async def tray_open():
    """Run the tray motor forward for TRAY_OPEN_DURATION_S, then stop."""
    return await _run_tray("open", TRAY_OPEN_DURATION_S)


@app.post("/api/tray/close")
async def tray_close():
    """Run the tray motor in reverse for TRAY_CLOSE_DURATION_S, then stop."""
    return await _run_tray("close", TRAY_CLOSE_DURATION_S)


@app.get("/api/tray/status")
async def tray_status():
    return {"state": _tray_state, "busy": _tray_busy}


# ── Face Recognition ─────────────────────────────────────────────────

@app.post("/api/faces/enroll")
async def enroll_face(name: str = Form(...), files: list[UploadFile] = File(...)):
    """Enroll one or more photos of a person for later face-ID matching."""
    if not FACE_AVAILABLE:
        return {"status": "error", "message": "Install: pip install insightface onnxruntime"}
    name = name.strip()
    if not name:
        return {"status": "error", "message": "Name is required"}
    results = []
    for f in files:
        content = await f.read()
        results.append(face_recognizer.enroll(name, content))
    ok_count = sum(1 for r in results if r["status"] == "ok")
    return {
        "status": "ok" if ok_count > 0 else "error",
        "message": f"Enrolled {ok_count}/{len(results)} image(s) for {name}"
                   if ok_count else (results[0]["message"] if results else "No files"),
        "faces": face_recognizer.list_known(),
    }


@app.get("/api/faces/list")
async def list_faces():
    return {"available": FACE_AVAILABLE, "faces": face_recognizer.list_known()}


@app.delete("/api/faces/{name}")
async def delete_face(name: str):
    ok = face_recognizer.delete(name)
    return {"status": "ok" if ok else "error", "faces": face_recognizer.list_known()}


# ── Voice Assistant ──────────────────────────────────────────────────

def _voice_status_broadcast(status: str):
    _broadcast_ws({"type": "voice_status", "data": {"status": status}})


def _voice_transcript_broadcast(text: str):
    _broadcast_ws({"type": "voice_transcript", "data": {"text": text}})


def _voice_reply_broadcast(text: str):
    _broadcast_ws({"type": "voice_reply", "data": {"text": text}})


voice_session.on_status = _voice_status_broadcast
voice_session.on_transcript = _voice_transcript_broadcast
voice_session.on_reply = _voice_reply_broadcast


@app.post("/api/voice/listen/start")
async def voice_listen_start():
    """Begin buffering mic audio streamed from the robot over /audio_capture."""
    if not ros_bridge.is_connected:
        return {"status": "error", "message": "Robot not connected"}
    voice_session.start_listening()
    return {"status": "ok"}


@app.post("/api/voice/listen/stop")
async def voice_listen_stop():
    """Stop buffering and run STT -> LLM -> ElevenLabs TTS -> robot speaker."""
    if not ros_bridge.is_connected:
        return {"status": "error", "message": "Robot not connected"}
    return await voice_session.stop_listening_and_respond(ros_bridge.publish_audio_data)


@app.get("/api/voice/status")
async def voice_status():
    return voice_session.status()


# ── Mapping ──────────────────────────────────────────────────────────

@app.post("/api/mapping/start")
async def start_mapping():
    """Subscribe to map + odom + scan and stream to all WebSocket clients."""
    if ros_bridge.is_connected:
        _setup_ros_subscriptions()
    return {"status": "ok", "connected": ros_bridge.is_connected}


@app.post("/api/mapping/stop")
async def stop_mapping():
    """Unsubscribe from map topic."""
    ros_bridge.unsubscribe("map")
    return {"status": "ok"}


@app.post("/api/mapping/save")
async def save_map_endpoint():
    """Save the current SLAM map via slam_toolbox service.

    Strategy:
    1. Try /slam_toolbox/serialize_map (SerializePoseGraph) — has 'filename' field.
    2. Fallback: /slam_toolbox/save_map (SaveMap) — empty request (no fields).
    3. If both fail, return a helpful error.
    """
    # Primary: serialize_map accepts a filename field
    result = ros_bridge.call_service(
        "/slam_toolbox/serialize_map",
        "slam_toolbox/srv/SerializePoseGraph",
        {"filename": "/home/ubuntu/map"},
    )
    if result is not None:
        return {"status": "ok", "message": "Map serialized to /home/ubuntu/map"}

    # Fallback: save_map has no request fields in many slam_toolbox versions
    result2 = ros_bridge.call_service(
        "/slam_toolbox/save_map",
        "slam_toolbox/srv/SaveMap",
        {},
    )
    if result2 is not None:
        return {"status": "ok", "message": "Map saved via slam_toolbox save_map"}

    return {
        "status": "error",
        "message": (
            "Save failed — could not call serialize_map or save_map. "
            "Ensure SLAM Toolbox is running. On the robot run: "
            "ros2 launch ~/turtlebot3_app/slam_tuned.launch.py"
        ),
    }


# ── Relocalization ───────────────────────────────────────────────────

@app.post("/api/mapping/load")
async def load_saved_map(payload: dict | None = None):
    """Load a previously saved slam_toolbox map and switch to localization mode.

    Body (all optional):
      filename: str (default "/home/ubuntu/map" — no extension; expects
                map.posegraph + map.data next to it)
      match_type: 0/1/2 (default 2 = LOCALIZE_AT_POSE)
      x, y, theta: initial pose hint in metres / radians (default 0,0,0)

    Returns the simulator's localization status if sim mode is active.
    """
    body = payload or {}
    filename    = body.get("filename", "/home/ubuntu/map")
    match_type  = int(body.get("match_type", 2))
    x           = float(body.get("x", 0.0))
    y           = float(body.get("y", 0.0))
    theta       = float(body.get("theta", 0.0))

    # ── Simulator path ────────────────────────────────────────────────
    if simulator.active or simulator.has_saved_map():
        ok = simulator.load_saved_map(x_hint=x, y_hint=y, theta_hint=theta)
        return {
            "status": "ok" if ok else "error",
            "mode": "simulation",
            "message": (
                "Loaded simulated map and switched to localization mode."
                if ok else
                "No saved simulated map available — run Auto Map first."
            ),
        }

    # ── Real robot path ───────────────────────────────────────────────
    result = ros_bridge.deserialize_map(
        filename=filename,
        match_type=match_type,
        initial_x=x, initial_y=y, initial_theta=theta,
    )
    if result is not None:
        return {
            "status": "ok",
            "mode": "robot",
            "message": (
                f"Loaded {filename} in localization mode "
                f"({['START_AT_FIRST_NODE','START_AT_GIVEN_POSE','LOCALIZE_AT_POSE'][match_type]})."
            ),
        }
    return {
        "status": "error",
        "message": (
            "Could not call /slam_toolbox/deserialize_map. "
            "Ensure SLAM Toolbox is running in localization-capable mode."
        ),
    }


@app.post("/api/mapping/relocalize")
async def relocalize(payload: dict | None = None):
    """Publish a pose estimate hint (the equivalent of RViz's 2D Pose Estimate).

    Body: { "x": float, "y": float, "theta": float (rad), "covariance": float (optional) }
    """
    body = payload or {}
    x     = float(body.get("x", 0.0))
    y     = float(body.get("y", 0.0))
    theta = float(body.get("theta", 0.0))
    cov   = float(body.get("covariance", 0.25))

    # Simulator path
    if simulator.active or simulator.has_saved_map():
        ok = simulator.set_pose_estimate(x, y, theta)
        return {
            "status": "ok" if ok else "error",
            "mode": "simulation",
            "pose": {"x": x, "y": y, "theta": theta},
        }

    # Real robot
    ok = ros_bridge.publish_initial_pose(x, y, theta, covariance=cov)
    return {
        "status": "ok" if ok else "error",
        "mode": "robot",
        "pose": {"x": x, "y": y, "theta": theta},
        "message": ("Pose estimate published to /initialpose."
                    if ok else "Failed to publish initial pose."),
    }


@app.post("/api/mapping/auto_relocalize")
async def auto_relocalize(payload: dict | None = None):
    """Trigger an in-place rotation so the localizer can gather scans and
    converge on the robot's true pose. The rotation duration and speed are
    configurable via the body.

    Body (all optional):
      duration_s: float (default 6.0)
      angular_vel: float (default 0.6 rad/s)
    """
    body = payload or {}
    duration = float(body.get("duration_s", 6.0))
    omega    = float(body.get("angular_vel", 0.6))

    # Simulator path: just nudge convergence
    if simulator.active:
        simulator.auto_relocalize()
        return {"status": "ok", "mode": "simulation",
                "message": "Simulator auto-relocalized."}

    if not ros_bridge.is_connected:
        return {"status": "error", "message": "Robot not connected."}

    async def _spin():
        start = time.monotonic()
        while time.monotonic() - start < duration:
            ros_bridge.send_velocity(0.0, omega)
            await asyncio.sleep(0.1)
        ros_bridge.send_velocity(0.0, 0.0)

    asyncio.create_task(_spin())
    return {
        "status": "ok",
        "mode": "robot",
        "message": f"Spinning {omega:.2f} rad/s for {duration:.1f}s "
                   f"to let the localizer converge.",
    }


# ── Camera ──────────────────────────────────────────────────────────

_last_camera_t = 0.0
_CAMERA_MIN_DT = 0.033  # ~30 FPS max


def _camera_broadcast(msg: dict):
    global _last_camera_t
    now = time.monotonic()
    if now - _last_camera_t < _CAMERA_MIN_DT:
        return
    _last_camera_t = now
    frame_data = msg.get("data", "")
    if not frame_data:
        return
    if detector.active:
        detector.feed(frame_data)
    _broadcast_ws({"type": "camera", "data": {
        "format": msg.get("format", "jpeg"),
        "data": frame_data,
    }})


def _detection_broadcast(detections: list):
    _broadcast_ws({"type": "detections", "data": detections})


@app.post("/api/camera/start")
async def start_camera():
    if ros_bridge.is_connected:
        ros_bridge.subscribe_camera(_camera_broadcast)
    # In simulation mode, camera frames are pushed by the simulator directly
    connected = ros_bridge.is_connected or simulator.active
    return {"status": "ok", "connected": connected}


@app.post("/api/camera/stop")
async def stop_camera():
    ros_bridge.unsubscribe_camera()
    detector.stop()
    return {"status": "ok"}


# ── Object Detection ───────────────────────────────────────────

@app.post("/api/detect/start")
async def start_detection():
    if not DETECTION_AVAILABLE:
        return {
            "status": "unavailable",
            "message": "Install detection packages: pip install ultralytics opencv-python-headless",
        }
    detector.on_detections = _detection_broadcast
    detector.get_pose = lambda: _latest_robot_pose
    ok = detector.start()
    return {"status": "ok" if ok else "error"}


@app.post("/api/detect/stop")
async def stop_detection():
    detector.stop()
    return {"status": "ok"}


@app.get("/api/detect/status")
async def detect_status():
    return {"available": DETECTION_AVAILABLE, "active": detector.active}


# ── Auto Map (one-click mapping + explore + detection) ─────────

@app.post("/api/automap/start")
async def start_automap(req: ExploreRequest):
    """Start mapping, camera, detection, and exploration in one call."""
    global explore_active, explore_task, explorer_instance

    if explore_active:
        return {"status": "error", "message": "Already running"}
    if not ros_bridge.is_connected:
        return {"status": "error", "message": "Robot not connected"}

    _setup_ros_subscriptions()

    # Start camera + detection if available
    ros_bridge.subscribe_camera(_camera_broadcast)
    if DETECTION_AVAILABLE:
        detector.on_detections = _detection_broadcast
        detector.get_pose = lambda: _latest_robot_pose
        detector.reset_objects()
        detector.start()

    # Wait for map and pose data
    explore_active = True
    for _ in range(20):
        if _latest_map_msg and _latest_robot_pose:
            break
        await asyncio.sleep(0.5)

    if not _latest_map_msg:
        explore_active = False
        return {"status": "error", "message": "No map data. Ensure SLAM is running on the robot."}
    if not _latest_robot_pose:
        explore_active = False
        return {"status": "error", "message": "No robot pose. Ensure bringup is running."}

    explorer_instance = Explorer(
        send_nav_goal=ros_bridge.send_nav_goal,
        cancel_nav=ros_bridge.cancel_navigation,
        broadcast=_broadcast_ws,
        get_map=lambda: _latest_map_msg,
        get_pose=lambda: _latest_robot_pose,
        strategy=req.strategy,
    )
    explore_task = asyncio.create_task(_run_explore())
    return {"status": "ok", "message": "Auto Map started", "detection": DETECTION_AVAILABLE}


@app.post("/api/automap/stop")
async def stop_automap():
    """Stop everything: exploration, camera, detection."""
    global explore_active, explore_task, explorer_instance
    if explorer_instance:
        explorer_instance.stop()
    explore_active = False
    if explore_task:
        explore_task.cancel()
        explore_task = None
    ros_bridge.cancel_navigation()
    detector.stop()
    ros_bridge.unsubscribe_camera()
    return {"status": "ok"}


# ── Simulation Demo ────────────────────────────────────────────

_sim_task: Optional[asyncio.Task] = None


@app.post("/api/sim/start")
async def start_simulation():
    """Start a simulation demo (no robot required)."""
    global _sim_task, _latest_robot_pose, _latest_map_msg
    if simulator.active:
        return {"status": "error", "message": "Simulation already running"}

    # Wire the simulator broadcast to our WebSocket broadcast
    simulator.broadcast = _broadcast_ws
    simulator.start()

    # Run simulation in background task
    async def _run_sim():
        global _latest_robot_pose, _latest_map_msg
        try:
            await simulator.run()
        finally:
            simulator.active = False

    _sim_task = asyncio.create_task(_run_sim())
    return {"status": "ok", "message": "Simulation started", "detection": True}


@app.post("/api/sim/stop")
async def stop_simulation():
    """Stop the simulation."""
    global _sim_task
    simulator.stop()
    if _sim_task:
        _sim_task.cancel()
        _sim_task = None
    return {"status": "ok"}


@app.get("/api/sim/objects")
async def get_sim_objects():
    """Get simulated detected objects for annotation."""
    return {"objects": simulator.get_objects()}


# ── Object Annotation ──────────────────────────────────────────

@app.get("/api/detect/objects")
async def get_detected_objects():
    """Get all accumulated detected objects for annotation."""
    # Return simulation objects if sim was running, otherwise real detections
    sim_objs = simulator.get_objects()
    if sim_objs:
        return {"objects": sim_objs}
    return {"objects": detector.get_objects()}


class AnnotateRequest(BaseModel):
    id: str
    action: str  # "avoid" | "bypass" | "ignore"


@app.post("/api/detect/annotate")
async def annotate_object(req: AnnotateRequest):
    """Set an object's action: avoid, bypass, or ignore."""
    global restricted_zones
    ok = detector.annotate(req.id, req.action)
    if not ok:
        return {"status": "error", "message": "Object not found"}
    if req.action == "avoid":
        zones = detector.get_avoid_zones()
        for z in zones:
            if z["id"] == req.id:
                zone = RestrictedZone(
                    id=f"det-{z['id']}",
                    x=z["x"], y=z["y"],
                    width=0.4, height=0.4,
                    name=f"Avoid: {z['label']}",
                )
                if not any(rz["id"] == zone.id for rz in restricted_zones):
                    restricted_zones.append(zone.model_dump())
    elif req.action in ("bypass", "ignore"):
        rid = f"det-{req.id}"
        restricted_zones = [rz for rz in restricted_zones if rz["id"] != rid]
    return {"status": "ok", "zones": restricted_zones}


@app.post("/api/detect/annotate_all")
async def annotate_all(annotations: list[AnnotateRequest]):
    """Batch annotate all objects at once."""
    global restricted_zones
    for ann in annotations:
        detector.annotate(ann.id, ann.action)
    restricted_zones = [rz for rz in restricted_zones if not rz["id"].startswith("det-")]
    for z in detector.get_avoid_zones():
        zone = RestrictedZone(
            id=f"det-{z['id']}",
            x=z["x"], y=z["y"],
            width=0.4, height=0.4,
            name=f"Avoid: {z['label']}",
        )
        restricted_zones.append(zone.model_dump())
    return {"status": "ok", "zones": restricted_zones}


@app.post("/api/mapping/subscribe_scan")
async def subscribe_scan():
    """Subscribe to laser scan for LiDAR visualizer."""
    if ros_bridge.is_connected:
        _setup_ros_subscriptions()
    return {"status": "ok", "connected": ros_bridge.is_connected}


@app.post("/api/mapping/unsubscribe_scan")
async def unsubscribe_scan():
    """Unsubscribe from laser scan (stop LiDAR feed)."""
    ros_bridge.unsubscribe("scan")
    return {"status": "ok"}


# ── Navigation ───────────────────────────────────────────────────────

@app.post("/api/nav/goal")
async def send_nav_goal(goal: NavigationGoal):
    """Send a single navigation goal to Nav2."""
    success = ros_bridge.send_nav_goal(goal.x, goal.y, goal.theta)
    return {"status": "ok" if success else "error"}


@app.post("/api/nav/waypoints")
async def send_waypoints(waypoints: list[Waypoint]):
    """Send a sequence of waypoints for the robot to follow."""
    wp_list = [{"x": w.x, "y": w.y, "theta": w.theta} for w in waypoints]
    success = ros_bridge.send_waypoints(wp_list)
    return {"status": "ok" if success else "error"}


@app.post("/api/nav/cancel")
async def cancel_navigation():
    """Cancel current navigation."""
    success = ros_bridge.cancel_navigation()
    return {"status": "ok" if success else "error"}


# ── Restricted Zones ─────────────────────────────────────────────────

@app.get("/api/zones")
async def get_zones():
    """Get all restricted zones."""
    return {"zones": restricted_zones}


@app.post("/api/zones")
async def add_zone(zone: RestrictedZone):
    """Add a restricted zone."""
    restricted_zones.append(zone.model_dump())
    # Publish to costmap
    ros_bridge.publish_costmap_update(restricted_zones)
    return {"status": "ok", "zones": restricted_zones}


@app.delete("/api/zones/{zone_id}")
async def delete_zone(zone_id: str):
    """Remove a restricted zone."""
    global restricted_zones
    restricted_zones = [z for z in restricted_zones if z["id"] != zone_id]
    ros_bridge.publish_costmap_update(restricted_zones)
    return {"status": "ok", "zones": restricted_zones}


@app.delete("/api/zones")
async def clear_zones():
    """Clear all restricted zones."""
    global restricted_zones
    restricted_zones = []
    ros_bridge.publish_costmap_update(restricted_zones)
    return {"status": "ok", "zones": []}


# ── Saved Paths ──────────────────────────────────────────────────────

@app.get("/api/paths")
async def get_saved_paths():
    """Get saved waypoint paths."""
    return {"paths": saved_waypoints}


@app.post("/api/paths")
async def save_path(path: SavedPath):
    """Save a waypoint path."""
    saved_waypoints.append(path.model_dump())
    return {"status": "ok", "paths": saved_waypoints}


@app.delete("/api/paths")
async def clear_paths():
    """Clear all saved paths."""
    global saved_waypoints
    saved_waypoints = []
    return {"status": "ok", "paths": []}


# ── Saved Routes ─────────────────────────────────────────────────────

@app.get("/api/routes")
async def get_routes():
    """Get all saved routes."""
    return {"routes": saved_routes}


@app.post("/api/routes")
async def save_route(route: SavedRoute):
    """Save a named route (multi-waypoint path)."""
    # Replace if same id exists
    global saved_routes
    saved_routes = [r for r in saved_routes if r["id"] != route.id]
    saved_routes.append(route.model_dump())
    return {"status": "ok", "routes": saved_routes}


@app.delete("/api/routes/{route_id}")
async def delete_route(route_id: str):
    """Delete a saved route."""
    global saved_routes
    saved_routes = [r for r in saved_routes if r["id"] != route_id]
    return {"status": "ok", "routes": saved_routes}


@app.post("/api/routes/{route_id}/run")
async def run_route(route_id: str):
    """Execute a saved route."""
    route = next((r for r in saved_routes if r["id"] == route_id), None)
    if not route:
        return {"status": "error", "message": "Route not found"}
    wp_list = [{"x": w["x"], "y": w["y"], "theta": w.get("theta", 0.0)} for w in route["waypoints"]]
    success = ros_bridge.send_waypoints(wp_list)
    return {"status": "ok" if success else "error"}


# ── Patrol Mode ──────────────────────────────────────────────────────

@app.post("/api/patrol/start")
async def start_patrol(req: PatrolRequest):
    """Start patrol mode: loop through waypoints repeatedly."""
    global patrol_active, patrol_task

    if patrol_active:
        return {"status": "error", "message": "Patrol already active"}

    patrol_active = True
    wp_list = [{"x": w.x, "y": w.y, "theta": w.theta} for w in req.waypoints]

    async def patrol_loop():
        global patrol_active
        loops_done = 0
        try:
            while patrol_active:
                if req.loops > 0 and loops_done >= req.loops:
                    break
                ros_bridge.cancel_navigation()
                ros_bridge.send_waypoints(wp_list)
                # Wait for the robot to (approximately) finish the route.
                # Nav2 FollowWaypoints has no synchronous feedback via roslibpy,
                # so we estimate time based on waypoint count. In production, listen
                # to the action result topic for completion.
                wait_secs = max(10, len(wp_list) * 15)
                for _ in range(wait_secs):
                    if not patrol_active:
                        break
                    await asyncio.sleep(1)
                loops_done += 1
                # Broadcast progress
                _broadcast_ws({
                    "type": "patrol_status",
                    "data": {"loop": loops_done, "total": req.loops, "active": patrol_active},
                })
        finally:
            patrol_active = False
            _broadcast_ws({
                "type": "patrol_status",
                "data": {"loop": loops_done, "total": req.loops, "active": False},
            })

    patrol_task = asyncio.create_task(patrol_loop())
    return {"status": "ok", "message": "Patrol started"}


@app.post("/api/patrol/stop")
async def stop_patrol():
    """Stop patrol mode."""
    global patrol_active, patrol_task
    patrol_active = False
    if patrol_task:
        patrol_task.cancel()
        patrol_task = None
    ros_bridge.cancel_navigation()
    return {"status": "ok", "message": "Patrol stopped"}


@app.get("/api/patrol/status")
async def patrol_status():
    """Get patrol mode status."""
    return {"active": patrol_active}


# ── Autonomous Exploration ──────────────────────────────────────

@app.post("/api/explore/start")
async def start_explore(req: ExploreRequest):
    """Start frontier-based autonomous exploration."""
    global explore_active, explore_task, explorer_instance

    if explore_active:
        return {"status": "error", "message": "Exploration already running"}
    if patrol_active:
        return {"status": "error", "message": "Stop patrol first"}
    if not ros_bridge.is_connected:
        return {"status": "error", "message": "Robot not connected"}

    _setup_ros_subscriptions()

    # Wait for map and pose data before starting explorer (up to 10 seconds)
    explore_active = True
    for _ in range(20):
        if _latest_map_msg and _latest_robot_pose:
            break
        await asyncio.sleep(0.5)

    if not _latest_map_msg:
        explore_active = False
        return {"status": "error", "message": "No map data available. Start mapping first."}
    if not _latest_robot_pose:
        explore_active = False
        return {"status": "error", "message": "No robot pose data. Ensure odometry is running."}

    explorer_instance = Explorer(
        send_nav_goal=ros_bridge.send_nav_goal,
        cancel_nav=ros_bridge.cancel_navigation,
        broadcast=_broadcast_ws,
        get_map=lambda: _latest_map_msg,
        get_pose=lambda: _latest_robot_pose,
        strategy=req.strategy,
    )
    explore_task = asyncio.create_task(_run_explore())
    return {"status": "ok", "message": "Exploration started"}


async def _run_explore():
    global explore_active
    try:
        if explorer_instance:
            await explorer_instance.run()
    finally:
        explore_active = False


@app.post("/api/explore/stop")
async def stop_explore():
    """Stop autonomous exploration."""
    global explore_active, explore_task, explorer_instance
    if explorer_instance:
        explorer_instance.stop()
    explore_active = False
    if explore_task:
        explore_task.cancel()
        explore_task = None
    ros_bridge.cancel_navigation()
    return {"status": "ok", "message": "Exploration stopped"}


@app.get("/api/explore/status")
async def explore_status():
    """Get current exploration status."""
    if explorer_instance and explore_active:
        return {
            "active": True,
            "state": explorer_instance.state.value,
            "explored": explorer_instance.explored_count,
            "failed": explorer_instance.failed_count,
            "frontiers": len(explorer_instance.frontiers),
        }
    return {"active": False, "state": "idle"}


# ── Test endpoints ───────────────────────────────────────────────────

import glob as _test_glob
import subprocess as _test_sp


@app.get("/api/test/lidar")
async def test_lidar():
    """Check if /scan topic is active via ros_bridge."""
    if not ros_bridge.is_connected:
        return {"active": False, "hz": None, "message": "Not connected to ROS bridge"}
    try:
        topics = ros_bridge.get_topic_list() if hasattr(ros_bridge, "get_topic_list") else []
        active = "/scan" in topics
        return {
            "active": active,
            "hz": None,
            "message": "/scan topic found" if active else "/scan topic not found",
        }
    except Exception as e:
        return {"active": False, "hz": None, "message": str(e)}


@app.get("/api/test/camera")
async def test_camera():
    """Check if a Pi camera / USB video device exists."""
    import glob as _g
    devices = _g.glob("/dev/video*")
    available = len(devices) > 0
    return {"available": available, "device": devices[0] if devices else None}


class ServoTestCommand(BaseModel):
    value: float = 0.0  # -1.0 to 1.0


@app.post("/api/test/servo")
async def test_servo_cmd(cmd: ServoTestCommand):
    """Publish a test value to /servo_cmd."""
    success = ros_bridge.send_servo_cmd(cmd.value)
    return {"status": "ok" if success else "error"}


@app.get("/api/test/servo")
async def test_servo_status():
    """Check if servo_node process is running."""
    try:
        result = _test_sp.run(["pgrep", "-f", "servo_node"], capture_output=True)
        running = result.returncode == 0
    except Exception:
        running = False
    return {"running": running}


@app.get("/api/test/servo2")
async def test_servo2_status():
    """Check if servo2_node (ESP32 head-servo bridge) process is running."""
    try:
        result = _test_sp.run(["pgrep", "-f", "servo2_node"], capture_output=True)
        running = result.returncode == 0
    except Exception:
        running = False
    return {"running": running}


# ── Audio / Sound endpoints ───────────────────────────────────────────

import subprocess as _sp
import threading as _threading
import glob as _glob

_AUDIO_SINK   = "alsa_output.usb-Generic_TX-384Khz_Hifi_Type-C_Audio-00.analog-stereo"
_AUDIO_SOURCE = "alsa_input.usb-Generic_TX-384Khz_Hifi_Type-C_Audio-00.analog-stereo"
_LOOPBACK_MODULE_ID: Optional[int] = None
_loopback_lock = _threading.Lock()

def _pa_card_available() -> bool:
    try:
        r = _sp.run(["pactl", "list", "sinks", "short"], capture_output=True, text=True)
        return "TX-384Khz" in r.stdout or "Type-C" in r.stdout
    except Exception:
        return False

def _alsa_card() -> Optional[str]:
    try:
        r = _sp.run(["aplay", "-l"], capture_output=True, text=True)
        for line in r.stdout.splitlines():
            if "vc4hdmi" in line or "HDMI" in line:
                continue
            if "Audio" in line or "Type-C" in line or "USB" in line:
                for i, p in enumerate(line.split()):
                    if p == "card":
                        return "plughw:{},0".format(line.split()[i+1].rstrip(":"))
    except Exception:
        pass
    return None

@app.post("/api/audio/beep")
async def audio_beep():
    """Play a short test beep through the speaker."""
    import asyncio, struct, math, tempfile, os
    card = _alsa_card()
    if not card:
        return {"status": "error", "detail": "No audio output device found"}
    # generate 0.3s 880Hz tone
    sr, dur, amp, freq = 44100, 0.3, 14000, 880.0
    n = int(sr * dur)
    pcm = bytes(struct.pack('<h', int(amp * math.sin(2*math.pi*freq*i/sr))) for i in range(n))
    wav = struct.pack('<4sI4s4sIHHIIHH4sI',
        b'RIFF', 36+len(pcm), b'WAVE', b'fmt ', 16, 1, 1, sr, sr*2, 2, 16,
        b'data', len(pcm)) + pcm
    path = "/tmp/tb3_beep.wav"
    with open(path, 'wb') as f:
        f.write(wav)
    def _play():
        _sp.run(["aplay", "-D", card, path], stdout=_sp.DEVNULL, stderr=_sp.DEVNULL)
    _threading.Thread(target=_play, daemon=True).start()
    return {"status": "ok", "device": card}

@app.post("/api/audio/record")
async def audio_record():
    """Record 3 seconds from mic and store to /tmp/tb3_recording.wav."""
    try:
        _sp.run(
            ["arecord", "-D", "hw:2,0", "-f", "S16_LE", "-r", "48000", "-c", "2", "-d", "3",
             "/tmp/tb3_recording.wav"],
            timeout=6, stdout=_sp.DEVNULL, stderr=_sp.DEVNULL
        )
        size = os.path.getsize("/tmp/tb3_recording.wav")
        return {"status": "ok", "bytes": size}
    except Exception as e:
        return {"status": "error", "detail": str(e)}

@app.post("/api/audio/playback")
async def audio_playback():
    """Play back the last recording."""
    card = _alsa_card()
    if not card:
        return {"status": "error", "detail": "No audio output device"}
    if not os.path.exists("/tmp/tb3_recording.wav"):
        return {"status": "error", "detail": "No recording found — record first"}
    def _play():
        _sp.run(["aplay", "-D", card, "/tmp/tb3_recording.wav"],
                stdout=_sp.DEVNULL, stderr=_sp.DEVNULL)
    _threading.Thread(target=_play, daemon=True).start()
    return {"status": "ok"}

@app.post("/api/audio/loopback/start")
async def audio_loopback_start():
    """Start mic → speaker passthrough via PulseAudio loopback."""
    global _LOOPBACK_MODULE_ID
    with _loopback_lock:
        if _LOOPBACK_MODULE_ID is not None:
            return {"status": "already_running", "module_id": _LOOPBACK_MODULE_ID}
        try:
            r = _sp.run(
                ["pactl", "load-module", "module-loopback",
                 f"source={_AUDIO_SOURCE}",
                 f"sink={_AUDIO_SINK}",
                 "latency_msec=150"],
                capture_output=True, text=True, timeout=5
            )
            mid = int(r.stdout.strip())
            _LOOPBACK_MODULE_ID = mid
            return {"status": "ok", "module_id": mid}
        except Exception as e:
            return {"status": "error", "detail": str(e)}

@app.post("/api/audio/loopback/stop")
async def audio_loopback_stop():
    """Stop mic → speaker passthrough."""
    global _LOOPBACK_MODULE_ID
    with _loopback_lock:
        if _LOOPBACK_MODULE_ID is None:
            return {"status": "not_running"}
        try:
            _sp.run(["pactl", "unload-module", str(_LOOPBACK_MODULE_ID)],
                    timeout=5, stdout=_sp.DEVNULL, stderr=_sp.DEVNULL)
            _LOOPBACK_MODULE_ID = None
            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "detail": str(e)}

@app.get("/api/audio/status")
async def audio_status():
    """Return current audio device status and loopback state."""
    card = _alsa_card()
    return {
        "device_available": card is not None,
        "device": card,
        "loopback_active": _LOOPBACK_MODULE_ID is not None,
        "module_id": _LOOPBACK_MODULE_ID,
    }

@app.get("/api/audio/level")
async def audio_level():
    """Sample ~200ms of mic audio and return peak level 0-100."""
    try:
        r = _sp.run(
            ["arecord", "-D", "hw:2,0", "-f", "S16_LE", "-r", "48000",
             "-c", "2", "-d", "0", "--duration=0.2", "-t", "raw", "-"],
            capture_output=True, timeout=2
        )
        import struct as _struct
        data = r.stdout
        if len(data) < 2:
            return {"level": 0}
        samples = _struct.unpack('<' + 'h'*(len(data)//2), data[:len(data)//2*2])
        peak = max(abs(s) for s in samples) if samples else 0
        level = min(100, int(peak / 32768 * 100))
        return {"level": level}
    except Exception:
        return {"level": 0}


# ── WebSocket for real-time data ─────────────────────────────────────

connected_ws_clients: list[WebSocket] = []


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    """WebSocket endpoint for streaming map, odom, and scan data."""
    global current_linear_vel, current_angular_vel
    await ws.accept()
    connected_ws_clients.append(ws)
    print(f"WebSocket client connected. Total: {len(connected_ws_clients)}")

    # Set up ROS subscribers if connected
    if ros_bridge.is_connected:
        _setup_ros_subscriptions()

    try:
        while True:
            try:
                # Receive commands from the frontend
                data = await ws.receive_text()
                msg = json.loads(data)

                if msg.get("type") in ("subscribe_map", "subscribe_odom", "subscribe_scan"):
                    if ros_bridge.is_connected:
                        _setup_ros_subscriptions()
                elif msg.get("type") == "teleop":
                    linear_x = msg.get("linear_x", 0.0)
                    angular_z = msg.get("angular_z", 0.0)
                    ros_bridge.send_velocity(linear_x, angular_z)
                    current_linear_vel = linear_x
                    current_angular_vel = angular_z
            except WebSocketDisconnect:
                raise
            except Exception as e:
                print(f"[ws] Error processing message: {e}")
                continue

    except WebSocketDisconnect:
        try:
            connected_ws_clients.remove(ws)
        except ValueError:
            pass
        print(f"WebSocket client disconnected. Total: {len(connected_ws_clients)}")


def _broadcast_ws(message: dict):
    """Broadcast a message to all connected WebSocket clients.

    Safe to call from any thread (roslibpy callbacks run in a background
    thread; asyncio.run_coroutine_threadsafe schedules onto uvicorn's loop).
    """
    if not _event_loop or not connected_ws_clients:
        return
    data = json.dumps(message)
    dead = []
    for ws in list(connected_ws_clients):
        try:
            asyncio.run_coroutine_threadsafe(ws.send_text(data), _event_loop)
        except Exception as e:
            print(f"[ws] Dead socket: {e}")
            dead.append(ws)
    for ws in dead:
        if ws in connected_ws_clients:
            connected_ws_clients.remove(ws)


_last_scan_t  = 0.0   # monotonic clock of last scan broadcast
_last_map_t   = 0.0   # monotonic clock of last map broadcast
_SCAN_MIN_DT  = 0.10  # 10 Hz max scan rate to browser
_MAP_MIN_DT   = 1.00  # 1 Hz max map rate to browser (maps are large)


def _scan_filter_broadcast(msg: dict):
    """Throttle to 10 Hz and strip NaN/inf before sending scan to browser."""
    global _last_scan_t
    now = time.monotonic()
    if now - _last_scan_t < _SCAN_MIN_DT:
        return
    _last_scan_t = now

    if "ranges" in msg:
        rmin = msg.get("range_min", 0.12)
        rmax = msg.get("range_max", 12.0)
        clean = []
        for r in msg["ranges"]:
            if r is None or not isinstance(r, (int, float)):
                clean.append(0.0)
            elif math.isnan(r) or math.isinf(r):
                clean.append(0.0)
            elif r < rmin or r > rmax:
                clean.append(0.0)
            else:
                clean.append(round(r, 3))   # 1 mm precision → ~50 % smaller JSON
        msg = dict(msg)
        msg["ranges"] = clean

    _broadcast_ws({"type": "scan", "data": msg})


def _map_throttle_broadcast(msg: dict):
    """Throttle map updates to 1 Hz — occupancy grids are large."""
    global _last_map_t, _latest_map_msg
    now = time.monotonic()
    _latest_map_msg = msg
    if now - _last_map_t < _MAP_MIN_DT:
        return
    _last_map_t = now
    info = msg.get("info", {})
    data = msg.get("data", [])
    print(f"[map] Broadcasting map: {info.get('width', '?')}x{info.get('height', '?')}, "
          f"data pts: {len(data)}, clients: {len(connected_ws_clients)}")
    _broadcast_ws({"type": "map", "data": msg})


def _odom_broadcast(msg: dict):
    """Broadcast odom and cache latest pose for the explorer."""
    global _latest_robot_pose
    try:
        pos = msg["pose"]["pose"]["position"]
        ori = msg["pose"]["pose"]["orientation"]
        yaw = math.atan2(
            2 * (ori["w"] * ori["z"] + ori["x"] * ori["y"]),
            1 - 2 * (ori["y"] ** 2 + ori["z"] ** 2),
        )
        _latest_robot_pose = {"x": pos["x"], "y": pos["y"], "theta": yaw}
    except (KeyError, TypeError):
        pass
    _broadcast_ws({"type": "odom", "data": msg})


def _setup_ros_subscriptions():
    """Subscribe to all core ROS topics when a WebSocket client connects."""
    print(f"[ros] Setting up subscriptions (connected: {ros_bridge.is_connected})")
    ros_bridge.subscribe_odom(_odom_broadcast)
    ros_bridge.subscribe_map(_map_throttle_broadcast)
    ros_bridge.subscribe_scan(_scan_filter_broadcast)
    ros_bridge.subscribe_audio_capture(voice_session.feed_audio)
    print("[ros] Subscribed to /odom, /map, /scan, /audio_capture")


# ── Main ─────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn
    print("=" * 50)
    print("  TurtleBot3 Waffle Pi Web Controller")
    print(f"  Open http://localhost:{APP_PORT} in your browser")
    print("=" * 50)
    uvicorn.run(app, host=APP_HOST, port=APP_PORT)
