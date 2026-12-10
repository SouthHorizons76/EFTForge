/* eslint-env node */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../modules/interact.js"), "utf8");

// Just enough DOM for onSecondary: elements that nest, match a selector by class, and
// take listeners we fire by hand with a clock we control
class FakeEl {
    constructor(className = "", parent = null) {
        this.className = className;
        this.parent = parent;
        this.listeners = [];
        const classes = new Set(className.split(" ").filter(Boolean));
        this.classList = { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) };
        this.props = {};
        this.style = { setProperty: (k, v) => { this.props[k] = v; }, removeProperty: (k) => { delete this.props[k]; } };
    }
    addEventListener(type, fn, opts = {}) {
        const entry = { type, fn, capture: !!opts.capture };
        this.listeners.push(entry);
        opts.signal?.addEventListener("abort", () => { this.listeners = this.listeners.filter(l => l !== entry); });
    }
    closest(selector) {
        const cls = selector.replace(/^\./, "");
        for (let n = this; n; n = n.parent) if (n.classList.contains(cls)) return n;
        return null;
    }
    contains(other) {
        for (let n = other; n; n = n.parent) if (n === this) return true;
        return false;
    }
    getBoundingClientRect() { return { left: 100, top: 200, width: 40, height: 20 }; }
}

function load() {
    let clock = 0;
    const timers = new Map();
    let nextId = 1;
    // As in a browser, the global object is window
    const ctx = vm.createContext({
        AbortController,
        performance: { now: () => clock },
        setTimeout: (fn, ms) => { timers.set(nextId, { fn, at: clock + ms }); return nextId++; },
        clearTimeout: (id) => timers.delete(id),
    });
    ctx.window = ctx;
    // The window's own listeners, for what follows a press across the page
    const winListeners = [];
    ctx.addEventListener = (type, fn, opts = {}) => winListeners.push({ type, fn, passive: opts.passive });
    ctx.removeEventListener = (type, fn) => {
        const i = winListeners.findIndex(l => l.type === type && l.fn === fn);
        if (i !== -1) winListeners.splice(i, 1);
    };
    const winFire = (type, props = {}) => {
        const event = { type, pointerId: 1, cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...props };
        for (const l of [...winListeners]) if (l.type === type) l.fn(event);
        return event;
    };
    vm.runInContext(source, ctx);
    const advance = (ms) => {
        clock += ms;
        for (const [id, t] of [...timers]) if (t.at <= clock) { timers.delete(id); t.fn(); }
    };
    return { interact: ctx.window.EFTForge.interact, advance, timerCount: () => timers.size, winFire, winListeners };
}

function fire(root, type, target, props = {}) {
    const event = {
        type, target, button: 0, isPrimary: true, clientX: 0, clientY: 0, ...props,
        defaultPrevented: false, stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
    };
    const ordered = [...root.listeners.filter(l => l.capture), ...root.listeners.filter(l => !l.capture)];
    for (const l of ordered) if (l.type === type && !event.stopped) l.fn(event);
    return event;
}

const touch = (x = 10, y = 10) => ({ pointerType: "touch", clientX: x, clientY: y });

test("a right click fires at the cursor and blocks the browser's menu", () => {
    const { interact } = load();
    const root = new FakeEl();
    const calls = [];
    interact.onSecondary(root, (e) => calls.push(e));
    fire(root, "pointerdown", root, { pointerType: "mouse", button: 2 });
    const menu = fire(root, "contextmenu", root, { clientX: 5, clientY: 6 });
    assert.equal(menu.defaultPrevented, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].source, "mouse");
    assert.equal(calls[0].x, 5);
    assert.equal(calls[0].y, 6);
});

test("noMenu blocks the browser's menu where asked, and unhooks", () => {
    const { interact } = load();
    const root = new FakeEl();
    const inside = new FakeEl("view", root);
    const unhook = interact.noMenu(root, { when: (t) => !!t.closest(".view") });
    assert.equal(fire(root, "contextmenu", inside).defaultPrevented, true);
    assert.equal(fire(root, "contextmenu", root).defaultPrevented, false);
    unhook();
    assert.equal(fire(root, "contextmenu", inside).defaultPrevented, false);
});

test("the context menu key fires at the target's center", () => {
    const { interact } = load();
    const root = new FakeEl();
    const calls = [];
    interact.onSecondary(root, (e) => calls.push(e));
    fire(root, "contextmenu", root, { clientX: 0, clientY: 0 });
    assert.deepEqual(calls.map(c => [c.source, c.x, c.y]), [["keyboard", 120, 210]]);
});

