/* eslint-env node */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../modules/shell.js"), "utf8");

// A browser with media queries we can flip, the way resizing or rotating would
function load({ narrow = false, hover = true, coarse = false, legacy = false, landscape = false,
    screen = { width: 440, height: 956 }, stored = {}, visual = null } = {}) {
    const lists = {};
    const truth = { narrow, hover, coarse, landscape, short: false, cramped: false, need: false };
    const keyOf = (q) => (q.includes(", (max-height") ? "narrow" : q.includes("1023px") ? "cramped"
        : q.includes("max-width") ? "need"
        : q.includes("max-height") ? "short" : q.includes("hover") ? "hover"
            : q.includes("orientation") ? "landscape" : "coarse");
    const matchMedia = (query) => {
        const key = keyOf(query);
        const handlers = [];
        const list = {
            get matches() { return truth[key]; },
            _fire() { handlers.forEach(h => h({ matches: truth[key] })); },
        };
        if (legacy) list.addListener = (h) => handlers.push(h);
        else list.addEventListener = (type, h) => { assert.equal(type, "change"); handlers.push(h); };
        (lists[key] ||= []).push(list);
        return list;
    };
    const root = { dataset: {} };
    const classes = new Set();
    const body = { classList: {
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
    } };
    const panel = { scrollTop: 120 };
    // A session history whose back() lands later, as a browser's does
    const entries = [null];
    let index = 0;
    const popListeners = [];
    const pending = [];
    const history = {
        get state() { return entries[index]; },
        get length() { return entries.length; },
        pushState(state) { entries.splice(index + 1); entries.push(state); index++; },
        back() { pending.push(() => { if (index > 0) index--; popListeners.forEach(fn => fn()); }); },
    };
    const settle = () => { while (pending.length) pending.shift()(); };
    // The user's own back gesture or button
    const userBack = () => { history.back(); settle(); };
    // As in a browser, the global object is window
    const meta = { content: "width=device-width, initial-scale=1.0",
        getAttribute() { return this.content; }, setAttribute(_k, v) { this.content = v; } };
    const store = { ...stored };
    const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    // What the browser shows of the page (window.visualViewport), when the test gives one
    const resizeListeners = [];
    const visualViewport = visual ? { ...visual } : undefined;
    const window = vm.createContext({
        matchMedia, innerWidth: 390, innerHeight: 844, history, console, screen, localStorage, visualViewport,
        document: { documentElement: root, body,
            querySelector: (q) => (q === ".right-panel" ? panel : q === 'meta[name="viewport"]' ? meta : null) },
        addEventListener: (type, fn) => {
            if (type === "popstate") popListeners.push(fn);
            if (type === "resize") resizeListeners.push(fn);
        },
    });
    window.window = window;
    vm.runInContext(source, window);
    const flip = (key, value) => { truth[key] = value; lists[key].forEach(l => l._fire()); };
    // The browser shows something new and says so
    const resize = (next) => { Object.assign(visualViewport, next); resizeListeners.forEach(fn => fn()); };
    return { shell: window.EFTForge.shell, root, flip, window, classes, panel, history, settle, userBack, entries, meta, store, resize };
}

test("reads layout and input from media queries and mirrors them onto <html>", () => {
    const wide = load();
    assert.equal(wide.shell.layout(), "wide");
    assert.equal(wide.shell.isNarrow(), false);
    assert.deepEqual({ ...wide.shell.input() }, { hover: true, coarse: false });
    assert.deepEqual({ ...wide.root.dataset }, { layout: "wide", input: "mouse", room: "portrait" });

    const phone = load({ narrow: true, hover: false, coarse: true });
    assert.equal(phone.shell.layout(), "narrow");
    assert.deepEqual({ ...phone.root.dataset }, { layout: "narrow", input: "touch", room: "portrait" });
});

test("a page that needs more width gets the narrow layout below it, and wide again once it goes", () => {
    const { shell, root, flip, window } = load();
    const asked = [];
    const matchMedia = window.matchMedia;
    window.matchMedia = (q) => { asked.push(q); return matchMedia(q); };
    shell.needWidth("arena", 1440);
    assert.deepEqual(asked, ["(max-width: 1439px)"]);
    assert.equal(shell.layout(), "wide");
    flip("need", true);
    assert.equal(shell.layout(), "narrow");
    assert.equal(root.dataset.layout, "narrow");
    shell.needWidth("arena", 1440);
    assert.equal(asked.length, 1);
    shell.needWidth("arena", null);
    assert.equal(shell.layout(), "wide");
});

