#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 Waffle Pi — Auto-Launch Script
#  Run this ON THE TURTLEBOT via SSH. Starts all ROS2 nodes in the
#  background with logging. Press Ctrl+C to stop everything cleanly.
#
#  Usage:
#    bash robot_launch.sh              # launch everything
#    bash robot_launch.sh --no-slam    # skip SLAM (use existing map)
#    bash robot_launch.sh --no-nav     # skip Nav2 (teleop only)
#    bash robot_launch.sh --cartographer  # use Cartographer instead of SLAM Toolbox
# ══════════════════════════════════════════════════════════════════════

set -e

# ── Colors ──────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m' # No Color

# ── Parse Flags ─────────────────────────────────────────────────────
LAUNCH_SLAM=true
LAUNCH_NAV=true
USE_CARTOGRAPHER=false

for arg in "$@"; do
    case "$arg" in
        --no-slam)       LAUNCH_SLAM=false ;;
        --no-nav)        LAUNCH_NAV=false ;;
        --cartographer)  USE_CARTOGRAPHER=true ;;
        --help|-h)
            echo "Usage: bash robot_launch.sh [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  --no-slam        Skip SLAM (useful if you already have a saved map)"
            echo "  --no-nav         Skip Nav2 navigation (teleop-only mode)"
            echo "  --cartographer   Use Cartographer instead of SLAM Toolbox for mapping"
            echo "  --help, -h       Show this help message"
            exit 0
            ;;
        *)
            echo -e "${RED}Unknown option: $arg${NC}"
            echo "Run with --help for usage info."
            exit 1
            ;;
    esac
done

# ── Setup ───────────────────────────────────────────────────────────
LOG_DIR="$HOME/turtlebot3_logs"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
LOG_PREFIX="${LOG_DIR}/${TIMESTAMP}"
PIDS=()

mkdir -p "$LOG_DIR"

# Source ROS2
if [ -f /opt/ros/humble/setup.bash ]; then
    source /opt/ros/humble/setup.bash
else
    echo -e "${RED}[ERROR] ROS2 Humble not found at /opt/ros/humble/setup.bash${NC}"
    echo "Install ROS2 Humble first: https://docs.ros.org/en/humble/Installation.html"
    exit 1
fi

# Source workspace (if it exists)
if [ -f "$HOME/turtlebot3_ws/install/setup.bash" ]; then
    source "$HOME/turtlebot3_ws/install/setup.bash"
fi

# Set TurtleBot3 model
export TURTLEBOT3_MODEL=waffle_pi

# Get robot IP
ROBOT_IP=$(hostname -I | awk '{print $1}')

# ── Cleanup Trap ────────────────────────────────────────────────────
cleanup() {
    echo ""
    echo -e "${YELLOW}[SHUTDOWN] Stopping all nodes...${NC}"
    for pid in "${PIDS[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
            kill -SIGINT "$pid" 2>/dev/null
        fi
    done
    # Give nodes a moment to shut down gracefully
    sleep 2
    for pid in "${PIDS[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
            kill -SIGKILL "$pid" 2>/dev/null
        fi
    done
    echo -e "${GREEN}[SHUTDOWN] All nodes stopped.${NC}"
    echo -e "Logs saved in: ${CYAN}${LOG_PREFIX}_*.log${NC}"
    exit 0
}

trap cleanup SIGINT SIGTERM

# ── Health Check Helper ─────────────────────────────────────────────
check_process() {
    local pid=$1
    local name=$2
    if kill -0 "$pid" 2>/dev/null; then
        echo -e "  ${GREEN}OK${NC}  $name (PID: $pid)"
        return 0
    else
        echo -e "  ${RED}FAIL${NC}  $name failed to start! Check log: ${LOG_PREFIX}_${name}.log"
        return 1
    fi
}