test("a long press fires once, swallows its click and Android's contextmenu echo", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    const calls = [];
    interact.onSecondary(root, (e) => calls.push(e));

    fire(root, "pointerdown", root, touch(30, 40));
    advance(interact.LONG_PRESS_MS - 1);
    assert.equal(calls.length, 0);
    advance(1);
    assert.deepEqual(calls.map(c => [c.source, c.x, c.y]), [["touch", 30, 40]]);

    const echo = fire(root, "contextmenu", root);
    assert.equal(echo.defaultPrevented, true);
    fire(root, "pointerup", root, touch(30, 40));
    const click = fire(root, "click", root);
    assert.equal(click.defaultPrevented, true);
    assert.equal(click.stopped, true);
    assert.equal(calls.length, 1);

    // The next tap is an ordinary click again
    fire(root, "pointerdown", root, touch());
    fire(root, "pointerup", root, touch());
    assert.equal(fire(root, "click", root).defaultPrevented, false);
});

test("a tap, a scroll or a cancelled touch is not a long press", () => {
    const { interact, advance, timerCount } = load();
    const root = new FakeEl();
    let calls = 0;
    interact.onSecondary(root, () => calls++);

    fire(root, "pointerdown", root, touch());
    advance(100);
    fire(root, "pointerup", root, touch());
    advance(1000);

    fire(root, "pointerdown", root, touch(10, 10));
    fire(root, "pointermove", root, touch(10, 30));
    advance(1000);

    fire(root, "pointerdown", root, touch());
    fire(root, "pointercancel", root, touch());
    advance(1000);

    // A small wobble still counts as holding still
    fire(root, "pointerdown", root, touch(10, 10));
    fire(root, "pointermove", root, touch(14, 13));
    advance(1000);

    assert.equal(calls, 1);
    assert.equal(timerCount(), 0);
});

test("a second finger doesn't start a press", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    let calls = 0;
    interact.onSecondary(root, () => calls++);
    fire(root, "pointerdown", root, { ...touch(), isPrimary: false });
    advance(1000);
    assert.equal(calls, 0);
});

test("a pen's barrel button is a right click, not a press", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    const calls = [];
    interact.onSecondary(root, (e) => calls.push(e.source));
    fire(root, "pointerdown", root, { pointerType: "pen", button: 2 });
    fire(root, "pointerup", root, { pointerType: "pen", button: 2 });
    fire(root, "contextmenu", root, { clientX: 1, clientY: 1 });
    advance(1000);
    assert.deepEqual(calls, ["mouse"]);
});

test("with a selector, one listener serves every matching row and ignores the rest", () => {
    const { interact, advance } = load();
    const root = new FakeEl("list");
    const row = new FakeEl("row", root);
    const cell = new FakeEl("cell", row);
    const header = new FakeEl("header", root);
    const outside = new FakeEl("row");
    const hits = [];
    interact.onSecondary(root, (e) => hits.push(e.target), { selector: ".row" });

    fire(root, "pointerdown", cell, touch());
    advance(1000);
    fire(root, "pointerdown", header, touch());
    advance(1000);
    const native = fire(root, "contextmenu", header);
    fire(root, "pointerdown", outside, touch());
    advance(1000);

    assert.deepEqual(hits, [row]);
    assert.equal(native.defaultPrevented, false, "the browser's own menu stays where we don't handle it");
});

test("unhooking stops everything and drops the marker class", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    let calls = 0;
    const stop = interact.onSecondary(root, () => calls++);
    assert.equal(root.classList.contains("ix-secondary"), true);
    fire(root, "pointerdown", root, touch());
    stop();
    advance(1000);
    fire(root, "contextmenu", root);
    assert.equal(calls, 0);
    assert.equal(root.listeners.length, 0);
    assert.equal(root.classList.contains("ix-secondary"), false);
});

