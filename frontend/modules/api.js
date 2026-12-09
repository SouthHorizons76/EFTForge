window.EFTForge = window.EFTForge || {};

/* exported fetchGraphSearchableItems -- called from other modules */

const _base = () => EFTForge.config.API_BASE;
const _lang = () => (EFTForge.state && EFTForge.state.lang) || "en";
// Item requests carry the game mode (arena.js): ?game=arena reads Arena's own item data
const _game = (path) => EFTForge.arena ? EFTForge.arena.withGame(path) : path;
const _post = (path, body) => fetch(`${_base()}${_game(path)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
});

// A random UUID v4. crypto.randomUUID only exists on a secure origin (HTTPS or localhost), and
// local dev opened from a phone is plain http on the PC's address, so we build one from
// getRandomValues there, which every origin has.
function _uuid4() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// generate and persist a UUID v4 as the stable client identity token
function _getClientId() {
    let id = localStorage.getItem("eftforge_client_id");
    if (!id) {
        id = _uuid4();
        localStorage.setItem("eftforge_client_id", id);
    }
    return id;
}

// headers for build write requests that require client identity
const _clientHeaders = () => ({
    "Content-Type": "application/json",
    "X-Client-ID":  _getClientId(),
});

const _postWithId = (path, body) => fetch(`${_base()}${path}`, {
    method:  "POST",
    headers: _clientHeaders(),
    body:    JSON.stringify(body),
});

// The item catalog only changes on a backend sync or deploy, so we tag catalog GETs
// with the server's data version (?dv=) and the CDN and browser can cache them until
// it changes. If the version can't be fetched we send plain, uncached requests
// exactly like before, so this can only ever speed things up.
let _dataVersionPromise = null;

function _dataVersion() {
    if (!_dataVersionPromise) {
        // Everything inside the async body, so a failure of any kind resolves to null
        // instead of throwing at script load.
        _dataVersionPromise = (async () => {
            let timer;
            try {
                const ctrl = new AbortController();
                timer = setTimeout(() => ctrl.abort(), 4000);
                const res = await fetch(`${_base()}/data-version`, { cache: "no-store", signal: ctrl.signal });
                const data = res.ok ? await res.json() : null;
                // Whether Arena's item data is there: decided before the first catalog request
                if (data) EFTForge.arena?.setAvailable(data.arena === true);
                return data?.version || null;
            } catch {
                return null;
            } finally {
                if (timer !== undefined) clearTimeout(timer);
            }
        })().then(v => {
            if (!v) _dataVersionPromise = null; // retry on the next catalog call
            return v;
        });
    }
    return _dataVersionPromise;
}

async function catalogFetch(path, options) {
    const version = await _dataVersion();
    path = _game(path);
    const url = version ? `${_base()}${path}${path.includes("?") ? "&" : "?"}dv=${encodeURIComponent(version)}` : `${_base()}${path}`;
    const res = await fetch(url, options);
    // After a sync our version goes stale and the server answers no-store; adopt the
    // version it reports so the rest of the session is cacheable again.
    const current = res.headers.get("X-Data-Version");
    if (current && current !== version) _dataVersionPromise = Promise.resolve(current);
    return res;
}

// Start fetching the version now, while the other scripts are still loading.
_dataVersion();

async function fetchTraders() {
    const res = await catalogFetch("/traders");
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

// The backend points guns tarkov.dev has no image for yet at its own Kitbash!
// render, relative to the API, so resolve those against our API base.
function _absGunImages(gun) {
    for (const key of ["image_512_link", "bare_image_512_link"]) {
        if (gun[key]?.startsWith("/")) gun[key] = _base() + gun[key];
    }
    return gun;
}

async function fetchGuns() {
    const res = await catalogFetch(`/guns?lang=${_lang()}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return (await res.json()).map(_absGunImages);
}

async function fetchGraphSearchableItems() {
    const res = await catalogFetch("/graph/searchable-items");
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    const data = await res.json();
    data.guns?.forEach(_absGunImages);
    return data;
}

