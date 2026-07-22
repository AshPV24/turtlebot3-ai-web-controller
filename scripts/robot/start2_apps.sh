#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 — Phase 2: APPS
#  Starts: SLAM → optional Nav2 / Servo / Audio
#
#  Run AFTER start1_core.sh and after confirming LiDAR is spinning.
#
#  Usage:
#    bash ~/turtlebot3_app/start2_apps.sh              # SLAM only
#    bash ~/turtlebot3_app/start2_apps.sh --servo      # SLAM + tray servo
#    bash ~/turtlebot3_app/start2_apps.sh --head       # SLAM + ESP32 head-servo bridge
#    bash ~/turtlebot3_app/start2_apps.sh --audio      # SLAM + speaker+mic
#    bash ~/turtlebot3_app/start2_apps.sh --nav        # SLAM + Nav2
#    bash ~/turtlebot3_app/start2_apps.sh --no-slam    # skip SLAM
#    bash ~/turtlebot3_app/start2_apps.sh --servo --head --audio  # all extras
# ══════════════════════════════════════════════════════════════════════

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'

SESSION="turtlebot"
SETUP="source /opt/ros/humble/setup.bash && source ~/turtlebot3_ws/install/setup.bash && export TURTLEBOT3_MODEL=waffle_pi && export LDS_MODEL=LDS-02 && export ROS_DOMAIN_ID=0 && export ROS_LOCALHOST_ONLY=0"
SLAM_CONFIG="$HOME/turtlebot3_app/configs/slam_toolbox_params.yaml"

# ── Flags ──────────────────────────────────────────────────────────────
LAUNCH_SLAM=true
LAUNCH_NAV=false
LAUNCH_SERVO=false
LAUNCH_HEAD=false
LAUNCH_AUDIO=false

for arg in "$@"; do
    case "$arg" in
        --servo)   LAUNCH_SERVO=true ;;
        --head)    LAUNCH_HEAD=true ;;
        --audio)   LAUNCH_AUDIO=true ;;
        --nav)     LAUNCH_NAV=true ;;
        --no-slam) LAUNCH_SLAM=false ;;
    esac
done

# ── Verify Phase 1 is running ──────────────────────────────────────────
if ! tmux has-session -t "$SESSION" 2>/dev/null; then
    echo -e "${YELLOW}ERROR: No tmux session found. Run start1_core.sh first.${NC}"
    exit 1
fi

if ! ss -tlnp 2>/dev/null | grep -q ':9090'; then
    echo -e "${YELLOW}ERROR: Rosbridge not on :9090. Run start1_core.sh first.${NC}"
    exit 1
fi

if ! pgrep -f turtlebot3_node > /dev/null; then
    echo -e "${YELLOW}ERROR: Bringup not running. Run start1_core.sh first.${NC}"
    exit 1
fi

echo -e "${GREEN}Phase 1 verified — bringup + rosbridge running${NC}"
echo ""

# ── Expand tmux session with new panes ────────────────────────────────
# Add panes 3,4,5 to the existing session
tmux split-window -t "$SESSION:0.1" -v
tmux split-window -t "$SESSION:0.1" -v
tmux split-window -t "$SESSION:0.3" -v

tmux select-pane -t "$SESSION:0.3" -T "4: SLAM"
tmux select-pane -t "$SESSION:0.4" -T "5: NAV2/EXTRA"
tmux select-pane -t "$SESSION:0.5" -T "6: SERVO/HEAD/AUDIO"

# ── SLAM ──────────────────────────────────────────────────────────────
if [ "$LAUNCH_SLAM" = true ]; then
    echo -e "${CYAN}Starting SLAM...${NC}"
    tmux send-keys -t "$SESSION:0.3" \
        "$SETUP && echo '[SLAM] Starting...' && ros2 launch slam_toolbox online_async_launch.py use_sim_time:=false slam_params_file:=$SLAM_CONFIG" Enter
    sleep 6
    SLAM_OK=$(tmux capture-pane -t "$SESSION:0.3" -p | grep -c "CeresSolver")
    [ "$SLAM_OK" -gt 0 ] && echo -e "  ${GREEN}SLAM up${NC}" || echo -e "  ${YELLOW}SLAM starting...${NC}"
else
    tmux send-keys -t "$SESSION:0.3" "echo '[SLAM] Skipped'" Enter
    echo -e "  SLAM skipped"
fi

# ── Nav2 ──────────────────────────────────────────────────────────────
if [ "$LAUNCH_NAV" = true ]; then
    echo -e "${CYAN}Starting Nav2...${NC}"
    tmux send-keys -t "$SESSION:0.4" \
        "$SETUP && echo '[NAV2] Starting...' && ros2 launch turtlebot3_navigation2 navigation2.launch.py use_sim_time:=false" Enter
else
    tmux send-keys -t "$SESSION:0.4" "echo '[NAV2] Skipped — pass --nav to enable'" Enter
fi

# ── Servo / Head / Audio ────────────────────────────────────────────────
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
    echo -e "${CYAN}Starting $LABEL...${NC}"
    tmux select-pane -t "$SESSION:0.5" -T "6: $LABEL"
    CMD_LINE=""
    for c in "${EXTRA_CMDS[@]}"; do CMD_LINE="$CMD_LINE$c & "; done
    tmux send-keys -t "$SESSION:0.5" "$SETUP && ${CMD_LINE}wait" Enter
else
    tmux send-keys -t "$SESSION:0.5" "echo '[EXTRAS] None — pass --servo, --head, and/or --audio to enable'" Enter
fi

# ── Done ───────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║  Phase 2 complete — all apps running                    ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""
ROBOT_IP=$(hostname -I | awk '{print $1}')
echo "  Dashboard : http://$ROBOT_IP:8000"
echo ""
echo "  tmux controls:"
echo "    Ctrl+B arrows   Switch pane"
echo "    Ctrl+B z        Fullscreen toggle"
echo "    Ctrl+B d        Detach (keeps running)"
echo "    tmux attach -t $SESSION    Reattach"
echo ""

tmux select-pane -t "$SESSION:0.3"
tmux attach-session -t "$SESSION"
