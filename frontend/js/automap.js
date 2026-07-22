/**
 * TurtleBot3 Web Controller - Auto Map Module
 * One-button workflow: starts SLAM + LiDAR + Camera + Detection + Exploration.
 * After mapping, opens the annotation modal to review detected objects.
 */
(() => {
    const btnStart = document.getElementById('btn-auto-map');
    const btnStop = document.getElementById('btn-stop-automap');
    const btnMapping = document.getElementById('btn-start-mapping');
    const btnStopMapping = document.getElementById('btn-stop-mapping');
    const btnSave = document.getElementById('btn-save-map');
    const mappingState = document.getElementById('mapping-state');
    const explorePanel = document.getElementById('explore-panel');

    let automapActive = false;

    if (!btnStart || !btnStop) return;

    btnStart.addEventListener('click', async () => {
        if (automapActive) return;
        btnStart.disabled = true;
        btnStart.textContent = 'Starting...';

        await App.api('/mapping/start', { method: 'POST' });
        if (btnMapping) btnMapping.disabled = true;
        if (btnStopMapping) btnStopMapping.disabled = false;
        if (btnSave) btnSave.disabled = false;
        if (mappingState) { mappingState.textContent = 'Mapping'; mappingState.className = 'badge badge-accent'; }

        const res = await App.api('/automap/start', {
            method: 'POST',
            body: { strategy: 'nearest' },
        });

        if (res.status === 'ok') {
            automapActive = true;
            btnStart.classList.add('hidden');
            btnStop.classList.remove('hidden');
            if (explorePanel) explorePanel.classList.remove('hidden');

            if (window.CameraModule && !window.CameraModule.isActive()) {
                await window.CameraModule.startCamera();
            }

            if (res.detection && window.CameraModule && !window.CameraModule.isDetecting()) {
                await window.CameraModule.startDetection();
            }
        } else {
            alert(res.message || 'Failed to start Auto Map');
            btnStart.disabled = false;
            btnStart.innerHTML = '&#x1F680; Auto Map';
        }
    });

    btnStop.addEventListener('click', async () => {
        btnStop.disabled = true;
        await App.api('/automap/stop', { method: 'POST' });
        _finishAutoMap();
    });

    function _finishAutoMap() {
        automapActive = false;
        btnStart.classList.remove('hidden');
        btnStart.disabled = false;
        btnStart.innerHTML = '&#x1F680; Auto Map';
        btnStop.classList.add('hidden');
        btnStop.disabled = false;

        const btnExplore = document.getElementById('btn-auto-explore');
        const btnStopExplore = document.getElementById('btn-stop-explore');
        if (btnExplore) { btnExplore.classList.remove('hidden'); btnExplore.disabled = false; }
        if (btnStopExplore) btnStopExplore.classList.add('hidden');
        if (explorePanel) explorePanel.classList.add('hidden');

        const btnDet = document.getElementById('btn-detect-toggle');
        if (btnDet) { btnDet.classList.remove('active-3d'); btnDet.innerHTML = '&#x1F916; Detect'; }

        // Open annotation modal to review detected objects
        if (window.AnnotateModule) {
            setTimeout(() => window.AnnotateModule.open(), 500);
        }
    }

    document.addEventListener('explore-status', (e) => {
        if (!automapActive) return;
        const d = e.detail;
        if (d && (d.state === 'complete' || d.state === 'idle')) {
            setTimeout(() => {
                if (automapActive) {
                    App.api('/automap/stop', { method: 'POST' });
                    _finishAutoMap();
                    if (mappingState) { mappingState.textContent = 'Map Complete'; mappingState.className = 'badge badge-success'; }
                }
            }, 2000);
        }
    });
})();
