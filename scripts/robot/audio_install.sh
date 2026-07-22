#!/bin/bash
# ══════════════════════════════════════════════════════════════════════
#  Audio dependencies installer for TurtleBot3 RPi
#  Run once on the robot:  bash audio_install.sh
# ══════════════════════════════════════════════════════════════════════
set -e

echo "=== Installing audio packages ==="
sudo apt update -qq
sudo apt install -y alsa-utils pulseaudio python3-pyserial

# Add ubuntu user to audio group
sudo usermod -aG audio ubuntu

echo ""
echo "=== Checking for USB audio devices ==="
echo "--- Playback (speakers) ---"
aplay -l 2>/dev/null || echo "(no audio devices yet — plug in speaker and re-run)"
echo ""
echo "--- Capture (microphones) ---"
arecord -l 2>/dev/null || echo "(no capture devices yet — plug in mic and re-run)"

echo ""
echo "=== Pyserial (for OpenCR servo node) ==="
python3 -c "import serial; print('pyserial OK — version', serial.__version__)" 2>/dev/null \
    || echo "WARNING: pyserial not available — OpenCR servo node fallback will be used"

echo ""
echo "=== Done ==="
echo "To test speaker:  aplay -D plughw:1,0 /usr/share/sounds/alsa/Front_Left.wav"
echo "To test mic:      arecord -D plughw:2,0 -f cd -d 3 /tmp/test.wav && aplay /tmp/test.wav"
echo ""
echo "NOTE: If your mic uses USB-C, plug it in via a USB-C → USB-A adapter"
echo "      into one of the RPi USB-A ports."
