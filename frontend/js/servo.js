/**
 * Servo controls:
 *  - Tray: timed open/close via /api/tray/* (continuous-rotation motor on /servo_cmd)
 *  - Manual/calibration jog on the same motor via /api/servo/cmd
 *  - Head: ESP32-bridged servo on /servo2_cmd via /api/servo2/cmd
 */

(function () {
    // ── Manual/calibration jog (tray motor, raw control) ─────────────
    const btnForward = document.getElementById('btn-servo-forward');
    const btnStop    = document.getElementById('btn-servo-stop');
    const btnReverse = document.getElementById('btn-servo-reverse');
    const stateLabel = document.getElementById('servo-state-label');

    let currentState = 'stop'; // 'forward' | 'stop' | 'reverse'

    async function sendServo(value, label) {
        try {
            const res = await fetch('/api/servo/cmd', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ value }),
            });
            const data = await res.json();
            if (data.status === 'ok') {
                currentState = label;
                updateServoUI();
            } else {
                console.warn('Servo cmd failed:', data);
            }
        } catch (e) {
            console.error('Servo request error:', e);
        }
    }

    function updateServoUI() {
        if (!btnForward) return;
        btnForward.classList.toggle('active', currentState === 'forward');
        btnReverse.classList.toggle('active', currentState === 'reverse');
        const labels = { forward: 'Forward', stop: 'Stopped', reverse: 'Reverse' };
        stateLabel.textContent = labels[currentState] ?? 'Stopped';
    }

    if (btnForward) btnForward.addEventListener('click', () => sendServo(1.0, 'forward'));
    if (btnStop)    btnStop.addEventListener('click',    () => sendServo(0.0, 'stop'));
    if (btnReverse) btnReverse.addEventListener('click', () => sendServo(-1.0, 'reverse'));

    // ── Tray (timed open/close) ───────────────────────────────────────
    const btnTrayOpen  = document.getElementById('btn-tray-open');
    const btnTrayClose = document.getElementById('btn-tray-close');
    const trayLabel    = document.getElementById('tray-state-label');

    async function runTray(action) {
        const others = [btnTrayOpen, btnTrayClose].filter(Boolean);
        others.forEach(b => b.disabled = true);
        if (trayLabel) trayLabel.textContent = action === 'open' ? 'Opening…' : 'Closing…';
        try {
            const res = await fetch(`/api/tray/${action}`, { method: 'POST' });
            const data = await res.json();
            if (trayLabel) {
                trayLabel.textContent = data.status === 'ok'
                    ? (data.state === 'open' ? 'Open' : 'Closed')
                    : (data.message || 'Error');
            }
        } catch (e) {
            if (trayLabel) trayLabel.textContent = 'Request failed';
        } finally {
            others.forEach(b => b.disabled = false);
        }
    }

    if (btnTrayOpen)  btnTrayOpen.addEventListener('click',  () => runTray('open'));
    if (btnTrayClose) btnTrayClose.addEventListener('click', () => runTray('close'));

    document.addEventListener('tray-status-update', (e) => {
        const s = (e.detail && e.detail.state) || '';
        const labels = { opening: 'Opening…', open: 'Open', closing: 'Closing…', closed: 'Closed' };
        if (trayLabel && labels[s]) trayLabel.textContent = labels[s];
    });

    // ── Head (ESP32) ───────────────────────────────────────────────────
    const btnHeadFwd = document.getElementById('btn-head-forward');
    const btnHeadCtr = document.getElementById('btn-head-center');
    const btnHeadRev = document.getElementById('btn-head-reverse');
    const headLabel  = document.getElementById('head-state-label');

    let headState = 'center';

    async function sendHead(value, label) {
        try {
            const res = await fetch('/api/servo2/cmd', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ value }),
            });
            const data = await res.json();
            if (data.status === 'ok') {
                headState = label;
                updateHeadUI();
            } else {
                console.warn('Head servo cmd failed:', data);
            }
        } catch (e) {
            console.error('Head servo request error:', e);
        }
    }

    function updateHeadUI() {
        if (!headLabel) return;
        const labels = { left: 'Left', center: 'Centred', right: 'Right' };
        headLabel.textContent = labels[headState] ?? 'Centred';
    }

    if (btnHeadFwd) btnHeadFwd.addEventListener('click', () => sendHead(-1.0, 'left'));
    if (btnHeadCtr) btnHeadCtr.addEventListener('click', () => sendHead(0.0, 'center'));
    if (btnHeadRev) btnHeadRev.addEventListener('click', () => sendHead(1.0, 'right'));

    // Stop everything when robot disconnects
    document.addEventListener('robot-disconnected', () => {
        sendServo(0.0, 'stop');
        sendHead(0.0, 'center');
    });
})();
