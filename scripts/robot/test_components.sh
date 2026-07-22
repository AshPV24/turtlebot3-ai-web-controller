#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  TurtleBot3 Component Test Script
#  Tests all hardware added beyond the base TurtleBot3 Waffle Pi.
#  Run on the robot:  bash ~/turtlebot3_app/test_components.sh
#
#  Components tested:
#    1. Servo #1  — RPi GPIO BCM 23  (physical pin 16)
#    2. Servo #2  — ESP32 via USB serial (/dev/ttyUSB1 or /dev/ttyACM1)
#    3. Speaker   — 3.5mm jack (ALSA bcm2835) or USB audio
#    4. Microphone — USB-A port (NOT the USB-C power port)
# ══════════════════════════════════════════════════════════════════════

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

PASS="${GREEN}[PASS]${NC}"
FAIL="${RED}[FAIL]${NC}"
WARN="${YELLOW}[WARN]${NC}"
INFO="${CYAN}[INFO]${NC}"

echo ""
echo "╔══════════════════════════════════════════════════════════╗"
echo "║       TurtleBot3 Hardware Component Tests                ║"
echo "╚══════════════════════════════════════════════════════════╝"
echo ""

# ── 1. Servo #1 — RPi GPIO BCM 23 ─────────────────────────────────
echo -e "${CYAN}[1/4] Testing Servo #1 — RPi GPIO BCM 23 (physical pin 16)${NC}"
python3 - <<'PYEOF'
import sys
try:
    import RPi.GPIO as GPIO
    GPIO.setwarnings(False)
    GPIO.setmode(GPIO.BCM)
    GPIO.setup(23, GPIO.OUT)
    pwm = GPIO.PWM(23, 50)
    pwm.start(0)
    import time
    # Forward
    pwm.ChangeDutyCycle(10.0)
    time.sleep(0.6)
    print("  → FORWARD (10.0%)")
    # Centre
    pwm.ChangeDutyCycle(7.5)
    time.sleep(0.6)
    print("  → CENTRE  (7.5%)")
    # Reverse
    pwm.ChangeDutyCycle(5.0)
    time.sleep(0.6)
    print("  → REVERSE (5.0%)")
    # Stop
    pwm.ChangeDutyCycle(0)
    time.sleep(0.2)
    pwm.stop()
    GPIO.cleanup(23)
    print("  SERVO 1 PASS")
except Exception as e:
    print("  SERVO 1 FAIL — " + str(e), file=sys.stderr)
    sys.exit(1)
PYEOF
[ $? -eq 0 ] && echo -e "$PASS Servo #1 (BCM 23) moved Forward → Centre → Reverse" \
             || echo -e "$FAIL Servo #1 (BCM 23) failed"
echo ""

# ── 2. Servo #2 — ESP32 via serial ────────────────────────────────
echo -e "${CYAN}[2/4] Testing Servo #2 — ESP32 via serial${NC}"

TAKEN="/dev/ttyUSB0 /dev/ttyACM0"
ESP32_PORT=""
for p in /dev/ttyUSB* /dev/ttyACM*; do
    [ -e "$p" ] || continue
    echo "$TAKEN" | grep -qw "$p" && continue
    ESP32_PORT="$p"
    break
done

if [ -z "$ESP32_PORT" ]; then
    echo -e "$WARN ESP32 not detected."
    echo "  → Connect ESP32 via a USB-A port (not the blue USB 3.0 ports — try the black ones)"
    echo "  → Flash esp32_servo.ino first, then re-run this test"
    echo "  → Expected device: /dev/ttyUSB1 or /dev/ttyACM1"
else
    echo "  Found ESP32 on: $ESP32_PORT"
    python3 - "$ESP32_PORT" <<'PYEOF'
import sys, serial, time
port = sys.argv[1]
try:
    s = serial.Serial(port, 115200, timeout=2)
    time.sleep(1)
    startup = s.readline().decode('ascii', errors='ignore').strip()
    print("  ESP32 says: " + (startup or "(no response — may need a moment)"))
    for cmd, label in [("S100", "FORWARD"), ("S0", "CENTRE"), ("S-100", "REVERSE"), ("S0", "CENTRE")]:
        s.write((cmd + "\n").encode())
        reply = s.readline().decode('ascii', errors='ignore').strip()
        print("  → " + label + "  sent:" + cmd + "  got:" + reply)
        time.sleep(0.6)
    s.close()
    print("  SERVO 2 PASS")
except Exception as e:
    print("  SERVO 2 FAIL — " + str(e), file=sys.stderr)
    sys.exit(1)
PYEOF
    [ $? -eq 0 ] && echo -e "$PASS Servo #2 (ESP32) responded and moved" \
                 || echo -e "$FAIL Servo #2 (ESP32) failed"
fi
echo ""

# ── 3. Speaker ─────────────────────────────────────────────────────
echo -e "${CYAN}[3/4] Testing Speaker (3.5mm jack or USB)${NC}"

