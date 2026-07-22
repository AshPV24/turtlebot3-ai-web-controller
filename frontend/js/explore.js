/**
 * TurtleBot3 Web Controller - Auto-Explore Module
 * Handles frontier-based autonomous exploration UI.
 */

(() => {
    const btnStart = document.getElementById('btn-auto-explore');
    const btnStop = document.getElementById('btn-stop-explore');
    const panel = document.getElementById('explore-panel');
    const stateBadge = document.getElementById('explore-state-badge');
    const infoEl = document.getElementById('explore-info');
    const timeEl = document.getElementById('explore-time');

    let exploring = false;
    let frontiers = [];

    // ── Start / Stop ────────────────────────────────────────────

    btnStart.addEventListener('click', async () => {
        btnStart.disabled = true;
        const res = await App.api('/explore/start', {
            method: 'POST',
            body: { strategy: 'nearest' },
        });

        if (res.status === 'ok') {
            exploring = true;
            btnStart.classList.add('hidden');
            btnStop.classList.remove('hidden');
            panel.classList.remove('hidden');
            stateBadge.textContent = 'Starting...';
        } else {
            btnStart.disabled = false;
            alert(res.message || 'Failed to start exploration');
        }
    });

    btnStop.addEventListener('click', async () => {
        btnStop.disabled = true;
        await App.api('/explore/stop', { method: 'POST' });
        _setIdle();
    });

    function _setIdle() {
        exploring = false;
        frontiers = [];
        btnStart.classList.remove('hidden');
        btnStart.disabled = false;
        btnStop.classList.add('hidden');
        btnStop.disabled = false;
        panel.classList.add('hidden');
    }

    // ── WebSocket status updates ────────────────────────────────

    document.addEventListener('explore-status', (e) => {
        const d = e.detail;
        if (!d) return;

        const stateLabels = {
            idle: 'Idle',
            detecting: 'Scanning...',
            navigating: 'Navigating',
            recovery: 'Recovering',
            complete: 'Complete',
        };

        stateBadge.textContent = stateLabels[d.state] || d.state;
        stateBadge.className = 'badge ' + (
            d.state === 'complete' ? 'badge-success' :
            d.state === 'recovery' ? 'badge-danger' :
            'badge-accent'
        );

        infoEl.textContent =
            `Frontiers: ${d.frontiers_found} | Explored: ${d.frontiers_explored}` +
            (d.frontiers_failed ? ` | Failed: ${d.frontiers_failed}` : '');

        const mins = Math.floor(d.elapsed_seconds / 60);
        const secs = d.elapsed_seconds % 60;
        timeEl.textContent = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;

        if (d.state === 'complete' || d.state === 'idle') {
            if (d.state === 'complete') {
                panel.classList.remove('hidden');
                setTimeout(_setIdle, 5000);
            } else {
                _setIdle();
            }
        }
    });

    // ── Frontier visualization data ─────────────────────────────

    document.addEventListener('explore-frontiers', (e) => {
        frontiers = (e.detail && e.detail.frontiers) || [];
    });

    // Expose frontiers for mapping.js to render
    window.ExploreModule = {
        getFrontiers: () => frontiers,
        isExploring: () => exploring,
    };
})();
