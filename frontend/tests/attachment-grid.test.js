/* eslint-env node */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Load the grid with just enough of a page around it to reach computeGridPositions
const stub = new Proxy(function () {}, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : stub),
    apply: () => stub,
    construct: () => stub,
});
const ctx = { document: stub, localStorage: stub, console };
ctx.window = ctx;
// A wide layout under a mouse, as shell.js would report it
const shell = { isNarrow: () => false, input: () => ({ hover: true, coarse: false }), onChange: () => () => {} };
ctx.EFTForge = { state: { slotCache: {} }, shell };
vm.createContext(ctx);
const source = fs.readFileSync(path.join(__dirname, "../modules/attachment-grid.js"), "utf8");
vm.runInContext(`${source}\n;globalThis.__computeGridPositions = computeGridPositions;`, ctx);

const slot = (id, slot_name, slot_game_name) => ({ id, slot_name, slot_game_name, has_allowed_items: true });
const node = id => ({ item: { id }, children: {} });

// The FN P90 (Scourge) and the parts issue #74 builds it with
const GUN = "6a78b7f8c2016eb33e0027cd";
const UPPER = "5cc70102e4a949035e43ba74";
const TOP_RAIL = "5cc7015ae4a949001152b4c6";
const SIDE_RAIL = "5cc70146e4a949000d73bf6b";
const SLOTS = {
    [GUN]: [
        slot("6a78b7f8c2016eb33e0027d2", "Stock", "mod_stock"),
        slot("6a78b7f8c2016eb33e0027d1", "Receiver", "mod_reciever"),
        slot("6a78b7f8c2016eb33e0027ce", "Barrel", "mod_barrel"),
        slot("6a78b7f8c2016eb33e0027cf", "Ch. Handle", "mod_charge"),
    ],
    [UPPER]: [
        slot("5cc83ab4d7f00c0012066ad5", "Mount", "mod_mount_000"),
        slot("5cc83ac0d7f00c000e257554", "Mount", "mod_mount_001"),
        slot("5cc83acbd7f00c000f5f5eda", "Mount", "mod_mount_002"),
    ],
    [TOP_RAIL]: [
        slot("5cc83b46d7f00c000d3a6b5e", "Scope", "mod_scope"),
        slot("5cc83b50d7f00c000e257555", "Front Sight", "mod_sight_front"),
        slot("5cc83b5dd7f00c000f5f5edb", "Rear Sight", "mod_sight_rear"),
    ],
    [SIDE_RAIL]: [slot("5cc70146e4a949000d73bf6d", "Tactical", "mod_tactical")],
};

// The P90 with the top rail and a side rail in the given receiver slot, laid out as the grid
// lays it out: each slot's game name to its { col, vrow }, vrow 0 being the gun's row
function layout(sideSlotId) {
    const gun = node(GUN);
    const upper = node(UPPER);
    gun.children["6a78b7f8c2016eb33e0027d1"] = upper;
    gun.children["6a78b7f8c2016eb33e0027ce"] = node("barrel");
    upper.children["5cc83ab4d7f00c0012066ad5"] = node(TOP_RAIL);
    if (sideSlotId) upper.children[sideSlotId] = node(SIDE_RAIL);
    ctx.EFTForge.state.buildTree = gun;
    const entries = [];
    (function walk(parent, depth, parentSlotName) {
        for (const s of SLOTS[parent.item.id] || []) {
            entries.push({ slot: s, parentNode: parent, depth, parentSlotName });
            if (parent.children[s.id]) walk(parent.children[s.id], depth + 1, s.slot_name);
        }
    })(gun, 0, null);
    const { positions, gunRow } = ctx.__computeGridPositions(entries);
    const out = {};
    entries.forEach((e, i) => {
        const p = positions.get(i);
        out[e.slot.slot_game_name] = p.extras ? null : { col: p.col, vrow: p.row - gunRow };
    });
    return out;
}

test("the P90's side rail slots sit either side of its receiver, whichever holds the rail (#74)", () => {
    for (const side of [null, "5cc83ac0d7f00c000e257554", "5cc83acbd7f00c000f5f5eda"]) {
        const at = layout(side);
        assert.deepEqual(at.mod_reciever, { col: 7, vrow: -1 });
        assert.deepEqual(at.mod_mount_001, { col: 6, vrow: -1 });
        assert.deepEqual(at.mod_mount_002, { col: 8, vrow: -1 });
    }
});

test("no slot is ever placed on the gun's own cells", () => {
    for (const side of [null, "5cc83ac0d7f00c000e257554", "5cc83acbd7f00c000f5f5eda"]) {
        for (const [name, at] of Object.entries(layout(side))) {
            if (at) assert.ok(!(at.vrow === 0 && at.col >= 7 && at.col <= 9), `${name} is on the gun`);
        }
    }
});

test("no slot has two position overrides, since the later one would silently win", () => {
    const keys = [...source.matchAll(/^\s+"([0-9a-f]{24}@[0-9a-f]{24}(?:#\d+)?)":/gm)].map(m => m[1]);
    const seen = new Set();
    const twice = keys.filter(k => seen.has(k) || !seen.add(k));
    assert.deepEqual(twice, []);
});
