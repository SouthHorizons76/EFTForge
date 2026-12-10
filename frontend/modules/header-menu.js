window.EFTForge = window.EFTForge || {};

/* ============================================================
   HEADER MENU
   A header bar too narrow for everything in it keeps its brand, and a hamburger button
   (#header-menu-btn) opens a drawer (#header-drawer) with the rest. EFTForge's header and
   Atlas's both use it, with their own markup:
   - each part that moves carries data-header-menu="<box>", and goes into the drawer's
     element with data-header-menu-box="<box>", in page order;
   - a click on anything in the drawer matching the drawer's data-header-menu-close
     selector closes it (buttons that open a page or dialog), the pickers keep it open.
   They're the bar's own elements moved in, so their handlers, badges and translations
   carry on as they are, and they move back once the bar has room again.
   Load this right after the drawer's markup: it fits the bar there and then, before the
   first paint, so a phone never sees the bar overflow while the rest of the page loads.
   It refits whenever the bar or anything in it changes size; a site calls sync() itself
   after changes that may not resize anything it watches.
   A site whose bar holds less in one mode than another can keep the menu the same across
   them: while we measure, the header carries header-fit-alt, and the site's CSS shows the
   other mode's parts under it. The bar only stays whole when both fit.
============================================================ */

window.EFTForge.headerMenu = (function () {

    // each moved element's marker comment in the bar
    const _spots = new Map();

    function _header() {
        return document.querySelector('header');
    }

    function isOpen() {
        return document.body.classList.contains('header-drawer-open');
    }

    /** @param {boolean} open */
    function setOpen(open) {
        document.body.classList.toggle('header-drawer-open', open);
        document.getElementById('header-drawer')?.setAttribute('aria-hidden', String(!open));
        document.getElementById('header-menu-btn')?.setAttribute('aria-expanded', String(open));
    }

    /** @param {Element} drawer */
    function _moveOut(drawer) {
        document.querySelectorAll('[data-header-menu]').forEach(el => {
            const box = drawer.querySelector(`[data-header-menu-box="${/** @type {HTMLElement} */ (el).dataset.headerMenu}"]`);
            if (!box || box.contains(el)) return;
            let spot = _spots.get(el);
            if (!spot) {
                spot = document.createComment(' header menu ');
                _spots.set(el, spot);
            }
            el.before(spot);
            box.appendChild(el);
        });
        _header()?.classList.add('header-menu');
    }

    function _moveBack() {
        for (const [el, spot] of _spots) {
            if (spot.parentNode) spot.replaceWith(el);
        }
        _header()?.classList.remove('header-menu');
    }

    // Put everything back in the bar, see whether it fits, and move it out again if it doesn't.
    // It all happens before the browser paints, so the bar never flickers.
    function sync() {
        const header = _header();
        const scroll = header?.querySelector('.header-scroll');
        const content = header?.querySelector('.header-content');
        const drawer = document.getElementById('header-drawer');
        if (!header || !scroll || !content || !drawer) return;
        const wasMenu = header.classList.contains('header-menu');
        // The desktop app's titlebar fits its header itself (window-controls.js _fitHeader), and
        // may take the header over after our first fit
        if (header.classList.contains('has-window-controls')) {
            if (wasMenu) {
                _moveBack();
                setOpen(false);
            }
            return;
        }
        if (wasMenu) _moveBack();
        header.classList.remove('header-tight', 'header-no-clock', 'header-compact');
        const overflows = () => content.scrollWidth > scroll.clientWidth + 1;
        // Measured and put back before the browser paints, so nothing shows
        const fits = () => {
            if (overflows()) return false;
            header.classList.add('header-fit-alt');
            const alt = overflows();
            header.classList.remove('header-fit-alt');
            return !alt;
        };
        let tooWide = !fits();
        // The expanded bar's labels are the first thing to go: its buttons as icons, as the
        // collapsed bar has them, before anything moves into the menu. Otherwise a window just
        // wide enough to expand the bar would show less of it than a narrower one.
        if (tooWide && header.classList.contains('header-expanded')) {
            header.classList.add('header-tight');
            tooWide = !fits();
        }
        // Then the Tarkov clock, so the wordmark stays as long as it can
        if (tooWide && header.querySelector('#tarkov-clock')) {
            header.classList.add('header-no-clock');
            tooWide = !fits();
        }
        // Then the bar compressed (header-compact: tighter buttons, no wordmark or clock), at
        // any width, so the menu only takes over once even that doesn't fit
        if (tooWide) {
            header.classList.add('header-compact');
            tooWide = !fits();
        }
        if (tooWide) header.classList.remove('header-tight', 'header-no-clock', 'header-compact');
        if (tooWide) {
            _moveOut(drawer);
        } else if (wasMenu) {
            setOpen(false);
        }
    }

    function init() {
        const btn = document.getElementById('header-menu-btn');
        const drawer = document.getElementById('header-drawer');
        const header = _header();
        if (!btn || !drawer || !header) return;
        btn.addEventListener('click', () => setOpen(!isOpen()));
        document.getElementById('header-drawer-close')?.addEventListener('click', () => setOpen(false));
        document.getElementById('header-drawer-backdrop')?.addEventListener('click', () => setOpen(false));
        const closeOn = drawer.dataset.headerMenuClose;
        if (closeOn) {
            drawer.addEventListener('click', e => {
                if (/** @type {Element} */ (e.target).closest?.(closeOn)) setOpen(false);
            });
        }
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && isOpen()) setOpen(false);
        });

        // The bar changes with the window; its contents as the rest of the page loads (pickers
        // built, labels translated, the game mode switch shown), as badges and buttons come and
        // go, and as the fonts arrive. We refit right in the observer's callback, which runs
        // after layout and before paint: deferred to the next frame, an overflowing bar could
        // stay on screen while the page's scripts hold that frame up.
        if (typeof ResizeObserver === 'function') {
            const watch = () => {
                const scroll = header.querySelector('.header-scroll');
                if (scroll) ro.observe(scroll);
                document.querySelectorAll('.header-content > *, [data-header-menu], [data-header-menu] > *').forEach(el => ro.observe(el));
            };
            const ro = new ResizeObserver(entries => {
                const before = header.classList.contains('header-menu');
                // In the drawer the parts are laid out as a menu, so their sizes say nothing about
                // the bar; the clock alone ticks every second there. Refitting moves every part
                // out and back, which restarts an open picker's dropdown, so only the bar's own
                // changes count while the menu is up.
                if (before && entries.every(en => drawer.contains(en.target))) return;
                sync();
                // Moving the parts resized what we watch; reported back in this same frame that
                // would be a loop, so we watch again from the next one with fresh sizes
                if (header.classList.contains('header-menu') !== before) {
                    ro.disconnect();
                    requestAnimationFrame(watch);
                }
            });
            watch();
        }
        document.fonts?.ready.then(sync);
        sync();
    }

    init();

    return { sync, isOpen, setOpen };
})();