async function fetchAmmo(caliber) {
    const res = await catalogFetch(`/ammo/${caliber}?lang=${_lang()}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchGunInit(gunId, { selectedAmmoId = null, selectedUbglAmmoId = null, assumeFullMag = true } = {}) {
    const params = new URLSearchParams({ lang: _lang(), strength_level: EFTForge.state.currentStrengthLevel });
    if (EFTForge.state.currentEquipErgoModifier) params.set("equip_ergo_modifier", EFTForge.state.currentEquipErgoModifier);
    if (selectedAmmoId) params.set("selected_ammo_id", selectedAmmoId);
    if (selectedUbglAmmoId) params.set("selected_ubgl_ammo_id", selectedUbglAmmoId);
    params.set("assume_full_mag", String(assumeFullMag));
    const res = await catalogFetch(`/guns/${gunId}/init?${params}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchItemSlots(itemId) {
    const res = await catalogFetch(`/items/${itemId}/slots`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchSlotAllowedItems(slotId) {
    const res = await catalogFetch(`/slots/${slotId}/allowed-items?lang=${_lang()}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchSlotAllowedItemsBatch(slotIds) {
    const res = await _post("/slots/allowed-items/batch", { slot_ids: slotIds, lang: _lang() });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json(); // { slotId: [items...] }
}

async function fetchItemSlotsBatch(itemIds) {
    const res = await _post("/items/slots/batch", { item_ids: itemIds });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json(); // { itemId: [slots...] }
}

async function calculateBuild(payload) {
    const res = await _post("/build/calculate", payload);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function validateBuild(payload) {
    const res = await _post("/build/validate", payload);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function batchProcessCandidates(payload) {
    const res = await _post("/build/batch-process", payload);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function comboBatchProcess(payload) {
    const res = await _post("/build/combo-batch-process", payload);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

// Shared reader for our hand-rolled SSE-over-fetch endpoints (combo-full, explore):
// parses "data: {...}\n\n" frames off the response body as they arrive, routing
// "progress" events to onProgress and returning the "result" event's data.
async function _readEventStream(res, signal, onProgress) {
    const checkAbort = () => {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    };
    // Empty candidate sets use a normal JSON response, including on older servers.
    if (res.headers.get("content-type")?.split(";")[0].trim() === "application/json") {
        const result = await res.json();
        checkAbort();
        return result;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let fragments = [];
    let dataLines = [];
    let skipLF = false;
    const acceptLine = line => {
        if (line === "") {
            if (!dataLines.length) return null;
            const event = JSON.parse(dataLines.join("\n"));
            dataLines = [];
            return event;
        }
        if (line.startsWith("data:")) dataLines.push(line.slice(line[5] === " " ? 6 : 5));
        return null;
    };
    try {
        while (true) {
            checkAbort();
            const { done, value } = await reader.read();
            checkAbort();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            let from = 0;
            if (skipLF && text.length) {
                if (text[0] === "\n") from = 1;
                skipLF = false;
            }
            // Scan only this chunk. A large unfinished JSON line is joined once,
            // when its terminator arrives, instead of copied/scanned on every read.
            const breaks = /[\r\n]/g;
            breaks.lastIndex = from;
            let match;
            while ((match = breaks.exec(text))) {
                fragments.push(text.slice(from, match.index));
                const line = fragments.length === 1 ? fragments[0] : fragments.join("");
                fragments = [];
                from = match.index + 1;
                if (match[0] === "\r") {
                    if (text[from] === "\n") from++;
                    else if (from === text.length) skipLF = true;
                }
                breaks.lastIndex = from;
                const event = acceptLine(line);
                if (!event) continue;
                if (event.type === "progress") onProgress?.(event);
                checkAbort();
                if (event.type === "result") return event.data;
                if (event.type === "error") throw new Error(event.message ?? "stream error");
            }
            if (from < text.length) fragments.push(text.slice(from));
        }
        throw new Error("stream ended without result");
    } finally {
        fragments = dataLines = [];
        try { await reader.cancel(); } catch { /* Preserve the original error. */ }
        reader.releaseLock();
    }
}

async function comboFull(payload, signal, onProgress) {
    const res = await fetch(`${_base()}${_game("/build/combo-full")}`, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ response_format: "items-v1", ...payload }),
        signal,
    });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return _readEventStream(res, signal, onProgress);
}

// Explore's 429s (busy/already-solving) are surfaced as a real HTTP status - the
// solver slot is acquired before the streaming response starts (see main.py's
// build_explore) - so the caller can read err.status/err.reasonKey to decide
// whether to retry, same as it already does for the other solve endpoints.
async function exploreStream(payload, signal, onProgress, onStart) {
    const res = await fetch(`${_base()}/build/explore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
    });
    if (!res.ok) {
        const data = await res.json().catch(() => null);
        const error = /** @type {Error & { status?: number, reasonKey?: string }} */ (new Error(`Server error: ${res.status}`));
        error.status = res.status;
        error.reasonKey = data?.detail?.reason_key;
        throw error;
    }
    onStart?.();
    return _readEventStream(res, signal, onProgress);
}

// tarkov.dev's JSON API serves the full item list per game mode (avg24hPrice
// included on each item) rather than a per-id GraphQL query. We memoize the
// {map: {id: avg24hPrice}, levels: {id: minLevelForFlea}} pair per game mode so
// the chunked callers don't re-download the (large, CDN-cached) payload once per
// chunk. A failed fetch is not cached. refetchFleaPrices() forces fresh data via
// EFTForge.api.clearFleaPriceCache().
const _fleaMapPromises = {};

function clearFleaPriceCache() {
    for (const k of Object.keys(_fleaMapPromises)) delete _fleaMapPromises[k];
}

// Runs inside the worker (and as the main-thread fallback). Each dump is ~17 MB of
// JSON, so parsing it on the page would freeze the UI; only the small price and
// min-level maps cross back. Must stay self-contained since the worker gets its
// source text.
async function _downloadFleaMap(gameMode) {
    const res = await fetch(`https://json.tarkov.dev/${gameMode}/items`);
    if (!res.ok) throw new Error(`tarkov.dev error: ${res.status}`);
    const json = await res.json();
    const items = json.data?.items || {};
    const map = {};
    const levels = {};
    for (const it of Object.values(items)) {
        map[it.id] = it.avg24hPrice ?? null;
        levels[it.id] = it.minLevelForFlea ?? null;
    }
    return { map, levels };
}

// Built from a Blob instead of a separate file so release_prep.py's ?v= hashing
// still covers it (it only rewrites index.html tags) and it can never be served stale.
function _downloadFleaMapInWorker(gameMode) {
    const src = `${_downloadFleaMap.toString()}
self.onmessage = (e) => _downloadFleaMap(e.data).then(
    (result) => self.postMessage({ result }),
    (err) => self.postMessage({ error: String(err?.message || err) }),
);`;
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    return new Promise((resolve, reject) => {
        worker.onmessage = (e) => {
            worker.terminate();
            if (e.data.error) reject(new Error(e.data.error));
            else resolve(e.data.result);
        };
        // The worker itself failed to start or crashed (a failed download comes back
        // as a message instead), so do the work on the page rather than give up.
        worker.onerror = (e) => {
            e.preventDefault();
            worker.terminate();
            resolve(_downloadFleaMap(gameMode));
        };
        worker.postMessage(gameMode);
    });
}

function _loadFleaMap(gameMode) {
    if (!_fleaMapPromises[gameMode]) {
        _fleaMapPromises[gameMode] = (() => {
            try {
                return _downloadFleaMapInWorker(gameMode);
            } catch {
                // No workers here (blocked by CSP or unsupported): parse on the page.
                return _downloadFleaMap(gameMode);
            }
        })().catch(err => {
            delete _fleaMapPromises[gameMode]; // allow retry on the next call
            throw err;
        });
    }
    return _fleaMapPromises[gameMode];
}

async function fetchFleaPrices(itemIds, gameMode = "regular") {
    const { map } = await _loadFleaMap(gameMode);
    const out = {};
    for (const id of itemIds) out[id] = map[id] ?? null;
    return out;
}

/** One mode's min-level map (item id -> account level required, null = no
 * requirement). A null itemIds returns every entry of the downloaded dump,
 * which the cache layer uses to complete an outdated level map once. */
async function fetchFleaLevels(itemIds, gameMode = "regular") {
    const { levels } = await _loadFleaMap(gameMode);
    if (itemIds == null) return levels;
    const out = {};
    for (const id of itemIds) out[id] = levels[id] ?? null;
    return out;
}

const RATINGS_BULK_CHUNK_SIZE = 200;

function _chunk(arr, size) {
    const chunks = [];
    for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
    return chunks;
}

async function fetchBulkRatings(itemIds) {
    if (!itemIds || itemIds.length === 0) return {};
    const chunks = _chunk(itemIds, RATINGS_BULK_CHUNK_SIZE);
    const results = await Promise.all(
        chunks.map(async (chunk) => {
            const ids = encodeURIComponent(chunk.join(","));
            const res = await fetch(`${_base()}/ratings/attachments/bulk?ids=${ids}`, {
                headers: { "X-Client-ID": _getClientId() },
            });
            if (!res.ok) return {};
            const json = await res.json();
            return json.ratings || {};
        })
    );
    return Object.assign({}, ...results);
}

async function postVote(itemId, vote) {
    const res = await _postWithId(`/ratings/attachments/${itemId}/vote`, { vote });
    if (!res.ok) throw new Error(`Vote failed: ${res.status}`);
    return res.json();
}

async function deleteVote(itemId) {
    const res = await fetch(`${_base()}/ratings/attachments/${itemId}/vote`, {
        method:  "DELETE",
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) throw new Error(`Delete vote failed: ${res.status}`);
    return res.json();
}

async function fetchBulkBuildRatings(buildIds) {
    if (!buildIds || buildIds.length === 0) return {};
    const chunks = _chunk(buildIds, RATINGS_BULK_CHUNK_SIZE);
    const results = await Promise.all(
        chunks.map(async (chunk) => {
            const ids = encodeURIComponent(chunk.join(","));
            const res = await fetch(`${_base()}/ratings/builds/bulk?ids=${ids}`, {
                headers: { "X-Client-ID": _getClientId() },
            });
            if (!res.ok) return {};
            const json = await res.json();
            return json.ratings || {};
        })
    );
    return Object.assign({}, ...results);
}

async function postBuildVote(buildId, vote) {
    const res = await _postWithId(`/ratings/builds/${buildId}/vote`, { vote });
    if (res.status === 429) {
        // like_limit_build or like_limit_rate, the per network like limits
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || "like_limit_rate");
    }
    if (!res.ok) throw new Error(`Vote failed: ${res.status}`);
    return res.json();
}

async function deleteBuildVote(buildId) {
    const res = await fetch(`${_base()}/ratings/builds/${buildId}/vote`, {
        method:  "DELETE",
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) throw new Error(`Delete vote failed: ${res.status}`);
    return res.json();
}

async function publishBuild(payload) {
    // payload: { gun_id, build_name, pairs }
    return _publishTo("/builds/publish", payload);
}

// An Arena preset: { class_id, build_name, loadout, author_username, author_avatar_url }
async function publishArenaPreset(payload) {
    return _publishTo("/builds/arena/publish", payload);
}

async function _publishTo(path, payload) {
    const res = await _postWithId(path, payload);
    if (res.status === 429) {
        const json = await res.json().catch(() => ({}));
        throw Object.assign(new Error("rate_limit"), { detail: json.detail });
    }
    if (res.status === 409) {
        const json = await res.json().catch(() => ({}));
        if (json.detail === "community_builds_limit_reached")
            throw new Error("community_builds_limit_reached");
    }
    if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.detail || `Server error: ${res.status}`);
    }
    return res.json();
}

async function fetchPublicBuilds(gunId) {
    // include X-Client-ID so server can mark is_mine on each build
    const res = await fetch(`${_base()}/builds/public?gun_id=${encodeURIComponent(gunId)}`, {
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.detail || `Server error: ${res.status}`);
    }
    return res.json();
}

// The community's Arena presets for one class (routers/arena_presets.py)
async function fetchArenaPresets(classId) {
    const res = await fetch(`${_base()}/builds/arena/public?class_id=${encodeURIComponent(classId)}`, {
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.detail || `Server error: ${res.status}`);
    }
    return res.json();
}

// The Arena presets this client has published
async function fetchMyArenaPresets() {
    const res = await fetch(`${_base()}/builds/arena/mine`, {
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function recordBuildLoad(buildId) {
    // A beta load is a test, not a real one, so it never counts toward the live site
    if (EFTForge.config.COMMUNITY_READ_ONLY) return;
    try {
        await fetch(`${_base()}/builds/${buildId}/load`, { method: "POST" });
    } catch (_) {}
}

async function unlistBuild(buildId) {
    const res = await fetch(`${_base()}/builds/${buildId}`, {
        method:  "DELETE",
        headers: { "X-Client-ID": _getClientId() },
    });
    if (res.status === 403) throw new Error("forbidden");
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return true;
}

async function fetchBanStatus() {
    const res = await fetch(`${_base()}/builds/ban-status`, {
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) return null;
    return res.json();
}

async function fetchNotifications() {
    const res = await fetch(`${_base()}/builds/notifications`, {
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) return [];
    return res.json();
}

// A hung backend would otherwise hold the poll for nginx's whole proxy timeout
// before we ever fall back to the offline file, so give up on it quickly.
const _ANNOUNCEMENT_TIMEOUT_MS = 8000;

async function _fetchWithTimeout(url, options = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), _ANNOUNCEMENT_TIMEOUT_MS);
    try {
        return await fetch(url, { ...options, signal: ctrl.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchAnnouncements() {
    // no-cache: the browser always revalidates (the server's ETag makes an unchanged list a 304)
    const res = await _fetchWithTimeout(`${_base()}/announcements`, { cache: "no-cache" });
    if (!res.ok) throw new Error(`announcements ${res.status}`);
    const items = await res.json();
    if (!Array.isArray(items)) throw new Error("announcements: not a list");
    return items;
}

async function fetchStaticAnnouncements() {
    const url = EFTForge.config.STATIC_ANNOUNCEMENTS_URL;
    if (!url) return [];
    // The query string keeps the CDN edge from answering with a copy from before the file was edited
    const res = await _fetchWithTimeout(`${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`offline announcements ${res.status}`);
    // nginx answers a missing file with index.html, which isn't an announcement list
    const items = await res.json();
    if (!Array.isArray(items)) throw new Error("offline announcements: not a list");
    return items;
}

async function fetchLeaderboardBuilds(period) {
    const res = await fetch(`${_base()}/leaderboard/builds?period=${encodeURIComponent(period)}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchLeaderboardAttachments(period, sort) {
    const res = await fetch(`${_base()}/leaderboard/attachments?period=${encodeURIComponent(period)}&sort=${encodeURIComponent(sort)}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

// With no date the server sends the recent window; a YYYY-MM-DD date pulls that
// UTC day out of the full history.
async function fetchStatChangelog(date) {
    const query = date ? `?date=${encodeURIComponent(date)}` : "";
    const res = await fetch(`${_base()}/stat-changelog${query}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchStatChangelogDates() {
    const res = await fetch(`${_base()}/stat-changelog/dates`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchSyncStatus() {
    const res = await fetch(`${_base()}/sync-status`, { cache: "no-store" });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

// Page load and the About dialog both want /build-image/status, and what it reports
// only changes when the server is redeployed, so we fetch it once per session and
// share the promise. A failed fetch is not cached, so the next caller retries.
let _buildImageStatusPromise = null;
let _buildImageStatus = null;

function fetchBuildImageStatus() {
    if (!_buildImageStatusPromise) {
        _buildImageStatusPromise = (async () => {
            const res = await fetch(`${_base()}/build-image/status`);
            if (!res.ok) throw new Error(`Server error: ${res.status}`);
            _buildImageStatus = await res.json();
            return _buildImageStatus;
        })();
        _buildImageStatusPromise.catch(() => { _buildImageStatusPromise = null; });
    }
    return _buildImageStatusPromise;
}

// The status if it already arrived, else null, so the About dialog can render it
// straight away instead of flashing its loading line.
function peekBuildImageStatus() {
    return _buildImageStatus;
}

async function fetchBuildComments(buildId) {
    const res = await fetch(`${_base()}/builds/${encodeURIComponent(buildId)}/comments`, {
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function deleteOwnComment(buildId, commentId) {
    const res = await fetch(`${_base()}/builds/${encodeURIComponent(buildId)}/comments/${encodeURIComponent(commentId)}`, {
        method:  "DELETE",
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) throw new Error(`Delete comment failed: ${res.status}`);
    return res.json();
}

async function postBuildComment(buildId, content) {
    const profile = (EFTForge.profile && EFTForge.profile.getProfile()) || {};
    const res = await fetch(`${_base()}/builds/${encodeURIComponent(buildId)}/comments`, {
        method:  "POST",
        headers: _clientHeaders(),
        body:    JSON.stringify({
            content,
            user_display_name: profile.username   || null,
            user_avatar_url:   profile.avatar_url || null,
        }),
    });
    if (!res.ok) {
        let detail = `Error ${res.status}`;
        try { detail = (await res.json()).detail || detail; } catch {}
        throw new Error(detail);
    }
    return res.json();
}

async function adminDeleteComment(commentId) {
    const adminKey = localStorage.getItem("eftforge_admin_key") || "";
    const res = await fetch(`${_base()}/admin/builds/comments/${encodeURIComponent(commentId)}`, {
        method:  "DELETE",
        headers: { "X-Admin-Key": adminKey },
    });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function uploadAvatar(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = async (e) => {
            const b64 = /** @type {string} */ (e.target.result).split(",")[1];
            try {
                const res = await fetch(`${_base()}/profile/avatar`, {
                    method:  "POST",
                    headers: _clientHeaders(),
                    body:    JSON.stringify({ image_b64: b64, mime_type: file.type }),
                });
                if (!res.ok) {
                    const j = await res.json().catch(() => ({}));
                    reject(new Error(j.detail || `Upload failed: ${res.status}`));
                    return;
                }
                resolve(await res.json());
            } catch (err) {
                reject(err);
            }
        };
        reader.onerror = () => reject(new Error("Failed to read image file."));
        reader.readAsDataURL(file);
    });
}

async function updateUserProfile(username, avatarUrl) {
    const res = await fetch(`${_base()}/profile/update`, {
        method:  "POST",
        headers: _clientHeaders(),
        body:    JSON.stringify({ username: username || null, avatar_url: avatarUrl || null }),
    });
    if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.detail || `Server error: ${res.status}`);
    }
    return res.json();
}

async function transferPreview(oldUuid) {
    const res = await fetch(`${_base()}/profile/transfer/preview`, {
        method:  "POST",
        headers: _clientHeaders(),
        body:    JSON.stringify({ old_uuid: oldUuid }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.detail || `Server error: ${res.status}`);
    return j;
}

async function transferAccount(oldUuid) {
    const profile = EFTForge.profile ? EFTForge.profile.getProfile() : {};
    const res = await fetch(`${_base()}/profile/transfer`, {
        method:  "POST",
        headers: _clientHeaders(),
        body:    JSON.stringify({
            old_uuid:   oldUuid,
            username:   profile.username   || null,
            avatar_url: profile.avatar_url || null,
        }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.detail || `Server error: ${res.status}`);
    return j;
}

async function fetchMyBuilds() {
    const res = await fetch(`${_base()}/builds/mine`, {
        headers: { "X-Client-ID": _getClientId() },
    });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

EFTForge.api = { catalogFetch, fetchTraders, fetchGuns, fetchGunInit, fetchAmmo, fetchItemSlots, fetchSlotAllowedItems, fetchSlotAllowedItemsBatch, fetchItemSlotsBatch, calculateBuild, validateBuild, batchProcessCandidates, comboBatchProcess, comboFull, exploreStream, fetchFleaPrices, fetchFleaLevels, clearFleaPriceCache, fetchBulkRatings, postVote, deleteVote, fetchBulkBuildRatings, postBuildVote, deleteBuildVote, publishBuild, publishArenaPreset, fetchPublicBuilds, fetchArenaPresets, fetchMyArenaPresets, fetchMyBuilds, recordBuildLoad, unlistBuild, fetchBanStatus, fetchNotifications, fetchAnnouncements, fetchStaticAnnouncements, fetchLeaderboardBuilds, fetchLeaderboardAttachments, fetchStatChangelog, fetchStatChangelogDates, fetchSyncStatus, fetchBuildImageStatus, peekBuildImageStatus, fetchBuildComments, postBuildComment, deleteOwnComment, adminDeleteComment, uploadAvatar, updateUserProfile, transferPreview, transferAccount };

// Arena mode's own data (routers/arena.py)
async function fetchArenaItems() {
    const res = await catalogFetch(`/arena/items?lang=${_lang()}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

async function fetchArmorItems() {
    const res = await catalogFetch(`/armor/items?lang=${_lang()}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

/** {item id: {id, name, short_name, icon_link, meta_points, arena_class_ids, magazine_capacity, caliber}} */
async function fetchArenaPoints(itemIds) {
    if (!itemIds || itemIds.length === 0) return {};
    const res = await _post("/arena/points", { item_ids: itemIds, lang: _lang() });
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

/** BlastGang's shop: {slots, items, kits} (routers/arena.py arena_blast_gang) */
async function fetchArenaBlastGang() {
    const res = await catalogFetch(`/arena/blastgang?lang=${_lang()}`);
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    return res.json();
}

Object.assign(EFTForge.api, { fetchArenaItems, fetchArmorItems, fetchArenaPoints, fetchArenaBlastGang });
