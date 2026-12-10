window.EFTForge = window.EFTForge || {};

// The app's one answer to "how much room is there" and "what is the user pointing with".
// Features never ask what device they're on: layout reads layout() here, interactions go
// through interact.js, and both stay live, so a resized window, a rotated phone or a mouse
// plugged into a tablet switch over without a reload.
//
// We mirror the answers onto <html> as data-layout ("wide" or "narrow") and data-input
// ("mouse" or "touch") for the shell's own CSS, plus data-room, the page's shape as tokens
// ("landscape" or "portrait", "short", "cramped"), for the few page level rules that need
// more than the layout. Components size themselves with container queries instead, so they
// fit whatever box the shell gives them. CSS never asks the window itself (mobile-guard).
(function initShell() {
    /* --- UI scale ---
       A finger-sized screen gets the page drawn as if the screen were bigger, then shrunk
       to fit, the way a browser's "Request Desktop Site" works: one zoom through the
       viewport meta tag, so every CSS pixel, media query and position stays consistent and
       nothing else needs to know. Under "auto" the screen's short side acts as AUTO_SHORT_SIDE
       CSS px, so a big phone held sideways (about 1310 x 600) gets the wide two-panel layout
       and held upright keeps the narrow one. Each visitor can pick a size of their own
       (the header's size picker, touch screens only). A mouse never gets scaled: desktop
       browsers ignore the tag, and Ctrl+scroll already zooms there. */
    const SCALE_KEY = "eftforge_ui_scale";
    const AUTO_SHORT_SIDE = 600;
    // Never below this: past it the text can't be read even with the phone at your nose
    const MIN_SCALE = 0.3;
    const SCALE_MODES = ["auto", "1", "0.85", "0.7", "0.55", "0.4"];
    // A page that wants a wider page than the size gives (wantWidth) is zoomed out further,
    // but never below this: past it there's no room for that page's layout, and it takes the
    // one it has for the room there is
    const WANT_MIN_SCALE = 0.5;
    const wants = new Map();

    /**
     * The zoom for a mode on a screen whose short side is shortSide CSS px at 100%.
     * @param {string} mode
     * @param {number} shortSide
     */
    function scaleFor(mode, shortSide) {
        const picked = mode === "auto" || !SCALE_MODES.includes(mode)
            ? (shortSide > 0 ? shortSide / AUTO_SHORT_SIDE : 1)
            : Number(mode);
        return Math.round(Math.max(MIN_SCALE, Math.min(1, picked)) * 1000) / 1000;
    }

    /**
     * The viewport tag's content for a zoom, given how wide the screen is at 100% in its
     * current orientation. Both width and initial-scale say the same thing, so browsers
     * that read either agree. minimum-scale keeps pinch zoom from going below the page.
     * viewport-fit=cover: held sideways, iOS would otherwise keep the page out of the notch's
     * side strips, leaving it narrower than the width we set, and the page pans sideways.
     * With it the page spans the whole screen, and styles.css pads by the safe area insets.
     * lockZoom caps the zoom at the page's own (maximum-scale) while a finger goes into a
     * text field, see TEXT FIELDS below.
     * @param {number} scale
     * @param {number} idealWidth
     * @param {boolean} [lockZoom]
     */
    function viewportContent(scale, idealWidth, lockZoom = false) {
        if (scale >= 1) return `width=device-width, initial-scale=1.0${lockZoom ? ", maximum-scale=1.0" : ""}, viewport-fit=cover`;
        return `width=${Math.round(idealWidth / scale)}, initial-scale=${scale}, minimum-scale=${scale}${lockZoom ? `, maximum-scale=${scale}` : ""}, viewport-fit=cover`;
    }

    function scaleMode() {
        try { return localStorage.getItem(SCALE_KEY) || "auto"; } catch (_) { return "auto"; }
    }

    let appliedScale = 1;
    let zoomLocked = false;

    // The screen at 100%, whichever way it's held. iOS reports screen sizes upright whatever
    // the orientation and Android turns them with it, so we sort them ourselves.
    function _screenAt100() {
        const w = window.screen?.width || 0, h = window.screen?.height || 0;
        const landscape = typeof window.matchMedia === "function" && window.matchMedia("(orientation: landscape)").matches;
        return { short: Math.min(w, h), ideal: landscape ? Math.max(w, h) : Math.min(w, h) };
    }

    // How wide the browser actually shows the page, at 100%, or 0 when we can't tell. It can be
    // less than the screen: Chrome on iOS keeps the page out of the notch's strips when held
    // sideways, viewport-fit=cover or not, and reports no safe area insets for them. Sized to
    // the whole screen, the page then sticks out past the edge and pans sideways. We only
    // trust the reading while the zoom it reports is the one we set: iOS reports the zoom
    // itself, Android Chrome its ratio to the page's starting zoom, and a pinch changes both.
    function _visibleAt100() {
        const vv = window.visualViewport;
        if (!vv || !(vv.width > 0) || !(vv.scale > 0)) return 0;
        if (Math.abs(vv.scale - appliedScale) > 0.01) return 0;
        return vv.width * vv.scale;
    }

    function applyScale() {
        const meta = document.querySelector('meta[name="viewport"]');
        if (!meta) return;
        const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
        const screenSize = _screenAt100();
        // Read before we change the zoom: it compares against the one in the tag now
        const visible = _visibleAt100();
        // Never wider than the screen, so a bad reading can only make the page narrower until
        // the next resize reads it again
        const ideal = visible > 0 ? Math.min(screenSize.ideal, visible) : screenSize.ideal;
        appliedScale = coarse ? scaleFor(scaleMode(), screenSize.short) : 1;
        const want = Math.max(0, ...wants.values());
        if (coarse && want > 0 && ideal > 0 && ideal / appliedScale < want) {
            const fit = Math.floor(ideal / want * 1000) / 1000;
            if (fit >= WANT_MIN_SCALE) appliedScale = fit;
        }
        const content = viewportContent(appliedScale, ideal, zoomLocked);
        if (meta.getAttribute("content") !== content) meta.setAttribute("content", content);
    }

    // Pick a size ("auto" or one of SCALE_MODES) and apply it now
    function setUiScale(mode) {
        const next = SCALE_MODES.includes(mode) ? mode : "auto";
        try { localStorage.setItem(SCALE_KEY, next); } catch (_) {}
        applyScale();
    }

    function uiScale() {
        return { mode: scaleMode(), scale: appliedScale, modes: SCALE_MODES.slice() };
    }

    /**
     * A page whose layout wants the page at least px CSS px wide (BlastGang's shop, the desktop
     * layout) says so while it's on show, null when it goes: a touch screen is then zoomed out
     * as a whole until the page is that wide, as long as that leaves it readable
     * (WANT_MIN_SCALE). A mouse is never zoomed: there the page takes the layout that fits.
     * @param {string} owner
     * @param {number | null} px
     */
    function wantWidth(owner, px) {
        const before = wants.get(owner) || null;
        const next = px > 0 ? Math.ceil(px) : null;
        if (before === next) return;
        if (next) wants.set(owner, next); else wants.delete(owner);
        applyScale();
    }

    applyScale();
    // Turning the screen changes its width at 100%, which the tag spells out
    if (typeof window.matchMedia === "function") {
        const orientation = window.matchMedia("(orientation: landscape)");
        if (typeof orientation.addEventListener === "function") orientation.addEventListener("change", applyScale);
    }
    // The browser settles what it shows only after turning, and its toolbars come and go:
    // read it again each time. Setting the same tag again does nothing, so this can't loop.
    window.addEventListener?.("resize", applyScale);
    window.visualViewport?.addEventListener?.("resize", applyScale);

    /* --- Text fields ---
       iOS zooms the page in when a finger focuses a text field whose text looks small to it,
       and leaves it zoomed after. On a touch screen the whole page is drawn shrunk, so every
       field would. From the press that goes into a field until it lets go, we cap the zoom
       at the page's own, which iOS honors for that zoom; pinch zoom works everywhere else.
       And when the on-screen keyboard covers the field, we scroll the box it sits in so it
       shows above the keyboard. Every field gets both, nothing to wire up per feature. */
    const TEXT_FIELD = 'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], '
        + 'input[type="url"], input[type="number"], input[type="password"], input[type="tel"], [contenteditable=""], [contenteditable="true"]';

    /** @param {EventTarget | null} target */
    function _isTextField(target) {
        return !!(target && /** @type {Element} */ (target).closest?.(TEXT_FIELD));
    }

    /** @param {boolean} lock */
    function _lockZoom(lock) {
        if (zoomLocked === lock) return;
        zoomLocked = lock;
        applyScale();
    }

    // WebKit only shows :active under a finger while some touchstart listener is there, so a
    // pressed button lights up the moment it's touched rather than once its action has run
    document.addEventListener?.("touchstart", () => {}, { passive: true });

    document.addEventListener?.("pointerdown", (e) => {
        if (e.pointerType !== "touch") return;
        // A press anywhere else lets go of a lock whose field never took the focus
        _lockZoom(_isTextField(e.target) || _isTextField(document.activeElement));
    }, true);
    document.addEventListener?.("focusout", () => {
        // Moving from one field straight to the next keeps it
        setTimeout(() => { if (!_isTextField(document.activeElement)) _lockZoom(false); }, 0);
    });

    // The visual viewport is the part of the page the keyboard leaves; a field under it gets
    // its scroll box moved, never the page, which our layout keeps still
    function _keepFieldInView() {
        const vv = window.visualViewport;
        const field = document.activeElement;
        if (!vv || !_isTextField(field)) return;
        const r = field.getBoundingClientRect();
        const bottom = vv.offsetTop + vv.height - 8;
        const top = vv.offsetTop + 8;
        let delta = r.bottom > bottom ? r.bottom - bottom : r.top < top ? r.top - top : 0;
        if (!delta) return;
        for (let box = field.parentElement; box && delta; box = box.parentElement) {
            const cs = getComputedStyle(box);
            if (!/(auto|scroll)/.test(cs.overflowY) || box.scrollHeight <= box.clientHeight) continue;
            const before = box.scrollTop;
            box.scrollTop = before + delta;
            delta -= box.scrollTop - before;
        }
    }
    window.visualViewport?.addEventListener?.("resize", _keepFieldInView);
    document.addEventListener?.("focusin", (e) => {
        // The keyboard may already be up, moving from field to field, so no resize comes
        if (_isTextField(e.target)) setTimeout(_keepFieldInView, 350);
    });

    // Narrow below this width (a big phone held sideways is 932px wide), or when the window
    // is as short as a phone held sideways. The height stays low enough that a desktop
    // window with devtools docked under it keeps its two panels.
    const NARROW_MAX_WIDTH = 959;
    const NARROW_MAX_HEIGHT = 430;
    const NARROW_QUERY = `(max-width: ${NARROW_MAX_WIDTH}px), (max-height: ${NARROW_MAX_HEIGHT}px)`;
    // The primary pointer decides target sizes and hover affordances. Gestures themselves
    // never read this: they look at each event's own pointerType.
    const HOVER_QUERY = "(hover: hover)";
    const COARSE_QUERY = "(pointer: coarse)";

    const mq = (query) => (typeof window.matchMedia === "function"
        ? window.matchMedia(query)
        : { matches: false, addEventListener() {}, addListener() {} });

    const narrowMq = mq(NARROW_QUERY);
    const hoverMq = mq(HOVER_QUERY);
    const coarseMq = mq(COARSE_QUERY);

    // The page's shape, for CSS only (html[data-room~="..."]): held sideways; short, as a
    // small laptop or a phone held sideways is, where fixed columns leave the rows a sliver;
    // cramped, the wide layout's two panels with little to spare
    const ROOM_QUERIES = {
        landscape: "(orientation: landscape)",
        short: "(max-height: 700px)",
        cramped: "(max-width: 1023px)",
    };
    const roomMqs = Object.fromEntries(Object.entries(ROOM_QUERIES).map(([k, q]) => [k, mq(q)]));

    // Widths a page on show needs for its wide layout, by owner (needWidth): narrower than
    // the widest of them, the whole app takes the narrow layout while it's there
    const needs = new Map();
    let needMq = null;

    const listeners = new Set();
    let state = read();

    /** @returns {{ layout: ShellLayout, hover: boolean, coarse: boolean }} */
    function read() {
        return {
            layout: narrowMq.matches || (needMq && needMq.matches) ? "narrow" : "wide",
            hover: !!hoverMq.matches,
            coarse: !!coarseMq.matches,
        };
    }

    function room() {
        const tokens = [roomMqs.landscape.matches ? "landscape" : "portrait"];
        if (roomMqs.short.matches) tokens.push("short");
        if (roomMqs.cramped.matches) tokens.push("cramped");
        return tokens.join(" ");
    }

    function mirrorRoom() {
        const root = document.documentElement;
        if (root) root.dataset.room = room();
    }

    function mirror() {
        const root = document.documentElement;
        if (!root) return;
        root.dataset.layout = state.layout;
        root.dataset.input = state.coarse ? "touch" : "mouse";
        mirrorRoom();
    }

    function update() {
        const prev = state;
        state = read();
        const layoutChanged = prev.layout !== state.layout;
        const inputChanged = prev.hover !== state.hover || prev.coarse !== state.coarse;
        if (!layoutChanged && !inputChanged) return;
        mirror();
        const change = { layout: state.layout, input: input(), layoutChanged, inputChanged };
        for (const fn of [...listeners]) {
            try { fn(change); } catch (err) { console.error("shell change listener failed", err); }
        }
    }

    // Safari before 14 only has the old addListener on a MediaQueryList
    const listen = (list, fn) => {
        if (typeof list.addEventListener === "function") list.addEventListener("change", fn);
        else if (typeof list.addListener === "function") list.addListener(fn);
    };
    for (const list of [narrowMq, hoverMq, coarseMq]) listen(list, update);
    for (const list of Object.values(roomMqs)) listen(list, mirrorRoom);

    /**
     * A page whose wide layout needs more width than the shell's own threshold (Arena's three
     * columns) says so while it's on show: below px wide it gets the narrow layout, its side
     * region a page of its own, as on any narrow screen. null when it goes.
     * @param {string} owner
     * @param {number | null} px
     */
    function needWidth(owner, px) {
        const before = needs.get(owner) || null;
        const next = px > 0 ? Math.ceil(px) : null;
        if (before === next) return;
        if (next) needs.set(owner, next); else needs.delete(owner);
        const most = Math.max(0, ...needs.values());
        if (needMq) {
            if (typeof needMq.removeEventListener === "function") needMq.removeEventListener("change", update);
            else if (typeof needMq.removeListener === "function") needMq.removeListener(update);
        }
        needMq = most > NARROW_MAX_WIDTH + 1 ? mq(`(max-width: ${most - 1}px)`) : null;
        if (needMq) listen(needMq, update);
        update();
    }

    function layout() { return state.layout; }
    function isNarrow() { return state.layout === "narrow"; }
    function input() { return { hover: state.hover, coarse: state.coarse }; }

    // The box fixed-position UI has to stay inside. Use this, never window.innerWidth, so
    // there's one place to teach about on-screen keyboards and safe areas later.
    function viewport() {
        return { width: window.innerWidth, height: window.innerHeight };
    }

    // Hear about layout or input changes. Returns the function that stops listening.
    function onChange(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
    }

    /* --- The side region (.right-panel) ---
       Wide: it sits beside the main region and is always there, so these do nothing.
       Narrow: it's a page of its own that slides in over the main region. Opening it adds
       a history entry, so the phone's own back gesture or button closes it, as it would
       any page. Features call openSide() whenever they put something there worth looking
       at, and never need to know which layout they're in. */

    const SIDE_STATE = "eftforgeSide";
    let sideOpen = false;
    // We called history.back() to drop our own entry and its popstate hasn't come yet
    let backPending = false;

    function _sidePanel() {
        return /** @type {HTMLElement | null} */ (document.querySelector(".right-panel"));
    }

    function _markSide(open) {
        sideOpen = open;
        document.body?.classList.toggle("side-open", open);
    }

    function _onSideState() {
        return !!(history.state && history.state[SIDE_STATE]);
    }

    function _pushSideState() {
        try { history.pushState({ ...(history.state || {}), [SIDE_STATE]: true }, ""); } catch (_) {}
    }

    function openSide() {
        if (state.layout !== "narrow") return;
        const panel = _sidePanel();
        if (panel && !sideOpen) panel.scrollTop = 0;
        if (sideOpen) return;
        _markSide(true);
        // The back we're waiting on would land on our entry's predecessor; we push again
        // once it has
        if (!backPending && !layerBacks && !_onSideState()) _pushSideState();
    }

    function closeSide() {
        if (!sideOpen) return;
        _markSide(false);
        if (_onSideState() && !backPending) {
            backPending = true;
            history.back();
        }
    }

    function isSideOpen() { return sideOpen; }

    window.addEventListener("popstate", () => {
        // A panel's own back (holdBack) landing; it pushes the side page's entry if it must
        if (layerBacks) return;
        if (backPending) {
            backPending = false;
            // Opened again while our own back was on its way
            if (sideOpen && !_onSideState()) _pushSideState();
            return;
        }
        // The user went back: the side page is what they're leaving
        if (sideOpen && !_onSideState()) _markSide(false);
    });

    /* --- Back closes it ---
       A panel over the page on a narrow screen (a drawer, a full screen dialog) takes a
       history entry while it's open, so the phone's back gesture closes it rather than
       leaving the page, as it does the side page. holdBack(onBack) pushes one and calls
       onBack when the user goes back over it; the function it returns drops the entry when
       the panel closes some other way. On a wide screen it does nothing. */
    const LAYER_STATE = "eftforgeLayer";
    let layerSeq = 0;
    // Panels holding back, oldest first: {id, onBack, pushed}
    const layers = [];
    // Our own history.back() calls whose popstate hasn't come yet
    let layerBacks = 0;

    function _layerOnTop() {
        return (history.state && history.state[LAYER_STATE]) || 0;
    }

    // A panel opened while one of our backs is on its way pushes once it has landed, or the
    // back would take the new entry
    function _pushLayers() {
        if (layerBacks || backPending) return;
        for (const layer of layers) {
            if (layer.pushed) continue;
            try { history.pushState({ ...(history.state || {}), [LAYER_STATE]: layer.id }, ""); } catch (_) { /* no history */ }
            layer.pushed = true;
        }
    }

    function holdBack(onBack) {
        if (state.layout !== "narrow") return () => {};
        const layer = { id: ++layerSeq, onBack, pushed: false };
        layers.push(layer);
        _pushLayers();
        return () => {
            const i = layers.indexOf(layer);
            if (i < 0) return;
            layers.splice(i, 1);
            if (layer.pushed && _layerOnTop() === layer.id) {
                layerBacks++;
                history.back();
            }
        };
    }

    window.addEventListener("popstate", () => {
        if (layerBacks) {
            layerBacks--;
            // The side page opened while our back was on its way
            if (!layerBacks && sideOpen && !backPending && !_onSideState()) _pushSideState();
            _pushLayers();
            return;
        }
        // The user went back: every panel whose entry is now ahead of us closes, newest first
        const top = _layerOnTop();
        for (let i = layers.length - 1; i >= 0; i--) {
            const layer = layers[i];
            if (!layer.pushed || layer.id <= top) continue;
            layers.splice(i, 1);
            try { layer.onBack(); } catch (err) { console.error("back handler failed", err); }
        }
        _pushLayers();
    });

    // Both regions are on screen side by side again, so nothing is "open"
    onChange(({ layoutChanged, layout: next }) => {
        if (layoutChanged && next === "wide") closeSide();
    });

    mirror();

    EFTForge.shell = {
        NARROW_QUERY,
        layout,
        isNarrow,
        input,
        viewport,
        onChange,
        openSide,
        closeSide,
        isSideOpen,
        holdBack,
        needWidth,
        wantWidth,
        uiScale,
        setUiScale,
        _scaleFor: scaleFor,
        _viewportContent: viewportContent,
    };
})();
