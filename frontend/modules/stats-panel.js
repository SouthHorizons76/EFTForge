window.EFTForge = window.EFTForge || {};

/* exported restoreFleaCache, fleaCacheFor, fleaPriceFor, showBuildView, showPriceView,
   updateViewToggleLabels, traderLevelsBodyHtml, attachTraderLevelsListeners,
   resetTraderLevels --
   called from other modules or index.html attributes */

// ---------------------------------------------------
// Price View helpers
// ---------------------------------------------------

function _collectInstalledItemsFlat(node, result = []) {
    for (const slotId in node.children) {
        const child = node.children[slotId];
        result.push(child.item);
        _collectInstalledItemsFlat(child, result);
    }
    return result;
}

// Only a full refetch stamps the timestamp: topping up missing ids or filling another
// mode later must not make hour-old prices look fresh.
function _saveFleaCache(stampFetched = false) {
    try {
        localStorage.setItem("eftforge_flea_pvp",       JSON.stringify(EFTForge.state.fleaCachePvp));
        localStorage.setItem("eftforge_flea_pve",       JSON.stringify(EFTForge.state.fleaCachePve));
        localStorage.setItem("eftforge_flea_pvpseason", JSON.stringify(EFTForge.state.fleaCacheSeasonal));
        localStorage.setItem("eftforge_flea_levels_pvp",       JSON.stringify(EFTForge.state.fleaMinLevelPvp));
        localStorage.setItem("eftforge_flea_levels_pve",       JSON.stringify(EFTForge.state.fleaMinLevelPve));
        localStorage.setItem("eftforge_flea_levels_pvpseason", JSON.stringify(EFTForge.state.fleaMinLevelSeasonal));
        if (stampFetched) {
            const ts = new Date().toISOString();
            localStorage.setItem("eftforge_flea_ts", ts);
            EFTForge.state.fleaLastFetched = ts;
        }
    } catch (_) {}
}

// Price modes whose min-level map has been downloaded. The maps keep only gated ids,
// so an empty one can be complete and we can't infer this from their contents.
const _fleaLevelsLoaded = new Set();
const _fleaLevelPromises = {};

function fleaCacheFor(mode) {
    return mode === "pve" ? EFTForge.state.fleaCachePve
        : mode === "pvpSeason" ? EFTForge.state.fleaCacheSeasonal
        : EFTForge.state.fleaCachePvp;
}

function _fleaLevelsFor(mode) {
    return mode === "pve" ? EFTForge.state.fleaMinLevelPve
        : mode === "pvpSeason" ? EFTForge.state.fleaMinLevelSeasonal
        : EFTForge.state.fleaMinLevelPvp;
}

/** The active mode's flea price for itemId, or null when it has none or needs a
 * higher account level. Mirrors the backend rule: a flea offer counts only when
 * its minLevelForFlea is at or below the player's level. */
function fleaPriceFor(itemId) {
    // Arena has no flea market
    if (EFTForge.arena?.isActive()) return null;
    const cache = fleaCacheFor(EFTForge.state.priceMode);
    const price = cache[itemId];
    if (price == null) return null;
    const minLevel = _fleaLevelsFor(EFTForge.state.priceMode)[itemId];
    if (minLevel != null && minLevel > (EFTForge.state.currentPlayerLevel ?? 79)) return null;
    return price;
}

// Price mode -> tarkov.dev JSON API game mode path.
const _FLEA_API_MODE = { pvp: "regular", pve: "pve", pvpSeason: "pvp-season" };

function restoreFleaCache() {
    try {
        const pvp       = localStorage.getItem("eftforge_flea_pvp");
        const pve       = localStorage.getItem("eftforge_flea_pve");
        const pvpSeason = localStorage.getItem("eftforge_flea_pvpseason");
        const lvPvp     = localStorage.getItem("eftforge_flea_levels_pvp");
        const lvPve     = localStorage.getItem("eftforge_flea_levels_pve");
        const lvSeason  = localStorage.getItem("eftforge_flea_levels_pvpseason");
        const ts        = localStorage.getItem("eftforge_flea_ts");
        if (pvp)       EFTForge.state.fleaCachePvp      = JSON.parse(pvp);
        if (pve)       EFTForge.state.fleaCachePve      = JSON.parse(pve);
        if (pvpSeason) EFTForge.state.fleaCacheSeasonal = JSON.parse(pvpSeason);
        // A saved price cache without a saved level map is pre-upgrade data: leave
        // that mode unmarked so ensureFleaPrices() downloads its levels once
        // instead of treating every item as unlocked.
        if (lvPvp)    { EFTForge.state.fleaMinLevelPvp      = JSON.parse(lvPvp);    _fleaLevelsLoaded.add("pvp"); }
        if (lvPve)    { EFTForge.state.fleaMinLevelPve      = JSON.parse(lvPve);    _fleaLevelsLoaded.add("pve"); }
        if (lvSeason) { EFTForge.state.fleaMinLevelSeasonal = JSON.parse(lvSeason); _fleaLevelsLoaded.add("pvpSeason"); }
        if (ts)        EFTForge.state.fleaLastFetched = ts;
        const savedMode = localStorage.getItem("eftforge_price_mode");
        EFTForge.state.priceMode = (savedMode === "pve" || savedMode === "pvpSeason") ? savedMode : "pvp";
        const tl = localStorage.getItem("eftforge_trader_levels");
        if (tl) EFTForge.state.traderLevels = JSON.parse(tl);
    } catch (_) {}
}

function _saveTraderLevels() {
    try {
        localStorage.setItem("eftforge_trader_levels", JSON.stringify(EFTForge.state.traderLevels));
    } catch (_) {}
    // The 3D view's compact picker shows trader availability: refresh it at once.
    EFTForge.builder3d?.onTraderLevelsChange();
}

// Shared player-level control: mirrors the strength slider's persistence pattern,
// plus quick tier buttons for the flea market's unlock levels. The price panel and
// the optimizer's market section both render it, so every lookup stays scoped to
// the instance that owns the event, and the value syncs across all instances.
const _PLAYER_LEVEL_MIN = 1;
const _PLAYER_LEVEL_MAX = 79;
const _PLAYER_LEVEL_TIERS = [15, 20, 25, 30, 35, 40];

function _clampPlayerLevel(value) {
    return Math.max(_PLAYER_LEVEL_MIN, Math.min(_PLAYER_LEVEL_MAX, value));
}

function _syncPlayerLevelControls(val) {
    // Leave the focused control alone so a value being typed is not overwritten
    // mid-edit; the "change" event commits it.
    /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll(".player-level-slider")).forEach(el => {
        if (el !== document.activeElement) el.value = String(val);
    });
    /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll(".player-level-input")).forEach(el => {
        if (el !== document.activeElement) el.value = String(val);
    });
    /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".player-level-btn")).forEach(btn => {
        btn.classList.toggle("active", parseInt(btn.dataset.playerLevel) === val);
    });
}

/** Markup for one account-level row - reused by both market access panels. */
function playerLevelRowHtml() {
    const { t } = EFTForge.lang;
    const current = EFTForge.state.currentPlayerLevel;
    const tierBtns = _PLAYER_LEVEL_TIERS
        .map(lv => `<button type="button" class="player-level-btn${current === lv ? " active" : ""}" data-player-level="${lv}">${lv}</button>`)
        .join("");
    const maxCls = current >= _PLAYER_LEVEL_MAX ? " active" : "";
    return `<div class="player-level-row">
        <span class="stat-label" title="${escapeHtml(t("optimizer.playerLevelTooltip"))}">${t("optimizer.playerLevel")} <span class="optimizer-help-icon">?</span></span>
        <div class="player-level-controls">
            <input type="range" class="player-level-slider" min="${_PLAYER_LEVEL_MIN}" max="${_PLAYER_LEVEL_MAX}" step="1" value="${current}" />
            <input type="number" class="player-level-input" min="${_PLAYER_LEVEL_MIN}" max="${_PLAYER_LEVEL_MAX}" value="${current}" />
        </div>
        <div class="player-level-tiers">
            ${tierBtns}
            <button type="button" class="player-level-btn${maxCls}" data-player-level="${_PLAYER_LEVEL_MAX}">${t("optimizer.playerLevelMax")}</button>
        </div>
    </div>`;
}

function _applyPlayerLevel(value) {
    const val = _clampPlayerLevel(parseInt(value) || _PLAYER_LEVEL_MAX);
    EFTForge.state.currentPlayerLevel = val;
    localStorage.setItem("eftforge_player_level", String(val));
    _syncPlayerLevelControls(val);
    // The level changes which flea prices count everywhere, so refresh the same
    // views a trader level click refreshes: the price panel, the tree's price
    // chips, the attachment table's prices and sort, the 3D picker and the
    // optimizer's cached stat ranges.
    renderPriceOverview();
    renderFullTree();
    applyAttachmentSort();
    EFTForge.builder3d?.onTraderLevelsChange();
    EFTForge.optimizer?.onTraderLevelsChange();
}

/** Wire the account-level row inside root. Call once per rendered panel. */
function attachPlayerLevelListeners(root) {
    const scope = root || document;
    const slider = /** @type {HTMLInputElement | null} */ (scope.querySelector(".player-level-slider"));
    const numInput = /** @type {HTMLInputElement | null} */ (scope.querySelector(".player-level-input"));
    if (!slider || !numInput) return;

    slider.addEventListener("input", () => {
        const val = _clampPlayerLevel(parseInt(slider.value) || _PLAYER_LEVEL_MAX);
        EFTForge.state.currentPlayerLevel = val;
        numInput.value = String(val);
        _syncPlayerLevelControls(val);
    });
    slider.addEventListener("change", () => _applyPlayerLevel(slider.value));

    numInput.addEventListener("input", () => {
        numInput.value = numInput.value.replace(/[^0-9]/g, "");
        const parsed = parseInt(numInput.value);
        // An empty box stays empty: falling back to 79 here would make clearing
        // the value impossible (it would rewrite "791" while typing "18").
        if (isNaN(parsed)) return;
        const val = _clampPlayerLevel(parsed);
        EFTForge.state.currentPlayerLevel = val;
        slider.value = String(val);
        _syncPlayerLevelControls(val);
    });
    numInput.addEventListener("change", () => _applyPlayerLevel(numInput.value));

    /** @type {NodeListOf<HTMLElement>} */ (scope.querySelectorAll(".player-level-btn")).forEach(btn => {
        btn.addEventListener("click", () => _applyPlayerLevel(btn.dataset.playerLevel));
    });
}

