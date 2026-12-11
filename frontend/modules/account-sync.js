window.EFTForge = window.EFTForge || {};

/* Account sync (backend routers/account_sync.py): devices that hold the same client id are one
   account, and this keeps the data a browser otherwise only kept for itself in step across
   them: saved builds, saved Arena presets, favorite attachments and the profile's name and avatar.

   Sync is opt in, per device. We remember, per collection, the hash of every item as it was
   when we last agreed with the server (the "base"). A sync sends what differs from it (new or
   changed items, and deletes for items gone from here), gets back what other devices changed
   since the version we last saw, and applies those unless the item changed here meanwhile.
   The newest write to an item wins. The first sync of a device (and any time the server asks
   us to start over) downloads everything first: the account's copy wins where both have an
   item, and whatever only this device has is uploaded. Nothing is ever deleted locally then. */

EFTForge.accountSync = (function () {
    const STATE_KEY = "eftforge_sync_state_v1";
    const LOCK_NAME = "eftforge-account-sync";
    const AUTO_DELAY_MS = 4000;          // after a local change
    const POLL_MS = 5 * 60 * 1000;       // while the page is on screen
    const FOCUS_MIN_GAP_MS = 60 * 1000;  // coming back to the tab
    const CHUNK_CHANGES = 150;
    const CHUNK_BYTES = 512 * 1024;
    const LINK_POLL_MS = 4000;

    const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
    const ITEM_RE = /^[0-9a-f]{24}$/;
    const MAX_BYTES = { builds: 32 * 1024, arena: 96 * 1024 };
    const COLLECTIONS = ["builds", "arena", "favorites", "profile"];

    const _t = (key) => EFTForge.lang.t(key);

    // ---------------------------------------------------
    // Availability
    // ---------------------------------------------------

    // Off in the desktop app's local mode (no community at all) and in the beta, which never
    // writes to the live site
    function available() {
        const cfg = EFTForge.config || {};
        return !cfg.COMMUNITY_DISABLED && !cfg.COMMUNITY_READ_ONLY;
    }

    // ---------------------------------------------------
    // Hashing
    // ---------------------------------------------------

    // cyrb53: 53 bits, plenty to tell one version of an item from another
    function _hash(str) {
        let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
        for (let i = 0; i < str.length; i++) {
            const ch = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
    }

    const _hashData = (data) => _hash(JSON.stringify(data));

    // Which account the saved state belongs to, without keeping the id itself a second time
    const _fingerprint = (clientId) => _hash("acct:" + clientId);

    // ---------------------------------------------------
    // State
    // ---------------------------------------------------

    function _emptyBase() {
        return { builds: {}, arena: {}, favorites: {}, profile: {} };
    }

    function _freshState(clientId, on) {
        return { on: !!on, linked: false, account: _fingerprint(clientId), version: 0, base: _emptyBase(), lastSync: 0, lastError: null, rejected: 0 };
    }

    function _loadState() {
        const clientId = EFTForge.api.getClientId();
        try {
            const raw = JSON.parse(localStorage.getItem(STATE_KEY) || "null");
            if (raw && typeof raw === "object" && raw.base && typeof raw.version === "number") {
                for (const c of COLLECTIONS) if (!raw.base[c] || typeof raw.base[c] !== "object") raw.base[c] = {};
                return raw;
            }
        } catch { /* start over */ }
        return _freshState(clientId, false);
    }

    function _saveState(st) {
        try { localStorage.setItem(STATE_KEY, JSON.stringify(st)); } catch { /* storage full: we retry next time */ }
    }

    function isOn() {
        return available() && _loadState().on === true;
    }

    // Linked: this device joined an account, or another device used its code. Only then do
    // the automatic syncs run and the profile dialog show the sync controls; a device that
    // turned sync on just to hand out a code that was never used stays quiet.
    function isLinked() {
        const st = _loadState();
        return available() && st.linked === true && st.account === _fingerprint(EFTForge.api.getClientId());
    }

    const _autoOn = () => isOn() && isLinked();

    function status() {
        const st = _loadState();
        return {
            on: available() && st.on === true,
            linked: isLinked(),
            firstSync: st.version === 0 || st.account !== _fingerprint(EFTForge.api.getClientId()),
            lastSync: st.lastSync || 0,
            lastError: st.lastError || null,
            rejected: st.rejected || 0,
            running: !!_running,
        };
    }

    // ---------------------------------------------------
    // Local stores
    // ---------------------------------------------------

    function _validItem(c, id, data) {
        if (c === "favorites") return typeof id === "string" && ITEM_RE.test(id) && (data === 1 || data === true);
        if (c === "profile") {
            return id === "me" && !!data && typeof data === "object" &&
                typeof data.username === "string" && data.username.length <= 60 &&
                typeof data.avatar_url === "string" && data.avatar_url.length <= 500;
        }
        if (typeof id !== "string" || !ID_RE.test(id)) return false;
        if (!data || typeof data !== "object" || Array.isArray(data) || data.id !== id) return false;
        if (typeof data.name !== "string" || data.name.length > 200) return false;
        if ("savedAt" in data && typeof data.savedAt !== "number") return false;
        if ("publishedId" in data && data.publishedId != null && !Number.isInteger(data.publishedId)) return false;
        if ("gunName" in data && (typeof data.gunName !== "string" || data.gunName.length > 200)) return false;
        if ("tags" in data && (!Array.isArray(data.tags) || data.tags.length > 10 ||
            !data.tags.every(tag => typeof tag === "string" && tag.length <= 40))) return false;
        if (c === "builds") {
            if (typeof data.gunId !== "string" || !ID_RE.test(data.gunId)) return false;
            if (typeof data.code !== "string" || !data.code || data.code.length > 20000) return false;
        } else {
            if (typeof data.classId !== "string" || !ID_RE.test(data.classId)) return false;
            if (!data.loadout || typeof data.loadout !== "object" || Array.isArray(data.loadout)) return false;
        }
        return JSON.stringify(data).length <= MAX_BYTES[c];
    }

    function _readJson(key, fallback) {
        try {
            const v = JSON.parse(localStorage.getItem(key) || "null");
            return v == null ? fallback : v;
        } catch {
            return fallback;
        }
    }

    function _readList(c) {
        if (c === "builds") {
            const raw = _readJson("eftforge_builds", null);
            return raw && raw.version === 1 && Array.isArray(raw.builds) ? raw.builds : [];
        }
        const raw = _readJson("eftforge_arena_presets", []);
        return Array.isArray(raw) ? raw : [];
    }

    function _writeList(c, list) {
        if (c === "builds") localStorage.setItem("eftforge_builds", JSON.stringify({ version: 1, builds: list }));
        else localStorage.setItem("eftforge_arena_presets", JSON.stringify(list));
    }

    /** {collection: Map(id -> {data, hash})} of everything this device holds that can sync. */
    function _readAll() {
        const out = { builds: new Map(), arena: new Map(), favorites: new Map(), profile: new Map() };
        for (const c of ["builds", "arena"]) {
            for (const item of _readList(c)) {
                if (item && _validItem(c, item.id, item) && !out[c].has(item.id)) {
                    out[c].set(item.id, { data: item, hash: _hashData(item) });
                }
            }
        }
        const favs = _readJson("eftforge_favorites", []);
        if (Array.isArray(favs)) {
            for (const id of favs) if (typeof id === "string" && ITEM_RE.test(id)) out.favorites.set(id, { data: 1, hash: "1" });
        }
        // Only once a profile was ever saved here; an untouched device takes the account's
        const rawProfile = _readJson("eftforge_user_profile", null);
        if (rawProfile && typeof rawProfile === "object") {
            const p = { username: String(rawProfile.username || ""), avatar_url: String(rawProfile.avatar_url || "") };
            if (_validItem("profile", "me", p)) out.profile.set("me", { data: p, hash: _hashData(p) });
        }
        return out;
    }

    /** Write {collection: Map(id -> data or null)} into the stores. Never notes a change. */
    function _applyLocal(ops) {
        for (const c of ["builds", "arena"]) {
            if (!ops[c] || ops[c].size === 0) continue;
            const list = _readList(c).slice();
            const at = new Map();
            list.forEach((item, i) => { if (item && typeof item.id === "string" && !at.has(item.id)) at.set(item.id, i); });
            const drop = new Set();
            const added = [];
            for (const [id, data] of ops[c]) {
                if (data === null) drop.add(id);
                else if (at.has(id)) list[at.get(id)] = data;
                else added.push(data);
            }
            added.sort((a, b) => (Number(b.savedAt) || 0) - (Number(a.savedAt) || 0));
            _writeList(c, added.concat(list.filter(item => !(item && drop.has(item.id)))));
        }
        if (ops.favorites && ops.favorites.size) {
            const favs = _readJson("eftforge_favorites", []);
            const set = new Set(Array.isArray(favs) ? favs : []);
            for (const [id, data] of ops.favorites) {
                if (data === null) set.delete(id); else set.add(id);
            }
            localStorage.setItem("eftforge_favorites", JSON.stringify([...set]));
        }
        if (ops.profile && ops.profile.has("me")) {
            const p = ops.profile.get("me");
            if (p) {
                localStorage.setItem("eftforge_user_profile", JSON.stringify({
                    username: p.username.trim().slice(0, 30),
                    avatar_url: p.avatar_url || "",
                }));
            }
        }
        if (ops.builds && ops.builds.size) _reconcilePublished(ops.builds);
    }

    // Which saved builds are published is also kept apart in eftforge_published_ids (it greys
    // out their Publish button); follow the publishedId each synced build carries
    function _reconcilePublished(buildOps) {
        const raw = _readJson("eftforge_published_ids", []);
        const published = new Set(Array.isArray(raw) ? raw : []);
        for (const [id, data] of buildOps) {
            if (data && data.publishedId) published.add(id); else published.delete(id);
        }
        localStorage.setItem("eftforge_published_ids", JSON.stringify([...published]));
    }

    // Bumped whenever a sync writes a collection, for code that caches one in memory
    const _generations = { builds: 0, arena: 0, favorites: 0, profile: 0 };
    const generation = (c) => _generations[c] || 0;

    function _announce(changed) {
        const list = COLLECTIONS.filter(c => changed[c]);
        for (const c of list) _generations[c]++;
        if (list.length) window.dispatchEvent(new CustomEvent("eftforge:account-synced", { detail: { collections: list } }));
    }

    // ---------------------------------------------------
    // Requests
    // ---------------------------------------------------

    /** An Error carrying the server's detail as its message and the HTTP status (0: no answer). */
    function _fail(message, status) {
        return Object.assign(new Error(message), { status });
    }

    async function _post(path, body, clientId) {
        let res;
        try {
            res = await fetch(`${EFTForge.config.API_BASE}${path}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Client-ID": clientId },
                body: JSON.stringify(body),
            });
        } catch {
            throw _fail("network", 0);
        }
        let json = null;
        try { json = await res.json(); } catch { /* not JSON */ }
        if (!res.ok) {
            throw _fail(json && typeof json.detail === "string" ? json.detail : `http_${res.status}`, res.status);
        }
        return json || {};
    }

    function _chunks(changes) {
        const out = [];
        let cur = [], size = 0;
        for (const ch of changes) {
            const len = JSON.stringify(ch).length;
            if (cur.length && (cur.length >= CHUNK_CHANGES || size + len > CHUNK_BYTES)) {
                out.push(cur);
                cur = [];
                size = 0;
            }
            cur.push(ch);
            size += len;
        }
        if (cur.length) out.push(cur);
        return out;
    }

    /** Send changes in chunks; returns {version, remote, rejected, reset}. */
    async function _push(clientId, since, changes, progress) {
        const chunks = _chunks(changes);
        if (!chunks.length) chunks.push([]);
        const remote = [];
        const rejected = new Set();
        let version = since, reset = false, sent = 0;
        for (const chunk of chunks) {
            progress("upload", { done: sent, total: changes.length });
            const r = await _post("/profile/sync", { since: version, changes: chunk }, clientId);
            sent += chunk.length;
            if (r.reset && version > 0) reset = true;
            version = typeof r.version === "number" ? r.version : version;
            for (const ch of r.changes || []) remote.push(ch);
            for (const rej of r.rejected || []) rejected.add(`${rej.c}|${rej.id}`);
        }
        progress("upload", { done: sent, total: changes.length });
        return { version, remote, rejected, reset };
    }

    function _toChange(c, id, item) {
        return item ? { c, id, data: item.data } : { c, id, deleted: true };
    }

    // ---------------------------------------------------
    // Sync
    // ---------------------------------------------------

    /** The first sync of a device: the account's copy first, then what only we have. */
    async function _firstSync(clientId, st, progress) {
        progress("download");
        const r = await _post("/profile/sync", { since: 0, changes: [] }, clientId);

        progress("merge");
        const cur = _readAll();
        const ops = { builds: new Map(), arena: new Map(), favorites: new Map(), profile: new Map() };
        const base = _emptyBase();
        const server = { builds: new Map(), arena: new Map(), favorites: new Map(), profile: new Map() };
        for (const ch of r.changes || []) {
            if (!COLLECTIONS.includes(ch.c) || ch.data == null || !_validItem(ch.c, ch.id, ch.data)) continue;
            server[ch.c].set(ch.id, ch.data);
        }
        const uploads = [];
        for (const c of COLLECTIONS) {
            for (const [id, data] of server[c]) {
                const hash = _hashData(data);
                const mine = cur[c].get(id);
                if (!mine || (c !== "favorites" && mine.hash !== hash)) ops[c].set(id, data);
                base[c][id] = c === "favorites" ? "1" : hash;
            }
            for (const [id, item] of cur[c]) {
                if (server[c].has(id)) continue;
                uploads.push(_toChange(c, id, item));
                base[c][id] = item.hash;
            }
        }

        progress("apply");
        _applyLocal(ops);

        let version = typeof r.version === "number" ? r.version : 0;
        let rejected = 0;
        if (uploads.length) {
            const pushed = await _push(clientId, version, uploads, progress);
            version = pushed.version;
            rejected = pushed.rejected.size;
            // Whatever another device changed in the meantime
            const late = { builds: new Map(), arena: new Map(), favorites: new Map(), profile: new Map() };
            for (const ch of pushed.remote) {
                if (!COLLECTIONS.includes(ch.c) || pushed.rejected.has(`${ch.c}|${ch.id}`)) continue;
                if (ch.data !== null && !_validItem(ch.c, ch.id, ch.data)) continue;
                late[ch.c].set(ch.id, ch.data);
            }
            _applyLocal(late);
            for (const c of COLLECTIONS) {
                for (const [id, data] of late[c]) {
                    if (data === null) delete base[c][id];
                    else base[c][id] = c === "favorites" ? "1" : _hashData(data);
                    ops[c].set(id, data);
                }
            }
        }

        const changed = {};
        for (const c of COLLECTIONS) changed[c] = ops[c].size > 0;
        return { state: { ...st, version, base, lastSync: Date.now(), lastError: null, rejected }, changed };
    }

    /** One sync for the given account; returns the new state and what changed here. */
    async function _syncOnce(clientId, st, progress) {
        progress("prepare");
        if (st.version === 0) return _firstSync(clientId, st, progress);

        const snap = _readAll();
        const changes = [];
        for (const c of COLLECTIONS) {
            for (const [id, item] of snap[c]) {
                if (st.base[c][id] !== item.hash) changes.push(_toChange(c, id, item));
            }
            for (const id of Object.keys(st.base[c])) {
                if (!snap[c].has(id)) changes.push(_toChange(c, id, null));
            }
        }

        const pushed = await _push(clientId, st.version, changes, progress);
        if (pushed.reset) {
            // The server's copy was moved, emptied or folded past what we last saw: start over
            // from it, which never deletes anything here
            return _firstSync(clientId, { ...st, version: 0, base: _emptyBase() }, progress);
        }

        progress("apply");
        const cur = _readAll();
        const base = { builds: { ...st.base.builds }, arena: { ...st.base.arena }, favorites: { ...st.base.favorites }, profile: { ...st.base.profile } };
        for (const ch of changes) {
            if (ch.deleted) delete base[ch.c][ch.id];
            else base[ch.c][ch.id] = snap[ch.c].get(ch.id).hash;
        }
        const ops = { builds: new Map(), arena: new Map(), favorites: new Map(), profile: new Map() };
        for (const ch of pushed.remote) {
            if (!COLLECTIONS.includes(ch.c) || typeof ch.id !== "string") continue;
            const key = `${ch.c}|${ch.id}`;
            if (pushed.rejected.has(key)) continue;
            // Changed here while the request was out: ours goes up next time and wins
            const before = snap[ch.c].get(ch.id), now = cur[ch.c].get(ch.id);
            if ((before ? before.hash : null) !== (now ? now.hash : null)) continue;
            if (ch.data !== null && !_validItem(ch.c, ch.id, ch.data)) continue;
            ops[ch.c].set(ch.id, ch.data);
        }
        _applyLocal(ops);
        for (const c of COLLECTIONS) {
            for (const [id, data] of ops[c]) {
                if (data === null) delete base[c][id];
                else base[c][id] = c === "favorites" ? "1" : _hashData(data);
            }
        }

        // Anything edited while we were out goes up next round
        let editedMeanwhile = false;
        for (const c of COLLECTIONS) {
            if (snap[c].size !== cur[c].size) { editedMeanwhile = true; break; }
            for (const [id, item] of cur[c]) {
                const before = snap[c].get(id);
                if (!before || before.hash !== item.hash) { editedMeanwhile = true; break; }
            }
            if (editedMeanwhile) break;
        }
        if (editedMeanwhile) schedule();

        const changed = {};
        for (const c of COLLECTIONS) changed[c] = ops[c].size > 0;
        return {
            state: { ...st, version: pushed.version, base, lastSync: Date.now(), lastError: null, rejected: pushed.rejected.size },
            changed,
        };
    }

    // Progress listeners: the profile dialog follows every sync, including the automatic ones
    const _listeners = new Set();
    function onProgress(fn) {
        _listeners.add(fn);
        return () => _listeners.delete(fn);
    }
    function _emit(event) {
        for (const fn of _listeners) {
            try { fn(event); } catch (e) { console.warn("account sync listener:", e); }
        }
    }

    function _withLock(fn) {
        // One sync at a time across this browser's tabs, where the browser can tell us
        if (navigator.locks && typeof navigator.locks.request === "function") {
            return navigator.locks.request(LOCK_NAME, fn);
        }
        return fn();
    }

    let _running = null;
    let _again = false;   // asked for while one was running: run once more after it
    let _backoffUntil = 0;
    let _failures = 0;

    /** Sync now. Resolves to {ok, error?}. */
    function syncNow(progress) {
        if (!isOn()) return Promise.resolve({ ok: false, error: "off" });
        if (_running) {
            _again = true;
            return _running;
        }
        const report = (step, info) => {
            _emit({ type: "step", step, info: info || null });
            if (progress) progress(step, info || null);
        };
        _running = (async () => {
            _emit({ type: "start" });
            let outcome;
            try {
                const result = await _withLock(async () => {
                    const clientId = EFTForge.api.getClientId();
                    let st = _loadState();
                    if (!st.on) return null;
                    if (st.account !== _fingerprint(clientId)) st = _freshState(clientId, true);
                    const out = await _syncOnce(clientId, st, report);
                    // Turned off or moved to another account while we were out: leave it be
                    const latest = _loadState();
                    if (!latest.on || EFTForge.api.getClientId() !== clientId) return out;
                    _saveState(out.state);
                    return out;
                });
                _failures = 0;
                _backoffUntil = 0;
                report("done");
                if (result) _announce(result.changed);
                outcome = { ok: true };
            } catch (err) {
                const error = _errorKey(err);
                _failures++;
                const wait = err && err.status === 429 ? 3 * 60 * 1000 : Math.min(10 * 60 * 1000, 15000 * 2 ** Math.min(_failures, 6));
                _backoffUntil = Date.now() + wait;
                const st = _loadState();
                st.lastError = error;
                _saveState(st);
                outcome = { ok: false, error };
            }
            // Done before the end event goes out, so whatever redraws on it reads "not running"
            _running = null;
            _emit({ type: "end", ...outcome });
            if (_again) {
                _again = false;
                schedule();
            }
            return outcome;
        })();
        return _running;
    }

    function _errorKey(err) {
        const msg = (err && err.message) || "";
        if (err && err.name === "QuotaExceededError") return "storage_full";
        if (msg === "network") return "network";
        if (msg === "rate_limited") return "rate_limited";
        if (msg === "sync_storage_full") return "server_full";
        if (msg === "invalid_code") return "invalid_code";
        if (msg === "same_account") return "same_account";
        if (msg === "banned") return "banned";
        if (msg === "account_id_in_use") return "in_use";
        if (msg === "invalid_account_id") return "invalid_account_id";
        if (msg === "dev_connected_read_only") return "dev_read_only";
        return "failed";
    }

    function errorText(key) {
        const text = _t(`sync.err.${key}`);
        return text && text !== `sync.err.${key}` ? text : _t("sync.err.failed");
    }

    // ---------------------------------------------------
    // Automatic syncs
    // ---------------------------------------------------

    let _timer = null;

    /** A store changed here: sync a few seconds later, once the edits settle. */
    function noteChange() {
        if (!_autoOn()) return;
        schedule();
    }

    function schedule(delay = AUTO_DELAY_MS) {
        if (!_autoOn()) return;
        clearTimeout(_timer);
        const wait = Math.max(delay, _backoffUntil - Date.now());
        _timer = setTimeout(() => {
            _timer = null;
            if (document.hidden && delay >= AUTO_DELAY_MS) {
                // Not on screen: the edit still goes up, a bit later
                _timer = setTimeout(() => syncNow(), 30000);
                return;
            }
            syncNow();
        }, wait);
    }

    function _start() {
        if (!available()) return;
        if (_autoOn()) schedule(2500);
        setInterval(() => {
            if (!document.hidden && _autoOn() && Date.now() >= _backoffUntil) syncNow();
        }, POLL_MS);
        document.addEventListener("visibilitychange", () => {
            if (document.hidden || !_autoOn()) return;
            const st = _loadState();
            if (Date.now() - (st.lastSync || 0) > FOCUS_MIN_GAP_MS) schedule(500);
        });
        window.addEventListener("online", () => { if (_autoOn()) schedule(1000); });
        // A sync in another tab of this browser changed the saved state: redraw what shows it
        window.addEventListener("storage", e => { if (e.key === STATE_KEY) _emit({ type: "state" }); });
    }

    // ---------------------------------------------------
    // Turning sync on and off
    // ---------------------------------------------------

    /** Turn sync on for this device and run its first sync. */
    function enable(progress) {
        if (!available()) return Promise.resolve({ ok: false, error: "off" });
        const clientId = EFTForge.api.getClientId();
        const st = _loadState();
        _saveState(st.account === _fingerprint(clientId) ? { ...st, on: true } : _freshState(clientId, true));
        return syncNow(progress);
    }

    /** Stop syncing this device. The account's copy and this device's data both stay. */
    function disable() {
        clearTimeout(_timer);
        const st = _loadState();
        st.on = false;
        _saveState(st);
        _emit({ type: "end", ok: true });
    }

    // ---------------------------------------------------
    // Linking
    // ---------------------------------------------------

    /** Another device used this one's code: it's part of a linked account from now on. */
    function markLinked() {
        const st = _loadState();
        _saveState({ ...st, on: true, linked: true });
        _emit({ type: "end", ok: true });
    }

    /** This device shows a code another device types in. Resolves to {code, expiresIn}. */
    async function createLinkCode() {
        const r = await _post("/profile/link/code", {}, EFTForge.api.getClientId());
        return { code: r.code, expiresIn: r.expires_in };
    }

    async function linkCodeStatus() {
        return _post("/profile/link/status", {}, EFTForge.api.getClientId());
    }

    /** Trade a code (or an account id pasted as is) for the account's id. */
    async function resolveAccount(input) {
        const text = String(input || "").trim();
        const asId = text.toLowerCase();
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(asId)) {
            if (asId === EFTForge.api.getClientId().toLowerCase()) throw _fail("same_account", 400);
            return asId;
        }
        const r = await _post("/profile/link/redeem", { code: text }, EFTForge.api.getClientId());
        return String(r.account_id || "");
    }

    /**
     * Join this device to the account `accountId`: merge its saved data with this device's,
     * move this device's community builds and comments into it, then switch to it.
     * `progress(step, info)` follows the steps; resolves to {ok, notes} or throws.
     */
    function joinAccount(accountId, progress) {
        const report = (step, info) => { if (progress) progress(step, info || null); };
        return _withLock(async () => {
            const ownId = EFTForge.api.getClientId();
            if (accountId === ownId) throw _fail("same_account", 400);

            // The saved data first, so a failure later never leaves this device's builds behind
            const out = await _firstSync(accountId, _freshState(accountId, true), report);

            report("community");
            const notes = [];
            const profile = _readJson("eftforge_user_profile", null) || {};
            try {
                const moved = await _post("/profile/link/merge", {
                    account_id: accountId,
                    username: profile.username || null,
                    avatar_url: profile.avatar_url || null,
                }, ownId);
                notes.push({ key: "moved", builds: moved.builds || 0, comments: moved.comments || 0 });
            } catch (err) {
                // A banned id's builds stay with it; the rest of the link still goes ahead
                if (err && err.message === "banned") notes.push({ key: "bannedSkipped" });
                else throw err;
            }

            report("switch");
            localStorage.setItem("eftforge_client_id", accountId);
            _saveState({ ...out.state, on: true, linked: true });
            _announce({ builds: true, arena: true, favorites: true, profile: true });
            _emit({ type: "end", ok: true });
            report("done");
            return { ok: true, notes };
        });
    }

    /**
     * Move the account to a new id, so every other device holding the old one is left out.
     * Resolves to {ok} or throws.
     */
    function rekey(progress) {
        const report = (step) => { if (progress) progress(step, null); };
        return _withLock(async () => {
            const oldId = EFTForge.api.getClientId();
            const newId = EFTForge.api.newClientId();
            report("rekey");
            await _post("/profile/rekey", { new_id: newId }, oldId);
            report("switch");
            localStorage.setItem("eftforge_client_id", newId);
            // The account's synced copy moved with it, so what we last saw still holds
            const st = _loadState();
            if (st.account === _fingerprint(oldId)) {
                st.account = _fingerprint(newId);
                st.linked = false;
                st.on = false;
                _saveState(st);
            }
            _emit({ type: "end", ok: true });
            report("done");
            return { ok: true };
        });
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", _start);
    else setTimeout(_start, 0);

    return {
        available,
        isOn,
        status,
        enable,
        disable,
        markLinked,
        isLinked,
        syncNow,
        noteChange,
        generation,
        onProgress,
        errorText,
        errorKey: _errorKey,
        createLinkCode,
        linkCodeStatus,
        resolveAccount,
        joinAccount,
        rekey,
        LINK_POLL_MS,
    };
})();

/* The sync panel in the profile dialog, and the dialogs for linking a device and for moving
   the account to a new id. Every flow lists its steps and marks the one it's on. */

(function () {
    const sync = EFTForge.accountSync;
    const _t = (key) => EFTForge.lang.t(key);

    const COLORS = { pending: "#555", active: "#f5c542", done: "#4CAF50", failed: "#c0392b" };

    /** A list of steps; `at(step, info)` marks one active and every step before it done. */
    function _stepList(container, planned) {
        const steps = planned.map(key => ({ key, state: "pending", detail: "" }));
        container.style.display = "flex";

        function render() {
            container.innerHTML = steps.map(s => {
                const color = COLORS[s.state];
                const marker = s.state === "pending"
                    ? `border:1px solid ${color};background:transparent;`
                    : `border:1px solid ${color};background:${color};`;
                const text = s.state === "pending" ? "#777" : s.state === "active" ? "#eee" : "#aaa";
                return `<div style="display:flex;align-items:center;gap:8px;font-size:12px;line-height:1.5;">
                    <span style="width:8px;height:8px;border-radius:2px;flex-shrink:0;${marker}"></span>
                    <span style="color:${text};">${escapeHtml(_t(`sync.step.${s.key}`))}${s.detail ? ` <span style="color:#777;">${escapeHtml(s.detail)}</span>` : ""}</span>
                </div>`;
            }).join("");
        }

        function at(key, info) {
            let i = steps.findIndex(s => s.key === key);
            if (i === -1) {
                steps.push({ key, state: "pending", detail: "" });
                i = steps.length - 1;
            }
            steps.forEach((s, j) => {
                if (j < i) { s.state = "done"; s.detail = s.key === "upload" ? s.detail : ""; }
                else if (j === i) s.state = "active";
                else s.state = "pending";
            });
            if (info && typeof info.total === "number") steps[i].detail = info.total ? `${info.done}/${info.total}` : "";
            render();
        }

        function finish() {
            steps.forEach(s => { if (s.state !== "pending" || s.key !== "upload") s.state = "done"; });
            // An upload with nothing to send never ran: leave it out
            for (let i = steps.length - 1; i >= 0; i--) if (steps[i].state === "pending") steps.splice(i, 1);
            render();
        }

        function fail() {
            const active = steps.find(s => s.state === "active");
            if (active) active.state = "failed";
            render();
        }

        render();
        return { at, finish, fail };
    }

    function _ago(ms) {
        const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
        if (s < 60) return _t("sync.justNow");
        const m = Math.round(s / 60);
        if (m < 60) return _t("sync.minutesAgo").replace("{n}", String(m));
        const h = Math.round(m / 60);
        if (h < 48) return _t("sync.hoursAgo").replace("{n}", String(h));
        return new Date(ms).toLocaleDateString();
    }

    // ---------------------------------------------------
    // Panel in the profile dialog
    // ---------------------------------------------------

    const LINK_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>`;

    function renderPanel(container) {
        if (!sync.available()) {
            container.style.display = "none";
            return;
        }
        let renderedLinked = null;
        let list = null;

        function build() {
            const linked = sync.isLinked();
            renderedLinked = linked;
            list = null;
            if (!linked) {
                // Not linked yet: all there is to do is link
                container.innerHTML = `
                    <div style="font-size:11px;color:#888;line-height:1.5;">${escapeHtml(_t("sync.about"))}</div>
                    <div class="modal-row">
                        <button id="sync-link-btn" class="modal-btn sync-link-btn">${LINK_ICON}<span>${escapeHtml(_t("sync.linkDevice"))}</span></button>
                    </div>
                `;
                container.querySelector("#sync-link-btn").addEventListener("click", () => showLinkModal());
                return;
            }
            container.innerHTML = `
                <div class="sync-toggle-row">
                    <span class="sync-toggle-label" id="sync-toggle-label">${escapeHtml(_t("sync.toggle"))}</span>
                    <button type="button" class="compare-toggle sync-toggle" id="sync-toggle" role="switch" aria-checked="false" aria-labelledby="sync-toggle-label">
                        <span class="compare-toggle-track"><span class="compare-toggle-knob"></span></span>
                    </button>
                    <span id="sync-status" class="sync-status"></span>
                </div>
                <div id="sync-steps" class="sync-steps" style="display:none;"></div>
                <div class="modal-row" style="flex-wrap:wrap;gap:6px;">
                    <button id="sync-link-btn" class="modal-btn sync-link-btn">${LINK_ICON}<span>${escapeHtml(_t("sync.linkDevice"))}</span></button>
                    <button id="sync-now-btn" class="modal-btn" style="font-size:11px;">${escapeHtml(_t("sync.syncNow"))}</button>
                    <button id="sync-rekey-btn" class="modal-btn" style="font-size:11px;margin-left:auto;border-color:#5a1a1a;color:#e07070;">${escapeHtml(_t("sync.signOutOthers"))}</button>
                </div>
            `;
            const toggle = /** @type {HTMLButtonElement} */ (container.querySelector("#sync-toggle"));
            toggle.addEventListener("click", () => {
                if (sync.isOn()) {
                    sync.disable();
                    /** @type {HTMLElement} */ (container.querySelector("#sync-steps")).style.display = "none";
                } else {
                    sync.enable();
                }
                showStatus();
            });
            container.querySelector("#sync-now-btn").addEventListener("click", () => { sync.syncNow(); showStatus(); });
            container.querySelector("#sync-link-btn").addEventListener("click", () => showLinkModal());
            container.querySelector("#sync-rekey-btn").addEventListener("click", () => showRekeyModal());
            showStatus();
        }

        function showStatus() {
            const toggle = /** @type {HTMLButtonElement | null} */ (container.querySelector("#sync-toggle"));
            const statusEl = /** @type {HTMLElement | null} */ (container.querySelector("#sync-status"));
            const nowBtn = /** @type {HTMLButtonElement | null} */ (container.querySelector("#sync-now-btn"));
            if (!toggle || !statusEl || !nowBtn) return;
            const st = sync.status();
            toggle.classList.toggle("active", st.on);
            toggle.setAttribute("aria-checked", String(st.on));
            nowBtn.disabled = !st.on || st.running;
            statusEl.classList.remove("sync-status-error");
            if (!st.on) statusEl.textContent = _t("sync.off");
            else if (st.running) statusEl.textContent = _t("sync.syncing");
            else if (st.lastError) {
                statusEl.textContent = sync.errorText(st.lastError);
                statusEl.classList.add("sync-status-error");
            } else if (st.lastSync) {
                statusEl.textContent = _t("sync.lastSynced").replace("{when}", _ago(st.lastSync)) +
                    (st.rejected ? " · " + _t("sync.someSkipped").replace("{n}", String(st.rejected)) : "");
            } else statusEl.textContent = _t("sync.notYet");
        }

        // Every sync shows here while the dialog is open, the automatic ones too; linking or
        // signing out the others swaps the whole panel
        const off = sync.onProgress(event => {
            if (!container.isConnected) { off(); return; }
            if (sync.isLinked() !== renderedLinked) {
                build();
                return;
            }
            const stepsEl = /** @type {HTMLElement | null} */ (container.querySelector("#sync-steps"));
            if (!stepsEl) return;
            if (event.type === "start") {
                list = _stepList(stepsEl, sync.status().firstSync
                    ? ["prepare", "download", "merge", "apply", "upload"]
                    : ["prepare", "upload", "apply"]);
            } else if (event.type === "step" && list) {
                if (event.step === "done") list.finish(); else list.at(event.step, event.info);
            } else if (event.type === "end") {
                if (list && !event.ok) list.fail();
                list = null;
            }
            showStatus();
        });

        // "Synced 2 min ago" moves on by itself while the dialog stays open
        const tick = setInterval(() => {
            if (!container.isConnected) {
                clearInterval(tick);
                off();
                return;
            }
            if (sync.isLinked() !== renderedLinked) build(); else showStatus();
        }, 15000);

        build();
    }

    // ---------------------------------------------------
    // Link a device
    // ---------------------------------------------------

    function showLinkModal() {
        if (typeof blockedInBeta === "function" && blockedInBeta()) return;
        const overlay = _createModalOverlay("sync-link-overlay", escapeHtml(_t("sync.linkTitle")), { maxWidth: "460px" });
        if (!overlay) return;
        overlay.style.zIndex = "1050";
        const body = document.getElementById("sync-link-overlay-body");

        body.innerHTML = `
            <div class="sync-choices">
                <button type="button" id="sync-link-show" class="sync-choice">
                    <svg class="sync-choice-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <rect x="5" y="8" width="38" height="25" rx="3"/>
                        <path d="M17 41h14M24 33v8"/>
                        <path d="M13 20.5h4M20 20.5h4M27 20.5h4M34 20.5h1"/>
                    </svg>
                    <span class="sync-choice-title">${escapeHtml(_t("sync.showCode"))}</span>
                    <span class="sync-choice-hint">${escapeHtml(_t("sync.showCodeHint"))}</span>
                </button>
                <button type="button" id="sync-link-enter" class="sync-choice">
                    <svg class="sync-choice-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <rect x="13" y="4" width="22" height="40" rx="4"/>
                        <path d="M21 38h6"/>
                        <path d="M18 16h12M18 22h12M18 28h7"/>
                    </svg>
                    <span class="sync-choice-title">${escapeHtml(_t("sync.enterCode"))}</span>
                    <span class="sync-choice-hint">${escapeHtml(_t("sync.enterCodeHint"))}</span>
                </button>
            </div>
        `;
        body.querySelector("#sync-link-show").addEventListener("click", () => _showCodeView(overlay, body));
        body.querySelector("#sync-link-enter").addEventListener("click", () => _enterCodeView(overlay, body));
    }

    /** On the device that has the account: turn sync on, show a code, wait for it to be used. */
    function _showCodeView(overlay, body) {
        body.innerHTML = `
            <div id="sync-code-box" style="display:none;flex-direction:column;align-items:center;gap:6px;padding:12px;background:#111;border:1px solid #333;border-radius:4px;">
                <div id="sync-code" style="font-size:28px;letter-spacing:4px;color:#f5c542;font-family:Bender,Arial,sans-serif;user-select:all;"></div>
                <div id="sync-code-expiry" style="font-size:11px;color:#888;"></div>
            </div>
            <div id="sync-code-steps" style="display:flex;flex-direction:column;gap:2px;"></div>
            <div id="sync-code-error" style="font-size:11px;color:${COLORS.failed};min-height:14px;"></div>
            <div class="modal-row" style="justify-content:flex-end;gap:6px;">
                <button id="sync-code-copy" class="modal-btn" style="display:none;">${escapeHtml(_t("profile.copyId"))}</button>
                <button id="sync-code-new" class="modal-btn" style="display:none;">${escapeHtml(_t("sync.newCode"))}</button>
                <button id="sync-code-close" class="modal-btn primary">${escapeHtml(_t("sync.close"))}</button>
            </div>
        `;
        const box = /** @type {HTMLElement} */ (body.querySelector("#sync-code-box"));
        const codeEl = /** @type {HTMLElement} */ (body.querySelector("#sync-code"));
        const expiryEl = /** @type {HTMLElement} */ (body.querySelector("#sync-code-expiry"));
        const errorEl = /** @type {HTMLElement} */ (body.querySelector("#sync-code-error"));
        const copyBtn = /** @type {HTMLButtonElement} */ (body.querySelector("#sync-code-copy"));
        const newBtn = /** @type {HTMLButtonElement} */ (body.querySelector("#sync-code-new"));
        let pollTimer = null, tickTimer = null;
        const stop = () => { clearTimeout(pollTimer); clearInterval(tickTimer); };
        const open = () => overlay.isConnected;

        // Sync turned on only to hand out this code goes back off if nobody used it
        const wasOn = sync.isOn();
        let used = false;
        const leave = () => {
            stop();
            if (!wasOn && !used && !sync.isLinked()) sync.disable();
        };
        body.querySelector("#sync-code-close").addEventListener("click", () => { leave(); overlay.remove(); });
        document.getElementById("sync-link-overlay-close")?.addEventListener("click", leave);
        EFTForge.interact.onBackdrop(overlay, leave);

        copyBtn.addEventListener("click", () => {
            navigator.clipboard.writeText(codeEl.textContent || "").then(() => {
                copyBtn.textContent = _t("profile.copied");
                setTimeout(() => { copyBtn.textContent = _t("profile.copyId"); }, 2000);
            }).catch(() => {});
        });

        async function run() {
            stop();
            errorEl.textContent = "";
            newBtn.style.display = "none";
            box.style.display = "none";
            copyBtn.style.display = "none";
            const planned = sync.isOn() ? [] : ["enable"];
            planned.push("code", "wait", "otherMerging", "fetch");
            const list = _stepList(/** @type {HTMLElement} */ (body.querySelector("#sync-code-steps")), planned);

            // Sync on first, so the other device finds this one's data in the account
            if (!sync.isOn()) {
                list.at("enable");
                const r = await sync.enable((step, info) => {
                    if (step === "upload" && info) list.at("enable", info);
                });
                if (!open()) return;
                if (!r.ok) {
                    list.fail();
                    errorEl.textContent = sync.errorText(r.error);
                    newBtn.style.display = "";
                    return;
                }
            }

            list.at("code");
            let code;
            try {
                code = await sync.createLinkCode();
            } catch (err) {
                if (!open()) return;
                list.fail();
                errorEl.textContent = sync.errorText(sync.errorKey(err));
                newBtn.style.display = "";
                return;
            }
            if (!open()) return;
            list.at("wait");
            codeEl.textContent = code.code;
            box.style.display = "flex";
            copyBtn.style.display = "";

            const expiresAt = Date.now() + code.expiresIn * 1000;
            const tick = () => {
                const left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
                expiryEl.textContent = _t("sync.expiresIn").replace("{time}", `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`);
            };
            tick();
            tickTimer = setInterval(tick, 1000);

            const poll = async () => {
                if (!open()) { stop(); return; }
                let state = "waiting";
                try {
                    state = (await sync.linkCodeStatus()).state;
                } catch { /* keep waiting; a hiccup isn't the end */ }
                if (!open()) { stop(); return; }
                if (state === "redeemed") {
                    stop();
                    used = true;
                    sync.markLinked();
                    box.style.display = "none";
                    copyBtn.style.display = "none";
                    list.at("otherMerging");
                    // The other device uploads its data right after; give it a moment, then fetch it
                    setTimeout(async () => {
                        if (open()) list.at("fetch");
                        await sync.syncNow();
                        if (open()) list.finish();
                        // Once more a little later, for a device with a lot to upload
                        setTimeout(() => sync.syncNow(), 30000);
                    }, 10000);
                    return;
                }
                if (state !== "waiting" || Date.now() > expiresAt) {
                    stop();
                    list.fail();
                    box.style.display = "none";
                    copyBtn.style.display = "none";
                    errorEl.textContent = _t("sync.codeExpired");
                    newBtn.style.display = "";
                    return;
                }
                pollTimer = setTimeout(poll, sync.LINK_POLL_MS);
            };
            pollTimer = setTimeout(poll, sync.LINK_POLL_MS);
        }

        newBtn.addEventListener("click", run);
        run();
    }

    /** On the new device: type the code, merge into the account, switch to it. */
    function _enterCodeView(overlay, body) {
        body.innerHTML = `
            <div id="sync-enter-form" style="display:flex;flex-direction:column;gap:8px;">
                <label style="font-size:12px;color:#aaa;">${escapeHtml(_t("sync.codeLabel"))}</label>
                <input id="sync-enter-input" type="text" spellcheck="false" autocomplete="off" maxlength="40"
                       placeholder="XXXX-XXXX"
                       style="background:#111;border:1px solid #444;border-radius:4px;color:#eee;padding:8px 10px;
                              font-size:16px;letter-spacing:2px;font-family:inherit;outline:none;width:100%;box-sizing:border-box;" />
                <div style="font-size:11px;color:#777;">${escapeHtml(_t("sync.codeOrId"))}</div>
                <div style="font-size:11px;color:#f5c542;background:rgba(245,197,66,0.07);border:1px solid rgba(245,197,66,0.2);border-radius:4px;padding:8px 10px;line-height:1.5;">
                    ${escapeHtml(_t("sync.joinWarning"))}
                </div>
            </div>
            <div id="sync-enter-steps" style="display:none;flex-direction:column;gap:2px;"></div>
            <div id="sync-enter-notes" style="font-size:11px;color:#aaa;line-height:1.5;"></div>
            <div id="sync-enter-error" style="font-size:11px;color:${COLORS.failed};min-height:14px;"></div>
            <div class="modal-row" style="justify-content:flex-end;gap:6px;">
                <button id="sync-enter-cancel" class="modal-btn">${escapeHtml(_t("profile.cancel"))}</button>
                <button id="sync-enter-go" class="modal-btn primary">${escapeHtml(_t("sync.link"))}</button>
            </div>
        `;
        const form = /** @type {HTMLElement} */ (body.querySelector("#sync-enter-form"));
        const input = /** @type {HTMLInputElement} */ (body.querySelector("#sync-enter-input"));
        const stepsEl = /** @type {HTMLElement} */ (body.querySelector("#sync-enter-steps"));
        const notesEl = /** @type {HTMLElement} */ (body.querySelector("#sync-enter-notes"));
        const errorEl = /** @type {HTMLElement} */ (body.querySelector("#sync-enter-error"));
        const cancelBtn = /** @type {HTMLButtonElement} */ (body.querySelector("#sync-enter-cancel"));
        const goBtn = /** @type {HTMLButtonElement} */ (body.querySelector("#sync-enter-go"));

        let accountId = null;   // kept once the code is used, so a retry doesn't need a new one
        let finished = false;

        cancelBtn.addEventListener("click", () => overlay.remove());
        input.addEventListener("keydown", e => { if (e.key === "Enter") goBtn.click(); });

        goBtn.addEventListener("click", async () => {
            if (finished) {
                window.location.reload();
                return;
            }
            const text = input.value.trim();
            if (!accountId && !text) {
                errorEl.textContent = _t("sync.err.invalid_code");
                return;
            }
            errorEl.textContent = "";
            notesEl.textContent = "";
            goBtn.disabled = true;
            cancelBtn.disabled = true;
            form.style.display = "none";
            const list = _stepList(stepsEl, ["redeem", "download", "merge", "apply", "upload", "community", "switch"]);
            try {
                if (!accountId) {
                    list.at("redeem");
                    accountId = await sync.resolveAccount(text);
                }
                const result = await sync.joinAccount(accountId, (step, info) => {
                    if (step === "done") list.finish(); else list.at(step, info);
                });
                list.finish();
                finished = true;
                const notes = [];
                for (const note of result.notes || []) {
                    if (note.key === "moved" && (note.builds || note.comments)) {
                        notes.push(_t("sync.movedNote").replace("{builds}", String(note.builds)).replace("{comments}", String(note.comments)));
                    } else if (note.key === "bannedSkipped") notes.push(_t("sync.bannedSkipped"));
                }
                notes.push(_t("sync.linkedReload"));
                notesEl.textContent = notes.join(" ");
                goBtn.textContent = _t("sync.reload");
                if (typeof EFTForge.profile?.updateBtn === "function") EFTForge.profile.updateBtn();
                // The profile dialog behind still shows the old account
                document.getElementById("profile-modal-overlay")?.remove();
            } catch (err) {
                list.fail();
                const key = sync.errorKey(err);
                errorEl.textContent = sync.errorText(key);
                // A wrong code: back to the form. Anything later: retry from the code we have
                if (!accountId || key === "invalid_code" || key === "same_account" || key === "invalid_account_id") {
                    accountId = null;
                    form.style.display = "flex";
                    goBtn.textContent = _t("sync.link");
                } else {
                    goBtn.textContent = _t("sync.retry");
                }
            } finally {
                goBtn.disabled = false;
                cancelBtn.disabled = false;
            }
        });
        if (!EFTForge.shell.input().coarse) setTimeout(() => input.focus(), 50);
    }

    // ---------------------------------------------------
    // Sign out other devices
    // ---------------------------------------------------

    function showRekeyModal() {
        if (typeof blockedInBeta === "function" && blockedInBeta()) return;
        const overlay = _createModalOverlay("sync-rekey-overlay", escapeHtml(_t("sync.rekeyTitle")), { maxWidth: "440px" });
        if (!overlay) return;
        overlay.style.zIndex = "1050";
        const body = document.getElementById("sync-rekey-overlay-body");
        body.innerHTML = `
            <div style="font-size:12px;color:#ccc;line-height:1.6;">${escapeHtml(_t("sync.rekeyBody"))}</div>
            <div style="font-size:11px;color:#f5c542;background:rgba(245,197,66,0.07);border:1px solid rgba(245,197,66,0.2);border-radius:4px;padding:8px 10px;line-height:1.5;">
                ${escapeHtml(_t("sync.rekeyNote"))}
            </div>
            <div id="sync-rekey-steps" style="display:none;flex-direction:column;gap:2px;"></div>
            <div id="sync-rekey-error" style="font-size:11px;color:${COLORS.failed};min-height:14px;"></div>
            <div class="modal-row" style="justify-content:flex-end;gap:6px;">
                <button id="sync-rekey-cancel" class="modal-btn">${escapeHtml(_t("profile.cancel"))}</button>
                <button id="sync-rekey-go" class="modal-btn" style="border-color:#f44336;color:#f44336;">${escapeHtml(_t("sync.signOutOthers"))}</button>
            </div>
        `;
        const goBtn = /** @type {HTMLButtonElement} */ (body.querySelector("#sync-rekey-go"));
        const cancelBtn = /** @type {HTMLButtonElement} */ (body.querySelector("#sync-rekey-cancel"));
        const errorEl = /** @type {HTMLElement} */ (body.querySelector("#sync-rekey-error"));
        cancelBtn.addEventListener("click", () => overlay.remove());
        goBtn.addEventListener("click", async () => {
            goBtn.disabled = true;
            cancelBtn.disabled = true;
            errorEl.textContent = "";
            const list = _stepList(/** @type {HTMLElement} */ (body.querySelector("#sync-rekey-steps")), ["rekey", "switch"]);
            try {
                await sync.rekey(step => { if (step === "done") list.finish(); else list.at(step); });
                list.finish();
                showToast(_t("sync.rekeyDoneTitle"), _t("sync.rekeyDone"), 4000, "#4CAF50");
                setTimeout(() => overlay.remove(), 1200);
            } catch (err) {
                list.fail();
                errorEl.textContent = sync.errorText(sync.errorKey(err));
                goBtn.disabled = false;
                cancelBtn.disabled = false;
            }
        });
    }

    Object.assign(sync, { renderPanel, showLinkModal, showRekeyModal });
})();