test("a page that wants a wider page zooms a touch screen out to it, while that stays readable", () => {
    // A phone held sideways: 844 x 390 at 100%, its own size picked
    const { shell, meta } = load({ coarse: true, landscape: true, screen: { width: 390, height: 844 }, stored: { eftforge_ui_scale: "1" } });
    assert.equal(shell.uiScale().scale, 1);
    shell.wantWidth("shop", 1200);
    assert.equal(shell.uiScale().scale, 0.703);
    assert.match(meta.content, /width=1201, initial-scale=0.703/);
    // Too wide to fit even zoomed out: the page stays as the picker has it
    shell.wantWidth("shop", 2000);
    assert.equal(shell.uiScale().scale, 1);
    shell.wantWidth("shop", null);
    assert.equal(shell.uiScale().scale, 1);

    // A mouse is never zoomed
    const desk = load({ coarse: false });
    desk.shell.wantWidth("shop", 3000);
    assert.equal(desk.shell.uiScale().scale, 1);
});

test("mirrors the page's shape as data-room tokens, live, without telling listeners", () => {
    const { shell, root, flip } = load();
    let heard = 0;
    shell.onChange(() => { heard++; });
    flip("landscape", true);
    assert.equal(root.dataset.room, "landscape");
    flip("short", true);
    flip("cramped", true);
    assert.equal(root.dataset.room, "landscape short cramped");
    flip("landscape", false);
    flip("short", false);
    assert.equal(root.dataset.room, "portrait cramped");
    assert.equal(heard, 0);
});

test("a short window counts as narrow, so a phone held sideways gets the narrow layout", () => {
    const { shell } = load();
    assert.match(shell.NARROW_QUERY, /max-width: \d+px/);
    assert.match(shell.NARROW_QUERY, /, \(max-height: \d+px\)/);
});

test("tells listeners what changed, and only when something did", () => {
    const { shell, root, flip } = load();
    const seen = [];
    const stop = shell.onChange((change) => seen.push(JSON.parse(JSON.stringify(change))));

    flip("narrow", true);
    flip("narrow", true);
    flip("coarse", true);
    stop();
    flip("narrow", false);

    assert.deepEqual(seen, [
        { layout: "narrow", input: { hover: true, coarse: false }, layoutChanged: true, inputChanged: false },
        { layout: "narrow", input: { hover: true, coarse: true }, layoutChanged: false, inputChanged: true },
    ]);
    assert.deepEqual({ ...root.dataset }, { layout: "wide", input: "touch", room: "portrait" });
});

test("a listener that throws doesn't keep the others from hearing", () => {
    const { shell, flip } = load();
    let heard = 0;
    shell.onChange(() => { throw new Error("boom"); });
    shell.onChange(() => { heard++; });
    const error = console.error;
    console.error = () => {};
    try { flip("narrow", true); } finally { console.error = error; }
    assert.equal(heard, 1);
});

test("works with the old addListener media query API", () => {
    const { shell, flip } = load({ legacy: true });
    flip("narrow", true);
    assert.equal(shell.layout(), "narrow");
});

test("viewport is the window's size", () => {
    const { shell } = load();
    assert.deepEqual({ ...shell.viewport() }, { width: 390, height: 844 });
});

test("the side page only opens on a narrow screen", () => {
    const { shell, classes, history } = load();
    shell.openSide();
    assert.equal(shell.isSideOpen(), false);
    assert.equal(classes.has("side-open"), false);
    assert.equal(history.length, 1);
});

test("opening the side page adds a history entry, closing it takes the entry back", () => {
    const { shell, classes, panel, history, settle } = load({ narrow: true });
    shell.openSide();
    assert.equal(shell.isSideOpen(), true);
    assert.equal(classes.has("side-open"), true);
    assert.equal(panel.scrollTop, 0, "a freshly opened page starts at its top");
    assert.equal(history.length, 2);
    assert.equal(history.state.eftforgeSide, true);

    // Opening it again while it's open adds nothing
    shell.openSide();
    assert.equal(history.length, 2);

    shell.closeSide();
    assert.equal(classes.has("side-open"), false, "it closes at once, without waiting for history");
    settle();
    assert.equal(history.state, null);
    assert.equal(shell.isSideOpen(), false);
});

