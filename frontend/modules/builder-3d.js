window.EFTForge = window.EFTForge || {};

// ============================================================
// 3D BUILDER
//
// The Kitbash! 3D viewer fills the build area and our own UI floats over it (build
// controls top left, the current build panel, the attachment table docked on the right,
// the view panels in builder-3d-panels.js). In the narrow layout the panels open from a tab
// bar at the bottom instead and the attachment table is the side page, as in 2D. The 2D
// workbench stays one click away and the choice is remembered.
//
// The viewer is an iframe at config.VIEWER_URL, driven only through its postMessage
// protocol (Kitbash! spec/viewer-api.md, "Embedding"). We stay the source of truth
// for the build: every pick goes through installAttachment/removeAttachment and we
// send the result with setBuild.
// ============================================================

(function () {
    const MODE_KEY   = "eftforge_builder_mode";   // "3d" | "2d"
    const PICKER_KEY = "eftforge_b3d_picker";     // "table" | "game"
    const DOCK_KEY   = "eftforge_b3d_stats_dock"; // {pos: [fx, fy], collapsed}
    const TOPLEFT_KEY = "eftforge_b3d_topleft_hidden"; // "1": the top left controls are tucked away
    const INTRO_KEY  = "eftforge_b3d_intro_done"; // "1" once the first-use intro is through
    const GAME_FILES_KEY = "eftforge_b3d_game_files"; // "1": the viewer reads textures from the player's game install
    const GAME_OFFER_KEY = "eftforge_b3d_game_files_offer"; // "1" once the game files screen was answered
    const VIEWER_SETTINGS_KEY = "eftforge_b3d_viewer_settings"; // the viewer's own settings, kept for it
    const VIEWER_SETTINGS_PREFIX = "builder3d.";
    const VIEWER_SETTINGS_MAX = 64 * 1024; // characters; far above what the viewer saves
    const READY_TIMEOUT_MS = 25000;
    const CALL_TIMEOUT_MS  = 20000;
    const PROTOCOL = 1;
    // Keys the viewer binds: its fixed ones (Kitbash! keys.js) and every input of the range's
    // key bindings (builder3dPanels.boundCodes). Letters only reach it while no part list is
    // open, so type-to-search in the attachment table keeps working.
    const VIEW_FIXED = new Set(["KeyH"]);

    const _read = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
    const _write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };

    // 3D is opt in: every model it shows comes off the CDN, so open in 2D until the user
    // picks 3D with the toggle (setMode remembers it).
    let _mode = _read(MODE_KEY, "2d") === "3d" ? "3d" : "2d";
    let _pickerStyle = _read(PICKER_KEY, "table") === "game" ? "game" : "table";
    let _failedThisSession = false;
    // The view was taken away under memory pressure (_lost): 2D for the rest of the visit, and
    // the notice still owed when the page itself was what went
    let _lostNotice = false;
    // Set while the 3D view is up and cleared whenever the page goes away on its own terms, so
    // a page that finds it set died with the view open: iOS reloads a tab whose page took too
    // much memory, and a WebGL page is the usual one. That page opens in 2D this time.
    const LIVE_KEY = "eftforge_b3d_live";
    try {
        if (sessionStorage.getItem(LIVE_KEY)) {
            sessionStorage.removeItem(LIVE_KEY);
            _failedThisSession = true;
            _lostNotice = true;
        }
    } catch { /* no session storage: no crash check */ }
    let _gameFiles = _read(GAME_FILES_KEY, "") === "1";
    let _gameFilesInfo = null;    // the viewer's last "gamefiles" event: {state, folder, disk, cdn}
    let _frameIsGame = false;     // the open frame is the one served beside our pages
    let _pendingFolder = null;    // a game folder the player picked, for the next frame's hello
    let _gameScreenDismissed = false; // "Not Now" on a game folder screen: not again this visit
    let _gameForceChoose = false; // allowing access failed: offer to choose the folder again

    // The frame and its handshake.
    let _stage = null, _frame = null, _hud = null, _origin = null, _loading = null;
    let _drawing = false;         // a build is on its way to the viewer
    let _installKey = null;       // the compact picker slot a pick is installing into, until the next sync takes it
    let _nativeLoadingKey = null; // the compact picker slot whose part list is being fetched
    let _holds = 0;              // our own loads covering the build area (holdLoading)
    let _ready = false, _readyTimer = null;
    let _nextId = 1;
    const _pending = new Map();   // id -> {resolve, reject, timer}
    let _queue = [];              // calls made before "ready"
    let _viewMode = "orbit";      // the viewer's last "mode" event
    let _resetOnOrbit = false;    // a new gun's reset waiting for the glide out of the sight picture

    // Build sync.
    let _nodeById = new Map();    // viewer part id -> our tree node
    let _syncedKey = null, _syncedGunId = null, _syncScheduled = false;
    let _notifiedMissing = "";
    const _sentNames = new Map(); // tpl -> short name the viewer has (setPartNames)
    let _pendingFlashes = [];     // [{parentNode, slotId, kind}] waiting for the build they follow // the parts the last notice named, so each set is named once

    // Part lists over the view: our attachment table (docked) or the game's dropdown.
    let _tableKey = null;         // viewer slot key the table is open for
    let _native = null;           // {key, parentNode, slot, items, byTpl}
    let _nativeSeq = 0;

    function _supported() {
        return !!EFTForge.config.VIEWER_URL;
    }

    // Crossing between layouts: the stats dock floats in one and sits in the sheet in the other.
    // A new kind of input may call for the rotate veil, or let it go.
    EFTForge.shell.onChange(({ layoutChanged, inputChanged }) => {
        if (layoutChanged && isActive()) requestAnimationFrame(_placeDock);
        if (inputChanged) _renderChromeLabels(); // the game files switch comes and goes with it
        _checkPortrait();
    });

    // --------------------------------------------------------- rotate veil

    // Under a finger the 3D view is a landscape screen's: held upright, a veil in the intro's
    // look asks for the screen to be turned sideways, with the 2D builder as the way out. The
    // viewer keeps loading behind it. A mouse never gets it, however tall its window.
    let _rotate = null;
    // A phone held upright (faded), an arrow turning it clockwise, and the same phone on its
    // side: its bottom, with the home line, ends up on the left.
    const _PHONE_SVG = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<g opacity="0.4"><rect x="1.5" y="1.5" width="7.5" height="12.5" rx="1.5" stroke="currentColor" stroke-width="1.4"/>' +
        '<line x1="4.4" y1="11.6" x2="6.1" y2="11.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></g>' +
        '<rect x="10.5" y="14.5" width="12" height="7.5" rx="1.5" stroke="currentColor" stroke-width="1.4"/>' +
        '<line x1="12.9" y1="17.4" x2="12.9" y2="19.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' +
        '<path d="M12.5 3.5A8 8 0 0 1 20.5 11.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
        '<path d="M18.6 9.5L20.5 11.4L22.4 9.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    function _portrait() {
        const v = EFTForge.shell.viewport();
        return EFTForge.shell.input().coarse && v.height > v.width;
    }

    function _checkPortrait() {
        const want = isActive() && _portrait();
        if (!want) { _rotate?.remove(); _rotate = null; return; }
        if (_rotate) return;
        _rotate = document.createElement("div");
        _rotate.id = "b3d-rotate";
        _rotate.setAttribute("role", "dialog");
        _rotate.setAttribute("aria-modal", "true");
        _rotate.setAttribute("aria-labelledby", "b3d-rotate-title");
        _rotate.innerHTML = `
            <div class="b3d-intro-body">
                <div class="b3d-intro-folder b3d-rotate-icon">${_PHONE_SVG}</div>
                <h2 id="b3d-rotate-title" class="b3d-intro-title">${_t("b3d.rotateTitle")}</h2>
                <p class="b3d-intro-text">${_t("b3d.rotateBody")}</p>
                <div class="b3d-intro-foot"><div class="b3d-intro-btns">
                    <button class="modal-btn b3d-intro-btn b3d-rotate-2d" type="button">${_t("b3d.rotate2d")}</button>
                </div></div>
            </div>`;
        _rotate.querySelector(".b3d-rotate-2d").addEventListener("click", () => setMode("2d"));
        _el("main-container").appendChild(_rotate);
    }

    // On a narrow screen the attachment table is the side page: leaving it (its back bar, the
    // back gesture) is done picking, so the slot box leaves its open state with it.
    let _sideWasOpen = false;
    new MutationObserver(() => {
        const open = document.body.classList.contains("side-open");
        if (_sideWasOpen && !open && isActive() && _tableOpen()) closePicker();
        _sideWasOpen = open;
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });

    // The game files mode needs the viewer on our own origin and a browser that lets a page
    // read a folder (Chromium's File System Access); elsewhere the switch stays hidden. Nor
    // under a finger: the game is a PC game, so a touch screen has no install to read.
    function _gameFilesAvailable() {
        return !!EFTForge.config.VIEWER_GAME_URL && typeof (/** @type {any} */ (window)).showDirectoryPicker === "function"
            && !EFTForge.shell.input().coarse;
    }

    function _viewerUrl() {
        return _gameFiles && _gameFilesAvailable() ? EFTForge.config.VIEWER_GAME_URL : EFTForge.config.VIEWER_URL;
    }

    function isActive() {
        return document.body.classList.contains("builder-3d");
    }

    function _t(key) { return EFTForge.lang.t(key); }

    // --------------------------------------------------------- frame messaging

    function _post(msg) {
        if (_frame?.contentWindow && _origin) _frame.contentWindow.postMessage({ kitbash: PROTOCOL, ...msg }, _origin);
    }

    // Call a viewer command; resolves with its result. Calls made before the viewer is
    // ready wait for it.
    function call(name, ...args) {
        if (!_frame) return Promise.reject(new Error("3D view is not open"));
        return new Promise((resolve, reject) => {
            const run = () => {
                const id = _nextId++;
                const timer = setTimeout(() => {
                    _pending.delete(id);
                    reject(new Error(`3D view: ${name} timed out`));
                }, CALL_TIMEOUT_MS);
                _pending.set(id, { resolve, reject, timer });
                _post({ call: name, args, id });
            };
            if (_ready) run(); else _queue.push(run);
        });
    }

    // Fire and forget: no answer wanted, failures only logged.
    function send(name, ...args) {
        call(name, ...args).catch(err => console.warn("[builder-3d]", err.message));
    }

    // The viewer's settings (key bindings, sensitivity, sound and so on) live in its own
    // storage, which belongs to the address it's served from. We keep a copy and hand it
    // over in hello, so they follow the user whichever address the viewer comes from.
    function _viewerSettings() {
        try {
            const kept = JSON.parse(_read(VIEWER_SETTINGS_KEY, "{}"));
            return kept && typeof kept === "object" && !Array.isArray(kept) ? kept : {};
        } catch { return {}; }
    }

    function _keepViewerSettings(changes) {
        if (!changes || typeof changes !== "object") return;
        const kept = _viewerSettings();
        for (const [k, v] of Object.entries(changes)) {
            if (!k.startsWith(VIEWER_SETTINGS_PREFIX)) continue;
            if (typeof v === "string") kept[k] = v;
            else if (v === null) delete kept[k];
        }
        const json = JSON.stringify(kept);
        if (json.length <= VIEWER_SETTINGS_MAX) _write(VIEWER_SETTINGS_KEY, json);
    }

    function _onMessage(e) {
        if (!_frame || e.source !== _frame.contentWindow || e.origin !== _origin) return;
        const m = e.data;
        if (!m || m.kitbash !== PROTOCOL) return;
        if (m.id !== undefined && _pending.has(m.id)) {
            const p = _pending.get(m.id);
            _pending.delete(m.id);
            clearTimeout(p.timer);
            if (m.error) p.reject(new Error(m.error)); else p.resolve(m.result);
            return;
        }
        // A frame that says it's loaded once it was ready started over: its page was reloaded,
        // as iOS does to one that took too much memory, and everything it held went with it
        if (m.event === "loaded") { if (_ready) _lost("frame reloaded"); else _hello(); return; }
        if (m.event === "contextlost") { _lost("webgl context lost"); return; }
        if (m.event === "settings") { _keepViewerSettings(m.data); return; }
        if (m.event === "ready") { _onReady(); return; }
        if (m.event === "error") { _fail(m.data?.message); return; }
        if (m.event === "gamefiles") {
            _gameFilesInfo = m.data || null;
            const st = _gameFilesInfo?.state;
            if (_thankOnValid && st === "on") { _thankOnValid = false; _showGameFilesThanks(); }
            else if (st === "wrongFolder" || st === "mismatch" || st === "needFolder") _thankOnValid = false;
            _keepGameFiles();
            _renderChromeLabels();
            _onGameFilesState();
            return;
        }
        if (m.event) _onEvent(m.event, m.data);
    }

    // Take control of the viewer. Its game files mode asks for the folder on our veil
    // (prompt: false), and a folder the player just picked goes along with it.
    function _hello() {
        const opts = { settings: _viewerSettings(), gameFiles: _frameIsGame };
        if (_frameIsGame) Object.assign(opts, { prompt: false, folder: _pendingFolder });
        _pendingFolder = null;
        _post({ call: "hello", id: 0, args: [opts] });
    }

    function _onReady() {
        if (_ready) return;
        _ready = true;
        clearTimeout(_readyTimer);
        _frame.classList.add("b3d-frame-ready");
        const queued = _queue;
        _queue = [];
        queued.forEach(run => run());
        send("setLanguage", EFTForge.state.lang === "zh" ? "zh" : "en");
        send("setHudStyle", _hudStyle());
        send("setPointerTracking", true);
        // app.js loads after us, so we hook the parallax here rather than at load.
        if (!_parallaxHooked && EFTForge.dotParallax) {
            _parallaxHooked = true;
            EFTForge.dotParallax.onChange(_sendParallax);
        }
        _sendBackdrop();
        onAimSettings();
        EFTForge.builder3dPanels?.onReady();
        _syncedKey = null;
        _scheduleSync();
        _onGameFilesState(); // a game folder screen that waited for the viewer
    }

    function _fail(message) {
        console.warn("[builder-3d] viewer failed:", message || "no answer");
        // The viewer beside our pages didn't come up: switch the mode off and open the usual
        // one, rather than leaving 3D altogether.
        if (_frameIsGame) {
            _gameFiles = false;
            _pendingFolder = null;
            _write(GAME_FILES_KEY, "");
            replaceToast("builder-3d", _t("b3d.gameFilesFailed"), _t("b3d.gameFilesFailedMsg"), 5000, "#e74c3c");
            _leave3d({ rerender: false });
            _enter3d();
            return;
        }
        _failedThisSession = true;
        replaceToast("builder-3d", _t("b3d.failed"), _t("b3d.failedMsg"), 5000, "#e74c3c");
        _leave3d();
        _renderModeToggle();
    }

    // The viewer's picture is gone for good (its GPU context taken back, or its page started
    // over), which iOS does under memory pressure: back to 2D for the rest of the visit with a
    // short notice. The 2D / 3D switch tries again.
    function _lost(why) {
        console.warn("[builder-3d] viewer lost:", why);
        _failedThisSession = true;
        _lostNotice = false;
        replaceToast("builder-3d", _t("b3d.lost"), _t("b3d.lostMsg"), 6000, "#e74c3c");
        _leave3d();
        _renderModeToggle();
    }

    function _markLive(on) {
        try {
            if (on) sessionStorage.setItem(LIVE_KEY, "1");
            else sessionStorage.removeItem(LIVE_KEY);
        } catch { /* no session storage */ }
    }

    // Leaving, reloading or closing the page clears the mark; a page kept for the back button
    // that comes back with the view still up sets it again
    window.addEventListener("pagehide", () => _markLive(false));
    window.addEventListener("pageshow", (e) => { if (e.persisted && isActive()) _markLive(true); });

    // --------------------------------------------------------- style and backdrop

    // Our design language for the slot overlay (Kitbash! setHudStyle).
    function _hudStyle() {
        return {
            vars: {
                font: '"Bender", Arial, sans-serif',
                slotBg: "rgba(24, 24, 24, 0.88)",
                slotEmptyBg: "rgba(14, 14, 14, 0.72)",
                slotBorder: "#333",
                // The name on a slot box, as the attachment table's icons show it (.slot-shortname).
                // The frame has no Bender Outline, so its black ring is a 1px text shadow.
                slotName: "#b6c1c7",
                slotNameSize: "11px",
                slotNameWeight: "400",
                slotNameShadow: "-1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000",
                slotNameTop: "1px",
                slotNameLeft: "2px",
                slotNameRight: "2px",
                slotNameHeight: "16px",
                slotNameLineHeight: "13px",
                slotNameMaxWidth: "none",
                slotNameWrap: "nowrap",
                slotNameBreak: "normal",
                slotNameTransform: "none",
                // The Arcadia watermark: level with our top left controls, clear of the edge tab.
                watermarkTop: "20px",
                watermarkRight: "46px",
                watermarkHeight: "50px",
                slotRadius: "0px",
                slotShadow: "none",
                slotHotShadow: "none",
                slotOpenBorder: "currentColor",
                dropdownButton: "none",
                // The compact picker's cells, a little smaller than the game's 64px.
                menuCell: "58px",
                menuNameSize: "10px",
                // Incompatible parts keep the normal cursor; a click explains (partblocked).
                menuDisabledCursor: "pointer",
                flashColor: "rgba(220, 50, 50, 0.45)",
                // Part icons shimmer while they load, as ours do (eft-img-shimmer in styles.css).
                iconLoading: "linear-gradient(90deg, #181818 25%, #242424 50%, #181818 75%)",
                // A slot whose part list is loading spins the gun cards' throbber (.gun-card-loading).
                slotLoading: "#f5c542",
                slotLoadingTrack: "rgba(245, 197, 66, 0.25)",
                // The viewer's diagnostics dock in our design language: the frosted glass of
                // .b3d-panel, .b3d-chip buttons, .b3d-mini-title headings, gold and teal accents.
                diagBg: "rgba(20, 20, 20, 0.82)",
                diagBackdrop: "blur(6px)",
                diagBorder: "#2a2a2a",
                diagRadius: "8px",
                diagShadow: "0 6px 12px -2px rgba(0, 0, 0, 0.7)",
                diagFont: '"Bender", Arial, sans-serif',
                diagDragCursor: "default", // our dragged panels keep the default cursor
                diagText: "#ccc",
                diagMuted: "#888",
                diagDim: "#777",
                diagValue: "#eee",
                diagLine: "#2a2a2a",
                diagRowLine: "#1f1f1f",
                diagFocus: "#f5c542",
                diagTitle: "#f5c542",
                diagTitleBar: "3px solid #f5c542",
                diagTitlePad: "8px",
                diagSection: "#f5c542",
                diagSectionBar: "#333",
                diagBtnBg: "#1a1a1a",
                diagBtnColor: "#ccc",
                diagBtnBorder: "#333",
                diagBtnRadius: "4px",
                diagBtnHoverBg: "#252525",
                diagBtnHoverColor: "#fff",
                diagBtnHoverBorder: "#444",
                diagBtnOnBg: "#333",
                diagBtnOnColor: "#f5c542",
                diagBtnOnBorder: "#444",
                // The history window's trigger as our .custom-select-trigger; its list is ours.
                diagSelectRadius: "999px",
                diagSelectBg: "#1a1a1a",
                diagSelectBorder: "#444",
                diagSelectColor: "#eee",
                diagSelectArrow: "#888",
                diagLive: "#888",
                diagAim: "#00c8b4",
                diagFrozen: "#f5c542",
                diagScrollbar: "#444",
                diagGrid: "#2a2a2a",
                diagChartText: "#777",
                diagZero: "#3a3a3a",
                diagChartBg: "rgba(0, 0, 0, 0.25)",
                diagOverswing: "#f5c542",
                diagSway: "#00c8b4",
                // Hover: the outline takes the slot's colour and the fill lifts, as our buttons do.
                slotHoverBorder: "currentColor",
                slotHoverBg: "rgba(37, 37, 37, 0.92)",
                slotEmptyHoverBg: "rgba(30, 30, 30, 0.82)",
                slotTransition: "border-color 0.15s ease, background-color 0.15s ease",
                labelBg: "rgba(20, 20, 20, 0.9)",
                labelColor: "#ccc",
                labelSize: "11px",
                labelRadius: "3px",
                labelBadBg: "rgba(231, 76, 60, 0.92)",
                labelBadColor: "#fff",
                circleBg: "#141414",
                lineOpacity: 0.55,
            },
            colors: { master: "#f5c542", gear: "#00c8b4", functional: "#cccccc", bad: "#e74c3c" },
        };
    }

    // "rgba(r, g, b, a)" or "rgb(r, g, b)" at alpha 0, so the blob fades out in its own colour.
    function _clearOf(color) {
        const m = color.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
        return m ? `rgba(${m[1]}, ${m[2]}, ${m[3]}, 0)` : "rgba(0, 0, 0, 0)";
    }

    // The build area's background (styles.css, .container:not(.no-gun)) as the viewer's
    // backdrop layers, so the view blends into the page.
    function _backdropSpec() {
        const root = getComputedStyle(document.documentElement);
        const blob = root.getPropertyValue("--blob-color").trim() || "rgba(245, 197, 66, 0.1)";
        const token = (name, fallback) => root.getPropertyValue(name).trim() || fallback;
        const rect = _frame.getBoundingClientRect();
        return { layers: [
            { type: "linear", angle: 160, stops: [
                [0, token("--page-bg-top", "#141414")],
                [0.5, token("--page-bg-mid", "#111111")],
                [1, token("--page-bg-bottom", "#0f0e0b")],
            ] },
            // The page's dots are fixed to the viewport: line ours up with them. The
            // parallax shift goes separately (setBackdropOffset), so the cursor never repaints.
            { type: "dots", spacing: 30, radius: 1, color: token("--page-dot-color", "rgba(255, 255, 255, 0.11)"), offset: [-rect.left, -rect.top] },
            { type: "radial", x: 0.85, y: 0.9, rx: 0.7, ry: 0.7, stops: [[0, blob], [0.7, _clearOf(blob)]] },
            { type: "radial", x: 0.5, y: 0.5, rx: 1, ry: 1, stops: [[0.2, "rgba(0, 0, 0, 0)"], [1, "rgba(0, 0, 0, 0.72)"]] },
        ] };
    }

    let _lastBackdrop = "", _lastParallax = "", _parallaxHooked = false;
    function _sendBackdrop() {
        if (!_ready) return;
        const spec = _backdropSpec();
        const key = JSON.stringify(spec);
        if (key !== _lastBackdrop) {
            _lastBackdrop = key;
            send("setBackdrop", spec);
        }
        _sendParallax();
    }

    // The page's dot parallax (app.js), snapped to whole device pixels: each change redraws
    // the whole 3D view, and the grid only moves about one pixel per few hundred pixels
    // of cursor travel, so this keeps it to a handful of redraws across the screen.
    function _sendParallax() {
        if (!_ready || !isActive() || !EFTForge.dotParallax) return;
        const dpr = window.devicePixelRatio || 1;
        const [x, y] = EFTForge.dotParallax.offset.map(v => Math.round(v * dpr) / dpr);
        const key = `${x} ${y}`;
        if (key === _lastParallax) return;
        _lastParallax = key;
        send("setBackdropOffset", x, y);
    }

    // --blob-color eases over 1s (styles.css): follow it for a little longer than that.
    let _blobFollowUntil = 0, _blobFrame = 0, _blobLastSent = 0;
    function _followBlob() {
        _blobFollowUntil = performance.now() + 1200;
        if (_blobFrame) return;
        const step = (now) => {
            if (now - _blobLastSent > 60) { _blobLastSent = now; _sendBackdrop(); }
            if (now < _blobFollowUntil) _blobFrame = requestAnimationFrame(step);
            else { _blobFrame = 0; _sendBackdrop(); }
        };
        _blobFrame = requestAnimationFrame(step);
    }

    // Only a change of the glow's colour (utils.js, inline on the root) repaints the
    // viewer's backdrop.
    let _lastBlob = document.documentElement.style.getPropertyValue("--blob-color");
    new MutationObserver(() => {
        if (!isActive()) return;
        const blob = document.documentElement.style.getPropertyValue("--blob-color");
        if (blob !== _lastBlob) { _lastBlob = blob; _followBlob(); }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

    // --------------------------------------------------------- build sync

    function _scheduleSync() {
        if (_syncScheduled) return;
        _syncScheduled = true;
        requestAnimationFrame(() => { _syncScheduled = false; _sync(); });
    }

    async function _sync() {
        if (!isActive() || !_ready || _awaitingGameFolder()) return;
        const gun = EFTForge.state.currentGun, tree = EFTForge.state.buildTree;
        if (!gun || !tree) return;
        const nodes = new Map();
        const payload = _bpWalkTreeToSptItems(gun, tree, (id, node) => nodes.set(id, node));
        if (!payload) return; // slots not loaded yet; the next render syncs
        const key = gun.id + "|" + JSON.stringify(payload.items);
        const slotKey = _installKey;
        _installKey = null;
        if (key === _syncedKey) {
            // Nothing to draw, so the viewer never ends the throbber itself.
            if (slotKey) send("setSlotLoading", null);
            _flushFlashes();
            return;
        }
        const gunChanged = _syncedGunId !== gun.id;
        // A new gun covers the view at once; a part swap only if it takes a while, and one
        // from the compact picker shows on its slot box instead.
        _drawing = true;
        if (!slotKey || gunChanged) _setLoading(true, { delayed: !gunChanged });
        _syncedKey = key;
        _syncedGunId = gun.id;
        _nodeById = nodes;
        // A new build closes the compact picker, as the game's dropdown does. Our table stays
        // open (the 2D builder keeps it too); the viewer forgets the open slot on a new build,
        // so we tell it again once drawn.
        if (_native) { _native = null; _clearHoverDeltas({ compare: false }); }
        _nativeSeq++;
        // Our short names on its slot boxes, in the user's language; only ones it lacks.
        const names = {};
        for (const node of nodes.values()) {
            const item = node === tree ? null : node.item;
            const name = item && (item.short_name || item.name);
            if (name && _sentNames.get(item.id) !== name) { names[item.id] = name; _sentNames.set(item.id, name); }
        }
        if (Object.keys(names).length) send("setPartNames", names);
        try {
            await call("setBuild", payload.items);
            if (key !== _syncedKey) return;
            _drawing = false;
            _setLoading(false);
            if (_tableKey && _tableOpen()) send("setSlotOpen", _tableKey);
            _flushFlashes();
            // The viewer reports leaving the sight picture only once its glide out ends, and a
            // reset meanwhile replaces that glide so the report never comes (our panels would
            // stay in the sight picture). Hold the reset until the glide is done.
            if (gunChanged) {
                if (_viewMode === "sight") _resetOnOrbit = true;
                else send("reset");
            }
            onStats();
            _checkModels(payload.items, key);
            _introOnBuild();
        } catch (err) {
            if (key === _syncedKey) { _drawing = false; _setLoading(false); }
            if (slotKey) send("setSlotLoading", null);
            console.warn("[builder-3d] setBuild failed:", err.message);
        }
    }

    // delayed: fade in only after half a second, so quick part swaps never flash it.
    function _setLoading(on, { delayed = false } = {}) {
        if (!_loading) return;
        // Stays up while the viewer starts, a build draws or one of our loads holds it.
        if (!on && (!_ready || _drawing || _holds > 0)) return;
        if (on && _loading.classList.contains("on")) {
            // Already up: keep its timing, unless this one should not wait.
            if (!delayed) _loading.classList.remove("delayed");
            return;
        }
        _loading.classList.toggle("delayed", !!delayed);
        _loading.classList.toggle("on", !!on);
    }

    // Our own loading over the build area (utils.js startPanelLoading on the left panel,
    // which the 3D view spans) shows as this veil rather than a second overlay on top.
    // Returns the release.
    function holdLoading() {
        if (!isActive()) return () => {};
        _holds++;
        _setLoading(true, { delayed: false });
        let released = false;
        return () => {
            if (released) return;
            released = true;
            _holds = Math.max(0, _holds - 1);
            _setLoading(false);
        };
    }

    // The viewer aims with our totals (setBuild clears them, so send after every build).
    function onStats() {
        if (!isActive() || !_ready) return;
        send("setAmmo", _ammoLoad());
        const ergo = EFTForge.state.lastTotalErgo, weight = EFTForge.state.lastTotalWeight;
        if (!Number.isFinite(ergo) || !Number.isFinite(weight)) return;
        send("setWeaponStats", { ergonomics: ergo, weight });
        onAimSettings();
    }

    // The rounds the viewer loads, as the build image does: with "Assume Full Magazine"
    // on, magazines full of the selected ammo with a round chambered, and a UBGL its
    // grenade (only while its row shows; the select keeps its last value when hidden).
    // The viewer ignores a repeat of what it already holds, and keeps it across builds.
    function _ammoLoad() {
        if (!(EFTForge.state.assumeFullMag ?? true)) return null;
        const ubglRow = document.getElementById("ubgl-ammo-row");
        const ubgl = ubglRow && ubglRow.style.display !== "none"
            ? /** @type {HTMLSelectElement | null} */ (document.getElementById("ubgl-ammo-select"))?.value : null;
        return { ammo: /** @type {HTMLSelectElement | null} */ (document.getElementById("ammo-select"))?.value || null, ubgl: ubgl || null };
    }

    // Our skill levels (the stats panel's Skills and Strength) and equipment ergo modifier drive
    // the viewer's ADS model too, so its arm stamina, overswing and recoil match the stats panel.
    function onAimSettings() {
        if (!_frame || !_ready) return;
        send("setSkills", { ...EFTForge.statsPanel?.skillLevels(), strength: EFTForge.state.currentStrengthLevel ?? 10 });
        send("setEquipmentErgonomics", EFTForge.state.currentEquipErgoModifier ?? 0);
    }

    // A notice when parts have no 3D model (they stay installed, just not drawn).
    async function _checkModels(items, key) {
        const tpls = [...new Set(items.slice(1).map(i => i._tpl))];
        if (!tpls.length) { _notifiedMissing = ""; return; }
        try {
            const withModels = new Set(await call("hasModels", tpls));
            if (key !== _syncedKey) return;
            const missing = items.slice(1).filter(i => !withModels.has(i._tpl));
            const missingKey = missing.map(i => i._tpl).sort().join(",");
            // Only a change in what is missing is news; picking other parts is not.
            if (missingKey === _notifiedMissing) return;
            _notifiedMissing = missingKey;
            if (missing.length > 0) {
                replaceToast("builder-3d-models", _t("b3d.noModel"),
                    EFTForge.lang.tFmt("b3d.noModelMsg", { n: missing.length }), 4000, "#f5a623");
            }
        } catch (err) {
            console.warn("[builder-3d] hasModels failed:", err.message);
        }
    }

    // The viewer's slot key ("<parent part id>/<game slot name>") as our tree node and slot.
    function _resolveSlot(key) {
        const cut = key.indexOf("/");
        if (cut < 0) return null;
        const parentNode = _nodeById.get(key.slice(0, cut));
        const gameSlot = key.slice(cut + 1);
        if (!parentNode) return null;
        const itemId = parentNode === EFTForge.state.buildTree ? EFTForge.state.currentGun?.id : parentNode.item?.id;
        const slots = EFTForge.state.slotCache[itemId] || [];
        const slot = slots.find(s => (s.slot_game_name || s.slot_name) === gameSlot);
        return slot ? { parentNode, slot } : null;
    }

    // --------------------------------------------------------- part lists

    function _tableOpen() {
        return !!document.getElementById("attachment-table-container")?.firstElementChild;
    }

    function closePicker() {
        if (_tableOpen()) document.getElementById("att-table-close-btn")?.click();
        if (_native) { _native = null; _clearHoverDeltas({ compare: false }); }
        _nativeSeq++;
        _nativeLoadingKey = null;
        if (_ready) send("closePartMenu");
    }

    function _onSlotClick(data) {
        if (_intro) return; // the intro's camera step lets the pointer through, not the slots
        const hit = _resolveSlot(data.key);
        if (!hit) {
            console.warn("[builder-3d] no workbench slot for", data.key);
            return;
        }
        // A second click on the open slot closes its list, as the game does.
        if ((_tableKey === data.key && _tableOpen()) || _native?.key === data.key) { closePicker(); return; }
        // Its list is still loading: the click already landed, so don't restart the load.
        if (_nativeLoadingKey === data.key) return;
        if (_pickerStyle === "game") _openNative(data.key, hit.parentNode, hit.slot);
        else _openTable(data.key, hit.parentNode, hit.slot);
    }

    function _openTable(key, parentNode, slot) {
        if (_native) closePicker();
        _tableKey = key;
        send("setSlotOpen", key);
        openSlotSelector(parentNode, slot);
    }

    // Traders sell it (at the user's trader levels) or not: flea only counts as not.
    function _nativeAvail(item) {
        return _itemAvailability(item) === "trader" ? "trader" : "none";
    }

    // Trader levels changed (price panel, optimizer): the open compact picker's badges follow.
    function onTraderLevelsChange() {
        if (!_native || !_ready) return;
        const byTpl = {};
        for (const e of _native.items) byTpl[e.item.id] = _nativeAvail(e.item);
        send("setPartAvailability", _native.key, byTpl);
    }

    async function _openNative(key, parentNode, slot) {
        if (_tableOpen()) document.getElementById("att-table-close-btn")?.click();
        const seq = ++_nativeSeq;
        // A load that needs a round trip (the allowed list, or the candidate batch a filled
        // slot nearly always needs) spins a throbber in the slot's box (the viewer's
        // setSlotLoading) so the click doesn't read as dead. A full cache hit settles before
        // the await below returns, so it opens straight away without a flicker.
        let settled = false;
        const pending = _loadSlotCandidates(parentNode, slot, { stale: () => seq !== _nativeSeq });
        pending.finally(() => { settled = true; }).catch(() => {});
        await null;
        const fetching = !settled;
        if (fetching) {
            _nativeLoadingKey = key;
            if (_ready) send("setSlotLoading", key);
        }
        let loaded;
        try {
            loaded = await pending;
        } finally {
            if (_nativeLoadingKey === key) _nativeLoadingKey = null;
        }
        if (!loaded || seq !== _nativeSeq || !isActive()) {
            // openPartMenu ends the throbber; a failed or dropped load (and no other slot
            // loading since) has to end it itself.
            if (fetching && _ready && !_nativeLoadingKey) send("setSlotLoading", null);
            return;
        }
        const installedId = parentNode.children[slot.id]?.item?.id;
        // The game lists every part but the one installed.
        const items = loaded.processedItems;
        const listed = items.filter(e => e.item.id !== installedId)
            .sort((a, b) => (a.sortName < b.sortName ? -1 : a.sortName > b.sortName ? 1 : 0));
        const candidates = listed.map(e => ({
            tpl: e.item.id,
            name: e.item.short_name || e.item.name,
            icon: e.item.icon_link || e.item.base_image_link || undefined,
            disabled: !!e.hasConflict,
            reason: e.hasConflict ? (e.conflictName || _t("toast.attachmentConflict")) : "",
            avail: _nativeAvail(e.item),
        }));
        _native = { key, parentNode, slot, items, byTpl: new Map(items.map(e => [e.item.id, e])) };
        try {
            const opened = await call("openPartMenu", key, { candidates, tooltips: false, badges: "corner" });
            if (!opened && _native?.key === key) _native = null;
        } catch (err) {
            _native = null;
            console.warn("[builder-3d] openPartMenu failed:", err.message);
        }
    }

    function _onPartHover({ key, tpl }) {
        if (!_native || _native.key !== key) return;
        const ctx = { parentNode: _native.parentNode, slot: _native.slot, items: _native.items, compare: false };
        const entry = tpl ? _native.byTpl.get(tpl) : null;
        if (entry && !entry.hasConflict) _showHoverDeltas(entry, ctx);
        else _clearHoverDeltas(ctx);
    }

    // An incompatible part in the compact picker was clicked: as in the 2D builder, a toast
    // and the conflicting slot flashing red, plus the conflicting part on the model.
    function _onPartBlocked({ key, tpl }) {
        if (!_native || _native.key !== key) return;
        const entry = _native.byTpl.get(tpl);
        if (!entry) return;
        replaceToast("attachment-conflict", _t("toast.attachmentConflict"), `${entry.item.name}\n${entry.conflictName || ""}`);
        flashConflict(entry.conflictingItemId, entry.conflictingSlotId);
    }

    // Flash what blocks a part in the 3D view: the installed item (template id) and/or our
    // slot id, as the 2D builder's flashConflictInGrid/flashConflictSlotInGrid do.
    function flashConflict(itemId, slotId) {
        if (!isActive() || !_ready) return;
        const parts = [], slots = [];
        const tree = EFTForge.state.buildTree;
        for (const [id, node] of _nodeById) {
            const nodeItemId = node === tree ? EFTForge.state.currentGun?.id : node.item?.id;
            if (itemId && nodeItemId === itemId) parts.push(id);
            if (slotId) {
                const slot = (EFTForge.state.slotCache[nodeItemId] || []).find(s => s.id === slotId);
                if (slot) slots.push(`${id}/${slot.slot_game_name || slot.slot_name}`);
            }
        }
        if (parts.length || slots.length) send("flashConflict", { parts, slots });
    }

    function _onPartPick({ key, tpl }) {
        const menu = _native;
        if (!menu || menu.key !== key) return;
        _native = null;
        _clearHoverDeltas({ items: menu.items, compare: false });
        const installed = menu.parentNode.children[menu.slot.id];
        if (!tpl) {
            if (installed) removeAttachment(menu.parentNode, menu.slot.id);
            return;
        }
        const entry = menu.byTpl.get(tpl);
        if (!entry || entry.hasConflict || installed?.item?.id === tpl) return;
        // The pick's slot box spins until the new build is drawn (the viewer ends it on its
        // build event), in place of the veil over the whole view.
        _installKey = key;
        send("setSlotLoading", key);
        Promise.resolve(installAttachment(menu.parentNode, menu.slot.id, entry.item)).catch(() => {
            if (_installKey === key) _installKey = null;
            send("setSlotLoading", null);
        });
    }

    // Our table tells the viewer when it closes (its close button, a removal, a view
    // change): the slot box leaves its open state.
    new MutationObserver(() => {
        const open = _tableOpen();
        document.body.classList.toggle("b3d-picker-open", open);
        if (!open && _tableKey) {
            _tableKey = null;
            if (_ready) send("setSlotOpen", null);
        }
    }).observe(document.getElementById("attachment-table-container"), { childList: true });

    // --------------------------------------------------------- viewer events

    function _onEvent(name, data) {
        switch (name) {
            case "pointer": {
                // The page's dot grid follows the cursor over the view as it does elsewhere.
                const f = _frame?.getBoundingClientRect();
                if (data && f) EFTForge.dotParallax?.pointer(f.left + data.x, f.top + data.y);
                return;
            }
            case "slotclick": _onSlotClick(data); break;
            case "slotrightclick": _onSlotRightClick(data); break;
            case "parthover": _onPartHover(data); break;
            case "partpick": _onPartPick(data); break;
            case "partblocked": _onPartBlocked(data); break;
            case "select": _frameSelect(data); break;
            case "tooltip": {
                // The frame's own tooltips (the diagnostics dock), drawn as ours.
                const f = _frame?.getBoundingClientRect();
                if (data && f) EFTForge.tooltip?.showAt(data.text, f.left + data.x, f.top + data.y);
                else EFTForge.tooltip?.showAt(null);
                break;
            }
            case "partmenu":
                // A menu moving to another slot reports the old one closing after the new
                // one is ours: only a close of the current menu ends it.
                if (!data.key && _native && data.closed === _native.key) {
                    _clearHoverDeltas({ items: _native.items, compare: false });
                    _native = null;
                }
                break;
            case "escape":
                if (EFTForge.builder3dPanels?.uiHidden) EFTForge.builder3dPanels.setUiHidden(false);
                else closePicker();
                break;
            case "partclick": if (_tableOpen()) closePicker(); break;
            case "mode":
                _viewMode = data;
                if (data === "sight") { closePicker(); _resetOnOrbit = false; }
                else if (_resetOnOrbit) { _resetOnOrbit = false; send("reset"); }
                break;
            default: break;
        }
        EFTForge.builder3dPanels?.onEvent(name, data);
    }

    // --------------------------------------------------------- frame dropdowns

    // A dropdown in the frame (the diagnostics dock's history window) opens our own list,
    // the custom select's (setupCustomSelect in app.js), under the trigger the frame drew;
    // the pick goes back to the frame.
    let _frameList = null; // {el, id}

    function _closeFrameSelect(tell) {
        if (!_frameList) return;
        const { el, id } = _frameList;
        _frameList = null;
        el.remove();
        if (tell) send("pickSelect", id, null);
    }

    function _frameSelect(data) {
        _closeFrameSelect(false);
        if (!data || !_frame) return;
        const f = _frame.getBoundingClientRect(), r = data.rect;
        const wrapper = document.createElement("div");
        wrapper.className = "custom-select-wrapper open b3d-frame-select";
        Object.assign(wrapper.style, {
            left: f.left + r.left + "px", top: f.top + r.top + "px",
            width: r.right - r.left + "px", height: r.bottom - r.top + "px",
        });
        const list = document.createElement("div");
        list.className = "custom-select-list";
        list.setAttribute("role", "listbox");
        data.options.forEach((opt, i) => {
            const item = document.createElement("div");
            item.className = "custom-select-option" + (opt.value === data.value ? " selected" : "");
            item.setAttribute("role", "option");
            item.style.setProperty("--i", i);
            const label = document.createElement("span");
            label.className = "marquee-text";
            label.textContent = opt.label;
            item.appendChild(label);
            item.addEventListener("click", () => {
                _closeFrameSelect(false);
                send("pickSelect", data.id, opt.value);
            });
            list.appendChild(item);
        });
        wrapper.appendChild(list);
        document.body.appendChild(wrapper);
        _frameList = { el: wrapper, id: data.id };
    }

    // A press anywhere else on our page, or Esc, closes it unpicked. Presses inside the
    // frame never reach us; the frame closes it itself and tells us (select null).
    document.addEventListener("pointerdown", (e) => {
        if (_frameList && !_frameList.el.contains(e.target)) _closeFrameSelect(true);
    }, true);
    document.addEventListener("keydown", (e) => {
        if (!_frameList || e.key !== "Escape") return;
        e.stopPropagation();
        _closeFrameSelect(true);
    }, true);

    // No browser context menu anywhere in the 3D viewer, as inside the frame itself. Only the
    // default goes: our own right-click actions (removing a part from the table) still run.
    EFTForge.interact.noMenu(document, {
        when: (target) => isActive() && !!target.closest?.("#main-container, .hidden-stats-popover, .b3d-frame-select"),
    });

    // --------------------------------------------------------- keys

    function _typing(el) {
        if (!el) return false;
        const tag = el.tagName;
        return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
    }

    function _keyBlocked(e) {
        if (!isActive() || !_ready || e.metaKey) return true;
        if (_typing(document.activeElement) || _typing(e.target)) return true;
        if (_intro || document.querySelector(".modal-overlay:not([hidden])")) return true;
        return document.getElementById("main-container")?.hasAttribute("inert");
    }

    function _forward(type, e) {
        send("key", type, { key: e.key, code: e.code, repeat: e.repeat,
            ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey });
    }

    // A key the viewer wants: a modifier (it tracks them for paired bindings), a fixed key,
    // or one some binding uses.
    function _viewerKey(e) {
        const code = EFTForge.builder3dPanels?.keyCode(e.code) ?? e.code;
        if (code === "Control" || code === "Alt" || code === "Shift") return "modifier";
        return VIEW_FIXED.has(code) || EFTForge.builder3dPanels?.boundCodes().has(code) ? "bound" : null;
    }

    // A bound key pressed with Ctrl or Alt held is only the range's when a binding pairs it with
    // that modifier; otherwise it's a browser shortcut (Ctrl+R reloads, Ctrl+C copies) and stays one.
    function _browserShortcut(e) {
        const panels = EFTForge.builder3dPanels;
        if (e.ctrlKey && !panels?.pairedWith("Control", e.code)) return true;
        return e.altKey && !panels?.pairedWith("Alt", e.code);
    }

    document.addEventListener("keydown", (e) => {
        if (_keyBlocked(e)) return;
        if (e.key === "Escape") {
            // With our UI hidden over the sight picture, Esc brings it back instead.
            if (EFTForge.builder3dPanels?.uiHidden) { EFTForge.builder3dPanels.setUiHidden(false); return; }
            if (_tableOpen() || _native) { closePicker(); return; }
            _forward("down", e);
            return;
        }
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") { _forward("down", e); return; }
        const kind = _viewerKey(e);
        if (!kind) return;
        // Alt alone opens the browser's menu bar.
        if (e.code === "AltLeft" || e.code === "AltRight") e.preventDefault();
        if (kind === "modifier") { _forward("down", e); return; }
        // With a part list open, keys go to its search as in the 2D builder.
        if (_tableOpen()) return;
        if (_browserShortcut(e)) return;
        // A bound key does nothing else here (Space scrolls, Tab moves focus, Ctrl+D bookmarks).
        e.preventDefault();
        _forward("down", e);
    });
    document.addEventListener("keyup", (e) => {
        if (!isActive() || !_ready) return;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight" || _viewerKey(e)) {
            if (e.code === "AltLeft" || e.code === "AltRight") e.preventDefault();
            _forward("up", e);
        }
    });
    window.addEventListener("blur", () => {
        if (!isActive() || !_ready) return;
        // Nothing stays held: the arrows, the modifiers and every bound key.
        const codes = new Set(["ArrowLeft", "ArrowRight", "AltLeft", "ControlLeft", "ShiftLeft",
            ...(EFTForge.builder3dPanels?.boundCodes() || [])]);
        for (const code of codes) send("key", "up", { key: code.startsWith("Arrow") ? code : "", code, repeat: false });
    });

    // --------------------------------------------------------- layout

    const _el = (id) => document.getElementById(id);
    let _topLeft = null, _topTab = null, _dock = null, _dockBody = null, _ammoRow = null, _pickerToggle = null, _gameFilesToggle = null;

    // The About button's icon (index.html, #about-btn).
    const _HANDLE_SVG = '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg">' +
        '<circle cx="9" cy="9" r="7.5" stroke="currentColor" stroke-width="1.5"/>' +
        '<line x1="9" y1="8" x2="9" y2="13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
        '<circle cx="9" cy="5.5" r="0.85" fill="currentColor"/>' +
        '</svg>';

    // The dock tab's arrows, drawn: the arrow characters turn into emoji on iOS.
    const _chevron = (d) => `<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="${d}" ` +
        'stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const _CHEVRON_RIGHT = _chevron("M3.5 1.5L7 5L3.5 8.5");
    const _CHEVRON_LEFT = _chevron("M6.5 1.5L3 5L6.5 8.5");

    // How short the build area is, for the top left controls and the stats dock: 1 from about
    // 860px tall, down to a little over half on a phone held sideways. styles.css shrinks them
    // half that much (--b3d-scale).
    const SCALE_FULL_H = 860, SCALE_MIN = 0.55;
    function _applyScale() {
        const area = _el("main-container");
        if (!area) return;
        const k = Math.max(SCALE_MIN, Math.min(1, area.clientHeight / SCALE_FULL_H));
        const v = String(Math.round(k * 100) / 100);
        if (area.style.getPropertyValue("--b3d-scale") !== v) area.style.setProperty("--b3d-scale", v);
    }

    function _buildChrome() {
        if (_topLeft) return;
        const area = _el("left-build-area");
        _topLeft = document.createElement("div");
        _topLeft.id = "b3d-topleft";
        // The full mag toggle and the ammo pickers (built inside #stats, see _moveAmmo).
        _ammoRow = document.createElement("div");
        _ammoRow.id = "b3d-ammo";
        // A tab on the cluster's right edge tucks it away, leaving only the tab to bring it back.
        _topTab = document.createElement("button");
        _topTab.className = "b3d-topleft-tab";
        _topTab.type = "button";
        _topTab.addEventListener("click", () => {
            _write(TOPLEFT_KEY, _read(TOPLEFT_KEY, "") === "1" ? "" : "1");
            _renderChromeLabels();
            _placeDock();
        });
        _topLeft.append(_ammoRow, _topTab);
        area.appendChild(_topLeft);
        // The compact picker switch joins the view buttons bottom right (_enter3d).
        _pickerToggle = document.createElement("button");
        _pickerToggle.id = "b3d-picker-toggle";
        _pickerToggle.className = "compare-toggle";
        _pickerToggle.type = "button";
        _pickerToggle.innerHTML = `<span class="b3d-picker-label"></span><span class="compare-toggle-track"><span class="compare-toggle-knob"></span></span>`;
        _pickerToggle.addEventListener("click", () => setPickerStyle(_pickerStyle === "game" ? "table" : "game"));
        _gameFilesToggle = document.createElement("button");
        _gameFilesToggle.id = "b3d-gamefiles-toggle";
        _gameFilesToggle.className = "compare-toggle";
        _gameFilesToggle.type = "button";
        _gameFilesToggle.innerHTML = `<span class="b3d-gamefiles-label"></span><span class="compare-toggle-track"><span class="compare-toggle-knob"></span></span>`;
        // On only while the viewer reads a valid game folder: turning it on starts with
        // choosing one (or allowing the one chosen before), from this click.
        _gameFilesToggle.addEventListener("click", async () => {
            if (_gameFilesOn()) { setGameFiles(false); return; }
            let state = _gameFilesInfo?.state;
            // Turned off earlier this visit: the viewer may still have a folder that works.
            if (_frameIsGame && !_gameFiles && _ready) {
                _gameFiles = true;
                state = (await call("setGameFiles", true).catch(() => null))?.state;
                if (state !== "needFolder" && state !== "needPermission") return; // on, or its screen shows
            }
            const allow = _frameIsGame && _gameFiles && state === "needPermission" && !_gameForceChoose;
            _gameGo(allow ? "needPermission" : "needFolder", null);
        });

        _dock = document.createElement("div");
        _dock.id = "b3d-stats-dock";
        // The handle (the About button's icon) shows while collapsed, so the tab has
        // something bigger to drag it by.
        _dock.innerHTML = `<div class="b3d-dock-body"></div><div class="b3d-dock-handle" aria-hidden="true">${_HANDLE_SVG}</div><button class="b3d-dock-tab" type="button"></button>`;
        _dockBody = _dock.querySelector(".b3d-dock-body");
        _dockBody.addEventListener("scroll", () => EFTForge.statsPanel?.followHiddenStatsBtn(), { passive: true });
        area.appendChild(_dock);
        new ResizeObserver(() => _placeDock()).observe(_dock);
        _initDockDrag();
    }

    function _renderChromeLabels() {
        const btn = _pickerToggle;
        if (btn) {
            btn.classList.toggle("active", _pickerStyle === "game");
            btn.querySelector(".b3d-picker-label").textContent = _t("b3d.pickerStyle");
            btn.dataset.tooltip = _t("b3d.pickerStyleTip");
        }
        const gf = _gameFilesToggle;
        if (gf) {
            gf.hidden = !_gameFilesAvailable();
            gf.classList.toggle("active", _gameFilesOn());
            gf.querySelector(".b3d-gamefiles-label").textContent = _t("b3d.gameFiles");
            gf.dataset.tooltip = _gameFilesTip();
        }
        if (_topLeft) {
            const hidden = _read(TOPLEFT_KEY, "") === "1";
            _topLeft.classList.toggle("collapsed", hidden);
            _topTab.innerHTML = hidden ? _CHEVRON_RIGHT : _CHEVRON_LEFT;
            _topTab.setAttribute("aria-label", _t(hidden ? "b3d.showControls" : "b3d.hideControls"));
            _topTab.dataset.tooltip = _t(hidden ? "b3d.showControls" : "b3d.hideControls");
        }
        if (_dock) {
            const s = _dockState();
            _dock.classList.toggle("collapsed", !!s.collapsed);
            const tab = _dock.querySelector(".b3d-dock-tab");
            tab.innerHTML = s.collapsed ? _CHEVRON_RIGHT : _CHEVRON_LEFT;
            tab.setAttribute("aria-label", _t(s.collapsed ? "b3d.expand" : "b3d.collapse"));
        }
    }

    // The 2D/3D switch, at the end of the build/price row.
    function _renderModeToggle() {
        const row = _el("view-toggle");
        if (!row) return;
        let group = _el("b3d-mode-toggle");
        if (!_supported()) { group?.remove(); return; }
        if (!group) {
            group = document.createElement("div");
            group.id = "b3d-mode-toggle";
            group.innerHTML = `<button class="toggle-btn" data-mode="2d" type="button">2D</button><button class="toggle-btn" data-mode="3d" type="button">3D</button>`;
            group.querySelectorAll("button").forEach(b => b.addEventListener("click", () => setMode(b.dataset.mode)));
            row.appendChild(group);
        }
        group.setAttribute("aria-label", _t("b3d.modeTip"));
        const shown = isActive() ? "3d" : "2d";
        group.querySelectorAll("button").forEach(b => {
            b.classList.toggle("active", b.dataset.mode === shown);
            b.disabled = b.dataset.mode === "3d" && EFTForge.state.publishMode;
        });
    }

    // Stats dock: draggable, collapsible to its side tab, remembered (position as a
    // fraction of the build area) and put back by a double-click.
    function _dockState() {
        try { return JSON.parse(_read(DOCK_KEY, "{}")) || {}; } catch { return {}; }
    }
    function _saveDock(s) { _write(DOCK_KEY, JSON.stringify(s)); }

    const DOCK_MARGIN = 8; // the panel keeps this far inside the build area

    // Keep the whole panel inside the build area at its full height; only a panel taller
    // than the area itself scrolls.
    function _placeDock() {
        if (!_dock || !isActive()) return;
        _applyScale();
        if (EFTForge.shell.isNarrow()) {
            _dock.style.left = _dock.style.top = _dockBody.style.maxHeight = "";
            EFTForge.statsPanel?.followHiddenStatsBtn();
            return;
        }
        const area = _el("main-container");
        const W = area.clientWidth, H = area.clientHeight;
        // The body is zoomed (styles.css), so its max-height is in its own, smaller pixels.
        const zoom = parseFloat(getComputedStyle(_dockBody).zoom) || 1;
        _dockBody.style.maxHeight = (H - 2 * DOCK_MARGIN) / zoom + "px";
        const s = _dockState();
        let x, y;
        if (s.pos) {
            x = s.pos[0] * W; y = s.pos[1] * H;
        } else {
            // On screen pixels: the controls are zoomed, so their offsets are in their own.
            const r = _topLeft?.getBoundingClientRect(), a = area.getBoundingClientRect();
            x = 16; y = (r && r.height ? r.bottom - a.top : 120) + 12;
        }
        const w = _dock.offsetWidth, h = _dock.offsetHeight;
        x = Math.max(DOCK_MARGIN, Math.min(W - w - DOCK_MARGIN, x));
        y = Math.max(DOCK_MARGIN, Math.min(H - h - DOCK_MARGIN, y));
        _dock.style.left = x + "px";
        _dock.style.top = y + "px";
        // The advanced stats popover hangs off a button in here; take it along.
        EFTForge.statsPanel?.followHiddenStatsBtn();
    }

    // Anything the user clicks to use rather than to move the panel.
    const _DOCK_CONTROLS = "input, select, textarea, button, a, label, [contenteditable], [role=button], [role=listbox], [role=option], [onclick]";

    function _isControl(target) {
        if (!(target instanceof Element)) return false;
        if (target.closest(_DOCK_CONTROLS)) return true;
        // Custom widgets (the ammo pickers and the like) show a pointer.
        return getComputedStyle(target).cursor === "pointer";
    }

    // The whole panel drags, except its controls; a press on the side tab that never
    // moves toggles the panel.
    function _initDockDrag() {
        const tab = _dock.querySelector(".b3d-dock-tab");
        let drag = null;
        _dock.addEventListener("pointerdown", (e) => {
            if (e.button !== 0 || EFTForge.shell.isNarrow()) return;
            const onTab = tab.contains(e.target);
            if (!onTab && _isControl(e.target)) return;
            // A finger scrolls the body and drags the dock by its tab or edges.
            if (e.pointerType === "touch" && _dock.querySelector(".b3d-dock-body")?.contains(/** @type {Node} */ (e.target))) return;
            drag = { x: e.clientX, y: e.clientY, left: _dock.offsetLeft, top: _dock.offsetTop, moved: false, onTab, id: e.pointerId };
        });
        document.addEventListener("pointermove", (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
            if (!drag.moved) {
                if (Math.hypot(dx, dy) < 4) return; // still a click
                drag.moved = true;
                _dock.setPointerCapture(e.pointerId);
                _dock.classList.add("moving");
                window.getSelection()?.removeAllRanges();
            }
            const area = _el("main-container");
            const s = _dockState();
            s.pos = [(drag.left + dx) / area.clientWidth, (drag.top + dy) / area.clientHeight];
            _saveDock(s);
            _placeDock();
        });
        const end = (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            if (_dock.hasPointerCapture(e.pointerId)) _dock.releasePointerCapture(e.pointerId);
            _dock.classList.remove("moving");
            if (drag.moved) {
                // Remember where the panel stopped, not where the pointer went past an edge.
                const area = _el("main-container");
                const st = _dockState();
                st.pos = [_dock.offsetLeft / area.clientWidth, _dock.offsetTop / area.clientHeight];
                _saveDock(st);
                // Swallow the click the drag ends with, so it doesn't count as a click
                // outside the popovers (the advanced stats) and close them.
                const swallow = (ev) => ev.stopPropagation();
                window.addEventListener("click", swallow, { capture: true, once: true });
                setTimeout(() => window.removeEventListener("click", swallow, true), 0);
            }
            if (!drag.moved && drag.onTab && e.type === "pointerup") {
                const s = _dockState();
                s.collapsed = !s.collapsed;
                _saveDock(s);
                _renderChromeLabels();
                _placeDock();
            }
            drag = null;
        };
        document.addEventListener("pointerup", end);
        document.addEventListener("pointercancel", end);
        EFTForge.interact.onDoubleTap(_dock, (e) => {
            if (EFTForge.shell.isNarrow() || _isControl(e.target) || tab.contains(/** @type {Node} */ (e.target))) return;
            // A finger taps through the body's rows, and only the tab and edges move the dock
            if (e.pointerType === "touch" && _dock.querySelector(".b3d-dock-body")?.contains(/** @type {Node} */ (e.target))) return;
            const s = _dockState();
            delete s.pos;
            _saveDock(s);
            _placeDock();
        });
    }

    // Move our own panels between the 2D layout and the floating 3D one.
    // The ammo rows (.mag-controls) live at the top of #stats, which builds them once per
    // gun; over the 3D view they sit top left with the other controls. They must go back
    // before #stats is cleared, or the next gun builds a second set with the same ids.
    function _moveAmmo(threeD) {
        const stats = _el("stats");
        if (threeD) {
            for (const row of stats.querySelectorAll(":scope > .mag-controls")) _ammoRow.appendChild(row);
        } else if (_ammoRow) {
            stats.prepend(..._ammoRow.querySelectorAll(":scope > .mag-controls"));
        }
    }

    new MutationObserver(() => { if (isActive()) _moveAmmo(true); })
        .observe(document.getElementById("stats"), { childList: true });

    function _arrange(threeD) {
        const area = _el("left-build-area");
        const controls = _el("build-controls"), toggle = _el("view-toggle");
        const stats = _el("stats"), slots = _el("slots"), price = _el("price-overview");
        if (threeD) {
            _topLeft.prepend(controls, toggle);
            _dockBody.append(stats, price);
            _moveAmmo(true);
        } else {
            _moveAmmo(false);
            area.insertBefore(controls, area.firstChild);
            area.insertBefore(toggle, controls.nextSibling);
            area.insertBefore(stats, slots);
            area.insertBefore(price, slots.nextSibling);
        }
    }

    // --------------------------------------------------------- first-use intro

    // Shown over the whole 3D view until the user clicks through it once: a welcome screen
    // with both wordmarks, a short tour on the user's own gun (the camera, a filled slot and
    // the compact picker, the Current Build panel, the sight button), then the in-game
    // performance warning. The viewer starts and draws the build behind the welcome screen
    // with the loading veil hidden (styles.css, body.b3d-intro), so the gun is usually
    // waiting by the time the tour needs it. Leaving the view mid-way keeps the step for
    // this session and shows the intro again next time.
    const TOUR = ["welcome", "camera", "slots", "panels", "sight", "warn"];
    // The game files screen comes before the warning for a new user, while the browser and
    // our site can do it; a user through the tour gets it alone, once, and again whenever
    // the viewer waits on the game folder (_gameScreenDue).
    const GAME_WAITING = new Set(["needFolder", "needPermission", "wrongFolder", "mismatch"]);
    let _steps = TOUR;
    let _introResumeAt = null;    // the step to come back to after the view starts again mid-tour
    const TOUR_STEPS = new Set(["camera", "slots", "panels", "sight"]);
    // The slot the tour points at, best first (game slot names, prefixes of numbered ones).
    const INTRO_SLOT_PREF = ["mod_scope", "mod_muzzle", "mod_handguard", "mod_stock", "mod_pistol_grip",
        "mod_magazine", "mod_sight_rear", "mod_mount", "mod_barrel"];
    let _intro = null, _introStep = 0, _introSeq = 0, _introResizeTimer = 0;
    let _introInert = [];         // what _lockPage made inert, to give back

    // While the intro is up nothing else on the page responds: every element beside the
    // intro's branch, the viewer's own buttons included, goes inert. The frame stays live for
    // the camera step, and toasts stay clickable.
    function _lockPage(on) {
        if (!on) {
            _introInert.forEach(el => el.removeAttribute("inert"));
            _introInert = [];
            return;
        }
        const keep = new Set([_stage, document.getElementById("toast-container")]);
        const lock = (el) => {
            if (!el || el.hasAttribute("inert")) return;
            el.setAttribute("inert", "");
            _introInert.push(el);
        };
        for (let node = _intro; node && node !== document.body; node = node.parentElement) {
            for (const sib of node.parentElement.children) {
                if (sib !== node && !keep.has(sib) && sib.tagName !== "SCRIPT" && sib.tagName !== "STYLE") lock(sib);
            }
        }
        lock(_hud);
    }

    // Keys stop here before any of the app's shortcuts (undo, type-to-search, Esc) see them;
    // Enter, Space and Tab still work the intro's own buttons.
    window.addEventListener("keydown", (e) => { if (_intro) e.stopPropagation(); }, true);

    // The image generation disclaimer's warning triangle (build-preview.js history).
    const _WARN_SVG = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true">' +
        '<path d="M10 2L18 17H2L10 2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' +
        '<line x1="10" y1="7.5" x2="10" y2="12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' +
        '<circle cx="10" cy="14.5" r="1.2" fill="currentColor"/></svg>';

    function _introDone() { return _read(INTRO_KEY, "") === "1"; }

    function _mountIntro(container) {
        if (_intro) return;
        if (!_introDone()) _steps = _tourSteps();
        else if (_gameScreenDue()) { _steps = ["gamefiles"]; _introStep = 0; }
        else return;
        if (_introResumeAt) {
            if (_steps.includes(_introResumeAt)) _introStep = _steps.indexOf(_introResumeAt);
            _introResumeAt = null;
        }
        _intro = document.createElement("div");
        _intro.id = "b3d-intro";
        _intro.setAttribute("role", "dialog");
        _intro.setAttribute("aria-modal", "true");
        _intro.setAttribute("aria-labelledby", "b3d-intro-title");
        // The tour outranks everything: news open now steps aside until it ends.
        EFTForge.news?.yieldToTour();
        container.appendChild(_intro);
        document.body.classList.add("b3d-intro");
        _lockPage(true);
        _renderIntro();
    }

    function _unmountIntro() {
        const was = !!_intro;
        _introSeq++;
        clearTimeout(_introResizeTimer);
        _lockPage(false);
        _intro?.remove();
        _intro = null;
        document.body.classList.remove("b3d-intro");
        // News that came in during the tour waited for this.
        if (was) EFTForge.news?.onTourEnd();
    }

    function _goIntro(step) {
        _introStep = Math.max(0, Math.min(_steps.length - 1, step));
        _renderIntro();
    }

    function _finishIntro() {
        if (_steps.includes("welcome")) _write(INTRO_KEY, "1");
        if (_ready && _viewMode === "sight") send("exitSight");
        _unmountIntro();
        _onGameFilesState(); // a game folder screen the tour held back
    }

    // A tour step follows the build (a tab or gun switch); every step with a hole in it
    // follows the window size.
    function _introOnBuild() {
        if (_intro && TOUR_STEPS.has(_steps[_introStep])) _renderIntro();
    }
    function _introOnResize() {
        if (!_intro || _steps[_introStep] === "welcome") return;
        clearTimeout(_introResizeTimer);
        _introResizeTimer = setTimeout(_renderIntro, 150);
    }

    function _introDotsHtml() {
        return `<span class="b3d-intro-dots" aria-hidden="true">${_steps.map((_, i) =>
            `<i class="${i === _introStep ? "on" : ""}"></i>`).join("")}</span>`;
    }

    function _introFootHtml({ prev = true, skip = false } = {}) {
        const last = _introStep === _steps.length - 1;
        return `
            <div class="b3d-intro-foot">
                ${_introDotsHtml()}
                <div class="b3d-intro-btns">
                    ${skip ? `<button class="b3d-intro-skip" type="button">${_t("b3d.introSkip")}</button>` : ""}
                    ${prev ? `<button class="modal-btn b3d-intro-btn b3d-intro-prev" type="button">${_t("b3d.introPrev")}</button>` : ""}
                    <button class="modal-btn primary b3d-intro-btn b3d-intro-next" type="button">${_t(last ? "b3d.introContinue" : "b3d.introNext")}</button>
                </div>
            </div>`;
    }

    function _bindIntro() {
        _intro.querySelector(".b3d-intro-prev")?.addEventListener("click", () => _goIntro(_introStep - 1));
        // Skipping the tour still stops at the game files screen, else at the warning; with
        // neither (a touch screen), it ends the intro.
        _intro.querySelector(".b3d-intro-skip")?.addEventListener("click", () => {
            const stop = _steps.includes("gamefiles") ? "gamefiles" : "warn";
            if (_steps.includes(stop)) _goIntro(_steps.indexOf(stop)); else _finishIntro();
        });
        const next = _intro.querySelector(".b3d-intro-next");
        next.addEventListener("click", () => {
            if (_introStep === _steps.length - 1) _finishIntro(); else _goIntro(_introStep + 1);
        });
        // Enter or Space moves on, without a stray key reaching the viewer.
        next.focus({ preventScroll: true });
    }

    function _renderIntro() {
        if (!_intro) return;
        const seq = ++_introSeq;
        const step = _steps[_introStep];
        // The tour never looks through the sights (the sight step only points at its button),
        // so a sight picture opened from inside the frame glides back out.
        if (_ready && _viewMode === "sight") send("exitSight");
        if (TOUR_STEPS.has(step)) { _renderTourStep(step, seq); return; }
        if (step === "gamefiles") { _renderGameFilesStep(seq); return; }
        const warn = step === "warn";
        const art = warn
            ? `<div class="b3d-intro-warn">${_WARN_SVG}</div>`
            : `<div class="b3d-intro-marks">
                   <img class="b3d-intro-mark-eftforge" src="./assets/images/title.svg" alt="EFTForge" draggable="false" />
                   <span class="b3d-intro-divider" aria-hidden="true"></span>
                   <img class="b3d-intro-mark-kitbash" src="./assets/images/kitbash-wordmark-arcadia.png" alt="Kitbash! Arcadia" draggable="false" />
               </div>`;
        const key = warn ? "b3d.introWarn" : "b3d.introWelcome";
        _intro.className = warn ? "b3d-intro-warning" : "";
        _intro.innerHTML = `
            <div class="b3d-intro-body">
                ${art}
                <h2 id="b3d-intro-title" class="b3d-intro-title">${_t(key + "Title")}</h2>
                <p class="b3d-intro-text">${_t(key + "Body")}</p>
                ${warn ? `<p class="b3d-intro-text b3d-intro-note">${_t("b3d.introWarnToggle")}</p>` : ""}
                ${_introFootHtml({ prev: warn, skip: !warn })}
            </div>`;
        _bindIntro();
        if (warn) _lockOn(() => _el("b3d-mode-toggle"), seq);
    }

    // The last screen locks onto the 2D/3D switch at the top left, so the way back to the
    // legacy 2D builder is never a mystery; the game files screen onto its switch. If a sight
    // picture was opened from inside the frame, the controls stay hidden until the glide back
    // ends, so the lock-on waits for that.
    async function _lockOn(target, seq) {
        const live = () => seq === _introSeq && !!_intro;
        if (_viewMode === "sight" && !await _introWait(() => _viewMode === "orbit", 3000, live) && !live()) return;
        const toggle = _introRect(target(), 6, 6);
        if (!toggle) return;
        _intro.classList.add("b3d-intro-holed");
        _intro.insertAdjacentHTML("afterbegin", _introVeilSvg(0.9, [toggle]));
        // The row the switch sits in can still shift as the viewer comes up (a control showing,
        // a label changing), so keep the hole on the switch while the screen shows. Move the
        // rects in place: drawing the veil again would restart the lock-on.
        const svg = _intro.querySelector(".b3d-intro-veil");
        const rects = svg ? [...svg.querySelectorAll('mask rect[fill="#000"], .b3d-intro-ring, .b3d-intro-lockon')] : [];
        let last = toggle;
        const follow = () => {
            if (!live() || !svg?.isConnected) return;
            const r = _introRect(target(), 6, 6);
            if (r && (r.left !== last.left || r.top !== last.top || r.right !== last.right || r.bottom !== last.bottom)) {
                last = r;
                for (const el of rects) {
                    el.setAttribute("x", String(Math.round(r.left)));
                    el.setAttribute("y", String(Math.round(r.top)));
                    el.setAttribute("width", String(Math.round(r.right - r.left)));
                    el.setAttribute("height", String(Math.round(r.bottom - r.top)));
                }
            }
            requestAnimationFrame(follow);
        };
        requestAnimationFrame(follow);
    }

    // --------------------------------------------------------- game files screen

    // A folder in the intro's look (the warning's triangle has the same stroke).
    const _FOLDER_SVG = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true">' +
        '<path d="M2 5.5C2 4.7 2.7 4 3.5 4H8L9.8 6H16.5C17.3 6 18 6.7 18 7.5V15C18 15.8 17.3 16.5 16.5 16.5H3.5C2.7 16.5 2 15.8 2 15V5.5Z" ' +
        'stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' +
        '<path d="M7 11.5L9.2 13.5L13.2 9.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    function _tourSteps() {
        // The warning is about playing the game alongside us, which a touch screen never does.
        const steps = EFTForge.shell.input().coarse ? TOUR.filter(s => s !== "warn") : TOUR.slice();
        if (!_gameFilesAvailable() || _gameFiles || _read(GAME_OFFER_KEY, "") === "1") return steps;
        const at = steps.indexOf("warn");
        steps.splice(at < 0 ? steps.length : at, 0, "gamefiles");
        return steps;
    }

    // What the screen asks: "offer" (the mode is off), or what the viewer waits on.
    function _gameVariant() {
        const state = _frameIsGame && _gameFiles ? _gameFilesInfo?.state : null;
        if (!GAME_WAITING.has(state)) return "offer";
        return state === "needPermission" && _gameForceChoose ? "needFolder" : state;
    }

    function _gameScreenDue() {
        if (!_gameFilesAvailable() || EFTForge.state.publishMode) return false;
        if (!_gameFiles) return _read(GAME_OFFER_KEY, "") !== "1";
        // Only once the viewer answers calls: allowing access must reach it while the click
        // still counts.
        return _frameIsGame && _ready && !_gameScreenDismissed && GAME_WAITING.has(_gameFilesInfo?.state);
    }

    // While the game folder screen waits on the player (allow access, choose a folder), the
    // build isn't sent: the viewer can't read the folder yet, so it would fetch every model
    // whole from the CDN behind the screen. A tour mid-way needs the gun, so it isn't held.
    function _awaitingGameFolder() {
        if (!_frameIsGame || !_gameFiles || _gameScreenDismissed || !GAME_WAITING.has(_gameFilesInfo?.state)) return false;
        if (!_gameFilesAvailable() || EFTForge.state.publishMode) return false;
        return !_intro || _steps[_introStep] === "gamefiles";
    }

    // The viewer's game files mode changed state: show, update or close the screen.
    function _onGameFilesState() {
        _scheduleSync(); // a build held for the player's answer goes now, if that was it
        if (_intro) {
            if (_steps[_introStep] !== "gamefiles") return;
            if (_steps.length === 1 && !_gameScreenDue()) _finishIntro(); else _renderIntro();
            return;
        }
        if (isActive() && _gameScreenDue()) _mountIntro(_el("main-container"));
    }

    function _renderGameFilesStep(seq) {
        const v = _gameVariant();
        const tour = _steps.length > 1;
        const key = { offer: "b3d.gfOffer", needFolder: "b3d.gfNeedFolder", needPermission: "b3d.gfNeedPermission",
            wrongFolder: "b3d.gfWrongFolder", mismatch: "b3d.gfMismatch" }[v];
        const folder = escapeHtml(String(_gameFilesInfo?.folder || ""));
        // A folder that isn't the game's (or holds another game's files) is an error, drawn as
        // the warning screen is: red, the warning triangle, nothing pointed at.
        const error = v === "wrongFolder" || v === "mismatch";
        const go = error ? "b3d.gfChooseAgain" : v === "needPermission" ? "b3d.gfAllow" : "b3d.gfChoose";
        _intro.className = error ? "b3d-intro-gamefiles b3d-intro-warning" : "b3d-intro-gamefiles";
        _intro.innerHTML = `
            <div class="b3d-intro-body">
                ${error ? `<div class="b3d-intro-warn">${_WARN_SVG}</div>` : `<div class="b3d-intro-folder">${_FOLDER_SVG}</div>`}
                <h2 id="b3d-intro-title" class="b3d-intro-title">${_t(key + "Title")}</h2>
                <p class="b3d-intro-text">${EFTForge.lang.tFmt(key + "Body", { folder })}</p>
                ${v === "offer" ? `<p class="b3d-intro-text b3d-intro-hosting">${_t("b3d.gfOfferHosting")}</p>` : ""}
                ${error ? "" : `<p class="b3d-intro-text b3d-intro-note">${_t("b3d.gfNote")}</p>`}
                <div class="b3d-intro-foot">
                    ${tour ? _introDotsHtml() : ""}
                    <div class="b3d-intro-btns">
                        ${tour ? `<button class="modal-btn b3d-intro-btn b3d-intro-prev" type="button">${_t("b3d.introPrev")}</button>` : ""}
                        <button class="b3d-intro-skip b3d-intro-later" type="button">${_t(error ? "b3d.gfCancel" : "b3d.gfLater")}</button>
                        <button class="modal-btn primary b3d-intro-btn b3d-intro-go" type="button">${_t(go)}</button>
                    </div>
                </div>
            </div>`;
        _intro.querySelector(".b3d-intro-prev")?.addEventListener("click", () => _goIntro(_introStep - 1));
        _intro.querySelector(".b3d-intro-later").addEventListener("click", _gameLater);
        const goBtn = /** @type {HTMLButtonElement} */ (_intro.querySelector(".b3d-intro-go"));
        goBtn.addEventListener("click", () => _gameGo(v, goBtn));
        goBtn.focus({ preventScroll: true });
        if (!error) _lockOn(() => _gameFilesToggle, seq);
    }

    // The mode is remembered for the next visit only while it works: on with a valid folder,
    // off as soon as the folder picked turns out wrong (or there is none). A folder only
    // waiting for this visit's leave keeps it on.
    function _keepGameFiles() {
        if (!_frameIsGame || !_gameFiles) return;
        const state = _gameFilesInfo?.state;
        if (state === "on") _write(GAME_FILES_KEY, "1");
        else if (state === "wrongFolder" || state === "mismatch" || state === "needFolder") _write(GAME_FILES_KEY, "");
    }

    // Whether the viewer is reading a valid game folder right now (what the switch shows).
    function _gameFilesOn() {
        return _gameFiles && _frameIsGame && _gameFilesInfo?.state === "on";
    }

    function _gameLater() {
        const v = _gameVariant();
        if (v === "offer") _write(GAME_OFFER_KEY, "1"); else _gameScreenDismissed = true;
        if (_steps.length > 1) _goIntro(_introStep + 1); else _finishIntro();
        _scheduleSync(); // the build held for this answer
        // Without a valid folder the mode stays off: back to the usual viewer. A folder only
        // waiting for this visit's leave stays chosen.
        if (v === "needFolder" || v === "wrongFolder" || v === "mismatch") setGameFiles(false);
    }

    function _gameScreenDone() {
        if (!_intro || _steps[_introStep] !== "gamefiles") return;
        if (_steps.length > 1) _goIntro(_introStep + 1); else _finishIntro();
    }

    // The browser only opens its folder picker from a click in a page, so we open it here
    // and hand the folder to the viewer (served beside our pages for this mode), which checks
    // it and reads it. Nothing in our page reads the folder.
    // A folder the player just picked that turns out to be the game's gets a thank you, floating
    // up from the Game Files switch and fading like the tab strip's middle-click hint.
    let _thankOnValid = false;
    const THANKS_LIFETIME_MS = 4200;
    function _showGameFilesThanks() {
        const el = document.createElement("div");
        el.className = "b3d-gamefiles-thanks";
        el.innerHTML = `<img class="b3d-gamefiles-thanks-pfp" src="./news/images/devProfilePic.jpg" alt="">`
            + `<span class="b3d-gamefiles-thanks-heart">❤️</span>`
            + `<span class="b3d-gamefiles-thanks-text">${escapeHtml(_t("b3d.gfThanks"))}</span>`;
        const r = _gameFilesToggle?.isConnected ? _gameFilesToggle.getBoundingClientRect() : null;
        const visible = r && r.width > 0;
        const view = EFTForge.shell.viewport();
        el.style.left = (visible ? r.left + r.width / 2 : view.width - 110) + "px";
        el.style.top = (visible ? r.top - 8 : view.height - 60) + "px";
        document.body.appendChild(el);
        setTimeout(() => el.remove(), THANKS_LIFETIME_MS);
    }

    async function _gameGo(variant, btn) {
        const busy = (on) => { if (btn) btn.disabled = on; };
        if (variant === "needPermission") {
            busy(true);
            const info = await call("allowGameFolder").catch(() => null);
            if (info?.state === "on") { _gameScreenDone(); return; }
            // The browser said no (or never asked): choosing the folder again always works.
            _gameForceChoose = true;
            _renderIntro();
            return;
        }
        let handle;
        try {
            handle = await (/** @type {any} */ (window)).showDirectoryPicker({ id: "kitbash-game", mode: "read" });
        } catch (e) {
            if (e?.name !== "AbortError") console.warn("[builder-3d] folder picker:", e);
            return;
        }
        _write(GAME_OFFER_KEY, "1");
        _thankOnValid = true; // thanked once the viewer finds the game's files in it
        _gameForceChoose = false;
        _gameScreenDismissed = false; // a folder chosen just now gets its answer, wrong or not
        if (_frameIsGame) {
            // Already the viewer beside our pages: hand it the folder, no restart.
            _gameFiles = true;
            busy(true);
            // A wrong folder comes back as a gamefiles event, which shows or redraws the screen.
            const info = await call("useGameFolder", handle).catch(() => null);
            if (info?.state === "on") _gameScreenDone(); else busy(false);
            return;
        }
        // From the CDN's viewer: start the one beside our pages with this folder. Mid-tour,
        // the tour picks up after this screen.
        _pendingFolder = handle;
        if (_intro && _steps.length > 1) _introResumeAt = _steps[_introStep + 1] || null;
        else _unmountIntro();
        setGameFiles(true);
    }

    // Resolves true once cond() holds, false when the step moved on or time ran out.
    function _introWait(cond, ms, live) {
        const end = performance.now() + ms;
        return new Promise(resolve => {
            const tick = () => {
                if (!live()) resolve(false);
                else if (cond()) resolve(true);
                else if (performance.now() > end) resolve(false);
                else setTimeout(tick, 100);
            };
            tick();
        });
    }

    // An element's box in the intro's pixels (the intro and the frame both fill the build area).
    function _introRect(el, pad = 0, radius = 0) {
        if (!el || !el.offsetParent) return null;
        const o = _intro.getBoundingClientRect(), r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { left: r.left - o.left - pad, top: r.top - o.top - pad, right: r.right - o.left + pad, bottom: r.bottom - o.top + pad, radius };
    }

    function _overlaps(a, b) {
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    }

    // A filled slot whose box is on screen, preferring one none of our panels cover.
    async function _introPickSlot(live) {
        const slots = await call("slots").catch(() => []);
        if (!live()) return null;
        const rank = (s) => {
            const name = s.key.slice(s.key.indexOf("/") + 1);
            const i = INTRO_SLOT_PREF.findIndex(p => name.startsWith(p));
            return i < 0 ? INTRO_SLOT_PREF.length : i;
        };
        const filled = (slots || []).filter(s => s.child?.shown && _resolveSlot(s.key)).sort((a, b) => rank(a) - rank(b));
        const W = _intro.clientWidth, H = _intro.clientHeight, M = 8;
        const covers = [_dock, _topLeft, _hud?.querySelector(".b3d-viewbtns"), EFTForge.builder3dPanels?.sheetTabs,
            ...(_hud?.querySelectorAll(".b3d-panel") || [])]
            .map(el => _introRect(el)).filter(Boolean);
        let fallback = null;
        for (const s of filled.slice(0, 12)) {
            const r = await call("slotRect", s.key).catch(() => null);
            if (!live()) return null;
            if (!r || r.left < M || r.top < M || r.right > W - M || r.bottom > H - M) continue;
            if (!covers.some(c => _overlaps(r, c))) return { slot: s, rect: r };
            fallback ??= { slot: s, rect: r };
        }
        return fallback;
    }

    // The slot box once it holds still (a new gun's reset glides the camera for a moment).
    async function _introSteadyRect(key, first, live) {
        let last = first;
        for (let i = 0; i < 15; i++) {
            await new Promise(res => setTimeout(res, 100));
            const r = await call("slotRect", key).catch(() => null);
            if (!live()) return null;
            if (!r) return last;
            if (Math.abs(r.left - last.left) < 1 && Math.abs(r.top - last.top) < 1) return r;
            last = r;
        }
        return last;
    }

    function _introKeysHtml(rows) {
        return `<div class="b3d-intro-keys">${rows.map(([keys, action]) =>
            `<span class="b3d-intro-key">${_t(keys)}</span><span class="b3d-intro-action">${_t(action)}</span>`).join("")}</div>`;
    }

    async function _renderTourStep(step, seq) {
        const live = () => seq === _introSeq && !!_intro;
        const esc = (s) => escapeHtml(String(s ?? ""));
        // Until the gun is drawn: the jumping Kitbash! wordmark over the veil (after half a
        // second, so a gun that is nearly there never flashes it).
        if (!_ready || _drawing) {
            _intro.className = "";
            _intro.innerHTML = `<div class="kb-working">${_bpWorkingLogoHtml()}</div>`;
            if (!await _introWait(() => _ready && !_drawing, READY_TIMEOUT_MS, live)) return;
        }
        closePicker();
        if (!await _introWait(() => _viewMode === "orbit", 3000, live) && !live()) return;

        const gun = EFTForge.state.currentGun;
        const holes = [];
        // Gestures for a finger, keys and buttons where there's a mouse.
        const touch = !EFTForge.shell.input().hover;
        let veil = 0.35, anchor = null, sides = [], body = "";
        if (step === "camera") {
            body = `<p class="b3d-intro-card-text">${EFTForge.lang.tFmt(touch ? "b3d.introCameraBodyTouch" : "b3d.introCameraBody", { gun: esc(gun?.name || gun?.short_name) })}</p>` +
                _introKeysHtml(touch ? [
                    ["b3d.introTouchDrag", "b3d.introRotate"],
                    ["b3d.introTouchPan", "b3d.introPan"],
                    ["b3d.introTouchPinch", "b3d.introZoom"],
                    ["b3d.introTouchDouble", "b3d.introReset"],
                ] : [
                    ["b3d.introKeyDrag", "b3d.introRotate"],
                    ["b3d.introKeyPan", "b3d.introPan"],
                    ["b3d.introKeyWheel", "b3d.introZoom"],
                    ["b3d.introKeyDouble", "b3d.introReset"],
                ]);
        } else if (step === "slots") {
            veil = 0.72;
            const pick = await _introPickSlot(live);
            if (!live()) return;
            let text = _t("b3d.introSlotsBodyAny");
            if (pick) {
                const r = await _introSteadyRect(pick.slot.key, pick.rect, live);
                if (!live()) return;
                anchor = { left: r.left - 4, top: r.top - 4, right: r.right + 4, bottom: r.bottom + 4, radius: 0 };
                holes.push(anchor);
                sides = ["below", "above", "right", "left"];
                const part = partName(pick.slot.child.id, { full: true });
                if (part) text = EFTForge.lang.tFmt("b3d.introSlotsBody", { part: esc(part) });
            }
            const toggle = _introRect(_pickerToggle, 6, 6);
            if (toggle) holes.push(toggle);
            body = `<p class="b3d-intro-card-text">${text}</p>` +
                _introKeysHtml(touch
                    ? [["b3d.introTouchTap", "b3d.introPick"], ["b3d.introTouchHold", "b3d.introRemove"]]
                    : [["b3d.introKeyLeft", "b3d.introPick"], ["b3d.introKeyRight", "b3d.introRemove"]]) +
                `<p class="b3d-intro-card-note">${_t("b3d.introSlotsPicker")}</p>`;
        } else if (step === "panels") {
            // On a narrow screen the panel opens from the sheet's tab bar: point at that.
            const narrow = EFTForge.shell.isNarrow();
            veil = 0.72;
            anchor = narrow ? _introRect(EFTForge.builder3dPanels?.sheetTabs, 0, 0) : _introRect(_dock, 6, 10);
            if (anchor) holes.push(anchor);
            sides = narrow ? ["above"] : ["right", "below", "left", "above"];
            body = `<p class="b3d-intro-card-text">${_t("b3d.introPanelsBody")}</p>` +
                `<p class="b3d-intro-card-note">${_t(narrow ? "b3d.introPanelsSheet" : "b3d.introPanelsMove")}</p>`;
        } else if (step === "sight") {
            // Point at the sight button rather than opening the sight picture, which would
            // load the range and its models just for the tour.
            veil = 0.72;
            anchor = _introRect(_hud?.querySelector('.b3d-viewbtns [data-act="sight"]'), 6, 6);
            if (anchor) holes.push(anchor);
            sides = ["left", "below", "above", "right"];
            body = `<p class="b3d-intro-card-text">${_t(touch ? "b3d.introSightBodyTouch" : "b3d.introSightBody")}</p>`;
        }

        // The camera step lets the pointer through, so the user can try the controls right away.
        _intro.className = step === "camera" ? "b3d-intro-tour b3d-intro-live" : "b3d-intro-tour";
        _intro.innerHTML = _introVeilSvg(veil, holes) + `
            <div class="b3d-intro-card">
                <div id="b3d-intro-title" class="b3d-intro-card-title">${_t(`b3d.intro${step[0].toUpperCase()}${step.slice(1)}Title`)}</div>
                ${body}
                ${_introFootHtml({ skip: true })}
            </div>`;
        _placeIntroCard(_intro.querySelector(".b3d-intro-card"), anchor, sides);
        _bindIntro();
    }

    // The veil with a see-through hole over each thing the step points at. Each hole locks on
    // as the optimizer's first solved point does (optimizer-explore-point-lockon): a ring
    // closing in from well outside it and fading. Its outline then fades in with a gold
    // gradient sweeping round it, breathing in and out while the step shows.
    const LOCKON_REACH = 90; // how far outside the hole the lock-on ring starts, in px

    function _introVeilSvg(alpha, holes) {
        const rect = (h, attrs) => `<rect x="${Math.round(h.left)}" y="${Math.round(h.top)}" width="${Math.round(h.right - h.left)}" ` +
            `height="${Math.round(h.bottom - h.top)}" rx="${h.radius || 0}" ${attrs}/>`;
        const lockon = (h) => {
            const w = Math.max(1, h.right - h.left), ht = Math.max(1, h.bottom - h.top);
            const sx = ((w + 2 * LOCKON_REACH) / w).toFixed(3), sy = ((ht + 2 * LOCKON_REACH) / ht).toFixed(3);
            return rect(h, `class="b3d-intro-lockon" style="--sx:${sx};--sy:${sy}"`);
        };
        return `<svg class="b3d-intro-veil" aria-hidden="true">
            <defs>
                <mask id="b3d-intro-mask"><rect width="100%" height="100%" fill="#fff"/>${holes.map(h => rect(h, 'fill="#000"')).join("")}</mask>
                <linearGradient id="b3d-intro-grad" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0" stop-color="#f5c542"/><stop offset="0.5" stop-color="#fff1bf"/><stop offset="1" stop-color="#f5c542"/>
                    <animateTransform attributeName="gradientTransform" type="rotate" from="0 0.5 0.5" to="360 0.5 0.5" dur="3s" repeatCount="indefinite"/>
                </linearGradient>
            </defs>
            <rect width="100%" height="100%" fill="rgba(8, 8, 8, ${alpha})" mask="url(#b3d-intro-mask)"/>
            ${holes.map(h => rect(h, 'class="b3d-intro-ring" stroke="url(#b3d-intro-grad)"') + lockon(h)).join("")}
        </svg>`;
    }

    // Beside the anchor on the first side it fits, else bottom centre; always inside the view.
    function _placeIntroCard(card, anchor, sides) {
        const W = _intro.clientWidth, H = _intro.clientHeight, w = card.offsetWidth, h = card.offsetHeight;
        const GAP = 16, M = 12;
        let x = (W - w) / 2, y = H - h - 40;
        if (anchor) {
            const cx = (anchor.left + anchor.right) / 2 - w / 2, cy = (anchor.top + anchor.bottom) / 2 - h / 2;
            const at = {
                right: [anchor.right + GAP, cy, anchor.right + GAP + w <= W - M],
                left:  [anchor.left - GAP - w, cy, anchor.left - GAP - w >= M],
                below: [cx, anchor.bottom + GAP, anchor.bottom + GAP + h <= H - M],
                above: [cx, anchor.top - GAP - h, anchor.top - GAP - h >= M],
            };
            const side = sides.find(s => at[s][2]);
            if (side) [x, y] = at[side];
        }
        card.style.left = Math.round(Math.max(M, Math.min(W - w - M, x))) + "px";
        card.style.top = Math.round(Math.max(M, Math.min(H - h - M, y))) + "px";
    }

    // The switch's tooltip: what the mode does, then how it's doing in this frame.
    function _gameFilesTip() {
        const tip = _t("b3d.gameFilesTip");
        const info = _frameIsGame && _gameFiles ? _gameFilesInfo : null;
        if (!info) return tip;
        const status = info.state === "on"
            ? _t("b3d.gameFilesOn")
                .replace("{folder}", info.folder || "")
                .replace("{disk}", String(info.disk || 0))
                .replace("{cdn}", String(info.cdn || 0))
            : info.state === "needFolder" || info.state === "needPermission" || info.state === "wrongFolder"
            ? _t("b3d.gameFilesWaiting")
            : "";
        return status ? `${tip}\n\n${status}` : tip;
    }

    function _enter3d() {
        if (isActive()) return;
        _buildChrome();
        // As wide as the same controls are in the 2D left panel (its width less 20px of
        // padding and 20px of right margin), so switching modes leaves them in place.
        const width2d = parseFloat(/** @type {HTMLElement | null} */ (document.querySelector(".left-panel"))?.style.width) || 660;
        _topLeft.style.setProperty("--b3d-topleft-w", Math.max(300, width2d - 40) + "px");
        document.body.classList.add("builder-3d");
        // A table left open in 2D belongs to a slot the 3D view has no open box for: close it,
        // as leaving 3D does.
        if (_tableOpen()) document.getElementById("att-table-close-btn")?.click();
        document.body.classList.remove("b3d-picker-open");
        _arrange(true);
        const container = _el("main-container");
        _stage = document.createElement("div");
        _stage.id = "b3d-stage";
        _frame = document.createElement("iframe");
        _frame.id = "b3d-frame";
        // The weapon's draw makes its sound as the range opens, from a click on our page
        // rather than in the frame: the frame may only play sound with autoplay passed on.
        _frame.allow = "autoplay";
        const url = _viewerUrl();
        _frameIsGame = url === EFTForge.config.VIEWER_GAME_URL;
        _gameFilesInfo = null;
        _gameForceChoose = false;
        _frame.src = url;
        _origin = new URL(url, location.href).origin;
        _hud = document.createElement("div");
        _hud.id = "b3d-hud";
        // The jumping Kitbash! wordmark over a dark veil while the viewer starts or draws.
        _loading = document.createElement("div");
        _loading.id = "b3d-loading";
        _loading.innerHTML = _bpWorkingLogoHtml();
        _stage.append(_frame, _loading);
        // The panels float in the build area, with the stats dock: one stack, so whichever
        // of them was pressed last can go on top (builder-3d-panels.js), the top left controls
        // under the dock and every pressed panel.
        _el("left-build-area").prepend(_hud);
        _drawing = true; // the first build
        _holds = 0;
        _setLoading(true, { delayed: false });
        container.prepend(_stage);
        _ready = false;
        _viewMode = "orbit";
        _resetOnOrbit = false;
        _syncedKey = null;
        _syncedGunId = null;
        _notifiedMissing = "";
        _sentNames.clear();
        _lastBackdrop = "";
        _lastParallax = "";
        clearTimeout(_readyTimer);
        _readyTimer = setTimeout(() => { if (!_ready) _fail("timed out"); }, READY_TIMEOUT_MS);
        _markLive(true);
        EFTForge.builder3dPanels?.mount(_hud, { call, send, dock: _dock });
        _hud.querySelector(".b3d-viewbtns")?.prepend(_pickerToggle);
        _hud.querySelector(".b3d-viewbtns")?.prepend(_gameFilesToggle);
        _renderChromeLabels();
        _applyScale();
        // After the controls are in place: its screens point at them.
        _mountIntro(container);
        _checkPortrait();
        requestAnimationFrame(_placeDock);
    }

    // rerender: draw the 2D workbench again (not while leaving the build altogether).
    function _leave3d({ rerender = true } = {}) {
        if (!isActive()) return;
        _markLive(false);
        closePicker();
        EFTForge.tooltip?.showAt(null); // one of the frame's, which it can no longer hide
        _closeFrameSelect(false);
        clearTimeout(_readyTimer);
        for (const p of _pending.values()) { clearTimeout(p.timer); p.reject(new Error("3D view closed")); }
        _pending.clear();
        _queue = [];
        EFTForge.builder3dPanels?.unmount();
        _unmountIntro();
        _hud?.remove();
        if (_dock) _dock.style.zIndex = "";
        _stage?.remove();
        _stage = _frame = _hud = _loading = null;
        _frameIsGame = false;
        _gameFilesInfo = null;
        _ready = false;
        _nodeById = new Map();
        _pendingFlashes = [];
        _tableKey = null;
        _native = null;
        _arrange(false);
        _el("main-container")?.style.removeProperty("--b3d-scale");
        document.body.classList.remove("builder-3d", "b3d-picker-open");
        _checkPortrait();
        // The 2D panel widths skipped window resizes while hidden: let them check the size now.
        window.dispatchEvent(new Event("resize"));
        // The 2D workbench needs a fresh render of its slots.
        if (rerender && EFTForge.state.currentGun) renderFullTree(true);
    }

    // --------------------------------------------------------- public

    function setMode(mode) {
        if (EFTForge.state.publishMode) return;
        const next = mode === "2d" ? "2d" : "3d";
        _mode = next;
        _write(MODE_KEY, next);
        if (next === "3d") {
            _failedThisSession = false;
            _lostNotice = false;
        }
        if (EFTForge.state.currentGun) {
            if (next === "3d" && _supported()) _enter3d(); else _leave3d();
        }
        _renderModeToggle();
    }

    function setPickerStyle(style) {
        _pickerStyle = style === "game" ? "game" : "table";
        _write(PICKER_KEY, _pickerStyle);
        closePicker();
        _renderChromeLabels();
    }

    // The game files mode loads the viewer from another address, so an open view starts
    // again from there (the viewer then asks for the game folder itself: only a click in
    // its own page may open the folder picker).
    function setGameFiles(on) {
        _gameFiles = !!on;
        // Kept as on only once the viewer reads a valid folder (_keepGameFiles), so a reload
        // in the middle of choosing one never comes back on.
        if (!_gameFiles) {
            _write(GAME_FILES_KEY, "");
            // Off needs no restart: without game files the viewer beside our pages loads whole
            // models from the CDN as the usual one does. The next visit starts on the usual one.
            if (_frameIsGame) send("setGameFiles", false);
        } else if (isActive() && _viewerUrl() !== _frame?.getAttribute("src")) {
            _leave3d({ rerender: false });
            _enter3d();
        }
        _renderChromeLabels();
    }

    // selectGun: the build area is up.
    function onGunOpen() {
        if (!EFTForge.state.publishMode && _supported() && _mode === "3d" && !_failedThisSession) _enter3d();
        else _leave3d();
        // The page went down with the 3D view open: say why this build opened in 2D
        if (_lostNotice && _mode === "3d" && !EFTForge.state.publishMode) {
            _lostNotice = false;
            replaceToast("builder-3d", _t("b3d.lost"), _t("b3d.lostMsg"), 6000, "#e74c3c");
        }
        _renderModeToggle();
        _renderChromeLabels();
        _scheduleSync();
    }

    function onPublishModeChange({ restoreView = true } = {}) {
        // Keep the saved view preference while we show the 2D confirmation panel.
        if (EFTForge.state.publishMode) _leave3d();
        else if (restoreView && EFTForge.state.currentGun) onGunOpen();
        _renderModeToggle();
    }

    // returnToGunSelection: close the view and free its WebGL context.
    function onBuildLeave() {
        _leave3d({ rerender: false });
    }

    // The 2D builder's flashSlot (tree.js) after an install or removal: the same slot's box
    // sweeps green or red in the 3D view, once the build it follows is drawn. "reveal" is
    // the faint white sweep on the child slots an install opens up.
    function flashSlot(parentNode, slotId, kind) {
        if (!isActive()) return;
        _pendingFlashes.push({ parentNode, slotId, kind: kind === "remove" || kind === "reveal" ? kind : "install" });
        _scheduleSync();
    }

    function _flushFlashes() {
        const flashes = _pendingFlashes;
        _pendingFlashes = [];
        if (!_ready) return;
        for (const { parentNode, slotId, kind } of flashes) {
            const key = _slotKeyOf(parentNode, slotId);
            if (key) send("flashSlot", key, kind);
        }
    }

    // Our tree node and slot id as the viewer's slot key, or null.
    function _slotKeyOf(parentNode, slotId) {
        let partId = null;
        for (const [id, node] of _nodeById) if (node === parentNode) { partId = id; break; }
        if (!partId) return null;
        const itemId = parentNode === EFTForge.state.buildTree ? EFTForge.state.currentGun?.id : parentNode.item?.id;
        const slot = (EFTForge.state.slotCache[itemId] || []).find(s => s.id === slotId);
        return slot ? `${partId}/${slot.slot_game_name || slot.slot_name}` : null;
    }

    // Right-clicking a slot box empties it, as right-clicking a workbench slot does in 2D.
    function _onSlotRightClick(data) {
        if (_intro) return;
        const hit = _resolveSlot(data.key);
        if (!hit) return;
        if (EFTForge.state.publishMode) { _showPublishLockedToast(); return; }
        if (hit.parentNode.children[hit.slot.id]) removeAttachment(hit.parentNode, hit.slot.id);
    }

    // Our short name for a viewer part id (the panels show sights by name), or null; the
    // tour asks for the full one.
    function partName(partId, { full = false } = {}) {
        const node = _nodeById.get(partId);
        if (!node || node === EFTForge.state.buildTree) return null;
        const item = node.item;
        return (full ? item?.name || item?.short_name : item?.short_name || item?.name) || null;
    }

    window.addEventListener("message", _onMessage);
    window.addEventListener("resize", () => { if (isActive()) { _placeDock(); _sendBackdrop(); _introOnResize(); _checkPortrait(); } });

    // Every build change renders the workbench (attachment-grid.js, build-preview.js
    // chain on renderFullTree); we chain on top and sync the view from there.
    (function () {
        const prev = window.renderFullTree;
        window.renderFullTree = function (preserveScroll) {
            const result = prev(preserveScroll);
            Promise.resolve(result).then(() => { if (isActive()) _scheduleSync(); }).catch(() => {});
            return result;
        };
    })();

    // Back to the orbit view from the sight picture (a build tab switch always lands there);
    // the viewer ignores it outside the sight picture.
    function leaveSight() {
        if (isActive()) send("exitSight");
    }

    EFTForge.builder3d = {
        isActive, setMode, setPickerStyle, setGameFiles, onGunOpen, onBuildLeave, onStats, onAimSettings, onTraderLevelsChange, closePicker,
        leaveSight, onPublishModeChange,
        flashConflict, flashSlot, partName, holdLoading,
        call, send,
        get mode() { return _mode; },
        get pickerStyle() { return _pickerStyle; },
        get gameFiles() { return _gameFiles; },
        get introActive() { return !!_intro; },
    };
})();