# ── Banner ──────────────────────────────────────────────────────────
echo -e "${CYAN}"
echo "╔══════════════════════════════════════════════════════════╗"
echo "║       TurtleBot3 Waffle Pi — ROS2 Launch Script        ║"
echo "╚══════════════════════════════════════════════════════════╝"
echo -e "${NC}"
echo -e "  Robot IP:     ${BOLD}${ROBOT_IP}${NC}"
echo -e "  Model:        ${BOLD}waffle_pi${NC}"
echo -e "  Logs:         ${CYAN}${LOG_DIR}/${NC}"
echo -e "  SLAM:         $([ "$LAUNCH_SLAM" = true ] && echo -e "${GREEN}ON${NC}" || echo -e "${YELLOW}SKIP${NC}")"
echo -e "  Nav2:         $([ "$LAUNCH_NAV" = true ] && echo -e "${GREEN}ON${NC}" || echo -e "${YELLOW}SKIP${NC}")"
echo ""

# ── 1. Rosbridge ────────────────────────────────────────────────────
echo -e "${BOLD}[1/4] Starting rosbridge_suite...${NC}"
ros2 launch rosbridge_server rosbridge_websocket_launch.xml \
    > "${LOG_PREFIX}_rosbridge.log" 2>&1 &
PIDS+=($!)
sleep 3
check_process ${PIDS[-1]} "rosbridge"

# ── 2. TurtleBot3 Bringup ──────────────────────────────────────────
echo -e "${BOLD}[2/4] Starting TurtleBot3 bringup (sensors + motors)...${NC}"
ros2 launch turtlebot3_bringup robot.launch.py \
    > "${LOG_PREFIX}_bringup.log" 2>&1 &
PIDS+=($!)
sleep 5
check_process ${PIDS[-1]} "bringup"

# ── 3. SLAM ────────────────────────────────────────────────────────
if [ "$LAUNCH_SLAM" = true ]; then
    if [ "$USE_CARTOGRAPHER" = true ]; then
        echo -e "${BOLD}[3/4] Starting Cartographer SLAM...${NC}"
        ros2 launch turtlebot3_cartographer cartographer.launch.py use_sim_time:=false \
            > "${LOG_PREFIX}_slam.log" 2>&1 &
    else
        echo -e "${BOLD}[3/4] Starting SLAM Toolbox...${NC}"
        ros2 launch slam_toolbox online_async_launch.py use_sim_time:=false \
            > "${LOG_PREFIX}_slam.log" 2>&1 &
    fi
    PIDS+=($!)
    sleep 4
    check_process ${PIDS[-1]} "slam"
else
    echo -e "${YELLOW}[3/4] SLAM skipped (--no-slam)${NC}"
fi

# ── 4. Nav2 ─────────────────────────────────────────────────────────
if [ "$LAUNCH_NAV" = true ]; then
    echo -e "${BOLD}[4/4] Starting Nav2 navigation stack...${NC}"
    ros2 launch turtlebot3_navigation2 navigation2.launch.py use_sim_time:=false \
        > "${LOG_PREFIX}_nav2.log" 2>&1 &
    PIDS+=($!)
    sleep 5
    check_process ${PIDS[-1]} "nav2"
else
    echo -e "${YELLOW}[4/4] Nav2 skipped (--no-nav)${NC}"
fi

# ── Summary ─────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║              All nodes launched successfully!           ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  ${BOLD}Robot IP:${NC}        ${ROBOT_IP}"
echo -e "  ${BOLD}Rosbridge:${NC}       ws://${ROBOT_IP}:9090"
echo -e "  ${BOLD}Running PIDs:${NC}    ${PIDS[*]}"
echo ""
echo -e "  ${CYAN}On your PC, run the web app and connect to: ${BOLD}${ROBOT_IP}${NC}"
echo -e "  ${CYAN}Web app URL: ${BOLD}http://localhost:8000${NC}"
echo ""
echo -e "  ${BOLD}View logs:${NC}"
echo -e "    tail -f ${LOG_PREFIX}_rosbridge.log"
echo -e "    tail -f ${LOG_PREFIX}_bringup.log"
[ "$LAUNCH_SLAM" = true ] && echo -e "    tail -f ${LOG_PREFIX}_slam.log"
[ "$LAUNCH_NAV" = true ]  && echo -e "    tail -f ${LOG_PREFIX}_nav2.log"
echo ""
echo -e "  Press ${RED}Ctrl+C${NC} to stop all nodes"
echo ""

# Wait for all background processes
wait
