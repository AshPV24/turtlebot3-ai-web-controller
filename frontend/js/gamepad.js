/**
 * TurtleBot3 Web Controller - Gamepad/Joystick Module
 * Uses the browser Gamepad API for controller input.
 *
 * Standard mapping (Xbox/PS layout):
 *   Left stick  Y-axis → linear velocity  (forward/backward)
 *   Right stick X-axis → angular velocity  (turn left/right)
 *   A / Cross button   → emergency stop
 *   LB / L1            → decrease speed
 *   RB / R1            → increase speed
 */

(() => {
    const gamepadLabel = document.getElementById('gamepad-label');
    const gamepadDot = document.getElementById('gamepad-dot');
    const gamepadVisual = document.getElementById('gamepad-visual');
    const stickLeftDot = document.getElementById('stick-left-dot');
    const stickRightDot = document.getElementById('stick-right-dot');
    const linearVelEl = document.getElementById('linear-vel');
    const angularVelEl = document.getElementById('angular-vel');
    const speedSlider = document.getElementById('speed-slider');

    const MAX_LINEAR = 0.31;
    const MAX_ANGULAR = 2.84;
    const DEADZONE = 0.12;

    let gamepadIndex = null;
    let animFrameId = null;
    let lastSendTime = 0;
    const SEND_INTERVAL = 50; // ms between velocity commands
    let lastSentNonZero = false;

    // Track button edge detection (pressed this frame, not last)
    let prevButtons = [];

    // ── Gamepad Connection Events ───────────────────────────────

    window.addEventListener('gamepadconnected', (e) => {
        gamepadIndex = e.gamepad.index;
        const name = e.gamepad.id.length > 40
            ? e.gamepad.id.substring(0, 37) + '...'
            : e.gamepad.id;
        gamepadLabel.textContent = name;
        gamepadDot.className = 'status-dot connected';
        gamepadVisual.classList.remove('hidden');
        prevButtons = new Array(e.gamepad.buttons.length).fill(false);
        console.log(`Gamepad connected: ${e.gamepad.id}`);
        startPolling();
    });

    window.addEventListener('gamepaddisconnected', (e) => {
        if (e.gamepad.index === gamepadIndex) {
            gamepadIndex = null;
            gamepadLabel.textContent = 'No gamepad detected';
            gamepadDot.className = 'status-dot disconnected';
            gamepadVisual.classList.add('hidden');
            stopPolling();
            // Stop the robot when controller disconnects
            App.api('/teleop/stop', { method: 'POST' });
        }
    });

    // ── Polling Loop ────────────────────────────────────────────

    function startPolling() {
        if (animFrameId) return;
        animFrameId = requestAnimationFrame(pollGamepad);
    }

    function stopPolling() {
        if (animFrameId) {
            cancelAnimationFrame(animFrameId);
            animFrameId = null;
        }
    }

    function pollGamepad() {
        animFrameId = requestAnimationFrame(pollGamepad);

        if (gamepadIndex === null) return;
        if (App.state.currentPage !== 'teleop') return;

        const gp = navigator.getGamepads()[gamepadIndex];
        if (!gp) return;

        // ── Read sticks ─────────────────────────────────────
        // Left stick: axis 0 = X, axis 1 = Y (inverted: push up = -1)
        // Right stick: axis 2 = X, axis 3 = Y
        let leftY = -gp.axes[1];   // invert so push-up = positive (forward)
        let rightX = -gp.axes[2];  // invert so push-left = positive (turn left)

        // Apply deadzone
        if (Math.abs(leftY) < DEADZONE) leftY = 0;
        if (Math.abs(rightX) < DEADZONE) rightX = 0;

        // Get speed multiplier from the speed slider
        const speedMult = parseInt(speedSlider.value, 10) / 10;

        const linearVel = leftY * MAX_LINEAR * speedMult;
        const angularVel = rightX * MAX_ANGULAR * speedMult;

        // ── Update stick visuals ────────────────────────────
        // Map [-1, 1] to pixel offset within the 80px ring (radius 32px usable)
        const maxOffset = 28;
        stickLeftDot.style.transform = `translate(${gp.axes[0] * maxOffset}px, ${gp.axes[1] * maxOffset}px)`;
        stickRightDot.style.transform = `translate(${gp.axes[2] * maxOffset}px, ${gp.axes[3] * maxOffset}px)`;

        // ── Buttons ─────────────────────────────────────────
        const buttons = gp.buttons.map(b => b.pressed);

        // A / Cross (index 0) → emergency stop
        if (buttons[0] && !prevButtons[0]) {
            App.api('/teleop/stop', { method: 'POST' });
            updateDisplay(0, 0);
            prevButtons = buttons;
            return;
        }

        // LB / L1 (index 4) → decrease speed
        if (buttons[4] && !prevButtons[4]) {
            const newVal = Math.max(1, parseInt(speedSlider.value, 10) - 1);
            speedSlider.value = newVal;
            speedSlider.dispatchEvent(new Event('input'));
        }

        // RB / R1 (index 5) → increase speed
        if (buttons[5] && !prevButtons[5]) {
            const newVal = Math.min(10, parseInt(speedSlider.value, 10) + 1);
            speedSlider.value = newVal;
            speedSlider.dispatchEvent(new Event('input'));
        }

        prevButtons = buttons;

        // ── Send velocity at controlled rate ────────────────
        const now = performance.now();
        if (now - lastSendTime >= SEND_INTERVAL) {
            lastSendTime = now;
            if (linearVel !== 0 || angularVel !== 0) {
                App.api('/teleop/move', {
                    method: 'POST',
                    body: { linear_x: linearVel, angular_z: angularVel },
                });
                updateDisplay(linearVel, angularVel);
            } else {
                // Only send stop once when returning to center
                if (lastSentNonZero) {
                    App.api('/teleop/move', {
                        method: 'POST',
                        body: { linear_x: 0, angular_z: 0 },
                    });
                    updateDisplay(0, 0);
                }
            }
            lastSentNonZero = (linearVel !== 0 || angularVel !== 0);
        }
    }

    function updateDisplay(linear, angular) {
        linearVelEl.textContent = linear.toFixed(2);
        angularVelEl.textContent = angular.toFixed(2);
    }

    // Stop polling when leaving teleop, resume when entering
    document.addEventListener('page-change', (e) => {
        if (e.detail === 'teleop' && gamepadIndex !== null) {
            startPolling();
        }
    });
})();
