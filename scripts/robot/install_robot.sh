#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 Waffle Pi — One-Shot Installation Script
#  Run this ONCE on the TurtleBot via SSH to install all dependencies.
#
#  Usage:
#    ssh ubuntu@<ROBOT_IP>
#    bash install_robot.sh
#
#  What it does:
#    1. Verifies Ubuntu 22.04 + ROS2 Humble
#    2. Installs TurtleBot3 packages, rosbridge, slam_toolbox, nav2
#    3. Builds the workspace
#    4. Writes persistent environment variables to ~/.bashrc
#    5. Copies launch scripts to ~/turtlebot3_app/
# ══════════════════════════════════════════════════════════════════════

set -e  # Exit on any error

# ── Colors ──────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BLUE='\033[0;34m'
BOLD='\033[1m'
NC='\033[0m'

PASS="${GREEN}✓${NC}"
FAIL="${RED}✗${NC}"
WARN="${YELLOW}!${NC}"
INFO="${CYAN}→${NC}"

# ── Banner ──────────────────────────────────────────────────────────
echo -e "${CYAN}"
echo "╔═══════════════════════════════════════════════════════════╗"
echo "║    TurtleBot3 Waffle Pi — Full Installation Script       ║"
echo "║    Ubuntu 22.04 + ROS2 Humble                            ║"
echo "╚═══════════════════════════════════════════════════════════╝"
echo -e "${NC}"

ROBOT_IP=$(hostname -I | awk '{print $1}')
echo -e "  Robot IP:  ${BOLD}${ROBOT_IP}${NC}"
echo -e "  User:      ${BOLD}$(whoami)${NC}"
echo -e "  Home:      ${BOLD}${HOME}${NC}"
echo ""

# ── Step 0: Preflight Checks ────────────────────────────────────────
echo -e "${BOLD}[0/7] Preflight checks...${NC}"

# OS Check
OS_VER=$(lsb_release -rs 2>/dev/null || echo "unknown")
if [[ "$OS_VER" == "22.04" ]]; then
    echo -e "  $PASS Ubuntu 22.04 detected"
else
    echo -e "  $WARN Ubuntu version: $OS_VER (expected 22.04, proceed with caution)"
fi

# ROS2 check
if [ -f /opt/ros/humble/setup.bash ]; then
    echo -e "  $PASS ROS2 Humble found at /opt/ros/humble"
    source /opt/ros/humble/setup.bash
else
    echo -e "  $FAIL ROS2 Humble NOT found!"
    echo ""
    echo -e "${YELLOW}  Install ROS2 Humble first:${NC}"
    echo "  https://docs.ros.org/en/humble/Installation/Ubuntu-Install-Debians.html"
    echo ""
    echo "  Quick install (desktop-full):"
    echo "    sudo apt install software-properties-common"
    echo "    sudo add-apt-repository universe"
    echo "    sudo curl -sSL https://raw.githubusercontent.com/ros/rosdistro/master/ros.key \\"
    echo "         -o /usr/share/keyrings/ros-archive-keyring.gpg"
    echo "    echo \"deb [arch=\$(dpkg --print-architecture) \\"
    echo "         signed-by=/usr/share/keyrings/ros-archive-keyring.gpg] \\"
    echo "         http://packages.ros.org/ros2/ubuntu \$(. /etc/os-release && echo \$UBUNTU_CODENAME) main\" \\"
    echo "         | sudo tee /etc/apt/sources.list.d/ros2.list"
    echo "    sudo apt update && sudo apt install ros-humble-desktop-full"
    exit 1
fi

# Internet check
if ping -c 1 packages.ros.org &> /dev/null; then
    echo -e "  $PASS Internet connectivity OK"
else
    echo -e "  $FAIL No internet connectivity — required for apt packages"
    exit 1
fi

# tmux check (install if missing)
if ! command -v tmux &> /dev/null; then
    echo -e "  $WARN tmux not found — installing..."
    sudo apt-get install -y tmux > /dev/null
