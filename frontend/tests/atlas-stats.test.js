/* eslint-env node */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../modules/atlas-stats.js"), "utf8");
const ctx = vm.createContext({ window: {}, URLSearchParams });
vm.runInContext(source, ctx);
const s = ctx.window.EFTForge.atlasStats._test;
const plain = value => JSON.parse(JSON.stringify(value));

test("counter keys read as words, in Chinese where the word is known", () => {
    assert.equal(s.counterLabel("ExitStatus|Survived|Pmc", "en"), "Exit Status Survived Pmc");
    assert.equal(s.counterLabel("KilledPmc", "en"), "Killed Pmc");
    assert.equal(s.counterLabel("ExitStatus|Survived|Pmc", "zh"), "撤离状态 存活 PMC");
    assert.equal(s.counterLabel("SomethingNew|Pmc", "zh"), "Something New PMC");
});

test("metrics group by their prefix, plain ones under the overview", () => {
    assert.equal(s.metricGroup("hours"), "overview");
    assert.equal(s.metricGroup("skill:Covert"), "skill");
    assert.equal(s.metricGroup("pmc:Sessions|Pmc"), "pmc");
    assert.equal(s.metricGroup("gear:Headwear:abc"), "gear");
    assert.equal(s.metricGroup("weird:x"), "overview");
});

test("ticks are round steps covering the range", () => {
    assert.deepEqual(plain(s.niceTicks(0, 97, 5)), [0, 20, 40, 60, 80, 100]);
    assert.deepEqual(plain(s.niceTicks(1.2, 1.9, 4)), [1.2, 1.4, 1.6, 1.8, 2]);
    assert.deepEqual(plain(s.niceTicks(5, 5, 5)), [5, 5.2, 5.4, 5.6, 5.8, 6]);
    assert.deepEqual(plain(s.niceTicks(NaN, 1)), []);
});

test("a point plots its median, mean, or share in percent", () => {
    const v = { kind: "v", p50: 12, mean: 15 };
    assert.equal(s.pointValue(v, "median"), 12);
    assert.equal(s.pointValue(v, "mean"), 15);
    assert.equal(s.pointValue({ kind: "s", mean: 0.25 }, "median"), 25);
    assert.equal(s.pointValue(null, "median"), null);
});

test("the x axis is the day, or days since the series began", () => {
    assert.equal(s.xOf({ day: 20500 }, 20490, "date"), 20500);
    assert.equal(s.xOf({ day: 20500 }, 20490, "day"), 10);
});

test("movement says up, down, same or new", () => {
    assert.deepEqual(plain(s.movement(3)), { kind: "up", n: 3 });
    assert.deepEqual(plain(s.movement(-2)), { kind: "down", n: 2 });
    assert.deepEqual(plain(s.movement(0)), { kind: "same", n: 0 });
    assert.deepEqual(plain(s.movement(null)), { kind: "new", n: 0 });
});

test("board values read as the board means them", () => {
    assert.equal(s.formatValue("kd", 2.5), "2.50");
    assert.equal(s.formatValue("survival", 42.25), "42.3%");
    assert.equal(s.formatValue("pmc_kills", 19755), "19,755");
    assert.equal(s.formatValue("hours", 3132.94), "3,132.9");
    assert.equal(s.formatValue("kd", null), "-");
    assert.equal(s.formatNumber(1234.6), "1,235");
    assert.equal(s.formatNumber(12.345), "12.3");
    assert.equal(s.formatNumber(0.1234), "0.12");
});

test("the address keeps only what isn't the default", () => {
    const state = { view: "trends", board: "pmc_kills", metric: "skill:Covert", series: ["pvp", "season"], days: 90 };
    const text = s.writeQuery(state);
    assert.equal(text, "?view=trends&metric=skill%3ACovert&series=pvp%2Cseason");
    assert.deepEqual(plain(s.readQuery(text)), state);
    assert.equal(s.writeQuery({ view: "boards", board: "pmc_kills", metric: "", series: [], days: 90 }), "");
    assert.equal(s.writeQuery({ view: "boards", board: "kd", metric: "", series: [], days: 90 }), "?board=kd");
    assert.deepEqual(plain(s.readQuery("?series=pvp,arena,bogus&days=7")).series, ["pvp"]);
    assert.equal(s.readQuery("?days=7").days, 90);
});
