/**
 * TurtleBot3 3D Map Visualizer
 * Genuine 3D visualization with extruded walls, 3D scan pillars,
 * directional lighting, and proper depth perception.
 *
 * Uses Three.js v0.128.0 (global THREE).
 */

const Mapping3D = (() => {
    let scene, camera, renderer, controls;
    let mapMesh, mapTexture, mapTexCanvas;
    let wallMesh = null;
    let scanGroup = null;
    let robotGroup;
    let shellGroup;            // swappable top half (TurtleBot/BB-8/R2-D2/etc.)
    let currentShell = 'default';
    let container = null;
    let animId    = null;
    let mapInfo   = null;

    // Wall extrusion cache — only rebuild when map data changes
    let lastMapDataHash = null;

    // Scan pillar pool for reuse
    const SCAN_POOL_SIZE = 720;
    let scanPillarPool = [];
    let scanPoolReady = false;

    // Constants
    const WALL_HEIGHT     = 0.4;
    const WALL_COLOR      = 0x2a2a2a;
    const WALL_COLOR_TOP  = 0x3a3a3a;
    const FLOOR_FREE      = { r: 48, g: 52, b: 68 };
    const FLOOR_UNKNOWN   = { r: 22, g: 22, b: 34 };
    const SCENE_BG        = 0x0a0a12;

    // ── Helpers ──────────────────────────────────────────────────

    function nextPow2(n) { let p = 1; while (p < n) p *= 2; return p; }

    /** Simple hash of occupancy data to detect changes */
    function hashMapData(data, len) {
        var h = 0;
        var step = Math.max(1, Math.floor(len / 2048));
        for (var i = 0; i < len; i += step) {
            h = ((h << 5) - h + (data[i] | 0)) | 0;
        }
        return h;
    }

    // ── Init ─────────────────────────────────────────────────────

    function init(el) {
        if (typeof THREE.OrbitControls === 'undefined') {
            console.warn('OrbitControls not loaded');
            return;
        }
        container = el;
        var W = container.clientWidth  || 800;
        var H = container.clientHeight || 600;

        // Scene
        scene = new THREE.Scene();
        scene.background = new THREE.Color(SCENE_BG);

        // Fog for depth fade
        scene.fog = new THREE.FogExp2(SCENE_BG, 0.03);

        // Perspective camera — dramatic 45° angle, ~30° elevation
        camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 300);
        camera.position.set(6, 7, 8);
        camera.lookAt(0, 0, 0);

        // Renderer with shadows
        renderer = new THREE.WebGLRenderer({ antialias: true });
        renderer.setSize(W, H);
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        container.appendChild(renderer.domElement);

        // Orbit controls
        controls = new THREE.OrbitControls(camera, renderer.domElement);
        controls.enableDamping    = true;
        controls.dampingFactor    = 0.06;
        controls.screenSpacePanning = true;
        controls.minDistance      = 1;
        controls.maxDistance      = 80;
        controls.maxPolarAngle    = Math.PI * 0.48;

        // ── Floor grid ───────────────────────────────────────────
        var grid = new THREE.GridHelper(60, 60, 0x2a2a38, 0x1a1a24);
        grid.position.y = -0.005;
        scene.add(grid);

        // ── Lighting — hemisphere + directional with shadows ─────
        var hemiLight = new THREE.HemisphereLight(0x8090b0, 0x1a1a2e, 0.6);
        scene.add(hemiLight);

        var ambLight = new THREE.AmbientLight(0xffffff, 0.35);
        scene.add(ambLight);

        var dirLight = new THREE.DirectionalLight(0xffeedd, 0.8);
        dirLight.position.set(5, 10, 7);
        dirLight.castShadow = true;
        dirLight.shadow.mapSize.width  = 1024;
        dirLight.shadow.mapSize.height = 1024;
        dirLight.shadow.camera.near = 0.5;
        dirLight.shadow.camera.far  = 40;
        dirLight.shadow.camera.left   = -15;
        dirLight.shadow.camera.right  =  15;
        dirLight.shadow.camera.top    =  15;
        dirLight.shadow.camera.bottom = -15;
        dirLight.shadow.bias = -0.002;
        scene.add(dirLight);

        // Subtle fill light from opposite side
        var fillLight = new THREE.DirectionalLight(0x4466aa, 0.25);
        fillLight.position.set(-4, 3, -5);
        scene.add(fillLight);

        // ── Map floor plane (canvas texture for free/unknown) ────
        mapTexCanvas         = document.createElement('canvas');
        mapTexCanvas.width   = 512;
        mapTexCanvas.height  = 512;
        mapTexture           = new THREE.CanvasTexture(mapTexCanvas);
        mapTexture.magFilter = THREE.NearestFilter;
        mapTexture.minFilter = THREE.LinearFilter;

        var mapGeo = new THREE.PlaneGeometry(1, 1);
        var mapMat = new THREE.MeshStandardMaterial({
            map: mapTexture,
            roughness: 0.9,
            metalness: 0.0
        });
        mapMesh          = new THREE.Mesh(mapGeo, mapMat);
        mapMesh.rotation.x = -Math.PI / 2;
        mapMesh.position.y = 0.001;
        mapMesh.receiveShadow = true;
        mapMesh.visible    = false;
        scene.add(mapMesh);

        // ── Scan group (will hold pillar instances) ──────────────
        scanGroup = new THREE.Group();
        scanGroup.visible = showScan;
        scene.add(scanGroup);

        // Pre-build scan pillar pool
        buildScanPool();

        // ── Robot marker (modular: chassis + swappable shell) ────
        robotGroup = new THREE.Group();
        buildChassis(robotGroup);
        shellGroup = new THREE.Group();
        robotGroup.add(shellGroup);
        applyShell(currentShell);

        // Elevate robot so it sits ON TOP of the floor
        robotGroup.position.y = 0.04;
        scene.add(robotGroup);

        window.addEventListener('resize', onResize);
        animate();
    }

    // ── Robot Chassis & Swappable Shells ─────────────────────────

    /** Build the lower chassis (base + wheels + glow). Same for every shell. */
    function buildChassis(parent) {
        var bodyMat = new THREE.MeshStandardMaterial({
            color: 0x2a2a2a, roughness: 0.4, metalness: 0.3,
            emissive: 0x111111, emissiveIntensity: 0.1
        });
        var accentMat = new THREE.MeshStandardMaterial({
            color: 0x00e5b0, roughness: 0.3, metalness: 0.2,
            emissive: 0x00e5b0, emissiveIntensity: 0.4
        });
        var wheelMat = new THREE.MeshStandardMaterial({
            color: 0x111111, roughness: 0.8, metalness: 0.1,
        });

        // Base plate
        var base = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.04, 24), bodyMat);
        base.castShadow = true;
        parent.add(base);

        // Accent LED ring
        var ring = new THREE.Mesh(
            new THREE.TorusGeometry(0.18, 0.005, 8, 32), accentMat);
        ring.rotation.x = Math.PI / 2;
        ring.position.y = 0.01;
        parent.add(ring);

        // Wheels
        var wheelGeo = new THREE.CylinderGeometry(0.035, 0.035, 0.025, 12);
        var wheelL = new THREE.Mesh(wheelGeo, wheelMat);
        wheelL.rotation.x = Math.PI / 2;
        wheelL.position.set(0, -0.01, 0.175);
        parent.add(wheelL);
        var wheelR = new THREE.Mesh(wheelGeo, wheelMat);
        wheelR.rotation.x = Math.PI / 2;
        wheelR.position.set(0, -0.01, -0.175);
        parent.add(wheelR);

        // Caster
        var caster = new THREE.Mesh(new THREE.SphereGeometry(0.015, 8, 8), wheelMat);
        caster.position.set(-0.14, -0.015, 0);
        parent.add(caster);

        // Glow disc
        var glow = new THREE.Mesh(
            new THREE.CircleGeometry(0.25, 24),
            new THREE.MeshBasicMaterial({
                color: 0x00e5b0, transparent: true, opacity: 0.15,
                side: THREE.DoubleSide
            }));
        glow.rotation.x = -Math.PI / 2;
        glow.position.y = -0.02;
        parent.add(glow);
    }

    /** Available shell builders. Each receives a THREE.Group to populate. */
    const SHELL_BUILDERS = {
        default: buildShellDefault,
        bb8:     buildShellBB8,
        r2d2:    buildShellR2D2,
        minimal: buildShellMinimal,
    };

    /** Default: TurtleBot3 Waffle Pi (stacked plates + LiDAR turret). */
    function buildShellDefault(g) {
        var plateMat = new THREE.MeshStandardMaterial({
            color: 0x3a3a3a, roughness: 0.5, metalness: 0.2,
        });
        var accentMat = new THREE.MeshStandardMaterial({
            color: 0x00e5b0, roughness: 0.3, metalness: 0.2,
            emissive: 0x00e5b0, emissiveIntensity: 0.4
        });
        var lidarMat = new THREE.MeshStandardMaterial({
            color: 0x1a1a1a, roughness: 0.3, metalness: 0.5,
            emissive: 0x00e5b0, emissiveIntensity: 0.15
        });

        var upper = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.17, 0.03, 24), plateMat);
        upper.position.y = 0.035;
        upper.castShadow = true;
        g.add(upper);

        var top = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.15, 0.025, 24), plateMat);
        top.position.y = 0.065;
        top.castShadow = true;
        g.add(top);

        var lidarBase = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.03, 16), lidarMat);
        lidarBase.position.y = 0.092;
        lidarBase.castShadow = true;
        g.add(lidarBase);
        var lidarDome = new THREE.Mesh(
            new THREE.SphereGeometry(0.035, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), lidarMat);
        lidarDome.position.y = 0.107;
        g.add(lidarDome);

        // Direction arrow
        var arrowShape = new THREE.Shape();
        arrowShape.moveTo(0, 0.06);
        arrowShape.lineTo(-0.03, -0.02);
        arrowShape.lineTo(-0.012, -0.02);
        arrowShape.lineTo(-0.012, -0.05);
        arrowShape.lineTo(0.012, -0.05);
        arrowShape.lineTo(0.012, -0.02);
        arrowShape.lineTo(0.03, -0.02);
        arrowShape.closePath();
        var arrow = new THREE.Mesh(new THREE.ShapeGeometry(arrowShape), accentMat);
        arrow.rotation.x = -Math.PI / 2;
        arrow.rotation.z = Math.PI / 2;
        arrow.position.y = 0.079;
        g.add(arrow);
    }

    /** BB-8: white spherical shell with orange rings and a tiny head dome. */
    function buildShellBB8(g) {
        var shellMat = new THREE.MeshStandardMaterial({
            color: 0xf2f2f2, roughness: 0.35, metalness: 0.2,
        });
        var orangeMat = new THREE.MeshStandardMaterial({
            color: 0xff8c1a, roughness: 0.4, metalness: 0.2,
            emissive: 0xff5a00, emissiveIntensity: 0.2,
        });
        var greyMat = new THREE.MeshStandardMaterial({
            color: 0x444444, roughness: 0.5, metalness: 0.4,
        });
        var eyeMat = new THREE.MeshStandardMaterial({
            color: 0x111111, roughness: 0.2, metalness: 0.8,
            emissive: 0x00e5b0, emissiveIntensity: 0.5,
        });

        // Main sphere body (sits above chassis)
        var bodyR = 0.16;
        var body = new THREE.Mesh(new THREE.SphereGeometry(bodyR, 24, 18), shellMat);
        body.position.y = 0.04 + bodyR;
        body.castShadow = true;
        g.add(body);

        // Two orange circles on the side (front + back)
        var circleGeo = new THREE.CircleGeometry(0.045, 24);
        var c1 = new THREE.Mesh(circleGeo, orangeMat);
        c1.position.set(bodyR * 0.95, 0.04 + bodyR, 0);
        c1.rotation.y = Math.PI / 2;
        g.add(c1);
        var c2 = new THREE.Mesh(circleGeo, orangeMat);
        c2.position.set(-bodyR * 0.95, 0.04 + bodyR, 0);
        c2.rotation.y = -Math.PI / 2;
        g.add(c2);

        // Equator orange band
        var bandGeo = new THREE.TorusGeometry(bodyR + 0.002, 0.006, 8, 32);
        var band = new THREE.Mesh(bandGeo, orangeMat);
        band.rotation.x = Math.PI / 2;
        band.position.y = 0.04 + bodyR;
        g.add(band);

        // Head — small hemisphere on top, slightly tilted forward
        var headY = 0.04 + bodyR * 2 + 0.005;
        var head = new THREE.Mesh(
            new THREE.SphereGeometry(0.075, 20, 14, 0, Math.PI * 2, 0, Math.PI / 2),
            shellMat);
        head.position.set(0.015, headY, 0);
        head.rotation.z = -0.15;
        head.castShadow = true;
        g.add(head);

        // Head grey trim band
        var trim = new THREE.Mesh(
            new THREE.CylinderGeometry(0.076, 0.076, 0.012, 20),
            greyMat);
        trim.position.set(0.015, headY - 0.006, 0);
        trim.rotation.z = -0.15;
        g.add(trim);

        // Eye (looks forward = +X)
        var eye = new THREE.Mesh(new THREE.SphereGeometry(0.018, 12, 10), eyeMat);
        eye.position.set(0.075, headY + 0.035, 0);
        g.add(eye);

        // Small antenna
        var antGeo = new THREE.CylinderGeometry(0.003, 0.003, 0.05, 6);
        var ant = new THREE.Mesh(antGeo, greyMat);
        ant.position.set(-0.02, headY + 0.05, 0);
        ant.rotation.z = 0.2;
        g.add(ant);
    }

    /** R2-D2: blue + white domed astromech. */
    function buildShellR2D2(g) {
        var whiteMat = new THREE.MeshStandardMaterial({
            color: 0xeeeeee, roughness: 0.4, metalness: 0.3,
        });
        var blueMat = new THREE.MeshStandardMaterial({
            color: 0x1c6fc7, roughness: 0.35, metalness: 0.4,
            emissive: 0x0a3a78, emissiveIntensity: 0.15,
        });
        var darkMat = new THREE.MeshStandardMaterial({
            color: 0x1a1a1a, roughness: 0.3, metalness: 0.5,
        });
        var redMat = new THREE.MeshStandardMaterial({
            color: 0xff2222, emissive: 0xff2222, emissiveIntensity: 0.6,
        });

        // Cylindrical body
        var bodyH = 0.20;
        var body = new THREE.Mesh(
            new THREE.CylinderGeometry(0.155, 0.155, bodyH, 24), whiteMat);
        body.position.y = 0.04 + bodyH / 2;
        body.castShadow = true;
        g.add(body);

        // Blue trim bands (top + bottom of body)
        var trimGeo = new THREE.CylinderGeometry(0.158, 0.158, 0.02, 24);
        var trimT = new THREE.Mesh(trimGeo, blueMat);
        trimT.position.y = 0.04 + bodyH - 0.015;
        g.add(trimT);
        var trimB = new THREE.Mesh(trimGeo, blueMat);
        trimB.position.y = 0.04 + 0.015;
        g.add(trimB);

        // Dome head
        var domeR = 0.155;
        var dome = new THREE.Mesh(
            new THREE.SphereGeometry(domeR, 24, 16, 0, Math.PI * 2, 0, Math.PI / 2),
            whiteMat);
        dome.position.y = 0.04 + bodyH;
        dome.castShadow = true;
        g.add(dome);

        // Dome eye (big black lens facing +X)
        var eye = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.01, 18), darkMat);
        eye.rotation.z = Math.PI / 2;
        eye.position.set(domeR * 0.92, 0.04 + bodyH + domeR * 0.45, 0);
        g.add(eye);
        var lens = new THREE.Mesh(new THREE.SphereGeometry(0.018, 12, 10), redMat);
        lens.position.set(domeR * 0.96, 0.04 + bodyH + domeR * 0.45, 0);
        g.add(lens);

        // Small sensor dots around dome
        for (var i = 0; i < 4; i++) {
            var a = i * Math.PI / 2 + Math.PI / 4;
            var dot = new THREE.Mesh(new THREE.SphereGeometry(0.01, 8, 6), blueMat);
            dot.position.set(
                Math.cos(a) * domeR * 0.85,
                0.04 + bodyH + domeR * 0.7,
                Math.sin(a) * domeR * 0.85);
            g.add(dot);
        }
    }

    /** Minimal: just a coloured arrow puck. Lightweight option. */
    function buildShellMinimal(g) {
        var plateMat = new THREE.MeshStandardMaterial({
            color: 0x3a3a3a, roughness: 0.6, metalness: 0.2,
        });
        var accentMat = new THREE.MeshStandardMaterial({
            color: 0x00e5b0, roughness: 0.3, metalness: 0.2,
            emissive: 0x00e5b0, emissiveIntensity: 0.5,
        });
        var top = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.16, 0.02, 24), plateMat);
        top.position.y = 0.03;
        g.add(top);
        // Big forward arrow cone
        var cone = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.14, 16), accentMat);
        cone.rotation.z = -Math.PI / 2;
        cone.position.set(0.08, 0.05, 0);
        g.add(cone);
    }

    /** Swap the shell at runtime. */
    function applyShell(name) {
        if (!shellGroup) return;
        var builder = SHELL_BUILDERS[name] || SHELL_BUILDERS.default;
        // Dispose existing shell children
        while (shellGroup.children.length) {
            var c = shellGroup.children.pop();
            if (c.geometry) c.geometry.dispose();
            if (c.material) {
                if (Array.isArray(c.material)) c.material.forEach(m => m.dispose());
                else c.material.dispose();
            }
        }
        builder(shellGroup);
        currentShell = name;
        try { localStorage.setItem('robotShell', name); } catch (e) {}
    }

    function setRobotShell(name) {
        if (!SHELL_BUILDERS[name]) {
            console.warn('Unknown robot shell:', name);
            return;
        }
        applyShell(name);
    }

    // Restore saved shell preference on load
    try {
        var saved = localStorage.getItem('robotShell');
        if (saved && SHELL_BUILDERS[saved]) currentShell = saved;
    } catch (e) {}

    // ── Scan pillar pool ─────────────────────────────────────────

    function buildScanPool() {
        var pillarGeo = new THREE.CylinderGeometry(0.02, 0.02, 1, 4);
        // Shift geometry so base is at y=0, top at y=1
        pillarGeo.translate(0, 0.5, 0);

        for (var i = 0; i < SCAN_POOL_SIZE; i++) {
            var mat = new THREE.MeshStandardMaterial({
                color: 0xdd2020,
                emissive: 0xdd2020,
                emissiveIntensity: 0.3,
                roughness: 0.5,
                metalness: 0.2
            });
            var m = new THREE.Mesh(pillarGeo, mat);
            m.visible = false;
            m.frustumCulled = false;
            scanGroup.add(m);
            scanPillarPool.push(m);
        }
        scanPoolReady = true;
    }

    // ── Animation loop ───────────────────────────────────────────

    function animate() {
        animId = requestAnimationFrame(animate);
        controls.update();
        renderer.render(scene, camera);
    }

    function onResize() {
        if (!container || !renderer) return;
        var W = container.clientWidth;
        var H = container.clientHeight;
        if (W < 10 || H < 10) return;
        camera.aspect = W / H;
        camera.updateProjectionMatrix();
        renderer.setSize(W, H);
    }

    // ── Map update (floor texture + extruded walls) ──────────────

    function updateMap(mapMsg) {
        if (!mapMsg || !mapMsg.info || !mapMsg.data) return;
        mapInfo = mapMsg.info;

        var mw  = mapInfo.width;
        var mh  = mapInfo.height;
        var res = mapInfo.resolution;
        var raw = mapMsg.data;

        // 1) Update floor texture (free & unknown only, walls will be 3D)
        var tsz = Math.min(2048, nextPow2(Math.max(mw, mh)));
        if (mapTexCanvas.width !== tsz || mapTexCanvas.height !== tsz) {
            mapTexCanvas.width  = tsz;
            mapTexCanvas.height = tsz;
        }

        var tc      = mapTexCanvas.getContext('2d');
        var imgData = tc.createImageData(tsz, tsz);
        var d       = imgData.data;
        var sx      = mw / tsz;
        var sy      = mh / tsz;

        for (var ty = 0; ty < tsz; ty++) {
            for (var tx = 0; tx < tsz; tx++) {
                var srcX = Math.min(mw - 1, Math.floor(tx * sx));
                var srcY = Math.min(mh - 1, Math.floor((tsz - 1 - ty) * sy));
                var val  = raw[srcY * mw + srcX];
                var i4   = (ty * tsz + tx) * 4;

                if (val === -1) {
                    d[i4] = FLOOR_UNKNOWN.r; d[i4+1] = FLOOR_UNKNOWN.g; d[i4+2] = FLOOR_UNKNOWN.b; d[i4+3] = 255;
                } else if (val === 0) {
                    d[i4] = FLOOR_FREE.r; d[i4+1] = FLOOR_FREE.g; d[i4+2] = FLOOR_FREE.b; d[i4+3] = 255;
                } else {
                    // Occupied cells on floor texture: dark base (walls are 3D above)
                    d[i4] = 60; d[i4+1] = 20; d[i4+2] = 20; d[i4+3] = 255;
                }
            }
        }

        tc.putImageData(imgData, 0, 0);
        mapTexture.needsUpdate = true;

        var worldW = mw * res;
        var worldH = mh * res;
        mapMesh.scale.set(worldW, worldH, 1);
        mapMesh.visible = true;

        // 2) Build extruded 3D walls using InstancedMesh
        var dataHash = hashMapData(raw, raw.length);
        if (dataHash !== lastMapDataHash) {
            lastMapDataHash = dataHash;
            buildWalls(raw, mw, mh, res, mapInfo);
        }
    }

    // ── Wall extrusion via InstancedMesh ─────────────────────────

    function buildWalls(data, mw, mh, res, info) {
        // Remove old wall mesh
        if (wallMesh) {
            scene.remove(wallMesh);
            wallMesh.geometry.dispose();
            wallMesh.material.dispose();
            wallMesh = null;
        }

        // Collect occupied cells
        var occupiedCells = [];
        for (var y = 0; y < mh; y++) {
            for (var x = 0; x < mw; x++) {
                if (data[y * mw + x] > 0) {
                    occupiedCells.push(x, y);
                }
            }
        }

        var count = occupiedCells.length / 2;
        if (count === 0) return;

        // Cap instances for performance
        var maxInstances = 100000;
        var step = 1;
        if (count > maxInstances) {
            step = Math.ceil(count / maxInstances);
            count = Math.ceil(count / step);
        }

        // Single box geometry for all walls — each cell is res x WALL_HEIGHT x res
        var boxGeo = new THREE.BoxGeometry(res, WALL_HEIGHT, res);
        // Shift so base sits at y=0
        boxGeo.translate(0, WALL_HEIGHT / 2, 0);

        // Material with shading
        var wallMat = new THREE.MeshStandardMaterial({
            color: WALL_COLOR,
            roughness: 0.65,
            metalness: 0.05,
            emissive: WALL_COLOR,
            emissiveIntensity: 0.08,
            flatShading: true
        });

        wallMesh = new THREE.InstancedMesh(boxGeo, wallMat, count);
        wallMesh.castShadow    = true;
        wallMesh.receiveShadow = true;

        // Map origin in world coords
        var ox = info.origin ? info.origin.position.x : 0;
        var oy = info.origin ? info.origin.position.y : 0;

        var dummy = new THREE.Object3D();
        var idx = 0;

        for (var i = 0; i < occupiedCells.length; i += 2 * step) {
            if (idx >= count) break;
            var cx = occupiedCells[i];
            var cy = occupiedCells[i + 1];

            // World position: ROS X -> Three X, ROS Y -> Three -Z
            var wx = ox + (cx + 0.5) * res;
            var wy = oy + (cy + 0.5) * res;

            dummy.position.set(wx, 0, -wy);

            // Slight height variation for visual interest
            var hVar = 0.9 + 0.2 * ((cx * 7 + cy * 13) % 17) / 17;
            dummy.scale.set(1, hVar, 1);

            dummy.updateMatrix();
            wallMesh.setMatrixAt(idx, dummy.matrix);

            // Color variation per instance
            var shade = 0.85 + 0.15 * ((cx * 3 + cy * 11) % 13) / 13;
            var col = new THREE.Color(WALL_COLOR);
            col.multiplyScalar(shade);
            wallMesh.setColorAt(idx, col);

            idx++;
        }

        wallMesh.instanceMatrix.needsUpdate = true;
        if (wallMesh.instanceColor) wallMesh.instanceColor.needsUpdate = true;
        wallMesh.count = idx;

        scene.add(wallMesh);
    }

    // ── Scan update — 3D pillars with distance-based color ───────

    let showScan = false;

    function setShowScan(v) {
        showScan = !!v;
        if (scanGroup) scanGroup.visible = showScan;
    }

    function updateScan(scan, pose) {
        if (!showScan || !scan || !scan.ranges || !pose || !scanPoolReady) return;

        var ranges   = scan.ranges;
        var len      = ranges.length;
        var angleMin = scan.angle_min      != null ? scan.angle_min : -Math.PI;
        var angleInc = scan.angle_increment != null ? scan.angle_increment : (2 * Math.PI / len);
        var rMin     = Math.max(scan.range_min != null ? scan.range_min : 0.12, 0.20);
        var rMax     = scan.range_max != null ? scan.range_max : 3.5;

        var colorClose = new THREE.Color(0xE53935);
        var colorFar   = new THREE.Color(0x00BCD4);

        var pillarIdx = 0;
        var rRange = rMax - rMin;
        if (rRange <= 0) rRange = 1;

        for (var i = 0; i < len; i++) {
            if (pillarIdx >= SCAN_POOL_SIZE) break;
            var r = ranges[i];
            if (!r || r < rMin || r > rMax) continue;

            var a  = pose.theta + angleMin + i * angleInc;
            var wx = pose.x + Math.cos(a) * r;
            var wy = pose.y + Math.sin(a) * r;

            var pillar = scanPillarPool[pillarIdx];
            pillar.visible = true;

            // Position: ROS X -> Three X, ROS Y -> Three -Z
            pillar.position.set(wx, 0.001, -wy);

            // Height based on distance (closer = taller for drama)
            var t = (r - rMin) / rRange;
            var h = 0.08 + (1.0 - t) * 0.22;
            pillar.scale.set(1, h, 1);

            // Color gradient: red (close) -> cyan (far)
            var c = pillar.material.color;
            c.copy(colorClose).lerp(colorFar, t);
            pillar.material.emissive.copy(c);

            pillarIdx++;
        }

        // Hide unused pillars
        for (var j = pillarIdx; j < SCAN_POOL_SIZE; j++) {
            scanPillarPool[j].visible = false;
        }
    }

    // ── Robot update ─────────────────────────────────────────────

    function updateRobot(pose) {
        if (!pose || !robotGroup) return;
        robotGroup.position.set(pose.x, 0.04, -pose.y);
        robotGroup.rotation.y = pose.theta;
    }

    // ── Frontier markers ────────────────────────────────────────

    var frontierGroup = null;

    function updateFrontiers(frontiers) {
        if (!scene) return;
        if (frontierGroup) scene.remove(frontierGroup);
        frontierGroup = new THREE.Group();

        for (var fi = 0; fi < frontiers.length; fi++) {
            var f = frontiers[fi];
            var color = f.is_target ? 0xFFB300 : 0x42A5F5;
            var radius = f.is_target ? 0.15 : 0.08;
            var mat = new THREE.MeshStandardMaterial({
                color: color,
                emissive: color,
                emissiveIntensity: 0.3,
                transparent: true,
                opacity: 0.85,
                roughness: 0.4,
                metalness: 0.1
            });
            var mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 8, 8), mat);
            mesh.position.set(f.x, 0.1, -f.y);
            mesh.castShadow = true;
            frontierGroup.add(mesh);

            if (f.is_target) {
                var ring = new THREE.Mesh(
                    new THREE.RingGeometry(0.25, 0.3, 24),
                    new THREE.MeshBasicMaterial({
                        color: 0xFFB300,
                        side: THREE.DoubleSide,
                        transparent: true,
                        opacity: 0.5
                    })
                );
                ring.rotation.x = -Math.PI / 2;
                ring.position.set(f.x, 0.02, -f.y);
                frontierGroup.add(ring);
            }
        }

        scene.add(frontierGroup);
    }

    // ── Cleanup ──────────────────────────────────────────────────

    function destroy() {
        if (animId) { cancelAnimationFrame(animId); animId = null; }
        window.removeEventListener('resize', onResize);

        if (wallMesh) {
            wallMesh.geometry.dispose();
            wallMesh.material.dispose();
            wallMesh = null;
        }

        // Dispose scan pool
        for (var i = 0; i < scanPillarPool.length; i++) {
            scanPillarPool[i].geometry.dispose();
            scanPillarPool[i].material.dispose();
        }
        scanPillarPool = [];
        scanPoolReady = false;

        if (renderer) {
            if (renderer.domElement.parentNode)
                renderer.domElement.parentNode.removeChild(renderer.domElement);
            renderer.dispose();
            renderer = null;
        }
        scene = camera = controls = mapMesh = scanGroup = robotGroup = null;
        lastMapDataHash = null;
    }

    return { init, updateMap, updateScan, updateRobot, updateFrontiers, setShowScan, setRobotShell, onResize, destroy };
})();
