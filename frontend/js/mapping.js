/**
 * TurtleBot3 Web Controller - Mapping Module
 * High-quality SLAM occupancy grid renderer with robot trail,
 * distance-coloured scan overlay, and frontier markers.
 */

(() => {
    const canvas = document.getElementById('map-canvas');
    const ctx = canvas.getContext('2d');
    const placeholder = document.getElementById('mapping-placeholder');
    const mapResEl = document.getElementById('map-resolution');
    const mapSizeEl = document.getElementById('map-size');
    const robotPosEl = document.getElementById('robot-pos');
    const mappingStateEl = document.getElementById('mapping-state');
    const btnStartMapping = document.getElementById('btn-start-mapping');
    const btnStopMapping = document.getElementById('btn-stop-mapping');
    const btnSaveMap = document.getElementById('btn-save-map');
    const btnZoomIn = document.getElementById('btn-zoom-in');
    const btnZoomOut = document.getElementById('btn-zoom-out');
    const btnZoomFit = document.getElementById('btn-zoom-fit');
    const btnToggle3D = document.getElementById('btn-toggle-3d');
    const container3D = document.getElementById('map-3d-container');
    const controls2D = document.getElementById('map-2d-controls');
    const controls3D = document.getElementById('map-3d-controls');

    let is3D = true;
    let lastMapMsg = null;

    let mapImage    = null;
    let mapInfo     = null;
    let offscreen   = null;
    let liveScan    = null;
    let zoom = 1;
    let panX = 0, panY = 0;
    let isDragging = false;
    let lastMouse = { x: 0, y: 0 };
    let isMapping = false;
    let robotPose = null;

    // Robot trail (recent positions for breadcrumb path)
    const TRAIL_MAX = 200;
    let robotTrail = [];
    let lastTrailTime = 0;

    // Animation frame tracking for smooth rendering
    let renderQueued = false;

    function queueRender() {
        if (renderQueued) return;
        renderQueued = true;
        requestAnimationFrame(() => {
            renderQueued = false;
            render();
        });
    }

    // ── Canvas Sizing ───────────────────────────────────────────

    function resizeCanvas() {
        const rect = canvas.parentElement.getBoundingClientRect();
        canvas.width = rect.width * (window.devicePixelRatio || 1);
        canvas.height = rect.height * (window.devicePixelRatio || 1);
        canvas.style.width = rect.width + 'px';
        canvas.style.height = rect.height + 'px';
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        render();
    }

    window.addEventListener('resize', resizeCanvas);

    // ── View state helper ───────────────────────────────────────
    function activateView(use3D) {
        is3D = use3D;
        if (is3D) {
            canvas.classList.add('hidden-2d');
            container3D.classList.add('active');
            controls2D.style.display = 'none';
            controls3D.style.display = '';
            if (btnToggle3D) {
                btnToggle3D.textContent = '2D View';
                btnToggle3D.classList.add('active-3d');
            }
            if (!container3D._3dReady) {
                Mapping3D.init(container3D);
                container3D._3dReady = true;
                // Apply saved shell preference to the 3D scene
                try {
                    const saved = localStorage.getItem('robotShell');
                    if (saved && Mapping3D.setRobotShell) {
                        Mapping3D.setRobotShell(saved);
                    }
                } catch (e) {}
            }
            if (lastMapMsg)              Mapping3D.updateMap(lastMapMsg);
            if (robotPose)               Mapping3D.updateRobot(robotPose);
            if (liveScan && robotPose)   Mapping3D.updateScan(liveScan, robotPose);
            setTimeout(() => Mapping3D.onResize(), 80);
        } else {
            canvas.classList.remove('hidden-2d');
            container3D.classList.remove('active');
            controls2D.style.display = '';
            controls3D.style.display = 'none';
            if (btnToggle3D) {
                btnToggle3D.textContent = '3D View';
                btnToggle3D.classList.remove('active-3d');
            }
            resizeCanvas();
            render();
        }
    }

    document.addEventListener('page-change', (e) => {
        if (e.detail === 'mapping') {
            setTimeout(() => {
                if (is3D) activateView(true);
                else resizeCanvas();
            }, 60);
        }
    });

    // ── Colour palette ──────────────────────────────────────────

    // Occupancy grid colours (dark theme, Roborock-style)
    const COL_UNKNOWN = [18, 18, 28];      // near-black — unexplored
    const COL_FREE    = [38, 42, 56];       // dark grey — explored/free
    const COL_WALL    = [229, 57, 53];      // accent red — walls pop

    // Scan colour gradient (close = red → mid = yellow → far = cyan)
    function scanColour(r, rMax) {
        const t = Math.min(1, r / rMax);
        if (t < 0.33) {
            const s = t / 0.33;
            return `rgba(${255}, ${Math.round(60 + 140 * s)}, ${60}, 0.9)`;
        } else if (t < 0.66) {
            const s = (t - 0.33) / 0.33;
            return `rgba(${Math.round(255 - 200 * s)}, ${200}, ${Math.round(60 + 195 * s)}, 0.85)`;
        } else {
            const s = (t - 0.66) / 0.34;
            return `rgba(${55}, ${Math.round(200 + 55 * s)}, ${255}, 0.8)`;
        }
    }

    // ── Map Data Handling ───────────────────────────────────────

    document.addEventListener('map-update', (e) => {
        try {
            const mapMsg = e.detail;
            if (!mapMsg || !mapMsg.info) return;

            placeholder.classList.add('hidden');
            mapInfo = mapMsg.info;

            const width = mapInfo.width;
            const height = mapInfo.height;
            if (!mapMsg.data || !mapMsg.data.length) return;

            const imageData = new ImageData(width, height);
            const data = mapMsg.data;
            const d = imageData.data;

            for (let i = 0, len = data.length; i < len; i++) {
                const val = data[i];
                const idx = i * 4;

                if (val === -1) {
                    d[idx] = COL_UNKNOWN[0]; d[idx+1] = COL_UNKNOWN[1]; d[idx+2] = COL_UNKNOWN[2];
                } else if (val === 0) {
                    d[idx] = COL_FREE[0]; d[idx+1] = COL_FREE[1]; d[idx+2] = COL_FREE[2];
                } else {
                    // Walls — bright accent colour with intensity based on occupancy confidence
                    const intensity = Math.min(1, val / 80);
                    d[idx]     = Math.round(COL_WALL[0] * intensity);
                    d[idx + 1] = Math.round(COL_WALL[1] * intensity);
                    d[idx + 2] = Math.round(COL_WALL[2] * intensity);
                }
                d[idx + 3] = 255;
            }

            mapImage = imageData;

            if (!offscreen || offscreen.width !== width || offscreen.height !== height) {
                offscreen = document.createElement('canvas');
                offscreen.width = width;
                offscreen.height = height;
            }
            offscreen.getContext('2d').putImageData(mapImage, 0, 0);

            const realW = (width * mapInfo.resolution).toFixed(1);
            const realH = (height * mapInfo.resolution).toFixed(1);
            mapResEl.textContent = `${mapInfo.resolution.toFixed(3)} m/px`;
            mapSizeEl.textContent = `${realW} x ${realH} m  (${width}x${height})`;

            queueRender();
        } catch (err) {
            console.error('[mapping] map-update error:', err);
        }
    });

    document.addEventListener('odom-update', (e) => {
        robotPose = e.detail;
        if (robotPose) {
            robotPosEl.textContent =
                `X: ${robotPose.x.toFixed(2)}  Y: ${robotPose.y.toFixed(2)}  ` +
                `Heading: ${(robotPose.theta * 180 / Math.PI).toFixed(0)}°`;

            const now = performance.now();
            if (now - lastTrailTime > 200) {
                robotTrail.push({ x: robotPose.x, y: robotPose.y });
                if (robotTrail.length > TRAIL_MAX) robotTrail.shift();
                lastTrailTime = now;
            }
        }
        queueRender();
    });

    document.addEventListener('scan-update', (e) => {
        liveScan = e.detail;
        queueRender();
    });

    // ── Helper: world → map-pixel coords ────────────────────────

    function w2p(wx, wy) {
        const res = mapInfo.resolution;
        const ox  = mapInfo.origin.position.x;
        const oy  = mapInfo.origin.position.y;
        return [
            (wx - ox) / res - mapInfo.width  / 2,
            (wy - oy) / res - mapInfo.height / 2,
        ];
    }

    // ── Rendering ───────────────────────────────────────────────

    function render() {
        const cw = canvas.width / (window.devicePixelRatio || 1);
        const ch = canvas.height / (window.devicePixelRatio || 1);
        ctx.clearRect(0, 0, cw, ch);

        // Background
        ctx.fillStyle = '#0a0a12';
        ctx.fillRect(0, 0, cw, ch);

        if (!mapImage || !mapInfo) return;

        ctx.save();
        ctx.translate(cw / 2 + panX, ch / 2 + panY);
        ctx.scale(zoom, zoom);

        // ── Grid underlay (1m lines) ────────────────────────────
        const res = mapInfo.resolution;
        const ox  = mapInfo.origin.position.x;
        const oy  = mapInfo.origin.position.y;
        const mw  = mapInfo.width;
        const mh  = mapInfo.height;
        const gridStep = 1.0 / res;

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
        ctx.lineWidth = 0.5;
        const startCol = Math.floor(-ox / 1.0);
        const startRow = Math.floor(-oy / 1.0);
        for (let g = startCol - 20; g < startCol + 60; g++) {
            const px = (g * 1.0 - ox) / res - mw / 2;
            ctx.beginPath(); ctx.moveTo(px, -mh / 2); ctx.lineTo(px, mh / 2); ctx.stroke();
        }
        for (let g = startRow - 20; g < startRow + 60; g++) {
            const py = mh / 2 - (g * 1.0 - oy) / res;
            ctx.beginPath(); ctx.moveTo(-mw / 2, py); ctx.lineTo(mw / 2, py); ctx.stroke();
        }

        // ── Occupancy grid ──────────────────────────────────────
        ctx.imageSmoothingEnabled = false;
        if (offscreen) ctx.drawImage(offscreen, -mw / 2, -mh / 2);

        // ── Robot trail (fading breadcrumbs) ─────────────────────
        if (robotTrail.length > 1 && mapInfo) {
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            for (let i = 1; i < robotTrail.length; i++) {
                const alpha = (i / robotTrail.length) * 0.6;
                const [x1, y1] = w2p(robotTrail[i - 1].x, robotTrail[i - 1].y);
                const [x2, y2] = w2p(robotTrail[i].x, robotTrail[i].y);
                ctx.strokeStyle = `rgba(229, 57, 53, ${(alpha * 0.7).toFixed(2)})`;
                ctx.lineWidth = Math.max(0.8, 1.8 / zoom);
                ctx.beginPath();
                ctx.moveTo(x1, y1);
                ctx.lineTo(x2, y2);
                ctx.stroke();
            }
        }

        // ── Live scan overlay (distance-coloured) ───────────────
        if (liveScan && robotPose && mapInfo) {
            const ranges   = liveScan.ranges;
            const angleMin = liveScan.angle_min ?? -Math.PI;
            const angleInc = liveScan.angle_increment ?? (2 * Math.PI / (ranges || []).length);
            const rMin     = liveScan.range_min ?? 0.12;
            const rMax     = liveScan.range_max ?? 3.5;
            const rx       = robotPose.x;
            const ry       = robotPose.y;
            const rTheta   = robotPose.theta;
            const dotR     = Math.max(1.2, 2 / zoom);

            if (ranges && ranges.length) {
                // Batch by colour buckets (8 buckets) for performance
                const buckets = 8;
                const bucketPaths = new Array(buckets);
                const bucketCols  = new Array(buckets);
                for (let b = 0; b < buckets; b++) {
                    bucketPaths[b] = [];
                    bucketCols[b] = scanColour((b + 0.5) / buckets * rMax, rMax);
                }

                for (let i = 0; i < ranges.length; i++) {
                    const r = ranges[i];
                    if (!r || r < rMin || r > rMax) continue;
                    const worldAngle = rTheta + angleMin + i * angleInc;
                    const wx = rx + Math.cos(worldAngle) * r;
                    const wy = ry + Math.sin(worldAngle) * r;
                    const [px, py] = w2p(wx, wy);
                    const b = Math.min(buckets - 1, Math.floor((r / rMax) * buckets));
                    bucketPaths[b].push(px, py);
                }

                for (let b = 0; b < buckets; b++) {
                    const pts = bucketPaths[b];
                    if (!pts.length) continue;
                    ctx.fillStyle = bucketCols[b];
                    ctx.beginPath();
                    for (let j = 0; j < pts.length; j += 2) {
                        ctx.moveTo(pts[j] + dotR, pts[j + 1]);
                        ctx.arc(pts[j], pts[j + 1], dotR, 0, Math.PI * 2);
                    }
                    ctx.fill();
                }
            }
        }

        // ── Robot marker ─────────────────────────────────────────
        if (robotPose && mapInfo) {
            const [px, py] = w2p(robotPose.x, robotPose.y);

            ctx.save();
            ctx.translate(px, py);
            ctx.rotate(robotPose.theta);

            const s = 1 / zoom;

            // Pulsing outer glow
            const pulse = 0.15 + 0.12 * Math.sin(performance.now() / 400);
            const grd = ctx.createRadialGradient(0, 0, 0, 0, 0, 20 * s);
            grd.addColorStop(0, `rgba(229, 57, 53, ${pulse.toFixed(2)})`);
            grd.addColorStop(1, 'rgba(229, 57, 53, 0)');
            ctx.beginPath();
            ctx.arc(0, 0, 20 * s, 0, Math.PI * 2);
            ctx.fillStyle = grd;
            ctx.fill();

            // Scan cone (FOV indicator)
            ctx.fillStyle = 'rgba(255, 255, 255, 0.02)';
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.arc(0, 0, 40 * s, -0.45, 0.45);
            ctx.closePath();
            ctx.fill();

            // Body circle (white, like Roborock)
            ctx.fillStyle = '#FFFFFF';
            ctx.strokeStyle = '#121218';
            ctx.lineWidth = 1.5 * s;
            ctx.beginPath();
            ctx.arc(0, 0, 6 * s, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();

            // Direction arrow
            ctx.fillStyle = '#E53935';
            ctx.beginPath();
            ctx.moveTo(18 * s, 0);
            ctx.lineTo(10 * s, -4.5 * s);
            ctx.lineTo(12 * s, 0);
            ctx.lineTo(10 * s, 4.5 * s);
            ctx.closePath();
            ctx.fill();

            ctx.restore();
        }

        // ── Frontier markers ─────────────────────────────────────
        if (mapInfo && window.ExploreModule && window.ExploreModule.isExploring()) {
            const fList = window.ExploreModule.getFrontiers();
            const dotR  = Math.max(2.5, 4 / zoom);

            for (const f of fList) {
                const [px, py] = w2p(f.x, f.y);

                if (f.is_target) {
                    // Pulsing target
                    const tp = 0.6 + 0.35 * Math.sin(performance.now() / 300);
                    ctx.fillStyle = `rgba(255, 176, 32, ${tp.toFixed(2)})`;
                    ctx.beginPath();
                    ctx.arc(px, py, dotR * 2, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.strokeStyle = '#ffb020';
                    ctx.lineWidth = 1.5 / zoom;
                    ctx.setLineDash([3 / zoom, 3 / zoom]);
                    ctx.beginPath();
                    ctx.arc(px, py, dotR * 3.5, 0, Math.PI * 2);
                    ctx.stroke();
                    ctx.setLineDash([]);
                } else {
                    ctx.fillStyle = 'rgba(66, 165, 245, 0.55)';
                    ctx.beginPath();
                    ctx.arc(px, py, dotR, 0, Math.PI * 2);
                    ctx.fill();
                }
            }
        }

        ctx.restore();

        // ── HUD: scale bar ───────────────────────────────────────
        if (mapInfo) {
            const scaleM = 1.0;
            const scalePx = (scaleM / mapInfo.resolution) * zoom;
            const barX = cw - 30 - scalePx;
            const barY = ch - 45;
            ctx.strokeStyle = 'rgba(152, 152, 168, 0.4)';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(barX, barY); ctx.lineTo(barX + scalePx, barY);
            ctx.moveTo(barX, barY - 4); ctx.lineTo(barX, barY + 4);
            ctx.moveTo(barX + scalePx, barY - 4); ctx.lineTo(barX + scalePx, barY + 4);
            ctx.stroke();
            ctx.font = '11px "JetBrains Mono", monospace';
            ctx.fillStyle = 'rgba(152, 152, 168, 0.4)';
            ctx.textAlign = 'center';
            ctx.fillText('1 m', barX + scalePx / 2, barY - 8);
        }
    }

    // Keep pulsing effects smooth
    setInterval(() => {
        const mappingPage = document.getElementById('page-mapping');
        if (mappingPage && mappingPage.classList.contains('active')) {
            queueRender();
        }
    }, 80);

    // ── Pan & Zoom ──────────────────────────────────────────────

    // ── Pose-estimate click mode ────────────────────────────────
    // When active, a click on the 2D map is interpreted as the robot's
    // pose hint (RViz "2D Pose Estimate" equivalent). First click sets
    // position, optional drag sets heading.
    let poseMode = false;
    let posePending = null;  // { wx, wy } awaiting heading

    function screenToWorld(clientX, clientY) {
        if (!mapInfo) return null;
        const rect = canvas.getBoundingClientRect();
        const mx = clientX - rect.left;
        const my = clientY - rect.top;
        const cw = canvas.width / (window.devicePixelRatio || 1);
        const ch = canvas.height / (window.devicePixelRatio || 1);
        // Undo translate + scale, then inverse of w2p
        const x = (mx - (cw / 2 + panX)) / zoom;
        const y = (my - (ch / 2 + panY)) / zoom;
        const res = mapInfo.resolution;
        const ox = mapInfo.origin.position.x;
        const oy = mapInfo.origin.position.y;
        const wx = (x + mapInfo.width / 2) * res + ox;
        const wy = (y + mapInfo.height / 2) * res + oy;
        return { wx, wy };
    }

    function enablePoseMode(on) {
        poseMode = !!on;
        posePending = null;
        canvas.style.cursor = poseMode ? 'crosshair' : 'grab';
        const btn = document.getElementById('btn-set-pose');
        if (btn) btn.classList.toggle('active', poseMode);
    }

    canvas.addEventListener('mousedown', (e) => {
        // Pose-estimate click intercepts dragging
        if (poseMode) {
            const w = screenToWorld(e.clientX, e.clientY);
            if (w) {
                posePending = w;
                lastMouse = { x: e.clientX, y: e.clientY };
            }
            return;
        }
        isDragging = true;
        lastMouse = { x: e.clientX, y: e.clientY };
        canvas.style.cursor = 'grabbing';
    });

    canvas.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        panX += e.clientX - lastMouse.x;
        panY += e.clientY - lastMouse.y;
        lastMouse = { x: e.clientX, y: e.clientY };
        queueRender();
    });

    canvas.addEventListener('mouseup', async (e) => {
        // Pose mode: on mouse-up compute heading from drag and POST it
        if (poseMode && posePending) {
            const w2 = screenToWorld(e.clientX, e.clientY);
            let theta = 0.0;
            if (w2) {
                const dx = w2.wx - posePending.wx;
                const dy = w2.wy - posePending.wy;
                // Require a small drag — otherwise keep theta=0
                if (Math.hypot(dx, dy) > 0.05) {
                    theta = Math.atan2(dy, dx);
                }
            }
            const payload = { x: posePending.wx, y: posePending.wy, theta };
            console.log('[localization] set pose estimate:', payload);
            try {
                const res = await App.api('/mapping/relocalize', {
                    method: 'POST', body: payload,
                });
                showLocBadge(res.status === 'ok'
                    ? `Pose set: (${payload.x.toFixed(2)}, ${payload.y.toFixed(2)})`
                    : (res.message || 'Pose estimate failed'));
            } catch (err) {
                showLocBadge('Pose estimate failed: ' + err.message);
            }
            enablePoseMode(false);
            return;
        }
        isDragging = false;
        canvas.style.cursor = 'grab';
    });

    canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const delta = e.deltaY > 0 ? 0.9 : 1.1;
        zoom = Math.max(0.1, Math.min(20, zoom * delta));
        queueRender();
    });

    btnZoomIn.addEventListener('click', () => { zoom = Math.min(20, zoom * 1.3); render(); });
    btnZoomOut.addEventListener('click', () => { zoom = Math.max(0.1, zoom / 1.3); render(); });
    btnZoomFit.addEventListener('click', () => {
        if (mapInfo) {
            const cw = canvas.width / (window.devicePixelRatio || 1);
            const ch = canvas.height / (window.devicePixelRatio || 1);
            const fitZ = Math.min(cw / mapInfo.width, ch / mapInfo.height) * 0.85;
            zoom = Math.max(0.1, Math.min(20, fitZ));
        } else {
            zoom = 1;
        }
        panX = 0;
        panY = 0;
        render();
    });

    // ── Mapping Controls ────────────────────────────────────────

    btnStartMapping.addEventListener('click', async () => {
        btnStartMapping.disabled = true;
        mappingStateEl.textContent = 'Connecting...';

        const res = await App.api('/mapping/start', { method: 'POST' });

        if (res.status === 'ok' && res.connected) {
            isMapping = true;
            mappingStateEl.textContent = 'Mapping';
            mappingStateEl.classList.add('active');
            btnStopMapping.disabled = false;
            btnSaveMap.disabled = false;
            placeholder.innerHTML = `
                <div class="placeholder-icon">&#x1F4E1;</div>
                <p>Receiving map data...</p>
                <p class="placeholder-sub">Drive the robot around to build the map</p>`;
        } else {
            mappingStateEl.textContent = 'Not Connected';
            btnStartMapping.disabled = false;
            placeholder.innerHTML = `
                <div class="placeholder-icon" style="font-size:40px">&#x26A0;</div>
                <p>Robot not connected</p>
                <p class="placeholder-sub">Connect to the robot first, then ensure SLAM Toolbox is running</p>`;
        }
    });

    btnStopMapping.addEventListener('click', async () => {
        await App.api('/mapping/stop', { method: 'POST' });
        isMapping = false;
        mappingStateEl.textContent = 'Stopped';
        mappingStateEl.classList.remove('active');
        btnStartMapping.disabled = false;
        btnStopMapping.disabled = true;
    });

    btnSaveMap.addEventListener('click', async () => {
        btnSaveMap.textContent = 'Saving...';
        btnSaveMap.disabled = true;
        const res = await App.api('/mapping/save', { method: 'POST' });
        btnSaveMap.textContent = 'Save Map';
        btnSaveMap.disabled = false;
        if (res.status === 'ok') {
            mappingStateEl.textContent = 'Map Saved';
            setTimeout(() => {
                mappingStateEl.textContent = isMapping ? 'Mapping' : 'Stopped';
            }, 3000);
        } else {
            alert(res.message || 'Save failed — check slam_toolbox is running on the robot');
        }
    });

    // ── 3D View toggle button ───────────────────────────────────
    if (btnToggle3D) {
        btnToggle3D.addEventListener('click', () => activateView(!is3D));
    }

    // ── Robot shell (skin) picker ───────────────────────────────
    const shellPicker = document.getElementById('robot-shell-picker');
    if (shellPicker) {
        const shellBtns = shellPicker.querySelectorAll('.shell-opt');
        console.log('[shell-picker] init, found', shellBtns.length, 'options');

        function setActiveShell(name, persist) {
            console.log('[shell-picker] applying skin:', name,
                        '| 3D ready?', !!(container3D && container3D._3dReady),
                        '| Mapping3D.setRobotShell?', !!(window.Mapping3D && window.Mapping3D.setRobotShell));
            shellBtns.forEach(b => {
                const on = b.dataset.shell === name;
                b.classList.toggle('active', on);
                b.setAttribute('aria-checked', on ? 'true' : 'false');
            });
            if (persist !== false) {
                try { localStorage.setItem('robotShell', name); } catch (e) {}
            }
            // Lazy-init the 3D view so the skin can switch immediately
            // even if the user hasn't toggled to 3D yet.
            if (container3D && !container3D._3dReady &&
                typeof Mapping3D !== 'undefined' && Mapping3D.init) {
                try {
                    Mapping3D.init(container3D);
                    container3D._3dReady = true;
                } catch (e) {
                    console.warn('[shell-picker] could not init 3D yet:', e);
                }
            }
            if (typeof Mapping3D !== 'undefined' && Mapping3D.setRobotShell) {
                Mapping3D.setRobotShell(name);
            }
        }

        // Initialise highlight from saved preference
        try {
            const saved = localStorage.getItem('robotShell');
            if (saved) {
                shellBtns.forEach(b => {
                    const on = b.dataset.shell === saved;
                    b.classList.toggle('active', on);
                    b.setAttribute('aria-checked', on ? 'true' : 'false');
                });
            }
        } catch (e) {}

        shellBtns.forEach(btn => {
            btn.addEventListener('click', (ev) => {
                ev.preventDefault();
                setActiveShell(btn.dataset.shell, true);
            });
        });
    } else {
        console.warn('[shell-picker] #robot-shell-picker not found in DOM');
    }

    // ── Relocalization controls ─────────────────────────────────
    const btnLoadMap = document.getElementById('btn-load-map');
    const btnSetPose = document.getElementById('btn-set-pose');
    const btnAutoRel = document.getElementById('btn-auto-relocalize');
    const locBadge   = document.getElementById('loc-status-badge');
    let locBadgeTimer = null;

    function showLocBadge(text, cls) {
        if (!locBadge) return;
        locBadge.textContent = text;
        locBadge.classList.remove('hidden', 'badge-muted', 'badge-accent', 'badge-success', 'badge-danger');
        locBadge.classList.add(cls || 'badge-accent');
        clearTimeout(locBadgeTimer);
        locBadgeTimer = setTimeout(() => {
            // Don't auto-hide while actively localizing
            if (!locBadge.dataset.persistent) locBadge.classList.add('hidden');
        }, 6000);
    }

    if (btnLoadMap) {
        btnLoadMap.addEventListener('click', async () => {
            btnLoadMap.disabled = true;
            const origLabel = btnLoadMap.innerHTML;
            btnLoadMap.textContent = 'Loading...';
            try {
                const res = await App.api('/mapping/load', {
                    method: 'POST', body: {},
                });
                if (res.status === 'ok') {
                    showLocBadge('Map loaded — localizing...', 'badge-accent');
                    if (btnAutoRel) btnAutoRel.classList.remove('hidden');
                } else {
                    showLocBadge(res.message || 'Load failed', 'badge-danger');
                }
            } catch (err) {
                showLocBadge('Load failed: ' + err.message, 'badge-danger');
            } finally {
                btnLoadMap.disabled = false;
                btnLoadMap.innerHTML = origLabel;
            }
        });
    }

    if (btnSetPose) {
        btnSetPose.addEventListener('click', () => {
            enablePoseMode(!poseMode);
            if (poseMode) {
                showLocBadge('Click the map to set the robot\'s position. ' +
                             'Drag to set heading.', 'badge-accent');
            }
        });
    }

    if (btnAutoRel) {
        btnAutoRel.addEventListener('click', async () => {
            btnAutoRel.disabled = true;
            try {
                const res = await App.api('/mapping/auto_relocalize', {
                    method: 'POST', body: { duration_s: 6.0, angular_vel: 0.6 },
                });
                showLocBadge(res.message || 'Auto-relocalizing...', 'badge-accent');
            } catch (err) {
                showLocBadge('Auto-relocalize failed: ' + err.message, 'badge-danger');
            } finally {
                setTimeout(() => { btnAutoRel.disabled = false; }, 6500);
            }
        });
    }

    // Listen for localization status broadcasts from the backend/simulator
    document.addEventListener('localization-status', (e) => {
        const d = e.detail || {};
        if (!locBadge) return;
        if (d.state === 'localized') {
            showLocBadge(`Localized · σ=${d.uncertainty}`, 'badge-success');
            locBadge.dataset.persistent = '';  // can hide
        } else if (d.state === 'localizing') {
            locBadge.dataset.persistent = '1';  // keep showing
            showLocBadge(`Localizing... σ=${d.uncertainty}`, 'badge-accent');
            if (btnAutoRel) btnAutoRel.classList.remove('hidden');
        } else if (d.state === 'map_saved') {
            showLocBadge('Map saved — ready to relocalize', 'badge-success');
        }
    });

    // Feed live data to 3D scene when it's active
    document.addEventListener('map-update', (e) => {
        lastMapMsg = e.detail;
        if (is3D && container3D._3dReady) Mapping3D.updateMap(e.detail);
    });
    document.addEventListener('scan-update', (e) => {
        if (is3D && container3D._3dReady && robotPose)
            Mapping3D.updateScan(e.detail, robotPose);
    });
    document.addEventListener('odom-update', (e) => {
        if (is3D && container3D._3dReady && e.detail)
            Mapping3D.updateRobot(e.detail);
    });

    // ── Frontier data → 3D view ──────────────────────────────────
    document.addEventListener('explore-frontiers', (e) => {
        if (is3D && container3D._3dReady && e.detail && e.detail.frontiers)
            Mapping3D.updateFrontiers(e.detail.frontiers);
        queueRender();
    });

    // ── Public: export map data for navigation page ─────────────
    window.MappingModule = {
        getMapImage: () => mapImage,
        getMapInfo: () => mapInfo,
    };
})();