test("a long press that removes tints its target while held, and lifts the tint on cancel or fire", () => {
    const { interact, advance } = load();
    const row = new FakeEl("row");
    const inner = new FakeEl("inner", row);
    const calls = [];
    interact.onSecondary(row, (e) => calls.push(e), { removes: (target) => target });

    // A quick tap never shows the tint
    fire(row, "pointerdown", inner, touch());
    advance(100);
    assert.equal(row.classList.contains("ix-removing"), false);
    fire(row, "pointerup", inner, touch());
    advance(500);
    assert.equal(row.classList.contains("ix-removing"), false);

    // Held past the tint delay it turns red, and letting go early clears it
    fire(row, "pointerdown", inner, touch());
    advance(200);
    assert.equal(row.classList.contains("ix-removing"), true);
    assert.equal(row.props["--ix-press-ms"], (interact.LONG_PRESS_MS - 120) + "ms");
    fire(row, "pointercancel", inner, touch());
    assert.equal(row.classList.contains("ix-removing"), false);
    assert.equal(calls.length, 0);

    // Held all the way it fires with what was pressed as origin, and the tint is gone
    fire(row, "pointerdown", inner, touch());
    advance(interact.LONG_PRESS_MS);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].target, row);
    assert.equal(calls[0].origin, inner);
    assert.equal(row.classList.contains("ix-removing"), false);
});

test("removes returning null means nothing is tinted", () => {
    const { interact, advance } = load();
    const row = new FakeEl("row");
    let calls = 0;
    interact.onSecondary(row, () => calls++, { removes: () => null });
    fire(row, "pointerdown", row, touch());
    advance(200);
    assert.equal(row.classList.contains("ix-removing"), false);
    advance(interact.LONG_PRESS_MS);
    assert.equal(calls, 1);
});

function drag(interact, pointerType, opts = {}) {
    const log = [];
    const stop = interact.pressDrag({ pointerId: 1, pointerType, clientX: 0, clientY: 0, currentTarget: null }, {
        onMove: (e) => log.push(["move", e.clientX]),
        onEnd: () => log.push(["end"]),
        onCancel: () => log.push(["cancel"]),
        ...opts,
    });
    return { log, stop };
}

test("onLongPress: a finger's long press fires and swallows its click, a mouse never fires it", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    const calls = [];
    interact.onLongPress(root, (e) => calls.push(e));

    fire(root, "pointerdown", root, { pointerType: "mouse" });
    advance(1000);
    fire(root, "pointerdown", root, { pointerType: "mouse", button: 2 });
    advance(1000);
    // The context menu key and a right click are someone else's business
    assert.equal(fire(root, "contextmenu", root).defaultPrevented, false);
    assert.equal(calls.length, 0);

    fire(root, "pointerdown", root, touch(30, 40));
    fire(root, "pointermove", root, touch(32, 41));
    advance(interact.LONG_PRESS_MS);
    assert.deepEqual(calls.map(c => [c.source, c.x, c.y]), [["touch", 30, 40]]);
    fire(root, "pointerup", root, touch(30, 40));
    assert.equal(fire(root, "click", root).defaultPrevented, true);

    // A tap or a swipe is not a press
    fire(root, "pointerdown", root, touch());
    advance(100);
    fire(root, "pointerup", root, touch());
    assert.equal(fire(root, "click", root).defaultPrevented, false);
    fire(root, "pointerdown", root, touch(10, 10));
    fire(root, "pointermove", root, touch(10, 40));
    advance(1000);
    assert.equal(calls.length, 1);
});

test("onLongPress: Android's early contextmenu fires the press at once, and its echo is blocked", () => {
    const { interact, advance, timerCount } = load();
    const root = new FakeEl();
    let calls = 0;
    interact.onLongPress(root, () => calls++);

    fire(root, "pointerdown", root, touch());
    advance(300);
    assert.equal(fire(root, "contextmenu", root).defaultPrevented, true);
    assert.equal(calls, 1);
    assert.equal(timerCount(), 0);
    assert.equal(fire(root, "contextmenu", root).defaultPrevented, true);

    advance(5000);
    assert.equal(fire(root, "contextmenu", root).defaultPrevented, false);
    assert.equal(calls, 1);
});

test("onLongPress: skip leaves the press, and its click, alone", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    const busy = new FakeEl("busy", root);
    let calls = 0;
    const seen = [];
    interact.onLongPress(root, () => calls++, { skip: (target, origin) => { seen.push(target === root); return !!origin.closest(".busy"); } });

    fire(root, "pointerdown", busy, touch());
    advance(1000);
    fire(root, "pointerup", busy, touch());
    assert.equal(fire(root, "click", busy).defaultPrevented, false);
    assert.equal(calls, 0);

    fire(root, "pointerdown", root, touch());
    advance(1000);
    assert.equal(calls, 1);
    assert.deepEqual(seen, [true, true]);
});

