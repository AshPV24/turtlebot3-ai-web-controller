#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 Waffle Pi — Smart Launch Script
#  Starts services in dependency order, waits for each to be ready
#  before proceeding to the next.
#
#  Usage:
#    bash ~/turtlebot3_app/tmux.sh              # default: bringup + rosbridge + slam
#    bash ~/turtlebot3_app/tmux.sh --servo      # + tray servo node
#    bash ~/turtlebot3_app/tmux.sh --head       # + ESP32 head-servo bridge (servo2_node)
#    bash ~/turtlebot3_app/tmux.sh --audio      # + speaker + mic
#    bash ~/turtlebot3_app/tmux.sh --nav        # + Nav2
#    bash ~/turtlebot3_app/tmux.sh --no-slam    # skip SLAM
#    bash ~/turtlebot3_app/tmux.sh --kill       # stop everything
#    bash ~/turtlebot3_app/tmux.sh --servo --head --audio  # all extras
# ══════════════════════════════════════════════════════════════════════

set -e

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

SESSION="turtlebot"
ROBOT_IP=$(hostname -I | awk '{print $1}')

# ── Flags ──────────────────────────────────────────────────────────────
LAUNCH_SLAM=true
LAUNCH_NAV=false
LAUNCH_SERVO=false
LAUNCH_HEAD=false
LAUNCH_AUDIO=false
USE_CARTOGRAPHER=false

for arg in "$@"; do
    case "$arg" in
        --servo)        LAUNCH_SERVO=true ;;
        --head)         LAUNCH_HEAD=true ;;
        --audio)        LAUNCH_AUDIO=true ;;
        --nav)          LAUNCH_NAV=true ;;
        --no-slam)      LAUNCH_SLAM=false ;;
        --cartographer) USE_CARTOGRAPHER=true ;;
        --kill)
            tmux kill-session -t "$SESSION" 2>/dev/null && echo "Session killed." || echo "No session."
            exit 0 ;;
        --help|-h)
            grep "^#  " "$0" | sed 's/^#  //'
            exit 0 ;;
    esac
done

# ── Step 1: Clean up stale processes and shared memory ─────────────────
echo -e "${CYAN}[1/6] Cleaning up stale processes and DDS shared memory...${NC}"

# Kill existing tmux session
tmux kill-session -t "$SESSION" 2>/dev/null || true
sleep 1

# Kill any zombie ROS2 processes left over
pkill -f "ros2 launch" 2>/dev/null || true
pkill -f "ros2 run" 2>/dev/null || true
pkill -f "rosbridge" 2>/dev/null || true
pkill -f "slam_toolbox" 2>/dev/null || true
pkill -f "turtlebot3_node" 2>/dev/null || true
pkill -f "ld08_driver\|lidar_node" 2>/dev/null || true
sleep 2

# Wipe stale FastRTPS shared memory (causes DDS subscription failures)
STALE=$(ls /dev/shm/fastrtps_* /dev/shm/sem.fastrtps_* 2>/dev/null | wc -l)
if [ "$STALE" -gt 0 ]; then
    sudo rm -f /dev/shm/fastrtps_* /dev/shm/sem.fastrtps_*
    echo -e "  ${YELLOW}Removed $STALE stale FastRTPS shm files${NC}"
else
    echo -e "  ${GREEN}No stale shm files${NC}"
fi

# ── ROS environment ────────────────────────────────────────────────────
SETUP="source /opt/ros/humble/setup.bash"
[ -f "$HOME/turtlebot3_ws/install/setup.bash" ] && \
    SETUP="$SETUP && source ~/turtlebot3_ws/install/setup.bash"
SETUP="$SETUP && export TURTLEBOT3_MODEL=waffle_pi && export LDS_MODEL=LDS-02 && export ROS_DOMAIN_ID=0 && export ROS_LOCALHOST_ONLY=0"