test("the phone's back gesture closes the side page", () => {
    const { shell, classes, userBack } = load({ narrow: true });
    shell.openSide();
    userBack();
    assert.equal(shell.isSideOpen(), false);
    assert.equal(classes.has("side-open"), false);
});

test("closing and opening again before history catches up leaves one entry and the page open", () => {
    const { shell, history, settle } = load({ narrow: true });
    shell.openSide();
    shell.closeSide();
    shell.openSide();
    settle();
    assert.equal(shell.isSideOpen(), true);
    assert.equal(history.state.eftforgeSide, true);
    assert.equal(history.length, 2);
});

test("someone else's history entry doesn't count as ours", () => {
    const { shell, history, entries } = load({ narrow: true });
    shell.openSide();
    // Another part of the page replaced our entry (replaceState)
    entries[1] = null;
    shell.closeSide();
    assert.equal(shell.isSideOpen(), false);
    assert.equal(history.length, 2, "we never go back over an entry that isn't ours");
});

test("a panel holding back only takes an entry on a narrow screen", () => {
    const { shell, history } = load();
    let closed = 0;
    const release = shell.holdBack(() => { closed++; });
    assert.equal(history.length, 1);
    release();
    assert.equal(closed, 0);
});

test("the phone's back gesture closes a panel holding back, once", () => {
    const { shell, history, userBack } = load({ narrow: true });
    let closed = 0;
    const release = shell.holdBack(() => { closed++; });
    assert.equal(history.length, 2);
    assert.equal(history.state.eftforgeLayer > 0, true);
    userBack();
    assert.equal(closed, 1);
    assert.equal(history.state, null);
    // Closing it afterward the panel's own way takes nothing more back
    release();
    assert.equal(history.state, null);
    assert.equal(closed, 1);
});

test("a panel closed its own way takes its entry back without calling onBack", () => {
    const { shell, history, settle } = load({ narrow: true });
    let closed = 0;
    const release = shell.holdBack(() => { closed++; });
    release();
    settle();
    assert.equal(history.state, null);
    assert.equal(closed, 0);
});

test("reopening a panel before its back lands leaves it open with one entry", () => {
    const { shell, history, settle, userBack } = load({ narrow: true });
    let closed = 0;
    shell.holdBack(() => { closed++; })();
    shell.holdBack(() => { closed++; });
    settle();
    assert.equal(closed, 0);
    assert.equal(history.state.eftforgeLayer > 0, true);
    userBack();
    assert.equal(closed, 1);
    assert.equal(history.state, null);
});

test("back closes the newest of two panels first", () => {
    const { shell, userBack } = load({ narrow: true });
    const closed = [];
    shell.holdBack(() => closed.push("drawer"));
    shell.holdBack(() => closed.push("dialog"));
    userBack();
    assert.deepEqual(closed, ["dialog"]);
    userBack();
    assert.deepEqual(closed, ["dialog", "drawer"]);
});

test("a panel over the side page goes back to the side page", () => {
    const { shell, userBack } = load({ narrow: true });
    shell.openSide();
    let closed = 0;
    shell.holdBack(() => { closed++; });
    userBack();
    assert.equal(closed, 1);
    assert.equal(shell.isSideOpen(), true);
});

test("the side page opened while a panel's back is on its way stays open with its entry", () => {
    const { shell, history, settle, userBack } = load({ narrow: true });
    const release = shell.holdBack(() => {});
    release();
    shell.openSide();
    settle();
    assert.equal(shell.isSideOpen(), true);
    assert.equal(history.state.eftforgeSide, true);
    userBack();
    assert.equal(shell.isSideOpen(), false);
});

test("turning wide closes the side page, which is on screen beside the main one there", () => {
    const { shell, flip, classes, settle, history } = load({ narrow: true });
    shell.openSide();
    flip("narrow", false);
    settle();
    assert.equal(shell.isSideOpen(), false);
    assert.equal(classes.has("side-open"), false);
    assert.equal(history.state, null);
});

