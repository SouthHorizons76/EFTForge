/* eslint-env node */
// Account sync (modules/account-sync.js) between devices, against an in-memory server that
// follows routers/account_sync.py's protocol: per account versions, tombstones, a whole-state
// answer for since 0 or a device ahead of the server, and the rows a request wrote left out.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const plain = value => JSON.parse(JSON.stringify(value));
const source = fs.readFileSync(path.join(__dirname, "../modules/account-sync.js"), "utf8");

function makeServer() {
    const accounts = new Map();   // client id -> {version, items: Map("c|id" -> {c, id, data, deleted, version})}
    const codes = new Map();      // code -> client id
    const server = {
        accounts,
        handle(path, body, clientId) {
            if (path === "/profile/sync") return server.sync(clientId, body);
            if (path === "/profile/link/code") {
                const code = "ABCD-EFGH";
                codes.set(code, clientId);
                return { code, expires_in: 300 };
            }
            if (path === "/profile/link/redeem") {
                const id = codes.get(body.code);
                if (!id) return { status: 404, detail: "invalid_code" };
                codes.delete(body.code);
                return { account_id: id };
            }
            if (path === "/profile/link/merge") return { builds: 0, comments: 0 };
            if (path === "/profile/rekey") {
                if (accounts.has(clientId)) {
                    accounts.set(body.new_id, accounts.get(clientId));
                    accounts.delete(clientId);
                }
                return { builds: 0, comments: 0, synced: true };
            }
            return { status: 404, detail: "not_found" };
        },
        sync(clientId, { since, changes }) {
            let acct = accounts.get(clientId);
            const written = new Set();
            if (changes.length && !acct && changes.some(ch => !ch.deleted)) {
                acct = { version: 0, items: new Map() };
                accounts.set(clientId, acct);
            }
            if (changes.length && acct) {
                const v = ++acct.version;
                for (const ch of changes) {
                    const key = `${ch.c}|${ch.id}`;
                    const row = acct.items.get(key);
                    if (ch.deleted) {
                        if (!row || row.deleted) continue;
                        Object.assign(row, { data: null, deleted: true, version: v });
                    } else {
                        const text = JSON.stringify(ch.data);
                        if (row && !row.deleted && row.data === text) continue;
                        acct.items.set(key, { c: ch.c, id: ch.id, data: text, deleted: false, version: v });
                    }
                    written.add(key);
                }
            }
            const version = acct ? acct.version : 0;
            const reset = since > version;
            const rows = acct ? [...acct.items.values()] : [];
            const out = rows
                .filter(r => (reset || since === 0 ? !r.deleted : r.version > since))
                .filter(r => !written.has(`${r.c}|${r.id}`))
                .sort((a, b) => a.version - b.version)
                .map(r => ({ c: r.c, id: r.id, data: r.deleted ? null : JSON.parse(r.data) }));
            return { version, reset: reset || since === 0, changes: out, rejected: [] };
        },
        live(clientId, c) {
            const acct = accounts.get(clientId);
            if (!acct) return [];
            return [...acct.items.values()].filter(r => r.c === c && !r.deleted).map(r => r.id).sort();
        },
    };
    return server;
}

function makeDevice(server, clientId = crypto.randomUUID()) {
    const store = new Map([["eftforge_client_id", clientId]]);
    const localStorage = {
        getItem: k => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: k => store.delete(k),
    };
    const EFTForge = {
        config: { API_BASE: "" },
        lang: { t: k => k },
        api: { getClientId: () => store.get("eftforge_client_id"), newClientId: () => crypto.randomUUID() },
    };
    const noop = () => 0;
    const ctx = vm.createContext({
        window: { EFTForge, addEventListener: noop, dispatchEvent: noop },
        EFTForge,
        document: { readyState: "complete", hidden: false, addEventListener: noop },
        navigator: {},
        localStorage,
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
        setTimeout: noop,
        clearTimeout: noop,
        setInterval: noop,
        console,
        fetch: async (url, init) => {
            const answer = server.handle(url, JSON.parse(init.body), init.headers["X-Client-ID"]);
            const status = answer.status || 200;
            const body = JSON.parse(JSON.stringify(answer.status ? { detail: answer.detail } : answer));
            return { ok: status < 400, status, json: async () => body };
        },
    });
    vm.runInContext(source, ctx);
    const sync = EFTForge.accountSync;
    const read = (k, fallback) => JSON.parse(localStorage.getItem(k) || "null") ?? fallback;
    return {
        sync,
        store,
        id: () => store.get("eftforge_client_id"),
        builds: () => read("eftforge_builds", { builds: [] }).builds,
        buildIds: () => read("eftforge_builds", { builds: [] }).builds.map(b => b.id).sort(),
        setBuilds: list => localStorage.setItem("eftforge_builds", JSON.stringify({ version: 1, builds: list })),
        favorites: () => [...read("eftforge_favorites", [])].sort(),
        setFavorites: list => localStorage.setItem("eftforge_favorites", JSON.stringify(list)),
        profile: () => read("eftforge_user_profile", null),
        setProfile: p => localStorage.setItem("eftforge_user_profile", JSON.stringify(p)),
        presets: () => read("eftforge_arena_presets", []),
        setPresets: list => localStorage.setItem("eftforge_arena_presets", JSON.stringify(list)),
        published: () => [...read("eftforge_published_ids", [])].sort(),
    };
}