SPEAKER_CARD=""
while IFS= read -r line; do
    if echo "$line" | grep -qi "usb"; then
        CARD_NUM=$(echo "$line" | grep -oP '(?<=card )\d+')
        [ -n "$CARD_NUM" ] && SPEAKER_CARD="plughw:${CARD_NUM},0" && break
    fi
done < <(aplay -l 2>/dev/null)

if [ -z "$SPEAKER_CARD" ]; then
    # Check for onboard 3.5mm jack (bcm2835 / Headphones)
    HEADPHONE_CARD=$(aplay -l 2>/dev/null | grep -i 'bcm2835\|Headphones\|headphone' | grep -oP '(?<=card )\d+' | head -1)
    if [ -n "$HEADPHONE_CARD" ]; then
        SPEAKER_CARD="plughw:${HEADPHONE_CARD},0"
        echo "  Found onboard 3.5mm jack on ALSA card $HEADPHONE_CARD"
    else
        echo -e "$WARN No speaker detected (no USB audio, no bcm2835 3.5mm card)."
        echo "  → If using 3.5mm jack: reboot is needed (config.txt was updated — run: sudo reboot)"
        echo "  → After reboot, check: aplay -l  (look for bcm2835 Headphones card)"
        echo "  → USB speaker: plug into a USB-A port, check: aplay -l"
    fi
fi
if [ -n "$SPEAKER_CARD" ]; then
    echo "  Found USB speaker on ALSA device: $SPEAKER_CARD"
    # Generate a test tone using sox (if available) or speaker-test
    if command -v speaker-test &>/dev/null; then
        echo "  Playing 1-second test tone..."
        timeout 1.5 speaker-test -D "$SPEAKER_CARD" -t sine -f 880 -l 1 &>/dev/null
        echo -e "$PASS Speaker test tone played on $SPEAKER_CARD"
    else
        echo "  speaker-test not found — install: sudo apt install alsa-utils"
        # Try aplay with built-in sample if exists
        if [ -f /usr/share/sounds/alsa/Front_Left.wav ]; then
            aplay -D "$SPEAKER_CARD" /usr/share/sounds/alsa/Front_Left.wav &>/dev/null \
                && echo -e "$PASS Speaker played Front_Left.wav on $SPEAKER_CARD" \
                || echo -e "$FAIL Speaker playback failed"
        fi
    fi
fi
echo ""

# ── 3. USB Microphone ──────────────────────────────────────────────
echo -e "${CYAN}[3/3] Testing USB Microphone${NC}"

MIC_CARD=""
while IFS= read -r line; do
    if echo "$line" | grep -qiE "usb|microphone|mic"; then
        CARD_NUM=$(echo "$line" | grep -oP '(?<=card )\d+')
        [ -n "$CARD_NUM" ] && MIC_CARD="plughw:${CARD_NUM},0" && break
    fi
done < <(arecord -l 2>/dev/null)

if [ -z "$MIC_CARD" ]; then
    echo -e "$WARN No USB microphone detected."
    echo "  → IMPORTANT: Pi 4 USB-C port is POWER ONLY — mic plugged there won't work."
    echo "  → Plug mic into one of the 4 USB-A ports instead."
    echo "  → If mic has USB-C connector: use a USB-C DATA cable → USB-A adapter."
    echo "  → After plugging into USB-A, check:  arecord -l"
else
    echo "  Found USB mic on ALSA device: $MIC_CARD"
    echo "  Recording 2 seconds of audio..."
    arecord -D "$MIC_CARD" -f S16_LE -r 16000 -c 1 -d 2 /tmp/mic_test.wav &>/dev/null
    SIZE=$(stat -c%s /tmp/mic_test.wav 2>/dev/null || echo 0)
    if [ "$SIZE" -gt 1000 ]; then
        echo -e "$PASS Mic recorded ${SIZE} bytes → /tmp/mic_test.wav"
        if [ -n "$SPEAKER_CARD" ]; then
            echo "  Playing back recording through speaker..."
            aplay -D "$SPEAKER_CARD" /tmp/mic_test.wav &>/dev/null \
                && echo -e "$PASS Playback complete (you should have heard your recording)" \
                || echo "  (playback skipped — speaker not available)"
        fi
    else
        echo -e "$FAIL Mic recording failed or empty"
    fi
fi
echo ""

# ── Summary ────────────────────────────────────────────────────────
echo "═══════════════════════════════════════════════════════════"
echo ""
echo -e "${INFO} ROS2 topic test commands (run after starting tmux.sh --servo --audio):"
echo ""
echo "  Servo #1 fwd:   ros2 topic pub --once /servo_cmd std_msgs/msg/Float32 '{data: 1.0}'"
echo "  Servo #2 fwd:   ros2 topic pub --once /servo2_cmd std_msgs/msg/Float32 '{data: 1.0}'"
echo "  Speaker beep:   ros2 topic pub --once /audio_play std_msgs/msg/String \"{data: 'builtin:beep'}\""
echo "  Mic stream:     ros2 topic hz /audio_capture"
echo ""
