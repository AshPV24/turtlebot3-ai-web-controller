/**
 * TurtleBot3 Web Controller - LiDAR Radar Visualizer (v2.1)
 *
 * Fixes vs v2: replaced OffscreenCanvas (brittle) with regular canvas,
 * added canvas-size guards, added null-safety for incoming scan data.
 *
 * Improvements vs v1:
 *  • Spike-filter: discards isolated noise readings that differ from both
 *    neighbours by > 25 cm (glass reflections / hardware jitter)
 *  • Batched colour draw: groups ~360 pts into 12 colour buckets →
 *    12 ctx.fill() calls instead of 360, ≈ 3× faster per frame
 *  • Grid cached on an offscreen <canvas> – only redrawn on resize
 *  • Trail stores compact Float32Array instead of full scan objects
 *  • MAX_DISPLAY_M = 3.5 m matches LDS-02 physical max range
 */

(() => {
    const canvas  = document.getElementById('lidar-canvas');
    const ctx     = canvas.getContext('2d');
    const ph      = document.getElementById('lidar-placeholder');
    const btnSub  = document.getElementById('btn-lidar-start');
    const btnStop = document.getElementById('btn-lidar-stop');
    const elMin   = document.getElementById('lidar-min-dist');
    const elMax   = document.getElementById('lidar-max-dist');
    const elPts   = document.getElementById('lidar-points');
    const elHz    = document.getElementById('lidar-hz');
    const elRange = document.getElementById('lidar-range');

    if (!canvas || !ctx) return; // element not on this page

    // ── Config ───────────────────────────────────────────────────
    const MAX_M      = 3.5;    // LDS-02 physical max range (m)
    const TRAIL_FRAMES = 5;
    const POINT_R    = 2.5;    // dot radius px
    const RINGS      = [0.5, 1, 1.5, 2, 2.5, 3, 3.5];
    const N_BUCKETS  = 12;     // colour bands for batched drawing
    const SPIKE_THR  = 0.25;   // m – neighbour-difference threshold
    const SELF_R     = 0.20;   // m – ignore readings closer than this (robot own body)

    // ── Boundary accumulator config ─────────────────────────────
    const GRID_RES       = 0.05;    // metres per cell (5 cm)
    const GRID_HALF      = Math.ceil(MAX_M / GRID_RES); // cells from centre
    const GRID_SIZE      = GRID_HALF * 2 + 1;           // full grid dimension
    const ACCUM_PERIOD   = 60;      // seconds for initial accumulation
    const MIN_SCANS_FOR_BOUNDARY = 30; // minimum total scans before classifying
    const BOUNDARY_RATIO = 0.6;     // hit_ratio above this = stationary wall
    const MOVING_RATIO   = 0.3;     // hit_ratio below this = moving/noise

    // ── State ────────────────────────────────────────────────────
    let subscribed    = false;
    let manualStopped = false; // true after user clicks Stop — prevents auto-restart
    let liveScan    = null;    // Float32Array [angle, r, angle, r …]
    let trail       = [];      // array of Float32Array (past frames)
    let rafId       = null;
    let sweepAngle  = 0;

    let hzCount = 0;
    let hzTimer = performance.now();

    // Boundary accumulator state
    let gridHits    = null;    // Uint16Array[GRID_SIZE * GRID_SIZE] – hit counts
    let totalScans  = 0;       // total scan frames received
    let accumStart  = 0;       // timestamp when accumulation started
    let boundaryMapped = false; // true after ACCUM_PERIOD elapsed

    const elBoundaryStatus = document.getElementById('lidar-boundary-status');

    function resetBoundaryGrid() {
        gridHits = new Uint16Array(GRID_SIZE * GRID_SIZE);
        totalScans = 0;
        accumStart = 0;
        boundaryMapped = false;
        if (elBoundaryStatus) elBoundaryStatus.textContent = 'Idle';
    }

    function accumScan(data) {
        // data is Float32Array [angle, r, angle, r, ...]
        if (!data || !data.length) return;
        if (!gridHits) resetBoundaryGrid();
        if (!accumStart) accumStart = performance.now() / 1000;

        totalScans++;

        for (let i = 0; i < data.length; i += 2) {
            const angle = data[i];
            const r     = data[i + 1];
            // Convert polar to grid cell
            const wx =  Math.sin(angle) * r;   // world x (right)
            const wy = -Math.cos(angle) * r;   // world y (up = forward)
            const gx = Math.round(wx / GRID_RES) + GRID_HALF;
            const gy = Math.round(wy / GRID_RES) + GRID_HALF;
            if (gx >= 0 && gx < GRID_SIZE && gy >= 0 && gy < GRID_SIZE) {
                const idx = gy * GRID_SIZE + gx;
                if (gridHits[idx] < 65535) gridHits[idx]++;
            }
        }

        // Update status
        const elapsed = performance.now() / 1000 - accumStart;
        if (elBoundaryStatus) {
            if (elapsed < ACCUM_PERIOD) {
                const remaining = Math.ceil(ACCUM_PERIOD - elapsed);
                elBoundaryStatus.textContent = `Scanning... ${remaining}s`;
            } else if (!boundaryMapped) {
                boundaryMapped = true;
                elBoundaryStatus.textContent = 'Boundary mapped';
            }
        }
    }

    // Grid cache – a normal <canvas> element, rebuilt on resize
    let gridEl  = null;
    let gridCtx = null;

    // ── Canvas helpers ───────────────────────────────────────────

    function dims() {
        const W = canvas.width  || 500;
        const H = canvas.height || 500;
        const cx = W / 2, cy = H / 2;
        const R  = Math.min(cx, cy) - 24;
        return { W, H, cx, cy, R, scale: R / MAX_M };
    }

    function resizeCanvas() {
        if (!canvas.parentElement) return;
        const rect = canvas.parentElement.getBoundingClientRect();
        canvas.width  = rect.width  || 500;
        canvas.height = rect.height || 500;
        gridEl = null; // force grid rebuild
    }

    window.addEventListener('resize', () => { resizeCanvas(); });

    document.addEventListener('page-change', e => {
        if (e.detail === 'lidar') {
            setTimeout(() => {
                resizeCanvas();
                startRender();
                // Auto-start if connected, not manually stopped, and not already running
                if (!subscribed && !manualStopped && App.state.connected && btnSub && !btnSub.disabled) {
                    btnSub.click();
                }
            }, 150);
        } else {
            stopRender();
        }
    });

    // ── Scan processing ──────────────────────────────────────────
    // Returns a compact Float32Array [angle0, r0, angle1, r1 …]

    function buildCompact(msg) {
        if (!msg || !Array.isArray(msg.ranges) || !msg.ranges.length) {
            return { data: new Float32Array(0), validCount: 0, minR: 0, maxR: 0, rangeMax: MAX_M };
        }

        const ranges   = msg.ranges;
        const len      = ranges.length;
        const angleMin = (msg.angle_min      !== undefined) ? msg.angle_min      : -Math.PI;
        const angleInc = (msg.angle_increment !== undefined) ? msg.angle_increment : (2 * Math.PI / len);
        const rMin     = Math.max((msg.range_min !== undefined) ? msg.range_min : 0.12, SELF_R);
        const rMax     = Math.min((msg.range_max !== undefined) ? msg.range_max : 12, MAX_M);

        const buf = [];
        let validCount = 0, minR = Infinity, maxR = 0;

        for (let i = 0; i < len; i++) {
            const r = ranges[i];
            if (!r || r < rMin || r > rMax) continue;

            // 3-point spike filter
            const rP = ranges[(i - 1 + len) % len] || r;
            const rN = ranges[(i + 1) % len]        || r;
            if (rP > rMin && rN > rMin &&
                Math.abs(r - rP) > SPIKE_THR && Math.abs(r - rN) > SPIKE_THR) continue;

            buf.push(angleMin + i * angleInc, r);
            validCount++;
            if (r < minR) minR = r;
            if (r > maxR) maxR = r;
        }

        return {
            data: new Float32Array(buf),
            validCount,
            minR: (minR === Infinity) ? 0 : minR,
            maxR,
            rangeMax: (msg.range_max !== undefined) ? msg.range_max : MAX_M,
        };
    }

    // ── WebSocket events ─────────────────────────────────────────

    document.addEventListener('scan-update', e => {
        // Ignore incoming scan data if user manually stopped the feed
        if (manualStopped) return;

        // Auto-activate on first scan frame after connecting
        if (!subscribed) {
            subscribed = true;
            if (btnSub)  btnSub.disabled  = true;
            if (btnStop) btnStop.disabled = false;
        }

        const c = buildCompact(e.detail);
        liveScan = c.data;

        trail.push(c.data);
        if (trail.length > TRAIL_FRAMES) trail.shift();

        // Feed boundary accumulator
        accumScan(c.data);

        // Stats
        hzCount++;
        const now = performance.now();
        if (now - hzTimer >= 1000) {
            if (elHz) elHz.textContent = `${hzCount} Hz`;
            hzCount = 0; hzTimer = now;
        }
        if (elMin)   elMin.textContent   = `${c.minR.toFixed(2)} m`;
        if (elMax)   elMax.textContent   = `${c.maxR.toFixed(2)} m`;
        if (elPts)   elPts.textContent   = c.validCount;
        if (elRange) elRange.textContent = `${c.rangeMax.toFixed(1)} m`;
        if (ph) ph.classList.add('hidden');
    });

    // ── Buttons ──────────────────────────────────────────────────

    if (btnSub) {
        btnSub.addEventListener('click', async () => {
            btnSub.disabled = true;
            manualStopped = false;
            const res = await App.api('/mapping/subscribe_scan', { method: 'POST' });
            if (res && res.status === 'ok' && res.connected) {
                subscribed = true;
                btnStop.disabled = false;
                if (ph) ph.innerHTML = `
                    <div class="placeholder-icon">&#x1F4E1;</div>
                    <p>Waiting for scan data…</p>
                    <p class="placeholder-sub">Ensure bringup is running on the robot</p>`;
            } else {
                btnSub.disabled = false;
                if (ph) ph.innerHTML = `
                    <div class="placeholder-icon" style="font-size:40px">&#x26A0;</div>
                    <p>Robot not connected</p>
                    <p class="placeholder-sub">Connect on the Connect tab first</p>`;
            }
        });
    }

    if (btnStop) {
        btnStop.addEventListener('click', async () => {
            manualStopped = true;
            subscribed    = false;
            liveScan      = null;
            trail         = [];
            resetBoundaryGrid();
            if (btnSub)  btnSub.disabled  = false;
            if (btnStop) btnStop.disabled = true;
            // Tell backend to stop sending scan data
            await App.api('/mapping/unsubscribe_scan', { method: 'POST' }).catch(() => {});
            if (ph) {
                ph.classList.remove('hidden');
                ph.innerHTML = `
                    <div class="placeholder-icon">&#x1F6F8;</div>
                    <p>LiDAR feed stopped</p>
                    <p class="placeholder-sub">Click Start LiDAR to resume</p>`;
            }
        });
    }

    // ── Render loop ──────────────────────────────────────────────

    function startRender() {
        if (!rafId) { resizeCanvas(); rafId = requestAnimationFrame(loop); }
    }
    function stopRender() {
        if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    }

    function loop() {
        sweepAngle = (sweepAngle + 0.025) % (2 * Math.PI);
        try { draw(); } catch (err) { console.error('LiDAR draw error:', err); }
        rafId = requestAnimationFrame(loop);
    }

    // ── Static grid (cached in a regular <canvas> element) ───────

    function ensureGrid(W, H) {
        if (gridEl && gridEl.width === W && gridEl.height === H) return;

        gridEl = document.createElement('canvas');
        gridEl.width  = W;
        gridEl.height = H;
        gridCtx = gridEl.getContext('2d');
        const gc = gridCtx;
        const cx = W / 2, cy = H / 2;
        const R  = Math.min(cx, cy) - 24;
        const scale = R / MAX_M;

        // Background
        gc.fillStyle = '#04090f';
        gc.fillRect(0, 0, W, H);

        // Range rings
        RINGS.forEach(m => {
            const r = m * scale;
            if (r > R + 2) return;
            gc.beginPath();
            gc.arc(cx, cy, r, 0, 2 * Math.PI);
            const major = (m % 1 === 0);
            gc.strokeStyle = major ? 'rgba(0,229,176,0.22)' : 'rgba(0,229,176,0.10)';
            gc.lineWidth   = major ? 1.5 : 0.8;
            gc.stroke();
            if (major) {
                gc.fillStyle = 'rgba(0,229,176,0.4)';
                gc.font      = '10px monospace';
                gc.fillText(`${m}m`, cx + r + 3, cy - 3);
            }
        });

        // Crosshairs
        gc.strokeStyle = 'rgba(0,229,176,0.10)';
        gc.lineWidth   = 0.8;
        [0, 45, 90, 135].forEach(deg => {
            const a = deg * Math.PI / 180;
            gc.beginPath();
            gc.moveTo(cx + Math.sin(a) * R, cy - Math.cos(a) * R);
            gc.lineTo(cx - Math.sin(a) * R, cy + Math.cos(a) * R);
            gc.stroke();
        });

        // Cardinal labels
        gc.fillStyle = 'rgba(0,229,176,0.45)';
        gc.font      = '10px monospace';
        gc.textAlign = 'center';
        [['N', 0], ['E', 90], ['S', 180], ['W', 270]].forEach(([lbl, deg]) => {
            const a = deg * Math.PI / 180;
            gc.fillText(lbl, cx + Math.sin(a) * (R + 14), cy - Math.cos(a) * (R + 14) + 4);
        });
        gc.textAlign = 'left';
    }

    // ── Colour helper ────────────────────────────────────────────
    // t ∈ [0, 1]: 0 = close (red), 1 = far (cyan)

    function bucketColor(b, alpha) {
        const t  = (b + 0.5) / N_BUCKETS;
        const cr = Math.round(255 * Math.max(0, 1 - 1.8 * t));
        const cg = Math.round(t < 0.5 ? 360 * t : 180 + 98 * (t - 0.5));
        const cb = Math.round(10 + 166 * Math.min(1, t * 1.4));
        return `rgba(${cr},${cg},${cb},${alpha})`;
    }

    // ── Draw helpers ─────────────────────────────────────────────

    function drawPoints(data, cx, cy, scale, alpha, radius) {
        if (!data || !data.length) return;

        // Bin into colour buckets, storing flat [x, y, x, y …] per bucket
        const buckets = Array.from({ length: N_BUCKETS }, () => []);
        for (let i = 0; i < data.length; i += 2) {
            const angle = data[i];
            const r     = data[i + 1];
            const b     = Math.min(N_BUCKETS - 1, Math.floor((r / MAX_M) * N_BUCKETS));
            buckets[b].push(
                cx + Math.sin(angle) * r * scale,
                cy - Math.cos(angle) * r * scale,
            );
        }

        for (let b = 0; b < N_BUCKETS; b++) {
            const pts = buckets[b];
            if (!pts.length) continue;
            ctx.fillStyle = bucketColor(b, alpha);
            ctx.beginPath();
            for (let j = 0; j < pts.length; j += 2) {
                ctx.moveTo(pts[j] + radius, pts[j + 1]);
                ctx.arc(pts[j], pts[j + 1], radius, 0, 2 * Math.PI);
            }
            ctx.fill();
        }
    }

    function drawAlert(data, cx, cy, scale) {
        if (!data || !data.length) return;
        let minR = Infinity, minA = 0;
        for (let i = 0; i < data.length; i += 2) {
            if (data[i + 1] < minR) { minR = data[i + 1]; minA = data[i]; }
        }
        if (minR === Infinity) return;

        const px = cx + Math.sin(minA) * minR * scale;
        const py = cy - Math.cos(minA) * minR * scale;

        // Dashed line to closest point
        ctx.strokeStyle = 'rgba(255,150,0,0.22)';
        ctx.lineWidth   = 1;
        ctx.setLineDash([4, 6]);
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(px, py); ctx.stroke();
        ctx.setLineDash([]);

        // Pulsing ring when very close
        if (minR < 0.5) {
            const pulse = 0.5 + 0.5 * Math.sin(Date.now() / 180);
            ctx.strokeStyle = `rgba(255,55,85,${pulse})`;
            ctx.lineWidth   = 2;
            ctx.beginPath(); ctx.arc(px, py, 11, 0, 2 * Math.PI); ctx.stroke();
        }
    }

    function drawRobot(cx, cy) {
        // Glow halo
        const grd = ctx.createRadialGradient(cx, cy, 0, cx, cy, 20);
        grd.addColorStop(0, 'rgba(0,229,176,0.22)');
        grd.addColorStop(1, 'rgba(0,229,176,0)');
        ctx.beginPath(); ctx.arc(cx, cy, 20, 0, 2 * Math.PI);
        ctx.fillStyle = grd; ctx.fill();

        // Body
        ctx.beginPath(); ctx.arc(cx, cy, 7, 0, 2 * Math.PI);
        ctx.fillStyle = '#00e5b0'; ctx.fill();
        ctx.strokeStyle = '#04090f'; ctx.lineWidth = 2; ctx.stroke();

        // Forward arrow (points up = robot front)
        ctx.strokeStyle = '#00e5b0'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(cx, cy - 7); ctx.lineTo(cx, cy - 20); ctx.stroke();
        ctx.fillStyle = '#00e5b0';
        ctx.beginPath();
        ctx.moveTo(cx - 4, cy - 16);
        ctx.lineTo(cx,     cy - 22);
        ctx.lineTo(cx + 4, cy - 16);
        ctx.fill();

        ctx.fillStyle = 'rgba(0,229,176,0.5)';
        ctx.font      = '9px monospace';
        ctx.textAlign = 'center';
        ctx.fillText('FRONT', cx, cy - 26);
        ctx.textAlign = 'left';
    }

    // ── Boundary & moving-object drawing ────────────────────────

    function drawBoundary(cx, cy, scale) {
        if (!gridHits || totalScans < MIN_SCANS_FOR_BOUNDARY) return;

        const cellPx = GRID_RES * scale;
        const halfPx = cellPx / 2;

        // Collect stationary and moving cells
        ctx.beginPath();
        let hasStationary = false;

        for (let gy = 0; gy < GRID_SIZE; gy++) {
            for (let gx = 0; gx < GRID_SIZE; gx++) {
                const idx = gy * GRID_SIZE + gx;
                const hits = gridHits[idx];
                if (hits === 0) continue;

                const ratio = hits / totalScans;

                // Convert grid cell back to pixel position
                const wx = (gx - GRID_HALF) * GRID_RES;
                const wy = (gy - GRID_HALF) * GRID_RES;
                const px = cx + wx * scale;
                const py = cy + wy * scale;

                if (ratio >= BOUNDARY_RATIO) {
                    // Stationary boundary - collect for batch draw
                    ctx.rect(px - halfPx, py - halfPx, cellPx, cellPx);
                    hasStationary = true;
                }
            }
        }

        // Draw all stationary cells in one fill call
        if (hasStationary) {
            const alpha = boundaryMapped ? 0.85 : 0.4;
            ctx.fillStyle = `rgba(255,255,255,${alpha})`;
            ctx.fill();
        }

        // Draw moving objects (separate pass, dimmer)
        ctx.beginPath();
        let hasMoving = false;
        for (let gy = 0; gy < GRID_SIZE; gy++) {
            for (let gx = 0; gx < GRID_SIZE; gx++) {
                const idx = gy * GRID_SIZE + gx;
                const hits = gridHits[idx];
                if (hits === 0) continue;

                const ratio = hits / totalScans;
                if (ratio > 0.05 && ratio < MOVING_RATIO) {
                    const wx = (gx - GRID_HALF) * GRID_RES;
                    const wy = (gy - GRID_HALF) * GRID_RES;
                    const px = cx + wx * scale;
                    const py = cy + wy * scale;
                    ctx.moveTo(px + 1.5, py);
                    ctx.arc(px, py, 1.5, 0, 2 * Math.PI);
                    hasMoving = true;
                }
            }
        }
        if (hasMoving) {
            ctx.fillStyle = 'rgba(255,200,50,0.35)';
            ctx.fill();
        }
    }

    function drawBoundaryConnections(cx, cy, scale) {
        // Connect nearby stationary boundary cells with line segments
        // to form visible wall outlines. Only run after mapping is done.
        if (!gridHits || !boundaryMapped) return;

        ctx.strokeStyle = 'rgba(255,255,255,0.3)';
        ctx.lineWidth = 1;
        ctx.beginPath();

        for (let gy = 0; gy < GRID_SIZE; gy++) {
            for (let gx = 0; gx < GRID_SIZE; gx++) {
                const idx = gy * GRID_SIZE + gx;
                const hits = gridHits[idx];
                if (hits === 0) continue;
                if (hits / totalScans < BOUNDARY_RATIO) continue;

                const wx = (gx - GRID_HALF) * GRID_RES;
                const wy = (gy - GRID_HALF) * GRID_RES;
                const px = cx + wx * scale;
                const py = cy + wy * scale;

                // Check right and bottom neighbours (avoids double-drawing)
                for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
                    const nx = gx + dx;
                    const ny = gy + dy;
                    if (nx < 0 || nx >= GRID_SIZE || ny < 0 || ny >= GRID_SIZE) continue;
                    const nidx = ny * GRID_SIZE + nx;
                    const nhits = gridHits[nidx];
                    if (nhits === 0 || nhits / totalScans < BOUNDARY_RATIO) continue;

                    const nwx = (nx - GRID_HALF) * GRID_RES;
                    const nwy = (ny - GRID_HALF) * GRID_RES;
                    const npx = cx + nwx * scale;
                    const npy = cy + nwy * scale;
                    ctx.moveTo(px, py);
                    ctx.lineTo(npx, npy);
                }
            }
        }
        ctx.stroke();
    }

    // ── Main draw ────────────────────────────────────────────────

    function draw() {
        const W = canvas.width  || 500;
        const H = canvas.height || 500;
        if (W < 10 || H < 10) return;   // not yet laid out

        const cx    = W / 2;
        const cy    = H / 2;
        const R     = Math.min(cx, cy) - 24;
        const scale = R / MAX_M;

        // Static grid (cached regular canvas)
        ensureGrid(W, H);
        ctx.drawImage(gridEl, 0, 0);

        // Animated sweep glow (only while subscribed)
        if (subscribed) {
            ctx.save();
            ctx.translate(cx, cy);
            ctx.rotate(sweepAngle);
            const sg = ctx.createLinearGradient(0, 0, R, 0);
            sg.addColorStop(0,   'rgba(0,229,176,0.00)');
            sg.addColorStop(0.6, 'rgba(0,229,176,0.05)');
            sg.addColorStop(1,   'rgba(0,229,176,0.13)');
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.arc(0, 0, R, -Math.PI / 6, 0);
            ctx.closePath();
            ctx.fillStyle = sg; ctx.fill();
            ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(R, 0);
            ctx.strokeStyle = 'rgba(0,229,176,0.5)'; ctx.lineWidth = 1.5; ctx.stroke();
            ctx.restore();
        }

        // Accumulated boundary layer (drawn behind live data)
        drawBoundary(cx, cy, scale);
        drawBoundaryConnections(cx, cy, scale);

        // Ghost trail (fading)
        trail.forEach((data, ti) => {
            drawPoints(data, cx, cy, scale, (ti + 1) / trail.length * 0.14, 1.5);
        });

        // Live scan
        if (liveScan && liveScan.length) {
            drawPoints(liveScan, cx, cy, scale, 1.0, POINT_R);
            drawAlert(liveScan, cx, cy, scale);
        }

        drawRobot(cx, cy);
    }

    // ── Init ─────────────────────────────────────────────────────
    document.addEventListener('DOMContentLoaded', () => {
        if (canvas) resizeCanvas();
    });
})();
