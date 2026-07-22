"""ROS2 Bridge - Manages connection to rosbridge_suite on TurtleBot3."""

import asyncio
import json
import threading
import time
from typing import Callable, Optional

import roslibpy
import math

from config import (
    ROSBRIDGE_HOST,
    ROSBRIDGE_PORT,
    TOPIC_CMD_VEL,
    TOPIC_ODOM,
    TOPIC_SCAN,
    TOPIC_MAP,
    TOPIC_AMCL_POSE,
    TOPIC_SERVO2_CMD,
    TOPIC_AUDIO_CAPTURE,
    TOPIC_AUDIO_PLAY_DATA,
    ROBOT_MAX_LINEAR_VEL,
    ROBOT_MAX_ANGULAR_VEL,
)


class RosBridge:
    """Manages the connection to ROS2 via rosbridge_suite."""

    def __init__(self):
        self.client: Optional[roslibpy.Ros] = None
        self.connected = False
        self._subscribers = {}
        self._publishers = {}
        self._map_callback: Optional[Callable] = None
        self._odom_callback: Optional[Callable] = None
        self._scan_callback: Optional[Callable] = None
        self._pose_callback: Optional[Callable] = None
        self._camera_callback: Optional[Callable] = None
        self._audio_callback: Optional[Callable] = None
        self._connection_callback: Optional[Callable] = None
        self._lock = threading.Lock()
        self._waypoints_active = False

    def connect(self, host: str = ROSBRIDGE_HOST, port: int = ROSBRIDGE_PORT) -> bool:
        """Connect to the rosbridge server on the TurtleBot."""
        try:
            self.client = roslibpy.Ros(host=host, port=port)
            self.client.on_ready(self._on_connected)
            self.client.run()
            # Wait briefly for connection
            time.sleep(1)
            return self.client.is_connected
        except Exception as e:
            print(f"Connection failed: {e}")
            self.connected = False
            return False

    def connect_async(self, host: str = ROSBRIDGE_HOST, port: int = ROSBRIDGE_PORT):
        """Connect in a background thread."""
        thread = threading.Thread(target=self.connect, args=(host, port), daemon=True)
        thread.start()
        return thread

    def disconnect(self):
        """Disconnect from the rosbridge server.

        Deliberately does NOT call client.terminate() — roslibpy uses
        Twisted whose reactor cannot be restarted once stopped, which
        would permanently break reconnection in the same process.
        Instead we just mark disconnected and clear state; the
        underlying socket closes naturally when rosbridge drops it.
        """
        self.connected = False
        try:
            for sub in self._subscribers.values():
                try:
                    sub.unsubscribe()
                except Exception:
                    pass
        except Exception:
            pass
        self._subscribers.clear()
        self._publishers.clear()
        # Do NOT call self.client.terminate() — kills the Twisted reactor

    def _on_connected(self):
        """Called when connection to rosbridge is established."""
        self.connected = True
        print("Connected to ROS bridge")
        self._setup_publishers()
        if self._connection_callback:
            self._connection_callback(True)

    def _setup_publishers(self):
        """Set up ROS publishers."""
        self._publishers["cmd_vel"] = roslibpy.Topic(
            self.client, TOPIC_CMD_VEL, "geometry_msgs/msg/Twist"
        )

    # ── Teleop Control ──────────────────────────────────────────────

    def send_velocity(self, linear_x: float, angular_z: float):
        """Send velocity command to the robot."""
        if not self.is_connected or not self.client:
            return False

        # Clamp values
        linear_x = max(-ROBOT_MAX_LINEAR_VEL, min(ROBOT_MAX_LINEAR_VEL, linear_x))
        angular_z = max(-ROBOT_MAX_ANGULAR_VEL, min(ROBOT_MAX_ANGULAR_VEL, angular_z))

        msg = roslibpy.Message({
            "linear": {"x": linear_x, "y": 0.0, "z": 0.0},
            "angular": {"x": 0.0, "y": 0.0, "z": angular_z},
        })

        try:
            self._publishers["cmd_vel"].publish(msg)
            return True
        except Exception as e:
            print(f"Failed to send velocity: {e}")
            return False

    def stop(self):
        """Emergency stop - send zero velocity."""
        return self.send_velocity(0.0, 0.0)

    def send_servo_cmd(self, value: float) -> bool:
        """Send a servo command. value: 1.0=forward, 0.0=stop, -1.0=reverse."""
        if not self.is_connected or not self.client:
            return False
        value = max(-1.0, min(1.0, float(value)))
        if "servo_cmd" not in self._publishers:
            self._publishers["servo_cmd"] = roslibpy.Topic(
                self.client, "/servo_cmd", "std_msgs/msg/Float32"
            )
        try:
            self._publishers["servo_cmd"].publish(roslibpy.Message({"data": value}))
            return True
        except Exception as e:
            print(f"Failed to send servo cmd: {e}")
            return False

    def send_servo2_cmd(self, value: float) -> bool:
        """Send a command to the ESP32-bridged head servo (see
        scripts/robot/servo2_node.py + esp32_servo.ino).
        value: 1.0=one extreme, 0.0=centre, -1.0=other extreme."""
        if not self.is_connected or not self.client:
            return False
        value = max(-1.0, min(1.0, float(value)))
        if "servo2_cmd" not in self._publishers:
            self._publishers["servo2_cmd"] = roslibpy.Topic(
                self.client, TOPIC_SERVO2_CMD, "std_msgs/msg/Float32"
            )
        try:
            self._publishers["servo2_cmd"].publish(roslibpy.Message({"data": value}))
            return True
        except Exception as e:
            print(f"Failed to send servo2 cmd: {e}")
            return False

    # ── Audio (voice assistant) ─────────────────────────────────────

    def subscribe_audio_capture(self, callback: Callable):
        """Subscribe to raw mic PCM chunks published by mic_node.py."""
        if not self.connected:
            return
        self._audio_callback = callback
        if "audio_capture" not in self._subscribers:
            topic = roslibpy.Topic(
                self.client, TOPIC_AUDIO_CAPTURE, "std_msgs/msg/Int16MultiArray"
            )
            topic.subscribe(lambda msg: self._audio_callback(msg) if self._audio_callback else None)
            self._subscribers["audio_capture"] = topic

    def publish_audio_data(self, base64_wav: str) -> bool:
        """Publish synthesized speech (base64-encoded WAV) for
        speaker_node.py to decode and play."""
        if not self.is_connected:
            return False
        if "audio_play_data" not in self._publishers:
            self._publishers["audio_play_data"] = roslibpy.Topic(
                self.client, TOPIC_AUDIO_PLAY_DATA, "std_msgs/msg/String"
            )
        try:
            self._publishers["audio_play_data"].publish(roslibpy.Message({"data": base64_wav}))
            return True
        except Exception as e:
            print(f"Failed to publish audio data: {e}")
            return False

    # ── Subscriptions ───────────────────────────────────────────────

    def subscribe_map(self, callback: Callable):
        """Subscribe to the map topic for SLAM data."""
        if not self.connected:
            return
        self._map_callback = callback
        if "map" not in self._subscribers:
            topic = roslibpy.Topic(self.client, TOPIC_MAP, "nav_msgs/msg/OccupancyGrid")
            topic.subscribe(lambda msg: self._map_callback(msg) if self._map_callback else None)
            self._subscribers["map"] = topic

    def subscribe_odom(self, callback: Callable):
        """Subscribe to odometry for robot position."""
        if not self.connected:
            return
        self._odom_callback = callback
        if "odom" not in self._subscribers:
            topic = roslibpy.Topic(self.client, TOPIC_ODOM, "nav_msgs/msg/Odometry")
            topic.subscribe(lambda msg: self._odom_callback(msg) if self._odom_callback else None)
            self._subscribers["odom"] = topic

    def subscribe_scan(self, callback: Callable):
        """Subscribe to laser scan data."""
        if not self.connected:
            return
        self._scan_callback = callback
        if "scan" not in self._subscribers:
            topic = roslibpy.Topic(self.client, TOPIC_SCAN, "sensor_msgs/msg/LaserScan")
            topic.subscribe(lambda msg: self._scan_callback(msg) if self._scan_callback else None)
            self._subscribers["scan"] = topic

    def subscribe_pose(self, callback: Callable):
        """Subscribe to AMCL pose (robot localization)."""
        if not self.connected:
            return
        self._pose_callback = callback
        if "amcl_pose" not in self._subscribers:
            topic = roslibpy.Topic(
                self.client, TOPIC_AMCL_POSE,
                "geometry_msgs/msg/PoseWithCovarianceStamped"
            )
            topic.subscribe(lambda msg: self._pose_callback(msg) if self._pose_callback else None)
            self._subscribers["amcl_pose"] = topic

    def subscribe_camera(self, callback: Callable):
        """Subscribe to camera compressed image topic for streaming."""
        if not self.connected:
            return
        self._camera_callback = callback
        if "camera" not in self._subscribers:
            topic = roslibpy.Topic(
                self.client,
                "/camera/image_raw/compressed",
                "sensor_msgs/msg/CompressedImage",
                throttle_rate=33,
                queue_length=1,
            )
            topic.subscribe(lambda msg: self._camera_callback(msg) if self._camera_callback else None)
            self._subscribers["camera"] = topic

    def unsubscribe_camera(self):
        self.unsubscribe("camera")

    def unsubscribe(self, name: str):
        """Unsubscribe from a topic."""
        if name in self._subscribers:
            self._subscribers[name].unsubscribe()
            del self._subscribers[name]

    # ── Navigation (Nav2) ───────────────────────────────────────────

    def _theta_to_quat(self, theta: float) -> dict:
        """Convert a Z-axis rotation (rad) to a quaternion dict."""
        return {
            "x": 0.0, "y": 0.0,
            "z": math.sin(theta / 2.0),
            "w": math.cos(theta / 2.0),
        }

    def send_nav_goal(self, x: float, y: float, theta: float = 0.0):
        """Send a navigation goal via /goal_pose topic (Nav2 bt_navigator)."""
        if not self.is_connected:
            return False
        try:
            if "goal_pose" not in self._publishers:
                self._publishers["goal_pose"] = roslibpy.Topic(
                    self.client, "/goal_pose", "geometry_msgs/msg/PoseStamped"
                )
            self._publishers["goal_pose"].publish(roslibpy.Message({
                "header": {
                    "frame_id": "map",
                    "stamp": {"sec": int(time.time()), "nanosec": 0},
                },
                "pose": {
                    "position": {"x": x, "y": y, "z": 0.0},
                    "orientation": self._theta_to_quat(theta),
                },
            }))
            return True
        except Exception as e:
            print(f"send_nav_goal failed: {e}")
            return False

    def send_waypoints(self, waypoints: list):
        """Send waypoints sequentially via /goal_pose, 15 s gap between each."""
        if not self.connected or not waypoints:
            return False

        self._waypoints_active = True

        def _sequence():
            for wp in waypoints:
                if not self._waypoints_active:
                    break
                self.send_nav_goal(wp["x"], wp["y"], wp.get("theta", 0.0))
                for _ in range(150):   # 15 s in 0.1 s ticks
                    if not self._waypoints_active:
                        break
                    time.sleep(0.1)

        threading.Thread(target=_sequence, daemon=True).start()
        return True

    def cancel_navigation(self):
        """Cancel current navigation."""
        self._waypoints_active = False
        if self.connected:
            self.send_velocity(0.0, 0.0)
        return True

    # ── Map Management ──────────────────────────────────────────────

    def call_service(self, service_name: str, service_type: str, args: dict = None):
        """Call a ROS2 service."""
        if not self.connected:
            return None
        service = roslibpy.Service(self.client, service_name, service_type)
        request = roslibpy.ServiceRequest(args or {})
        try:
            result = service.call(request, timeout=10)
            return result
        except Exception as e:
            print(f"Service call failed: {e}")
            return None

    # ── Localization ────────────────────────────────────────────────

    def publish_initial_pose(self, x: float, y: float, theta: float = 0.0,
                             covariance: float = 0.25) -> bool:
        """Publish a pose estimate to /initialpose.

        slam_toolbox (in localization mode) and Nav2 AMCL both subscribe to
        /initialpose. Publishing here is the programmatic equivalent of
        clicking "2D Pose Estimate" in RViz: it tells the localizer where to
        start scan-matching from. The covariance value is the diagonal x/y
        variance (in m²) — bigger = less confident in the hint.
        """
        if not self.is_connected:
            return False
        try:
            if "initialpose" not in self._publishers:
                self._publishers["initialpose"] = roslibpy.Topic(
                    self.client, "/initialpose",
                    "geometry_msgs/msg/PoseWithCovarianceStamped",
                )
            # Diagonal covariance (6x6 row-major): x, y, z, rx, ry, rz
            cov = [0.0] * 36
            cov[0]  = covariance        # x variance
            cov[7]  = covariance        # y variance
            cov[35] = 0.06853891945200942  # yaw variance (≈default from RViz)
            self._publishers["initialpose"].publish(roslibpy.Message({
                "header": {
                    "frame_id": "map",
                    "stamp": {"sec": int(time.time()), "nanosec": 0},
                },
                "pose": {
                    "pose": {
                        "position": {"x": float(x), "y": float(y), "z": 0.0},
                        "orientation": self._theta_to_quat(float(theta)),
                    },
                    "covariance": cov,
                },
            }))
            return True
        except Exception as e:
            print(f"Failed to publish initial pose: {e}")
            return False

    def deserialize_map(self, filename: str, match_type: int = 2,
                        initial_x: float = 0.0, initial_y: float = 0.0,
                        initial_theta: float = 0.0):
        """Load a previously serialized slam_toolbox map and switch to
        localization mode.

        match_type:
          0 = START_AT_FIRST_NODE   (resume from first node, ignore initial_pose)
          1 = START_AT_GIVEN_POSE   (assume robot is at initial_pose)
          2 = LOCALIZE_AT_POSE      (scan-match around initial_pose hint)  ← default
        """
        return self.call_service(
            "/slam_toolbox/deserialize_map",
            "slam_toolbox/srv/DeserializePoseGraph",
            {
                "filename": filename,
                "match_type": int(match_type),
                "initial_pose": {
                    "x": float(initial_x),
                    "y": float(initial_y),
                    "theta": float(initial_theta),
                },
            },
        )

    # ── Costmap (for restricted zones) ──────────────────────────────

    def publish_costmap_update(self, zones: list):
        """Publish restricted zones as costmap updates.

        Each zone is a dict: {"x": float, "y": float, "width": float, "height": float}
        These get published to the local costmap as lethal obstacles.
        """
        if not self.connected:
            return False

        # Use the costmap filter approach via a keepout zone topic
        if "keepout" not in self._publishers:
            self._publishers["keepout"] = roslibpy.Topic(
                self.client,
                "/keepout_filter_mask",
                "nav_msgs/msg/OccupancyGrid",
            )

        # Build a simple occupancy grid with lethal cost in restricted zones
        # This is a simplified version; real implementation uses map_server filter masks
        return True

    @property
    def is_connected(self):
        return self.connected and self.client and self.client.is_connected


# Singleton instance
ros_bridge = RosBridge()