test("onHover: a mouse or a pen hovers, a finger's tap never does", () => {
    const { interact } = load();
    const root = new FakeEl();
    const log = [];
    interact.onHover(root, {
        enter: (e, el) => log.push(["enter", e.pointerType, el === root]),
        move: (e) => log.push(["move", e.pointerType]),
        leave: (e) => log.push(["leave", e.pointerType]),
    });

    for (const type of ["pointerenter", "pointermove", "pointerleave"]) fire(root, type, root, touch());
    assert.deepEqual(log, []);

    fire(root, "pointerenter", root, { pointerType: "mouse" });
    fire(root, "pointermove", root, { pointerType: "pen" });
    fire(root, "pointerleave", root, { pointerType: "mouse" });
    assert.deepEqual(log, [["enter", "mouse", true], ["move", "pen"], ["leave", "mouse"]]);
});

test("onHover with a selector: one enter and leave per match, children and gaps included", () => {
    const { interact } = load();
    const root = new FakeEl();
    const a = new FakeEl("row", root);
    const aChild = new FakeEl("icon", a);
    const b = new FakeEl("row", root);
    const gap = new FakeEl("gap", root);
    const log = [];
    const unhook = interact.onHover(root, {
        enter: (_e, el) => log.push(["enter", el === a ? "a" : "b"]),
        move: (_e, el) => log.push(["move", el === a ? "a" : "b"]),
        leave: (_e, el) => log.push(["leave", el === a ? "a" : "b"]),
    }, { selector: ".row" });
    const mouse = (props = {}) => ({ pointerType: "mouse", ...props });

    fire(root, "pointerover", a, mouse());
    fire(root, "pointerover", aChild, mouse());
    fire(root, "pointermove", aChild, mouse());
    fire(root, "pointerover", b, mouse());
    fire(root, "pointerover", gap, mouse());
    fire(root, "pointermove", gap, mouse());
    fire(root, "pointerover", b, mouse());
    // A finger passing through changes nothing
    fire(root, "pointerover", a, touch());
    fire(root, "pointerout", b, touch());
    // Out of the root altogether
    fire(root, "pointerout", b, mouse({ relatedTarget: null }));
    assert.deepEqual(log, [["enter", "a"], ["move", "a"], ["leave", "a"], ["enter", "b"], ["leave", "b"], ["enter", "b"], ["leave", "b"]]);

    unhook();
    fire(root, "pointerover", a, mouse());
    assert.equal(log.length, 7);
});

test("pressDrag: a mouse drags at once and ends on release", () => {
    const { interact, winFire, winListeners } = load();
    const { log } = drag(interact, "mouse");
    winFire("pointermove", { clientX: 30, clientY: 0 });
    winFire("pointerup", { clientX: 30, clientY: 0 });
    assert.deepEqual(log, [["move", 30], ["end"]]);
    assert.equal(winListeners.length, 0);
});

test("pressDrag: a swipe before the finger rests is a scroll, cancelled and left to the browser", () => {
    const { interact, advance, winFire, winListeners } = load();
    const { log } = drag(interact, "touch");
    advance(100);
    const touch = winFire("touchmove");
    assert.equal(touch.defaultPrevented, false);
    winFire("pointermove", { clientX: 0, clientY: 40 });
    assert.deepEqual(log, [["cancel"]]);
    assert.equal(winListeners.length, 0);
    winFire("pointerup");
    assert.deepEqual(log, [["cancel"]]);
});

test("pressDrag: a finger that rests first drags, and the page stops scrolling under it", () => {
    const { interact, advance, winFire } = load();
    const { log } = drag(interact, "touch");
    winFire("pointermove", { clientX: 3, clientY: 0 });
    advance(interact.DRAG_HOLD_MS);
    assert.equal(winFire("touchmove").defaultPrevented, true);
    winFire("pointermove", { clientX: 50, clientY: 0 });
    winFire("pointerup");
    assert.deepEqual(log, [["move", 50], ["end"]]);
});

test("pressDrag: a press the browser takes over is cancelled, and other pointers are ignored", () => {
    const { interact, advance, winFire, winListeners } = load();
    const { log } = drag(interact, "touch", { hold: 0 });
    winFire("pointermove", { pointerId: 2, clientX: 80, clientY: 0 });
    winFire("pointermove", { clientX: 20, clientY: 0 });
    winFire("pointercancel");
    advance(1000);
    assert.deepEqual(log, [["move", 20], ["cancel"]]);
    assert.equal(winListeners.length, 0);
});