fi
echo -e "  $PASS tmux $(tmux -V | cut -d' ' -f2)"

echo ""

# ── Step 1: Update System ────────────────────────────────────────────
echo -e "${BOLD}[1/7] Updating system packages...${NC}"
sudo apt-get update -q
echo -e "  $PASS System updated"
echo ""

# ── Step 2: Install ROS2 TurtleBot3 Packages ─────────────────────────
echo -e "${BOLD}[2/7] Installing TurtleBot3 + Nav2 + SLAM packages...${NC}"

PKGS=(
    # TurtleBot3 core
    "ros-humble-turtlebot3"
    "ros-humble-turtlebot3-bringup"
    "ros-humble-turtlebot3-description"
    "ros-humble-turtlebot3-navigation2"
    "ros-humble-turtlebot3-cartographer"
    # Nav2 full stack
    "ros-humble-navigation2"
    "ros-humble-nav2-bringup"
    "ros-humble-nav2-lifecycle-manager"
    # SLAM
    "ros-humble-slam-toolbox"
    "ros-humble-cartographer-ros"
    # ROS Bridge (web ↔ ROS)
    "ros-humble-rosbridge-suite"
    "ros-humble-rosbridge-server"
    # Teleop
    "ros-humble-teleop-twist-keyboard"
    # Utilities
    "ros-humble-rmw-fastrtps-cpp"
    "ros-humble-diagnostic-updater"
    "python3-colcon-common-extensions"
    "python3-rosdep"
)

for pkg in "${PKGS[@]}"; do
    if dpkg -l | grep -q "^ii  $pkg "; then
        echo -e "  $PASS $pkg (already installed)"
    else
        echo -ne "  ${INFO} Installing $pkg..."
        if sudo apt-get install -y "$pkg" -q > /dev/null 2>&1; then
            echo -e " ${GREEN}done${NC}"
        else
            echo -e " ${RED}FAILED${NC} (non-fatal, continuing)"
        fi
    fi
done
echo ""

# ── Step 3: Initialize rosdep ────────────────────────────────────────
echo -e "${BOLD}[3/7] Initializing rosdep...${NC}"
if [ ! -f /etc/ros/rosdep/sources.list.d/20-default.list ]; then
    sudo rosdep init 2>/dev/null || true
fi
rosdep update 2>/dev/null || true
echo -e "  $PASS rosdep ready"
echo ""

# ── Step 4: Create / Build Workspace ────────────────────────────────
echo -e "${BOLD}[4/7] Setting up TurtleBot3 workspace...${NC}"
WS="$HOME/turtlebot3_ws"
mkdir -p "$WS/src"

# Clone turtlebot3 if not present
if [ ! -d "$WS/src/turtlebot3" ]; then
    echo -e "  ${INFO} Cloning turtlebot3 packages..."
    cd "$WS/src"
    git clone -b humble-devel https://github.com/ROBOTIS-GIT/turtlebot3.git --depth=1 --quiet
    git clone -b humble-devel https://github.com/ROBOTIS-GIT/turtlebot3_msgs.git --depth=1 --quiet
    echo -e "  $PASS Cloned turtlebot3 & turtlebot3_msgs"
else
    echo -e "  $PASS Workspace already cloned"
fi

# Build
echo -e "  ${INFO} Building workspace (this may take 2-3 minutes)..."
cd "$WS"
source /opt/ros/humble/setup.bash
rosdep install --from-paths src --ignore-src -r -y -q 2>/dev/null || true
colcon build --symlink-install --cmake-args -DCMAKE_BUILD_TYPE=Release \
    --event-handlers console_cohesion+ > /tmp/colcon_build.log 2>&1

if [ $? -eq 0 ]; then
    echo -e "  $PASS Workspace built successfully"
else
    echo -e "  $WARN Build had warnings — check /tmp/colcon_build.log"
fi
echo ""