// Shared trader-levels widget (master "All" row + one row per whitelisted
// trader) - used by both the price panel and the optimizer's Trader Access
// section, so a change made in either place updates the same
// EFTForge.state.traderLevels and is reflected everywhere. Delegated via
// data-trader/data-trader-all instead of ids, so it's safe to render more
// than one instance in the DOM at once (e.g. optimizer drawer open over the
// price panel).
function traderLevelsBodyHtml() {
    const { t } = EFTForge.lang;
    const tradersByNorm = EFTForge.state.tradersByNorm || {};
    const traderList = _TRADER_LEVEL_WHITELIST
        .map(norm => tradersByNorm[norm])
        .filter(Boolean);

    let traderLevelRowsHtml = "";
    for (const tr of traderList) {
        const currentLevel = EFTForge.state.traderLevels[tr.normalizedName] ?? 4;
        const portrait = tr.imageLink
            ? `<img class="cost-trader-portrait" src="${escapeHtml(tr.imageLink)}" onerror="this.style.display='none'" />`
            : `<span class="cost-trader-text">${escapeHtml(tr.normalizedName)}</span>`;
        let levelBtns = "";
        for (let lv = 1; lv <= 4; lv++) {
            const cls = lv <= currentLevel ? "trader-level-btn active" : "trader-level-btn";
            levelBtns += `<button type="button" class="${cls}" data-trader="${escapeHtml(tr.normalizedName)}" data-level="${lv}">${lv}</button>`;
        }
        traderLevelRowsHtml += `<div class="trader-level-row">
            ${portrait}
            <span class="trader-level-name">${escapeHtml(tr.name)}</span>
            <div class="trader-level-btns">${levelBtns}</div>
        </div>`;
    }

    const _allLevels = _TRADER_LEVEL_WHITELIST.map(n => EFTForge.state.traderLevels[n] ?? 4);
    const _globalLevel = _allLevels.every(l => l === _allLevels[0]) ? _allLevels[0] : null;

    let globalBtns = "";
    for (let lv = 1; lv <= 4; lv++) {
        const cls = lv <= (_globalLevel ?? 0) ? "trader-level-btn active" : "trader-level-btn";
        globalBtns += `<button type="button" class="${cls}" data-level="${lv}" data-trader-all="1">${lv}</button>`;
    }

    return `
        <div class="trader-level-row trader-level-master-row">
            <span class="trader-level-name">${t("stats.traderLevelsAll")}</span>
            <div class="trader-level-btns">${globalBtns}</div>
        </div>
        <div class="trader-levels-divider"></div>
        ${traderLevelRowsHtml}
    `;
}

/** Wires up click handlers on a container previously filled with traderLevelsBodyHtml(). */
function attachTraderLevelsListeners(container) {
    if (!container) return;
    container.querySelectorAll('[data-trader-all="1"]').forEach(btn => {
        btn.addEventListener("click", (e) => {
            const level = parseInt(e.currentTarget.dataset.level, 10);
            for (const norm of _TRADER_LEVEL_WHITELIST) {
                EFTForge.state.traderLevels[norm] = level;
            }
            _saveTraderLevels();
            renderPriceOverview();
            renderFullTree();
            EFTForge.optimizer?.onTraderLevelsChange();
        });
    });
    container.querySelectorAll(".trader-level-btn:not([data-trader-all])").forEach(btn => {
        btn.addEventListener("click", (e) => {
            const traderNorm = e.currentTarget.dataset.trader;
            const level = parseInt(e.currentTarget.dataset.level, 10);
            EFTForge.state.traderLevels[traderNorm] = level;
            _saveTraderLevels();
            renderPriceOverview();
            renderFullTree();
            EFTForge.optimizer?.onTraderLevelsChange();
        });
    });
}

/** Resets every whitelisted trader back to LL4 (the app's default/unset level) - used by the optimizer's Market & Trader Access reset button. */
function resetTraderLevels() {
    for (const norm of _TRADER_LEVEL_WHITELIST) {
        EFTForge.state.traderLevels[norm] = 4;
    }
    _saveTraderLevels();
    renderPriceOverview();
    renderFullTree();
    EFTForge.optimizer?.onTraderLevelsChange();
}

let _fleaFetching = false;
let _fleaDotsInterval = null;
let _traderLevelsOpen = false;

// Only these traders sell weapon-relevant items with loyalty level gates
const _TRADER_LEVEL_WHITELIST = ["prapor", "skier", "peacekeeper", "mechanic", "jaeger"];

function _startRefetchAnimation() {
    const btn = /** @type {HTMLButtonElement | null} */ (document.getElementById("flea-refetch-btn"));
    if (!btn) return;
    btn.disabled = true;
    const { t } = EFTForge.lang;
    const label = t("stats.refetchingFlea");
    let dots = 1;
    btn.textContent = label + ".";
    _fleaDotsInterval = setInterval(() => {
        dots = dots >= 3 ? 1 : dots + 1;
        btn.textContent = label + ".".repeat(dots);
    }, 500);
}

function _stopRefetchAnimation() {
    clearInterval(_fleaDotsInterval);
    _fleaDotsInterval = null;
    const btn = /** @type {HTMLButtonElement | null} */ (document.getElementById("flea-refetch-btn"));
    if (!btn) return;
    btn.disabled = false;
    const { t } = EFTForge.lang;
    btn.textContent = t("stats.refetchFlea");
}

async function refetchFleaPrices() {
    if (EFTForge.arena?.isActive()) return;
    if (_fleaFetching) return;
    _fleaFetching = true;
    _startRefetchAnimation();

    EFTForge.state.fleaCachePvp      = {};
    EFTForge.state.fleaCachePve      = {};
    EFTForge.state.fleaCacheSeasonal = {};
    EFTForge.state.fleaMinLevelPvp      = {};
    EFTForge.state.fleaMinLevelPve      = {};
    EFTForge.state.fleaMinLevelSeasonal = {};
    _fleaLevelsLoaded.clear();
    EFTForge.state.fleaLastFetched = null;
    // Drop the memoized JSON-API price maps so this refetch pulls fresh data.
    EFTForge.api.clearFleaPriceCache();
    localStorage.removeItem("eftforge_flea_pvp");
    localStorage.removeItem("eftforge_flea_pve");
    localStorage.removeItem("eftforge_flea_pvpseason");
    localStorage.removeItem("eftforge_flea_levels_pvp");
    localStorage.removeItem("eftforge_flea_levels_pve");
    localStorage.removeItem("eftforge_flea_levels_pvpseason");
    localStorage.removeItem("eftforge_flea_ts");

    try {
        const { t: _t } = EFTForge.lang;
        const ids = await EFTForge.api.catalogFetch("/items/ids").then(r => r.json());
        replaceToast("flea-fetch", _t("stats.fleaMarket"), `${_t("stats.fleaFetching")} ${ids.length} ${_t("stats.fleaFetchingItems")}`, 4000, "#f5a623");
        // Only the active mode: the others stay empty until someone switches to them,
        // which saves every visitor two full ~1.4 MB downloads.
        if (!(await ensureFleaPrices(ids))) return;
        _saveFleaCache(true);
        replaceToast("flea-fetch", _t("stats.fleaMarket"), _t("stats.fleaUpdated"), 3000, "#4caf50");
        if (EFTForge.state.priceView) renderPriceOverview();
    } catch (_) {
    } finally {
        _fleaFetching = false;
        _stopRefetchAnimation();
    }
}

// Fills one price mode's cache (the active one by default) and makes sure its
// min-level map is complete. Resolves true once every id has a price entry and
// the level map is in place, false if a download failed.
async function ensureFleaPrices(itemIds, mode = EFTForge.state.priceMode) {
    if (EFTForge.arena?.isActive()) return true;
    const cache = fleaCacheFor(mode);
    const missing = itemIds.filter(id => !(id in cache));
    try {
        if (missing.length > 0) {
            Object.assign(cache, await fetchFleaPrices(missing, _FLEA_API_MODE[mode] || "regular"));
        }
        const levelsAdded = await _ensureFleaLevels(mode);
        // Callers hit this on every slot open and price render, and the caches are
        // large, so only write them back when something was actually downloaded.
        if (missing.length > 0 || levelsAdded) _saveFleaCache();
        // Views drawn before the level map arrived may still show a locked part's
        // flea price, so redraw the ones that don't re-read it after awaiting us.
        if (levelsAdded && mode === EFTForge.state.priceMode) {
            // The Ballistics Workbench asks for prices with no build open
            if (EFTForge.state.buildTree) renderFullTree();
            applyAttachmentSort();
            EFTForge.builder3d?.onTraderLevelsChange();
        }
        return true;
    } catch (err) {
        console.warn("Could not fetch flea prices:", err);
        return false;
    }
}

// Downloads one mode's min-level map if we don't have it yet (a returning user's
// pre-upgrade cache has prices but no levels) and resolves true when it did. The
// dump is shared with fetchFleaPrices via the same memoized promise, so this never
// costs an extra download, and concurrent callers share one in-flight request.
async function _ensureFleaLevels(mode) {
    if (_fleaLevelsLoaded.has(mode)) return false;
    if (!_fleaLevelPromises[mode]) {
        _fleaLevelPromises[mode] = fetchFleaLevels(null, _FLEA_API_MODE[mode] || "regular")
            .finally(() => { delete _fleaLevelPromises[mode]; });
    }
    const all = await _fleaLevelPromises[mode];
    if (_fleaLevelsLoaded.has(mode)) return false; // a concurrent caller stored it first
    const levels = _fleaLevelsFor(mode);
    // Keep only gated items: most have no requirement, and the map is persisted.
    for (const [id, lv] of Object.entries(all)) {
        if (lv != null) levels[id] = lv;
    }
    _fleaLevelsLoaded.add(mode);
    return true;
}

// Called after the price mode changes. The new mode's cache may still be empty since
// we only download a mode once it's used, so fill it for every id another mode already
// knows and redraw the open views that show flea prices.
async function loadFleaPricesForActiveMode() {
    const mode = EFTForge.state.priceMode;
    const known = new Set([
        ...Object.keys(EFTForge.state.fleaCachePvp),
        ...Object.keys(EFTForge.state.fleaCachePve),
        ...Object.keys(EFTForge.state.fleaCacheSeasonal),
    ]);
    const cache = fleaCacheFor(mode);
    if ([...known].every(id => id in cache)) {
        // Prices are all there, but a pre-upgrade cache may still lack the level
        // map: complete it so locked items never read as unlocked.
        await ensureFleaPrices([], mode);
        return;
    }
    if (!(await ensureFleaPrices([...known], mode))) return;
    if (EFTForge.state.priceMode !== mode) return; // switched again while downloading
    applyAttachmentSort();
    if (EFTForge.state.priceView) renderPriceOverview();
}

