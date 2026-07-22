#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 Web App — PC-side tmux Script
#  Run this ON YOUR PC (not the robot) to start the web server.
#
#  Usage:
#    bash pc_tmux.sh
#    bash pc_tmux.sh --robot-ip robot.local      # set robot hostname upfront
#    bash pc_tmux.sh --kill                        # stop the session
#
#  Layout:
#  ┌──────────────────────┬───────────────────┐
#  │   [1] web server     │  [2] robot logs   │
#  ├──────────────────────┤  (ssh tail)        │
#  │   [3] monitor        │                   │
#  └──────────────────────┴───────────────────┘
# ══════════════════════════════════════════════════════════════════════

SESSION="tb3-webserver"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
BACKEND_DIR="$PROJECT_DIR/backend"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

ROBOT_IP=""
PORT=8000

# ── Parse Args ───────────────────────────────────────────────────────
for arg in "$@"; do
    case "$arg" in
        --robot-ip=*) ROBOT_IP="${arg#*=}" ;;
        --robot-ip)   shift; ROBOT_IP="$1" ;;
        --port=*)     PORT="${arg#*=}" ;;
        --kill)
            tmux has-session -t "$SESSION" 2>/dev/null && \
                tmux kill-session -t "$SESSION" && \
                echo -e "${GREEN}Session '$SESSION' killed.${NC}" || \
                echo "No session '$SESSION' found."
            exit 0
            ;;
        --help|-h)
            grep "^#  " "$0" | head -15 | sed 's/^#  //'
            exit 0
            ;;
    esac
done

# ── Preflight ────────────────────────────────────────────────────────
if ! command -v tmux &>/dev/null; then
    echo -e "${RED}[ERROR] tmux not installed.${NC}"
    echo "  macOS:  brew install tmux"
    echo "  Linux:  sudo apt install tmux"
    echo "  Windows: use WSL or Git Bash with tmux"
    exit 1
fi

if ! command -v python3 &>/dev/null; then
    echo -e "${RED}[ERROR] python3 not found.${NC}"
    exit 1
fi

if [ ! -f "$BACKEND_DIR/requirements.txt" ]; then
    echo -e "${RED}[ERROR] backend/ not found at $BACKEND_DIR${NC}"
    exit 1
fi

# Kill existing
tmux has-session -t "$SESSION" 2>/dev/null && tmux kill-session -t "$SESSION"

# ── Virtual Environment ──────────────────────────────────────────────
VENV_DIR="$PROJECT_DIR/.venv"
if [ ! -d "$VENV_DIR" ]; then
    echo -e "${CYAN}[Setup] Creating Python virtual environment...${NC}"
    python3 -m venv "$VENV_DIR"
fi
source "$VENV_DIR/bin/activate"
pip install -r "$BACKEND_DIR/requirements.txt" --quiet

# ── Pane 1 — Web Server ──────────────────────────────────────────────
tmux new-session -d -s "$SESSION" -n "webserver" -x 200 -y 50 \
    "bash -c '
        source \"$VENV_DIR/bin/activate\" 2>/dev/null || true
        cd \"$BACKEND_DIR\"
        echo \"\"
        echo \"  ╔══════════════════════════════════════════════════╗\"
        echo \"  ║  🌐  TurtleBot3 Web Server                      ║\"
        echo \"  ╚══════════════════════════════════════════════════╝\"
        echo \"\"
        echo \"  URL: http://localhost:${PORT}\"
        echo \"  Connect robot at: ${ROBOT_IP:-<robot-ip>}:9090\"
        echo \"\"
        python3 main.py
        echo \"\"
        echo \"  [Server] Stopped. Press Enter.\"
        read'"

# ── Pane 2 — SSH Robot Log Tail (right column) ───────────────────────
ROBOT_LOG_CMD="echo 'Enter robot IP to tail logs (or press Enter to skip):' && read -r RHOST"
ROBOT_LOG_CMD+=" && if [ -n \"\$RHOST\" ]; then"
ROBOT_LOG_CMD+="     ssh ubuntu@\$RHOST 'tail -f \$(ls -t ~/turtlebot3_logs/*.log 2>/dev/null | head -4)' 2>/dev/null || echo '[SSH] Could not connect to \$RHOST';"
ROBOT_LOG_CMD+=" else echo '[Robot Logs] Skipped. Reattach pane and enter IP when ready.'; bash; fi"

if [ -n "$ROBOT_IP" ]; then
    ROBOT_LOG_CMD="ssh ubuntu@${ROBOT_IP} 'tail -f \$(ls -t ~/turtlebot3_logs/*.log 2>/dev/null | head -4)' 2>/dev/null || (echo '[SSH] Connection failed — retrying in 5s' && sleep 5 && bash)"
fi

