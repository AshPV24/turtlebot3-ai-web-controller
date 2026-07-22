/**
 * TurtleBot3 Web Controller - Component Test Page
 * Provides hardware diagnostics for Servo, LiDAR, Microphone, and Pi Camera.
 */

(function () {
    'use strict';

    // ── Helpers ──────────────────────────────────────────────────────

    function setBadge(id, state, text) {
        const el = document.getElementById(id);
        if (!el) return;
        el.className = 'test-badge test-badge-' + state;
        el.textContent = text;
    }

    function setText(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function api(endpoint, options) {
        return App.api(endpoint, options || {});
    }

    // ── Servo ────────────────────────────────────────────────────────

    async function checkServo() {
        setBadge('servo-status-badge', 'unknown', 'Checking…');
        try {
            const data = await api('/test/servo');
            if (data.running) {
                setBadge('servo-status-badge', 'ok', 'Running');
            } else {
                setBadge('servo-status-badge', 'fail', 'Not running');
            }
        } catch (e) {
            setBadge('servo-status-badge', 'fail', 'Error');
        }
    }

    async function sendServo(val) {
        const result = document.getElementById('servo-result');
        if (result) result.textContent = 'Sending…';
        try {
            const data = await api('/test/servo', {
                method: 'POST',
                body: { value: val / 100.0 },
            });
            if (result) {
                result.textContent = data.status === 'ok'
                    ? 'Sent ' + val + ' (' + (val / 100.0).toFixed(2) + ')'
                    : 'Error: ' + (data.detail || data.status);
            }
        } catch (e) {
            if (result) result.textContent = 'Request failed';
        }
    }

    function initServo() {
        const slider = document.getElementById('servo-slider');
        const valLabel = document.getElementById('servo-slider-val');

        if (slider && valLabel) {
            slider.addEventListener('input', () => {
                valLabel.textContent = slider.value;
            });
        }

        const btnMin = document.getElementById('btn-servo-min');
        const btnCenter = document.getElementById('btn-servo-center');
        const btnMax = document.getElementById('btn-servo-max');

        if (btnMin) btnMin.addEventListener('click', () => {
            if (slider) { slider.value = -100; valLabel.textContent = '-100'; }
            sendServo(-100);
        });
        if (btnCenter) btnCenter.addEventListener('click', () => {
            if (slider) { slider.value = 0; valLabel.textContent = '0'; }
            sendServo(0);
        });
        if (btnMax) btnMax.addEventListener('click', () => {
            if (slider) { slider.value = 100; valLabel.textContent = '100'; }
            sendServo(100);
        });

        // Send on slider release
        if (slider) {
            slider.addEventListener('change', () => sendServo(parseInt(slider.value, 10)));
        }
    }

    // ── Head Servo (ESP32) ──────────────────────────────────────────────

    async function checkHeadServo() {
        setBadge('head-status-badge', 'unknown', 'Checking…');
        try {
            const data = await api('/test/servo2');
            setBadge('head-status-badge', data.running ? 'ok' : 'fail', data.running ? 'Running' : 'Not running');
        } catch (e) {
            setBadge('head-status-badge', 'fail', 'Error');
        }
    }

    async function sendHeadTest(val) {
        const result = document.getElementById('head-result');
        if (result) result.textContent = 'Sending…';
        try {
            const data = await api('/servo2/cmd', {
                method: 'POST',
                body: { value: val / 100.0 },
            });
            if (result) {
                result.textContent = data.status === 'ok'
                    ? 'Sent ' + val + ' (' + (val / 100.0).toFixed(2) + ')'
                    : 'Error: ' + (data.message || data.status);
            }
        } catch (e) {
            if (result) result.textContent = 'Request failed';
        }
    }

    function initHeadServo() {
        const slider = document.getElementById('head-slider');
        const valLabel = document.getElementById('head-slider-val');

        if (slider && valLabel) {
            slider.addEventListener('input', () => {
                valLabel.textContent = slider.value;
            });
        }

        const btnMin = document.getElementById('btn-head-min');
        const btnCenter = document.getElementById('btn-head-center-test');
        const btnMax = document.getElementById('btn-head-max');

        if (btnMin) btnMin.addEventListener('click', () => {
            if (slider) { slider.value = -100; valLabel.textContent = '-100'; }
            sendHeadTest(-100);
        });
        if (btnCenter) btnCenter.addEventListener('click', () => {
            if (slider) { slider.value = 0; valLabel.textContent = '0'; }
            sendHeadTest(0);
        });
        if (btnMax) btnMax.addEventListener('click', () => {
            if (slider) { slider.value = 100; valLabel.textContent = '100'; }
            sendHeadTest(100);
        });

        if (slider) {
            slider.addEventListener('change', () => sendHeadTest(parseInt(slider.value, 10)));
        }
    }

    // ── Voice AI ─────────────────────────────────────────────────────────

    async function checkVoice() {
        setBadge('voice-status-badge', 'unknown', 'Checking…');
        try {
            const data = await api('/voice/status');
            setText('voice-stt-state', data.stt_available ? 'Ready' : 'Not installed');
            setText('voice-llm-state', data.llm_available ? 'Configured' : 'Not configured');
            setText('voice-tts-state', data.tts_available ? 'Configured' : 'Not configured');
            const allOk = data.stt_available && data.llm_available && data.tts_available;
            setBadge('voice-status-badge', allOk ? 'ok' : 'warn', allOk ? 'Ready' : 'Partial');
        } catch (e) {
            setBadge('voice-status-badge', 'fail', 'Error');
        }
    }

    function initVoice() {
        const btn = document.getElementById('btn-voice-check');
        if (btn) btn.addEventListener('click', checkVoice);
    }

    // ── LiDAR ────────────────────────────────────────────────────────

    async function checkLidar() {
        setBadge('lidar-status-badge', 'unknown', 'Checking…');
        setText('lidar-hz', '—');
        setText('lidar-result', '');
        try {
            const data = await api('/test/lidar');
            if (data.active) {
                setBadge('lidar-status-badge', 'ok', 'Active');
            } else if (data.message && data.message.includes('not found')) {
                setBadge('lidar-status-badge', 'warn', 'No data');
            } else {
                setBadge('lidar-status-badge', 'fail', 'Offline');
            }
            setText('lidar-hz', data.hz != null ? data.hz.toFixed(1) + ' Hz' : '—');
            setText('lidar-result', data.message || '');
        } catch (e) {
            setBadge('lidar-status-badge', 'fail', 'Error');
            setText('lidar-result', 'Request failed');
        }
    }

    function initLidar() {
        const btn = document.getElementById('btn-lidar-check');
        if (btn) btn.addEventListener('click', checkLidar);
    }

    // ── Microphone ───────────────────────────────────────────────────

    let _hasRecording = false;

    async function recordMic() {
        const btnRecord = document.getElementById('btn-mic-record');
        const btnPlay = document.getElementById('btn-mic-play');
        const result = document.getElementById('mic-result');

        if (btnRecord) btnRecord.disabled = true;
        if (btnPlay) btnPlay.disabled = true;
        setBadge('mic-status-badge', 'warn', 'Recording…');
        if (result) result.textContent = 'Recording 3 s…';

        try {
            const data = await api('/audio/record', { method: 'POST' });
            if (data.status === 'ok') {
                _hasRecording = true;
                setBadge('mic-status-badge', 'ok', 'Recorded');
                const kb = data.size_bytes ? (data.size_bytes / 1024).toFixed(1) + ' KB' : '';
                if (result) result.textContent = 'Recorded' + (kb ? ' — ' + kb : '');
                if (btnPlay) btnPlay.disabled = false;
            } else {
                setBadge('mic-status-badge', 'fail', 'Failed');
                if (result) result.textContent = data.detail || data.status || 'Error';
            }
        } catch (e) {
            setBadge('mic-status-badge', 'fail', 'Error');
            if (result) result.textContent = 'Request failed';
        } finally {
            if (btnRecord) btnRecord.disabled = false;
        }
    }

    async function playMic() {
        const btnRecord = document.getElementById('btn-mic-record');
        const btnPlay = document.getElementById('btn-mic-play');
        const result = document.getElementById('mic-result');

        if (btnPlay) btnPlay.disabled = true;
        if (btnRecord) btnRecord.disabled = true;
        if (result) result.textContent = 'Playing back…';

        try {
            const data = await api('/audio/playback', { method: 'POST' });
            if (result) result.textContent = data.status === 'ok' ? 'Playback started' : (data.detail || 'Error');
        } catch (e) {
            if (result) result.textContent = 'Request failed';
        } finally {
            if (btnRecord) btnRecord.disabled = false;
            if (btnPlay) btnPlay.disabled = !_hasRecording;
        }
    }

    function initMic() {
        const btnRecord = document.getElementById('btn-mic-record');
        const btnPlay = document.getElementById('btn-mic-play');
        if (btnRecord) btnRecord.addEventListener('click', recordMic);
        if (btnPlay) btnPlay.addEventListener('click', playMic);
    }

    // ── Camera ───────────────────────────────────────────────────────

    async function checkCamera() {
        setBadge('cam-status-badge', 'unknown', 'Checking…');
        setText('cam-device', '—');
        setText('cam-result', '');
        try {
            const data = await api('/test/camera');
            if (data.available) {
                setBadge('cam-status-badge', 'ok', 'Found');
                setText('cam-device', data.device || '—');
                setText('cam-result', 'Device available');
            } else {
                setBadge('cam-status-badge', 'fail', 'Not found');
                setText('cam-device', 'None');
                setText('cam-result', 'No /dev/video* device found');
            }
        } catch (e) {
            setBadge('cam-status-badge', 'fail', 'Error');
            setText('cam-result', 'Request failed');
        }
    }

    function initCamera() {
        const btn = document.getElementById('btn-cam-check');
        if (btn) btn.addEventListener('click', checkCamera);
    }

    // ── Run all checks ───────────────────────────────────────────────

    function runAllChecks() {
        checkServo();
        checkLidar();
        checkCamera();
        checkHeadServo();
        checkVoice();
    }

    // ── Init ─────────────────────────────────────────────────────────

    document.addEventListener('DOMContentLoaded', () => {
        initServo();
        initLidar();
        initMic();
        initCamera();
        initHeadServo();
        initVoice();
    });

    document.addEventListener('page-change', (e) => {
        if (e.detail === 'test') {
            runAllChecks();
        }
    });
})();