// weapon id -> its default-preset pseudo-item ({id, trader_price_rub, trader_vendor,
// trader_min_level}) or null. Cached per session; preset trader pricing is static and
// its flea price rides the normal fleaCache like any other item.
const _defaultPresetCache = {};
async function _fetchDefaultPreset(weaponId) {
    if (weaponId in _defaultPresetCache) return _defaultPresetCache[weaponId];
    try {
        const res = await EFTForge.api.catalogFetch(`/build/default-preset?weapon_id=${encodeURIComponent(weaponId)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        _defaultPresetCache[weaponId] = data.preset || null;
    } catch {
        _defaultPresetCache[weaponId] = null;
    }
    return _defaultPresetCache[weaponId];
}

async function renderPriceOverview() {
    const { t } = EFTForge.lang;
    const panel = document.getElementById("price-overview");
    if (!panel) return;

    const gun = EFTForge.state.currentGun;
    if (!gun) {
        panel.innerHTML = `<div style="opacity:0.5; padding:40px; text-align:center;">${t("stats.selectWeapon")}</div>`;
        return;
    }
    // Arena: the Meta view, the build's meta points part by part
    if (EFTForge.arena?.isActive()) {
        EFTForge.arena.renderMetaOverview(panel);
        return;
    }

    const installedItems = _collectInstalledItemsFlat(EFTForge.state.buildTree);
    const ammoSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById("ammo-select"));
    const ubglAmmoSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById("ubgl-ammo-select"));
    const selectedAmmoId = ammoSelect?.value || null;
    const selectedUbglAmmoId = ubglAmmoSelect?.value || null;
    const ammo = selectedAmmoId ? EFTForge.state.ammoMap[selectedAmmoId] : null;
    const ubglAmmo = selectedUbglAmmoId ? EFTForge.state.ubglAmmoMap[selectedUbglAmmoId] : null;
    const magItem = installedItems.find(it => it.magazine_capacity > 0);
    const magCap = magItem?.magazine_capacity || 1;

    // The weapon's factory preset as a priceable pseudo-item, so the base row can
    // weigh 'bare receiver + parts' against 'buy the assembled preset' (same call the
    // optimizer's base choice is built on). Null for weapons without a default preset.
    const preset = await _fetchDefaultPreset(gun.id);

    const allIds = [gun.id, ...installedItems.map(i => i.id)];
    if (preset) allIds.push(preset.id);
    if (ammo) allIds.push(ammo.id);
    if (ubglAmmo) allIds.push(ubglAmmo.id);

    const missingIds = allIds.filter(id => !(id in fleaCacheFor(EFTForge.state.priceMode)));
    let _fetchDotsInterval = null;
    // A missing level map means a full download too, so show the placeholder for it.
    if (missingIds.length > 0 || !_fleaLevelsLoaded.has(EFTForge.state.priceMode)) {
        const label = t("stats.fetchingFleaPrices");
        let dots = 1;
        panel.innerHTML = `<div class="price-fetch-placeholder"><span id="price-fetch-label">${escapeHtml(label)}.</span></div>`;
        _fetchDotsInterval = setInterval(() => {
            const el = document.getElementById("price-fetch-label");
            if (el) {
                dots = dots >= 3 ? 1 : dots + 1;
                el.textContent = label + ".".repeat(dots);
            }
        }, 500);
    }

    await ensureFleaPrices(allIds);
    if (_fetchDotsInterval) { clearInterval(_fetchDotsInterval); _fetchDotsInterval = null; }

    const priceMode = EFTForge.state.priceMode;

    function _priceInfoForItem(item) {
        let traderPrice = null;
        if (item.trader_price_rub != null && item.trader_vendor != null) {
            const requiredLevel = item.trader_min_level ?? 1;
            const userLevel = EFTForge.state.traderLevels[item.trader_vendor] ?? 4;
            if (userLevel >= requiredLevel) {
                traderPrice = { priceRub: item.trader_price_rub, vendorNorm: item.trader_vendor, isFlea: false };
            }
        }
        const fleaPriceRub = fleaPriceFor(item.id);
        const fleaPrice = fleaPriceRub != null
            ? { priceRub: fleaPriceRub, vendorNorm: null, isFlea: true }
            : null;
        if (traderPrice && fleaPrice) {
            return fleaPrice.priceRub < traderPrice.priceRub ? fleaPrice : traderPrice;
        }
        return traderPrice || fleaPrice || null;
    }

    function _portrait(vendorNorm) {
        if (!vendorNorm) {
            return `<span class="cost-flea-icon">${t("stats.fleaLabel")}</span>`;
        }
        const trader = EFTForge.state.tradersByNorm?.[vendorNorm];
        const src = trader?.imageLink || "";
        const traderName = trader?.name || vendorNorm;
        return src
            ? `<img class="cost-trader-portrait" src="${escapeHtml(src)}" data-tooltip="${escapeHtml(traderName)}" onerror="this.style.display='none'" />`
            : `<span class="cost-trader-text" data-tooltip="${escapeHtml(traderName)}">${escapeHtml(vendorNorm)}</span>`;
    }

    function _itemIcon(iconLink) {
        if (!iconLink) return "";
        return `<img class="cost-item-icon" src="${escapeHtml(iconLink)}" onerror="this.style.display='none'" />`;
    }

    // Portrait-sized blank spacer to keep alignment when portrait is omitted
    const _portraitSpacer = `<span style="width:18px;height:18px;flex-shrink:0;display:inline-block;"></span>`;

    function _costRow(name, priceInfo, iconLink, opts = {}) {
        const { noPortrait = false, labelOverride = null } = opts;
        const icon = _itemIcon(iconLink);
        const nameHtml = `<div class="cost-item-name-wrap"><span class="cost-item-name marquee-text">${escapeHtml(name)}</span></div>`;
        const portraitHtml = noPortrait ? _portraitSpacer : (priceInfo ? _portrait(priceInfo.vendorNorm) : _portraitSpacer);
        const priceHtml = labelOverride != null
            ? `<span class="cost-no-price">${escapeHtml(labelOverride)}</span>`
            : priceInfo
                ? `<span class="cost-price">${_formatPrice(priceInfo.priceRub)}</span>`
                : `<span class="cost-no-price">-</span>`;
        return `<div class="cost-row">
            <div class="cost-row-label">
                ${portraitHtml}
                ${icon}
                ${nameHtml}
            </div>
            ${priceHtml}
        </div>`;
    }

    const factorySet = new Set(gun.factory_attachment_ids || []);

    // The base row shows the chosen starting point + its portrait/kind, matching the
    // optimizer's card. It carries a kind label under the name, so it needs a portrait
    // (unlike a plain part row) and can't reuse _costRow.
    function _baseCostRow(name, kindLabel, priceInfo, iconLink) {
        const icon = _itemIcon(iconLink);
        const portraitHtml = priceInfo ? _portrait(priceInfo.vendorNorm) : _portraitSpacer;
        const priceHtml = priceInfo
            ? `<span class="cost-price">${_formatPrice(priceInfo.priceRub)}</span>`
            : `<span class="cost-no-price">-</span>`;
        return `<div class="cost-row">
            <div class="cost-row-label">
                ${portraitHtml}
                ${icon}
                <div class="cost-item-name-wrap">
                    <span class="cost-item-name marquee-text">${escapeHtml(name)}</span>
                    <span class="cost-base-kind">${escapeHtml(kindLabel)}</span>
                </div>
            </div>
            ${priceHtml}
        </div>`;
    }

    // Base choice: build up from the bare receiver, or buy the factory preset (which
    // bundles its parts, so a selected factory part comes free with it). Pick whichever
    // is cheaper to acquire this exact build - the same costing the optimizer does.
    const receiverInfo = _priceInfoForItem(gun);
    const presetInfo = preset ? _priceInfoForItem(preset) : null;
    let sumAllParts = 0;
    let sumNonFactoryParts = 0;
    for (const it of installedItems) {
        const p = _priceInfoForItem(it);
        const rub = p ? p.priceRub : 0;
        sumAllParts += rub;
        if (!factorySet.has(it.id)) sumNonFactoryParts += rub;
    }
    const receiverTotal = receiverInfo ? receiverInfo.priceRub + sumAllParts : Infinity;
    const presetTotal = presetInfo ? presetInfo.priceRub + sumNonFactoryParts : Infinity;
    const usePreset = presetTotal < receiverTotal;
    const baseInfo = usePreset ? presetInfo : receiverInfo;
    const baseKindLabel = t(usePreset ? "stats.baseFactoryPreset" : "stats.baseReceiver");
    const baseIcon = usePreset ? (gun.preset_icon_link || gun.icon_link) : (gun.icon_link || gun.preset_icon_link);

    let totalRub = 0;
    let rows = "";

    rows += _baseCostRow(gun.name || gun.short_name || "Weapon", baseKindLabel, baseInfo, baseIcon);
    if (baseInfo) totalRub += baseInfo.priceRub;

    for (const att of installedItems) {
        const attName = att.name || att.short_name || "?";
        // Factory parts are only free when the preset base is chosen; from a bare
        // receiver every part is bought individually.
        if (usePreset && factorySet.has(att.id)) {
            rows += _costRow(attName, null, att.icon_link, { noPortrait: true, labelOverride: t("stats.factoryIncluded") });
            continue;
        }
        const attPrice = _priceInfoForItem(att);
        rows += _costRow(attName, attPrice, att.icon_link);
        if (attPrice) totalRub += attPrice.priceRub;
    }

    if (ammo && EFTForge.state.assumeFullMag) {
        const ammoPrice = _priceInfoForItem(ammo);
        const ammoName = `${ammo.name || ammo.short_name || t("stats.ammoRow")} x${magCap}`;
        const ammoIcon = _itemIcon(ammo.icon_link);
        const ammoNameHtml = `<div class="cost-item-name-wrap"><span class="cost-item-name marquee-text">${escapeHtml(ammoName)}</span></div>`;
        if (ammoPrice) {
            const ammoTotal = ammoPrice.priceRub * magCap;
            totalRub += ammoTotal;
            rows += `<div class="cost-row">
                <div class="cost-row-label">
                    ${_portrait(ammoPrice.vendorNorm)}
                    ${ammoIcon}
                    ${ammoNameHtml}
                </div>
                <span class="cost-price">${_formatPrice(ammoTotal)}</span>
            </div>`;
        } else {
            rows += _costRow(ammoName, null, ammo.icon_link);
        }
    }

    if (ubglAmmo) {
        const ubglAmmoPrice = _priceInfoForItem(ubglAmmo);
        const ubglAmmoName = `${ubglAmmo.name || ubglAmmo.short_name || t("stats.ubglAmmoRow")} x1`;
        const ubglAmmoIcon = _itemIcon(ubglAmmo.icon_link);
        const ubglAmmoNameHtml = `<div class="cost-item-name-wrap"><span class="cost-item-name marquee-text">${escapeHtml(ubglAmmoName)}</span></div>`;
        if (ubglAmmoPrice) {
            totalRub += ubglAmmoPrice.priceRub;
            rows += `<div class="cost-row">
                <div class="cost-row-label">
                    ${_portrait(ubglAmmoPrice.vendorNorm)}
                    ${ubglAmmoIcon}
                    ${ubglAmmoNameHtml}
                </div>
                <span class="cost-price">${_formatPrice(ubglAmmoPrice.priceRub)}</span>
            </div>`;
        } else {
            rows += _costRow(ubglAmmoName, null, ubglAmmo.icon_link);
        }
    }

    const ts = EFTForge.state.fleaLastFetched;
    const tsLabel = ts
        ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "-";

    const levelsOpenCls = _traderLevelsOpen ? " open" : "";
    const levelsBodyStyle = _traderLevelsOpen ? "" : "height:0;opacity:0;overflow:hidden";

    panel.innerHTML = `
        <div class="stats-section">
            <div class="cost-section-header">
                <div class="section-title">${t("stats.buildCost")}</div>
                <div class="price-mode-btns" id="price-mode-btns">
                    <button id="price-mode-pvp" class="toggle-btn${priceMode === "pvp" ? " active" : ""}">${t("stats.pvpModeLabel")}</button>
                    <button id="price-mode-pvpseason" class="toggle-btn price-mode-pvpseason${priceMode === "pvpSeason" ? " active" : ""}">${t("stats.pvpSeasonModeLabel")}</button>
                    <button id="price-mode-pve" class="toggle-btn price-mode-pve${priceMode === "pve" ? " active" : ""}">${t("stats.pveModeLabel")}</button>
                </div>
            </div>
            <div class="cost-meta-row">
                <div class="cost-flea-ts">${t("stats.fleaTs")} ${escapeHtml(tsLabel)} &middot; <button id="flea-refetch-btn" class="cost-flea-refetch-btn">${t("stats.refetchFlea")}</button></div>
                <button class="trader-levels-toggle-btn${levelsOpenCls}" id="trader-levels-toggle">
                    <span class="trader-levels-label">${t("stats.traderLevels")}</span>
                    <span class="trader-levels-arrow">&#9660;</span>
                </button>
            </div>
            <div class="trader-levels-body" id="trader-levels-body" style="${levelsBodyStyle}">
                ${traderLevelsBodyHtml()}
            </div>
            ${playerLevelRowHtml()}
            ${rows}
            <div class="cost-total-row">
                <span>${t("stats.totalCost")}</span>
                <span>${_formatPrice(totalRub)}</span>
            </div>
        </div>
    `;

    document.getElementById("price-mode-btns")?.addEventListener("click", (e) => {
        const btn = /** @type {Element} */ (e.target).closest(".toggle-btn");
        if (!btn) return;
        const mode = btn.id === "price-mode-pve" ? "pve" : btn.id === "price-mode-pvpseason" ? "pvpSeason" : "pvp";
        if (mode === EFTForge.state.priceMode) return;
        EFTForge.state.priceMode = mode;
        localStorage.setItem("eftforge_price_mode", mode);
        EFTForge.utils.updateBlobColor();
        setTimeout(() => renderPriceOverview(), 160);
        loadFleaPricesForActiveMode();
    });

    document.getElementById("trader-levels-toggle")?.addEventListener("click", () => {
        _traderLevelsOpen = !_traderLevelsOpen;
        const body = document.getElementById("trader-levels-body");
        const btn  = document.getElementById("trader-levels-toggle");
        if (btn) btn.classList.toggle("open", _traderLevelsOpen);
        if (!body) return;
        if (_traderLevelsOpen) {
            body.style.overflow = "hidden";
            body.style.height = "0px";
            body.style.opacity = "0";
            void body.offsetHeight;
            body.style.height = body.scrollHeight + "px";
            body.style.opacity = "1";
            body.addEventListener("transitionend", (e) => {
                if (e.propertyName !== "height") return;
                body.style.height = "";
                body.style.overflow = "";
                body.style.opacity = "";
            }, { once: true });
        } else {
            body.style.height = body.scrollHeight + "px";
            body.style.opacity = "1";
            body.style.overflow = "hidden";
            void body.offsetHeight;
            body.style.height = "0px";
            body.style.opacity = "0";
        }
    });

    attachTraderLevelsListeners(document.getElementById("trader-levels-body"));

    attachPlayerLevelListeners(document.getElementById("price-overview"));

    const refetchBtn = document.getElementById("flea-refetch-btn");
    if (refetchBtn) {
        refetchBtn.addEventListener("click", refetchFleaPrices);
        if (_fleaFetching) _startRefetchAnimation();
    }

    _initMarqueeText(panel);
}

// ---------------------------------------------------
// Hidden stats panel insert/remove helpers
// ---------------------------------------------------

function _insertHiddenStatsPanel(animate = true) {
  const { t } = EFTForge.lang;
  const gun = EFTForge.state.currentGun;
  if (!gun) return;
  const fmt = (v, decimals = 2, spt = false) => v != null ? parseFloat(v).toFixed(decimals) : (spt ? "?" : "-");
  const fmtInt = (v) => v != null ? v : "-";
  const fmtFactor = (v) => v != null ? "×" + parseFloat(v).toFixed(2) : "-";
  const fmtSigned = (v) => v != null ? (v > 0 ? "+" : "") + v : "-";
  const sections = [
    {
      title: t("hidden.sectionGeneral"),
      rows: [
        [t("hidden.fireRate"),      gun.fire_rate != null ? gun.fire_rate + " RPM" : "-",                        t("hidden.tip.fireRate")],
        [t("hidden.heatFactor"),    fmtFactor(EFTForge.state.lastHeatFactor),                                    t("hidden.tip.heatFactor")],
        [t("hidden.coolingFactor"), fmtFactor(EFTForge.state.lastCoolingFactor),                                 t("hidden.tip.coolingFactor")],
        [t("hidden.durabilityBurn"), fmtFactor(EFTForge.state.lastDurabilityBurnFactor),                         t("hidden.tip.durabilityBurn")],
        [t("hidden.loudness"),      fmtSigned(EFTForge.state.lastLoudness),                                      t("hidden.tip.loudness")],
      ],
    },
    {
      title: t("hidden.sectionCameraAim"),
      rows: [
        [t("hidden.camSnap"),   fmt(gun.camera_snap, 1),                                                         t("hidden.tip.camSnap")],
        [t("hidden.camRecoil"), fmt(gun.camera_recoil, 2, true),                                                 t("hidden.tip.camRecoil")],
        [t("hidden.camAngleStep"), fmt(gun.cam_angle_step, 2, true),                                             t("hidden.tip.camAngleStep")],
        [t("hidden.devCurve"),  fmt(gun.deviation_curve),                                                        t("hidden.tip.devCurve")],
        [t("hidden.devMax"),    fmt(gun.deviation_max, 1),                                                       t("hidden.tip.devMax")],
      ],
    },
    {
      title: t("hidden.sectionRecoilPattern"),
      rows: [
        [t("hidden.recAngle"),      fmtInt(gun.recoil_angle) + (gun.recoil_angle != null ? "°" : ""),       t("hidden.tip.recAngle")],
        [t("hidden.recDispersion"), fmtInt(gun.recoil_dispersion),                                               t("hidden.tip.recDispersion")],
        [t("hidden.recHandRot"),    gun.rec_hand_rot != null ? "×" + parseFloat(gun.rec_hand_rot).toFixed(2) : "?", t("hidden.tip.recHandRot")],
        [t("hidden.recReturnSpeed"), fmt(gun.rec_return_speed, 1, true),                                         t("hidden.tip.recReturnSpeed")],
      ],
    },
    {
      title: t("hidden.sectionMounted"),
      rows: [
        [t("hidden.mountCamSnap"), gun.mount_cam_snap != null ? "×" + parseFloat(gun.mount_cam_snap).toFixed(0) : "?", t("hidden.tip.mountCamSnap")],
        [t("hidden.mountHRec"),    gun.mount_h_rec    != null ? "×" + parseFloat(gun.mount_h_rec).toFixed(2)   : "?", t("hidden.tip.mountHRec")],
        [t("hidden.mountVRec"),    gun.mount_v_rec    != null ? "×" + parseFloat(gun.mount_v_rec).toFixed(2)   : "?", t("hidden.tip.mountVRec")],
        [t("hidden.mountBreath"),  gun.mount_breath   != null ? "×" + parseFloat(gun.mount_breath).toFixed(1)  : "?", t("hidden.tip.mountBreath")],
      ],
    },
    {
      title: t("hidden.sectionStabilization"),
      rows: [
        [t("hidden.recStableShot"),  fmtInt(gun.recoil_stable_index_shot),                                       t("hidden.tip.recStableShot")],
        [t("hidden.recStableStep"),  gun.recoil_stable_angle_step != null ? parseFloat(gun.recoil_stable_angle_step).toFixed(2) + "°" : "?", t("hidden.tip.recStableStep")],
        [t("hidden.recStableAngle"), gun.recoil_stable_angle != null ? parseFloat(gun.recoil_stable_angle).toFixed(0) + "°" : "?", t("hidden.tip.recStableAngle")],
      ],
    },
    {
      title: t("hidden.sectionAdvancedRecovery"),
      rows: [
        [t("hidden.recDamping"),     gun.recoil_damping_hand_rot != null ? "×" + parseFloat(gun.recoil_damping_hand_rot).toFixed(2) : "?", t("hidden.tip.recDamping")],
        [t("hidden.recPathDamping"), gun.recoil_return_path_damping != null ? "×" + parseFloat(gun.recoil_return_path_damping).toFixed(2) : "?", t("hidden.tip.recPathDamping")],
        [t("hidden.recPathOffset"),  fmt(gun.recoil_return_path_offset, 3, true),                                t("hidden.tip.recPathOffset")],
        [t("hidden.recPosZMult"),    gun.recoil_pos_z_mult != null ? "×" + parseFloat(gun.recoil_pos_z_mult).toFixed(2) : "?", t("hidden.tip.recPosZMult")],
        [t("hidden.recCenter"),      (gun.recoil_center_y != null && gun.recoil_center_z != null) ? parseFloat(gun.recoil_center_y).toFixed(2) + " / " + parseFloat(gun.recoil_center_z).toFixed(2) : "?", t("hidden.tip.recCenter")],
      ],
    },
  ];
  const sectionsHtml = sections.map(({ title, rows }) => {
    const rowsHtml = rows.map(([label, val, tip]) =>
      `<div class="hidden-stat-row" data-tooltip="${escapeHtml(tip)}"><span class="hidden-stat-label">${label}</span><span class="hidden-stat-value">${val}</span></div>`
    ).join("");
    return `<div class="hidden-stats-section"><div class="hidden-stats-section-title">${escapeHtml(title)}</div><div class="hidden-stats-grid">${rowsHtml}</div></div>`;
  }).join("");
  const hintHtml = `<div class="hidden-stats-hint"><svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M10 2L18 17H2L10 2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><line x1="10" y1="7.5" x2="10" y2="12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="10" cy="14.5" r="1.2" fill="currentColor"/></svg><span>${escapeHtml(t("hidden.speculationHint"))}</span></div>`;

  const btn = document.getElementById("hidden-stats-btn");
  if (!btn) return;

  let panel = document.getElementById("hidden-stats-panel");
  const isNew = !panel;
  if (!panel) {
    panel = document.createElement("div");
    panel.className = "hidden-stats-popover";
    panel.id = "hidden-stats-panel";
    document.body.appendChild(panel);
  }
  panel.innerHTML = `${sectionsHtml}${hintHtml}`;
  _positionHiddenStatsPanel(panel, btn);

  if (isNew && animate) {
    void panel.offsetHeight;
    requestAnimationFrame(() => panel.classList.add("show"));
  } else {
    panel.classList.add("show");
  }

  EFTForge.state.hiddenStatsOpen = true;
  btn.classList.add("open");
}

// Anchors the popover to the toggle button, popping out to the right; falls
// back to the left if there isn't enough room (narrow window), and always
// clamps its height to whatever vertical space is left below the button so
// it scrolls internally instead of running off the bottom of the screen.
function _positionHiddenStatsPanel(panel, btn) {
  const margin = 10;
  const width = panel.offsetWidth || 380;
  const rect = btn.getBoundingClientRect();
  const view = EFTForge.shell.viewport();

  let left = rect.right + margin;
  if (left + width + margin > view.width) {
    left = Math.max(margin, rect.left - width - margin);
  }
  const top = Math.max(margin, Math.min(rect.top, view.height - margin - 100));

  panel.style.left = left + "px";
  panel.style.top = top + "px";
  panel.style.maxHeight = (view.height - top - margin) + "px";
}

function _removeHiddenStatsPanel() {
  const existing = document.getElementById("hidden-stats-panel");
  if (existing) {
    existing.classList.remove("show");
    existing.addEventListener("transitionend", () => existing.remove(), { once: true });
    setTimeout(() => existing.remove(), 250);
  }
  EFTForge.state.hiddenStatsOpen = false;
  const btn = document.getElementById("hidden-stats-btn");
  if (btn) btn.classList.remove("open");
}

// ---------------------------------------------------
// Price View toggle (called from index.html onclick)
// ---------------------------------------------------

function _applyViewMode(priceView) {
    EFTForge.state.priceView = priceView;
    const tableContainer = document.getElementById("attachment-table-container");
    if (tableContainer.innerHTML) {
        tableContainer.innerHTML = "";
        const placeholder = document.getElementById("attachment-placeholder");
        if (placeholder) placeholder.style.display = "flex";
        document.querySelectorAll(".tree-slot.active-slot")
            .forEach(el => el.classList.remove("active-slot"));
        EFTForge.state.lastSlot       = null;
        EFTForge.state.lastParentNode = null;
    }

    const stats    = document.getElementById("stats");
    const slots    = document.getElementById("slots");
    const price    = document.getElementById("price-overview");

    const _animateIn = (el) => {
        el.classList.remove("panel-enter");
        void el.offsetWidth; // force reflow to restart animation
        el.classList.add("panel-enter");
        el.addEventListener("animationend", () => el.classList.remove("panel-enter"), { once: true });
    };

    stats.style.display = priceView ? "none" : "";
    slots.style.display = priceView ? "none" : "";
    price.style.display = priceView ? "flex"  : "none";

    if (priceView) {
        _animateIn(price);
    } else {
        _animateIn(stats);
        _animateIn(slots);
    }

    document.getElementById("view-build-btn")?.classList.toggle("active", !priceView);
    document.getElementById("view-price-btn")?.classList.toggle("active",  priceView);
}

function showBuildView() {
    if (!EFTForge.state.priceView) return;
    _applyViewMode(false);
    EFTForge.utils.updateBlobColor();
    refreshBuildStats();
}

function showPriceView() {
    if (EFTForge.state.priceView) return;
    _applyViewMode(true);
    EFTForge.utils.updateBlobColor();
    renderPriceOverview();
}

function updateViewToggleLabels() {
    const { t } = EFTForge.lang;
    const buildBtn = document.getElementById("view-build-btn");
    const priceBtn = document.getElementById("view-price-btn");
    if (buildBtn) buildBtn.textContent = t("stats.buildView");
    if (priceBtn) priceBtn.textContent = t("stats.priceView");
    window._updateTreeViewToggle?.();
}

// ---------------------------------------------------
// Ammo dropdown disabled state
// ---------------------------------------------------

function syncAmmoDisabledState() {
  const { t } = EFTForge.lang;
  const disabled = !(EFTForge.state.assumeFullMag ?? true);
  for (const id of ["ammo-select-custom", "ubgl-ammo-select-custom"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.classList.toggle("ammo-disabled", disabled);
    if (disabled) {
      el.dataset.tooltip = `${t("stats.ammoDisabledTip")}`;
    } else {
      delete el.dataset.tooltip;
    }
    if (el._ammoDisabledHandler) {
      el.removeEventListener("click", el._ammoDisabledHandler);
      el._ammoDisabledHandler = null;
    }
  }
}

// ---------------------------------------------------
// Build stats refresh
// ---------------------------------------------------

async function refreshBuildStats() {
  if (!EFTForge.state.currentGun) return null;

  syncBuildDisplayName();

  const attachmentIds = collectAttachmentIds(EFTForge.state.buildTree);

  const ammoSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById("ammo-select"));
  const assumeFull = EFTForge.state.assumeFullMag ?? true;
  const selectedAmmo = ammoSelect ? ammoSelect.value : null;
  const strengthLevel = EFTForge.state.currentStrengthLevel;

  // Sync UBGL selector first, then read its value (sync may set/restore the selection)
  await syncUbglAmmoSelector();
  syncAmmoDisabledState();
  // The preview draws the loaded rounds, so the toggle and ammo pickers feed it too;
  // it returns early when nothing it depends on changed.
  window.scheduleBuildPreview?.();

  if (EFTForge.state.priceView) {
      renderPriceOverview();
      return null;
  }

  const ubglAmmoSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById("ubgl-ammo-select"));
  const selectedUbglAmmo = ubglAmmoSelect ? ubglAmmoSelect.value : null;

  try {
      const data = await calculateBuild({
          base_item_id: EFTForge.state.currentGun.id,
          attachment_ids: attachmentIds,
          assume_full_mag: assumeFull,
          selected_ammo_id: selectedAmmo,
          selected_ubgl_ammo_id: selectedUbglAmmo || null,
          strength_level: strengthLevel,
          equip_ergo_modifier: EFTForge.state.currentEquipErgoModifier
      });
      await updateStatsPanel(data);
      return data;

  } catch (err) {
      console.error("Failed to calculate build stats:", err);
      showToast(t("toast.connectionError"), t("toast.serverUnreachable") + " " + (EFTForge.config.IS_LOCAL_DEV ? t("toast.networkHintDev") : t("toast.networkHintProd")), 5000);
      return null;
  }
}

async function updateStatsPanel(data, { preloadedAmmo = null, preloadedUbglAmmo = null, _fromInit = false } = {}) {
  const { t } = EFTForge.lang;

  const statsBox = document.getElementById("stats");

  if (!EFTForge.state.currentGun) {
    if (EFTForge.state.hiddenStatsOpen) _removeHiddenStatsPanel();
    statsBox.innerHTML = `
      <div style="opacity:0.5; padding:40px; text-align:center;">
        ${t("stats.selectWeapon")}
      </div>
    `;
    return;
  }

    if (!data) {
        return;
    }

  // Create controls once
  if (!document.getElementById("stats-content")) {

    statsBox.innerHTML = `
      <div class="mag-controls">
        <button class="compare-toggle" id="full-mag-toggle">
          <span class="full-mag-label">${t("stats.fullMag")}</span><span class="full-mag-label-short">${t("stats.fullMagShort")}</span>
          <span class="compare-toggle-track"><span class="compare-toggle-knob"></span></span>
        </button>
        <select id="ammo-select"></select>
        <button type="button" class="back-button armor-sim-open-btn" id="armor-sim-open-btn" title="${t("armorSim.openFromBuildTip")}"${EFTForge.state.publishMode ? " disabled" : ""}>${t("armorSim.openFromBuild")}</button>
      </div>
      <div class="mag-controls" id="ubgl-ammo-row" style="display:none;">
        <span class="ubgl-ammo-label">${t("stats.ubglAmmoRow")}</span>
        <select id="ubgl-ammo-select"></select>
      </div>

      <div id="stats-content"></div>
    `;

    document.getElementById("full-mag-toggle")
        .classList.toggle("active", EFTForge.state.assumeFullMag ?? true);

    document.getElementById("armor-sim-open-btn")
        ?.addEventListener("click", () => EFTForge.armorSim?.openFromBuild());

    document
      .getElementById("full-mag-toggle")
      .addEventListener("click", () => {
        EFTForge.state.assumeFullMag = !EFTForge.state.assumeFullMag;
        document.getElementById("full-mag-toggle")
            .classList.toggle("active", EFTForge.state.assumeFullMag);
        syncAmmoDisabledState();
        refreshBuildStats();
      });

    document
      .getElementById("ammo-select")
      .addEventListener("change", () => {
        const caliber = EFTForge.state.currentGun?.caliber;
        if (caliber) {
          const sel = /** @type {HTMLSelectElement | null} */ (document.getElementById("ammo-select"));
          const prefs = JSON.parse(localStorage.getItem("eftforge_ammo_prefs") || "{}");
          prefs[caliber] = sel.value;
          localStorage.setItem("eftforge_ammo_prefs", JSON.stringify(prefs));
        }
        refreshBuildStats();
      });

    setupCustomSelect("ammo-select");

    document
      .getElementById("ubgl-ammo-select")
      .addEventListener("change", () => {
        const ubglItem = detectInstalledUbgl();
        if (ubglItem?.caliber) {
          const sel = /** @type {HTMLSelectElement | null} */ (document.getElementById("ubgl-ammo-select"));
          const prefs = JSON.parse(localStorage.getItem("eftforge_ubgl_ammo_prefs") || "{}");
          prefs[ubglItem.caliber] = sel.value;
          localStorage.setItem("eftforge_ubgl_ammo_prefs", JSON.stringify(prefs));
        }
        refreshBuildStats();
      });

    await loadAmmoForGun(EFTForge.state.currentGun, preloadedAmmo);
    await syncUbglAmmoSelector(preloadedUbglAmmo);
    syncAmmoDisabledState();
    // If we have preloaded stats, render directly without an extra calculateBuild call.
    // Not in Arena: the server worked them out with the caliber's first round, which the
    // build's class may not be allowed to load.
    if (_fromInit && !EFTForge.arena?.isActive()) {
      await updateStatsPanel(data);
    } else {
      await refreshBuildStats();
    }
    return;
  }

  const content = document.getElementById("stats-content");

  const savedEquipErgoPanel = document.getElementById("equip-ergo-panel");
  const savedSkillsPanel = document.getElementById("skills-panel");
  savedEquipErgoPanel?.remove();
  savedSkillsPanel?.remove();
  document.getElementById("hidden-stats-panel")?.remove();

  const trueErgo = parseFloat(data.true_ergo_delta ?? 0);
  const totalErgo = parseFloat(data.total_ergo ?? 0);
  const totalWeight = parseFloat(data.total_weight ?? 0);
  EFTForge.state.lastTotalWeight = totalWeight;
  EFTForge.state.lastTotalErgo = totalErgo;
  EFTForge.state.lastRecoilV = data.recoil_vertical ?? null;
  EFTForge.state.lastRecoilH = data.recoil_horizontal ?? null;
  EFTForge.state.lastAccuracyMoa = data.accuracy_moa ?? null;
  EFTForge.state.lastSightingRange = data.sighting_range ?? null;
  EFTForge.state.lastMuzzleVelocity = data.muzzle_velocity ?? null;
  // The armor simulator flies the bullet from the build's summed velocity percent
  EFTForge.state.lastVelocityModifierPct = data.velocity_modifier_pct ?? null;
  EFTForge.state.lastTrueErgo = parseFloat(data.true_ergo_delta ?? 0);
  EFTForge.state.lastOverswing  = data.overswing ?? false;
  EFTForge.state.lastArmStamina = data.arm_stamina ?? null;
  EFTForge.state.lastHeatFactor           = data.heat_factor ?? null;
  EFTForge.state.lastCoolingFactor        = data.cooling_factor ?? null;
  EFTForge.state.lastDurabilityBurnFactor = data.durability_burn_factor ?? null;
  EFTForge.state.lastLoudness             = data.loudness ?? null;
  // The 3D view aims with our totals, not its own sums.
  EFTForge.builder3d?.onStats();

  const trueErgoClass = trueErgo >= 0 ? "positive" : "negative";
  const nearOverswing = trueErgo >= 0 && trueErgo < TED_WARN && EFTForge.state.currentEquipErgoModifier === 0;
  const overswingClass = data.overswing ? "negative" : "positive";

  const armStamina = data.arm_stamina ?? null;
  const aimSway = parseFloat(data.aim_sway ?? 0);

  // Snapshot current fill widths so the transition starts from the previous value
  const prevFills = /** @type {NodeListOf<HTMLElement>} */ (content.querySelectorAll(".stat-bar-fill"));
  const isFirstRender = prevFills.length === 0;
  const prevErgoW = prevFills[0]?.style.width || "0%";
  const prevRVW   = prevFills[1]?.style.width || "0%";
  const prevRHW   = prevFills[2]?.style.width || "0%";
  const prevAccW  = prevFills[3]?.style.width || "0%";

  const sightingRange = data.sighting_range ?? null;
  const accuracyMoa = data.accuracy_moa ?? null;
  const muzzleVelocity = data.muzzle_velocity ?? null;
  // Bar fill: higher MOA = more fill (same direction as recoil bars). Cap at 10 MOA.
  const accuracyBarPct = accuracyMoa !== null ? Math.min(accuracyMoa / 10, 1) * 100 : 0;
  const accuracyDisplay = accuracyMoa !== null ? accuracyMoa.toFixed(2) + " MOA" : "-";

  if (isFirstRender) {
    content.style.height = "0";
    content.style.overflow = "hidden";
    content.style.opacity = "0";
  }

  content.innerHTML = `
    <div class="stats-section">
      <div class="section-title stats-title-row">
        <span>${t("stats.title")}</span>
        <span class="stats-title-btns">
          ${EFTForge.arena?.saveButtonHtml() || ""}
          <button class="hidden-stats-btn${savedSkillsPanel ? " open" : ""}" id="skills-btn" data-tooltip="${t("stats.skillsTooltip")}"><span class="hidden-stats-label">${t("stats.skills")}</span></button>
          <button class="hidden-stats-btn${EFTForge.state.hiddenStatsOpen ? " open" : ""}" id="hidden-stats-btn" data-tooltip="${t("hidden.tooltip")}"><span class="hidden-stats-label">${t("hidden.title")}</span><span class="hidden-stats-arrow">&#9656;</span></button>
        </span>
      </div>

      <div class="stat-bar-row">
        <div class="stat-bar-label">${t("stats.ergo")}</div>
        <div class="stat-bar-track">
          <div class="stat-bar-fill ergo-bar" style="width:${prevErgoW}" data-target="${Math.max(0, Math.min(totalErgo, 100))}"></div>
          <div class="stat-bar-value"><span id="stat-ergo-value">${fmtErgo(totalErgo)}</span></div>
        </div>
      </div>

      <div class="stat-bar-row">
        <div class="stat-bar-label">${t("stats.verRecoil")}</div>
        <div class="stat-bar-track">
          <div class="stat-bar-fill recoil-bar" style="width:${prevRVW}" data-target="${data.recoil_vertical !== null && data.recoil_vertical !== undefined ? Math.min(Math.round(data.recoil_vertical), 500) / 5 : 0}"></div>
          <div class="stat-bar-value"><span id="stat-recoil-v-value">${data.recoil_vertical !== null && data.recoil_vertical !== undefined ? Math.round(data.recoil_vertical) : "-"}</span></div>
        </div>
      </div>

      <div class="stat-bar-row">
        <div class="stat-bar-label">${t("stats.horRecoil")}</div>
        <div class="stat-bar-track">
          <div class="stat-bar-fill recoil-bar" style="width:${prevRHW}" data-target="${data.recoil_horizontal !== null && data.recoil_horizontal !== undefined ? Math.min(Math.round(data.recoil_horizontal), 500) / 5 : 0}"></div>
          <div class="stat-bar-value"><span id="stat-recoil-h-value">${data.recoil_horizontal !== null && data.recoil_horizontal !== undefined ? Math.round(data.recoil_horizontal) : "-"}</span></div>
        </div>
      </div>

      <div class="stat-bar-row">
        <div class="stat-bar-label">${t("stats.accuracy")}</div>
        <div class="stat-bar-track">
          <div class="stat-bar-fill accuracy-bar" style="width:${prevAccW}" data-target="${accuracyBarPct}"></div>
          <div class="stat-bar-value">${accuracyDisplay}</div>
        </div>
      </div>
      ${EFTForge.arena?.isActive() ? EFTForge.arena.statBarHtml(prevFills[4]?.style.width) : ""}

      <div class="stats-divider"></div>

      <div class="stat-subsection">
      <div class="stat-subsection-cols">
      <div class="stat-col">
      <div class="stat-row stat-row-weight"><span class="stat-label">${t("stats.weight")}</span><span>${totalWeight.toFixed(3)} kg</span></div>
      <div class="stat-row stat-row-eed">
        <span class="stat-label">${t("stats.trueErgo")}<span class="stamina-info-btn${nearOverswing ? " eed-warn-active" : ""}" id="equip-ergo-info-btn" data-tooltip="${t("stats.configEquipErgoTooltip")}">i</span>:</span>
        <span id="true-ergo-value-span" class="${trueErgoClass}">${fmtTrueErgo(trueErgo)}</span>${nearOverswing ? `<span class="eed-warning-icon" data-tooltip="${t("stats.trueErgoWarnTooltip")}">⚠</span>` : ""}
      </div>
      <div class="stat-row">
        <span class="stat-label" data-tooltip="${t("stats.aimSwayTip")}">${t("stats.overswing")}</span>
        <span id="overswing-value-span" class="${overswingClass}">${fmtOverswing(data.overswing, aimSway)}</span>
      </div>
      </div>
      <div class="stat-col">
      <div class="stat-row" id="arm-stam-row">
        <span class="stat-label">${t("stats.armStamina")}<span class="stamina-info-btn" id="stamina-info-btn" data-tooltip="${t("stats.armStaminaInfoTip")}">i</span>:</span>
        <span id="arm-stamina-value">${fmtArmStamina(armStamina)}</span>
      </div>
      ${sightingRange !== null ? `<div class="stat-row"><span class="stat-label">${t("stats.sightingRange")}</span><span>${sightingRange} m</span></div>` : ""}
      <div class="stat-row"><span class="stat-label">${t("stats.muzzleVelocity")}</span><span>${muzzleVelocity !== null ? muzzleVelocity + " m/s" : t("stats.noAmmo")}</span></div>
      </div>
      </div>
      </div>
    </div>
  `;

  // Refresh the popover's content (heat/cooling/durability factors change with
  // attachments) if it was left open across this stats recalculation. Skip the
  // opening animation - it was already visible, this is just a data refresh.
  if (EFTForge.state.hiddenStatsOpen && EFTForge.state.currentGun) {
    _insertHiddenStatsPanel(false);
  }

  EFTForge.arena?.wireStatsRow();

  // Hidden stats button
  document.getElementById("hidden-stats-btn")?.addEventListener("click", () => {
    if (document.getElementById("hidden-stats-panel")) {
      _removeHiddenStatsPanel();
    } else {
      _insertHiddenStatsPanel();
    }
  });

  // The Skills button and arm stamina's i both open the skill levels panel
  document.getElementById("skills-btn")?.addEventListener("click", _toggleSkillsPanel);
  document.getElementById("stamina-info-btn").addEventListener("click", _toggleSkillsPanel);

  // On first render, grow height from 0 so the tree slides down smoothly
  if (isFirstRender && content.scrollHeight === 0) {
    // Rendered while hidden (the 3D view's current build panel collapsed): nothing to
    // measure, so skip the reveal instead of pinning the panel at 0px for good.
    content.style.height = "";
    content.style.overflow = "";
    content.style.opacity = "";
  } else if (isFirstRender) {
    const targetHeight = content.scrollHeight;
    content.style.transition = "height 0.3s ease, opacity 0.25s ease";
    requestAnimationFrame(() => requestAnimationFrame(() => {
      content.style.height = targetHeight + "px";
      content.style.opacity = "1";
    }));
    const onHeightDone = (e) => {
      if (e.propertyName !== "height") return;
      content.removeEventListener("transitionend", onHeightDone);
      content.style.height = "";
      content.style.overflow = "";
      content.style.opacity = "";
      content.style.transition = "";
    };
    content.addEventListener("transitionend", onHeightDone);
  }

  // Animate stat bar fills from 0 to their target widths
  requestAnimationFrame(() => requestAnimationFrame(() => {
    /** @type {NodeListOf<HTMLElement>} */ (content.querySelectorAll(".stat-bar-fill[data-target]")).forEach(el => {
      el.style.width = el.dataset.target + "%";
    });
  }));

  // Make the TrueErgo warning triangle also open the same panel
  document.querySelector(".eed-warning-icon")?.addEventListener("click", () =>
      document.getElementById("equip-ergo-info-btn")?.click()
  );

  // Toggle equip ergo panel on i button click
  document.getElementById("equip-ergo-info-btn").addEventListener("click", () => {
      const existing = document.getElementById("equip-ergo-panel");
      if (existing) {
          existing.style.height = existing.scrollHeight + "px";
          existing.style.opacity = "1";
          void existing.offsetHeight;
          existing.style.height = "0px";
          existing.style.opacity = "0";
          existing.style.marginTop = "0px";
          existing.style.padding = "0px";
          existing.style.borderWidth = "0px";
          setTimeout(() => existing.remove(), 200);
      } else {
          const panel = document.createElement("div");
          panel.className = "stamina-panel";
          panel.id = "equip-ergo-panel";
          panel.innerHTML = `
                <div class="stamina-disclaimer"><strong style="color:#eee;">${t("stats.trueErgoLabel")}</strong> ${t("stats.trueErgoDesc")}</div>
                <div class="stamina-disclaimer"><strong style="color:#eee;">${t("stats.overswing")}</strong> ${t("stats.overswingDesc")}</div>
              <div class="strength-control">
                  <label style="color:#eee;">${t("stats.equipErgoLabel")}</label>
                  <div class="stamina-disclaimer">${t("stats.equipErgoDisclaimer")}</div>
                  <div class="strength-input-row">
                      <input type="range" id="equip-ergo-slider" min="0" max="100" step="1" value="${Math.round(-EFTForge.state.currentEquipErgoModifier * 100)}" />
                      <span class="input-prefix">-</span><input type="number" id="equip-ergo-input" min="0" max="100" value="${Math.round(-EFTForge.state.currentEquipErgoModifier * 100)}" />
                      <span class="input-suffix">%</span>
                  </div>
              </div>
          `;
          document.getElementById("overswing-value-span").closest(".stat-subsection-cols").after(panel);

          panel.style.height = "0px";
          panel.style.opacity = "0";
          void panel.offsetHeight;
          panel.style.height = panel.scrollHeight + "px";
          panel.style.opacity = "1";
          panel.addEventListener("transitionend", () => {
              panel.style.height = "";
              panel.style.opacity = "";
          }, { once: true });

          wireEquipErgoControls();
      }
  });

  if (savedEquipErgoPanel) {
    document.getElementById("overswing-value-span")?.closest(".stat-subsection-cols")?.after(savedEquipErgoPanel);
    wireEquipErgoControls();
  }
  if (savedSkillsPanel) {
    content.querySelector(".stats-title-row")?.after(savedSkillsPanel);
    _syncSkillsPanel(); // another weapon may have another weapon skill
  }
  _renderSkillProjections();
}

// Skill levels, 0 to 51 (51 is elite), each weapon skill its own. We share them with the 3D
// view's ADS skills by keeping them under its storage key, so a level set in one shows in
// the other (it saves through _saveSkillLevels, which knows the weapon's skill). Strength
// is the exception: it lives in the app state (see _applyStrengthLevel).
const SKILLS_KEY = "eftforge_b3d_skills";
const SKILL_KEYS = ["weapon", "endurance"];
const SKILL_ELITE = 51;
// The game's per level buffs (SkillManager), which stop growing at level 50.
const SKILL_BUFF_MAX_LEVEL = 50;
const WEAPON_SKILL_ERGO_PER_LEVEL = 0.002;
const WEAPON_SKILL_RECOIL_PER_LEVEL = 0.003;
const ENDURANCE_ELITE_HANDS = 0.5;     // elite Endurance: +50% arm stamina
// The skill pictures the Atlas player lookup draws, from tarkov.dev, by the game's skill id.
const skillIconUrl = (id) => `https://assets.tarkov.dev/skill-${id}-icon.webp`;
// A weapon's skill when the gun carries none of its own (data synced before weapon_skill
// existed): our weapon categories follow tarkov.dev's handbook, which matches the game's
// item classes for all but a few guns (the backend's weapon_skill has those right).
const WEAPON_SKILL_BY_CATEGORY = {
    "Assault rifle": "Assault",
    "Assault carbine": "Assault",
    "SMG": "SMG",
    "Handgun": "Pistol",
    "Revolver": "Revolver",
    "Shotgun": "Shotgun",
    "Marksman rifle": "DMR",
    "Sniper rifle": "Sniper",
    "Machinegun": "LMG",
};

// Strength: the normal arm stamina counts it, so it is kept in the app state (the backend and
// the optimizer take it too) and changing it redraws that stat in place, without a rebuild.
function _applyStrengthLevel(level) {
    const val = Math.max(0, Math.min(SKILL_ELITE, Math.round(Number(level) || 0)));
    EFTForge.state.currentStrengthLevel = val;
    localStorage.setItem("eftforge_strength_level", String(val));
    const armStamina = calcArmStamina(EFTForge.state.lastTotalWeight, EFTForge.state.lastTotalErgo, val, EFTForge.state.currentEquipErgoModifier);
    const staminaSpan = document.getElementById("arm-stamina-value");
    if (staminaSpan) staminaSpan.textContent = fmtArmStamina(armStamina);
}

// Strength set from outside our controls (the 3D view's ADS skills).
function _setStrengthLevel(level) {
    const val = Math.max(0, Math.min(SKILL_ELITE, Math.round(Number(level) || 0)));
    if (val === EFTForge.state.currentStrengthLevel) return;
    _applyStrengthLevel(val);
    _syncSkillsPanel();
    _renderSkillProjections();
}

function _readSkillStore() {
    try { return JSON.parse(localStorage.getItem(SKILLS_KEY)) || {}; } catch { return {}; }
}

const _clampSkill = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(SKILL_ELITE, Math.round(v))) : null);

