/**
 * Voice AI — push-to-talk mic capture -> STT -> LLM -> ElevenLabs TTS -> robot speaker.
 * Requires a connected robot (streams /audio_capture over the ROS bridge).
 */
(() => {
    const btnTalk = document.getElementById('btn-voice-talk');
    const statusEl = document.getElementById('voice-status');
    const logEl = document.getElementById('voice-log');
    const availBadge = document.getElementById('voice-availability-badge');

    if (!btnTalk) return;

    let listening = false;

    function appendLog(role, text) {
        if (!logEl || !text) return;
        const row = document.createElement('div');
        row.className = 'voice-log-row voice-log-' + role;
        const roleEl = document.createElement('span');
        roleEl.className = 'voice-log-role';
        roleEl.textContent = role === 'user' ? 'You' : 'Robot';
        const textEl = document.createElement('span');
        textEl.className = 'voice-log-text';
        textEl.textContent = text;
        row.appendChild(roleEl);
        row.appendChild(textEl);
        logEl.appendChild(row);
        logEl.scrollTop = logEl.scrollHeight;
    }

    function setStatus(text, cls) {
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.className = 'sound-status ' + (cls || '');
    }

    async function refreshAvailability() {
        const res = await App.api('/voice/status');
        if (availBadge) {
            const ok = res.stt_available;
            availBadge.textContent = ok ? 'STT ready' : 'faster-whisper not installed';
            availBadge.className = 'sound-badge ' + (ok ? 'sound-badge-online' : 'sound-badge-offline');
        }
    }

    function startTalking(e) {
        if (e) e.preventDefault();
        if (listening) return;
        listening = true;
        btnTalk.classList.add('active');
        setStatus('Listening…', 'sound-status-recording');
        App.api('/voice/listen/start', { method: 'POST' }).then((res) => {
            if (res.status !== 'ok') {
                listening = false;
                btnTalk.classList.remove('active');
                setStatus(res.message || 'Could not start listening', 'sound-status-error');
            }
        });
    }

    async function stopTalking(e) {
        if (e) e.preventDefault();
        if (!listening) return;
        listening = false;
        btnTalk.classList.remove('active');
        setStatus('Thinking…', '');
        const res = await App.api('/voice/listen/stop', { method: 'POST' });
        if (res.status !== 'ok') {
            setStatus(res.message || 'Error', 'sound-status-error');
        }
    }

    btnTalk.addEventListener('mousedown', startTalking);
    btnTalk.addEventListener('touchstart', startTalking);
    btnTalk.addEventListener('mouseup', stopTalking);
    btnTalk.addEventListener('mouseleave', () => { if (listening) stopTalking(); });
    btnTalk.addEventListener('touchend', stopTalking);

    document.addEventListener('voice-status-update', (e) => {
        const s = (e.detail && e.detail.status) || '';
        const labels = {
            listening: 'Listening…', transcribing: 'Transcribing…',
            thinking: 'Thinking…', speaking: 'Speaking…', idle: 'Idle',
        };
        setStatus(labels[s] || s, s === 'idle' ? '' : 'sound-status-recording');
    });

    document.addEventListener('voice-transcript-update', (e) => {
        appendLog('user', e.detail && e.detail.text);
    });

    document.addEventListener('voice-reply-update', (e) => {
        appendLog('robot', e.detail && e.detail.text);
    });

    document.addEventListener('page-change', (e) => {
        if (e.detail === 'voice') refreshAvailability();
    });
})();