# ── Step 5: Environment Variables in ~/.bashrc ───────────────────────
echo -e "${BOLD}[5/7] Writing environment variables to ~/.bashrc...${NC}"

BASHRC_MARKER="# === TurtleBot3 Web App Setup ==="

if grep -q "$BASHRC_MARKER" "$HOME/.bashrc"; then
    echo -e "  $WARN Environment block already in ~/.bashrc — skipping (edit manually if needed)"
else
    cat >> "$HOME/.bashrc" << 'ENVBLOCK'

# === TurtleBot3 Web App Setup ===
source /opt/ros/humble/setup.bash
if [ -f "$HOME/turtlebot3_ws/install/setup.bash" ]; then
    source "$HOME/turtlebot3_ws/install/setup.bash"
fi

# TurtleBot3 model (MUST match your physical robot)
export TURTLEBOT3_MODEL=waffle_pi

# Use FastDDS for reliable comms on local network
export RMW_IMPLEMENTATION=rmw_fastrtps_cpp

# ROS Domain (0-232) — set same value on PC if needed
export ROS_DOMAIN_ID=0

# Disable ROS localhost-only restriction (allows PC to see robot topics)
export ROS_LOCALHOST_ONLY=0
# === End TurtleBot3 Web App Setup ===
ENVBLOCK

    echo -e "  $PASS Environment block added to ~/.bashrc"
fi

# Source it for this session
source "$HOME/.bashrc" 2>/dev/null || true
echo ""

# ── Step 6: OpenCR Firmware (Waffle Pi specific) ─────────────────────
echo -e "${BOLD}[6/7] OpenCR board check...${NC}"
if ls /dev/ttyACM* &>/dev/null; then
    echo -e "  $PASS OpenCR detected at $(ls /dev/ttyACM*)"
    # Add user to dialout group for serial access
    if groups | grep -q dialout; then
        echo -e "  $PASS User already in dialout group"
    else
        sudo usermod -aG dialout "$(whoami)"
        echo -e "  $PASS Added $(whoami) to dialout group (relogin required)"
    fi
else
    echo -e "  $WARN OpenCR board not detected at /dev/ttyACM*"
    echo "       Make sure the robot is powered on and USB cable is connected"
fi
echo ""

# ── Step 7: Copy Scripts to ~/turtlebot3_app/ ───────────────────────
echo -e "${BOLD}[7/7] Installing launch scripts to ~/turtlebot3_app/...${NC}"
APP_DIR="$HOME/turtlebot3_app"
mkdir -p "$APP_DIR"

# Copy scripts if they were transferred alongside this install script
SCRIPT_DIR="$(dirname "$(realpath "$0")")"
for script in robot_launch.sh robot_tmux.sh robot_stop.sh; do
    if [ -f "$SCRIPT_DIR/$script" ]; then
        cp "$SCRIPT_DIR/$script" "$APP_DIR/$script"
        chmod +x "$APP_DIR/$script"
        echo -e "  $PASS Installed $script"
    else
        echo -e "  $WARN $script not found alongside install script (skip)"
    fi
done

echo ""
echo -e "${GREEN}╔═══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║               Installation Complete!                     ║${NC}"
echo -e "${GREEN}╚═══════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  ${BOLD}Robot IP:${NC}   ${ROBOT_IP}"
echo -e "  ${BOLD}Scripts:${NC}    ${APP_DIR}/"
echo ""
echo -e "  ${CYAN}Next steps:${NC}"
echo -e "  1. Reboot or run: ${BOLD}source ~/.bashrc${NC}"
echo -e "  2. Launch all nodes (interactive tmux):"
echo -e "     ${BOLD}bash ~/turtlebot3_app/robot_tmux.sh${NC}"
echo -e "  3. Or launch in background:"
echo -e "     ${BOLD}bash ~/turtlebot3_app/robot_launch.sh${NC}"
echo ""
echo -e "  ${CYAN}On your PC:${NC}"
echo -e "  Connect the web app to: ${BOLD}${ROBOT_IP}:9090${NC}"
echo ""