// The levels for the current weapon: "weapon" is its own skill's level, since every weapon
// skill levels on its own in the game. They are kept per skill id under weaponSkills; a
// skill not set yet starts at the single weapon level we kept before (saved.weapon), else 0.
function _skillLevels() {
    const saved = _readSkillStore();
    /** @type {Record<string, number>} */
    const levels = {};
    for (const key of SKILL_KEYS) levels[key] = _clampSkill(Number(saved[key])) ?? 0;
    const id = _weaponSkill();
    levels.weapon = id ? (_clampSkill(Number(saved.weaponSkills?.[id])) ?? _clampSkill(Number(saved.weapon)) ?? 0) : 0;
    return levels;
}

// Save levels ({key: level}, any of them): "weapon" goes to the current weapon's own skill
// (nowhere for a weapon without one), Strength is not ours to keep (see _applyStrengthLevel),
// and the rest (the 3D view's Aim Drills too) as they are.
function _saveSkillLevels(levels) {
    const saved = _readSkillStore();
    for (const [key, raw] of Object.entries(levels || {})) {
        const val = _clampSkill(Number(raw));
        if (val === null || key === "strength") continue;
        if (key === "weapon") {
            const id = _weaponSkill();
            if (id) saved.weaponSkills = { ...saved.weaponSkills, [id]: val };
        } else {
            saved[key] = val;
        }
    }
    try { localStorage.setItem(SKILLS_KEY, JSON.stringify(saved)); } catch { /* private mode */ }
}

