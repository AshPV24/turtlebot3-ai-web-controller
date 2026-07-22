/**
 * TurtleBot3 Web Controller - Main App Module
 * Handles page routing, WebSocket, and shared state.
 */

const App = (() => {
    // ── State ───────────────────────────────────────────────────
    const state = {
        connected: false,
        currentPage: 'connection',
        ws: null,
        mapData: null,       // Latest occupancy grid from SLAM
        robotPose: null,     // Latest robot position
        baseUrl: window.location.origin,
    };

    // ── API Helper ──────────────────────────────────────────────
    async function api(endpoint, options = {}) {
        const url = `${state.baseUrl}/api${endpoint}`;
        const defaults = {
            headers: { 'Content-Type': 'application/json' },
        };
        const config = { ...defaults, ...options };
        if (config.body && typeof config.body === 'object') {
            config.body = JSON.stringify(config.body);
        }
        try {
            const res = await fetch(url, config);
            return await res.json();
        } catch (err) {
            console.error(`API Error [${endpoint}]:`, err);
            return { status: 'error', message: err.message };
        }
    }

    // ── WebSocket ───────────────────────────────────────────────
    function connectWebSocket() {
        const wsUrl = `ws://${window.location.host}/ws`;
        state.ws = new WebSocket(wsUrl);

        state.ws.onopen = () => {
            console.log('WebSocket connected');
            // Request subscriptions
            wsSend({ type: 'subscribe_map' });
            wsSend({ type: 'subscribe_odom' });
        };

        state.ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                handleWsMessage(msg);
            } catch (e) {
                console.error('WS parse error:', e);
            }
        };

        state.ws.onclose = () => {
            console.log('WebSocket disconnected');
            // Reconnect after delay
            setTimeout(() => {
                if (state.connected) {
                    if (state.ws) {
                        state.ws.onclose = null;
                        state.ws.close();
                    }
                    connectWebSocket();
                }
            }, 3000);
        };

        state.ws.onerror = (err) => {
            console.error('WebSocket error:', err);
        };
    }

    function wsSend(data) {
        if (state.ws && state.ws.readyState === WebSocket.OPEN) {
            state.ws.send(JSON.stringify(data));
        }
    }

    function handleWsMessage(msg) {
        switch (msg.type) {
            case 'map':
                console.log('[ws] map msg received, info:',
                    msg.data?.info?.width, 'x', msg.data?.info?.height,
                    'data pts:', msg.data?.data?.length ?? 0);
                state.mapData = msg.data;
                document.dispatchEvent(new CustomEvent('map-update', { detail: msg.data }));
                break;
            case 'odom':
                state.robotPose = extractPose(msg.data);
                document.dispatchEvent(new CustomEvent('odom-update', { detail: state.robotPose }));
                break;
            case 'scan':
                document.dispatchEvent(new CustomEvent('scan-update', { detail: msg.data }));
                break;
            case 'patrol_status':
                document.dispatchEvent(new CustomEvent('patrol-status', { detail: msg.data }));
                break;
            case 'explore_status':
                document.dispatchEvent(new CustomEvent('explore-status', { detail: msg.data }));
                break;
            case 'explore_frontiers':
                document.dispatchEvent(new CustomEvent('explore-frontiers', { detail: msg.data }));
                break;
            case 'camera':
                document.dispatchEvent(new CustomEvent('camera-frame', { detail: msg.data }));
                break;
            case 'detections':
                document.dispatchEvent(new CustomEvent('detections-update', { detail: msg.data }));
                break;
            case 'localization_status':
                document.dispatchEvent(new CustomEvent('localization-status', { detail: msg.data }));
                break;
            case 'tray_status':
                document.dispatchEvent(new CustomEvent('tray-status-update', { detail: msg.data }));
                break;
            case 'voice_status':
                document.dispatchEvent(new CustomEvent('voice-status-update', { detail: msg.data }));
                break;
            case 'voice_transcript':
                document.dispatchEvent(new CustomEvent('voice-transcript-update', { detail: msg.data }));
                break;
            case 'voice_reply':
                document.dispatchEvent(new CustomEvent('voice-reply-update', { detail: msg.data }));
                break;
        }
    }

    function extractPose(odomMsg) {
        try {
            const pos = odomMsg.pose.pose.position;
            const ori = odomMsg.pose.pose.orientation;
            // Convert quaternion to yaw
            const yaw = Math.atan2(
                2 * (ori.w * ori.z + ori.x * ori.y),
                1 - 2 * (ori.y * ori.y + ori.z * ori.z)
            );
            return { x: pos.x, y: pos.y, theta: yaw };
        } catch {
            return null;
        }
    }

    // ── Page Navigation ─────────────────────────────────────────
    // Pages that work without a ROS connection
    const STANDALONE_PAGES = new Set(['connection', 'sound', 'test', 'faces']);

    function navigateTo(pageName) {
        // Don't navigate to pages requiring connection if not connected
        if (!state.connected && !STANDALONE_PAGES.has(pageName)) return;

        // Hide all pages
        document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
        document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));

        // Show target page
        const page = document.getElementById(`page-${pageName}`);
        if (page) {
            page.classList.add('active');
            state.currentPage = pageName;
        }

        // Highlight tab
        const tab = document.querySelector(`.nav-tab[data-page="${pageName}"]`);
        if (tab) tab.classList.add('active');

        // Fire page-change event
        document.dispatchEvent(new CustomEvent('page-change', { detail: pageName }));
    }

    function enableTabs() {
        document.querySelectorAll('.nav-tab').forEach(tab => {
            tab.disabled = false;
        });
    }

    function disableTabs() {
        document.querySelectorAll('.nav-tab').forEach(tab => {
            if (!STANDALONE_PAGES.has(tab.dataset.page)) {
                tab.disabled = true;
            }
        });
    }

    // ── Connection UI Updates ───────────────────────────────────
    function setConnected(isConnected) {
        state.connected = isConnected;
        const dot = document.getElementById('connection-dot');
        const text = document.getElementById('connection-text');

        if (isConnected) {
            dot.className = 'status-dot connected';
            text.textContent = 'Connected';
            enableTabs();
            connectWebSocket();
        } else {
            dot.className = 'status-dot disconnected';
            text.textContent = 'Disconnected';
            disableTabs();
            if (state.ws) state.ws.close();
        }
    }

    function setConnecting() {
        const dot = document.getElementById('connection-dot');
        const text = document.getElementById('connection-text');
        dot.className = 'status-dot connecting';
        text.textContent = 'Connecting...';
    }

    // ── Init ────────────────────────────────────────────────────
    function init() {
        // Tab navigation
        document.querySelectorAll('.nav-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                if (!tab.disabled) navigateTo(tab.dataset.page);
            });
        });

        // Start polling connection status
        setInterval(async () => {
            if (state.connected) {
                const res = await api('/status');
                if (res && !res.connected && !state.simMode) {
                    setConnected(false);
                    navigateTo('connection');
                }
            }
        }, 5000);
    }

    document.addEventListener('DOMContentLoaded', init);

    // ── Public API ──────────────────────────────────────────────
    return {
        state,
        api,
        wsSend,
        navigateTo,
        setConnected,
        setConnecting,
        enableTabs,
        connectWebSocket,
    };
})();
