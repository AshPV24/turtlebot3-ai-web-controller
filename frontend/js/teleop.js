/**
 * TurtleBot3 Web Controller - Teleop Module
 * Handles D-pad buttons and keyboard control.
 */

(() => {
    const linearVelEl = document.getElementById('linear-vel');
    const angularVelEl = document.getElementById('angular-vel');
    const speedSlider = document.getElementById('speed-slider');
    const speedValueEl = document.getElementById('speed-value');
    const btnStop = document.getElementById('btn-stop');

    // Hardware limits matching config.py
    const MAX_LINEAR  = 0.31;   // m/s
    const MAX_ANGULAR = 2.84;   // rad/s
    const LINEAR_STEP  = 0.05;
    const ANGULAR_STEP = 0.2;

    let speedMultiplier = 0.5;
    let activeKeys = new Set();
    let controlInterval = null;
    let currentLinear = 0;
    let currentAngular = 0;

    // Speed slider — updates label AND re-renders the fill track
    speedSlider.addEventListener('input', () => {
        speedMultiplier = parseInt(speedSlider.value, 10) / 10;
        const pct = Math.round(speedMultiplier * 100);
        speedValueEl.textContent = `${pct}%`;
        // Visual fill on the range track
        speedSlider.style.background =
            `linear-gradient(90deg, var(--red) ${pct}%, var(--border) ${pct}%)`;
    });

    // Initialise track fill on load
    speedSlider.style.background =
        `linear-gradient(90deg, var(--red) 50%, var(--border) 50%)`;

    // Update velocity display
    function updateVelocityDisplay(linear, angular) {
        linearVelEl.textContent = (linear || 0).toFixed(2);
        angularVelEl.textContent = (angular || 0).toFixed(2);
    }

    // ── D-Pad Button Controls ───────────────────────────────────

    document.querySelectorAll('.dpad-btn[data-direction]').forEach(btn => {
        const direction = btn.dataset.direction;

        // Mouse events
        btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            startDirection(direction);
            btn.classList.add('pressed');
        });

        btn.addEventListener('mouseup', () => {
            stopMovement();
            btn.classList.remove('pressed');
        });

        btn.addEventListener('mouseleave', () => {
            btn.classList.remove('pressed');
            stopMovement();
        });

        // Touch events for mobile
        btn.addEventListener('touchstart', (e) => {
            e.preventDefault();
            startDirection(direction);
            btn.classList.add('pressed');
        });

        btn.addEventListener('touchend', (e) => {
            e.preventDefault();
            stopMovement();
            btn.classList.remove('pressed');
        });
    });

    // Stop button
    btnStop.addEventListener('click', emergencyStop);
    btnStop.addEventListener('touchstart', (e) => {
        e.preventDefault();
        emergencyStop();
    });

    // Map direction → [linear_x, angular_z] at full speed (1.0 multiplier)
    const DIRECTION_VELS = {
        forward:  [ MAX_LINEAR,  0.0],
        backward: [-MAX_LINEAR,  0.0],
        left:     [ 0.0,         MAX_ANGULAR],
        right:    [ 0.0,        -MAX_ANGULAR],
    };

    // Continuous hold: keep sending while button is pressed
    let dpadInterval = null;
    let currentDpadDir = null;

    function startDirection(direction) {
        currentDpadDir = direction;
        sendDpadVelocity();                            // fire immediately
        if (!dpadInterval) {
            dpadInterval = setInterval(sendDpadVelocity, 80); // repeat every 80 ms
        }
    }

    function sendDpadVelocity() {
        if (!currentDpadDir) return;
        const [lin, ang] = DIRECTION_VELS[currentDpadDir];
        const linear  = lin  * speedMultiplier;
        const angular = ang  * speedMultiplier;
        sendVelocity(linear, angular);
    }

    async function stopMovement() {
        currentDpadDir = null;
        clearInterval(dpadInterval);
        dpadInterval = null;
        await sendVelocity(0, 0);
    }

    async function emergencyStop() {
        currentDpadDir = null;
        clearInterval(dpadInterval);
        dpadInterval = null;
        activeKeys.clear();
        clearInterval(controlInterval);
        controlInterval = null;
        currentLinear  = 0;
        currentAngular = 0;
        await App.api('/teleop/stop', { method: 'POST' });
        updateVelocityDisplay(0, 0);
    }

    // ── Keyboard Controls ───────────────────────────────────────

    const keyMap = {
        'w': 'forward',
        'arrowup': 'forward',
        's': 'backward',
        'arrowdown': 'backward',
        'a': 'left',
        'arrowleft': 'left',
        'd': 'right',
        'arrowright': 'right',
    };

    document.addEventListener('keydown', (e) => {
        if (App.state.currentPage !== 'teleop') return;

        const key = e.key.toLowerCase();

        if (key === ' ' || key === 'spacebar') {
            e.preventDefault();
            emergencyStop();
            currentLinear = 0;
            currentAngular = 0;
            clearInterval(controlInterval);
            controlInterval = null;
            return;
        }

        if (keyMap[key] && !activeKeys.has(key)) {
            e.preventDefault();
            activeKeys.add(key);
            if (!controlInterval) {
                sendKeyboardVelocity();
                controlInterval = setInterval(sendKeyboardVelocity, 100);
            }
        }
    });

    document.addEventListener('keyup', (e) => {
        if (App.state.currentPage !== 'teleop') return;

        const key = e.key.toLowerCase();
        activeKeys.delete(key);

        if (activeKeys.size === 0) {
            clearInterval(controlInterval);
            controlInterval = null;
            currentLinear = 0;
            currentAngular = 0;
            sendVelocity(0, 0);
        }
    });

    function sendKeyboardVelocity() {
        let targetLinear = 0;
        let targetAngular = 0;

        activeKeys.forEach(key => {
            const dir = keyMap[key];
            if (dir === 'forward') targetLinear += LINEAR_STEP * speedMultiplier;
            if (dir === 'backward') targetLinear -= LINEAR_STEP * speedMultiplier;
            if (dir === 'left') targetAngular += ANGULAR_STEP * speedMultiplier;
            if (dir === 'right') targetAngular -= ANGULAR_STEP * speedMultiplier;
        });

        // Accumulate with clamping
        currentLinear = clamp(currentLinear + targetLinear, -MAX_LINEAR * speedMultiplier, MAX_LINEAR * speedMultiplier);
        currentAngular = clamp(currentAngular + targetAngular, -MAX_ANGULAR * speedMultiplier, MAX_ANGULAR * speedMultiplier);

        sendVelocity(currentLinear, currentAngular);
    }

    async function sendVelocity(linear, angular) {
        updateVelocityDisplay(linear, angular);
        await App.api('/teleop/move', {
            method: 'POST',
            body: { linear_x: linear, angular_z: angular },
        });
    }

    function clamp(val, min, max) {
        return Math.max(min, Math.min(max, val));
    }

    // Reset velocities when leaving teleop page
    document.addEventListener('page-change', (e) => {
        if (e.detail !== 'teleop') {
            currentLinear = 0;
            currentAngular = 0;
            activeKeys.clear();
            clearInterval(controlInterval);
            controlInterval = null;
        }
    });
})();
