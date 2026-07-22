/**
 * TurtleBot3 Web Controller - Simulation Demo Module
 * Runs a virtual Auto Map demo without a real robot.
 */
(() => {
    const btnDemo = document.getElementById('btn-sim-demo');
    const btnStop = document.getElementById('btn-stop-sim');
    const btnConnectDemo = document.getElementById('btn-connect-demo');
    const btnAutoMap = document.getElementById('btn-auto-map');
    const btnStopAutoMap = document.getElementById('btn-stop-automap');
    const mappingState = document.getElementById('mapping-state');
    const explorePanel = document.getElementById('explore-panel');

    let simActive = false;

    async function startDemo() {
        if (simActive) return;

        // Disable the clicked button
        if (btnDemo) { btnDemo.disabled = true; btnDemo.textContent = 'Starting Demo...'; }
        if (btnConnectDemo) { btnConnectDemo.disabled = true; btnConnectDemo.textContent = 'Starting Demo...'; }

        // Ensure WebSocket is connected (to local server, no robot needed)
        if (!App.state.ws || App.state.ws.readyState !== WebSocket.OPEN) {
            App.connectWebSocket();
            await new Promise((resolve) => {
                const check = setInterval(() => {
                    if (App.state.ws && App.state.ws.readyState === WebSocket.OPEN) {
                        clearInterval(check);
                        resolve();
                    }
                }, 100);
                setTimeout(() => { clearInterval(check); resolve(); }, 3000);
            });
        }

        // Enable tabs and navigate to map page
        App.enableTabs();
        App.state.connected = true;
        const dot = document.getElementById('connection-dot');
        const text = document.getElementById('connection-text');
        if (dot) dot.className = 'status-dot connected';
        if (text) text.textContent = 'Demo Mode';

        App.navigateTo('mapping');

        // Wait for the 3D view to initialise
        await new Promise(r => setTimeout(r, 800));

        // Start the simulation
        const res = await App.api('/sim/start', { method: 'POST' });

        if (res && res.status === 'ok') {
            simActive = true;
            App.state.simMode = true;
            if (btnDemo) btnDemo.classList.add('hidden');
            if (btnStop) btnStop.classList.remove('hidden');
            if (btnAutoMap) btnAutoMap.classList.add('hidden');
            if (btnStopAutoMap) btnStopAutoMap.classList.add('hidden');

            if (mappingState) {
                mappingState.textContent = 'Demo Mapping';
                mappingState.className = 'badge badge-accent';
            }
            if (explorePanel) explorePanel.classList.remove('hidden');

            // Start camera module to receive sim camera frames
            if (window.CameraModule && !window.CameraModule.isActive()) {
                await window.CameraModule.startCamera();
            }
        } else {
            alert(res?.message || 'Failed to start simulation');
            if (btnDemo) { btnDemo.disabled = false; btnDemo.innerHTML = '&#x1F3AE; Demo'; }
            if (btnConnectDemo) { btnConnectDemo.disabled = false; btnConnectDemo.innerHTML = '&#x1F3AE; Run Demo'; }
        }
    }

    function _finishSim() {
        simActive = false;
        if (btnDemo) { btnDemo.classList.remove('hidden'); btnDemo.disabled = false; btnDemo.innerHTML = '&#x1F3AE; Demo'; }
        if (btnStop) { btnStop.classList.add('hidden'); btnStop.disabled = false; }
        if (btnAutoMap) btnAutoMap.classList.remove('hidden');
        if (btnConnectDemo) { btnConnectDemo.disabled = false; btnConnectDemo.innerHTML = '&#x1F3AE; Run Demo'; }

        if (mappingState) {
            mappingState.textContent = 'Demo Complete';
            mappingState.className = 'badge badge-success';
        }

        const btnExplore = document.getElementById('btn-auto-explore');
        const btnStopExplore = document.getElementById('btn-stop-explore');
        if (btnExplore) { btnExplore.classList.remove('hidden'); btnExplore.disabled = false; }
        if (btnStopExplore) btnStopExplore.classList.add('hidden');
        if (explorePanel) explorePanel.classList.add('hidden');

        // Open annotation modal to review simulated detected objects
        if (window.AnnotateModule) {
            setTimeout(() => window.AnnotateModule.open(), 500);
        }
    }

    // Wire up both Demo buttons (connect page + mapping toolbar)
    if (btnDemo) btnDemo.addEventListener('click', startDemo);
    if (btnConnectDemo) btnConnectDemo.addEventListener('click', startDemo);

    if (btnStop) {
        btnStop.addEventListener('click', async () => {
            btnStop.disabled = true;
            await App.api('/sim/stop', { method: 'POST' });
            _finishSim();
        });
    }

    // Listen for exploration completion from the simulation
    document.addEventListener('explore-status', (e) => {
        if (!simActive) return;
        const d = e.detail;
        if (d && (d.state === 'complete' || d.state === 'idle')) {
            setTimeout(() => {
                if (simActive) {
                    App.api('/sim/stop', { method: 'POST' });
                    _finishSim();
                }
            }, 2000);
        }
    });
})();
