#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 — Phase 1: CORE
#  Starts: Bringup (LiDAR + motors) → Rosbridge → Backend
#
#  Run this first. Confirm the LiDAR blue light is spinning,
#  then run:  bash ~/turtlebot3_app/start2_apps.sh
# ══════════════════════════════════════════════════════════════════════

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'

SESSION="turtlebot"
SETUP="source /opt/ros/humble/setup.bash && source ~/turtlebot3_ws/install/setup.bash && export TURTLEBOT3_MODEL=waffle_pi && export LDS_MODEL=LDS-02 && export ROS_DOMAIN_ID=0 && export ROS_LOCALHOST_ONLY=0"
ROBOT_IP=$(hostname -I | awk '{print $1}')

# ── Kill any old session + stale processes ─────────────────────────────
echo -e "${CYAN}[1/4] Cleanup...${NC}"
tmux kill-session -t "$SESSION" 2>/dev/null || true
sleep 1
pkill -f "ros2 launch" 2>/dev/null || true
pkill -f "ros2 run" 2>/dev/null || true
pkill -f "rosbridge" 2>/dev/null || true
pkill -f "turtlebot3_node" 2>/dev/null || true
pkill -f "ld08_driver" 2>/dev/null || true
pkill -f "uvicorn" 2>/dev/null || true
sleep 2

STALE=$(ls /dev/shm/fastrtps_* /dev/shm/sem.fastrtps_* 2>/dev/null | wc -l)
if [ "$STALE" -gt 0 ]; then
    sudo rm -f /dev/shm/fastrtps_* /dev/shm/sem.fastrtps_*
    echo -e "  ${YELLOW}Removed $STALE stale FastRTPS shm files${NC}"
else
    echo -e "  ${GREEN}shm clean${NC}"
fi

# ── Create tmux session (3 panes for phase 1) ─────────────────────────
echo -e "${CYAN}[2/4] Creating session...${NC}"
tmux new-session  -d -s "$SESSION" -n "core" -x 220 -y 55
tmux split-window -t "$SESSION:0.0" -h
tmux split-window -t "$SESSION:0.0" -v

tmux set-option -t "$SESSION" pane-border-status top
tmux set-option -t "$SESSION" pane-border-format " #[bold]#{pane_title}#[default] "
tmux set-option -g -t "$SESSION" mouse on
tmux set-option -g -t "$SESSION" status-style "bg=#0d1b2a,fg=#00e5b0"
tmux set-option -g -t "$SESSION" status-left "#[fg=#060b14,bg=#00e5b0,bold] TB3 CORE #[default] "
tmux set-option -g -t "$SESSION" status-right "#[fg=#445566] $ROBOT_IP  %H:%M "

tmux select-pane -t "$SESSION:0.0" -T "1: BRINGUP"
tmux select-pane -t "$SESSION:0.1" -T "2: ROSBRIDGE"
tmux select-pane -t "$SESSION:0.2" -T "3: BACKEND :8000"

# ── Start Bringup ──────────────────────────────────────────────────────
echo -e "${CYAN}[3/4] Starting Bringup (LiDAR + motors)...${NC}"
tmux send-keys -t "$SESSION:0.0" \
    "$SETUP && echo '[BRINGUP] Starting...' && ros2 launch turtlebot3_bringup robot.launch.py" Enter

echo -e "  Waiting 15s for LiDAR to fully spin up..."
sleep 15

# Check for LDS-02 started message
BU_OK=$(tmux capture-pane -t "$SESSION:0.0" -p | grep -c "LDS-02 started successfully")
MOTORS_OK=$(tmux capture-pane -t "$SESSION:0.0" -p | grep -c "diff_drive_controller.*Run")
if [ "$BU_OK" -gt 0 ] && [ "$MOTORS_OK" -gt 0 ]; then
    echo -e "  ${GREEN}Bringup OK — LiDAR driver started, motors running${NC}"
else
    echo -e "  ${YELLOW}WARNING: Bringup may not be fully ready — check pane 1${NC}"
fi

# ── Start Rosbridge ────────────────────────────────────────────────────
echo -e "${CYAN}[4/4] Starting Rosbridge + Backend...${NC}"
tmux send-keys -t "$SESSION:0.1" \
    "$SETUP && echo '[ROSBRIDGE] Starting...' && ros2 launch rosbridge_server rosbridge_websocket_launch.xml" Enter

# Wait for port 9090
for i in $(seq 1 15); do
    sleep 1
    if ss -tlnp 2>/dev/null | grep -q ':9090'; then
        echo -e "  ${GREEN}Rosbridge up (${i}s)${NC}"
        break
    fi
done

# Start backend
tmux send-keys -t "$SESSION:0.2" \
    "cd $HOME/turtlebot3_app/backend && echo '[BACKEND] Starting on :8000...' && $HOME/.local/bin/uvicorn main:app --host localhost --port 8000" Enter

sleep 4
BE_OK=$(ss -tlnp 2>/dev/null | grep -c ':8000')
[ "$BE_OK" -gt 0 ] && echo -e "  ${GREEN}Backend up :8000${NC}" || echo -e "  ${YELLOW}Backend starting...${NC}"

# ── Done ───────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║  Phase 1 complete — CORE services running               ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""
echo "  Dashboard : http://$ROBOT_IP:8000"
echo "  Rosbridge : ws://$ROBOT_IP:9090"
echo ""
echo -e "  ${YELLOW}CHECK: Is the LiDAR blue light spinning?${NC}"
echo "  If YES → run:  bash ~/turtlebot3_app/start2_apps.sh [--slam] [--servo] [--audio]"
echo "  If NO  → run:  bash ~/turtlebot3_app/start1_core.sh  (retry)"
echo ""

tmux select-pane -t "$SESSION:0.0"
tmux attach-session -t "$SESSION"
