/* eslint-env node */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { scan, locate, readBaseline } = require("./mobile-guard.js");

const current = scan();
const baseline = readBaseline();

test("no new device checks, hand placed popups or mouse only listeners", () => {
    const grew = [];
    for (const [file, counts] of Object.entries(current)) {
        for (const [rule, n] of Object.entries(counts)) {
            const allowed = baseline[file]?.[rule] || 0;
            if (n > allowed) grew.push(`${file} ${rule}: ${n} (baseline ${allowed})\n${locate(file, rule).join("\n")}`);
        }
    }
    assert.deepEqual(grew, [], "Mobile ratchet went up. Use EFTForge.shell for layout and EFTForge.interact for input "
        + "instead of asking about the device (see the layout contract in AGENTS.md).\n" + grew.join("\n\n"));
});

test("the baseline is locked to what's left", () => {
    const shrank = [];
    for (const [file, counts] of Object.entries(baseline)) {
        for (const [rule, allowed] of Object.entries(counts)) {
            const n = current[file]?.[rule] || 0;
            if (n < allowed) shrank.push(`${file} ${rule}: ${n} (baseline ${allowed})`);
        }
    }
    assert.deepEqual(shrank, [], "Nice, fewer mobile special cases. Run `npm run mobile-baseline` to lock it in.\n"
        + shrank.join("\n"));
});