# ── SLAM config ────────────────────────────────────────────────────────
SLAM_CONFIG="$HOME/turtlebot3_app/configs/slam_toolbox_params.yaml"
mkdir -p "$HOME/turtlebot3_app/configs"
cat > "$SLAM_CONFIG" << 'YAML'
slam_toolbox:
  ros__parameters:
    solver_plugin: solver_plugins::CeresSolver
    ceres_linear_solver: SPARSE_NORMAL_CHOLESKY
    ceres_preconditioner: SCHUR_JACOBI
    ceres_trust_strategy: LEVENBERG_MARQUARDT
    ceres_dogleg_type: TRADITIONAL_DOGLEG
    ceres_loss_function: "None"
    odom_frame: odom
    map_frame: map
    base_frame: base_footprint
    scan_topic: /scan
    mode: mapping
    debug_logging: false
    throttle_scans: 1
    transform_publish_period: 0.02
    map_update_interval: 2.0
    resolution: 0.03
    max_laser_range: 3.5
    minimum_time_interval: 0.5
    transform_timeout: 0.2
    tf_buffer_duration: 30.0
    stack_size_to_use: 40000000
    use_scan_matching: true
    use_scan_barycenter: true
    minimum_travel_distance: 0.15
    minimum_travel_heading: 0.2
    scan_buffer_size: 10
    scan_buffer_maximum_scan_distance: 10.0
    link_match_minimum_response_fine: 0.1
    link_scan_maximum_distance: 1.5
    do_loop_closing: true
    loop_match_minimum_chain_size: 10
    loop_match_maximum_variance_coarse: 3.0
    loop_match_minimum_response_coarse: 0.35
    loop_match_minimum_response_fine: 0.45
    loop_search_maximum_distance: 3.0
    correlation_search_space_dimension: 0.5
    correlation_search_space_resolution: 0.01
    correlation_search_space_smear_deviation: 0.1
    loop_search_space_dimension: 8.0
    loop_search_space_resolution: 0.05
    loop_search_space_smear_deviation: 0.03
    distance_variance_penalty: 0.5
    angle_variance_penalty: 1.0
    fine_search_angle_offset: 0.00349
    coarse_search_angle_offset: 0.349
    coarse_angle_resolution: 0.0349
    minimum_angle_penalty: 0.9
    minimum_distance_penalty: 0.5
    use_response_expansion: true
YAML
sed -i 's/\r$//' "$SLAM_CONFIG"

# ── Helper: wait for a ROS2 topic to publish ───────────────────────────
# wait_for_topic <topic> <timeout_secs> <label>
wait_for_topic() {
    local TOPIC="$1"
    local TIMEOUT="$2"
    local LABEL="$3"
    local ELAPSED=0
    printf "  Waiting for %s" "$LABEL"
    while [ "$ELAPSED" -lt "$TIMEOUT" ]; do
        COUNT=$(bash -c "$SETUP && ros2 topic hz $TOPIC --window 3 2>/dev/null" &
                sleep 2; kill %1 2>/dev/null; wait 2>/dev/null) 2>/dev/null || true
        # simpler: just check if topic exists
        if bash -c "$SETUP && ros2 topic list 2>/dev/null | grep -q '^${TOPIC}$'" 2>/dev/null; then
            # topic exists, now check if data flows
            MSG=$(bash -c "$SETUP && timeout 3 ros2 topic echo $TOPIC --once 2>/dev/null | head -1" 2>/dev/null || true)
            if [ -n "$MSG" ]; then
                echo -e "  ${GREEN}OK${NC} (${ELAPSED}s)"
                return 0
            fi
        fi
        sleep 2
        ELAPSED=$((ELAPSED + 2))
        printf "."
    done
    echo -e "  ${YELLOW}TIMEOUT${NC} — continuing anyway"
    return 1
}

