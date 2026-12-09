window.EFTForge = window.EFTForge || {};

// Building blocks for input that works the same under a mouse and a finger. A feature
// says what the user means (a secondary action on this row, a panel floating by this
// button), and we map it to whatever they have: right click or long press, an anchored
// popover or a bottom sheet. Gestures look at each event's own pointerType, never at the
// device, so a touchscreen laptop gets both.
(function initInteract() {
    // Long enough not to fire on a slow tap, short enough to beat iOS's text selection
    const LONG_PRESS_MS = 450;
    // A finger that drifts further than this is scrolling, not pressing
    const MOVE_TOLERANCE_PX = 10;
    // Android fires its own contextmenu after a long press; one arriving this soon after a
    // touch began is that echo, and our timer has already handled the press
    const TOUCH_ECHO_MS = 1500;
    // A press shows it's going to remove something only once it has lasted this long, so a
    // tap or the start of a scroll never flashes red
    const REMOVE_TINT_AFTER_MS = 120;
    // A contextmenu this soon after a mouse press (a right click, a Mac's Ctrl click, a pen's
    // barrel button) came from that press, not from the keyboard
    const CLICK_ECHO_MS = 1000;
    // A finger has to rest this long on something the page scrolls through before moving it
    // drags it, so a swipe across a list stays a scroll
    const DRAG_HOLD_MS = 250;

    const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

    function _resolve(root, target, selector) {
        if (!selector) return root;
        const hit = target && typeof target.closest === "function" ? target.closest(selector) : null;
        if (!hit) return null;
        return root === hit || (typeof root.contains === "function" && root.contains(hit)) ? hit : null;
    }

    function _center(el) {
        if (!el || typeof el.getBoundingClientRect !== "function") return { x: 0, y: 0 };
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }

    // The secondary action on an element: right click with a mouse, the context menu key,
    // or a long press with a finger or pen. With selector, one listener on root serves every
    // matching descendant, rows rebuilt later included. handler gets { target, origin, x, y,
    // source }: target the matched element, origin what was actually pressed inside it,
    // source "mouse" (any pointer's right click, a pen's barrel button included), "keyboard"
    // (placed at the target's center) or "touch".
    // removes(target, origin), when the action takes something away: the element that goes,
    // or null when there's nothing to take right now. A long press tints it red while the
    // finger holds (.ix-removing), so letting go in time is a visible way out. Asked when the
    // press starts, so an emptied slot never tints.
    // Returns the function that unhooks it.
    function onSecondary(root, handler, { selector = null, delay = LONG_PRESS_MS, removes = null } = {}) {
        const abort = new AbortController();
        const opts = { signal: abort.signal };
        let timer = null;
        let press = null;
        let swallowClick = false;
        let lastTouchDown = -Infinity;
        let lastClickDown = -Infinity;
        let tintTimer = null;
        let tinted = null;

        if (root.classList) root.classList.add("ix-secondary");

        function untint() {
            if (tintTimer) clearTimeout(tintTimer);
            tintTimer = null;
            if (!tinted) return;
            tinted.classList.remove("ix-removing");
            tinted.style?.removeProperty("--ix-press-ms");
            tinted = null;
        }

        function cancel() {
            if (timer) clearTimeout(timer);
            timer = null;
            press = null;
            untint();
        }

        root.addEventListener("pointerdown", (e) => {
            swallowClick = false;
            if (e.pointerType === "mouse" || e.button === 2) {
                lastClickDown = now();
                return;
            }
            lastTouchDown = now();
            cancel();
            if (e.isPrimary === false) return;
            const target = _resolve(root, e.target, selector);
            if (!target) return;
            press = { target, origin: e.target, x: e.clientX, y: e.clientY };
            const doomed = removes ? removes(target, e.target) : null;
            if (doomed && delay > REMOVE_TINT_AFTER_MS) {
                tintTimer = setTimeout(() => {
                    tintTimer = null;
                    tinted = doomed;
                    doomed.style?.setProperty("--ix-press-ms", (delay - REMOVE_TINT_AFTER_MS) + "ms");
                    doomed.classList.add("ix-removing");
                }, REMOVE_TINT_AFTER_MS);
            }
            timer = setTimeout(() => {
                const p = press;
                timer = null;
                press = null;
                untint();
                if (!p) return;
                swallowClick = true;
                // A short buzz where the device has one, as a native long press gives
                try { if (typeof navigator !== "undefined") navigator.vibrate?.(12); } catch (_) {}
                handler({ target: p.target, origin: p.origin, x: p.x, y: p.y, source: "touch" });
            }, delay);
        }, opts);

        root.addEventListener("pointermove", (e) => {
            if (!press) return;
            if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOVE_TOLERANCE_PX) cancel();
        }, opts);
        root.addEventListener("pointerup", cancel, opts);
        root.addEventListener("pointercancel", cancel, opts);

        // The press already did its job; the tap that ends it must not also act as a click
        root.addEventListener("click", (e) => {
            if (!swallowClick) return;
            swallowClick = false;
            e.preventDefault();
            e.stopPropagation();
        }, { capture: true, signal: abort.signal });

        root.addEventListener("contextmenu", (e) => {
            const target = _resolve(root, e.target, selector);
            if (!target) return;
            e.preventDefault();
            const t = now();
            if (lastTouchDown > lastClickDown && t - lastTouchDown < TOUCH_ECHO_MS) return;
            const fromMouse = t - lastClickDown < CLICK_ECHO_MS;
            const at = fromMouse ? { x: e.clientX, y: e.clientY } : _center(target);
            handler({ target, origin: e.target, x: at.x, y: at.y, source: fromMouse ? "mouse" : "keyboard" });
        }, opts);

        return () => {
            cancel();
            abort.abort();
            if (root.classList) root.classList.remove("ix-secondary");
        };
    }

    // A long press with a finger or pen and nothing else, for what only a finger needs a
    // gesture for (the tooltip's stand-in for hover); a mouse never fires it, and neither does
    // the context menu key. skip(target, origin), asked when the press starts, leaves a press
    // to someone else. As with onSecondary, the press swallows the click that ends it, and a
    // contextmenu the browser sends for it (Android sends one during a long press, sometimes
    // before our timer) is blocked, firing the press then if it hasn't fired yet. capture
    // listens in the capture phase, so a root like the document sees every press. Returns
    // the function that unhooks it.
    function onLongPress(root, handler, { selector = null, delay = LONG_PRESS_MS, skip = null, capture = false } = {}) {
        const abort = new AbortController();
        const opts = { signal: abort.signal, capture };
        let timer = null;
        let press = null;
        let swallowClick = false;
        let firedAt = -Infinity;

        function cancel() {
            if (timer) clearTimeout(timer);
            timer = null;
            press = null;
        }

        function fire() {
            const p = press;
            cancel();
            if (!p) return;
            swallowClick = true;
            firedAt = now();
            handler({ target: p.target, origin: p.origin, x: p.x, y: p.y, source: "touch" });
        }

        root.addEventListener("pointerdown", (e) => {
            swallowClick = false;
            cancel();
            if (e.pointerType === "mouse" || e.button === 2 || e.isPrimary === false) return;
            const target = _resolve(root, e.target, selector);
            if (!target || (skip && skip(target, e.target))) return;
            press = { target, origin: e.target, x: e.clientX, y: e.clientY };
            timer = setTimeout(fire, delay);
        }, opts);

        root.addEventListener("pointermove", (e) => {
            if (!press) return;
            if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOVE_TOLERANCE_PX) cancel();
        }, opts);
        root.addEventListener("pointerup", cancel, opts);
        root.addEventListener("pointercancel", cancel, opts);

        root.addEventListener("click", (e) => {
            if (!swallowClick) return;
            swallowClick = false;
            e.preventDefault();
            e.stopPropagation();
        }, { capture: true, signal: abort.signal });

        root.addEventListener("contextmenu", (e) => {
            if (press) {
                e.preventDefault();
                fire();
            } else if (now() - firedAt < TOUCH_ECHO_MS) {
                e.preventDefault();
            }
        }, opts);

        return () => {
            cancel();
            abort.abort();
        };
    }

    // Where a floating box of size goes next to anchor inside viewport. anchor is a rect
    // ({ left, top, right, bottom }) or a point ({ x, y }). side is the preferred side,
    // align the box's alignment along it. We try side, then its opposite, then whichever has
    // more room, and finally keep the box inside the viewport's margin. Pure, so the
    // tooltip, menus and popovers can all share it and tests can check it.
    /**
     * @param {FloatAnchor} anchor
     * @param {{ width: number, height: number }} size
     * @param {{ width: number, height: number }} viewport
     * @param {FloatOptions} [options]
     * @returns {{ left: number, top: number, side: FloatSide }}
     */
    function placeFloating(anchor, size, viewport, { side = "bottom", align = "start", gap = 6, margin = 8 } = {}) {
        const a = "left" in anchor
            ? anchor
            : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
        /** @type {Record<FloatSide, FloatSide>} */
        const opposite = { top: "bottom", bottom: "top", left: "right", right: "left" };
        const vertical = (s) => s === "top" || s === "bottom";
        const room = {
            top: a.top - gap - margin,
            bottom: viewport.height - a.bottom - gap - margin,
            left: a.left - gap - margin,
            right: viewport.width - a.right - gap - margin,
        };
        const need = (s) => (vertical(s) ? size.height : size.width);

        /** @type {FloatSide} */
        let chosen = side;
        if (room[chosen] < need(chosen)) {
            const other = opposite[side];
            if (room[other] >= need(other)) chosen = other;
            else if (room[other] > room[side]) chosen = other;
        }

        let left, top;
        if (vertical(chosen)) {
            top = chosen === "bottom" ? a.bottom + gap : a.top - gap - size.height;
            left = align === "end" ? a.right - size.width
                : align === "center" ? (a.left + a.right) / 2 - size.width / 2
                : a.left;
        } else {
            left = chosen === "right" ? a.right + gap : a.left - gap - size.width;
            top = align === "end" ? a.bottom - size.height
                : align === "center" ? (a.top + a.bottom) / 2 - size.height / 2
                : a.top;
        }

        // A box bigger than the viewport keeps its top left corner in view
        left = Math.max(margin, Math.min(left, viewport.width - size.width - margin));
        top = Math.max(margin, Math.min(top, viewport.height - size.height - margin));
        return { left, top, side: chosen };
    }

    // Measure el and move it next to anchor (an element, a rect or a point) with
    // placeFloating. el must already be position: fixed and laid out.
    /**
     * @param {HTMLElement} el
     * @param {Element | FloatAnchor} anchor
     * @param {FloatOptions} [options]
     */
    function place(el, anchor, options) {
        const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : anchor;
        const size = { width: el.offsetWidth, height: el.offsetHeight };
        const spot = placeFloating(rect, size, EFTForge.shell.viewport(), options);
        el.style.left = spot.left + "px";
        el.style.top = spot.top + "px";
        return spot;
    }

    // How a floating panel should show right now: anchored beside its trigger when there's
    // room for that, a bottom sheet on a narrow screen
    function floatingMode() {
        return EFTForge.shell.isNarrow() ? "sheet" : "popover";
    }

    // Follow one press that may turn into a drag, from its pointerdown: onMove gets every move
    // the drag may use (the caller keeps its own start threshold), onEnd the release, onCancel
    // a press that won't be a drag after all. A mouse or pen moves at once. A finger on
    // something the page can scroll through (anything without touch-action: none) has to rest
    // `hold` ms first: moving sooner is a scroll, so the press is cancelled and the browser
    // scrolls, and once it has rested the page stops scrolling under it. A press the browser
    // takes over (pointercancel) is cancelled too, so no drag is ever left half done. Returns
    // a function that stops following it without calling anything.
    function pressDrag(e, { onMove = null, onEnd = null, onCancel = null, hold = null, tolerance = MOVE_TOLERANCE_PX } = {}) {
        const id = e.pointerId;
        const x0 = e.clientX;
        const y0 = e.clientY;
        const touch = e.pointerType === "touch";
        if (hold == null) {
            const el = e.currentTarget;
            const pinned = typeof getComputedStyle === "function" && typeof Element !== "undefined" && el instanceof Element &&
                getComputedStyle(el).touchAction === "none";
            hold = pinned ? 0 : DRAG_HOLD_MS;
        }
        let armed = !touch || hold <= 0;
        let timer = null;
        const mine = (ev) => id == null || ev.pointerId == null || ev.pointerId === id;

        function stop() {
            if (timer) clearTimeout(timer);
            timer = null;
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            window.removeEventListener("pointercancel", cancel);
            window.removeEventListener("touchmove", block);
        }
        function move(ev) {
            if (!mine(ev)) return;
            if (!armed) {
                if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > tolerance) cancel(ev);
                return;
            }
            if (onMove) onMove(ev);
        }
        function up(ev) {
            if (!mine(ev)) return;
            stop();
            if (onEnd) onEnd(ev);
        }
        function cancel(ev) {
            if (ev && !mine(ev)) return;
            stop();
            if (onCancel) onCancel();
        }
        // Once a finger has claimed the item, its moves drag it instead of scrolling the page
        function block(ev) {
            if (armed && ev.cancelable) ev.preventDefault();
        }

        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", cancel);
        if (touch) window.addEventListener("touchmove", block, { passive: false });
        if (!armed) {
            timer = setTimeout(() => {
                timer = null;
                armed = true;
                try { if (typeof navigator !== "undefined") navigator.vibrate?.(8); } catch (_) {}
            }, hold);
        }
        return stop;
    }

    EFTForge.interact = {
        LONG_PRESS_MS,
        DRAG_HOLD_MS,
        onSecondary,
        pressDrag,
        placeFloating,
        place,
        floatingMode,
        onLongPress,
    };
})();
