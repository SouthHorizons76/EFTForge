window.EFTForge = window.EFTForge || {};

/* ============================================================
   ATLAS STATUS PAGE
   Standalone page at /atlas/status, opened from the header's wordmark, logo and
   status light. Shows /atlas/api/status/details (routers/atlas_status.py): the
   overall state, then each game mode's player lookups (state, 30 days of daily
   bars, uptime, lookups served and how, provider latency, the last day's errors
   by hour and by kind), the other services (matching times, change trackers),
   and the incidents of the last 30 days. Refreshed every 30 seconds while visible.
   Everything from the data goes in through textContent, never innerHTML.
============================================================ */

window.EFTForge.atlasStatusPage = (function () {

    const API = '/atlas/api/status/details';
    const LANG_STORAGE = 'eftforge_lang';   // shared with the rest of the site
    const REFRESH_MS = 30000;
    const MODES = ['pve', 'pvp', 'season', 'arena'];

    const STRINGS = {
        en: {
            pageTitle:   'Atlas - Data Upstream Service Status',
            heroTitle:   'Data Upstream Service Status',
            heroLabel:   'Atlas Data Upstream Service Status',
            returnTo:    'Return to',
            tzLabel:     'Time zone',
            tzLocal:     'Local',
            modes:       { pve: 'PvE', pvp: 'PvP', season: 'PvP Season 2', arena: 'Arena' },
            overall:     { operational: 'All systems operational', degraded: 'Some services are having problems',
                           down: 'A game mode is down', unknown: 'Status unavailable' },
            states:      { operational: 'Operational', degraded: 'Degraded', down: 'Down', unavailable: 'Not available', disabled: 'Disabled' },
            closedNote:  'The season has ended and its servers have closed, so its players aren\'t looked up.',
            updated:     time => `Updated ${time}`,
            trackedSince:time => `Tracking since ${time}`,
            autoRefresh: 'Refreshes every 30 seconds',
            reasonMode:  (mode, state) => `${mode} player lookups: ${state}`,
            reasonGame:  mode => `${mode} game servers are down, on the game's side: ${mode} player lookups are unavailable until they're back`,
            reasonMatching: 'Server matching times have stopped updating',
            reasonNotice: 'A red notice is posted',
            lookupsTitle:'Player lookups',
            lookupsOff:  'Player lookups are not available on this server.',
            downSince:   time => `Down since ${time}`,
            causes:      { session: 'Atlas lost its connection to the game server', game: 'Game servers down' },
            sides:       { session: 'Atlas\' side', game: 'Game\'s side' },
            sideTip:     { session: 'Atlas lost its way into the game server and has to reconnect.',
                           game: 'The game\'s own servers stopped answering. Nothing on Atlas\' side is wrong; lookups come back when the game does.' },
            lastOk:      time => `Last successful lookup ${time}`,
            noLookupsYet:'No lookups recorded yet',
            days30:      '30 days ago',
            today:       'Today',
            uptimeOver:  p => `${p} uptime`,
            dayNone:     'Before tracking began',
            dayDown:     d => `Down for ${d}`,
            dayOk:       'No downtime',
            tipLookups:  'Game lookups',
            tipServed:   'Lookups',
            tipLive:     'From the game',
            tipCached:   'Without the game',
            tipErrors:   'Errors',
            tipLimited:  'Rate limited',
            tipShare:    'Share',
            tipCount:    n => `${n} lookup${n === 1 ? '' : 's'}`,
            uptime:      'Uptime',
            h24:         '24 h',
            d7:          '7 days',
            d30:         '30 days',
            served:      'Lookups (24 h)',
            cacheRate:   'Answered without the game',
            success:     'Game lookup success',
            successNote: (a, e) => `${a} game lookups, ${e} error${e === 1 ? '' : 's'}, rate limited ones left out`,
            limitedStat: 'Rate limited (24 h)',
            limitedNote: (busy, rate) => `${busy} paced by the game's limits, ${rate} over a visitor's allowance`,
            latency:     'Game lookup time',
            latencyNote: (p50, p95) => `median ${p50}, 95th percentile ${p95}`,
            recentAvg:   v => `last 15 min ${v}`,
            breakdown:   'How lookups were answered (24 h)',
            outcome:     { live: 'From the game', cached: 'From cache', index: 'From player index',
                           notFound: 'Not found', rate: 'Rate limited', busy: 'Busy', failed: 'Failed' },
            hourly:      'Lookups per hour (24 h)',
            rateLimited: 'Rate limited',
            errorsTitle: 'Errors (24 h)',
            noErrors:    'No errors in the last 24 hours',
            colError:    'Error',
            colCount:    'Count',
            colLast:     'Last seen',
            colKind:     'Type',
            kinds:       { limited: 'Rate limit', refused: 'Refused', unreachable: 'Unreachable', lost: 'Connection lost', offline: 'Game down', failed: 'Failed' },
            kindNote:    'Rate limits are normal under load and never change the status.',
            errors:      { session: 'Lost connection to the game server', backend: 'Refused by the game server',
                           busy: 'Paced by the game\'s rate limits', rate: 'Visitor over their allowance',
                           unreachable: 'Lookup service unreachable', lookup: 'Other lookup error',
                           network: 'Game server not answering', not_ready: 'Lookup service not ready', internal: 'Lookup service error',
                           mode: 'Mode not available', unavailable: 'Lookups turned off' },
            httpError:   code => `HTTP ${code}`,
            otherTitle:  'Other services',
            matching:    'Server matching times',
            matchingOk:  (time, n) => `Updated ${time} from ${n} datacenter${n === 1 ? '' : 's'}`,
            matchingStale: time => time ? `Stopped updating, last ${time}` : 'No data yet',
            tracker:     mode => `${mode} change tracker`,
            trackerInfo: (n, time) => n ? `${n} change set${n === 1 ? '' : 's'}, newest detected ${time}` : 'No change sets yet',
            incidents:   'Incidents (30 days)',
            noIncidents: 'No incidents in the last 30 days',
            ongoing:     'Ongoing',
            lasted:      d => `lasted ${d}`,
            rules:       r => `A mode is degraded while, in the last ${r.minutes} minutes, at least ${r.least.refused} of its game lookups were refused and they were at least ${pct(r.rate.refused)} of the ones that weren't rate limited, the lookup service was unreachable at least ${r.least.unreachable} times, the game server didn't answer at least ${r.least.offline} times (and at least ${pct(r.rate.offline)}), or at least ${r.least.failed} lookups failed otherwise (and at least ${pct(r.rate.failed)}). It is down from the moment Atlas loses its connection to the game server, or once the game server hasn't answered ${r.game_down.least} times in ${r.game_down.minutes} minutes without one lookup getting through (an outage on the game's side, not Atlas'), until a lookup gets through again. Rate limits are expected, since lookups are kept to what the game allows: they are shown here but never change the status. Not found is not an error.`,
            loading:     'Loading...',
            errorTitle:  'Status unavailable',
            errorText:   'The status couldn\'t be loaded. Trying again shortly.',
            justNow:     'just now',
            ago:         (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'} ago`,
            units:       { s: 'second', m: 'minute', h: 'hour', d: 'day' },
            dur:         { s: 's', m: 'min', h: 'h', d: 'd' },
            ms:          v => `${v} ms`,
            sec:         v => `${v} s`,
        },
        zh: {
            pageTitle:   'Atlas - 数据上游服务状态',
            heroTitle:   '数据上游服务状态',
            heroLabel:   'Atlas 数据上游服务状态',
            returnTo:    '返回',
            tzLabel:     '时区',
            tzLocal:     '本地',
            modes:       { pve: 'PvE', pvp: 'PvP', season: 'PvP 第二赛季', arena: '竞技场' },
            overall:     { operational: '所有服务运行正常', degraded: '部分服务出现问题',
                           down: '有游戏模式中断', unknown: '状态未知' },
            states:      { operational: '正常', degraded: '异常', down: '中断', unavailable: '不可用', disabled: '已停用' },
            closedNote:  '本赛季已结束，服务器已关闭，不再查询该模式的玩家。',
            updated:     time => `更新于 ${time}`,
            trackedSince:time => `自 ${time} 开始记录`,
            autoRefresh: '每 30 秒自动刷新',
            reasonMode:  (mode, state) => `${mode}玩家查询：${state}`,
            reasonGame:  mode => `${mode} 游戏服务器宕机（官方服务器问题），恢复前无法查询 ${mode} 玩家`,
            reasonMatching: '服务器匹配时间已停止更新',
            reasonNotice: '有红色服务公告',
            lookupsTitle:'玩家查询',
            lookupsOff:  '此服务器暂不提供玩家查询。',
            downSince:   time => `自 ${time} 起中断`,
            causes:      { session: 'Atlas 与游戏服务器的连接中断', game: '游戏服务器宕机' },
            sides:       { session: 'Atlas 问题', game: '官方问题' },
            sideTip:     { session: 'Atlas 与游戏服务器的连接中断，需要重新连接。',
                           game: '游戏官方服务器停止响应，Atlas 本身没有问题，游戏恢复后即可正常查询。' },
            lastOk:      time => `最近一次成功查询：${time}`,
            noLookupsYet:'尚无查询记录',
            days30:      '30 天前',
            today:       '今天',
            uptimeOver:  p => `可用率 ${p}`,
            dayNone:     '开始记录之前',
            dayDown:     d => `中断 ${d}`,
            dayOk:       '无中断',
            tipLookups:  '游戏查询',
            tipServed:   '查询',
            tipLive:     '来自游戏',
            tipCached:   '无需请求游戏',
            tipErrors:   '错误',
            tipLimited:  '频率限制',
            tipShare:    '占比',
            tipCount:    n => `${n} 次查询`,
            uptime:      '可用率',
            h24:         '24 小时',
            d7:          '7 天',
            d30:         '30 天',
            served:      '查询次数（24 小时）',
            cacheRate:   '无需请求游戏的比例',
            success:     '游戏查询成功率',
            successNote: (a, e) => `游戏查询 ${a} 次，错误 ${e} 次，不含频率限制`,
            limitedStat: '频率限制（24 小时）',
            limitedNote: (busy, rate) => `${busy} 次受游戏频率限制，${rate} 次访客超出额度`,
            latency:     '游戏查询耗时',
            latencyNote: (p50, p95) => `中位数 ${p50}，95 分位 ${p95}`,
            recentAvg:   v => `最近 15 分钟 ${v}`,
            breakdown:   '查询结果来源（24 小时）',
            outcome:     { live: '来自游戏', cached: '来自缓存', index: '来自玩家索引',
                           notFound: '未找到', rate: '超出频率限制', busy: '繁忙', failed: '失败' },
            hourly:      '每小时查询次数（24 小时）',
            rateLimited: '频率限制',
            errorsTitle: '错误（24 小时）',
            noErrors:    '最近 24 小时没有错误',
            colError:    '错误',
            colCount:    '次数',
            colLast:     '最近一次',
            colKind:     '类型',
            kinds:       { limited: '频率限制', refused: '被拒绝', unreachable: '无法连接', lost: '连接中断', offline: '游戏宕机', failed: '失败' },
            kindNote:    '负载较高时出现频率限制属于正常现象，不会影响服务状态。',
            errors:      { session: '与游戏服务器的连接中断', backend: '被游戏服务器拒绝',
                           busy: '受游戏频率限制', rate: '访客超出查询额度',
                           unreachable: '查询服务无法连接', lookup: '其他查询错误',
                           network: '游戏服务器无响应', not_ready: '查询服务未就绪', internal: '查询服务内部错误',
                           mode: '模式不可用', unavailable: '查询已关闭' },
            httpError:   code => `HTTP ${code}`,
            otherTitle:  '其他服务',
            matching:    '服务器匹配时间',
            matchingOk:  (time, n) => `更新于 ${time}，共 ${n} 个数据中心`,
            matchingStale: time => time ? `已停止更新，最后一次 ${time}` : '暂无数据',
            tracker:     mode => `${mode}变动追踪`,
            trackerInfo: (n, time) => n ? `共 ${n} 组变动，最新一组发现于 ${time}` : '暂无变动',
            incidents:   '事件记录（30 天）',
            noIncidents: '最近 30 天没有事件',
            ongoing:     '进行中',
            lasted:      d => `持续 ${d}`,
            rules:       r => `某个模式最近 ${r.minutes} 分钟内出现以下任一情况时，状态为异常：游戏查询被拒绝至少 ${r.least.refused} 次，且占非频率限制查询的 ${pct(r.rate.refused)} 以上；查询服务无法连接至少 ${r.least.unreachable} 次；游戏服务器无响应至少 ${r.least.offline} 次（且占 ${pct(r.rate.offline)} 以上）；其他查询失败至少 ${r.least.failed} 次（且占 ${pct(r.rate.failed)} 以上）。从 Atlas 与游戏服务器的连接中断起，或游戏服务器在 ${r.game_down.minutes} 分钟内 ${r.game_down.least} 次无响应且没有任何查询成功起（官方服务器问题，非 Atlas 故障），到再次有查询成功为止，状态为中断。查询受游戏限制，频率限制属于正常现象，会在此显示但不会影响服务状态。未找到不计为错误。`,
            loading:     '加载中...',
            errorTitle:  '状态暂不可用',
            errorText:   '无法加载服务状态，稍后会自动重试。',
            justNow:     '刚刚',
            ago:         (n, unit) => `${n} ${unit}前`,
            units:       { s: '秒', m: '分钟', h: '小时', d: '天' },
            dur:         { s: ' 秒', m: ' 分钟', h: ' 小时', d: ' 天' },
            ms:          v => `${v} 毫秒`,
            sec:         v => `${v} 秒`,
        },
    };

    /* ===========================
       PURE HELPERS
    =========================== */

    // 99.9876 -> "99.98%", never rounding up to a 100% that wasn't
    function formatPercent(value) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
        if (value >= 100) return '100%';
        return `${(Math.floor(value * 100) / 100).toFixed(2)}%`;
    }

    // a share of a total as a percent, '-' when there's nothing to share
    function share(part, total) {
        return total > 0 ? formatPercent((100 * part) / total) : '-';
    }

    // seconds -> "2 h 14 min", "45 s", the two biggest units only
    function formatDuration(seconds, units = { s: 's', m: 'min', h: 'h', d: 'd' }) {
        const s = Math.max(0, Math.round(seconds || 0));
        /** @type {[number, string][]} */
        const parts = [[Math.floor(s / 86400), units.d], [Math.floor(s / 3600) % 24, units.h],
                       [Math.floor(s / 60) % 60, units.m], [s % 60, units.s]];
        // a unit that brings its own space (Chinese: " 秒") sits right after the number
        const join = (n, u) => (u.startsWith(' ') ? `${n}${u}` : `${n} ${u}`);
        const first = parts.findIndex(([n]) => n > 0);
        if (first < 0) return join(0, units.s);
        return parts.slice(first, first + 2).filter(([n]) => n > 0).map(([n, u]) => join(n, u)).join(' ');
    }

    // milliseconds as ms below a second, else seconds with one decimal
    function formatLatency(ms, s) {
        if (typeof ms !== 'number') return '-';
        return ms < 1000 ? s.ms(ms) : s.sec((ms / 1000).toFixed(1));
    }

    // a served lookup's outcome, as one of the breakdown's groups
    function outcomeGroup(outcome) {
        if (outcome === 'live') return 'live';
        if (outcome === 'cached' || outcome === 'stale') return 'cached';
        if (outcome === 'index') return 'index';
        if (outcome === 'not_found' || outcome === 'no_profile' || outcome === 'unsearchable_name') return 'notFound';
        if (outcome === 'rate') return 'rate';
        if (outcome === 'busy') return 'busy';
        return 'failed';
    }

    // served_24h ({outcome: count}) into the breakdown's groups, with the total and the cache share
    function servedSummary(served) {
        const groups = { live: 0, cached: 0, index: 0, notFound: 0, rate: 0, busy: 0, failed: 0 };
        let total = 0;
        for (const [outcome, n] of Object.entries(served || {})) {
            if (typeof n !== 'number') continue;
            groups[outcomeGroup(outcome)] += n;
            total += n;
        }
        return { groups, total, withoutGame: groups.cached + groups.index };
    }

    const pct = rate => `${Math.round((rate || 0) * 100)}%`;

    // What a provider answer means, as services/atlas_health kind_of decides it (a by-hand copy)
    const FINE = ['ok', 'not_found', 'no_profile', 'unsearchable_name', 'bad_account', 'bad_nickname'];
    function kindOf(outcome) {
        if (FINE.includes(outcome)) return 'fine';
        if (outcome === 'busy' || outcome === 'rate') return 'limited';
        return { backend: 'refused', unreachable: 'unreachable', session: 'lost', network: 'offline' }[outcome] || 'failed';
    }

    // provider_24h into game lookups that weren't rate limited, their errors, and the rate limited
    function providerSummary(provider) {
        let answers = 0, errors = 0, limited = 0;
        for (const [outcome, n] of Object.entries(provider || {})) {
            if (typeof n !== 'number') continue;
            const kind = kindOf(outcome);
            if (kind === 'limited') { limited += n; continue; }
            answers += n;
            if (kind !== 'fine') errors += n;
        }
        return { answers, errors, limited };
    }

    // one daily bar's tone: none before tracking, down with any downtime, degraded when errors
    // were a real share of that day's game lookups, ok otherwise
    function dayTone(day, rule) {
        if (!day) return 'none';
        if (day.downtime > 0) return 'down';
        // errors already leave the rate limited out; the day's share is against the rest
        const answered = day.answers - (day.limited || 0);
        if (day.errors >= (rule && rule.least ? rule.least.refused : 3) && day.errors >= 0.05 * answered) return 'degraded';
        return 'ok';
    }

    /* ===========================
       STATE
    =========================== */

    let _lang = 'en';
    let _data = null;      // the last /atlas/api/status/details answer
    let _error = false;
    let _timer = 0;
    let _entrance = true;

    function t(key, ...args) {
        const s = (STRINGS[_lang] || STRINGS.en)[key];
        return typeof s === 'function' ? s(...args) : s;
    }
    const S = () => STRINGS[_lang] || STRINGS.en;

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

    // A hover card for #eft-tooltip, laid out like the matching times' and the stats' tips:
    // a gray title, the headline value (in tone's color), a line per [label, value, tone,
    // quiet] with the value on the right, then a note. Built as nodes so every text is escaped.
    function tipCard(title, value, tone, lines, note = null) {
        const card = el('div', 'atlas-st-tip');
        if (title) card.appendChild(el('div', 'atlas-matching-tip-time', title));
        card.appendChild(el('div', `atlas-matching-tip-value${tone ? ` atlas-st-tip-${tone}` : ''}`, String(value)));
        for (const [label, v, lineTone, quiet] of lines) {
            const line = el('div', `atlas-stats-tip-line${quiet ? ' atlas-st-tip-quiet' : ''}`);
            line.append(el('span', 'atlas-matching-tip-name', label),
                        el('span', `atlas-matching-tip-value${lineTone ? ` atlas-st-tip-${lineTone}` : ''}`,
                           typeof v === 'number' ? v.toLocaleString() : String(v)));
            card.appendChild(line);
        }
        if (note) card.appendChild(el('div', 'atlas-st-tip-note', note));
        return card.outerHTML;
    }

    // UTC+8, or the viewer's own zone if they switched to it, always labelled, like the other Atlas pages
    function formatTime(iso, withDate = true) {
        const d = new Date(iso);
        if (!iso || isNaN(d.getTime())) return '-';
        const opts = { ...EFTForge.utils.atlasZoneOptions(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
                       ...(withDate ? { month: '2-digit', day: '2-digit' } : {}) };
        const text = new Intl.DateTimeFormat(_lang === 'zh' ? 'zh-CN' : 'en-US', /** @type {any} */ (opts)).format(d);
        const zone = EFTForge.utils.atlasZoneLabel(d);
        return _lang === 'zh' ? `${text}（${zone}）` : `${text} (${zone})`;
    }

    // how long ago, on the server's clock so a wrong local clock can't skew it
    function ago(iso) {
        if (!iso || !_data) return '-';
        const seconds = (Date.parse(_data.server_time) - Date.parse(iso)) / 1000;
        if (!Number.isFinite(seconds)) return '-';
        if (seconds < 45) return t('justNow');
        const s = S();
        /** @type {[string, number][]} */
        const steps = [['d', 86400], ['h', 3600], ['m', 60]];
        for (const [unit, size] of steps) {
            if (seconds >= size) return s.ago(Math.floor(seconds / size), s.units[unit]);
        }
        return s.ago(Math.round(seconds), s.units.s);
    }

    const duration = seconds => formatDuration(seconds, S().dur);

    function pill(state) {
        const node = el('span', `atlas-st-pill atlas-st-${state}`, S().states[state] || state);
        return node;
    }

    function section(title, ...children) {
        const node = el('section', 'atlas-st-section');
        node.appendChild(el('h2', 'atlas-st-section-title', title));
        children.filter(Boolean).forEach(c => node.appendChild(c));
        return node;
    }

    /* ===========================
       RENDER
    =========================== */

    // Atlas' wordmark and logo, laid out like the header's brand scaled up, over the page's title
    function renderHero() {
        // a div, never a <header>: styles.css makes every header the site's fixed top bar
        const hero = el('div', 'atlas-st-hero');
        const marks = el('div', 'atlas-st-hero-marks');
        const wordmark = /** @type {HTMLImageElement} */ (el('img', 'atlas-st-hero-wordmark'));
        wordmark.src = '/assets/images/atlas-wordmark.svg';
        wordmark.alt = '';
        wordmark.draggable = false;
        const logo = /** @type {HTMLImageElement} */ (el('img', 'atlas-st-hero-logo'));
        logo.src = '/assets/images/atlas-logo.svg';
        logo.alt = '';
        logo.draggable = false;
        marks.append(wordmark, logo);
        const title = el('h1', 'atlas-st-hero-title', t('heroTitle'));
        title.setAttribute('aria-label', t('heroLabel'));
        hero.append(marks, title);
        return hero;
    }

    // [tone, text] for everything that keeps the overall state from operational, worst first
    function overallReasons() {
        if (!_data || _data.overall === 'operational') return [];
        const s = S();
        const out = [];
        for (const m of _data.modes || []) {
            const name = s.modes[m.mode] || m.mode;
            if (m.state === 'down' && m.down_cause === 'game') out.push(['down', s.reasonGame(name)]);
            else if (m.state === 'down' || m.state === 'degraded') out.push([m.state, s.reasonMode(name, s.states[m.state])]);
        }
        out.sort((a, b) => (a[0] === 'down' ? 0 : 1) - (b[0] === 'down' ? 0 : 1));
        if (_data.matching && _data.matching.state === 'degraded') out.push(['degraded', s.reasonMatching]);
        if ((_data.announcements || []).some(a => a.level === 'error')) out.push(['degraded', s.reasonNotice]);
        return out;
    }

    function renderOverall() {
        const state = _data ? _data.overall : 'unknown';
        const card = el('div', `atlas-st-overall atlas-st-${state} atlas-st-card`);
        const led = el('span', 'atlas-status-led atlas-st-overall-led');
        led.dataset.state = state;
        const head = el('div', 'atlas-st-overall-head');
        head.append(led, el('span', 'atlas-st-overall-title', !_data && !_error ? t('loading') : S().overall[state]));
        card.appendChild(head);
        // why it isn't green: every part that isn't working, so the state never stands unexplained
        const reasons = overallReasons();
        if (reasons.length) {
            const list = el('ul', 'atlas-st-reasons');
            reasons.forEach(([tone, text]) => list.appendChild(el('li', `atlas-st-reason atlas-st-${tone}`, text)));
            card.appendChild(list);
        }
        const meta = el('div', 'atlas-st-overall-meta');
        if (_data) {
            meta.appendChild(el('span', '', t('updated', formatTime(_data.server_time))));
            if (_data.tracked_since) meta.appendChild(el('span', '', t('trackedSince', formatTime(_data.tracked_since))));
        }
        if (_error) meta.appendChild(el('span', 'atlas-st-error-text', t('errorText')));
        meta.appendChild(el('span', '', t('autoRefresh')));
        card.appendChild(meta);
        return card;
    }

    function renderDays(m) {
        const wrap = el('div', 'atlas-st-days');
        const bars = el('div', 'atlas-st-day-bars');
        const s = S();
        for (const day of m.days || []) {
            const tone = dayTone(day, _data.degraded_rule);
            const bar = el('span', `atlas-st-day atlas-st-day-${tone}`);
            bar.dataset.tooltipHtml = !day ? tipCard(null, s.dayNone, 'none', []) : tipCard(
                `${formatTime(day.start)} - ${formatTime(day.end)}`,
                day.downtime > 0 ? s.dayDown(duration(day.downtime)) : s.dayOk,
                tone,
                [
                    [s.tipLookups, day.answers - (day.limited || 0)],
                    [s.tipErrors, day.errors, day.errors > 0 ? (tone === 'down' ? 'down' : 'degraded') : null],
                    [s.tipLimited, day.limited || 0, null, true],
                ],
            );
            bars.appendChild(bar);
        }
        const axis = el('div', 'atlas-st-day-axis');
        axis.append(el('span', '', t('days30')), el('span', 'atlas-st-day-uptime', t('uptimeOver', formatPercent(m.uptime.d30))),
                    el('span', '', t('today')));
        wrap.append(bars, axis);
        return wrap;
    }

    function stat(label, value, note) {
        const node = el('div', 'atlas-st-stat');
        node.appendChild(el('div', 'atlas-st-stat-label', label));
        node.appendChild(el('div', 'atlas-st-stat-value', value));
        if (note) node.appendChild(el('div', 'atlas-st-stat-note', note));
        return node;
    }

    function renderHourly(m) {
        const wrap = el('div', 'atlas-st-block');
        wrap.appendChild(el('div', 'atlas-st-block-title', t('hourly')));
        const chart = el('div', 'atlas-st-hours');
        const h = m.hourly;
        const max = Math.max(1, ...h.served);
        const start = Date.parse(h.start);
        h.served.forEach((n, i) => {
            const col = el('span', 'atlas-st-hour');
            const live = el('span', 'atlas-st-hour-live');
            const cached = el('span', 'atlas-st-hour-cached');
            const cachedN = Math.min(n, h.cached[i]);
            cached.style.height = `${(cachedN / max) * 100}%`;
            live.style.height = `${((n - cachedN) / max) * 100}%`;
            col.append(live, cached);
            const limited = (h.limited || [])[i] || 0;
            if (h.errors[i] > 0) col.appendChild(el('span', 'atlas-st-hour-error'));
            else if (limited > 0) col.appendChild(el('span', 'atlas-st-hour-limited'));
            const from = new Date(start + i * 3600000).toISOString();
            const to = new Date(start + (i + 1) * 3600000).toISOString();
            col.dataset.tooltipHtml = tipCard(`${formatTime(from)} - ${formatTime(to)}`, S().tipCount(n), null, [
                [S().tipLive, n - cachedN],
                [S().tipCached, cachedN],
                [S().tipErrors, h.errors[i], h.errors[i] > 0 ? 'down' : null],
                [S().tipLimited, limited, null, true],
            ]);
            chart.appendChild(col);
        });
        const legend = el('div', 'atlas-st-legend');
        const key = (cls, text) => {
            const item = el('span', 'atlas-st-legend-item');
            item.append(el('span', `atlas-st-legend-swatch ${cls}`), el('span', '', text));
            return item;
        };
        legend.append(key('atlas-st-hour-live', S().outcome.live), key('atlas-st-hour-cached', `${S().outcome.cached} / ${S().outcome.index}`),
                      key('atlas-st-hour-error', S().colError), key('atlas-st-hour-limited', S().rateLimited));
        wrap.append(chart, legend);
        return wrap;
    }

    function renderBreakdown(served) {
        const wrap = el('div', 'atlas-st-block');
        wrap.appendChild(el('div', 'atlas-st-block-title', t('breakdown')));
        const bar = el('div', 'atlas-st-breakdown-bar');
        const list = el('div', 'atlas-st-breakdown');
        for (const [group, n] of Object.entries(served.groups)) {
            if (served.total > 0 && n > 0) {
                const part = el('span', `atlas-st-part atlas-st-part-${group}`);
                part.style.flexGrow = String(n);
                part.dataset.tooltipHtml = tipCard(S().outcome[group], n.toLocaleString(), null, [[S().tipShare, share(n, served.total)]]);
                bar.appendChild(part);
            }
            const row = el('div', 'atlas-st-breakdown-row');
            row.append(el('span', `atlas-st-legend-swatch atlas-st-part-${group}`), el('span', 'atlas-st-breakdown-label', S().outcome[group]),
                       el('span', 'atlas-st-breakdown-n', n.toLocaleString()), el('span', 'atlas-st-breakdown-share', share(n, served.total)));
            list.appendChild(row);
        }
        if (!served.total) bar.classList.add('empty');
        wrap.append(bar, list);
        return wrap;
    }

    function errorLabel(code) {
        const s = S();
        if (s.errors[code]) return s.errors[code];
        const http = /^http_(\d+)$/.exec(code || '');
        return http ? s.httpError(http[1]) : code;
    }

    function renderErrors(m) {
        const wrap = el('div', 'atlas-st-block');
        wrap.appendChild(el('div', 'atlas-st-block-title', t('errorsTitle')));
        if (!m.errors_24h.length) {
            wrap.appendChild(el('div', 'atlas-st-quiet', t('noErrors')));
            return wrap;
        }
        const table = el('div', 'atlas-st-table');
        const head = el('div', 'atlas-st-row atlas-st-row-head');
        head.append(el('span', '', t('colError')), el('span', '', t('colKind')), el('span', 'atlas-st-num', t('colCount')),
                    el('span', 'atlas-st-num', t('colLast')));
        table.appendChild(head);
        // the ones that change the status first, the rate limits after them
        const limitedLast = e => (e.kind === 'limited' ? 1 : 0);
        const rows = [...m.errors_24h].sort((a, b) => limitedLast(a) - limitedLast(b) || b.count - a.count);
        for (const e of rows) {
            const kind = e.kind || kindOf(e.code);
            const row = el('div', `atlas-st-row atlas-st-row-${kind}`);
            const last = el('span', 'atlas-st-num', ago(e.last));
            last.dataset.tooltip = formatTime(e.last);
            row.append(el('span', '', errorLabel(e.code)), el('span', `atlas-st-kind atlas-st-kind-${kind}`, S().kinds[kind] || kind),
                       el('span', 'atlas-st-num', e.count.toLocaleString()), last);
            table.appendChild(row);
        }
        wrap.appendChild(table);
        if (rows.some(e => (e.kind || kindOf(e.code)) === 'limited')) wrap.appendChild(el('div', 'atlas-st-stat-note', t('kindNote')));
        return wrap;
    }

    function renderMode(m) {
        const s = S();
        const card = el('article', `atlas-st-mode atlas-st-card atlas-st-${m.state}`);
        card.dataset.mode = m.mode;
        const head = el('div', 'atlas-st-mode-head');
        const name = el('span', 'atlas-st-mode-name', s.modes[m.mode] || m.mode);
        head.append(name, pill(m.state));
        card.appendChild(head);
        const sub = el('div', 'atlas-st-mode-sub');
        if (m.down_since) {
            sub.appendChild(el('span', 'atlas-st-down-text', t('downSince', `${formatTime(m.down_since)} · ${ago(m.down_since)}`)));
            sub.appendChild(sidePill(m.down_cause));
        }
        else if (m.last_ok) sub.appendChild(el('span', '', t('lastOk', ago(m.last_ok))));
        else sub.appendChild(el('span', '', t('noLookupsYet')));
        card.appendChild(sub);
        card.appendChild(renderDays(m));

        const served = servedSummary(m.served_24h);
        const provider = providerSummary(m.provider_24h);
        const stats = el('div', 'atlas-st-stats');
        stats.append(
            stat(t('uptime'), formatPercent(m.uptime.h24), `${t('d7')} ${formatPercent(m.uptime.d7)} · ${t('d30')} ${formatPercent(m.uptime.d30)}`),
            stat(t('served'), served.total.toLocaleString(), `${t('cacheRate')} ${share(served.withoutGame, served.total)}`),
            stat(t('success'), share(provider.answers - provider.errors, provider.answers), t('successNote', provider.answers, provider.errors)),
            stat(t('limitedStat'), (provider.limited + (m.served_24h.rate || 0)).toLocaleString(),
                 t('limitedNote', provider.limited, m.served_24h.rate || 0)),
            stat(t('latency'), formatLatency(m.latency_ms.avg, s),
                 m.latency_ms.p50 != null ? `${t('latencyNote', formatLatency(m.latency_ms.p50, s), formatLatency(m.latency_ms.p95, s))}${m.latency_ms.recent_avg != null ? ` · ${t('recentAvg', formatLatency(m.latency_ms.recent_avg, s))}` : ''}` : ''),
        );
        card.appendChild(stats);

        const grid = el('div', 'atlas-st-mode-grid');
        grid.append(renderHourly(m), renderBreakdown(served));
        card.appendChild(grid);
        card.appendChild(renderErrors(m));
        return card;
    }

    // A mode whose servers have closed (a season that ended): only its name and a grey Disabled
    function renderClosed(mode) {
        const s = S();
        const card = el('article', 'atlas-st-mode atlas-st-card atlas-st-disabled');
        card.dataset.mode = mode;
        const head = el('div', 'atlas-st-mode-head');
        head.append(el('span', 'atlas-st-mode-name', s.modes[mode] || mode), pill('disabled'));
        card.append(head, el('div', 'atlas-st-mode-sub', t('closedNote')));
        return card;
    }

    function renderOther() {
        const list = el('div', 'atlas-st-card atlas-st-list');
        const item = (label, state, text) => {
            const row = el('div', 'atlas-st-list-row');
            row.append(el('span', 'atlas-st-list-name', label), el('span', 'atlas-st-list-text', text));
            if (state) row.appendChild(pill(state));
            list.appendChild(row);
        };
        const m = _data.matching;
        if (m) {
            item(t('matching'), m.state,
                 m.state === 'operational' ? t('matchingOk', ago(m.updated), m.datacenters) : t('matchingStale', m.updated ? formatTime(m.updated) : ''));
        }
        for (const tr of _data.trackers || []) {
            item(t('tracker', S().modes[tr.mode] || tr.mode), null, t('trackerInfo', tr.sets, tr.latest ? formatTime(tr.latest) : ''));
        }
        return list.childElementCount ? list : null;
    }

    // whose side an outage is on: Atlas' (lost its way in) or the game's (its servers down)
    function sidePill(cause) {
        const s = S();
        const key = cause === 'game' ? 'game' : 'session';
        const pillEl = el('span', `atlas-st-pill atlas-st-side atlas-st-side-${key}`, s.sides[key]);
        pillEl.dataset.tooltipHtml = tipCard(null, s.sides[key], key === 'game' ? null : 'down', [], s.sideTip[key]);
        return pillEl;
    }

    function renderIncidents() {
        const card = el('div', 'atlas-st-card atlas-st-list');
        const incidents = _data.incidents || [];
        if (!incidents.length) {
            card.appendChild(el('div', 'atlas-st-quiet', t('noIncidents')));
            return card;
        }
        const now = Date.parse(_data.server_time);
        for (const i of incidents) {
            const row = el('div', 'atlas-st-list-row');
            const end = i.ended ? Date.parse(i.ended) : now;
            const length = (end - Date.parse(i.started)) / 1000;
            row.append(
                el('span', 'atlas-st-list-name', S().modes[i.mode] || i.mode),
                el('span', 'atlas-st-list-text', `${S().causes[i.cause === 'game' ? 'game' : 'session']} · ${formatTime(i.started)}${i.ended ? ` - ${formatTime(i.ended)}` : ''} · ${t('lasted', duration(length))}`),
                sidePill(i.cause),
            );
            if (!i.ended) row.appendChild(el('span', 'atlas-st-pill atlas-st-down', t('ongoing')));
            card.appendChild(row);
        }
        return card;
    }

    function render() {
        const root = $('atlas-status-body');
        const parts = [renderHero(), renderOverall()];
        if (_data) {
            const modes = el('div', 'atlas-st-modes');
            if (_data.lookups) {
                const byMode = new Map((_data.modes || []).map(m => [m.mode, m]));
                const closed = _data.closed || [];
                MODES.forEach(m => {
                    if (byMode.has(m)) modes.appendChild(renderMode(byMode.get(m)));
                    else if (closed.includes(m)) modes.appendChild(renderClosed(m));
                });
            } else {
                modes.appendChild(el('div', 'atlas-st-card atlas-st-quiet', t('lookupsOff')));
            }
            parts.push(section(t('lookupsTitle'), modes));
            const other = renderOther();
            if (other) parts.push(section(t('otherTitle'), other));
            parts.push(section(t('incidents'), renderIncidents()));
            if (_data.degraded_rule) parts.push(el('p', 'atlas-st-note atlas-st-rules', t('rules', _data.degraded_rule)));
        }
        root.replaceChildren(...parts);
        if (_data && _entrance) {
            _entrance = false;
            startPageEntrances();
        }
    }

    // The other Atlas pages' staggered entrance, once per visit
    function startPageEntrances() {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        // only the cards on screen: on a phone the page runs far below it
        const cards = EFTForge.utils.rowsOnScreen($('atlas-status-body'), '.atlas-st-card');
        cards.forEach((node, i) => {
            node.style.setProperty('--atlas-entrance-delay', `${i * 40}ms`);
            node.classList.add('atlas-entering');
            node.addEventListener('animationend', () => {
                node.classList.remove('atlas-entering');
                node.style.removeProperty('--atlas-entrance-delay');
            }, { once: true });
        });
    }

    /* ===========================
       LOAD
    =========================== */

    async function load() {
        clearTimeout(_timer);
        // EFTForge's loading flash, only until there's a status to show
        const sweep = _data ? null : EFTForge.utils.startPanelLoading($('atlas-status-app'), 150);
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${API}`);
            if (!res.ok) throw new Error(String(res.status));
            _data = await res.json();
            _error = false;
        } catch {
            _error = true;   // keep showing the last status we had, if any
        }
        EFTForge.utils.stopPanelLoading(sweep);
        render();
        if (!document.hidden) _timer = window.setTimeout(load, REFRESH_MS);
    }

    function applyStaticText() {
        document.documentElement.lang = _lang === 'zh' ? 'zh-CN' : 'en';
        document.title = t('pageTitle');
        $('atlas-tz-switch').setAttribute('aria-label', t('tzLabel'));
        document.querySelectorAll('[data-atlas-text]').forEach(node => {
            node.textContent = t(/** @type {HTMLElement} */ (node).dataset.atlasText);
        });
        const langSelect = /** @type {HTMLSelectElement} */ ($('lang-select'));
        if (langSelect.value !== _lang) {
            langSelect.value = _lang;
            langSelect.dispatchEvent(new Event('input'));   // refresh the custom select's trigger
        }
        syncToggles();
    }

    function syncToggles() {
        const local = EFTForge.utils.atlasLocalTime();
        document.querySelectorAll('[data-atlas-tz]').forEach(b =>
            b.classList.toggle('active', (/** @type {HTMLElement} */ (b).dataset.atlasTz === 'local') === local));
    }

    function init() {
        EFTForge.utils.initDotParallax(
            document.querySelector('.atlas-bg-dots'),
            document.querySelector('.atlas-bg')
        );
        const stored = readStorage(LANG_STORAGE);
        _lang = stored === 'zh' || stored === 'en' ? stored
            : (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
        setupCustomSelect('lang-select');
        applyStaticText();
        // every mode is on this page at once: the switch is greyed out, saying so
        EFTForge.atlasMode.init({ page: 'status', current: null, locked: 'allModes' });
        render();

        $('lang-select').addEventListener('change', e => {
            const lang = /** @type {HTMLSelectElement} */ (e.target).value;
            if (lang === _lang) return;
            _lang = lang;
            writeStorage(LANG_STORAGE, lang);
            applyStaticText();
            render();
        });
        document.querySelectorAll('[data-atlas-tz]').forEach(btn => btn.addEventListener('click', () => {
            const local = /** @type {HTMLElement} */ (btn).dataset.atlasTz === 'local';
            if (local === EFTForge.utils.atlasLocalTime()) return;
            EFTForge.utils.setAtlasLocalTime(local);
            syncToggles();
            render();
        }));
        // back on the tab: fetch now rather than wait, and stop polling while it's hidden
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) clearTimeout(_timer);
            else load();
        });
        load();
    }

    return {
        init,
        startPageEntrances,
        // pure helpers, for frontend/tests/atlas-status-page.test.js
        _test: { formatPercent, share, formatDuration, outcomeGroup, servedSummary, kindOf, providerSummary, dayTone },
    };
})();

if (typeof document !== 'undefined' && document.getElementById('atlas-status-app')) {
    window.EFTForge.atlasStatusPage.init();
}
