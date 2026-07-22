(() => {
    let loopbackActive = false;
    let levelPollTimer  = null;
    let recordingActive = false;

    const btnBeep          = document.getElementById('btn-beep');
    const btnPlayback      = document.getElementById('btn-playback');
    const btnRecord        = document.getElementById('btn-record');
    const btnLoopStart     = document.getElementById('btn-loopback-start');
    const btnLoopStop      = document.getElementById('btn-loopback-stop');
    const recordStatus     = document.getElementById('record-status');
    const loopbackStatus   = document.getElementById('loopback-status');
    const loopbackMeter    = document.getElementById('loopback-meter-wrap');
    const micLevelBar      = document.getElementById('mic-level-bar');
    const micLevelNum      = document.getElementById('mic-level-num');
    const loopLevelBar     = document.getElementById('loopback-level-bar');
    const loopLevelNum     = document.getElementById('loopback-level-num');
    const deviceBadge      = document.getElementById('sound-device-badge');

    // ── Page activation ─────────────────────────────────────────────
    document.addEventListener('page-change', e => {
        if (e.detail === 'sound') {
            refreshStatus();
            startMicPoll();
        } else {
            stopMicPoll();
        }
    });

    // ── Device status ────────────────────────────────────────────────
    async function refreshStatus() {
        try {
            const s = await App.api('/audio/status');
            if (s.device_available) {
                deviceBadge.textContent = 'Device ready';
                deviceBadge.className = 'sound-badge sound-badge-online';
            } else {
                deviceBadge.textContent = 'No device';
                deviceBadge.className = 'sound-badge sound-badge-offline';
            }
            setLoopbackUI(s.loopback_active);
        } catch (_) {}
    }

    // ── Speaker: beep ────────────────────────────────────────────────
    btnBeep.addEventListener('click', async () => {
        btnBeep.disabled = true;
        btnBeep.textContent = 'Playing…';
        try {
            await App.api('/audio/beep', { method: 'POST' });
        } finally {
            setTimeout(() => {
                btnBeep.textContent = 'Play Test Beep';
                btnBeep.disabled = false;
            }, 600);
        }
    });

    // ── Speaker: playback ────────────────────────────────────────────
    btnPlayback.addEventListener('click', async () => {
        btnPlayback.disabled = true;
        btnPlayback.textContent = 'Playing…';
        try {
            const r = await App.api('/audio/playback', { method: 'POST' });
            if (r.status === 'error') {
                recordStatus.textContent = r.detail;
                recordStatus.className = 'sound-status sound-status-error';
            }
        } finally {
            setTimeout(() => {
                btnPlayback.textContent = 'Play Last Recording';
                btnPlayback.disabled = false;
            }, 3200);
        }
    });

    // ── Mic: record 3 sec ────────────────────────────────────────────
    btnRecord.addEventListener('click', async () => {
        if (recordingActive) return;
        recordingActive = true;
        btnRecord.disabled = true;
        btnPlayback.disabled = true;
        recordStatus.textContent = 'Recording…';
        recordStatus.className = 'sound-status sound-status-recording';

        let countdown = 3;
        const timer = setInterval(() => {
            countdown--;
            if (countdown > 0) recordStatus.textContent = 'Recording… ' + countdown + 's';
        }, 1000);

        try {
            const r = await App.api('/audio/record', { method: 'POST' });
            clearInterval(timer);
            if (r.status === 'ok') {
                const kb = Math.round(r.bytes / 1024);
                recordStatus.textContent = `Recorded ${kb} KB — hit Play Last Recording`;
                recordStatus.className = 'sound-status sound-status-ok';
                btnPlayback.disabled = false;
            } else {
                recordStatus.textContent = 'Error: ' + (r.detail || 'unknown');
                recordStatus.className = 'sound-status sound-status-error';
            }
        } catch (_) {
            clearInterval(timer);
            recordStatus.textContent = 'Request failed';
            recordStatus.className = 'sound-status sound-status-error';
        } finally {
            recordingActive = false;
            btnRecord.disabled = false;
        }
    });

    // ── Loopback ─────────────────────────────────────────────────────
    btnLoopStart.addEventListener('click', async () => {
        btnLoopStart.disabled = true;
        try {
            const r = await App.api('/audio/loopback/start', { method: 'POST' });
            if (r.status === 'ok' || r.status === 'already_running') {
                setLoopbackUI(true);
            } else {
                loopbackStatus.textContent = 'Error: ' + (r.detail || 'unknown');
                loopbackStatus.className = 'sound-status sound-status-error';
                btnLoopStart.disabled = false;
            }
        } catch (_) {
            btnLoopStart.disabled = false;
        }
    });

    btnLoopStop.addEventListener('click', async () => {
        btnLoopStop.disabled = true;
        try {
            await App.api('/audio/loopback/stop', { method: 'POST' });
        } finally {
            setLoopbackUI(false);
        }
    });

    function setLoopbackUI(active) {
        loopbackActive = active;
        btnLoopStart.disabled  = active;
        btnLoopStop.disabled   = !active;
        loopbackMeter.style.display = active ? 'flex' : 'none';
        if (active) {
            loopbackStatus.textContent = 'Active — speak into mic, hear through speaker';
            loopbackStatus.className = 'sound-status sound-status-ok';
        } else {
            loopbackStatus.textContent = 'Inactive — speak into mic and hear through speaker';
            loopbackStatus.className = 'sound-status';
            loopLevelBar.style.width = '0%';
            loopLevelNum.textContent = '0';
        }
    }

    // ── Mic level polling ────────────────────────────────────────────
    function startMicPoll() {
        stopMicPoll();
        levelPollTimer = setInterval(pollLevel, 250);
    }

    function stopMicPoll() {
        if (levelPollTimer) { clearInterval(levelPollTimer); levelPollTimer = null; }
        micLevelBar.style.width = '0%';
        micLevelNum.textContent = '0';
    }

    async function pollLevel() {
        try {
            const r = await App.api('/audio/level');
            const lvl = r.level || 0;
            const pct = lvl + '%';
            micLevelBar.style.width = pct;
            micLevelNum.textContent = lvl;
            micLevelBar.style.background = lvl > 80 ? '#ef4444'
                                         : lvl > 50 ? '#f59e0b'
                                         : '#00e5b0';
            if (loopbackActive) {
                loopLevelBar.style.width = pct;
                loopLevelNum.textContent = lvl;
                loopLevelBar.style.background = micLevelBar.style.background;
            }
        } catch (_) {}
    }
})();
