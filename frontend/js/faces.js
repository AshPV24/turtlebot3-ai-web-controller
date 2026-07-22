/**
 * Face Recognition — enroll known people from uploaded photos, manage roster.
 * Standalone page (works without a robot connection — it's just DB management).
 */
(() => {
    const grid = document.getElementById('faces-grid');
    const badge = document.getElementById('faces-availability-badge');
    const form = document.getElementById('faces-enroll-form');
    const nameInput = document.getElementById('face-name-input');
    const fileInput = document.getElementById('face-file-input');
    const statusEl = document.getElementById('faces-enroll-status');
    const btnSubmit = document.getElementById('btn-face-enroll');

    if (!grid) return;

    async function refresh() {
        const res = await App.api('/faces/list');
        if (badge) {
            if (res.available) {
                badge.textContent = 'Ready';
                badge.className = 'sound-badge sound-badge-online';
            } else {
                badge.textContent = 'insightface not installed';
                badge.className = 'sound-badge sound-badge-offline';
            }
        }
        render(res.faces || []);
    }

    function render(faces) {
        grid.innerHTML = '';
        if (faces.length === 0) {
            grid.innerHTML = '<div class="annotate-empty">No known faces enrolled yet.</div>';
            return;
        }
        for (const f of faces) {
            const card = document.createElement('div');
            card.className = 'annotate-card';
            const imgSrc = f.thumb ? `data:image/jpeg;base64,${f.thumb}` : '';
            card.innerHTML = `
                ${imgSrc ? `<img class="annotate-card-img" src="${imgSrc}" alt="${f.name}">` : ''}
                <div class="annotate-card-body">
                    <div class="annotate-card-label">${f.name}</div>
                    <div class="annotate-card-actions">
                        <button class="btn btn-avoid" data-name="${f.name}">&#x1F5D1; Remove</button>
                    </div>
                </div>
            `;
            card.querySelector('button').addEventListener('click', async (e) => {
                const name = e.currentTarget.dataset.name;
                await fetch(`/api/faces/${encodeURIComponent(name)}`, { method: 'DELETE' });
                refresh();
            });
            grid.appendChild(card);
        }
    }

    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const name = nameInput.value.trim();
            if (!name || !fileInput.files.length) {
                statusEl.textContent = 'Enter a name and choose at least one photo.';
                statusEl.className = 'sound-status sound-status-error';
                return;
            }
            btnSubmit.disabled = true;
            statusEl.textContent = 'Enrolling…';
            statusEl.className = 'sound-status';
            const fd = new FormData();
            fd.append('name', name);
            for (const file of fileInput.files) fd.append('files', file);
            try {
                const res = await fetch('/api/faces/enroll', { method: 'POST', body: fd });
                const data = await res.json();
                statusEl.textContent = data.message || (data.status === 'ok' ? 'Enrolled.' : 'Failed.');
                statusEl.className = 'sound-status ' + (data.status === 'ok' ? 'sound-status-ok' : 'sound-status-error');
                if (data.status === 'ok') {
                    nameInput.value = '';
                    fileInput.value = '';
                    render(data.faces || []);
                }
            } catch (err) {
                statusEl.textContent = 'Request failed';
                statusEl.className = 'sound-status sound-status-error';
            } finally {
                btnSubmit.disabled = false;
            }
        });
    }

    document.addEventListener('page-change', (e) => {
        if (e.detail === 'faces') refresh();
    });
})();
