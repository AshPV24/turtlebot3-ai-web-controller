/**
 * TurtleBot3 Web Controller - Connection Module
 */

(() => {
    const btnConnect = document.getElementById('btn-connect');
    const btnText = btnConnect.querySelector('.btn-text');
    const btnSpinner = btnConnect.querySelector('.btn-spinner');
    const inputHost = document.getElementById('robot-host');
    const inputPort = document.getElementById('robot-port');
    const msgBox = document.getElementById('connection-message');

    function showMessage(text, type) {
        msgBox.textContent = text;
        msgBox.className = `message ${type}`;
        msgBox.classList.remove('hidden');
    }

    function hideMessage() {
        msgBox.classList.add('hidden');
    }

    function setLoading(loading) {
        btnConnect.disabled = loading;
        btnText.textContent = loading ? 'Connecting...' : (App.state.connected ? 'Disconnect' : 'Connect');
        btnSpinner.classList.toggle('hidden', !loading);
    }

    async function handleConnect() {
        // If already connected, disconnect
        if (App.state.connected) {
            setLoading(true);
            const res = await App.api('/disconnect', { method: 'POST' });
            App.setConnected(false);
            setLoading(false);
            btnText.textContent = 'Connect';
            showMessage('Disconnected from robot', 'success');
            return;
        }

        const host = inputHost.value.trim();
        const port = parseInt(inputPort.value, 10);

        if (!host) {
            showMessage('Please enter the robot IP address', 'error');
            return;
        }

        hideMessage();
        setLoading(true);
        App.setConnecting();

        const res = await App.api('/connect', {
            method: 'POST',
            body: { host, port },
        });

        setLoading(false);

        if (res.status === 'connected' || res.status === 'already_connected') {
            App.setConnected(true);
            btnText.textContent = 'Disconnect';
            showMessage(res.message, 'success');
            // Auto-navigate to control page after a brief delay
            setTimeout(() => App.navigateTo('teleop'), 800);
        } else {
            App.setConnected(false);
            showMessage(res.message || 'Connection failed', 'error');
        }
    }

    btnConnect.addEventListener('click', handleConnect);

    // Enter key to connect
    [inputHost, inputPort].forEach(input => {
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') handleConnect();
        });
    });
})();