tmux split-window -t "$SESSION:0.0" -h \
    "bash -c '
        echo \"\"
        echo \"  ╔══════════════════════════════════════════════════╗\"
        echo \"  ║  📋  Robot Log Viewer (SSH tail)                ║\"
        echo \"  ╚══════════════════════════════════════════════════╝\"
        echo \"\"
        ${ROBOT_LOG_CMD}
    '"

# ── Pane 3 — Local Monitor (bottom left) ─────────────────────────────
tmux select-pane -t "$SESSION:0.0"
tmux split-window -t "$SESSION:0.0" -v -p 25 \
    "bash -c '
        echo \"\"
        echo \"  ╔══════════════════════════════════════════════════╗\"
        echo \"  ║  📊  Web Server Monitor                         ║\"
        echo \"  ╚══════════════════════════════════════════════════╝\"
        echo \"\"
        while true; do
            PID=\$(pgrep -f \"uvicorn\\|main.py\" 2>/dev/null | head -1);
            if [ -n \"\$PID\" ]; then
                CPU=\$(ps -p \"\$PID\" -o %cpu= 2>/dev/null | xargs);
                MEM=\$(ps -p \"\$PID\" -o rss= 2>/dev/null | awk \"{printf \\\"%.1f MB\\\", \\\$1/1024}\");
                STATUS=\"${GREEN}RUNNING${NC} (PID: \$PID)\";
            else
                STATUS=\"${RED}STOPPED${NC}\";
                CPU=\"-\"; MEM=\"-\";
            fi
            # Check if port is open
            if command -v nc &>/dev/null; then
                nc -z localhost ${PORT} 2>/dev/null && \
                    PORT_ST=\"${GREEN}OPEN${NC}\" || PORT_ST=\"${RED}CLOSED${NC}\";
            else
                PORT_ST=\"?\";
            fi
            ROBOT_STATUS=\"${YELLOW}Not checked${NC}\";
            if [ -n \"${ROBOT_IP}\" ]; then
                ping -c1 -W1 \"${ROBOT_IP}\" &>/dev/null && \
                    ROBOT_STATUS=\"${GREEN}Reachable${NC}\" || ROBOT_STATUS=\"${RED}Unreachable${NC}\";
            fi
            clear
            echo \"\"
            echo -e \"  Web Server: \$STATUS\"
            echo -e \"  CPU: \${CPU}%   Memory: \$MEM\"
            echo -e \"  Port ${PORT}: \$PORT_ST\"
            echo -e \"  Robot (${ROBOT_IP:-?}): \$ROBOT_STATUS\"
            echo \"  Last check: \$(date +%H:%M:%S)\"
            sleep 4
        done
    '"

# ── Tmux Appearance ──────────────────────────────────────────────────
tmux set-option -g -t "$SESSION" mouse on
tmux set-option -g -t "$SESSION" status-style "bg=#0d1b2a,fg=#00e5b0"
tmux set-option -g -t "$SESSION" status-left \
    "#[fg=#060b14,bg=#00e5b0,bold] 🌐 TB3 WEB APP #[fg=#00e5b0,bg=#0d1b2a,nobold] "
tmux set-option -g -t "$SESSION" status-right \
    "#[fg=#445566] localhost:${PORT} #[fg=#00e5b0]│#[fg=#445566] robot:${ROBOT_IP:-?} #[fg=#00e5b0]│#[fg=#445566] %H:%M "
tmux set-option -g -t "$SESSION" status-right-length 60
tmux set-option -g -t "$SESSION" pane-border-style "fg=#1e3a5f"
tmux set-option -g -t "$SESSION" pane-active-border-style "fg=#00e5b0"
tmux set-option -g -t "$SESSION" pane-border-status top
tmux set-option -g -t "$SESSION" pane-border-format \
    " #[bold]#{?pane_active,#[fg=#00e5b0],#[fg=#445566]} #{pane_title} #[default]"

tmux select-pane -t "$SESSION:0.0" -T " WEB SERVER │ :${PORT}"
tmux select-pane -t "$SESSION:0.1" -T " ROBOT LOGS │ SSH tail"
tmux select-pane -t "$SESSION:0.2" -T " MONITOR"

tmux select-pane -t "$SESSION:0.0"

echo -e "${CYAN}"
echo "╔═══════════════════════════════════════════════════════════╗"
echo "║     TurtleBot3 Web Server — tmux session started         ║"
echo "╠═══════════════════════════════════════════════════════════╣"
echo -e "║  Web App:   http://localhost:${PORT}                        ║"
echo -e "║  Robot:     ${ROBOT_IP:-<not set>}:9090                             ║"
echo "║                                                           ║"
echo "║  Ctrl+B → arrows    Switch panes                         ║"
echo "║  Ctrl+B → z         Zoom pane (fullscreen)               ║"
echo "║  Ctrl+B → d         Detach (keeps running)               ║"
echo "║  bash pc_tmux.sh --kill    Stop everything               ║"
echo "╚═══════════════════════════════════════════════════════════╝"
echo -e "${NC}"

tmux attach-session -t "$SESSION"
