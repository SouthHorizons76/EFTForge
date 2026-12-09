window.EFTForge = window.EFTForge || {};

window.EFTForge.mediaViewer = (function () {
    let _overlay       = null;
    let _img           = null;
    let _scale         = 1;
    let _panX          = 0;
    let _panY          = 0;
    let _mdOnBackdrop  = false;

    function open(src) {
        if (_overlay) _destroy();

        _scale = 1;
        _panX  = 0;
        _panY  = 0;

        _overlay = document.createElement('div');
        _overlay.className = 'mv-overlay';

        _img = document.createElement('img');
        _img.className = 'mv-img';
        _img.src = src;
        _img.alt = '';
        _overlay.appendChild(_img);

        document.body.appendChild(_overlay);

        requestAnimationFrame(function () {
            _overlay.classList.add('mv-visible');
        });

        _overlay.addEventListener('click', _onOverlayClick);
        _overlay.addEventListener('wheel', _onWheel, { passive: false });
        _overlay.addEventListener('pointerdown', _onPointerDown);
        _overlay.addEventListener('pointermove', _onPointerMove);
        _overlay.addEventListener('pointerup', _onPointerUp);
        _overlay.addEventListener('pointercancel', _onPointerUp);
        document.addEventListener('keydown', _onKeyDown);
    }

    function close() {
        if (!_overlay) return;
        _overlay.classList.remove('mv-visible');
        const ol = _overlay;
        _overlay = null;
        _img = null;
        _pointers.clear();
        _gesture = null;
        document.removeEventListener('keydown', _onKeyDown);
        setTimeout(function () { ol.remove(); }, 200);
    }

    function _destroy() {
        if (!_overlay) return;
        document.removeEventListener('keydown', _onKeyDown);
        _overlay.remove();
        _overlay = null;
        _img = null;
        _pointers.clear();
        _gesture = null;
    }

    function _onOverlayClick(e) {
        if (e.target === _overlay && _mdOnBackdrop) close();
    }

    function _onKeyDown(e) {
        if (e.key === 'Escape') close();
    }

    function _onWheel(e) {
        e.preventDefault();
        const factor   = e.deltaY < 0 ? 1.15 : (1 / 1.15);
        const newScale = Math.min(Math.max(_scale * factor, 0.15), 20);

        const rect = _overlay.getBoundingClientRect();
        const mx   = e.clientX - (rect.left + rect.width  / 2);
        const my   = e.clientY - (rect.top  + rect.height / 2);

        // Zoom toward the cursor: keep the image point under the cursor stationary
        const ratio = newScale / _scale;
        _panX  = mx * (1 - ratio) + _panX * ratio;
        _panY  = my * (1 - ratio) + _panY * ratio;
        _scale = newScale;
        _applyTransform();
    }

    // A mouse pans with its middle button (its wheel zooms); a finger pans with one and
    // pinches with two. The pointers down on the overlay, by id, where each is now.
    const _pointers = new Map();
    let _gesture = null;
    // A finger that moved further than this was panning, so its tap doesn't close the viewer
    const TAP_SLOP = 8;

    function _onPointerDown(e) {
        _mdOnBackdrop = e.target === _overlay;
        if (e.pointerType === 'mouse' ? e.button !== 1 : e.button !== 0) return;
        e.preventDefault();
        _pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try { _overlay.setPointerCapture(e.pointerId); } catch (_) { /* already gone */ }
        _overlay.classList.add('mv-panning');
        _startGesture();
    }

    // Start over from where the pointers are now, whenever one comes or goes
    function _startGesture() {
        const pts = Array.from(_pointers.values());
        if (pts.length === 1) {
            _gesture = { pinch: false, x0: pts[0].x, y0: pts[0].y, panX: _panX, panY: _panY };
            return;
        }
        const rect = _overlay.getBoundingClientRect();
        _gesture = {
            pinch: true,
            d0: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
            mx: (pts[0].x + pts[1].x) / 2 - (rect.left + rect.width / 2),
            my: (pts[0].y + pts[1].y) / 2 - (rect.top + rect.height / 2),
            scale: _scale, panX: _panX, panY: _panY,
        };
    }

    function _onPointerMove(e) {
        if (!_overlay || !_gesture || !_pointers.has(e.pointerId)) return;
        _pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const g = _gesture;
        const pts = Array.from(_pointers.values());
        if (!g.pinch) {
            const dx = pts[0].x - g.x0;
            const dy = pts[0].y - g.y0;
            if (Math.hypot(dx, dy) > TAP_SLOP) _mdOnBackdrop = false;
            _panX = g.panX + dx;
            _panY = g.panY + dy;
        } else {
            _mdOnBackdrop = false;
            const rect = _overlay.getBoundingClientRect();
            const d = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            const mx = (pts[0].x + pts[1].x) / 2 - (rect.left + rect.width / 2);
            const my = (pts[0].y + pts[1].y) / 2 - (rect.top + rect.height / 2);
            // Keep the image point that was under the fingers' midpoint under it as they move
            const scale = Math.min(Math.max(g.scale * d / g.d0, 0.15), 20);
            const ratio = scale / g.scale;
            _panX = mx - (g.mx - g.panX) * ratio;
            _panY = my - (g.my - g.panY) * ratio;
            _scale = scale;
        }
        _applyTransform();
    }

    function _onPointerUp(e) {
        if (!_pointers.delete(e.pointerId)) return;
        if (_pointers.size) { _startGesture(); return; }
        _gesture = null;
        if (_overlay) _overlay.classList.remove('mv-panning');
    }

    function _applyTransform() {
        if (!_img) return;
        _img.style.transform = 'translate(' + _panX + 'px, ' + _panY + 'px) scale(' + _scale + ')';
    }

    return { open: open, close: close };
})();
