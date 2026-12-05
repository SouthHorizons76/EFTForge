/* eslint-env node */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../modules/atlas-docs.js"), "utf8");
const ctx = vm.createContext({ window: {} });
vm.runInContext(source, ctx);
const d = ctx.window.EFTForge.atlasDocs._test;
const plain = value => JSON.parse(JSON.stringify(value));
const of = (section, ...texts) => texts.map(text => ({ section, text }));

test("a reworded text is one change, with only its own words marked", () => {
    const changes = plain(d.diffBlocks(of("Limits", "30 a minute, 400 an hour", "same"), of("Limits", "40 a minute, 400 an hour", "same")));
    assert.deepEqual(changes, [{ section: "Limits", kind: "changed", before: "30 a minute, 400 an hour", after: "40 a minute, 400 an hour" }]);
    assert.deepEqual(plain(d.compareText("30 a minute", "40 a minute").after), [["40", true], [" a minute", false]]);
    assert.deepEqual(plain(d.compareText("\u6bcf\u5206\u949f\u4e94\u6b21", "\u6bcf\u5206\u949f\u5341\u6b21").before),
                     [["\u6bcf\u5206\u949f", false], ["\u4e94", true], ["\u6b21", false]]);
});

test("unrelated texts and whole sections are added or removed", () => {
    const before = [...of("A", "one two three", "keep"), ...of("Gone", "old text")];
    const after = [...of("A", "keep", "completely new words"), ...of("B", "a new section")];
    assert.deepEqual(plain(d.diffBlocks(before, after)).map(c => [c.section, c.kind]),
                     [["A", "removed"], ["A", "added"], ["B", "added"], ["Gone", "removed"]]);
    assert.deepEqual(plain(d.diffBlocks(after, after)), []);
});
