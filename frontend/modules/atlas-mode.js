window.EFTForge = window.EFTForge || {};

/* ============================================================
   ATLAS HEADER: GAME MODE SWITCH, SERVERS, PLAYERS AND STATS
   The middle of every Atlas page's header: the game mode toggle (PvE, PvP,
   PvP Season, Arena), then the Changes, Servers, Players and Stats buttons. One toggle for
   the whole site, so the mode is remembered and the next Atlas page opens on it.
   Each page says which modes it has something for:
   - a mode with a link goes to that page (the change trackers: season at /atlas,
     Arena at /atlas/arena, PvP at /atlas/pvp, PvE at /atlas/pve);
   - a mode in `available` stays on the page and calls onSelect (the player lookup);
   - any other mode is shown but can't be picked yet.
   The labels follow the page's language select.
   Under the header, the status strip: the admin's Atlas announcements (blue, green
   or red) and a red strip for each mode the server can't reach the game in, from
   /atlas/api/status (routers/atlas_status.py), polled while the page is visible.
   The same poll lights the status light before the wordmark: green while everything
   works, orange while something is having problems, red while a mode is down. The
   wordmark, logo and light together are the link to /atlas/status.
   Key holders and the admin also get a Docs button (/atlas/docs), badged while there's a
   revision of the guide this browser hasn't opened.
============================================================ */

