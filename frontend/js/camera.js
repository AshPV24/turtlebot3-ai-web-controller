/**
 * TurtleBot3 Web Controller - Camera Feed + Object Detection Module
 * Streams Pi Camera feed with optional YOLO detection overlay.
 */
(() => {
    const btnToggle = document.getElementById('btn-camera-toggle');
    const btnDetect = document.getElementById('btn-detect-toggle');
    const panel = document.getElementById('camera-panel');
    const btnClose = document.getElementById('btn-camera-close');
    const feedImg = document.getElementById('camera-feed');
    const placeholder = document.getElementById('camera-placeholder-inner');
    const overlay = document.getElementById('detect-overlay');
    const detectBar = document.getElementById('detect-bar');
    const ctx = overlay ? overlay.getContext('2d') : null;

    let cameraActive = false;
    let detectActive = false;
    let prevBlobUrl = null;
    let latestDetections = [];

    // FPS tracking
    let frameCount = 0;
    let fpsValue = 0;
    let fpsTimer = null;

    const fpsEl = document.createElement('span');
    fpsEl.className = 'camera-fps';
    fpsEl.textContent = '0 FPS';
    const camHeader = panel ? panel.querySelector('.camera-header') : null;
    if (camHeader) camHeader.insertBefore(fpsEl, camHeader.querySelector('.camera-close-btn'));

    function startFpsCounter() {
        frameCount = 0;
        fpsValue = 0;
        fpsTimer = setInterval(() => {
            fpsValue = frameCount;
            frameCount = 0;
            fpsEl.textContent = fpsValue + ' FPS';
        }, 1000);
    }

    function stopFpsCounter() {
        if (fpsTimer) { clearInterval(fpsTimer); fpsTimer = null; }
        fpsEl.textContent = '0 FPS';
    }

    // ── Camera toggle ──────────────────────────────────────────

    if (btnToggle) {
        btnToggle.addEventListener('click', async () => {
            if (cameraActive) {
                await stopCamera();
            } else {
                await startCamera();
            }
        });
    }

    if (btnClose) {
        btnClose.addEventListener('click', async () => {
            await stopCamera();
        });
    }

    async function startCamera() {
        const res = await App.api('/camera/start', { method: 'POST' });
        if (res && res.status === 'ok' && res.connected) {
            cameraActive = true;
            panel.classList.remove('hidden');
            btnToggle.classList.add('active-3d');
            btnToggle.innerHTML = '&#x1F4F7; Camera On';
            feedImg.style.display = 'none';
            placeholder.style.display = 'flex';
            placeholder.textContent = 'Waiting for camera data...';
            startFpsCounter();
        } else {
            alert('Camera not available. Ensure the camera node is running on the robot.');
        }
    }

    async function stopCamera() {
        await App.api('/camera/stop', { method: 'POST' });
        cameraActive = false;
        detectActive = false;
        panel.classList.add('hidden');
        btnToggle.classList.remove('active-3d');
        btnToggle.innerHTML = '&#x1F4F7; Camera';
        if (btnDetect) { btnDetect.classList.remove('active-3d'); btnDetect.innerHTML = '&#x1F916; Detect'; }
        if (prevBlobUrl) { URL.revokeObjectURL(prevBlobUrl); prevBlobUrl = null; }
        feedImg.src = '';
        stopFpsCounter();
        clearOverlay();
        if (detectBar) detectBar.classList.add('hidden');
    }

    // ── Detection toggle ───────────────────────────────────────

    if (btnDetect) {
        btnDetect.addEventListener('click', async () => {
            if (detectActive) {
                await App.api('/detect/stop', { method: 'POST' });
                detectActive = false;
                btnDetect.classList.remove('active-3d');
                btnDetect.innerHTML = '&#x1F916; Detect';
                clearOverlay();
                if (detectBar) detectBar.classList.add('hidden');
            } else {
                if (!cameraActive) await startCamera();
                const res = await App.api('/detect/start', { method: 'POST' });
                if (res && res.status === 'ok') {
                    detectActive = true;
                    btnDetect.classList.add('active-3d');
                    btnDetect.innerHTML = '&#x1F916; Detect On';
                } else {
                    alert(res.message || 'Detection unavailable. Install: pip install ultralytics opencv-python-headless');
                }
            }
        });
    }

    // ── Frame rendering (Blob URLs for 30fps) ──────────────────

    function b64toBlob(b64, mime) {
        const bin = atob(b64);
        const len = bin.length;
        const buf = new Uint8Array(len);
        for (let i = 0; i < len; i++) buf[i] = bin.charCodeAt(i);
        return new Blob([buf], { type: mime });
    }

    document.addEventListener('camera-frame', (e) => {
        if (!cameraActive || !e.detail) return;
        const { format, data } = e.detail;
        if (!data) return;

        const mime = 'image/' + (format || 'jpeg');
        const blob = b64toBlob(data, mime);
        const url = URL.createObjectURL(blob);

        if (prevBlobUrl) URL.revokeObjectURL(prevBlobUrl);
        prevBlobUrl = url;

        feedImg.src = url;
        feedImg.style.display = 'block';
        placeholder.style.display = 'none';
        frameCount++;

        if (detectActive && latestDetections.length > 0) {
            drawDetections();
        }
    });

    // ── Detection overlay rendering ────────────────────────────

    const COLORS = {
        recognized: '#00E5B0',
        person: '#FF4444',
        default_obstacle: '#FF8800',
        default_other: '#44AAFF',
    };

    function getColor(det) {
        if (det.face_name) return COLORS.recognized;
        if (det.label === 'person') return COLORS.person;
        return det.obstacle ? COLORS.default_obstacle : COLORS.default_other;
    }

    function clearOverlay() {
        if (!ctx || !overlay) return;
        ctx.clearRect(0, 0, overlay.width, overlay.height);
        latestDetections = [];
    }

    function drawDetections() {
        if (!ctx || !overlay) return;
        const w = overlay.clientWidth;
        const h = overlay.clientHeight;
        if (overlay.width !== w) overlay.width = w;
        if (overlay.height !== h) overlay.height = h;
        ctx.clearRect(0, 0, w, h);

        for (const det of latestDetections) {
            const [nx1, ny1, nx2, ny2] = det.bbox;
            const x1 = nx1 * w, y1 = ny1 * h;
            const x2 = nx2 * w, y2 = ny2 * h;
            const bw = x2 - x1, bh = y2 - y1;
            const color = getColor(det);

            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.strokeRect(x1, y1, bw, bh);

            const label = det.face_name
                ? `${det.face_name} ${Math.round((det.face_confidence || 0) * 100)}%`
                : `${det.label} ${Math.round(det.confidence * 100)}%`;
            ctx.font = 'bold 11px monospace';
            const tw = ctx.measureText(label).width + 8;
            ctx.fillStyle = color;
            ctx.fillRect(x1, y1 - 16, tw, 16);
            ctx.fillStyle = '#fff';
            ctx.fillText(label, x1 + 4, y1 - 4);
        }
    }

    document.addEventListener('detections-update', (e) => {
        latestDetections = e.detail || [];
        if (detectActive) {
            drawDetections();
            updateDetectBar();
        }
    });

    function updateDetectBar() {
        if (!detectBar) return;
        if (latestDetections.length === 0) {
            detectBar.classList.add('hidden');
            return;
        }
        detectBar.classList.remove('hidden');
        const obstacles = latestDetections.filter(d => d.obstacle);
        const labels = latestDetections.map(d => d.label);
        const unique = [...new Set(labels)];
        detectBar.textContent = `Detected: ${unique.join(', ')}` +
            (obstacles.length > 0 ? ` | ⚠ ${obstacles.length} obstacle(s)` : '');
        detectBar.style.color = obstacles.length > 0 ? '#FF8800' : 'var(--green, #4caf50)';
    }

    // ── Stop camera when leaving mapping page ──────────────────

    document.addEventListener('page-change', (e) => {
        if (e.detail !== 'mapping' && cameraActive) {
            stopCamera();
        }
    });

    // ── Public API for automap module ──────────────────────────

    window.CameraModule = {
        isActive: () => cameraActive,
        startCamera,
        stopCamera,
        isDetecting: () => detectActive,
        startDetection: async () => {
            if (!cameraActive) await startCamera();
            const res = await App.api('/detect/start', { method: 'POST' });
            if (res && res.status === 'ok') {
                detectActive = true;
                if (btnDetect) { btnDetect.classList.add('active-3d'); btnDetect.innerHTML = '&#x1F916; Detect On'; }
            }
        },
    };
})();
