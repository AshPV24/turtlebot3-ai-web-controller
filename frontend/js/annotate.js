/**
 * TurtleBot3 Web Controller - Object Annotation Module
 * Shows detected objects after mapping for user review.
 * Each object can be marked Avoid (restricted zone) or Bypass (passable).
 */
(() => {
    const modal = document.getElementById('annotate-modal');
    const grid = document.getElementById('annotate-grid');
    const summary = document.getElementById('annotate-summary');
    const btnSave = document.getElementById('btn-annotate-save');
    const btnClose = document.getElementById('btn-annotate-close');

    if (!modal || !grid) return;

    let objects = [];

    function open() {
        loadObjects();
        modal.classList.remove('hidden');
    }

    function close() {
        modal.classList.add('hidden');
    }

    async function loadObjects() {
        const res = await App.api('/detect/objects');
        objects = (res && res.objects) || [];
        render();
    }

    function render() {
        grid.innerHTML = '';
        if (objects.length === 0) {
            grid.innerHTML = '<div class="annotate-empty">No objects detected during mapping.<br>Run Auto Map with detection enabled to find objects.</div>';
            updateSummary();
            return;
        }
        for (const obj of objects) {
            const card = document.createElement('div');
            card.className = 'annotate-card';
            card.dataset.id = obj.id;
            card.dataset.action = obj.action;

            const imgSrc = obj.crop
                ? `data:image/jpeg;base64,${obj.crop}`
                : '';

            card.innerHTML = `
                ${imgSrc ? `<img class="annotate-card-img" src="${imgSrc}" alt="${obj.label}">` : ''}
                <div class="annotate-card-body">
                    <div class="annotate-card-label">${obj.label}</div>
                    <div class="annotate-card-meta">
                        ${Math.round(obj.confidence * 100)}% conf · seen ${obj.count}× · pos (${obj.x}, ${obj.y})
                    </div>
                    <div class="annotate-card-actions">
                        <button class="btn btn-avoid ${obj.action === 'avoid' ? 'active-choice' : ''}" data-action="avoid">
                            &#x1F6D1; Avoid
                        </button>
                        <button class="btn btn-bypass ${obj.action === 'bypass' ? 'active-choice' : ''}" data-action="bypass">
                            &#x2705; Bypass
                        </button>
                    </div>
                </div>
            `;
            card.querySelectorAll('.btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const action = btn.dataset.action;
                    const o = objects.find(x => x.id === obj.id);
                    if (o) o.action = action;
                    card.dataset.action = action;
                    card.querySelectorAll('.btn').forEach(b => b.classList.remove('active-choice'));
                    btn.classList.add('active-choice');
                    updateSummary();
                });
            });
            grid.appendChild(card);
        }
        updateSummary();
    }

    function updateSummary() {
        const avoid = objects.filter(o => o.action === 'avoid').length;
        const bypass = objects.filter(o => o.action === 'bypass').length;
        const pending = objects.filter(o => o.action === 'pending').length;
        summary.textContent = `${objects.length} objects · ${avoid} avoid · ${bypass} bypass` +
            (pending > 0 ? ` · ${pending} pending` : '');
    }

    btnSave.addEventListener('click', async () => {
        const annotations = objects.map(o => ({ id: o.id, action: o.action === 'pending' ? 'bypass' : o.action }));
        btnSave.disabled = true;
        btnSave.textContent = 'Saving...';
        await App.api('/detect/annotate_all', {
            method: 'POST',
            body: annotations,
        });
        btnSave.disabled = false;
        btnSave.textContent = 'Save & Apply';
        close();
    });

    btnClose.addEventListener('click', close);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) close();
    });

    // Public API
    window.AnnotateModule = { open, close };
})();
