/**
 * TurtleBot3 Web Controller - Navigation Module
 * Path planning with waypoints and restricted zone drawing.
 */

(() => {
    const canvas = document.getElementById('nav-canvas');
    const ctx = canvas.getContext('2d');
    const placeholder = document.getElementById('nav-placeholder');
    const btnStartNav = document.getElementById('btn-start-nav');
    const btnPatrol = document.getElementById('btn-patrol');
    const btnCancelNav = document.getElementById('btn-cancel-nav');
    const btnClearAll = document.getElementById('btn-clear-all');
    const btnZoomIn = document.getElementById('btn-nav-zoom-in');
    const btnZoomOut = document.getElementById('btn-nav-zoom-out');
    const btnZoomFit = document.getElementById('btn-nav-zoom-fit');
    const waypointList = document.getElementById('waypoint-list');
    const zoneList = document.getElementById('zone-list');
    const waypointCountEl = document.getElementById('waypoint-count');
    const zoneCountEl = document.getElementById('zone-count');

    // Saved routes elements
    const routeList = document.getElementById('route-list');
    const routeCountEl = document.getElementById('route-count');
    const routeNameInput = document.getElementById('route-name-input');
    const btnSaveRoute = document.getElementById('btn-save-route');
    const noRoutesMsg = document.getElementById('no-routes-msg');

    // Patrol elements
    const patrolLoopsInput = document.getElementById('patrol-loops');
    const btnPatrolStart = document.getElementById('btn-patrol-start');
    const btnPatrolStop = document.getElementById('btn-patrol-stop');
    const patrolStatusDisplay = document.getElementById('patrol-status-display');
    const patrolStatusText = document.getElementById('patrol-status-text');

    // Tool buttons
    const toolBtns = document.querySelectorAll('.tool-btn');

    let currentTool = 'waypoint'; // 'waypoint', 'zone', 'select'
    let waypoints = [];
    let zones = [];
    let savedRoutes = [];
    let selectedItem = null;
    let patrolActive = false;
    let dragWaypointIdx = null;

    // Map rendering state
    let zoom = 1;
    let panX = 0, panY = 0;
    let isDragging = false;
    let lastMouse = { x: 0, y: 0 };
    let robotPose = null;

    // Zone drawing state
    let isDrawingZone = false;
    let zoneStart = null;
    let zonePreview = null;

    let nextZoneId = 1;
    let waypointIdCounter = 0;
    let navOffscreen = null;

    // ── Canvas Sizing ───────────────────────────────────────────

    function resizeCanvas() {
        const rect = canvas.parentElement.getBoundingClientRect();
        canvas.width = rect.width;
        canvas.height = rect.height;
        render();
    }

    window.addEventListener('resize', resizeCanvas);
    document.addEventListener('page-change', (e) => {
        if (e.detail === 'navigation') {
            setTimeout(resizeCanvas, 50);
        }
    });

    // ── Tool Selection ──────────────────────────────────────────

    toolBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            currentTool = btn.dataset.tool;
            toolBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            canvas.style.cursor = currentTool === 'zone' ? 'crosshair' :
                                  currentTool === 'waypoint' ? 'crosshair' : 'default';
        });
    });

    // ── Coordinate Conversion ───────────────────────────────────

    function screenToMap(sx, sy) {
        // Convert screen coordinates to map coordinates
        const mapInfo = window.MappingModule?.getMapInfo();
        if (!mapInfo) return null;

        const cx = canvas.width / 2 + panX;
        const cy = canvas.height / 2 + panY;

        // Reverse the rendering transform
        const mapX = (sx - cx) / zoom + mapInfo.width / 2;
        const mapY = (sy - cy) / zoom + mapInfo.height / 2;

        // Convert pixel coords to world coords
        const worldX = mapX * mapInfo.resolution + mapInfo.origin.position.x;
        const worldY = (mapInfo.height - mapY) * mapInfo.resolution + mapInfo.origin.position.y;

        return { x: worldX, y: worldY, mapX, mapY };
    }

    function worldToScreen(wx, wy) {
        const mapInfo = window.MappingModule?.getMapInfo();
        if (!mapInfo) return null;

        const cx = canvas.width / 2 + panX;
        const cy = canvas.height / 2 + panY;

        const mapX = (wx - mapInfo.origin.position.x) / mapInfo.resolution;
        const mapY = mapInfo.height - (wy - mapInfo.origin.position.y) / mapInfo.resolution;

        const sx = (mapX - mapInfo.width / 2) * zoom + cx;
        const sy = (mapY - mapInfo.height / 2) * zoom + cy;

        return { x: sx, y: sy };
    }

    // ── Canvas Interactions ─────────────────────────────────────

    canvas.addEventListener('mousedown', (e) => {
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;

        if (currentTool === 'waypoint') {
            const coords = screenToMap(mx, my);
            if (coords) addWaypoint(coords.x, coords.y);
        } else if (currentTool === 'zone') {
            isDrawingZone = true;
            zoneStart = { x: mx, y: my };
            zonePreview = null;
        } else if (currentTool === 'select') {
            isDragging = true;
            lastMouse = { x: mx, y: my };
            canvas.style.cursor = 'grabbing';
        }
    });

    canvas.addEventListener('mousemove', (e) => {
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;

        if (isDragging && currentTool === 'select') {
            panX += mx - lastMouse.x;
            panY += my - lastMouse.y;
            lastMouse = { x: mx, y: my };
            render();
        } else if (isDrawingZone && zoneStart) {
            zonePreview = {
                x: Math.min(zoneStart.x, mx),
                y: Math.min(zoneStart.y, my),
                width: Math.abs(mx - zoneStart.x),
                height: Math.abs(my - zoneStart.y),
            };
            render();
        }
    });

    canvas.addEventListener('mouseup', (e) => {
        if (isDragging) {
            isDragging = false;
            canvas.style.cursor = 'default';
        }

        if (isDrawingZone && zonePreview && zonePreview.width > 10 && zonePreview.height > 10) {
            // Convert zone corners to world coordinates
            const topLeft = screenToMap(zonePreview.x, zonePreview.y);
            const bottomRight = screenToMap(
                zonePreview.x + zonePreview.width,
                zonePreview.y + zonePreview.height
            );

            if (topLeft && bottomRight) {
                addZone(
                    Math.min(topLeft.x, bottomRight.x),
                    Math.min(topLeft.y, bottomRight.y),
                    Math.abs(bottomRight.x - topLeft.x),
                    Math.abs(bottomRight.y - topLeft.y)
                );
            }
        }

        isDrawingZone = false;
        zoneStart = null;
        zonePreview = null;
        render();
    });

    canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const delta = e.deltaY > 0 ? 0.9 : 1.1;
        zoom = Math.max(0.1, Math.min(20, zoom * delta));
        render();
    });

    btnZoomIn.addEventListener('click', () => { zoom = Math.min(20, zoom * 1.3); render(); });
    btnZoomOut.addEventListener('click', () => { zoom = Math.max(0.1, zoom / 1.3); render(); });
    btnZoomFit.addEventListener('click', () => { zoom = 1; panX = 0; panY = 0; render(); });

    // ── Waypoint Management ─────────────────────────────────────

    function addWaypoint(x, y) {
        const wp = { x, y, theta: 0, id: ++waypointIdCounter };
        waypoints.push(wp);
        updateWaypointList();
        refreshNavButtons();
        render();
    }

    function removeWaypoint(id) {
        waypoints = waypoints.filter(w => w.id !== id);
        updateWaypointList();
        refreshNavButtons();
        render();
    }

    function moveWaypoint(fromIdx, toIdx) {
        if (toIdx < 0 || toIdx >= waypoints.length) return;
        const [wp] = waypoints.splice(fromIdx, 1);
        waypoints.splice(toIdx, 0, wp);
        updateWaypointList();
        render();
    }

    function refreshNavButtons() {
        const hasWp = waypoints.length > 0;
        btnStartNav.disabled = !hasWp;
        btnPatrol.disabled = !hasWp;
        btnPatrolStart.disabled = !hasWp;
        btnSaveRoute.disabled = !hasWp;
    }

    function updateWaypointList() {
        waypointCountEl.textContent = waypoints.length;
        waypointList.innerHTML = '';
        waypoints.forEach((wp, i) => {
            const li = document.createElement('li');
            li.draggable = true;
            li.dataset.idx = i;
            li.innerHTML = `
                <span class="item-label">
                    <span class="drag-handle" title="Drag to reorder">&#x2630;</span>
                    <span class="item-number">${i + 1}</span>
                    <span>(${wp.x.toFixed(2)}, ${wp.y.toFixed(2)})</span>
                </span>
                <div class="item-actions">
                    <button class="item-move-btn" data-dir="up" data-idx="${i}" title="Move up">&#x25B2;</button>
                    <button class="item-move-btn" data-dir="down" data-idx="${i}" title="Move down">&#x25BC;</button>
                    <button class="item-delete" data-id="${wp.id}" title="Remove">&times;</button>
                </div>
            `;

            // Drag-and-drop reorder
            li.addEventListener('dragstart', (e) => {
                dragWaypointIdx = i;
                li.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'move';
            });
            li.addEventListener('dragend', () => {
                li.classList.remove('dragging');
                dragWaypointIdx = null;
            });
            li.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                li.classList.add('drag-over');
            });
            li.addEventListener('dragleave', () => {
                li.classList.remove('drag-over');
            });
            li.addEventListener('drop', (e) => {
                e.preventDefault();
                li.classList.remove('drag-over');
                if (dragWaypointIdx !== null && dragWaypointIdx !== i) {
                    moveWaypoint(dragWaypointIdx, i);
                }
            });

            waypointList.appendChild(li);
        });

        // Bind delete + move buttons
        waypointList.querySelectorAll('.item-delete').forEach(btn => {
            btn.addEventListener('click', () => removeWaypoint(parseInt(btn.dataset.id, 10)));
        });
        waypointList.querySelectorAll('.item-move-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = parseInt(btn.dataset.idx, 10);
                const dir = btn.dataset.dir;
                moveWaypoint(idx, dir === 'up' ? idx - 1 : idx + 1);
            });
        });
    }

    // ── Saved Routes ─────────────────────────────────────────────

    btnSaveRoute.addEventListener('click', async () => {
        const name = routeNameInput.value.trim() || `Route ${savedRoutes.length + 1}`;
        const route = {
            id: `route_${Date.now()}`,
            name,
            waypoints: waypoints.map(w => ({ x: w.x, y: w.y, theta: w.theta })),
        };
        const res = await App.api('/routes', { method: 'POST', body: route });
        if (res.status === 'ok') {
            savedRoutes = res.routes;
            updateRouteList();
            routeNameInput.value = '';
        }
    });

    routeNameInput.addEventListener('input', () => {
        // Keep save button enabled based on waypoints, not name
    });

    async function loadRoutes() {
        const res = await App.api('/routes');
        if (res && res.routes) {
            savedRoutes = res.routes;
            updateRouteList();
        }
    }

    async function deleteRoute(id) {
        const res = await App.api(`/routes/${id}`, { method: 'DELETE' });
        if (res.status === 'ok') {
            savedRoutes = res.routes;
            updateRouteList();
        }
    }

    function loadRouteIntoWaypoints(route) {
        waypoints = route.waypoints.map((w, i) => ({
            x: w.x, y: w.y, theta: w.theta || 0, id: Date.now() + i,
        }));
        updateWaypointList();
        refreshNavButtons();
        render();
    }

    async function runRoute(id) {
        await App.api(`/routes/${id}/run`, { method: 'POST' });
        btnCancelNav.disabled = false;
    }

    function updateRouteList() {
        routeCountEl.textContent = savedRoutes.length;
        routeList.innerHTML = '';
        noRoutesMsg.classList.toggle('hidden', savedRoutes.length > 0);

        savedRoutes.forEach(route => {
            const li = document.createElement('li');
            li.innerHTML = `
                <span class="item-label">
                    <span class="route-icon">&#x1F4CB;</span>
                    <span class="route-name">${route.name}</span>
                    <span class="route-wp-count">${route.waypoints.length} pts</span>
                </span>
                <div class="item-actions">
                    <button class="route-action-btn route-load" data-id="${route.id}" title="Load waypoints">&#x1F4E5;</button>
                    <button class="route-action-btn route-run" data-id="${route.id}" title="Run route">&#x25B6;</button>
                    <button class="item-delete" data-id="${route.id}" title="Delete">&times;</button>
                </div>
            `;
            routeList.appendChild(li);
        });

        routeList.querySelectorAll('.route-load').forEach(btn => {
            btn.addEventListener('click', () => {
                const route = savedRoutes.find(r => r.id === btn.dataset.id);
                if (route) loadRouteIntoWaypoints(route);
            });
        });
        routeList.querySelectorAll('.route-run').forEach(btn => {
            btn.addEventListener('click', () => runRoute(btn.dataset.id));
        });
        routeList.querySelectorAll('.item-delete').forEach(btn => {
            btn.addEventListener('click', () => deleteRoute(btn.dataset.id));
        });
    }

    // Load saved routes on init
    document.addEventListener('DOMContentLoaded', loadRoutes);

    // ── Patrol Mode ──────────────────────────────────────────────

    btnPatrolStart.addEventListener('click', startPatrol);
    btnPatrol.addEventListener('click', startPatrol);

    async function startPatrol() {
        if (waypoints.length === 0) return;
        const loops = parseInt(patrolLoopsInput.value, 10) || 0;
        const res = await App.api('/patrol/start', {
            method: 'POST',
            body: {
                waypoints: waypoints.map(w => ({ x: w.x, y: w.y, theta: w.theta })),
                loops,
            },
        });
        if (res.status === 'ok') {
            patrolActive = true;
            updatePatrolUI();
        }
    }

    btnPatrolStop.addEventListener('click', async () => {
        await App.api('/patrol/stop', { method: 'POST' });
        patrolActive = false;
        updatePatrolUI();
    });

    function updatePatrolUI() {
        btnPatrolStart.disabled = patrolActive || waypoints.length === 0;
        btnPatrolStop.disabled = !patrolActive;
        btnPatrol.disabled = patrolActive || waypoints.length === 0;
        patrolStatusDisplay.classList.toggle('hidden', !patrolActive);
        if (patrolActive) {
            patrolStatusText.textContent = 'Patrolling...';
            patrolStatusDisplay.classList.add('active');
        } else {
            patrolStatusText.textContent = 'Idle';
            patrolStatusDisplay.classList.remove('active');
        }
    }

    // Listen for patrol status updates via WebSocket
    document.addEventListener('patrol-status', (e) => {
        const data = e.detail;
        patrolActive = data.active;
        if (data.active) {
            const loopText = data.total > 0 ? `${data.loop}/${data.total}` : `${data.loop}`;
            patrolStatusText.textContent = `Patrolling... Loop ${loopText}`;
        }
        updatePatrolUI();
    });

    // ── Zone Management ─────────────────────────────────────────

    function addZone(x, y, width, height) {
        const zone = {
            id: `zone_${nextZoneId++}`,
            x, y, width, height,
            name: `Zone ${zones.length + 1}`,
        };
        zones.push(zone);
        updateZoneList();

        // Send to backend
        App.api('/zones', { method: 'POST', body: zone });
        render();
    }

    function removeZone(id) {
        zones = zones.filter(z => z.id !== id);
        updateZoneList();
        App.api(`/zones/${id}`, { method: 'DELETE' });
        render();
    }

    function updateZoneList() {
        zoneCountEl.textContent = zones.length;
        zoneList.innerHTML = '';
        zones.forEach((zone) => {
            const li = document.createElement('li');
            li.innerHTML = `
                <span class="item-label">
                    <span class="zone-marker">&#x1F6AB;</span>
                    <span>${zone.name}</span>
                </span>
                <button class="item-delete" data-id="${zone.id}" title="Remove">&times;</button>
            `;
            zoneList.appendChild(li);
        });

        zoneList.querySelectorAll('.item-delete').forEach(btn => {
            btn.addEventListener('click', () => removeZone(btn.dataset.id));
        });
    }

    // ── Rendering ───────────────────────────────────────────────

    function render() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#0f1923';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const mapImage = window.MappingModule?.getMapImage();
        const mapInfo = window.MappingModule?.getMapInfo();

        if (!mapImage || !mapInfo) {
            placeholder.classList.remove('hidden');
            return;
        }
        placeholder.classList.add('hidden');

        ctx.save();
        ctx.translate(canvas.width / 2 + panX, canvas.height / 2 + panY);
        ctx.scale(zoom, zoom);

        // Draw map
        if (!navOffscreen || navOffscreen.width !== mapInfo.width || navOffscreen.height !== mapInfo.height) {
            navOffscreen = document.createElement('canvas');
            navOffscreen.width = mapInfo.width;
            navOffscreen.height = mapInfo.height;
        }
        const offCtx = navOffscreen.getContext('2d');
        offCtx.putImageData(mapImage, 0, 0);
        ctx.drawImage(navOffscreen, -mapInfo.width / 2, -mapInfo.height / 2);

        // Draw restricted zones
        zones.forEach(zone => {
            const res = mapInfo.resolution;
            const originX = mapInfo.origin.position.x;
            const originY = mapInfo.origin.position.y;

            const px = (zone.x - originX) / res - mapInfo.width / 2;
            const py = mapInfo.height / 2 - (zone.y + zone.height - originY) / res;
            const pw = zone.width / res;
            const ph = zone.height / res;

            ctx.fillStyle = 'rgba(255, 71, 87, 0.25)';
            ctx.fillRect(px, py, pw, ph);
            ctx.strokeStyle = '#ff4757';
            ctx.lineWidth = 2 / zoom;
            ctx.setLineDash([6 / zoom, 4 / zoom]);
            ctx.strokeRect(px, py, pw, ph);
            ctx.setLineDash([]);

            // Label
            ctx.fillStyle = '#ff4757';
            ctx.font = `${12 / zoom}px sans-serif`;
            ctx.fillText(zone.name, px + 4 / zoom, py + 14 / zoom);
        });

        // Draw waypoints and path
        if (waypoints.length > 0) {
            const res = mapInfo.resolution;
            const originX = mapInfo.origin.position.x;
            const originY = mapInfo.origin.position.y;

            // Draw path lines
            ctx.strokeStyle = '#00d4aa';
            ctx.lineWidth = 2 / zoom;
            ctx.setLineDash([8 / zoom, 4 / zoom]);
            ctx.beginPath();

            waypoints.forEach((wp, i) => {
                const px = (wp.x - originX) / res - mapInfo.width / 2;
                const py = mapInfo.height / 2 - (wp.y - originY) / res;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            });
            ctx.stroke();
            ctx.setLineDash([]);

            // Draw waypoint markers
            waypoints.forEach((wp, i) => {
                const px = (wp.x - originX) / res - mapInfo.width / 2;
                const py = mapInfo.height / 2 - (wp.y - originY) / res;

                // Outer ring
                ctx.strokeStyle = '#00d4aa';
                ctx.lineWidth = 2 / zoom;
                ctx.beginPath();
                ctx.arc(px, py, 8 / zoom, 0, Math.PI * 2);
                ctx.stroke();

                // Inner fill
                ctx.fillStyle = '#00d4aa';
                ctx.beginPath();
                ctx.arc(px, py, 4 / zoom, 0, Math.PI * 2);
                ctx.fill();

                // Number label
                ctx.fillStyle = 'white';
                ctx.font = `bold ${10 / zoom}px sans-serif`;
                ctx.textAlign = 'center';
                ctx.fillText(`${i + 1}`, px, py - 12 / zoom);
            });
            ctx.textAlign = 'start';
        }

        // Draw robot position
        if (robotPose && mapInfo) {
            const res = mapInfo.resolution;
            const originX = mapInfo.origin.position.x;
            const originY = mapInfo.origin.position.y;

            const px = (robotPose.x - originX) / res - mapInfo.width / 2;
            const py = mapInfo.height / 2 - (robotPose.y - originY) / res;

            ctx.save();
            ctx.translate(px, py);
            ctx.rotate(robotPose.theta);

            ctx.fillStyle = '#00d4aa';
            ctx.beginPath();
            ctx.arc(0, 0, 6 / zoom, 0, Math.PI * 2);
            ctx.fill();

            ctx.strokeStyle = '#00d4aa';
            ctx.lineWidth = 2 / zoom;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(12 / zoom, 0);
            ctx.stroke();

            ctx.restore();
        }

        ctx.restore();

        // Draw zone preview (in screen space)
        if (zonePreview) {
            ctx.fillStyle = 'rgba(255, 71, 87, 0.2)';
            ctx.fillRect(zonePreview.x, zonePreview.y, zonePreview.width, zonePreview.height);
            ctx.strokeStyle = '#ff4757';
            ctx.lineWidth = 2;
            ctx.setLineDash([6, 4]);
            ctx.strokeRect(zonePreview.x, zonePreview.y, zonePreview.width, zonePreview.height);
            ctx.setLineDash([]);
        }
    }

    // ── Robot Pose Updates ───────────────────────────────────────

    document.addEventListener('odom-update', (e) => {
        robotPose = e.detail;
        if (App.state.currentPage === 'navigation') render();
    });

    document.addEventListener('map-update', () => {
        if (App.state.currentPage === 'navigation') render();
    });

    // ── Navigation Actions ──────────────────────────────────────

    btnStartNav.addEventListener('click', async () => {
        if (waypoints.length === 0) return;

        if (waypoints.length === 1) {
            // Single goal
            const wp = waypoints[0];
            await App.api('/nav/goal', {
                method: 'POST',
                body: { x: wp.x, y: wp.y, theta: wp.theta },
            });
        } else {
            // Multiple waypoints
            await App.api('/nav/waypoints', {
                method: 'POST',
                body: waypoints.map(w => ({ x: w.x, y: w.y, theta: w.theta })),
            });
        }

        btnStartNav.disabled = true;
        btnCancelNav.disabled = false;
    });

    btnCancelNav.addEventListener('click', async () => {
        await App.api('/nav/cancel', { method: 'POST' });
        if (patrolActive) {
            await App.api('/patrol/stop', { method: 'POST' });
            patrolActive = false;
            updatePatrolUI();
        }
        btnCancelNav.disabled = true;
        refreshNavButtons();
    });

    btnClearAll.addEventListener('click', async () => {
        waypoints = [];
        zones = [];
        updateWaypointList();
        updateZoneList();
        refreshNavButtons();
        await App.api('/zones', { method: 'DELETE' });
        await App.api('/paths', { method: 'DELETE' });
        render();
    });
})();
