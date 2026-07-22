#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  Deploy new components to TurtleBot3
#  Run from your PC:  bash scripts/pc/deploy_audio_servo.sh
# ══════════════════════════════════════════════════════════════════════
set -e

ROBOT=${ROBOT:-ubuntu@robot.local}
KEY=~/.ssh/turtlebot_key
APP=~/turtlebot3_app
SCRIPTS=scripts/robot

echo "=== Deploying speaker, mic, OpenCR servo nodes + updated tmux script ==="

# Copy new robot-side scripts
scp -i "$KEY" "$SCRIPTS/speaker_node.py"       "$ROBOT:$APP/speaker_node.py"
scp -i "$KEY" "$SCRIPTS/mic_node.py"           "$ROBOT:$APP/mic_node.py"
scp -i "$KEY" "$SCRIPTS/opencr_servo_node.py"  "$ROBOT:$APP/opencr_servo_node.py"
scp -i "$KEY" "$SCRIPTS/audio_install.sh"      "$ROBOT:$APP/audio_install.sh"
scp -i "$KEY" "$SCRIPTS/robot_tmux.sh"         "$ROBOT:$APP/tmux.sh"

# Make executable
ssh -i "$KEY" "$ROBOT" "chmod +x $APP/speaker_node.py $APP/mic_node.py $APP/opencr_servo_node.py $APP/audio_install.sh $APP/tmux.sh"

echo ""
echo "=== Deploying OpenCR firmware sketch to robot (for reference) ==="
ssh -i "$KEY" "$ROBOT" "mkdir -p $APP/opencr_servo_firmware"
scp -i "$KEY" "$SCRIPTS/opencr_servo_firmware/opencr_servo_firmware.ino" \
    "$ROBOT:$APP/opencr_servo_firmware/opencr_servo_firmware.ino"

echo ""
echo "=== Running audio dependency installer on robot ==="
ssh -i "$KEY" "$ROBOT" "bash $APP/audio_install.sh"

echo ""
echo "=== All files deployed ==="
echo ""
echo "Usage on robot:"
echo "  bash ~/turtlebot3_app/tmux.sh --servo         # with servo ctrl"
echo "  bash ~/turtlebot3_app/tmux.sh --audio         # with speaker + mic"
echo "  bash ~/turtlebot3_app/tmux.sh --servo --audio # full setup"
echo ""
echo "Test speaker (after starting with --audio):"
echo "  ros2 topic pub --once /audio_play std_msgs/msg/String \"{data: 'builtin:beep'}\""
echo ""
echo "Test mic:"
echo "  ros2 topic hz /audio_capture"
echo ""
echo "OpenCR servo (once firmware flashed):"
echo "  ros2 topic pub --once /opencr_servo_cmd std_msgs/msg/Float32 '{data: 1.0}'"