test("pressDrag: stopping it calls nothing", () => {
    const { interact, winFire, winListeners } = load();
    const { log, stop } = drag(interact, "mouse");
    stop();
    winFire("pointermove", { clientX: 30, clientY: 0 });
    winFire("pointerup");
    assert.deepEqual(log, []);
    assert.equal(winListeners.length, 0);
});

test("onDoubleTap: two quick taps fire, a slow pair, a moved press or another pointer type don't", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    const calls = [];
    interact.onDoubleTap(root, (e) => calls.push(e.pointerType));
    const tap = (props) => {
        fire(root, "pointerdown", root, { pointerId: 1, ...props });
        fire(root, "pointerup", root, { pointerId: 1, ...props });
    };
    tap(touch());
    advance(200);
    tap(touch(14, 12));
    assert.deepEqual(calls, ["touch"]);

    // Too slow: the second tap starts a new pair
    tap(touch());
    advance(interact.DOUBLE_TAP_MS + 1);
    tap(touch());
    assert.equal(calls.length, 1);
    advance(100);
    tap(touch());
    assert.equal(calls.length, 2);

    // A press that moved was a drag
    tap({ pointerType: "mouse" });
    fire(root, "pointerdown", root, { pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0 });
    fire(root, "pointerup", root, { pointerId: 1, pointerType: "mouse", clientX: 40, clientY: 0 });
    advance(50);
    tap({ pointerType: "mouse" });
    assert.equal(calls.length, 2);

    // A mouse click then a finger's tap are not one double tap
    advance(1000);
    tap({ pointerType: "mouse" });
    advance(100);
    tap(touch(0, 0));
    assert.equal(calls.length, 2);
});

test("onDoubleTap: skip leaves a press out, and unhooking stops it", () => {
    const { interact, advance } = load();
    const root = new FakeEl();
    const control = new FakeEl("control", root);
    const calls = [];
    const off = interact.onDoubleTap(root, () => calls.push(1), { skip: (t) => !!t.closest(".control") });
    const tap = (target) => {
        fire(root, "pointerdown", target, { pointerId: 1, pointerType: "mouse" });
        fire(root, "pointerup", target, { pointerId: 1, pointerType: "mouse" });
    };
    tap(control);
    advance(100);
    tap(control);
    assert.equal(calls.length, 0);
    off();
    tap(root);
    advance(100);
    tap(root);
    assert.equal(calls.length, 0);
});

function confirmButton(parent = null) {
    const doc = new FakeEl();
    const btn = new FakeEl("", parent);
    btn.dataset = { confirming: "1" };
    btn.ownerDocument = doc;
    return { doc, btn };
}

test("armConfirm: a mouse leaving disarms, a finger's leave after its tap doesn't", () => {
    const { interact } = load();
    const { btn } = confirmButton();
    let resets = 0;
    interact.armConfirm(btn, () => { resets++; delete btn.dataset.confirming; });
    fire(btn, "pointerleave", btn, touch());
    assert.equal(resets, 0);
    fire(btn, "pointerleave", btn, { pointerType: "mouse" });
    assert.equal(resets, 1);
    fire(btn, "pointerleave", btn, { pointerType: "mouse" });
    assert.equal(resets, 1);
});

test("armConfirm: a press elsewhere disarms, a press on the button itself doesn't", () => {
    const { interact } = load();
    const { doc, btn } = confirmButton();
    const label = new FakeEl("", btn);
    let resets = 0;
    interact.armConfirm(btn, () => { resets++; delete btn.dataset.confirming; });
    fire(doc, "pointerdown", label, touch());
    assert.equal(resets, 0);
    fire(doc, "pointerdown", new FakeEl(), touch());
    assert.equal(resets, 1);
});

test("armConfirm: it times out, but never resets a button the confirming click cleared", () => {
    const { interact, advance, timerCount } = load();
    const { btn } = confirmButton();
    let resets = 0;
    interact.armConfirm(btn, () => { resets++; delete btn.dataset.confirming; });
    advance(2999);
    assert.equal(resets, 0);
    advance(1);
    assert.equal(resets, 1);

    btn.dataset.confirming = "1";
    const disarm = interact.armConfirm(btn, () => { resets++; });
    delete btn.dataset.confirming;
    advance(3000);
    assert.equal(resets, 1);
    disarm();
    assert.equal(resets, 1);
    assert.equal(timerCount(), 0);
});