window.EFTForge.atlasMode = (function () {

    const MODE_STORAGE = 'eftforge_atlas_mode';
    const LANG_STORAGE = 'eftforge_lang';   // shared with the rest of the site
    const MODES = ['pve', 'pvp', 'season', 'arena'];
    // the change tracker of each mode (PvP's and PvE's are empty until they have change sets)
    const TRACKERS = { pve: '/atlas/pve', pvp: '/atlas/pvp', season: '/atlas', arena: '/atlas/arena' };

    const STRINGS = {
        en: { pve: 'PvE', pvp: 'PvP', season: 'PvP S2', arena: 'Arena', main: 'Main',
              label: 'Game mode', soon: 'Coming soon', closed: 'This season has ended', unsupported: 'Unsupported',
              changes: 'Changes', servers: 'Servers', players: 'Players', stats: 'Stats', data: 'Database', imagegen: 'Character Builder', docs: 'Docs', docsNew: 'New',
              eftOnly: 'Average matching times are for EFT only',
              allModes: 'The status page covers every game mode',
              docsModes: 'This guide covers every game mode',
              sizeAuto: 'Auto', sizeLabel: 'Interface size', menu: 'Menu', menuClose: 'Close menu' },
        zh: { pve: 'PvE', pvp: 'PvP', season: 'PvP S2', arena: '竞技场', main: '本体',
              label: '游戏模式', soon: '即将推出', closed: '本赛季已结束', unsupported: '不支持',
              changes: '变动', servers: '服务器', players: '玩家', stats: '统计', data: '数据库', imagegen: '人物生成', docs: '文档', docsNew: '更新',
              eftOnly: '平均匹配时间仅适用于逃离塔科夫',
              allModes: '状态页面涵盖所有游戏模式',
              docsModes: '本说明涵盖所有游戏模式',
              sizeAuto: '自动', sizeLabel: '界面大小', menu: '菜单', menuClose: '关闭菜单' },
    };

    const STATUS_STRINGS = {
        en: { modes: { pve: 'PvE', pvp: 'PvP', season: 'PvP Season 2', arena: 'Arena' },
              outage: mode => `Atlas has lost its connection to the ${mode} game server. Player lookups for ${mode} are unavailable until it's back.`,
              gameOutage: mode => `The ${mode} game servers are down. This is on the game's side, not Atlas'. Player lookups for ${mode} are unavailable until they're back.`,
              dismiss: 'Dismiss',
              led: { operational: 'All systems operational', degraded: 'Some services are having problems',
                     down: 'A game mode is down', unknown: 'Status unavailable' },
              ledMore: 'Click for the Atlas status page' },
        zh: { modes: { pve: 'PvE', pvp: 'PvP', season: 'PvP 第二赛季', arena: '竞技场' },
              outage: mode => `Atlas 与 ${mode} 游戏服务器的连接已中断，恢复前无法查询 ${mode} 玩家。`,
              gameOutage: mode => `${mode} 游戏服务器宕机，这是官方服务器的问题，并非 Atlas 故障。恢复前无法查询 ${mode} 玩家。`,
              dismiss: '关闭',
              led: { operational: '所有服务运行正常', degraded: '部分服务出现问题',
                     down: '有游戏模式中断', unknown: '状态未知' },
              ledMore: '点击查看 Atlas 服务状态' },
    };
    const STATUS_API = '/atlas/api/status';
    const STATUS_POLL_MS = 30000;
    const DISMISSED_STORAGE = 'eftforge_atlas_dismissed';
    const STATUS_LEVELS = ['info', 'success', 'error'];
    const LED_STATES = ['operational', 'degraded', 'down'];
    const LED_GIVE_UP = 3;   // polls in a row that failed before the light says it doesn't know

    /** @type {{ page: string, current: string | null, links: Record<string, string>, available: string[], closed: string[], unsupported: string[], onSelect: ((mode: string) => void) | null, locked: string }} */
    let _opts = { page: '', current: null, links: {}, available: [], closed: [], unsupported: [], onSelect: null, locked: '' };

    function readStorage(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }
    function writeStorage(key, value) {
        try { localStorage.setItem(key, value); } catch { /* private window: the switch still works */ }
    }

    // The last mode picked anywhere on Atlas, season when there's none yet
    function stored() {
        const mode = readStorage(MODE_STORAGE);
        return mode && MODES.includes(mode) ? mode : 'season';
    }

    function lang() {
        const select = /** @type {HTMLSelectElement | null} */ (document.getElementById('lang-select'));
        const value = select && select.value ? select.value : readStorage(LANG_STORAGE);
        return value === 'zh' ? 'zh' : 'en';
    }

    /* ---------- status strip ---------- */

    /** @type {{ overall: string, announcements: any[], outages: any[] }} */
    let _status = { overall: 'unknown', announcements: [], outages: [] };
    let _statusFailures = 0;
    /** @type {HTMLElement | null} */
    let _strips = null;
    /** @type {number | null} */
    let _statusTimer = null;

    function dismissed() {
        try {
            const ids = JSON.parse(readStorage(DISMISSED_STORAGE) || '[]');
            return Array.isArray(ids) ? ids : [];
        } catch { return []; }
    }

    // a strip of one level with one line of text, and a close button when the visitor may close it
    function strip(level, text, onDismiss) {
        const s = /** @type {Record<string, any>} */ (STATUS_STRINGS[lang()]);
        const row = document.createElement('div');
        row.className = `atlas-status-strip atlas-status-${level}`;
        row.setAttribute('role', level === 'error' ? 'alert' : 'status');
        const message = document.createElement('span');
        message.className = 'atlas-status-text';
        message.textContent = text;
        row.appendChild(message);
        if (onDismiss) {
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'atlas-status-close';
            close.setAttribute('aria-label', s.dismiss);
            close.title = s.dismiss;
            close.textContent = '×';
            close.addEventListener('click', onDismiss);
            row.appendChild(close);
        }
        return row;
    }

    // The light, its hover text and the link's name, from the overall state
    function renderLed() {
        const s = /** @type {Record<string, any>} */ (STATUS_STRINGS[lang()]);
        const state = LED_STATES.includes(_status.overall) ? _status.overall : 'unknown';
        document.querySelectorAll('.atlas-status-led').forEach(node => {
            /** @type {HTMLElement} */ (node).dataset.state = state;
        });
        document.querySelectorAll('.atlas-brand').forEach(node => {
            const link = /** @type {HTMLElement} */ (node);
            link.setAttribute('aria-label', `Atlas: ${s.led[state]}`);
            link.dataset.tooltip = `${s.led[state]}. ${s.ledMore}`;
        });
    }

    // A page's own strip under the header (the change tracker's, for a new guide revision), in
    // both languages; null takes it away
    /** @type {{ text: Record<string, string>, link: Record<string, string>, href: string, onDismiss: () => void } | null} */
    let _notice = null;
    function notice(value) {
        _notice = value;
        renderStatus();
    }

    function renderStatus() {
        renderLed();
        if (!_strips) return;
        const zh = lang() === 'zh';
        const s = /** @type {Record<string, any>} */ (STATUS_STRINGS[zh ? 'zh' : 'en']);
        const hidden = dismissed();
        const rows = [];
        for (const outage of _status.outages) {
            const name = s.modes[outage.mode];
            if (name) rows.push(strip('error', outage.cause === 'game' ? s.gameOutage(name) : s.outage(name), null));
        }
        for (const a of _status.announcements) {
            if (a.dismissible && hidden.includes(a.id)) continue;
            const level = STATUS_LEVELS.includes(a.level) ? a.level : 'info';
            const text = (zh && a.message_zh) || a.message;
            if (!text) continue;
            rows.push(strip(level, text, a.dismissible ? () => {
                // keep only the ids still posted, so the list never grows past what's live
                const live = _status.announcements.map(x => x.id);
                writeStorage(DISMISSED_STORAGE, JSON.stringify([...dismissed().filter(id => live.includes(id)), a.id]));
                renderStatus();
            } : null));
        }
        if (_notice) {
            const own = _notice;
            const row = strip('info', `${own.text[lang()]} `, own.onDismiss);
            const link = document.createElement('a');
            link.className = 'atlas-status-link';
            link.href = own.href;
            link.textContent = own.link[lang()];
            row.querySelector('.atlas-status-text')?.appendChild(link);
            rows.push(row);
        }
        _strips.replaceChildren(...rows);
        _strips.hidden = rows.length === 0;
    }

    async function pollStatus() {
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${STATUS_API}`);
            if (!res.ok) throw new Error(String(res.status));
            const data = await res.json();
            _statusFailures = 0;
            _status = {
                overall: typeof data.overall === 'string' ? data.overall : 'unknown',
                announcements: Array.isArray(data.announcements) ? data.announcements : [],
                outages: Array.isArray(data.outages) ? data.outages : [],
            };
            renderStatus();
        } catch {
            // offline or the server restarting: keep what we showed, until it's been a while
            if (++_statusFailures >= LED_GIVE_UP) {
                _status.overall = 'unknown';
                renderLed();
            }
        }
    }

    function scheduleStatus() {
        if (_statusTimer !== null) clearInterval(_statusTimer);
        _statusTimer = null;
        if (document.hidden) return;
        pollStatus();
        _statusTimer = window.setInterval(pollStatus, STATUS_POLL_MS);
    }

    // The strips go right under the header (after its spacer), so they push the page down
    function startStatus() {
        if (_strips) return;
        const spacer = document.querySelector('.header-spacer');
        if (!spacer) return;
        _strips = document.createElement('div');
        _strips.id = 'atlas-status-strips';
        _strips.className = 'atlas-status-strips';
        _strips.hidden = true;
        spacer.after(_strips);
        document.addEventListener('visibilitychange', scheduleStatus);
        scheduleStatus();
    }

    /* ---------- Docs button ---------- */

    const DOCS_API = '/atlas/api/docs?latest=1';
    const KEY_STORAGE = 'eftforge_atlas_key';   // atlas.js, the saved key itself
    const WHITELISTED_STORAGE = 'eftforge_atlas_whitelisted';   // atlas.js, set while the server takes the saved key
    const DOCS_SEEN_STORAGE = 'eftforge_atlas_docs_seen';   // the revision last opened (atlas-docs.js)
    const DOCS_STATE_STORAGE = 'eftforge_atlas_docs_state';   // this tab's last answer

    /** @type {{ rev: string, date: string } | null} */
    let _docs = null;   // the guide's newest revision

    // Only whether to show the way in: the guide itself is open to anyone with the link
    function whitelisted() {
        return Boolean(readStorage(KEY_STORAGE)) && readStorage(WHITELISTED_STORAGE) === '1';
    }

    function setDocs(docs) {
        _docs = { rev: docs.rev, date: docs.date };
        try { sessionStorage.setItem(DOCS_STATE_STORAGE, JSON.stringify(_docs)); } catch { /* asked again next page */ }
        render();
    }

    // The guide's newest revision for key holders and the admin, null for everyone else
    async function checkDocs() {
        render();
        if (!whitelisted()) return null;
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${DOCS_API}`);
            if (res.ok) setDocs(await res.json());
        } catch { /* offline: keep what we knew */ }
        return whitelisted() ? _docs : null;
    }

    function renderDocsButton() {
        const nav = document.querySelector('.atlas-header-pages');
        if (!nav) return;
        let btn = /** @type {HTMLAnchorElement | null} */ (nav.querySelector('[data-atlas-page="docs"]'));
        if (!_docs || !whitelisted()) {
            if (btn) btn.remove();
            return;
        }
        if (!btn) {
            btn = document.createElement('a');
            btn.className = 'header-nav-btn atlas-page-btn';
            btn.href = '/atlas/docs';
            btn.dataset.atlasPage = 'docs';
            btn.innerHTML = '<span class="header-nav-btn-icon"><svg width="18" height="18" viewBox="0 0 18 18" fill="none"'
                + ' xmlns="http://www.w3.org/2000/svg"><path d="M4 2.5h6.5L14 6v9.5H4z" stroke="currentColor" stroke-width="1.6"'
                + ' stroke-linejoin="round"/><path d="M6.5 8.5h5M6.5 11.5h5" stroke="currentColor" stroke-width="1.4"'
                + ' stroke-linecap="round"/></svg></span><span class="profile-nav-label"></span>';
            btn.addEventListener('click', e => {
                if (isPlain(e) && samePath('/atlas/docs')) e.preventDefault();
            });
            nav.appendChild(btn);
        }
        const unread = readStorage(DOCS_SEEN_STORAGE) !== _docs.rev;
        btn.dataset.badge = unread ? STRINGS[lang()].docsNew : '';
    }

    /* --- Stats button ---
       Hidden until the admin switches it on (/admin/atlas/stats-entry), while the stats build up.
       Only the way in: /atlas/stats works for anyone with the link, and lights its own button. */

    const STATS_ENTRY_API = '/atlas/api/stats/entry';
    const STATS_STATE_STORAGE = 'eftforge_atlas_stats_entry';   // this tab's last answer
    let _statsShown = false;

    async function checkStats() {
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${STATS_ENTRY_API}`, { cache: 'no-store' });
            if (!res.ok) return;
            _statsShown = Boolean((await res.json()).shown);
            try { sessionStorage.setItem(STATS_STATE_STORAGE, _statsShown ? '1' : '0'); } catch { /* asked again next page */ }
            render();
        } catch { /* can't tell: keep what we knew */ }
    }

    /* --- Image Gen button ---
       Hidden until the admin switches it on (/admin/atlas/image-gen-entry), as Stats is. Only the
       way in: /atlas/image-gen works for anyone with the link, and shows its own button. Added
       here rather than in every page's header, like Docs. */

    // the Database button: on the Database pages always, elsewhere once the admin switches it on
    const DATA_ENTRY_API = '/atlas/api/data/entry';
    const DATA_STATE_STORAGE = 'eftforge_atlas_data_entry';   // this tab's last answer
    let _dataShown = false;

    async function checkData() {
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${DATA_ENTRY_API}`, { cache: 'no-store' });
            if (!res.ok) return;
            _dataShown = Boolean((await res.json()).shown);
            try { sessionStorage.setItem(DATA_STATE_STORAGE, _dataShown ? '1' : '0'); } catch { /* asked again next page */ }
            render();
        } catch { /* can't tell: keep what we knew */ }
    }

    function renderDataButton() {
        const nav = document.querySelector('.atlas-header-pages');
        if (!nav || _opts.page === 'data') return;   // its own pages carry it in their markup
        let btn = /** @type {HTMLAnchorElement | null} */ (nav.querySelector('[data-atlas-page="data"]'));
        if (!_dataShown) {
            if (btn) btn.remove();
            return;
        }
        if (btn) return;
        btn = document.createElement('a');
        btn.className = 'header-nav-btn atlas-page-btn';
        btn.href = '/atlas/data';
        btn.dataset.atlasPage = 'data';
        btn.innerHTML = '<span class="header-nav-btn-icon"><svg width="18" height="18" viewBox="0 0 18 18" fill="none"'
            + ' xmlns="http://www.w3.org/2000/svg"><ellipse cx="9" cy="4.5" rx="5.5" ry="2" stroke="currentColor"'
            + ' stroke-width="1.6"/><path d="M3.5 4.5v9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2v-9" stroke="currentColor"'
            + ' stroke-width="1.6"/><path d="M3.5 9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2" stroke="currentColor"'
            + ' stroke-width="1.6"/></svg></span><span class="profile-nav-label"></span>';
        // after Stats, before Image Gen and Docs
        nav.insertBefore(btn, nav.querySelector('[data-atlas-page="imagegen"]') || nav.querySelector('[data-atlas-page="docs"]'));
    }

    const IMAGE_GEN_ENTRY_API = '/atlas/api/image-gen/entry';
    const IMAGE_GEN_STATE_STORAGE = 'eftforge_atlas_image_gen_entry';   // this tab's last answer
    let _imageGenShown = false;

    async function checkImageGen() {
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${IMAGE_GEN_ENTRY_API}`, { cache: 'no-store' });
            if (!res.ok) return;
            _imageGenShown = Boolean((await res.json()).shown);
            try { sessionStorage.setItem(IMAGE_GEN_STATE_STORAGE, _imageGenShown ? '1' : '0'); } catch { /* asked again next page */ }
            render();
        } catch { /* can't tell: keep what we knew */ }
    }

    function renderImageGenButton() {
        const nav = document.querySelector('.atlas-header-pages');
        if (!nav) return;
        let btn = /** @type {HTMLAnchorElement | null} */ (nav.querySelector('[data-atlas-page="imagegen"]'));
        if (!_imageGenShown && _opts.page !== 'imagegen') {
            if (btn) btn.remove();
            return;
        }
        if (btn) return;
        btn = document.createElement('a');
        btn.className = 'header-nav-btn atlas-page-btn';
        btn.href = '/atlas/image-gen';
        btn.dataset.atlasPage = 'imagegen';
        btn.innerHTML = '<span class="header-nav-btn-icon"><svg width="18" height="18" viewBox="0 0 18 18" fill="none"'
            + ' xmlns="http://www.w3.org/2000/svg"><rect x="2.5" y="3" width="13" height="12" rx="1.5" stroke="currentColor"'
            + ' stroke-width="1.6"/><circle cx="7" cy="7.5" r="1.4" stroke="currentColor" stroke-width="1.4"/><path'
            + ' d="M3 13.5l4-3.5 3 2.5 2.5-2 2.5 2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"'
            + ' stroke-linejoin="round"/></svg></span><span class="profile-nav-label"></span>';
        btn.addEventListener('click', e => {
            if (isPlain(e) && samePath('/atlas/image-gen')) e.preventDefault();
        });
        // before Docs, which stays last
        nav.insertBefore(btn, nav.querySelector('[data-atlas-page="docs"]'));
    }

    const samePath = href => href.replace(/\/+$/, '') === location.pathname.replace(/\/+$/, '');

    /* --- Interface size ---
       Touch screens only (styles.css hides it for a mouse), where shell.js scales the page.
       It's EFTForge's own picker and stored size, so a page swipe between the two keeps it. */

    let _sizeLang = '';

    function fillSizeOptions() {
        const select = /** @type {HTMLSelectElement | null} */ (document.getElementById('ui-size-select'));
        const shell = window.EFTForge.shell;
        if (!select || !shell || _sizeLang === lang()) return;
        _sizeLang = lang();
        const s = /** @type {Record<string, string>} */ (STRINGS[lang()]);
        const { mode, modes } = shell.uiScale();
        // replacing the options makes the custom select rebuild its list
        select.replaceChildren(...modes.map(m => {
            const opt = document.createElement('option');
            opt.value = m;
            opt.textContent = m === 'auto' ? s.sizeAuto : Math.round(Number(m) * 100) + '%';
            opt.selected = m === mode;
            return opt;
        }));
        select.setAttribute('aria-label', s.sizeLabel);
    }

    function sizePicker() {
        const shell = window.EFTForge.shell;
        const langBox = document.getElementById('lang-switcher');
        if (!shell || !langBox || document.getElementById('ui-size-switcher')) return;
        const box = document.createElement('div');
        box.id = 'ui-size-switcher';
        // into the header menu's drawer with the language when the bar is too narrow
        box.dataset.headerMenu = 'settings';
        const select = document.createElement('select');
        select.id = 'ui-size-select';
        box.appendChild(select);
        langBox.after(box);
        fillSizeOptions();
        select.addEventListener('change', () => shell.setUiScale(select.value));
        if (typeof setupCustomSelect === 'function') setupCustomSelect('ui-size-select');
    }

    // Where the header scrolls sideways (narrow screens) it would cut a dropdown's list off,
    // so the list opens fixed under its trigger instead
    function floatHeaderSelect(selectId) {
        const custom = document.getElementById(selectId + '-custom');
        const trigger = /** @type {HTMLElement | null} */ (custom?.querySelector('.custom-select-trigger') || null);
        const list = /** @type {HTMLElement | null} */ (custom?.querySelector('.custom-select-list') || null);
        if (!custom || !trigger || !list) return;
        trigger.addEventListener('click', () => requestAnimationFrame(() => {
            if (!custom.classList.contains('open')) return;
            // the menu's drawer scrolls too
            const scroller = custom.closest('.header-scroll');
            const clips = Boolean(custom.closest('#header-drawer'))
                || Boolean(scroller && getComputedStyle(scroller).overflowX !== 'visible');
            if (!clips) {
                list.style.position = list.style.top = list.style.left = list.style.right = list.style.minWidth = '';
                return;
            }
            const rect = trigger.getBoundingClientRect();
            list.style.position = 'fixed';
            list.style.top = (rect.bottom + 4) + 'px';
            list.style.left = rect.left + 'px';
            list.style.right = 'auto';
            list.style.minWidth = rect.width + 'px';
        }));
    }

    /* --- The header menu (header-menu.js, shared with EFTForge's header) ---
       Each page's markup has it: a bar too narrow for everything keeps Atlas's brand with its
       status light on the left, as EFTForge keeps its own, and the hamburger opens a drawer
       with the rest, the way back to EFTForge last. We only label it. */

    function renderMenu() {
        const s = /** @type {Record<string, string>} */ (STRINGS[lang()]);
        document.getElementById('header-menu-btn')?.setAttribute('aria-label', s.menu);
        document.getElementById('header-drawer')?.setAttribute('aria-label', s.menu);
        document.getElementById('header-drawer-close')?.setAttribute('aria-label', s.menuClose);
        window.EFTForge.headerMenu?.sync();
    }

    function render() {
        const s = /** @type {Record<string, string>} */ (STRINGS[lang()]);
        fillSizeOptions();
        renderDataButton();
        renderImageGenButton();
        renderDocsButton();
        const root = document.getElementById('atlas-mode-switch');
        if (root) {
            root.setAttribute('aria-label', s.label);
            root.querySelectorAll('[data-atlas-gamemode]').forEach(node => {
                const btn = /** @type {HTMLAnchorElement} */ (node);
                const mode = btn.dataset.atlasGamemode || '';
                const href = _opts.links[mode];
                const usable = !_opts.locked && (Boolean(href) || _opts.available.includes(mode));
                const current = mode === _opts.current;
                btn.textContent = s[mode];
                btn.classList.toggle('active', current);
                btn.classList.toggle('is-disabled', !usable);
                if (current) btn.setAttribute('aria-current', 'true'); else btn.removeAttribute('aria-current');
                if (href) btn.setAttribute('href', href); else btn.removeAttribute('href');
                btn.setAttribute('role', href ? 'link' : 'button');
                btn.tabIndex = usable ? 0 : -1;
                if (usable) btn.removeAttribute('aria-disabled'); else btn.setAttribute('aria-disabled', 'true');
                // why a mode can't be picked here, on hover
                btn.title = _opts.locked ? s[_opts.locked] : !usable ? (_opts.closed.includes(mode) ? s.closed : _opts.unsupported.includes(mode) ? s.unsupported : s.soon) : '';
            });
        }
        document.querySelectorAll('[data-atlas-page]').forEach(node => {
            const btn = /** @type {HTMLElement} */ (node);
            const page = btn.dataset.atlasPage || '';
            const label = btn.querySelector('.profile-nav-label');
            if (label) label.textContent = s[page];
            if (page === 'stats') btn.hidden = !_statsShown && _opts.page !== 'stats';
            // the change tracker of the mode on the switch, season's when that mode has none
            if (page === 'changes') btn.setAttribute('href', TRACKERS[_opts.current || stored()] || TRACKERS.season);
            btn.classList.toggle('active', page === _opts.page);
            if (page === _opts.page) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
        });
        renderStatus();
        renderMenu();
    }

    function pick(mode) {
        if (mode === _opts.current) return;
        // a page's own choice that isn't a game mode (the data manager's Main) isn't remembered
        if (MODES.includes(mode)) writeStorage(MODE_STORAGE, mode);
        _opts.current = mode;
        render();
        if (_opts.onSelect) _opts.onSelect(mode);
    }

    // a plain click on the page we're already on does nothing; a modified one still opens a tab
    function isPlain(e) {
        const m = /** @type {MouseEvent} */ (e);
        return m.button === 0 && !m.ctrlKey && !m.metaKey && !m.shiftKey && !m.altKey;
    }

    /**
     * Sets the header up for this page.
     * @param {{ page?: string, current?: string | null, links?: Record<string, string>,
     *           available?: string[], closed?: string[], unsupported?: string[], onSelect?: (mode: string) => void, locked?: string }} [options]
     *   page: 'changes', 'servers', 'players', 'stats', 'data' or 'imagegen' lights that button up;
     *   current: the mode this page shows (a change tracker knows it from its path);
     *   left out, the remembered one if the page has it, else none;
     *   closed: modes greyed out because their servers have closed (a season that ended), said on hover;
     *   unsupported: modes greyed out because this page will never have them, said on hover;
     *   locked: a page with nothing per mode greys every mode out, with this string's text as the reason.
     * @returns {string | null} the mode the switch starts on
     */
    function init(options = {}) {
        const links = options.links || {};
        const available = options.available || [];
        let current = options.current;
        if (current === undefined) {
            const mode = stored();
            current = links[mode] || available.includes(mode) ? mode : null;
        }
        _opts = { page: options.page || '', current, links, available, closed: options.closed || [], unsupported: options.unsupported || [], onSelect: options.onSelect || null, locked: options.locked || '' };
        // a page that shows one mode makes it the remembered one, so the next page opens on it
        if (current && MODES.includes(current)) writeStorage(MODE_STORAGE, current);

        const root = document.getElementById('atlas-mode-switch');
        if (root) {
            root.addEventListener('click', e => {
                const btn = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-atlas-gamemode]'));
                if (!btn) return;
                const mode = btn.dataset.atlasGamemode || '';
                if (btn.classList.contains('is-disabled')) { e.preventDefault(); return; }
                const href = _opts.links[mode];
                if (href) {
                    if (!isPlain(e)) return;
                    if (samePath(href)) e.preventDefault();
                    else writeStorage(MODE_STORAGE, mode);
                    return;
                }
                e.preventDefault();
                pick(mode);
            });
            root.addEventListener('keydown', e => {
                const btn = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-atlas-gamemode]'));
                if (!btn || btn.getAttribute('role') !== 'button') return;
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    btn.click();
                }
            });
        }
        document.querySelectorAll('[data-atlas-page]').forEach(node => {
            const btn = /** @type {HTMLAnchorElement} */ (node);
            btn.addEventListener('click', e => {
                if (isPlain(e) && samePath(btn.getAttribute('href') || '')) e.preventDefault();
            });
        });
        const select = document.getElementById('lang-select');
        if (select) select.addEventListener('change', render);
        sizePicker();
        floatHeaderSelect('lang-select');
        floatHeaderSelect('ui-size-select');
        // the last answer shows the Docs button at once
        try { _docs = JSON.parse(sessionStorage.getItem(DOCS_STATE_STORAGE) || 'null'); } catch { /* none */ }
        try { _statsShown = sessionStorage.getItem(STATS_STATE_STORAGE) === '1'; } catch { /* none */ }
        try { _dataShown = sessionStorage.getItem(DATA_STATE_STORAGE) === '1'; } catch { /* none */ }
        try { _imageGenShown = sessionStorage.getItem(IMAGE_GEN_STATE_STORAGE) === '1'; } catch { /* none */ }
        startStatus();
        render();
        // the change tracker asks once the server has answered for its key, the guide's page has it anyway
        if (_opts.page !== 'changes' && _opts.page !== 'docs') checkDocs();
        checkStats();
        checkData();
        checkImageGen();
        return current;
    }

    // Picks a mode from elsewhere on the page (the players page's own switch), as a click on
    // the header's would: only one this page has, and never a link (that's a page change)
    function select(mode) {
        if (_opts.locked || _opts.links[mode] || !_opts.available.includes(mode)) return;
        pick(mode);
    }

    // The server draws one new 3D picture at a time for each visitor and answers another asked
    // for meanwhile with 429 busy, which an <img> only sees as an error. Load a 3D picture's
    // address, and when it won't load ask the server why: while it's busy drawing and wanted()
    // still holds, try again after its wait. Resolves true once the picture is in the browser's
    // cache (an <img> given the address then shows it at once), false when it won't load.
    function loadPicture(url, wanted) {
        return new Promise((resolve) => {
            let tries = 0;
            const attempt = () => {
                const probe = new Image();
                probe.addEventListener('load', () => resolve(true), { once: true });
                probe.addEventListener('error', async () => {
                    const wait = tries++ < 60 && wanted() ? await busyFor(url) : 0;
                    if (wait && wanted()) setTimeout(attempt, wait * 1000);
                    else resolve(false);
                }, { once: true });
                probe.src = url;
            };
            attempt();
        });
    }

    // How many seconds to wait before asking for a picture that wouldn't load again: its wait
    // while the server is busy, a moment when it has the picture by now, 0 to give up
    async function busyFor(url) {
        try {
            const res = await fetch(url, { cache: 'no-store' });
            if (res.ok) {
                // drawn meanwhile: no need for the bytes here, the <img> asks for them again
                res.body?.cancel().catch(() => {});
                return 0.05;
            }
            if (res.status !== 429) return 0;
            const body = await res.json().catch(() => null);
            if (!body || !body.detail || body.detail.error !== 'busy') return 0;
            return Math.min(10, Math.max(1, Number(res.headers.get('Retry-After')) || body.detail.retryAfter || 2));
        } catch {
            return 0;
        }
    }

    return { init, render, select, stored, notice, checkDocs, setDocs, loadPicture, TRACKERS, MODES };
})();
