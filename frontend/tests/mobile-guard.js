/* eslint-env node */
// The ratchet that keeps phones from being an afterthought again. We count, per file, every
// device check, hand placed popup and mouse only listener outside shell.js and interact.js,
// against tests/data/mobile-baseline.json. mobile-guard.test.js fails when a count goes up
// (use EFTForge.shell / EFTForge.interact instead) and when it goes down (lock the gain in
// with `npm run mobile-baseline`), so the baseline only ever shrinks to zero.
//
// Atlas's pages share the same shell, scale and input layer, so they're counted too. Desktop
// app or localhost only files never reach a phone, so they aren't.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const BASELINE = path.join(__dirname, "data", "mobile-baseline.json");

const EXEMPT = new Set([
    "modules/shell.js",
    "modules/interact.js",
    "modules/window-controls.js",
    "modules/desktop-settings.js",
]);

const JS_RULES = {
    // Asking what the device is, not how much room there is or what the pointer can do
    deviceCheck: /\bisMobileLayout\s*\(|dataset\.mobile\b|data-mobile|maxTouchPoints|navigator\.userAgent|\((?:any-)?pointer:\s*(?:coarse|fine)\)|\((?:any-)?hover:\s*(?:none|hover)\)/g,
    // Placing things by the window's size by hand: use interact.place / shell.viewport
    windowSize: /\binner(?:Width|Height)\b/g,
    // Interactions a finger can't make: use interact.onSecondary, onHover, onDoubleTap,
    // armConfirm and their siblings. A finger never leaves a button the way a mouse does, and
    // a double tap sends no dblclick on every browser
    mouseOnly: /addEventListener\(\s*["'](?:contextmenu|mouseenter|mouseover|mouseleave|mouseout|dblclick)["']|\bon(?:contextmenu|mouseenter|mouseover|mouseleave|mouseout|dblclick)\s*=/gi,
    // Drags a finger can't make: a moving finger sends no mousemove. Use pointer events, and
    // interact.pressDrag where the page scrolls under the item
    mouseDrag: /addEventListener\(\s*["'](?:mousemove|mouseup)["']|\bon(?:mousemove|mouseup)\s*=/gi,
    // Presses read from the mouse: a finger's mousedown only comes after it lifts, and never
    // for a scroll. Use pointerdown or click, interact.onBackdrop for a modal's backdrop, and
    // interact.onMouseButton where the physical button is the point (middle click, binding)
    mousePress: /addEventListener\(\s*["']mousedown["']|\bonmousedown\s*=/gi,
    // The old mobile mode's own helpers and markup
    mobileMode: /\b(?:open|close)MobileRightPanel\b|mobile-(?:right-open|publish-mode|publish-tray|panel-backdrop|drawer-back|drag-handle)/g,
};

const CSS_RULES = {
    deviceCheck: /data-mobile/g,
    // Asking the window's size or shape: ask html[data-layout] or html[data-room] (shell.js),
    // or size the component with a container query. The header spans the window, so its own
    // rules may, marked on the @media line with a comment saying so
    windowQuery: /@media[^{]*\((?:min-|max-)?(?:device-)?(?:width|height|aspect-ratio|orientation)\s*:(?![^{]*\{[^\n]*the header spans the window)/g,
    mobileMode: /mobile-(?:right-open|publish-mode|publish-tray|panel-backdrop|drawer-back|drag-handle)/g,
};

function files() {
    const out = ["app.js", "index.html"];
    for (const name of fs.readdirSync(path.join(ROOT, "modules")).sort()) {
        if (!name.endsWith(".js")) continue;
        if (name.endsWith("-devtool.js")) continue;
        out.push("modules/" + name);
    }
    for (const name of fs.readdirSync(path.join(ROOT, "css")).sort()) {
        if (name.endsWith(".css")) out.push("css/" + name);
    }
    return out.filter(f => !EXEMPT.has(f));
}

// { file: { rule: count } }, only the counts above zero
function scan() {
    const result = {};
    for (const file of files()) {
        const text = fs.readFileSync(path.join(ROOT, file), "utf8");
        const rules = file.endsWith(".css") ? CSS_RULES : JS_RULES;
        for (const [rule, re] of Object.entries(rules)) {
            const n = (text.match(re) || []).length;
            if (n) (result[file] ||= {})[rule] = n;
        }
    }
    return result;
}

// Where in file a rule matches, for a failure message that says what to fix
function locate(file, rule) {
    const rules = file.endsWith(".css") ? CSS_RULES : JS_RULES;
    const re = new RegExp(rules[rule].source, rules[rule].flags.replace("g", ""));
    return fs.readFileSync(path.join(ROOT, file), "utf8")
        .split(/\r?\n/)
        .map((line, i) => (re.test(line) ? `  ${file}:${i + 1}  ${line.trim().slice(0, 120)}` : null))
        .filter(Boolean);
}

function readBaseline() {
    return JSON.parse(fs.readFileSync(BASELINE, "utf8"));
}

function writeBaseline() {
    const counts = scan();
    fs.writeFileSync(BASELINE, JSON.stringify(counts, null, 2) + "\n");
    const total = Object.values(counts).reduce((sum, c) => sum + Object.values(c).reduce((a, b) => a + b, 0), 0);
    console.log(`mobile baseline: ${total} left across ${Object.keys(counts).length} files`);
}

if (require.main === module) {
    if (process.argv.includes("--write")) writeBaseline();
    else console.log(JSON.stringify(scan(), null, 2));
}

module.exports = { scan, locate, readBaseline, JS_RULES, CSS_RULES };