// The current weapon's skill as the game's skill id (Assault, SMG, ...), or null for a
// weapon the game gives none (grenade launchers).
function _weaponSkill() {
    const gun = EFTForge.state.currentGun;
    if (!gun) return null;
    return gun.weapon_skill || WEAPON_SKILL_BY_CATEGORY[gun.weapon_category] || null;
}

function _weaponSkillName() {
    const id = _weaponSkill();
    return id ? t(`stats.weaponSkill.${id}`) : null;
}

// What the panel's stats become in raid with the skill levels: the same formulas as the
// normal stats, with the weapon skill's ergonomics added to the equipment modifier (the
// game sums them: ErgonomicsTotal * (1 + skill + equipment)) and the recoil scaled as the
// game scales its kick, (1 + mods) * (1 - weapon skill). The game also has a Recoil Control
// skill in that formula, but leaves it out of its skill list, so no profile ever loads a
// level for it and it stays 0 (SkillManager: DisplayList, GetSkill); we leave it out too.
// Keyed by the id of the value each one goes in front of; null where there is nothing to show.
function _skillProjections() {
    const s = EFTForge.state, lv = _skillLevels();
    const buffLevel = (key) => Math.min(SKILL_BUFF_MAX_LEVEL, lv[key]);
    const weaponLevel = _weaponSkill() ? buffLevel("weapon") : 0;
    const ergoDelta = weaponLevel * WEAPON_SKILL_ERGO_PER_LEVEL;
    const recoilFactor = Math.max(0, 1 - weaponLevel * WEAPON_SKILL_RECOIL_PER_LEVEL);
    const ergo = Number(s.lastTotalErgo) || 0, weight = Number(s.lastTotalWeight) || 0;
    const b = (s.currentEquipErgoModifier ?? 0) + ergoDelta;
    const sway = calcAimSway(ergo, weight, b);
    const stamina = calcArmStamina(weight, ergo, s.currentStrengthLevel, b);
    const recoil = (v) => (v === null || v === undefined ? null : String(Math.round(v * recoilFactor)));
    return {
        "stat-ergo-value": fmtErgo(ergo * (1 + ergoDelta)),
        "stat-recoil-v-value": recoil(s.lastRecoilV),
        "stat-recoil-h-value": recoil(s.lastRecoilH),
        "true-ergo-value-span": fmtTrueErgo(calcTrueErgoDelta(ergo, weight, b)),
        "overswing-value-span": fmtOverswing(sway > 0, sway * 100),
        "arm-stamina-value": fmtArmStamina(stamina === null ? null
            : stamina * (lv.endurance >= SKILL_ELITE ? 1 + ENDURANCE_ELITE_HANDS : 1)),
    };
}