# ── Helper: wait for a TCP port to open ───────────────────────────────
wait_for_port() {
    local PORT="$1"
    local TIMEOUT="$2"
    local LABEL="$3"
    local ELAPSED=0
    printf "  Waiting for %s (port %s)" "$LABEL" "$PORT"
    while [ "$ELAPSED" -lt "$TIMEOUT" ]; do
        if bash -c "exec 3<>/dev/tcp/localhost/$PORT" 2>/dev/null; then
            echo -e "  ${GREEN}OK${NC} (${ELAPSED}s)"
            return 0
        fi
        sleep 1
        ELAPSED=$((ELAPSED + 1))
        printf "."
    done
    echo -e "  ${YELLOW}TIMEOUT${NC} — continuing anyway"
    return 1
}

# ── Step 2: Create tmux session ────────────────────────────────────────
echo -e "${CYAN}[2/6] Creating tmux session...${NC}"

tmux new-session -d -s "$SESSION" -n "main" -x 220 -y 55

# Build 2-column layout: left col (panes 0,2,3), right col (panes 1,4,5)
tmux split-window -t "$SESSION:0.0" -h                  # pane 1 right
tmux split-window -t "$SESSION:0.0" -v                  # pane 2 left mid
tmux split-window -t "$SESSION:0.2" -v                  # pane 3 left bot
tmux split-window -t "$SESSION:0.1" -v                  # pane 4 right mid
tmux split-window -t "$SESSION:0.4" -v                  # pane 5 right bot

tmux set-option -t "$SESSION" pane-border-status top
tmux set-option -t "$SESSION" pane-border-format " #[bold]#{pane_title}#[default] "
tmux set-option -t "$SESSION" pane-border-style "fg=#1e3a5f"
tmux set-option -t "$SESSION" pane-active-border-style "fg=#00e5b0"
tmux set-option -g -t "$SESSION" mouse on
tmux set-option -g -t "$SESSION" status-style "bg=#0d1b2a,fg=#00e5b0"
tmux set-option -g -t "$SESSION" status-left "#[fg=#060b14,bg=#00e5b0,bold] TB3 #[default] "
tmux set-option -g -t "$SESSION" status-right "#[fg=#445566] $ROBOT_IP  ws:9090  %H:%M "

# Name panes
tmux select-pane -t "$SESSION:0.0" -T "1: BRINGUP"
tmux select-pane -t "$SESSION:0.1" -T "2: ROSBRIDGE"
tmux select-pane -t "$SESSION:0.2" -T "3: SLAM"
tmux select-pane -t "$SESSION:0.3" -T "4: MONITOR"
tmux select-pane -t "$SESSION:0.4" -T "5: NAV2"
tmux select-pane -t "$SESSION:0.5" -T "6: EXTRA"

# ── Step 3: Start Bringup FIRST ────────────────────────────────────────
# Bringup owns: LiDAR (/scan), motors (/odom), OpenCR (/dev/ttyACM0)
# Everything else depends on it being up.
echo -e "${CYAN}[3/6] Starting Bringup (LiDAR + motors)...${NC}"

tmux send-keys -t "$SESSION:0.0" \
    "$SETUP && echo '  [BRINGUP] Starting...' && ros2 launch turtlebot3_bringup robot.launch.py" Enter

# Wait for /scan to actually publish — don't proceed until LiDAR spins
wait_for_topic "/scan" 30 "/scan (LiDAR)"

# ── Step 4: Start Rosbridge ────────────────────────────────────────────
echo -e "${CYAN}[4/6] Starting Rosbridge...${NC}"

tmux send-keys -t "$SESSION:0.1" \
    "$SETUP && echo '  [ROSBRIDGE] Starting...' && ros2 launch rosbridge_server rosbridge_websocket_launch.xml" Enter

wait_for_port 9090 15 "rosbridge"

# ── Step 5: Start SLAM ────────────────────────────────────────────────
# SLAM needs /scan and /odom to both be live before subscribing.
echo -e "${CYAN}[5/6] Starting SLAM...${NC}"