const GUN = "5447a9cd4bdc2dbd208b4567";
const FAV_A = "a".repeat(24);
const FAV_B = "b".repeat(24);
const build = (id, name = id, extra = {}) => ({ id, name, gunId: GUN, gunName: "M4A1", savedAt: 1, tags: [], code: `F1${id}`, ...extra });

test("a device that turns sync on uploads what it has", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    a.setBuilds([build("b1"), build("b2")]);
    a.setFavorites([FAV_A]);
    a.setProfile({ username: "Alice", avatar_url: "" });
    a.setPresets([{ id: "p1", name: "Rush", classId: "cls1", savedAt: 1, loadout: { weapons: {} } }]);

    assert.deepEqual(plain(await a.sync.enable()), { ok: true });
    assert.deepEqual(server.live(a.id(), "builds"), ["b1", "b2"]);
    assert.deepEqual(server.live(a.id(), "favorites"), [FAV_A]);
    assert.deepEqual(server.live(a.id(), "profile"), ["me"]);
    assert.deepEqual(server.live(a.id(), "arena"), ["p1"]);
});

test("linking merges both devices into the account, and the account's copy wins a clash", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    a.setBuilds([build("b1", "From A"), build("shared", "A's version")]);
    a.setFavorites([FAV_A]);
    a.setProfile({ username: "Alice", avatar_url: "" });
    await a.sync.enable();

    const b = makeDevice(server);
    const ownId = b.id();
    b.setBuilds([build("b9", "From B"), build("shared", "B's version")]);
    b.setFavorites([FAV_B]);
    b.setProfile({ username: "Bob", avatar_url: "" });

    const code = (await a.sync.createLinkCode()).code;
    const steps = [];
    const accountId = await b.sync.resolveAccount(code);
    assert.equal(accountId, a.id());
    const result = await b.sync.joinAccount(accountId, step => steps.push(step));
    assert.equal(result.ok, true);

    assert.notEqual(b.id(), ownId);
    assert.equal(b.id(), a.id());
    assert.deepEqual(b.buildIds(), ["b1", "b9", "shared"]);
    assert.equal(b.builds().find(x => x.id === "shared").name, "A's version");
    assert.deepEqual(b.favorites(), [FAV_A, FAV_B].sort());
    assert.equal(b.profile().username, "Alice");
    assert.deepEqual(steps.filter((s, i) => s !== steps[i - 1]), ["download", "merge", "apply", "upload", "community", "switch", "done"]);
    assert.equal(b.sync.isOn(), true);

    // The first device picks up what the second brought
    await a.sync.syncNow();
    assert.deepEqual(a.buildIds(), ["b1", "b9", "shared"]);
    assert.deepEqual(a.favorites(), [FAV_A, FAV_B].sort());
});

test("edits and deletes travel both ways, and the latest edit wins", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    a.setBuilds([build("b1"), build("b2")]);
    await a.sync.enable();
    const b = makeDevice(server);
    await b.sync.joinAccount(a.id());

    // Deleted on A
    a.setBuilds(a.builds().filter(x => x.id !== "b2"));
    await a.sync.syncNow();
    await b.sync.syncNow();
    assert.deepEqual(b.buildIds(), ["b1"]);

    // Both rename b1; B syncs last, so B's name is the one everyone ends with
    a.setBuilds(a.builds().map(x => ({ ...x, name: "A rename" })));
    b.setBuilds(b.builds().map(x => ({ ...x, name: "B rename" })));
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.sync.syncNow();
    assert.equal(a.builds()[0].name, "B rename");
    assert.equal(b.builds()[0].name, "B rename");

    // A favorite removed on B leaves A too
    b.setFavorites([FAV_A]);
    await b.sync.syncNow();
    await a.sync.syncNow();
    assert.deepEqual(a.favorites(), [FAV_A]);
    b.setFavorites([]);
    await b.sync.syncNow();
    await a.sync.syncNow();
    assert.deepEqual(a.favorites(), []);
});

test("a synced build that is published is marked published here too", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    await a.sync.enable();
    const b = makeDevice(server);
    await b.sync.joinAccount(a.id());

    a.setBuilds([build("b1", "b1", { publishedId: 42 })]);
    await a.sync.syncNow();
    await b.sync.syncNow();
    assert.deepEqual(b.published(), ["b1"]);

    a.setBuilds([build("b1")]);
    await a.sync.syncNow();
    await b.sync.syncNow();
    assert.deepEqual(b.published(), []);
});

