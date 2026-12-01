/* eslint-env node */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../modules/atlas-status-page.js"), "utf8");
const ctx = vm.createContext({ window: {} });
vm.runInContext(source, ctx);
const s = ctx.window.EFTForge.atlasStatusPage._test;
const plain = value => JSON.parse(JSON.stringify(value));

test("uptime never rounds up to 100%", () => {
    assert.equal(s.formatPercent(100), "100%");
    assert.equal(s.formatPercent(99.999), "99.99%");
    assert.equal(s.formatPercent(90), "90.00%");
    assert.equal(s.formatPercent(null), "-");
    assert.equal(s.share(1, 3), "33.33%");
    assert.equal(s.share(0, 0), "-");
});

test("durations keep their two biggest units", () => {
    assert.equal(s.formatDuration(45), "45 s");
    assert.equal(s.formatDuration(8040), "2 h 14 min");
    assert.equal(s.formatDuration(3600), "1 h");
    assert.equal(s.formatDuration(90061), "1 d 1 h");
    assert.equal(s.formatDuration(0), "0 s");
    assert.equal(s.formatDuration(8040, { s: " 秒", m: " 分钟", h: " 小时", d: " 天" }), "2 小时 14 分钟");
});

test("served lookups fall into the breakdown's groups", () => {
    const sum = s.servedSummary({ live: 5, cached: 3, stale: 1, index: 2, not_found: 1, no_profile: 1,
                                  unsearchable_name: 1, rate: 2, busy: 1, session: 1, backend: 1, lookup: 1 });
    assert.deepEqual(plain(sum.groups), { live: 5, cached: 4, index: 2, notFound: 3, rate: 2, busy: 1, failed: 3 });
    assert.equal(sum.total, 20);
    assert.equal(sum.withoutGame, 6);
    assert.equal(s.servedSummary(undefined).total, 0);
});

test("answers fall into atlas_health's kinds", () => {
    assert.equal(s.kindOf("ok"), "fine");
    assert.equal(s.kindOf("not_found"), "fine");
    assert.equal(s.kindOf("busy"), "limited");
    assert.equal(s.kindOf("rate"), "limited");
    assert.equal(s.kindOf("backend"), "refused");
    assert.equal(s.kindOf("unreachable"), "unreachable");
    assert.equal(s.kindOf("session"), "lost");
    assert.equal(s.kindOf("http_500"), "failed");
});

test("rate limits are counted apart, never as errors or in the success rate", () => {
    assert.deepEqual(plain(s.providerSummary({ ok: 10, not_found: 2, busy: 3, bad_account: 1, backend: 2, session: 1, http_500: 1 })),
                     { answers: 17, errors: 4, limited: 3 });
});

test("daily bars: red with downtime, orange with a real share of errors", () => {
    const rule = { least: { refused: 3 } };
    assert.equal(s.dayTone(null, rule), "none");
    assert.equal(s.dayTone({ downtime: 30, answers: 100, errors: 0 }, rule), "down");
    assert.equal(s.dayTone({ downtime: 0, answers: 100, errors: 5 }, rule), "degraded");
    assert.equal(s.dayTone({ downtime: 0, answers: 1000, errors: 5 }, rule), "ok");
    assert.equal(s.dayTone({ downtime: 0, answers: 2, errors: 2 }, rule), "ok");
    // a day mostly rate limited: its errors are a share of the rest
    assert.equal(s.dayTone({ downtime: 0, answers: 1000, limited: 950, errors: 4 }, rule), "degraded");
});
