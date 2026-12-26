window.EFTForge = window.EFTForge || {};

/* ============================================================
   ATLAS STATS PAGE
   Standalone page at /atlas/stats with two views, from routers/atlas_stats.py:
   - Leaderboards: a board per stat (PMC kills, K/D, hours...), 100 players a page,
     each with their rank movement over two weeks, for the mode on the header's switch.
   - Trends: one metric (any skill, counter, achievement, item worn...) day by day,
     its median with the middle half of players shaded (or its mean, or for something
     players have, the share who have it), up to three modes on one chart.
   Everything is among the players looked up on Atlas, which the page says.
   The view, board, metric, modes and range live in the address, so a view can be shared.
   Everything from the data goes in through textContent, never innerHTML.
============================================================ */

window.EFTForge.atlasStats = (function () {

    const API = '/atlas/api';
    const LANG_STORAGE = 'eftforge_lang';   // shared with the rest of the site
    const MODES = ['pve', 'pvp', 'season'];
    const RAID_STEPS = [0, 20, 100, 500];
    const LOOKED_UP_STEPS = [0, 30, 7];
    const RANGES = [30, 90, 365, 730];
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const DAY_MS = 86400000;
    /** @type {[string, string[]][]} */
    const BOARD_GROUPS = [
        ['combat', ['pmc_kills', 'kills', 'kd', 'scav_pmc_kills', 'streak']],
        ['progress', ['hours', 'level', 'raids', 'survival', 'achievements', 'league']],
    ];
    // Overview metrics in the order the trends list shows them; the rest are grouped by prefix
    const OVERVIEW = ['level', 'prestige', 'hours', 'raids', 'survival', 'kd', 'pmc_kills', 'kills', 'deaths', 'streak',
        'scav_raids', 'scav_pmc_kills', 'achievements', 'endings', 'league', 'battle_pass', 'players'];
    const GROUPS = ['overview', 'skill', 'mastering', 'pmc', 'scav', 'ach', 'ending', 'perk', 'side', 'gear'];

    const STRINGS = {
        en: {
            pageTitle: 'Atlas - Stats',
            returnTo: 'Return to',
            tzLabel: 'Time zone',
            tzLocal: 'Local',
            viewBoards: 'Leaderboards',
            viewTrends: 'Trends',
            search: 'Find a stat, skill, item...',
            groups: { combat: 'Combat', progress: 'Progression', overview: 'Overview', skill: 'Skills', mastering: 'Weapon mastering',
                      pmc: 'PMC counters', scav: 'Scav counters', ach: 'Achievements', ending: 'Endings', perk: 'Seasonal modifiers',
                      side: 'Side', gear: 'Gear worn' },
            boards: { pmc_kills: 'PMC kills', kills: 'Kills', kd: 'K/D', scav_pmc_kills: 'PMC kills as Scav', streak: 'Longest streak',
                      hours: 'Hours played', level: 'Level', raids: 'Raids', survival: 'Survival rate', achievements: 'Achievements',
                      league: 'League rank' },
            metrics: { level: 'Level', prestige: 'Prestige', hours: 'Hours played', raids: 'PMC raids', survival: 'Survival rate',
                       kd: 'K/D', pmc_kills: 'PMC kills', kills: 'Kills', deaths: 'Deaths', streak: 'Longest streak',
                       scav_raids: 'Scav raids', scav_pmc_kills: 'PMC kills as Scav', achievements: 'Achievements',
                       endings: 'Story endings reached', league: 'League rank', battle_pass: 'Battle pass progress',
                       players: 'Players counted' },
            boardNote: 'Among players looked up on Atlas, each as they were when last looked up.',
            ranked: n => `${n.toLocaleString('en-US')} players ranked`,
            minRaids: 'Min raids',
            lookedUp: 'Looked up',
            all: 'All',
            withinDays: d => `${d} d`,
            season: 'Season',
            colRank: '#',
            colPlayer: 'Player',
            colLevel: 'Level',
            colHours: 'Hours',
            colRaids: 'Raids',
            colKd: 'K/D',
            colSeen: 'Looked up',
            unnamed: id => `Account ${id}`,
            moved: n => (n > 0 ? `Up ${n} places` : `Down ${-n} places`),
            movedNote: d => `over ${d} days, among players on the board both times`,
            newEntry: 'New on the board',
            page: (p, n) => `Page ${p} of ${n}`,
            prev: 'Previous',
            next: 'Next',
            ago: { now: 'just now', m: n => `${n} min ago`, h: n => `${n} h ago`, d: n => `${n} d ago` },
            compare: 'Compare',
            range: 'Range',
            rangeDays: d => (d >= 365 ? `${Math.round(d / 365)} y` : `${d} d`),
            show: 'Show',
            median: 'Median',
            mean: 'Mean',
            axis: 'Axis',
            axisDate: 'Date',
            axisDay: 'Day of period',
            dayN: n => `Day ${n}`,
            table: 'Table',
            chart: 'Chart',
            trendNote: (w) => `Each day counts every player looked up on Atlas in the ${w} days up to it, as they were when last looked up.`,
            medianNote: 'The line is the median; the shaded band holds the middle half of players.',
            meanNote: 'The line is the mean.',
            shareNote: 'The share of players who have it.',
            players: n => `${n.toLocaleString('en-US')} players`,
            shareOf: (n, total) => `${n.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`,
            band: 'Middle half',
            colDay: 'Day',
            pickMetric: 'Pick a stat on the left to see how it changes over time.',
            modes: { pve: 'PvE', pvp: 'PvP', season: 'PvP Season 2' },
            emptyTitle: 'Nothing here yet',
            emptyBoards: 'Rankings fill in as players are looked up on Atlas.',
            emptyTrends: 'Trends start once players have been looked up for a day.',
            emptyList: 'No stats yet.',
            noMatch: 'No stat matches.',
            errorTitle: 'Unavailable',
            errorText: 'The stats couldn\'t be loaded. Try again in a moment.',
            retry: 'Retry',
            loading: 'Loading...',
        },
        zh: {
            pageTitle: 'Atlas - 统计',
            returnTo: '返回',
            tzLabel: '时区',
            tzLocal: '本地',
            viewBoards: '排行榜',
            viewTrends: '趋势',
            search: '查找数据、技能、物品……',
            groups: { combat: '战斗', progress: '进度', overview: '概览', skill: '技能', mastering: '武器精通',
                      pmc: 'PMC 计数', scav: 'Scav 计数', ach: '成就', ending: '结局', perk: '赛季修正',
                      side: '阵营', gear: '穿戴装备' },
            boards: { pmc_kills: 'PMC 击杀', kills: '击杀', kd: 'K/D', scav_pmc_kills: 'Scav 身份 PMC 击杀', streak: '最高连续存活',
                      hours: '游戏时长', level: '等级', raids: '战局数', survival: '存活率', achievements: '成就',
                      league: '联赛段位' },
            metrics: { level: '等级', prestige: '威望', hours: '游戏时长', raids: 'PMC 战局数', survival: '存活率',
                       kd: 'K/D', pmc_kills: 'PMC 击杀', kills: '击杀', deaths: '死亡', streak: '最高连续存活',
                       scav_raids: 'Scav 战局数', scav_pmc_kills: 'Scav 身份 PMC 击杀', achievements: '成就',
                       endings: '已达成结局', league: '联赛段位', battle_pass: '通行证进度',
                       players: '统计玩家数' },
            boardNote: '仅统计在 Atlas 上被查询过的玩家，数据为其最近一次被查询时的状态。',
            ranked: n => `共 ${n.toLocaleString('en-US')} 名玩家上榜`,
            minRaids: '最少战局',
            lookedUp: '查询时间',
            all: '全部',
            withinDays: d => `${d} 天`,
            season: '赛季',
            colRank: '#',
            colPlayer: '玩家',
            colLevel: '等级',
            colHours: '时长',
            colRaids: '战局',
            colKd: 'K/D',
            colSeen: '查询于',
            unnamed: id => `账号 ${id}`,
            moved: n => (n > 0 ? `上升 ${n} 名` : `下降 ${-n} 名`),
            movedNote: d => `（${d} 天内，仅比较两次都在榜上的玩家）`,
            newEntry: '新上榜',
            page: (p, n) => `第 ${p} / ${n} 页`,
            prev: '上一页',
            next: '下一页',
            ago: { now: '刚刚', m: n => `${n} 分钟前`, h: n => `${n} 小时前`, d: n => `${n} 天前` },
            compare: '对比',
            range: '范围',
            rangeDays: d => (d >= 365 ? `${Math.round(d / 365)} 年` : `${d} 天`),
            show: '显示',
            median: '中位数',
            mean: '平均值',
            axis: '横轴',
            axisDate: '日期',
            axisDay: '周期天数',
            dayN: n => `第 ${n} 天`,
            table: '表格',
            chart: '图表',
            trendNote: (w) => `每天统计截至当天 ${w} 天内在 Atlas 上被查询过的全部玩家，数据为其最近一次被查询时的状态。`,
            medianNote: '线为中位数，阴影为中间一半玩家所在的范围。',
            meanNote: '线为平均值。',
            shareNote: '拥有该项的玩家比例。',
            players: n => `${n.toLocaleString('en-US')} 名玩家`,
            shareOf: (n, total) => `${n.toLocaleString('en-US')} / ${total.toLocaleString('en-US')}`,
            band: '中间一半',
            colDay: '日期',
            pickMetric: '在左侧选择一项数据，查看它随时间的变化。',
            modes: { pve: 'PvE', pvp: 'PvP', season: 'PvP 第二赛季' },
            emptyTitle: '暂无数据',
            emptyBoards: '玩家在 Atlas 上被查询后，排行榜会逐渐填充。',
            emptyTrends: '玩家被查询满一天后，趋势开始显示。',
            emptyList: '暂无数据。',
            noMatch: '没有匹配的数据。',
            errorTitle: '暂不可用',
            errorText: '无法加载统计数据，请稍后再试。',
            retry: '重试',
            loading: '加载中...',
        },
    };

    // Words the game's counter keys are made of, for Chinese; English splits the key's own words
    const COUNTER_WORDS_ZH = {
        Pmc: 'PMC', Scav: 'Scav', Sessions: '战局', ExitStatus: '撤离状态', Survived: '存活', Killed: '阵亡',
        MissingInAction: '失踪', Left: '离开', Runner: '速通', Transit: '转移', Kills: '击杀', KilledPmc: 'PMC 击杀',
        Deaths: '死亡', LongestWinStreak: '最高连续存活', LongestKillStreak: '最高连杀', CurrentWinStreak: '当前连续存活',
        HeadShots: '爆头', Headshots: '爆头', BodyPartsDestroyed: '摧毁部位', BloodLoss: '失血', Damage: '伤害',
        HealthHealed: '治疗', ExpKill: '击杀经验', ExpLooting: '搜刮经验', ExpExitStatus: '撤离经验', LootItem: '拾取物品',
        KilledBoss: '击杀头目', KilledSavage: '击杀 Scav', KilledBear: '击杀 BEAR', KilledUsec: '击杀 USEC', Money: '资金',
    };

    /* ===========================
       PURE HELPERS
    =========================== */

    // "ExitStatus|Survived|Pmc" -> "Exit Status Survived Pmc", word by word in Chinese where we know the word
    function counterLabel(key, lang) {
        return String(key).split('|').map(part => (lang === 'zh' && COUNTER_WORDS_ZH[part])
            || part.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')).join(' ');
    }

    // Which group a metric id goes under in the trends list
    function metricGroup(id) {
        const i = id.indexOf(':');
        if (i < 0) return 'overview';
        const prefix = id.slice(0, i);
        return GROUPS.includes(prefix) ? prefix : 'overview';
    }

    // Round tick steps for a value range: 1, 2 or 5 times a power of ten, about `count` ticks
    function niceTicks(min, max, count = 5) {
        if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
        if (max === min) max = min + 1;
        const raw = (max - min) / count;
        const mag = 10 ** Math.floor(Math.log10(raw));
        const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw) || 10 * mag;
        // from the step at or under the lowest value to the one at or over the highest
        const first = Math.floor(min / step + 1e-9);
        const last = Math.ceil(max / step - 1e-9);
        const out = [];
        for (let i = first; i <= last; i++) out.push(Number((i * step).toFixed(10)));
        return out;
    }

    // What one point plots: the median or the mean of a number, or the share who have something (in %)
    function pointValue(point, stat) {
        if (!point) return null;
        if (point.kind === 's') return typeof point.mean === 'number' ? point.mean * 100 : null;
        return stat === 'mean' ? point.mean : point.p50;
    }

    // The x of each series' points: the day itself, or days since the series' first point
    function xOf(point, first, axis) {
        return axis === 'day' ? point.day - first : point.day;
    }

    // Movement as the table shows it: "up 3", "down 2", new, or nothing for no change
    function movement(change) {
        if (change === null || change === undefined) return { kind: 'new', n: 0 };
        if (change > 0) return { kind: 'up', n: change };
        if (change < 0) return { kind: 'down', n: -change };
        return { kind: 'same', n: 0 };
    }

    // A board's value as text: K/D with two decimals, the survival rate as a percent
    function formatValue(board, value) {
        if (typeof value !== 'number') return '-';
        if (board === 'kd') return value.toFixed(2);
        if (board === 'survival') return `${value.toFixed(1)}%`;
        if (board === 'hours') return value.toLocaleString('en-US', { maximumFractionDigits: 1 });
        return value.toLocaleString('en-US');
    }

    // A trend value as text: whole numbers past 100, two significant decimals under
    function formatNumber(v) {
        if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
        const abs = Math.abs(v);
        const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
        return v.toLocaleString('en-US', { maximumFractionDigits: digits });
    }

    // The address' state, with the defaults left out
    function readQuery(search) {
        const q = new URLSearchParams(search);
        const series = (q.get('series') || '').split(',').filter(m => MODES.includes(m));
        const days = Number(q.get('days'));
        return {
            view: q.get('view') === 'trends' ? 'trends' : 'boards',
            board: q.get('board') || 'pmc_kills',
            metric: q.get('metric') || '',
            series,
            days: RANGES.includes(days) ? days : 90,
        };
    }

    function writeQuery(state) {
        const q = new URLSearchParams();
        if (state.view === 'trends') {
            q.set('view', 'trends');
            if (state.metric) q.set('metric', state.metric);
            if (state.series.length) q.set('series', state.series.join(','));
            if (state.days !== 90) q.set('days', String(state.days));
        } else if (state.board !== 'pmc_kills') {
            q.set('board', state.board);
        }
        const text = q.toString();
        return text ? `?${text}` : '';
    }

    /* ===========================
       STATE
    =========================== */

    let _lang = 'en';
    let _mode = 'pvp';
    let _view = 'boards';
    let _board = 'pmc_kills';
    let _minRaids = /** @type {number | null} */ (null);   // null: the board's own default
    let _lookedUp = 0;
    let _page = 1;
    let _metric = '';
    let _series = /** @type {string[]} */ ([]);
    let _days = 90;
    let _stat = 'median';
    let _axis = 'date';
    let _asTable = false;
    let _search = '';
    /** @type {any} */
    let _periods = null;
    /** @type {any} */
    let _boardData = null;
    /** @type {any[] | null} */
    let _catalog = null;
    /** @type {any} */
    let _trend = null;
    let _error = false;
    let _loadToken = 0;
    /** @type {any} */
    let _sweep = null;
    /** @type {{ xs: number[], toX: (x: number) => number, rows: any[], plot: HTMLElement | null, cross: HTMLElement | null, dots: HTMLElement[] }} */
    let _chart = { xs: [], toX: x => x, rows: [], plot: null, cross: null, dots: [] };

    function t(key, ...args) {
        const s = (STRINGS[_lang] || STRINGS.en)[key];
        return typeof s === 'function' ? s(...args) : s;
    }

    function readStorage(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }

    function writeStorage(key, value) {
        try { localStorage.setItem(key, value); } catch { /* private mode: the choice just won't persist */ }
    }

    function $(id) { return document.getElementById(id); }

    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    }

    function svgNode(tag, attrs) {
        const node = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
        return node;
    }

    function segmented(label, options, active, onPick) {
        const wrap = el('span', 'atlas-control');
        wrap.appendChild(el('span', 'stat-label', label));
        const group = el('span', 'optimizer-segmented');
        for (const [value, text] of options) {
            const btn = /** @type {HTMLButtonElement} */ (el('button', 'optimizer-segmented-btn', text));
            btn.type = 'button';
            btn.classList.toggle('active', value === active);
            btn.addEventListener('click', () => { if (value !== active) onPick(value); });
            group.appendChild(btn);
        }
        wrap.appendChild(group);
        return wrap;
    }

    function ago(ms) {
        const a = /** @type {any} */ (t('ago'));
        const s = Math.max(0, (Date.now() - ms) / 1000);
        if (s < 60) return a.now;
        if (s < 3600) return a.m(Math.floor(s / 60));
        if (s < 86400) return a.h(Math.floor(s / 3600));
        return a.d(Math.floor(s / 86400));
    }

    function dayLabel(day) {
        return new Intl.DateTimeFormat(_lang === 'zh' ? 'zh-CN' : 'en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })
            .format(new Date(day * DAY_MS));
    }

    function metricName(entry) {
        const id = entry.id;
        const known = /** @type {Record<string, string>} */ (t('metrics'))[id];
        if (known) return known;
        const name = _lang === 'zh' ? (entry.ch || entry.en) : entry.en;
        const group = metricGroup(id);
        if (group === 'pmc' || group === 'scav') return counterLabel(id.slice(id.indexOf(':') + 1), _lang);
        if (group === 'side') return id.slice(5).toUpperCase();
        if (group === 'gear') {
            const [, slot, tpl] = id.split(':');
            return `${name || tpl} (${counterLabel(slot, 'en')})`;
        }
        return name || id.slice(id.indexOf(':') + 1);
    }

    function syncAddress() {
        const next = writeQuery({ view: _view, board: _board, metric: _metric, series: _series, days: _days });
        if (location.search !== next) history.replaceState(history.state, '', `${location.pathname}${next}`);
    }

    /* ===========================
       STATIC TEXT AND TOGGLES
    =========================== */

    function applyStaticText() {
        document.documentElement.lang = _lang === 'zh' ? 'zh-CN' : 'en';
        document.title = t('pageTitle');
        $('atlas-tz-switch').setAttribute('aria-label', t('tzLabel'));
        document.querySelectorAll('[data-atlas-text]').forEach(node => {
            node.textContent = t(/** @type {HTMLElement} */ (node).dataset.atlasText);
        });
        /** @type {HTMLInputElement} */ ($('atlas-stats-search')).placeholder = t('search');
        const langSelect = /** @type {HTMLSelectElement} */ ($('lang-select'));
        if (langSelect.value !== _lang) {
            langSelect.value = _lang;
            langSelect.dispatchEvent(new Event('input'));   // refresh the custom select's trigger
        }
        syncToggles();
    }

    function syncToggles() {
        document.querySelectorAll('[data-atlas-view]').forEach(b =>
            b.classList.toggle('active', /** @type {HTMLElement} */ (b).dataset.atlasView === _view));
        const local = EFTForge.utils.atlasLocalTime();
        document.querySelectorAll('[data-atlas-tz]').forEach(b =>
            b.classList.toggle('active', (/** @type {HTMLElement} */ (b).dataset.atlasTz === 'local') === local));
        /** @type {HTMLElement} */ (document.querySelector('.atlas-stats-find')).hidden = _view !== 'trends';
    }

    function showState(target, title, text, { error = false, retry = false } = {}) {
        const card = el('div', `atlas-state${error ? ' error' : ''}`);
        const head = el('div', 'atlas-state-head');
        head.appendChild(el('span', 'atlas-state-title', title));
        card.appendChild(head);
        const body = el('div', 'atlas-state-body');
        body.appendChild(el('p', 'atlas-state-text', text));
        if (retry) {
            const row = el('div', 'atlas-state-actions');
            const btn = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn primary', t('retry')));
            btn.type = 'button';
            btn.addEventListener('click', () => load());
            row.appendChild(btn);
            body.appendChild(row);
        }
        card.appendChild(body);
        target.replaceChildren(card);
    }

    /* ===========================
       LEADERBOARDS
    =========================== */

    function boardDefault(board) {
        const found = ((_periods && _periods.boards) || []).find(b => b.id === board);
        return found ? found.minRaids : 0;
    }

    function hasLeague() {
        return _mode === 'season';
    }

    function renderBoardList() {
        const list = $('atlas-stats-list');
        const names = /** @type {Record<string, string>} */ (t('boards'));
        const groups = /** @type {Record<string, string>} */ (t('groups'));
        const nodes = [];
        for (const [group, boards] of BOARD_GROUPS) {
            nodes.push(el('div', 'atlas-section-title atlas-stats-group', groups[group]));
            for (const board of boards) {
                if (board === 'league' && !hasLeague()) continue;
                const btn = el('button', 'atlas-set-item atlas-stats-item');
                btn.setAttribute('type', 'button');
                btn.classList.toggle('active', board === _board);
                btn.appendChild(el('span', 'atlas-set-date', names[board]));
                btn.addEventListener('click', () => {
                    if (board === _board) return;
                    _board = board;
                    _minRaids = null;
                    _page = 1;
                    syncAddress();
                    renderBoardList();
                    load();
                    EFTForge.shell?.closeSide?.();
                });
                nodes.push(btn);
            }
        }
        list.replaceChildren(...nodes);
    }

    function renderBoardControls() {
        const box = $('atlas-stats-controls');
        const row = el('div', 'atlas-viewbar-row atlas-stats-controls');
        const current = _minRaids === null ? boardDefault(_board) : _minRaids;
        const steps = RAID_STEPS.includes(current) ? RAID_STEPS : [...RAID_STEPS, current].sort((a, b) => a - b);
        row.appendChild(segmented(t('minRaids'), steps.map(n => [n, String(n)]), current, n => {
            _minRaids = n;
            _page = 1;
            load();
        }));
        row.appendChild(segmented(t('lookedUp'), LOOKED_UP_STEPS.map(d => [d, d ? t('withinDays', d) : t('all')]), _lookedUp, d => {
            _lookedUp = d;
            _page = 1;
            load();
        }));
        box.replaceChildren(row);
    }

    function renderBoardHead() {
        const head = $('atlas-stats-head');
        const title = el('div', 'atlas-set-title');
        title.appendChild(el('span', '', /** @type {Record<string, string>} */ (t('boards'))[_board]));
        title.appendChild(el('span', 'atlas-stats-mode', /** @type {Record<string, string>} */ (t('modes'))[_mode]));
        const sub = el('div', 'atlas-set-sub');
        const parts = [];
        if (_boardData) parts.push(t('ranked', _boardData.total));
        if (_boardData && _boardData.period) parts.push(`${t('season')} ${_boardData.period}`);
        parts.push(t('boardNote'));
        sub.textContent = parts.join(' · ');
        head.replaceChildren(title, sub);
    }

    function moveCell(change) {
        const m = movement(change);
        const cell = el('span', `atlas-stats-move atlas-stats-move-${m.kind}`);
        if (m.kind === 'up' || m.kind === 'down') {
            cell.textContent = `${m.kind === 'up' ? '▲' : '▼'}${m.n}`;
            cell.title = `${t('moved', m.kind === 'up' ? m.n : -m.n)} ${t('movedNote', (_periods && _periods.movementDays) || 14)}`;
        } else if (m.kind === 'new') {
            cell.textContent = '•';
            cell.title = t('newEntry');
        }
        return cell;
    }

    function renderBoard() {
        const body = $('atlas-stats-body');
        if (!_boardData) {
            if (_error) showState(body, t('errorTitle'), t('errorText'), { error: true, retry: true });
            else body.replaceChildren(el('div', 'atlas-empty', t('loading')));
            return;
        }
        if (!_boardData.rows.length) {
            showState(body, t('emptyTitle'), t('emptyBoards'));
            return;
        }
        const table = el('div', 'atlas-stats-table');
        table.setAttribute('role', 'table');
        const header = el('div', 'atlas-stats-row atlas-stats-header');
        header.setAttribute('role', 'row');
        for (const [cls, text] of [['rank', t('colRank')], ['player', t('colPlayer')], ['value', /** @type {Record<string, string>} */ (t('boards'))[_board]],
            ['num', t('colLevel')], ['num', t('colHours')], ['num', t('colRaids')], ['num', t('colKd')], ['seen', t('colSeen')]]) {
            const cell = el('span', `atlas-stats-${cls}`, text);
            cell.setAttribute('role', 'columnheader');
            header.appendChild(cell);
        }
        table.appendChild(header);
        for (const r of _boardData.rows) {
            const row = /** @type {HTMLAnchorElement} */ (el('a', 'atlas-stats-row'));
            row.setAttribute('role', 'row');
            row.href = `/atlas/players/${_mode}/${encodeURIComponent(r.accountId)}`;
            const rank = el('span', 'atlas-stats-rank');
            rank.appendChild(el('span', 'atlas-stats-rank-n', String(r.rank)));
            rank.appendChild(moveCell(r.change));
            row.appendChild(rank);
            const player = el('span', 'atlas-stats-player');
            if (r.side) player.appendChild(el('span', `atlas-stats-side atlas-stats-side-${String(r.side).toLowerCase()}`, String(r.side).toUpperCase()));
            player.appendChild(el('span', 'atlas-stats-name', r.nickname || t('unnamed', r.accountId)));
            row.appendChild(player);
            row.appendChild(el('span', 'atlas-stats-value', formatValue(_board, r.value)));
            const level = el('span', 'atlas-stats-num', r.level == null ? '-' : String(r.level));
            if (r.prestige) level.appendChild(el('span', 'atlas-stats-prestige', `P${r.prestige}`));
            row.appendChild(level);
            row.appendChild(el('span', 'atlas-stats-num', formatValue('hours', r.hours)));
            row.appendChild(el('span', 'atlas-stats-num', formatValue('raids', r.raids)));
            row.appendChild(el('span', 'atlas-stats-num', formatValue('kd', r.kd)));
            row.appendChild(el('span', 'atlas-stats-seen', r.at ? ago(r.at) : '-'));
            table.appendChild(row);
        }
        const nodes = [table];
        if (_boardData.pages > 1) {
            const pager = el('div', 'atlas-stats-pager');
            const prev = /** @type {HTMLButtonElement} */ (el('button', 'optimizer-segmented-btn', t('prev')));
            prev.type = 'button';
            prev.disabled = _boardData.page <= 1;
            prev.addEventListener('click', () => { _page = _boardData.page - 1; load(); });
            const next = /** @type {HTMLButtonElement} */ (el('button', 'optimizer-segmented-btn', t('next')));
            next.type = 'button';
            next.disabled = _boardData.page >= _boardData.pages;
            next.addEventListener('click', () => { _page = _boardData.page + 1; load(); });
            pager.append(prev, el('span', 'atlas-stats-page', t('page', _boardData.page, _boardData.pages)), next);
            nodes.push(pager);
        }
        body.replaceChildren(...nodes);
        body.scrollTop = 0;
    }

    /* ===========================
       TRENDS
    =========================== */

    function seriesModes() {
        return _series.length ? _series : [_mode];
    }

    function renderMetricList() {
        const list = $('atlas-stats-list');
        if (!_catalog) {
            list.replaceChildren(el('div', 'atlas-empty', _error ? '' : t('loading')));
            return;
        }
        const needle = _search.trim().toLowerCase();
        const byGroup = new Map();
        for (const entry of _catalog) {
            const name = metricName(entry);
            if (needle && !name.toLowerCase().includes(needle) && !entry.id.toLowerCase().includes(needle)) continue;
            const group = metricGroup(entry.id);
            if (!byGroup.has(group)) byGroup.set(group, []);
            byGroup.get(group).push({ ...entry, name });
        }
        if (!byGroup.size) {
            list.replaceChildren(el('div', 'atlas-empty', _catalog.length ? t('noMatch') : t('emptyList')));
            return;
        }
        const groups = /** @type {Record<string, string>} */ (t('groups'));
        const nodes = [];
        for (const group of GROUPS) {
            const entries = byGroup.get(group);
            if (!entries) continue;
            if (group === 'overview') entries.sort((a, b) => OVERVIEW.indexOf(a.id) - OVERVIEW.indexOf(b.id));
            else if (group === 'ach' || group === 'gear' || group === 'perk' || group === 'side' || group === 'ending') entries.sort((a, b) => b.n - a.n);
            else entries.sort((a, b) => a.name.localeCompare(b.name));
            nodes.push(el('div', 'atlas-section-title atlas-stats-group', groups[group]));
            for (const entry of entries) {
                const btn = el('button', 'atlas-set-item atlas-stats-item');
                btn.setAttribute('type', 'button');
                btn.classList.toggle('active', entry.id === _metric);
                const top = el('div', 'atlas-set-top');
                if (entry.icon) {
                    const img = /** @type {HTMLImageElement} */ (el('img', 'atlas-stats-icon'));
                    img.src = entry.icon;
                    img.alt = '';
                    img.loading = 'lazy';
                    top.appendChild(img);
                }
                top.appendChild(el('span', 'atlas-set-date', entry.name));
                btn.appendChild(top);
                if (entry.id !== 'players') btn.appendChild(el('div', 'atlas-set-meta', t('players', entry.n)));
                btn.addEventListener('click', () => {
                    if (entry.id === _metric) return;
                    _metric = entry.id;
                    syncAddress();
                    renderMetricList();
                    loadTrend();
                    EFTForge.shell?.closeSide?.();
                });
                nodes.push(btn);
            }
        }
        list.replaceChildren(...nodes);
    }

    function availableModes() {
        const kept = ((_periods && _periods.periods) || []).map(p => p.mode);
        return MODES.filter(m => kept.includes(m));
    }

    function renderTrendControls() {
        const box = $('atlas-stats-controls');
        const row = el('div', 'atlas-viewbar-row atlas-stats-controls');
        // the modes to compare, each in its own color, as many as have data
        const compare = el('span', 'atlas-control');
        compare.appendChild(el('span', 'stat-label', t('compare')));
        const chips = el('span', 'atlas-kind-chips');
        const modes = /** @type {Record<string, string>} */ (t('modes'));
        const chosen = seriesModes();
        for (const mode of availableModes()) {
            const chip = /** @type {HTMLButtonElement} */ (el('button', `atlas-kind-chip atlas-stats-chip atlas-series-${mode}`));
            chip.type = 'button';
            chip.classList.toggle('active', chosen.includes(mode));
            chip.setAttribute('aria-pressed', String(chosen.includes(mode)));
            chip.appendChild(el('span', 'atlas-stats-key'));
            chip.appendChild(el('span', '', modes[mode]));
            chip.addEventListener('click', () => {
                const next = chosen.includes(mode) ? chosen.filter(m => m !== mode) : [...chosen, mode];
                if (!next.length) return;
                _series = MODES.filter(m => next.includes(m));
                syncAddress();
                load();
            });
            chips.appendChild(chip);
        }
        compare.appendChild(chips);
        row.appendChild(compare);
        row.appendChild(segmented(t('range'), RANGES.map(d => [d, t('rangeDays', d)]), _days, d => {
            _days = d;
            syncAddress();
            loadTrend();
        }));
        const entry = (_catalog || []).find(e => e.id === _metric);
        if (!entry || entry.kind !== 's') {
            row.appendChild(segmented(t('show'), [['median', t('median')], ['mean', t('mean')]], _stat, s => {
                _stat = s;
                renderTrendControls();
                renderTrend();
            }));
        }
        row.appendChild(segmented(t('axis'), [['date', t('axisDate')], ['day', t('axisDay')]], _axis, a => {
            _axis = a;
            renderTrendControls();
            renderTrend();
        }));
        row.appendChild(segmented('', [[false, t('chart')], [true, t('table')]], _asTable, v => {
            _asTable = v;
            renderTrendControls();
            renderTrend();
        }));
        box.replaceChildren(row);
    }

    function renderTrendHead() {
        const head = $('atlas-stats-head');
        const entry = (_catalog || []).find(e => e.id === _metric);
        const title = el('div', 'atlas-set-title');
        title.appendChild(el('span', '', entry ? metricName(entry) : t('viewTrends')));
        const sub = el('div', 'atlas-set-sub');
        const what = !entry ? '' : entry.kind === 's' ? t('shareNote') : _stat === 'mean' ? t('meanNote') : t('medianNote');
        sub.textContent = [what, t('trendNote', (_periods && _periods.windowDays) || 30)].filter(Boolean).join(' ');
        head.replaceChildren(title, sub);
    }

    // The rows a chart and its table draw from: per series, its points with their plotted value
    function trendRows() {
        if (!_trend) return [];
        return _trend.series.map(s => {
            const first = s.points.length ? s.points[0].day : 0;
            return {
                mode: s.mode,
                period: s.period,
                points: s.points.map(p => ({ ...p, x: xOf(p, first, _axis), y: pointValue(p, _stat) }))
                    .filter(p => typeof p.y === 'number'),
            };
        });
    }

    function xLabel(x) {
        return _axis === 'day' ? t('dayN', x + 1) : dayLabel(x);
    }

    function renderTrend() {
        const body = $('atlas-stats-body');
        clearCross();
        if (!_metric) {
            showState(body, t('viewTrends'), _catalog && !_catalog.length ? t('emptyTrends') : t('pickMetric'));
            return;
        }
        if (!_trend) {
            if (_error) showState(body, t('errorTitle'), t('errorText'), { error: true, retry: true });
            else body.replaceChildren(el('div', 'atlas-empty', t('loading')));
            return;
        }
        const rows = trendRows();
        if (!rows.some(r => r.points.length)) {
            showState(body, t('emptyTitle'), t('emptyTrends'));
            return;
        }
        const share = rows.some(r => r.points.some(p => p.kind === 's'));
        body.replaceChildren(_asTable ? trendTable(rows, share) : trendChart(rows, share));
    }

    function valueText(p, share) {
        return share ? `${formatNumber(p.y)}%` : formatNumber(p.y);
    }

    function trendTable(rows, share) {
        const modes = /** @type {Record<string, string>} */ (t('modes'));
        const table = el('table', 'atlas-stats-trend-table');
        const head = el('tr');
        head.appendChild(el('th', '', _axis === 'day' ? t('axisDay') : t('colDay')));
        for (const r of rows) head.appendChild(el('th', '', modes[r.mode]));
        table.appendChild(head);
        const xs = [...new Set(rows.flatMap(r => r.points.map(p => p.x)))].sort((a, b) => b - a);
        for (const x of xs) {
            const tr = el('tr');
            tr.appendChild(el('td', '', xLabel(x)));
            for (const r of rows) {
                const p = r.points.find(q => q.x === x);
                const extra = !p ? '' : share ? ` (${t('shareOf', p.n, p.players || 0)})` : _stat === 'median' && p.p25 != null
                    ? ` (${formatNumber(p.p25)} - ${formatNumber(p.p75)})` : '';
                tr.appendChild(el('td', '', p ? `${valueText(p, share)}${extra}` : '-'));
            }
            table.appendChild(tr);
        }
        return table;
    }

    function trendChart(rows, share) {
        const modes = /** @type {Record<string, string>} */ (t('modes'));
        const wrap = el('div', 'atlas-stats-chart');
        // the legend names each line with its color as a key, never the text in it
        if (rows.length > 1 || (_stat === 'median' && !share)) {
            const legend = el('div', 'atlas-stats-legend');
            for (const r of rows) {
                const item = el('span', `atlas-stats-legend-item atlas-series-${r.mode}`);
                item.appendChild(el('span', 'atlas-stats-key'));
                item.appendChild(el('span', '', modes[r.mode]));
                legend.appendChild(item);
            }
            if (_stat === 'median' && !share) {
                const item = el('span', 'atlas-stats-legend-item atlas-stats-legend-band');
                item.appendChild(el('span', 'atlas-stats-band-key'));
                item.appendChild(el('span', '', t('band')));
                legend.appendChild(item);
            }
            wrap.appendChild(legend);
        }
        const plot = el('div', 'atlas-stats-plot');
        wrap.appendChild(plot);
        const xs = [...new Set(rows.flatMap(r => r.points.map(p => p.x)))].sort((a, b) => a - b);
        const band = _stat === 'median' && !share;
        const ys = rows.flatMap(r => r.points.flatMap(p => (band && typeof p.p25 === 'number' ? [p.y, p.p25, p.p75] : [p.y])));
        let lo = Math.min(...ys);
        let hi = Math.max(...ys);
        // a share reads against zero; a number's line keeps to its own range, so a change shows
        if (share) lo = 0;
        const ticks = niceTicks(lo, hi, 5);
        lo = ticks[0];
        hi = ticks[ticks.length - 1];
        const xMin = xs[0];
        const xMax = xs[xs.length - 1];
        const toX = x => (xMax === xMin ? 0.5 : (x - xMin) / (xMax - xMin));
        const toY = y => (hi === lo ? 0.5 : 1 - (y - lo) / (hi - lo));
        const svg = svgNode('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none', class: 'atlas-detail-svg', 'aria-hidden': 'true' });
        for (const v of ticks) {
            const y = toY(v) * 100;
            svg.appendChild(svgNode('line', { x1: 0, x2: 1000, y1: y, y2: y, class: 'atlas-detail-grid' }));
            const label = el('span', 'atlas-detail-ylabel', share ? `${formatNumber(v)}%` : formatNumber(v));
            label.style.top = `${toY(v) * 100}%`;
            plot.appendChild(label);
        }
        // a handful of x labels, evenly picked from the days there are
        const step = Math.max(1, Math.ceil(xs.length / 6));
        xs.filter((_, i) => i % step === 0).forEach(x => {
            const label = el('span', 'atlas-detail-xlabel', xLabel(x));
            label.style.left = `${toX(x) * 100}%`;
            plot.appendChild(label);
        });
        for (const r of rows) {
            if (!r.points.length) continue;
            if (band) {
                const top = r.points.filter(p => typeof p.p75 === 'number');
                if (top.length > 1) {
                    const d = top.map((p, i) => `${i ? 'L' : 'M'}${toX(p.x) * 1000},${toY(p.p75) * 100}`).join('')
                        + top.slice().reverse().map(p => `L${toX(p.x) * 1000},${toY(p.p25) * 100}`).join('') + 'Z';
                    svg.appendChild(svgNode('path', { d, class: `atlas-stats-band atlas-series-${r.mode}` }));
                }
            }
            const d = r.points.map((p, i) => `${i ? 'L' : 'M'}${toX(p.x) * 1000},${toY(p.y) * 100}`).join('');
            svg.appendChild(svgNode('path', { d, class: `atlas-stats-line atlas-series-${r.mode}` }));
            // a lone day has no line to show, so it gets its point
            if (r.points.length === 1) {
                const dot = el('span', `atlas-detail-dot atlas-stats-dot atlas-series-${r.mode}`);
                dot.style.left = `${toX(r.points[0].x) * 100}%`;
                dot.style.top = `${toY(r.points[0].y) * 100}%`;
                plot.appendChild(dot);
            }
        }
        plot.prepend(svg);
        const cross = el('div', 'atlas-matching-cross');
        plot.appendChild(cross);
        const dots = rows.map(r => {
            const dot = el('span', `atlas-detail-dot atlas-stats-dot atlas-series-${r.mode}`);
            dot.hidden = true;
            plot.appendChild(dot);
            return dot;
        });
        _chart = { xs, toX, rows, plot, cross, dots };
        const toYPct = y => toY(y) * 100;
        plot.addEventListener('pointermove', e => {
            const rect = plot.getBoundingClientRect();
            const f = (e.clientX - rect.left) / rect.width;
            let best = 0;
            xs.forEach((x, i) => { if (Math.abs(toX(x) - f) < Math.abs(toX(xs[best]) - f)) best = i; });
            setCross(xs[best], e.clientX, e.clientY, share, toYPct);
        });
        plot.addEventListener('pointerleave', () => clearCross());
        return wrap;
    }

    function tip() {
        let node = $('atlas-stats-tip');
        if (!node) {
            node = el('div', 'atlas-matching-tip atlas-stats-tip');
            node.id = 'atlas-stats-tip';
            node.setAttribute('role', 'status');
            document.body.appendChild(node);
        }
        return node;
    }

    // The crosshair at one day: a point on each line there, and every series' numbers in the tooltip
    function setCross(x, clientX, clientY, share, toYPct) {
        const { plot, cross, rows, dots, toX } = _chart;
        if (!plot || !cross) return;
        cross.style.left = `${toX(x) * 100}%`;
        cross.style.display = 'block';
        const modes = /** @type {Record<string, string>} */ (t('modes'));
        const node = tip();
        const lines = [el('div', 'atlas-matching-tip-time', xLabel(x))];
        rows.forEach((r, i) => {
            const p = r.points.find(q => q.x === x);
            dots[i].hidden = !p;
            if (!p) return;
            dots[i].style.left = `${toX(x) * 100}%`;
            dots[i].style.top = `${toYPct(p.y)}%`;
            const line = el('div', `atlas-stats-tip-line atlas-series-${r.mode}`);
            line.appendChild(el('span', 'atlas-stats-key'));
            line.appendChild(el('span', 'atlas-matching-tip-name', modes[r.mode]));
            line.appendChild(el('span', 'atlas-matching-tip-value', valueText(p, share)));
            lines.push(line);
            const note = share ? t('shareOf', p.n, p.players || 0)
                : _stat === 'median' && p.p25 != null ? `${t('band')}: ${formatNumber(p.p25)} - ${formatNumber(p.p75)} · ${t('players', p.n)}`
                    : t('players', p.n);
            lines.push(el('div', 'atlas-stats-tip-note', note));
        });
        node.replaceChildren(...lines);
        node.hidden = false;
        EFTForge.interact.place(node, { x: clientX, y: clientY }, { side: 'right', align: 'start', gap: 14, margin: 8 });
    }

    function clearCross() {
        if (_chart.cross) _chart.cross.style.display = 'none';
        _chart.dots.forEach(d => { d.hidden = true; });
        const node = $('atlas-stats-tip');
        if (node) node.hidden = true;
    }

    /* ===========================
       RENDER AND LOAD
    =========================== */

    function render() {
        syncToggles();
        if (_view === 'boards') {
            renderBoardList();
            renderBoardHead();
            renderBoardControls();
            renderBoard();
        } else {
            renderMetricList();
            renderTrendHead();
            renderTrendControls();
            renderTrend();
        }
    }

    async function getJson(path) {
        const res = await fetch(`${EFTForge.config?.API_BASE || ''}${API}${path}`);
        if (!res.ok) throw new Error(String(res.status));
        return res.json();
    }

    function startSweep() {
        if (!_sweep) _sweep = EFTForge.utils.startPanelLoading(document.querySelector('.atlas-main'), 150);
    }

    function stopSweep() {
        EFTForge.utils.stopPanelLoading(_sweep);
        _sweep = null;
    }

    async function loadPeriods() {
        if (_periods) return;
        _periods = await getJson('/stats/periods');
    }

    async function load() {
        const token = ++_loadToken;
        startSweep();
        _error = false;
        if (_view === 'boards') _boardData = null; else { _catalog = null; _trend = null; }
        render();
        try {
            await loadPeriods();
            if (token !== _loadToken) return;
            if (_view === 'boards') {
                const q = new URLSearchParams({ mode: _mode, board: _board, page: String(_page), days: String(_lookedUp) });
                if (_minRaids !== null) q.set('min_raids', String(_minRaids));
                const data = await getJson(`/leaderboard?${q}`);
                if (token !== _loadToken) return;
                _boardData = data;
            } else {
                const series = seriesModes().filter(m => availableModes().includes(m));
                const data = await getJson(`/stats/metrics?series=${(series.length ? series : [_mode]).join(',')}`);
                if (token !== _loadToken) return;
                _catalog = data.metrics;
                if (_metric && !_catalog.some(e => e.id === _metric)) _metric = '';
                if (!_metric && _catalog.length) _metric = _catalog.some(e => e.id === 'hours') ? 'hours' : _catalog[0].id;
                syncAddress();
                if (_metric) {
                    await loadTrend(token);
                    return;
                }
            }
        } catch {
            if (token !== _loadToken) return;
            _error = true;
        }
        stopSweep();
        render();
    }

    async function loadTrend(token = ++_loadToken) {
        startSweep();
        _trend = null;
        _error = false;
        renderTrendHead();
        renderTrendControls();
        renderTrend();
        try {
            const series = seriesModes().filter(m => availableModes().includes(m));
            const q = new URLSearchParams({ metric: _metric, series: (series.length ? series : [_mode]).join(','), days: String(_days) });
            const data = await getJson(`/stats/trend?${q}`);
            if (token !== _loadToken) return;
            _trend = data;
        } catch {
            if (token !== _loadToken) return;
            _error = true;
        }
        stopSweep();
        render();
    }

    function setView(view) {
        if (view === _view) return;
        _view = view;
        syncAddress();
        load();
    }

    function setLang(lang) {
        if (lang === _lang) return;
        _lang = lang;
        writeStorage(LANG_STORAGE, lang);
        applyStaticText();
        render();
    }

    function setLocalTime(local) {
        if (local === EFTForge.utils.atlasLocalTime()) return;
        EFTForge.utils.setAtlasLocalTime(local);
        syncToggles();
    }

    function init() {
        EFTForge.utils.initDotParallax(
            document.querySelector('.atlas-bg-dots'),
            document.querySelector('.atlas-bg')
        );
        const stored = readStorage(LANG_STORAGE);
        _lang = stored === 'zh' || stored === 'en' ? stored
            : (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const query = readQuery(location.search);
        _view = query.view;
        _board = query.board in STRINGS.en.boards ? query.board : 'pmc_kills';
        _metric = query.metric;
        _series = query.series;
        _days = query.days;
        setupCustomSelect('lang-select');
        applyStaticText();
        // the modes with stats: PvP and PvE from the start, a season once one is being kept
        const mode = EFTForge.atlasMode.init({
            page: 'stats',
            available: ['pve', 'pvp', 'season'],
            // Arena keeps no stats here, so it says so rather than that it's coming
            unsupported: ['arena'],
            onSelect: m => {
                _mode = m;
                _page = 1;
                if (_board === 'league' && !hasLeague()) _board = 'pmc_kills';
                if (_view === 'trends' && !_series.includes(m)) _series = MODES.filter(x => x === m || _series.includes(x));
                syncAddress();
                load();
            },
        });
        _mode = mode && MODES.includes(mode) ? mode : 'pvp';
        if (_mode !== mode) EFTForge.atlasMode.select(_mode);

        $('lang-select').addEventListener('change', e => setLang(/** @type {HTMLSelectElement} */ (e.target).value));
        document.querySelectorAll('[data-atlas-tz]').forEach(btn => btn.addEventListener('click', () =>
            setLocalTime(/** @type {HTMLElement} */ (btn).dataset.atlasTz === 'local')));
        document.querySelectorAll('[data-atlas-view]').forEach(btn => btn.addEventListener('click', () =>
            setView(/** @type {HTMLElement} */ (btn).dataset.atlasView)));
        $('atlas-stats-search').addEventListener('input', e => {
            _search = /** @type {HTMLInputElement} */ (e.target).value;
            renderMetricList();
        });
        $('atlas-stats-body').addEventListener('scroll', () => clearCross(), { passive: true });
        load();
    }

    return {
        init,
        // pure helpers, for frontend/tests/atlas-stats.test.js
        _test: { counterLabel, metricGroup, niceTicks, pointValue, xOf, movement, formatValue, formatNumber, readQuery, writeQuery },
    };
})();

if (typeof document !== 'undefined' && document.getElementById('atlas-stats-app')) {
    window.EFTForge.atlasStats.init();
}