test("when the server's copy is gone a device uploads everything again and deletes nothing", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    a.setBuilds([build("b1"), build("b2")]);
    await a.sync.enable();
    server.accounts.delete(a.id());

    assert.deepEqual(plain(await a.sync.syncNow()), { ok: true });
    assert.deepEqual(a.buildIds(), ["b1", "b2"]);
    assert.deepEqual(server.live(a.id(), "builds"), ["b1", "b2"]);
});

test("invalid items from the server never reach the local stores", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    await a.sync.enable();
    const acct = server.accounts.get(a.id()) || { version: 0, items: new Map() };
    server.accounts.set(a.id(), acct);
    acct.version++;
    acct.items.set("builds|evil", { c: "builds", id: "evil", data: JSON.stringify({ id: "other", name: "x", gunId: GUN, code: "c" }), deleted: false, version: acct.version });
    acct.items.set("favorites|nope", { c: "favorites", id: "<img>", data: "1", deleted: false, version: acct.version });
    await a.sync.syncNow();
    assert.deepEqual(a.buildIds(), []);
    assert.deepEqual(a.favorites(), []);
});

test("a wrong code is refused and the device keeps its own account", async () => {
    const server = makeServer();
    const b = makeDevice(server);
    const own = b.id();
    await assert.rejects(b.sync.resolveAccount("ZZZZ-ZZZZ"), err => b.sync.errorKey(err) === "invalid_code");
    await assert.rejects(b.sync.resolveAccount(own), err => b.sync.errorKey(err) === "same_account");
    assert.equal(b.id(), own);
});

test("signing other devices out moves this one to a new id and leaves the others on their own", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    a.setBuilds([build("b1")]);
    await a.sync.enable();
    const b = makeDevice(server);
    await b.sync.joinAccount(a.id());
    const oldId = a.id();

    await a.sync.rekey();
    assert.notEqual(a.id(), oldId);
    assert.deepEqual(server.live(a.id(), "builds"), ["b1"]);

    // No other device is left, so sync rests until it's turned on or linked again
    assert.equal(a.sync.isOn(), false);
    assert.equal(a.sync.isLinked(), false);
    a.setBuilds([...a.builds(), build("b2")]);
    assert.deepEqual(plain(await a.sync.enable()), { ok: true });
    assert.deepEqual(server.live(a.id(), "builds"), ["b1", "b2"]);

    // B, still on the old id, keeps what it has and no longer sees A's changes
    assert.deepEqual(plain(await b.sync.syncNow()), { ok: true });
    assert.deepEqual(b.buildIds(), ["b1"]);
    assert.deepEqual(server.live(oldId, "builds"), ["b1"]);
});

test("sync stays off until it is turned on", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    a.setBuilds([build("b1")]);
    assert.deepEqual(plain(await a.sync.syncNow()), { ok: false, error: "off" });
    assert.equal(server.accounts.size, 0);
    await a.sync.enable();
    a.sync.disable();
    a.setBuilds([build("b1"), build("b2")]);
    assert.deepEqual(plain(await a.sync.syncNow()), { ok: false, error: "off" });
    assert.deepEqual(server.live(a.id(), "builds"), ["b1"]);
});

test("a device counts as linked only once it joined an account or its code was used", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    await a.sync.enable();
    assert.equal(a.sync.isOn(), true);
    assert.equal(a.sync.isLinked(), false);

    const b = makeDevice(server);
    assert.equal(b.sync.isLinked(), false);
    await b.sync.joinAccount(a.id());
    assert.equal(b.sync.isLinked(), true);

    a.sync.markLinked();
    assert.equal(a.sync.isLinked(), true);
    // Still linked after syncing
    await a.sync.syncNow();
    assert.equal(a.sync.isLinked(), true);
});

test("connected mode's read only answer gets its own message", () => {
    const a = makeDevice(makeServer());
    assert.equal(a.sync.errorKey(new Error("dev_connected_read_only")), "dev_read_only");
});

test("when a sync's end event goes out the status no longer says it's running", async () => {
    const server = makeServer();
    const a = makeDevice(server);
    const seen = [];
    a.sync.onProgress(event => { if (event.type === "end") seen.push(a.sync.status().running); });
    await a.sync.enable();
    await a.sync.syncNow();
    assert.deepEqual(seen, [false, false]);

    // A failed sync too
    server.handle = () => ({ status: 500, detail: "boom" });
    const failed = plain(await a.sync.syncNow());
    assert.equal(failed.ok, false);
    assert.deepEqual(seen, [false, false, false]);
    assert.equal(a.sync.status().running, false);
});
