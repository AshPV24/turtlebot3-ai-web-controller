#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 Waffle Pi — Stop All Nodes
#  Run this ON THE TURTLEBOT to gracefully shut down everything.
#
#  Usage:
#    bash robot_stop.sh
#    ssh ubuntu@<ROBOT_IP> "bash ~/turtlebot3_app/robot_stop.sh"
# ══════════════════════════════════════════════════════════════════════

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

echo -e "${CYAN}"
echo "╔══════════════════════════════════════════════════════════╗"
echo "║       TurtleBot3 — Stopping All Nodes                  ║"
echo "╚══════════════════════════════════════════════════════════╝"
echo -e "${NC}"

# Source ROS2 so we can use ros2 commands
if [ -f /opt/ros/humble/setup.bash ]; then
    source /opt/ros/humble/setup.bash
fi

KILLED=0

# ── 1. Kill tmux session if running ────────────────────────────────
if tmux has-session -t "turtlebot" 2>/dev/null; then
    echo -e "${YELLOW}[1] Killing tmux session 'turtlebot'...${NC}"
    tmux kill-session -t "turtlebot"
    echo -e "  ${GREEN}Done${NC}"
    KILLED=$((KILLED + 1))
else
    echo -e "[1] No tmux session 'turtlebot' found (OK)"
fi

# ── 2. Kill ROS2 launch processes ──────────────────────────────────
echo -e "${YELLOW}[2] Stopping ROS2 launch processes...${NC}"

# Find and kill all ros2 launch processes
ROS_PIDS=$(pgrep -f "ros2 launch" 2>/dev/null)
if [ -n "$ROS_PIDS" ]; then
    echo "$ROS_PIDS" | while read pid; do
        PROC_NAME=$(ps -p "$pid" -o args= 2>/dev/null | head -c 80)
        echo -e "  Stopping PID $pid: ${CYAN}${PROC_NAME}${NC}"
        kill -SIGINT "$pid" 2>/dev/null
        KILLED=$((KILLED + 1))
    done
    sleep 2

    # Force kill any survivors
    REMAINING=$(pgrep -f "ros2 launch" 2>/dev/null)
    if [ -n "$REMAINING" ]; then
        echo -e "  ${YELLOW}Force-killing remaining processes...${NC}"
        echo "$REMAINING" | xargs kill -9 2>/dev/null
    fi
else
    echo "  No ros2 launch processes found (OK)"
fi

# ── 3. Kill rosbridge specifically ─────────────────────────────────
ROSBRIDGE_PIDS=$(pgrep -f "rosbridge" 2>/dev/null)
if [ -n "$ROSBRIDGE_PIDS" ]; then
    echo -e "${YELLOW}[3] Stopping rosbridge...${NC}"
    echo "$ROSBRIDGE_PIDS" | xargs kill -SIGINT 2>/dev/null
    sleep 1
    echo -e "  ${GREEN}Done${NC}"
else
    echo "[3] No rosbridge process found (OK)"
fi

# ── 4. Kill any remaining ROS2 daemon ──────────────────────────────
echo -e "${YELLOW}[4] Cleaning up ROS2 daemon...${NC}"
ros2 daemon stop 2>/dev/null
echo -e "  ${GREEN}Done${NC}"

# ── 5. Send zero velocity (safety stop) ────────────────────────────
echo -e "${YELLOW}[5] Sending emergency stop (zero velocity)...${NC}"
# This may fail if roscore is already down, which is fine
ros2 topic pub --once /cmd_vel geometry_msgs/msg/Twist \
    "{linear: {x: 0.0, y: 0.0, z: 0.0}, angular: {x: 0.0, y: 0.0, z: 0.0}}" \
    2>/dev/null && echo -e "  ${GREEN}Stop command sent${NC}" \
    || echo -e "  ${YELLOW}Could not send (nodes already stopped)${NC}"

# ── Summary ─────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║              All nodes stopped!                         ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""

# Show if anything is still running
REMAINING_NODES=$(pgrep -f "ros2" 2>/dev/null | wc -l)
if [ "$REMAINING_NODES" -gt 0 ]; then
    echo -e "${YELLOW}Note: $REMAINING_NODES ros2-related process(es) still running.${NC}"
    echo -e "Run ${CYAN}pgrep -af ros2${NC} to see them."
else
    echo -e "  ${GREEN}Clean shutdown confirmed. No ROS2 processes remaining.${NC}"
fi
echo ""
