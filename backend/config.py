"""Configuration for the TurtleBot3 Web App."""

import os
from pathlib import Path

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent / ".env")
except ImportError:
    pass  # python-dotenv not installed — env vars must be set some other way

# ROS Bridge WebSocket server (runs on the TurtleBot)
ROSBRIDGE_HOST = "localhost"
ROSBRIDGE_PORT = 9090

# FastAPI server
APP_HOST = os.environ.get("APP_HOST", "localhost")
APP_PORT = 8000

# TurtleBot3 Waffle Pi specific settings
# Hardware limits: 0.31 m/s linear, 3.14 rad/s angular (from OpenCR firmware)
# We use 0.31 / 2.84 as safe maximums (≈ 90% of absolute hardware limit)
ROBOT_MAX_LINEAR_VEL  = 0.31   # m/s  (was 0.26 — Waffle Pi hardware max is 0.31)
ROBOT_MAX_ANGULAR_VEL = 2.84   # rad/s (was 1.82 — Waffle Pi hardware max is 3.14)
ROBOT_LINEAR_STEP     = 0.05   # m/s per key tap (accumulation step)
ROBOT_ANGULAR_STEP    = 0.2    # rad/s per key tap (was 0.1 — snappier turning)

# ROS2 Topics
TOPIC_CMD_VEL = "/cmd_vel"
TOPIC_ODOM = "/odom"
TOPIC_SCAN = "/scan"
TOPIC_MAP = "/map"
TOPIC_MAP_METADATA = "/map_metadata"
TOPIC_AMCL_POSE = "/amcl_pose"
TOPIC_SERVO2_CMD = "/servo2_cmd"       # ESP32-bridged head servo (see scripts/robot/servo2_node.py)
TOPIC_AUDIO_CAPTURE = "/audio_capture"  # raw mic PCM from mic_node.py
TOPIC_AUDIO_PLAY_DATA = "/audio_play_data"  # base64 WAV -> speaker_node.py

# ROS2 Actions
ACTION_NAVIGATE = "/navigate_to_pose"
ACTION_FOLLOW_WAYPOINTS = "/follow_waypoints"

# ROS2 Services
SERVICE_SLAM_START = "/slam_toolbox/start"
SERVICE_SLAM_SAVE = "/slam_toolbox/save_map"

# Exploration
EXPLORE_ARRIVAL_THRESHOLD = 0.3          # metres — "close enough" to frontier
EXPLORE_STUCK_TIME = 15                  # seconds without movement → stuck
EXPLORE_STUCK_DISTANCE = 0.05            # metres — movement below this = no progress
EXPLORE_NAV_TIMEOUT = 120                # seconds max per frontier goal
EXPLORE_MIN_FRONTIER_SIZE = 5            # cells — ignore tiny frontier clusters
EXPLORE_FRONTIER_BLACKLIST_RADIUS = 0.5  # metres — skip frontiers near failed goals

# Face Recognition
FACE_MATCH_THRESHOLD = 0.45        # cosine similarity (insightface embeddings) — higher = stricter
FACE_RECHECK_INTERVAL_S = 1.0      # seconds between re-running face ID on the same tracked person

# Tray Servo (continuous-rotation motor on /servo_cmd — see scripts/robot/servo_node.py)
TRAY_SPEED = 1.0
TRAY_OPEN_DURATION_S = 1.5
TRAY_CLOSE_DURATION_S = 1.5