test("auto scale makes a phone's short side act as 600px, never zooming a big screen in", () => {
    const { shell } = load();
    assert.equal(shell._scaleFor("auto", 440), 0.733);
    assert.equal(shell._scaleFor("auto", 390), 0.65);
    assert.equal(shell._scaleFor("auto", 800), 1);
    assert.equal(shell._scaleFor("0.55", 440), 0.55);
    assert.equal(shell._scaleFor("1", 440), 1);
    // Unknown values fall back to auto, and nothing goes below the readable floor
    assert.equal(shell._scaleFor("2", 440), 0.733);
    assert.equal(shell._scaleFor("auto", 100), 0.3);
});

test("the viewport tag spells out the scaled width and the zoom, and pinch can't go below it", () => {
    const { shell } = load();
    assert.equal(shell._viewportContent(1, 440), "width=device-width, initial-scale=1.0, viewport-fit=cover");
    assert.equal(shell._viewportContent(0.733, 956), "width=1304, initial-scale=0.733, minimum-scale=0.733, viewport-fit=cover");
});

test("a touch screen is scaled when the page loads; a mouse never is", () => {
    const phone = load({ coarse: true, hover: false });
    assert.equal(phone.meta.content, "width=600, initial-scale=0.733, minimum-scale=0.733, viewport-fit=cover");
    assert.equal(phone.shell.uiScale().scale, 0.733);

    const desktop = load({ screen: { width: 1920, height: 1080 } });
    assert.equal(desktop.meta.content, "width=device-width, initial-scale=1.0, viewport-fit=cover");
    assert.equal(desktop.shell.uiScale().scale, 1);
});

test("turning the phone sideways rewrites the tag for the wider screen", () => {
    const { meta, flip } = load({ coarse: true, hover: false });
    flip("landscape", true);
    assert.equal(meta.content, "width=1304, initial-scale=0.733, minimum-scale=0.733, viewport-fit=cover");
});

test("a browser showing less than the screen gets a page only as wide as it shows", () => {
    // Chrome on iOS held sideways: 852 point screen, 734 shown between the notch's strips
    const phone = load({ coarse: true, hover: false, landscape: true, screen: { width: 393, height: 852 },
        visual: { width: 734, scale: 1 } });
    assert.equal(phone.meta.content, "width=1121, initial-scale=0.655, minimum-scale=0.655, viewport-fit=cover");
    // The browser then shows exactly that: reading it again changes nothing
    phone.resize({ width: 1121, scale: 0.655 });
    assert.equal(phone.meta.content, "width=1121, initial-scale=0.655, minimum-scale=0.655, viewport-fit=cover");
});

test("a zoom reported some other way, or a pinch, is never read as the page's width", () => {
    const phone = load({ coarse: true, hover: false, landscape: true, screen: { width: 393, height: 852 },
        visual: { width: 852, scale: 1 } });
    assert.equal(phone.meta.content, "width=1301, initial-scale=0.655, minimum-scale=0.655, viewport-fit=cover");
    // Android Chrome reports its zoom as 1 here; a pinch zooms in past ours
    phone.resize({ width: 1301, scale: 1 });
    assert.equal(phone.meta.content, "width=1301, initial-scale=0.655, minimum-scale=0.655, viewport-fit=cover");
    phone.resize({ width: 600, scale: 1.42 });
    assert.equal(phone.meta.content, "width=1301, initial-scale=0.655, minimum-scale=0.655, viewport-fit=cover");
});

test("while a finger goes into a text field the zoom is capped at the page's own", () => {
    const { shell } = load();
    assert.equal(shell._viewportContent(1, 440, true), "width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover");
    assert.equal(shell._viewportContent(0.733, 956, true), "width=1304, initial-scale=0.733, minimum-scale=0.733, maximum-scale=0.733, viewport-fit=cover");
});

test("a picked size is applied at once and remembered", () => {
    const { shell, meta, store } = load({ coarse: true, hover: false });
    shell.setUiScale("0.55");
    assert.equal(store.eftforge_ui_scale, "0.55");
    assert.equal(meta.content, "width=800, initial-scale=0.55, minimum-scale=0.55, viewport-fit=cover");
    assert.equal(shell.uiScale().mode, "0.55");

    shell.setUiScale("1");
    assert.equal(meta.content, "width=device-width, initial-scale=1.0, viewport-fit=cover");

    const again = load({ coarse: true, hover: false, stored: { eftforge_ui_scale: "0.7" } });
    assert.equal(again.meta.content, "width=629, initial-scale=0.7, minimum-scale=0.7, viewport-fit=cover");
});