// Put "(skilled value)" in front of each stat the skills change, and take it away where
// they change nothing. The normal numbers stay as they are, so builds still compare evenly.
function _renderSkillProjections() {
    if (!EFTForge.state.currentGun) return;
    for (const [id, text] of Object.entries(_skillProjections())) {
        const valueEl = document.getElementById(id);
        if (!valueEl) continue;
        const prev = valueEl.previousElementSibling;
        let tag = prev?.classList.contains("skill-proj") ? /** @type {HTMLElement} */ (prev) : null;
        if (text === null || text === valueEl.textContent) {
            tag?.remove();
            continue;
        }
        if (!tag) {
            tag = document.createElement("span");
            tag.className = "skill-proj";
            tag.dataset.tooltip = t("stats.skillProjTip");
            valueEl.before(tag);
        }
        tag.textContent = `(${text})`;
    }
}

// One compact cell per skill: its picture, name and level box over a slider. The weapon
// skill's picture and name follow the weapon (_syncSkillsPanel fills them in).
function _skillCellHtml(key, icon, name, tip) {
    return `
        <div class="skill-cell" data-skill="${key}">
            <div class="skill-head" data-tooltip="${tip}">
                <img class="skill-icon" alt=""${icon ? ` src="${skillIconUrl(icon)}"` : " hidden"} />
                <span class="skill-name">${name}</span>
                <input type="number" class="skill-input" data-skill="${key}" min="0" max="${SKILL_ELITE}" />
            </div>
            <input type="range" class="skill-slider" data-skill="${key}" min="0" max="${SKILL_ELITE}" step="1" />
        </div>`;
}