test("onBackdrop closes only for a press that began and ended on the backdrop", () => {
    const { interact } = load();
    const overlay = new FakeEl();
    const dialog = new FakeEl("", overlay);
    let closes = 0;
    const off = interact.onBackdrop(overlay, () => closes++);
    // Selecting text in the dialog and letting go outside it
    fire(overlay, "pointerdown", dialog);
    fire(overlay, "click", overlay);
    assert.equal(closes, 0);
    fire(overlay, "pointerdown", overlay);
    fire(overlay, "click", dialog);
    assert.equal(closes, 0);
    fire(overlay, "pointerdown", overlay);
    fire(overlay, "click", overlay);
    assert.equal(closes, 1);
    // A click with no press of its own (the keyboard) doesn't close
    fire(overlay, "click", overlay);
    assert.equal(closes, 1);
    off();
    fire(overlay, "pointerdown", overlay);
    fire(overlay, "click", overlay);
    assert.equal(closes, 1);
});

test("onMouseButton hears mousedown until unhooked or its signal aborts", () => {
    const { interact } = load();
    const el = new FakeEl();
    const calls = [];
    const off = interact.onMouseButton(el, (e) => calls.push(e.button));
    fire(el, "mousedown", el, { button: 1 });
    off();
    fire(el, "mousedown", el, { button: 1 });
    const abort = new AbortController();
    interact.onMouseButton(el, (e) => calls.push(e.button), { signal: abort.signal });
    fire(el, "mousedown", el, { button: 2 });
    abort.abort();
    fire(el, "mousedown", el, { button: 2 });
    assert.deepEqual(calls, [1, 2]);
});

test("placeFloating keeps the preferred side when it fits", () => {
    const { interact } = load();
    const spot = interact.placeFloating({ left: 100, top: 100, right: 140, bottom: 120 }, { width: 200, height: 100 }, { width: 1000, height: 800 });
    assert.deepEqual({ ...spot }, { left: 100, top: 126, side: "bottom" });
});

test("placeFloating flips to the other side near an edge", () => {
    const { interact } = load();
    const spot = interact.placeFloating({ left: 100, top: 700, right: 140, bottom: 720 }, { width: 200, height: 100 }, { width: 1000, height: 800 });
    assert.deepEqual({ ...spot }, { left: 100, top: 594, side: "top" });

    const right = interact.placeFloating({ left: 900, top: 100, right: 950, bottom: 120 }, { width: 200, height: 100 }, { width: 1000, height: 800 }, { side: "right", align: "center" });
    assert.deepEqual({ ...right }, { left: 694, top: 60, side: "left" });
});

test("placeFloating picks the roomier side when neither fits, and stays inside the viewport", () => {
    const { interact } = load();
    const spot = interact.placeFloating({ left: 50, top: 300, right: 90, bottom: 320 }, { width: 300, height: 400 }, { width: 320, height: 500 });
    assert.equal(spot.side, "top");
    assert.deepEqual([spot.left, spot.top], [12, 8]);
});

test("placeFloating takes a point, and aligns along the side", () => {
    const { interact } = load();
    const vp = { width: 1000, height: 800 };
    assert.deepEqual({ ...interact.placeFloating({ x: 500, y: 300 }, { width: 100, height: 50 }, vp, { gap: 0 }) }, { left: 500, top: 300, side: "bottom" });
    assert.deepEqual({ ...interact.placeFloating({ left: 400, top: 100, right: 500, bottom: 120 }, { width: 60, height: 50 }, vp, { align: "center" }) }, { left: 420, top: 126, side: "bottom" });
    assert.deepEqual({ ...interact.placeFloating({ left: 400, top: 100, right: 500, bottom: 120 }, { width: 60, height: 50 }, vp, { align: "end" }) }, { left: 440, top: 126, side: "bottom" });
});

test("cursorSpot sits below right of the cursor, flips near the edges, and stays inside", () => {
    const { interact } = load();
    const view = { width: 1000, height: 800 };
    const size = { width: 200, height: 100 };
    assert.deepEqual({ ...interact.cursorSpot({ x: 100, y: 100 }, size, view) }, { left: 114, top: 118 });
    assert.deepEqual({ ...interact.cursorSpot({ x: 900, y: 750 }, size, view) }, { left: 686, top: 632 });
    // Too tall for either side: inside the margin, its top edge first
    assert.deepEqual({ ...interact.cursorSpot({ x: 100, y: 400 }, { width: 200, height: 900 }, view) }, { left: 114, top: 8 });
    assert.deepEqual({ ...interact.cursorSpot({ x: 0, y: 0 }, size, view, { offsetX: 0, offsetY: 0, margin: 4 }) }, { left: 4, top: 4 });
});
