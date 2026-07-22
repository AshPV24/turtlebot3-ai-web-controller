#!/bin/bash
# ══════════════════════════════════════════════════════════
#  TurtleBot3 Web Controller - Startup Script
# ══════════════════════════════════════════════════════════

echo "============================================"
echo "  TurtleBot3 Waffle Pi Web Controller"
echo "============================================"
echo ""

# Check Python
if ! command -v python3 &> /dev/null; then
    echo "[ERROR] Python 3 is required but not found."
    exit 1
fi

# Install dependencies
echo "[1/2] Installing Python dependencies..."
cd "$(dirname "$0")/../../backend"
pip install -r requirements.txt --quiet

# Start the server
echo "[2/2] Starting web server..."
echo ""
echo "  Open http://localhost:8000 in your browser"
echo ""
echo "  Press Ctrl+C to stop"
echo "============================================"
python3 main.py