function _skillsPanelHtml() {
    return `<div class="stamina-disclaimer skills-note">${t("stats.skillsDisclaimer")}</div>
        <div class="skills-grid">
            ${_skillCellHtml("weapon", null, t("stats.skillWeapon"), t("stats.skillWeaponTip"))}
            ${_skillCellHtml("strength", "Strength", t("stats.skillStrength"), t("stats.skillStrengthTip"))}
            ${_skillCellHtml("endurance", "Endurance", t("stats.skillEndurance"), t("stats.skillEnduranceTip"))}
        </div>`;
}

// Show the stored levels in the panel, and the current weapon's skill in its cell.
function _syncSkillsPanel() {
    const panel = document.getElementById("skills-panel");
    if (!panel) return;
    const lv = { ..._skillLevels(), strength: EFTForge.state.currentStrengthLevel ?? 10 };
    panel.querySelectorAll("input[data-skill]").forEach((el) => {
        const input = /** @type {HTMLInputElement} */ (el);
        // Leave a number box being typed in alone; its slider still follows.
        if (input.type === "range" || document.activeElement !== input) input.value = String(lv[input.dataset.skill] ?? 0);
    });
    const cell = panel.querySelector('.skill-cell[data-skill="weapon"]');
    if (!cell) return;
    const id = _weaponSkill();
    const icon = /** @type {HTMLImageElement} */ (cell.querySelector(".skill-icon"));
    if (id && icon.dataset.skill !== id) {
        icon.dataset.skill = id;
        icon.hidden = false;
        icon.src = skillIconUrl(id);
    } else if (!id) {
        icon.hidden = true;
        delete icon.dataset.skill;
    }
    cell.querySelector(".skill-name").textContent = id ? _weaponSkillName() : t("stats.skillWeapon");
    /** @type {HTMLElement} */ (cell.querySelector(".skill-head")).dataset.tooltip = t(id ? "stats.skillWeaponTip" : "stats.skillWeaponNone");
    cell.classList.toggle("is-off", !id);
    cell.querySelectorAll("input").forEach((input) => { input.disabled = !id; });
}

