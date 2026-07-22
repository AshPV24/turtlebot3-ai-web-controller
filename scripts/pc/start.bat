@echo off
REM ══════════════════════════════════════════════════════════
REM  TurtleBot3 Web Controller - Windows Startup Script
REM ══════════════════════════════════════════════════════════

echo ============================================
echo   TurtleBot3 Waffle Pi Web Controller
echo ============================================
echo.

REM Install dependencies
echo [1/2] Installing Python dependencies...
cd /d "%~dp0..\..\backend"
pip install -r requirements.txt --quiet

REM Start the server
echo [2/2] Starting web server...
echo.
echo   Open http://localhost:8000 in your browser
echo.
echo   ============================================
echo   IMPORTANT: On the Connect page, enter your
echo   TurtleBot's IP address (not "localhost").
echo.
echo   Find the IP by running on the TurtleBot:
echo     hostname -I
echo.
echo   Make sure robot_launch.sh or robot_tmux.sh
echo   is running on the TurtleBot first!
echo   ============================================
echo.
echo   Press Ctrl+C to stop
echo ============================================
python main.py