if [ "$LAUNCH_SLAM" = true ]; then
    if [ "$USE_CARTOGRAPHER" = true ]; then
        SLAM_CMD="ros2 launch turtlebot3_cartographer cartographer.launch.py use_sim_time:=false"
    else
        SLAM_CMD="ros2 launch slam_toolbox online_async_launch.py use_sim_time:=false slam_params_file:=$SLAM_CONFIG"
    fi
    tmux send-keys -t "$SESSION:0.2" \
        "$SETUP && echo '  [SLAM] Starting...' && $SLAM_CMD" Enter
else
    tmux send-keys -t "$SESSION:0.2" "echo '  [SLAM] Skipped'" Enter
fi

# ── Step 6: Optional extras + Backend (always) ────────────────────────
echo -e "${CYAN}[6/6] Starting optional services + web backend...${NC}"

# FastAPI backend always starts in pane 3
tmux select-pane -t "$SESSION:0.3" -T "4: BACKEND :8000"
tmux send-keys -t "$SESSION:0.3" \
    "cd $HOME/turtlebot3_app/backend && echo '  [BACKEND] Starting on :8000...' && $HOME/.local/bin/uvicorn main:app --host localhost --port 8000" Enter

# Nav2 in pane 4
if [ "$LAUNCH_NAV" = true ]; then
    tmux select-pane -t "$SESSION:0.4" -T "5: NAV2"
    tmux send-keys -t "$SESSION:0.4" \
        "$SETUP && echo '  [NAV2] Starting (needs SLAM map)...' && ros2 launch turtlebot3_navigation2 navigation2.launch.py use_sim_time:=false" Enter
else
    tmux send-keys -t "$SESSION:0.4" "echo '  [NAV2] Skipped — pass --nav to enable'" Enter
fi

# Servo + Head + Audio in pane 5
EXTRA_CMDS=()
EXTRA_LABELS=()
if [ "$LAUNCH_SERVO" = true ]; then
    EXTRA_CMDS+=("python3 $HOME/turtlebot3_app/servo_node.py")
    EXTRA_LABELS+=("SERVO")
fi
if [ "$LAUNCH_HEAD" = true ]; then
    EXTRA_CMDS+=("python3 $HOME/turtlebot3_app/servo2_node.py")
    EXTRA_LABELS+=("HEAD")
fi
if [ "$LAUNCH_AUDIO" = true ]; then
    EXTRA_CMDS+=("python3 $HOME/turtlebot3_app/speaker_node.py")
    EXTRA_CMDS+=("python3 $HOME/turtlebot3_app/mic_node.py")
    EXTRA_LABELS+=("AUDIO")
fi

if [ ${#EXTRA_CMDS[@]} -gt 0 ]; then
    LABEL=$(IFS=+; echo "${EXTRA_LABELS[*]}")
    tmux select-pane -t "$SESSION:0.5" -T "6: $LABEL"
    CMD_LINE=""
    for c in "${EXTRA_CMDS[@]}"; do CMD_LINE="$CMD_LINE$c & "; done
    tmux send-keys -t "$SESSION:0.5" "$SETUP && ${CMD_LINE}wait" Enter
else
    tmux send-keys -t "$SESSION:0.5" "echo '  Use --servo, --head, and/or --audio flags for extra hardware'" Enter
fi

# ── Attach ─────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║     TurtleBot3 — All services started                   ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""
echo "  Robot IP : $ROBOT_IP"
echo "  Rosbridge: ws://$ROBOT_IP:9090"
echo ""
echo "  tmux controls:"
echo "    Ctrl+B arrows   Switch pane"
echo "    Ctrl+B z        Fullscreen pane toggle"
echo "    Ctrl+B d        Detach (keeps running)"
echo "    tmux attach -t $SESSION    Reattach"
echo ""

# Focus bringup pane so user sees LiDAR output first
tmux select-pane -t "$SESSION:0.0"
tmux attach-session -t "$SESSION"