function _setSkillLevel(key, level) {
    const val = Math.max(0, Math.min(SKILL_ELITE, Math.round(Number(level) || 0)));
    if (key === "strength") {
        _applyStrengthLevel(val);
    } else {
        _saveSkillLevels({ [key]: val });
    }
    _syncSkillsPanel();
    _renderSkillProjections();
    // The 3D view's ADS model takes the same levels.
    EFTForge.builder3d?.onAimSettings();
}

// Only the stored levels and the projections change here, so dragging never rebuilds the panel.
function wireSkillControls(panel) {
    panel.querySelectorAll("input[data-skill]").forEach((el) => {
        const input = /** @type {HTMLInputElement} */ (el);
        input.addEventListener("input", () => {
            if (input.type === "number") input.value = input.value.replace(/[^0-9]/g, "");
            const val = parseInt(input.value);
            if (!isNaN(val)) _setSkillLevel(input.dataset.skill, val);
        });
        // An emptied number box goes back to the stored level.
        if (input.type === "number") input.addEventListener("change", () => { input.blur(); _syncSkillsPanel(); });
    });
    // A skill picture that fails to load just leaves its name.
    panel.querySelectorAll(".skill-icon").forEach((img) => {
        img.addEventListener("error", () => { /** @type {HTMLElement} */ (img).hidden = true; });
    });
}

function _toggleSkillsPanel() {
    const btn = document.getElementById("skills-btn");
    if (document.getElementById("skills-panel")) {
        closeConfigPanel("skills-panel");
        btn?.classList.remove("open");
        return;
    }
    const titleRow = document.querySelector("#stats-content .stats-title-row");
    if (!titleRow) return;
    const panel = document.createElement("div");
    panel.className = "stamina-panel skills-panel";
    panel.id = "skills-panel";
    panel.innerHTML = _skillsPanelHtml();
    titleRow.after(panel);
    btn?.classList.add("open");
    wireSkillControls(panel);
    _syncSkillsPanel();

    panel.style.height = "0px";
    panel.style.opacity = "0";
    void panel.offsetHeight;
    panel.style.height = panel.scrollHeight + "px";
    panel.style.opacity = "1";
    panel.addEventListener("transitionend", () => {
        panel.style.height = "";
        panel.style.opacity = "";
    }, { once: true });
}

// Levels changed from outside our panel (the 3D view's ADS skills).
function _onSkillsChanged() {
    _syncSkillsPanel();
    _renderSkillProjections();
}

// Warn below this much TED with no equipment modifier set: typical gear takes 10 to 30%
// off effective ergo, 5 to 15 points on a 50 ergo build.
const TED_WARN = 10;

// Total ergonomics: whole numbers plainly, anything else to one decimal.
function fmtErgo(ergo) {
    return Math.abs(ergo - Math.round(ergo)) < 0.001 ? String(Math.round(ergo)) : ergo.toFixed(1);
}

// TrueErgoDelta, in ergo points.
function fmtTrueErgo(ted) {
    return (ted > 0 ? "+" : "") + Number(ted).toFixed(1);
}

// Overswing plus its aim-in sway strength (0 to 100), e.g. "Yes - 45%". Show "<1%" for a
// build that barely overswings so it never reads "Yes - 0%".
function fmtOverswing(overswing, swayPct) {
    if (!overswing) return t("stats.no") + " - 0%";
    const pct = Number(swayPct) || 0;
    return t("stats.yes") + " - " + (pct < 0.5 ? "<1" : pct.toFixed(0)) + "%";
}

// Arm stamina in seconds, or infinite for a build that drains none.
function fmtArmStamina(seconds) {
    return seconds === null || seconds === undefined ? "∞" : Number(seconds).toFixed(1) + "s";
}

function wireEquipErgoControls() {
    const slider = /** @type {HTMLInputElement | null} */ (document.getElementById("equip-ergo-slider"));
    const numInput = /** @type {HTMLInputElement | null} */ (document.getElementById("equip-ergo-input"));
    if (!slider || !numInput) return;

    function updateEquipErgoDisplay() {
        EFTForge.builder3d?.onAimSettings();
        const trueErgo = calcTrueErgoDelta(EFTForge.state.lastTotalErgo, EFTForge.state.lastTotalWeight, EFTForge.state.currentEquipErgoModifier);
        const aimSway = calcAimSway(EFTForge.state.lastTotalErgo, EFTForge.state.lastTotalWeight, EFTForge.state.currentEquipErgoModifier);
        const overswing = aimSway > 0;

        const trueErgoSpan = document.getElementById("true-ergo-value-span");
        if (trueErgoSpan) {
            trueErgoSpan.className = trueErgo >= 0 ? "positive" : "negative";
            trueErgoSpan.textContent = fmtTrueErgo(trueErgo);
        }

        const eedRow = trueErgoSpan?.closest(".stat-row-eed");
        const infoBtn = document.getElementById("equip-ergo-info-btn");
        if (eedRow) {
            const existing = eedRow.querySelector(".eed-warning-icon");
            if (trueErgo >= 0 && trueErgo < TED_WARN && EFTForge.state.currentEquipErgoModifier === 0) {
                if (!existing) {
                    const icon = document.createElement("span");
                    icon.className = "eed-warning-icon";
                    icon.dataset.tooltip = t("stats.trueErgoWarnTooltip");
                    icon.textContent = "⚠";
                    icon.style.cursor = "pointer";
                    icon.addEventListener("click", () => document.getElementById("equip-ergo-info-btn")?.click());
                    trueErgoSpan.after(icon);
                }
                infoBtn?.classList.add("eed-warn-active");
            } else {
                existing?.remove();
                infoBtn?.classList.remove("eed-warn-active");
            }
        }

        const overswingSpan = document.getElementById("overswing-value-span");
        if (overswingSpan) {
            overswingSpan.className = overswing ? "negative" : "positive";
            overswingSpan.textContent = fmtOverswing(overswing, aimSway * 100);
        }

        const armStamina = calcArmStamina(EFTForge.state.lastTotalWeight, EFTForge.state.lastTotalErgo, EFTForge.state.currentStrengthLevel, EFTForge.state.currentEquipErgoModifier);
        const staminaSpan = document.querySelector("#stamina-info-btn")?.closest(".stat-row")?.lastElementChild;
        if (staminaSpan) staminaSpan.textContent = fmtArmStamina(armStamina);
        _renderSkillProjections();
    }

    slider.addEventListener("input", () => {
        EFTForge.state.currentEquipErgoModifier = -parseInt(slider.value) / 100;
        numInput.value = String(Math.round(-EFTForge.state.currentEquipErgoModifier * 100));
        updateEquipErgoDisplay();
    });

    slider.addEventListener("change", () => {
        updateEquipErgoDisplay();
    });

    numInput.addEventListener("change", () => {
        let val = parseInt(numInput.value);
        if (isNaN(val)) val = 0;
        val = Math.max(0, Math.min(100, val));
        EFTForge.state.currentEquipErgoModifier = -val / 100;
        numInput.value = String(val);
        slider.value = String(val);
        refreshBuildStats();
    });

    numInput.addEventListener("input", () => {
        numInput.value = numInput.value.replace(/[^0-9]/g, "");
        let val = parseInt(numInput.value);
        if (isNaN(val)) return;
        val = Math.max(0, Math.min(100, val));
        EFTForge.state.currentEquipErgoModifier = -val / 100;
        numInput.value = String(val);
        slider.value = String(val);
        updateEquipErgoDisplay();
    });
}

function closeConfigPanel(id) {
    const panel = document.getElementById(id);
    if (!panel) return;
    panel.style.height = panel.scrollHeight + "px";
    panel.style.opacity = "1";
    void panel.offsetHeight;
    panel.style.height = "0px";
    panel.style.opacity = "0";
    panel.style.marginTop = "0px";
    panel.style.padding = "0px";
    panel.style.borderWidth = "0px";
    setTimeout(() => panel.remove(), 200);
}

document.addEventListener("click", (e) => {
    if (!/** @type {Element} */ (e.target).closest("#slots")) return;
    closeConfigPanel("equip-ergo-panel");
    closeConfigPanel("skills-panel");
    document.getElementById("skills-btn")?.classList.remove("open");
    if (document.getElementById("hidden-stats-panel")) {
        _removeHiddenStatsPanel();
    }
}, true);

// The advanced stats popover floats above the whole page, so it needs its own
// outside-click / Escape / resize handling rather than relying on the #slots
// listener above (which only covers clicks inside the workbench).
document.addEventListener("click", (e) => {
    if (!document.getElementById("hidden-stats-panel")) return;
    const target = /** @type {Element} */ (e.target);
    if (target.closest("#hidden-stats-panel") || target.closest("#hidden-stats-btn")) return;
    _removeHiddenStatsPanel();
}, true);

document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.getElementById("hidden-stats-panel")) {
        _removeHiddenStatsPanel();
    }
});

// Re-anchor the popover after its button moves (a window resize, the 3D stats dock
// dragged or scrolled), and close it once the button is no longer shown (dock collapsed).
function _followHiddenStatsBtn() {
    const panel = document.getElementById("hidden-stats-panel");
    const btn = document.getElementById("hidden-stats-btn");
    if (!panel || !panel.classList.contains("show")) return;
    if (!btn || !btn.getClientRects().length) { _removeHiddenStatsPanel(); return; }
    _positionHiddenStatsPanel(panel, btn);
}

window.addEventListener("resize", _followHiddenStatsBtn);

EFTForge.statsPanel = {
    followHiddenStatsBtn: _followHiddenStatsBtn,
    setStrengthLevel: _setStrengthLevel,
    skillLevels: _skillLevels,
    saveSkillLevels: _saveSkillLevels,
    weaponSkillName: _weaponSkillName,
    onSkillsChanged: _onSkillsChanged,
    playerLevelRowHtml,
    attachPlayerLevelListeners,
    setPlayerLevel: _applyPlayerLevel,
};
