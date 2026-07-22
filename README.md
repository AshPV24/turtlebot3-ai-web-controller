# TurtleBot3 Waffle Pi — Web Controller

Browser-based controller for the TurtleBot3 Waffle Pi with SLAM mapping, autonomous exploration, object detection, and navigation.

## Architecture

```
PC (Windows/Mac/Linux)              TurtleBot3 (Raspberry Pi)
┌─────────────────────┐             ┌─────────────────────┐
│  Browser (frontend/) │◄──HTTP────►│  ROS2 Humble        │
│  FastAPI (backend/)  │◄──WS:9090─►│  rosbridge_server   │
│  YOLOv8n detection   │            │  SLAM Toolbox       │
└─────────────────────┘             │  Nav2               │
                                    │  Pi Camera (imx219) │
                                    │  LDS-02 LiDAR       │
                                    └─────────────────────┘
```

- **Frontend**: Vanilla HTML/CSS/JS with Three.js for 3D map visualization
- **Backend**: FastAPI + roslibpy bridging browser to ROS2 via rosbridge WebSocket
- **Detection**: YOLOv8n running on PC, fed by camera stream, with annotation workflow

## Project Structure

```
Turtlebot/
├── backend/                  # FastAPI server (runs on PC)
│   ├── main.py               # API routes, WebSocket relay, camera/detection
│   ├── ros_bridge.py         # roslibpy wrapper for ROS2 communication
│   ├── explorer.py           # Frontier-based autonomous exploration
│   ├── detector.py           # YOLOv8n object detection + clustering
│   ├── config.py             # Robot parameters, ROS topics, thresholds
│   ├── requirements.txt      # Python dependencies
│   └── yolov8n.pt            # YOLO model weights (not tracked in git)
│
├── frontend/                 # Web UI (served by FastAPI at /static/)
│   ├── index.html            # Single-page app with all panels
│   ├── css/
│   │   └── style.css         # Full UI styling (dark theme)
│   └── js/
│       ├── app.js            # WebSocket client, page routing, API helper
│       ├── connection.js     # Robot connection management
│       ├── teleop.js         # Keyboard/button manual control
│       ├── gamepad.js        # USB gamepad support
│       ├── lidar.js          # 2D LiDAR radar visualization (canvas)
│       ├── mapping.js        # SLAM mapping controller + 2D/3D toggle
│       ├── mapping3d.js      # Three.js 3D map with extruded walls
│       ├── explore.js        # Frontier exploration UI
│       ├── camera.js         # Camera stream + detection overlay
│       ├── automap.js        # One-click Auto Map workflow
│       ├── annotate.js       # Post-mapping object annotation modal
│       └── navigation.js     # Goal-based navigation UI
│
├── scripts/
│   ├── pc/                   # Scripts for the PC
│   │   ├── start.bat         # Windows quick-start
│   │   ├── start.sh          # Linux/Mac quick-start
│   │   └── pc_tmux.sh        # tmux session: server + monitor + SSH logs
│   └── robot/                # Scripts for the TurtleBot (SCP to robot)
│       ├── install_robot.sh  # One-time setup: ROS2 packages, workspace, bashrc
│       ├── robot_tmux.sh     # tmux session: rosbridge + bringup + SLAM + Nav2 + camera
│       ├── robot_launch.sh   # Background launch (no tmux)
│       └── robot_stop.sh     # Graceful shutdown of all nodes
│
├── .gitignore
└── README.md
```

## Quick Start

### 1. Robot Setup (one-time)

SCP the robot scripts and run the installer:

```bash
scp -r scripts/robot/ ubuntu@robot.local:~/turtlebot3_app/
ssh ubuntu@robot.local
bash ~/turtlebot3_app/install_robot.sh
```

### 2. Launch Robot Nodes

```bash
ssh ubuntu@robot.local
bash ~/turtlebot3_app/robot_tmux.sh --all    # rosbridge + bringup + SLAM + Nav2 + camera
```

Flags: `--nav`, `--camera`, `--all` (both), `--no-slam`, `--cartographer`, `--kill`

### 3. Start PC Server

**Windows:**
```
cd backend
pip install -r requirements.txt
python main.py
```

**Linux/Mac:**
```bash
bash scripts/pc/start.sh
```

Then open **http://localhost:8000** and enter the robot hostname (`robot.local`) on the Connect page.

### 4. Object Detection (optional)

Install on PC for Auto Map detection:

```bash
pip install ultralytics opencv-python-headless
```

The `yolov8n.pt` model weights will be downloaded automatically on first run, or place them in `backend/`.

## Features

| Feature | Description |
|---------|-------------|
| **Manual Control** | WASD keyboard + USB gamepad with adjustable speed |
| **LiDAR Radar** | Real-time 2D scan visualization with boundary mapping |
| **SLAM Mapping** | 3D extruded wall view + 2D toggle, save/load maps |
| **Auto Map** | One-click: starts SLAM + camera + detection + frontier exploration |
| **Object Detection** | YOLOv8n identifies objects/persons, estimates world positions |
| **Annotation** | Post-mapping review: mark objects as Avoid (restricted zone) or Bypass |
| **Navigation** | Click-to-navigate with Nav2, restricted zone enforcement |
| **Camera** | 30fps Pi Camera stream with detection overlay |

## Robot Requirements

- TurtleBot3 Waffle Pi with Raspberry Pi 3B+
- Ubuntu 22.04 + ROS2 Humble
- LDS-02 LiDAR (360°, 0.12–3.5m)
- Pi Camera v2 (imx219) with `ros-humble-camera-ros`
- `ros-humble-image-transport-plugins` (for compressed streaming)

## PC Requirements

- Python 3.10+
- Network access to robot (same WiFi/LAN)
