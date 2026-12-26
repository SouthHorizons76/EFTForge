window.EFTForge = window.EFTForge || {};

/* ============================================================
   ATLAS DATA MANAGER
   Standalone page at /atlas/data, from routers/atlas_data.py: the game's full current
   files, a record at a time, laid out as a file browser. PvP, PvP Season and PvE are one
   game here, Main, since nearly all their data is the same; Arena is the other. A record
   that isn't the same in every mode is marked, shows the version of the mode picked on it,
   and lists how its versions differ; one some modes don't have says which modes have it.
   - Back, Forward and Up, the address bar (each step a click, or a path typed in after a
     click beside them or F4) and a search box for the place on show run along the top.
   - The tree on the left holds the folders and files; a file holds its records the way a
     folder holds files.
   - The list shows the place's folders and files, or a file's records (or a search's, or a
     filter's, over the folder on show), in Details or Large icons, sorted by its columns, the
     next hundred coming in as it scrolls.
   - The right pane is the preview: the record open, Friendly (names, icons, item stats, slots)
     or Raw (the JSON as the game sent it), else the place's details. A divider shares the
     room between it and the list.
   Every id in a record is a chip with its name and icon; a click opens that record.
   For Atlas supporters only (the image generator's subscription on Afdian, one key for both):
   until the browser holds an active key, the supporter card from atlas-supporter.js stands in
   place of everything. No Atlas key opens it; the admin key does, for the maintainer, kept in
   the change tracker's localStorage entry.
   Where the page is lives in the address and the browser's history, so Back and Forward
   work as a file browser's do and a record can be linked.
   Everything from the data goes in through textContent, never innerHTML.
============================================================ */

window.EFTForge.atlasData = (function () {

    const API = '/atlas/api/data';
    const LANG_STORAGE = 'eftforge_lang';
    const ADMIN_STORAGE = 'eftforge_atlas_key';   // the change tracker's, where the admin keeps the admin key
    const GAMES = ['eft', 'arena'];
    const EFT_MODES = ['pvp', 'season', 'pve'];
    const ID_RE = /^[0-9a-f]{24}$/;
    const ICON_URL = id => `https://assets.tarkov.dev/${id}-icon.webp`;
    // tarkov.dev's 512 px transparent render first, its grid image and then its icon where it has none
    const IMAGE_URLS = id => [`https://assets.tarkov.dev/${id}-512.webp`,
        `https://assets.tarkov.dev/${id}-grid-image.webp`, ICON_URL(id)];
    // a run of CJK text in a short name, which takes .sn-cjk's ring (utils.js shortNameHtml)
    const CJK_RUN = /[⺀-￿\u{10000}-\u{10FFFF}]+/gu;
    // a raw view this long is shown as plain text, colouring it would cost the page too much
    const HIGHLIGHT_LIMIT = 200000;
    // an object with more entries than this opens closed, and fills in only once opened
    const OPEN_LIMIT = 40;
    const MODE_ORDER = ['pve', 'pvp', 'season', 'arena'];
    const SORTS = ['', 'name', '-name', 'key', '-key', 'size', '-size'];
    const LAYOUT_STORAGE = 'atlas-data-layout';
    const LIST_WIDTH_STORAGE = 'atlas-data-list-width';
    // the list and the preview never get narrower than these as the divider moves
    const LIST_MIN = 280;
    const PREVIEW_MIN = 420;
    // the page's line drawings, on a 16 px grid
    /** @type {Record<string, string>} */
    const GLYPHS = {
        back: 'M10 3 5 8l5 5',
        forward: 'M6 3l5 5-5 5',
        up: 'M8 13V3M3.5 7.5 8 3l4.5 4.5',
        chevron: 'M6 4l4 4-4 4',
        folder: 'M1.75 4.25c0-.69.56-1.25 1.25-1.25h3.25l1.5 1.5H13c.69 0 1.25.56 1.25 1.25v6c0 .69-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25z',
        file: 'M4 1.75h5l3.25 3.25v8.5c0 .41-.34.75-.75.75h-7c-.41 0-.75-.34-.75-.75V2.5c0-.41.34-.75.75-.75zM9 1.75V5h3.25',
        game: 'M8 2.25c3 0 5.5.9 5.5 2v7.5c0 1.1-2.5 2-5.5 2s-5.5-.9-5.5-2v-7.5c0-1.1 2.5-2 5.5-2zM2.5 4.25c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2M2.5 8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2',
        record: 'M5.5 2.5C4 2.5 4 3.5 4 4.5v1.75C4 7.25 3.25 8 2.5 8c.75 0 1.5.75 1.5 1.75v1.75c0 1 0 2 1.5 2M10.5 2.5c1.5 0 1.5 1 1.5 2v1.75c0 1 .75 1.75 1.5 1.75-.75 0-1.5.75-1.5 1.75v1.75c0 1 0 2-1.5 2',
        search: 'M7 12a5 5 0 1 1 0-10 5 5 0 0 1 0 10zM10.75 10.75 14 14',
        details: 'M2 3.5h12M2 8h12M2 12.5h12',
        icons: 'M2.5 2.5h4.25v4.25H2.5zM9.25 2.5h4.25v4.25H9.25zM2.5 9.25h4.25v4.25H2.5zM9.25 9.25h4.25v4.25H9.25z',
        sortUp: 'M5 9.5 8 6.5l3 3',
        sortDown: 'M5 6.5 8 9.5l3-3',
        expandAll: 'M4.5 3.5 8 7l3.5-3.5M4.5 9 8 12.5 11.5 9',
        collapseAll: 'M4.5 7 8 3.5 11.5 7M4.5 12.5 8 9l3.5 3.5',
    };

    // The item properties the friendly view shows up top, in order, with their units
    /** @type {[string, string, (string | null)?][]} */
    const ITEM_STATS = [
        ['Weight', 'weight', 'kg'],
        ['Ergonomics', 'ergo'],
        ['Recoil', 'recoil', '%'],
        ['Accuracy', 'accuracy', '%'],
        ['Velocity', 'velocity', '%'],
        ['RecoilForceUp', 'recoilUp'],
        ['RecoilForceBack', 'recoilBack'],
        ['bFirerate', 'firerate', 'rpm'],
        ['Caliber', 'caliber'],
        ['ammoCaliber', 'caliber'],
        ['Damage', 'damage'],
        ['PenetrationPower', 'pen'],
        ['ArmorDamage', 'armorDamage', '%'],
        ['InitialSpeed', 'speed', 'm/s'],
        ['armorClass', 'armorClass'],
        ['MaxDurability', 'durability'],
        ['MaxHpResource', 'resource'],
        ['StackMaxSize', 'stack'],
        ['LootExperience', 'lootXp'],
        ['ExamineExperience', 'examineXp'],
        ['RepairCost', 'repairCost'],
    ];

    const STRINGS = {
        en: {
            pageTitle: 'Atlas - Database',
            returnTo: 'Return to',
            tzLabel: 'Time zone',
            tzLocal: 'Local',
            records: n => `${n.toLocaleString('en-US')} record${n === 1 ? '' : 's'}`,
            found: n => `${n.toLocaleString('en-US')} found`,
            items: n => `${n.toLocaleString('en-US')} item${n === 1 ? '' : 's'}`,
            filesCount: n => `${n.toLocaleString('en-US')} file${n === 1 ? '' : 's'}`,
            searchIn: place => `Search ${place}`,
            searchResults: q => `Search results for "${q}"`,
            selected: '1 selected',
            loading: 'Loading...',
            folders: 'Folders',
            gameVersion: 'Game version',
            expandAll: 'Expand all',
            collapseAll: 'Collapse all',
            name: 'Name',
            modesCol: 'Modes',
            recordsCol: 'Records',
            filesCol: 'Files',
            type: 'Type',
            fileType: 'File',
            folder: 'Folder',
            game: 'Game',
            viewDetails: 'Details',
            viewIcons: 'Large icons',
            addressTip: 'Click to type a path (F4)',
            notFound: 'No such file, folder or record',
            resize: 'Drag to resize',
            emptyFolder: 'This folder is empty.',
            pickPlace: 'Open a folder or file to see what it holds, or search everything in here.',
            navBack: 'Back (Alt+Left)',
            navForward: 'Forward (Alt+Right)',
            navUp: to => `Up to ${to} (Alt+Up)`,
            navTop: 'Up (Alt+Up)',
            navSearch: q => `"${q}"`,
            friendly: 'Processed',
            raw: 'Raw',
            copy: 'Copy JSON',
            copied: 'Copied',
            copyId: 'Copy id',
            updated: 'Updated',
            size: 'Size',
            file: 'File',
            key: 'Key',
            parent: 'Parent',
            description: 'Description',
            stats: 'Stats',
            slots: 'Slots',
            required: 'Required',
            conflicts: 'Conflicts with',
            allProps: 'All properties',
            loadMore: b => `Load ${b}`,
            entries: n => `${n.toLocaleString('en-US')} entries`,
            pickRecord: 'Pick a record to see it here.',
            emptyFile: 'This file has no records.',
            noMatch: 'No record matches.',
            supporter: {
                gateTitle: 'The Database is for Atlas supporters',
                supNone: 'Atlas\' upstream pulls data 24/7 on 4 separate Tarkov accounts to give you the most up-to-date and comprehensive data. To keep the whole project sustainable, please subscribe to Atlas on Afdian. One subscription covers the Database and the image generator. Thank you!',
                supNonePrice: price => `Atlas' upstream pulls data 24/7 on 4 separate Tarkov accounts to give you the most up-to-date and comprehensive data. To keep the whole project sustainable, please subscribe to Atlas on Afdian for ¥${price} a month. One subscription covers the Database and the image generator. Thank you!`,
                apiNote: 'Run a site? Your subscription includes the API, for your site\'s server.',
                apiLink: 'Database API',
            },
            rateTitle: 'Slow down',
            rateText: s => `You've used up the Database's allowance for now. Try again in ${s} s.`,
            errorTitle: 'Unavailable',
            errorText: 'The data couldn\'t be loaded. Try again in a moment.',
            notSetUp: 'The data manager has no files for this mode yet.',
            retry: 'Retry',
            modes: { pve: 'PvE', pvp: 'PvP', season: 'PvP Season 2', arena: 'Arena' },
            short: { pve: 'PvE', pvp: 'PvP', season: 'PvP S2', arena: 'Arena' },
            games: { eft: 'Main', arena: 'Arena' },
            show: 'Show',
            onlyAll: 'All',
            onlyDiffers: 'Differs',
            onlyPartial: 'Some modes',
            onlyTip: { '': 'Every record', differs: 'Records whose value isn\'t the same in every mode', partial: 'Records some modes don\'t have' },
            differs: 'Differs',
            differsTip: 'Not the same in every mode',
            differCount: n => `${n.toLocaleString('en-US')} differ`,
            partialCount: n => `${n.toLocaleString('en-US')} not in every mode`,
            version: 'Version',
            onlyIn: list => `Only in ${list}`,
            field: 'Field',
            fieldCount: n => `${n} field${n === 1 ? '' : 's'}`,
            wholeRecord: '(whole record)',
            differences: 'Differs between modes',
            missing: 'not present',
            cut: b => `${b} of JSON`,
            stat: {
                weight: 'Weight', size: 'Size', ergo: 'Ergonomics', recoil: 'Recoil', accuracy: 'Accuracy', velocity: 'Velocity',
                recoilUp: 'Vertical recoil', recoilBack: 'Horizontal recoil', firerate: 'Fire rate', caliber: 'Caliber',
                damage: 'Damage', pen: 'Penetration', armorDamage: 'Armor damage', speed: 'Muzzle velocity',
                armorClass: 'Armor class', durability: 'Durability', resource: 'Resource', stack: 'Stack size',
                lootXp: 'Loot XP', examineXp: 'Examine XP', repairCost: 'Repair cost', color: 'Background',
            },
        },
        zh: {
            pageTitle: 'Atlas - 数据库',
            returnTo: '返回',
            tzLabel: '时区',
            tzLocal: '本地',
            records: n => `${n.toLocaleString('en-US')} 条记录`,
            found: n => `找到 ${n.toLocaleString('en-US')} 条`,
            items: n => `${n.toLocaleString('en-US')} 个项目`,
            filesCount: n => `${n.toLocaleString('en-US')} 个文件`,
            searchIn: place => `在 ${place} 中搜索`,
            searchResults: q => `“${q}”的搜索结果`,
            selected: '已选择 1 项',
            loading: '加载中……',
            folders: '文件夹',
            gameVersion: '游戏版本',
            expandAll: '全部展开',
            collapseAll: '全部折叠',
            name: '名称',
            modesCol: '模式',
            recordsCol: '记录',
            filesCol: '文件',
            type: '类型',
            fileType: '文件',
            folder: '文件夹',
            game: '游戏',
            viewDetails: '详细信息',
            viewIcons: '大图标',
            addressTip: '点击输入路径（F4）',
            notFound: '没有这个文件、文件夹或记录',
            resize: '拖动调整大小',
            emptyFolder: '此文件夹为空。',
            pickPlace: '打开文件夹或文件查看其内容，或在此搜索全部内容。',
            navBack: '后退（Alt+←）',
            navForward: '前进（Alt+→）',
            navUp: to => `向上到 ${to}（Alt+↑）`,
            navTop: '向上（Alt+↑）',
            navSearch: q => `“${q}”`,
            friendly: '已处理',
            raw: '原始',
            copy: '复制 JSON',
            copied: '已复制',
            copyId: '复制 ID',
            updated: '更新于',
            size: '大小',
            file: '文件',
            key: '键',
            parent: '上级',
            description: '描述',
            stats: '属性',
            slots: '槽位',
            required: '必需',
            conflicts: '冲突物品',
            allProps: '全部属性',
            loadMore: b => `加载 ${b}`,
            entries: n => `${n.toLocaleString('en-US')} 项`,
            pickRecord: '选择一条记录在此查看。',
            emptyFile: '此文件没有记录。',
            noMatch: '没有匹配的记录。',
            supporter: {
                gateTitle: '数据库为 Atlas 支持者功能',
                supNone: 'Atlas 的上游数据服务使用 4 个独立的塔科夫账号全天候不间断拉取数据，为您提供最新、最全面的数据。为了让整个项目能够持续运营，请在爱发电订阅支持 Atlas。一份订阅同时包含数据库和图像生成器。感谢支持！',
                supNonePrice: price => `Atlas 的上游数据服务使用 4 个独立的塔科夫账号全天候不间断拉取数据，为您提供最新、最全面的数据。为了让整个项目能够持续运营，请在爱发电订阅支持 Atlas，每月 ¥${price}。一份订阅同时包含数据库和图像生成器。感谢支持！`,
                apiNote: '运营网站？订阅包含 API，可供你网站的服务器调用。',
                apiLink: '数据库 API',
            },
            rateTitle: '请求过于频繁',
            rateText: s => `数据库的使用额度暂时已用完，请 ${s} 秒后再试。`,
            errorTitle: '不可用',
            errorText: '数据加载失败，请稍后再试。',
            notSetUp: '数据管理器暂无此模式的文件。',
            retry: '重试',
            modes: { pve: 'PvE', pvp: 'PvP', season: 'PvP 第二赛季', arena: '竞技场' },
            short: { pve: 'PvE', pvp: 'PvP', season: 'PvP S2', arena: '竞技场' },
            games: { eft: '本体', arena: '竞技场' },
            show: '显示',
            onlyAll: '全部',
            onlyDiffers: '有差异',
            onlyPartial: '部分模式',
            onlyTip: { '': '所有记录', differs: '各模式中数值不同的记录', partial: '部分模式中没有的记录' },
            differs: '有差异',
            differsTip: '各模式中不完全相同',
            differCount: n => `${n.toLocaleString('en-US')} 条有差异`,
            partialCount: n => `${n.toLocaleString('en-US')} 条不在所有模式中`,
            version: '版本',
            onlyIn: list => `仅存在于 ${list}`,
            field: '字段',
            fieldCount: n => `${n} 个字段`,
            wholeRecord: '（整条记录）',
            differences: '各模式差异',
            missing: '不存在',
            cut: b => `JSON 共 ${b}`,
            stat: {
                weight: '重量', size: '尺寸', ergo: '人机工效', recoil: '后坐力', accuracy: '精度', velocity: '初速',
                recoilUp: '垂直后坐力', recoilBack: '水平后坐力', firerate: '射速', caliber: '口径',
                damage: '伤害', pen: '穿透力', armorDamage: '护甲伤害', speed: '枪口初速',
                armorClass: '防护等级', durability: '耐久', resource: '资源', stack: '堆叠上限',
                lootXp: '拾取经验', examineXp: '检视经验', repairCost: '维修费用', color: '背景色',
            },
        },
    };

    /* ===========================
       PURE HELPERS
    =========================== */

    function formatBytes(n) {
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
        return `${(n / 1024 / 1024).toFixed(1)} MB`;
    }

    function formatNumber(v) {
        if (!Number.isFinite(v)) return String(v);
        if (Number.isInteger(v)) return v.toLocaleString('en-US');
        return v.toLocaleString('en-US', { maximumFractionDigits: 4 });
    }

    // A file's path as the sidebar shows it: its own name big, the folder it's in small
    function splitFile(file) {
        const cut = file.lastIndexOf('/');
        return cut < 0 ? { dir: '', name: file } : { dir: file.slice(0, cut + 1), name: file.slice(cut + 1) };
    }

    // The JSON as tokens for colouring: [text, kind] with kind key, string, number, literal or punct
    function tokens(text) {
        const out = [];
        const re = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])|(\s+)/g;
        let m;
        let last = 0;
        while ((m = re.exec(text))) {
            if (m.index > last) out.push([text.slice(last, m.index), 'punct']);
            if (m[1]) {
                out.push([m[1], m[2] ? 'key' : 'string']);
                if (m[2]) out.push([m[2], 'punct']);
            } else if (m[3]) out.push([m[3], 'number']);
            else if (m[4]) out.push([m[4], 'literal']);
            else out.push([m[0], 'punct']);
            last = re.lastIndex;
        }
        if (last < text.length) out.push([text.slice(last), 'punct']);
        return out;
    }

    function readQuery(search) {
        const q = new URLSearchParams(search);
        const game = q.get('game') || '';
        const ver = q.get('ver') || '';
        const sort = q.get('sort') || '';
        return {
            game: GAMES.includes(game) ? game : '',
            ver: EFT_MODES.includes(ver) ? ver : '',
            dir: q.get('dir') || '',
            file: q.get('file') || '',
            key: q.get('key'),
            openFile: q.get('in') || q.get('file') || '',
            q: q.get('q') || '',
            only: ['differs', 'partial'].includes(q.get('only') || '') ? q.get('only') : '',
            sort: SORTS.includes(sort) ? sort : '',
            view: q.get('view') === 'raw' ? 'raw' : 'friendly',
        };
    }

    function writeQuery(state) {
        const q = new URLSearchParams();
        if (state.game === 'arena') q.set('game', 'arena');
        if (state.ver) q.set('ver', state.ver);
        if (state.dir && !state.file) q.set('dir', state.dir);
        if (state.file) q.set('file', state.file);
        if (state.key !== null && state.key !== undefined) {
            q.set('key', state.key);
            // a record a folder's search found is in a file of its own
            if (state.openFile && state.openFile !== state.file) q.set('in', state.openFile);
        }
        if (state.q) q.set('q', state.q);
        if (state.only) q.set('only', state.only);
        if (state.sort) q.set('sort', state.sort);
        if (state.view === 'raw') q.set('view', 'raw');
        const text = q.toString();
        return text ? `?${text}` : '';
    }

    // The folder a path is in ('' the top)
    function parentOf(path) {
        const cut = path.lastIndexOf('/');
        return cut < 0 ? '' : path.slice(0, cut);
    }

    /* ===========================
       STATE
    =========================== */

    let _lang = 'en';
    let _game = 'eft';
    // the EFT mode whose version of a record is on show where the modes differ ('' the first one)
    let _ver = '';
    let _view = 'friendly';
    // where the page is, as a file browser is somewhere: a folder (_dir, '' the top) or a file,
    // which lists its records the way a folder lists what's in it
    let _dir = '';
    let _file = '';
    /** @type {string | null} */
    let _key = null;
    let _openFile = '';   // the file of the open record, which differs from _file in a folder's search
    let _q = '';
    let _only = '';
    let _sort = '';
    // Details (rows with columns) or Large icons (tiles)
    let _layout = 'details';
    /** @type {string[]} */
    let _gameModes = [];
    /** @type {any[] | null} */
    let _files = null;
    /** @type {any} */
    let _list = null;
    let _loadingMore = false;
    /** @type {any} */
    let _record = null;
    let _locked = false;
    /** @type {any} */
    let _supporter = null;   // the supporter card (atlas-supporter.js)
    let _filesToken = 0;
    /** @type {Record<string, any>} */
    let _fileNames = {};
    // each mode's game version, from the server
    /** @type {Record<string, string>} */
    let _versions = {};
    let _listToken = 0;
    let _recordToken = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let _searchTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let _previewTimer = null;
    // the folders open in the tree, besides the ones the page is in
    /** @type {Set<string>} */
    const _expanded = new Set();
    let _editingAddress = false;
    // the open record's differences between modes, by path, and every path above one
    /** @type {Map<string, any>} */
    let _diffAt = new Map();
    /** @type {Set<string>} */
    let _diffUnder = new Set();
    // Back and Forward are the browser's own history: each place the page goes is an entry
    // (numbered, so the buttons know how far they can go), and the browser's buttons, a mouse's
    // and Alt+Left / Alt+Right walk it as ours do
    const NAV_STATE = 'atlasData';
    const NAV_MAX_STORAGE = 'atlas-data-nav-max';
    let _navAt = 0;
    let _navMax = 0;
    let _restoring = false;

    function t(key, ...args) {
        const s = (STRINGS[_lang] || STRINGS.en)[key];
        return typeof s === 'function' ? s(...args) : s;
    }

    function shortMode(mode) { return /** @type {Record<string, string>} */ (t('short'))[mode] || mode; }

    // The modes a file was fetched in: a record is only missing from one of those, since a file
    // fetched in one mode alone (the bots' generation data) says nothing about the others
    function fileModes(file) {
        const f = _files && _files.find(x => x.file === file);
        return (f && f.modes && f.modes.length) ? f.modes : _gameModes;
    }

    // The modes as the page shows them, PvE first; the server's order (PvP leading, since it has
    // the most records) only decides the records' order and names
    function byMode(a, b) { return MODE_ORDER.indexOf(a) - MODE_ORDER.indexOf(b); }

    function sortModes(modes) { return [...modes].sort(byMode); }

    function modeList(modes) { return sortModes(modes).map(shortMode).join(' · '); }

    // A record's versions in that order, each with its index in the record (which one is shown)
    function orderedVariants(r) {
        return r.variants.map((v, i) => ({ v, i }))
            .sort((a, b) => byMode(sortModes(a.v.modes)[0], sortModes(b.v.modes)[0]));
    }

    function readStorage(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }

    function writeSession(key, value) {
        try { sessionStorage.setItem(key, value); } catch { /* private mode: Forward just forgets on reload */ }
    }

    function readSession(key) {
        try { return sessionStorage.getItem(key); } catch { return null; }
    }

    function writeStorage(key, value) {
        try { localStorage.setItem(key, value); } catch { /* private mode: the choice just won't persist */ }
    }

    function $(id) { return /** @type {HTMLElement} */ (document.getElementById(id)); }

    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    }

    function button(cls, text, onClick) {
        const btn = /** @type {HTMLButtonElement} */ (el('button', cls, text));
        btn.type = 'button';
        btn.addEventListener('click', onClick);
        return btn;
    }

    // A line drawing from the GLYPHS set, sized and coloured by its class
    function glyph(name, cls) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('class', `atlas-data-glyph ${cls || ''} atlas-data-glyph-${name}`);
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', GLYPHS[name]);
        svg.appendChild(path);
        return svg;
    }

    function nameOf(entry) {
        if (!entry) return '';
        return (_lang === 'zh' ? entry.ch || entry.name_ch : '') || entry.en || entry.name || '';
    }

    function when(seconds) {
        return new Intl.DateTimeFormat(_lang === 'zh' ? 'zh-CN' : 'en-US', {
            ...EFTForge.utils.atlasZoneOptions(), year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        }).format(new Date(seconds * 1000));
    }

    /* ===========================
       WHERE THE PAGE IS
    =========================== */

    // The folder on show: a file's own folder while the file is open
    function currentDir() { return _file ? parentOf(_file) : _dir; }

    // Records listed (a file, or a search or filter run over a folder), or the folder's contents
    function listingRecords() { return !!_file || !!_q || !!_only; }

    function isFolder(path) {
        return path === '' || !!(_files && _files.some(f => f.file.startsWith(`${path}/`)));
    }

    function isFile(path) { return !!(_files && _files.some(f => f.file === path)); }

    // One part of a path as people read it: an id by the name it has
    function partLabel(part) { return (ID_RE.test(part) && nameOf(_fileNames[part])) || part; }

    function fileLabel(file) { return file.split('/').map(partLabel).join('/'); }

    function gameLabel() { return /** @type {Record<string, string>} */ (t('games'))[_game]; }

    // What's in a folder: its folders (with their totals) and its files, as a file browser lists them
    function children(dir) {
        const prefix = dir ? `${dir}/` : '';
        /** @type {Map<string, any>} */
        const folders = new Map();
        const files = [];
        for (const f of _files || []) {
            if (!f.file.startsWith(prefix)) continue;
            const rest = f.file.slice(prefix.length);
            const cut = rest.indexOf('/');
            if (cut < 0) { files.push(f); continue; }
            const path = prefix + rest.slice(0, cut);
            const folder = folders.get(path) || { path, files: 0, records: 0, size: 0, differing: 0, partial: 0, updated: 0, items: new Set() };
            folder.files++;
            folder.records += f.records;
            folder.size += f.size;
            folder.differing += f.differing;
            folder.partial += f.partial;
            folder.updated = Math.max(folder.updated, f.updated);
            folder.items.add(rest.slice(cut + 1).split('/')[0]);
            folders.set(path, folder);
        }
        return { folders: [...folders.values()], files };
    }

    // A folder's totals, the top's included
    function folderTotals(dir) {
        const prefix = dir ? `${dir}/` : '';
        const inside = (_files || []).filter(f => f.file.startsWith(prefix));
        const { folders, files } = children(dir);
        return {
            items: folders.length + files.length,
            files: inside.length,
            records: inside.reduce((n, f) => n + f.records, 0),
            size: inside.reduce((n, f) => n + f.size, 0),
            differing: inside.reduce((n, f) => n + f.differing, 0),
            partial: inside.reduce((n, f) => n + f.partial, 0),
            updated: inside.reduce((n, f) => Math.max(n, f.updated), 0),
        };
    }

    // The tree keeps open every folder the page is in
    function expandTo(path) {
        let dir = path;
        while (dir) {
            _expanded.add(dir);
            dir = parentOf(dir);
        }
    }

    /* ===========================
       HISTORY
    =========================== */

    // Where the page is, as Back and Forward know it: the sort, version and view aren't places
    function here() {
        return { game: _game, dir: _dir, file: _file, key: _key, openFile: _openFile, q: _q, only: _only };
    }

    function samePlace(a, b) {
        return !!a && !!b && ['game', 'dir', 'file', 'key', 'openFile', 'q', 'only'].every(k => a[k] === b[k]);
    }

    // The address and history entry for where the page is now: a new place is a new entry, unless
    // it only narrows the search on show (typing shouldn't leave an entry per pause)
    function syncAddress({ replace = false } = {}) {
        const next = writeQuery({
            game: _game, ver: _ver, dir: _dir, file: _file, key: _key, openFile: _openFile, q: _q, only: _only, sort: _sort, view: _view,
        });
        const at = here();
        const was = history.state && history.state[NAV_STATE];
        const refining = was && was.at && was.at.q && at.q && samePlace({ ...was.at, q: at.q }, at);
        const push = !replace && was && !samePlace(was.at, at) && !refining;
        if (push) {
            _navAt = was.n + 1;
            _navMax = _navAt;
            writeSession(NAV_MAX_STORAGE, String(_navMax));
        }
        const state = { ...(push ? {} : history.state || {}), [NAV_STATE]: { n: _navAt, at } };
        const url = `${location.pathname}${next}`;
        try {
            if (push) history.pushState(state, '', url);
            else history.replaceState(state, '', url);
        } catch { /* no history: the page still works, Back and Forward just don't */ }
        renderNav();
    }

    // Back or Forward landed on one of our entries: go where it was
    function onPopState() {
        const entry = history.state && history.state[NAV_STATE];
        if (!entry || !entry.at) return;
        _navAt = entry.n;
        const at = entry.at;
        if (samePlace(at, here())) { renderNav(); return; }
        const gameChanged = at.game !== _game;
        const listChanged = at.dir !== _dir || at.file !== _file || at.q !== _q || at.only !== _only;
        const recordChanged = at.key !== _key || at.openFile !== _openFile;
        _game = at.game;
        _dir = at.dir || '';
        _file = at.file;
        _q = at.q;
        _only = at.only;
        _key = at.key;
        _openFile = at.openFile;
        _editingAddress = false;
        /** @type {HTMLInputElement} */ ($('atlas-data-search')).value = _q;
        expandTo(currentDir());
        renderNav();
        if (gameChanged) {
            _ver = '';
            // the header's switch shows the game the entry was in, without starting over
            _restoring = true;
            EFTForge.atlasMode.select(_game === 'arena' ? 'arena' : 'main');
            _restoring = false;
            loadFiles();
            return;
        }
        if (listChanged) {
            renderPlace();
            loadList();
        }
        if (recordChanged) {
            if (_key === null) closeRecord({ sync: false });
            else openRecord(_openFile || _file, _key);
        } else if (listChanged) renderRecord();
    }

    // Up: from a record to the list it's in, from a search to the place without it, from a file
    // to its folder, from a folder to the one it's in
    function upTarget() {
        if (_key !== null) return { label: _q ? t('navSearch', _q) : placeLabel() };
        if (_q) return { label: placeLabel() };
        if (_file || _dir) {
            const up = parentOf(_file || _dir);
            return { label: up ? partLabel(up.split('/').pop() || '') : gameLabel() };
        }
        return null;
    }

    // The place on show by name: the file, the folder, or the game at the top
    function placeLabel() {
        const path = _file || _dir;
        return path ? partLabel(path.split('/').pop() || '') : gameLabel();
    }

    function goUp() {
        if (_key !== null) { closeRecord(); return; }
        if (_q) {
            _q = '';
            /** @type {HTMLInputElement} */ ($('atlas-data-search')).value = '';
            syncAddress();
            renderPlace();
            loadList();
            renderRecord();
            return;
        }
        if (_file) { goTo(parentOf(_file)); return; }
        if (_dir) goTo(parentOf(_dir));
    }

    function closeRecord({ sync = true } = {}) {
        _recordToken++;
        _key = null;
        _record = null;
        if (sync) syncAddress();
        markActive();
        renderRecord();
        renderStatus();
    }

    function buildNav() {
        const box = $('atlas-data-nav');
        const make = (id, name, onClick) => {
            const btn = button('atlas-data-nav-btn', null, onClick);
            btn.id = id;
            btn.appendChild(glyph(name));
            return btn;
        };
        box.replaceChildren(
            make('atlas-data-nav-back', 'back', () => { if (_navAt > 0) history.back(); }),
            make('atlas-data-nav-forward', 'forward', () => { if (_navAt < _navMax) history.forward(); }),
            make('atlas-data-nav-up', 'up', goUp),
        );
        renderNav();
    }

    function renderNav() {
        const back = /** @type {HTMLButtonElement | null} */ (document.getElementById('atlas-data-nav-back'));
        if (!back) return;
        const forward = /** @type {HTMLButtonElement} */ ($('atlas-data-nav-forward'));
        const up = /** @type {HTMLButtonElement} */ ($('atlas-data-nav-up'));
        const locked = _locked || !_files;
        back.disabled = locked || _navAt <= 0;
        forward.disabled = locked || _navAt >= _navMax;
        const target = locked ? null : upTarget();
        up.disabled = !target;
        back.title = t('navBack');
        forward.title = t('navForward');
        up.title = target ? t('navUp', target.label) : t('navTop');
        for (const btn of [back, forward, up]) btn.setAttribute('aria-label', btn.title);
    }

    /* ===========================
       REQUESTS
    =========================== */

    // The supporter's key; the admin key only where the browser has no supporter key, since
    // the server reads a supporter key first
    function headers() {
        /** @type {Record<string, string>} */
        const out = { 'Content-Type': 'application/json' };
        const supporter = _supporter ? _supporter.key() : EFTForge.atlasSupporter.storedKey();
        const admin = readStorage(ADMIN_STORAGE);
        if (supporter) out['X-Supporter-Key'] = supporter;
        else if (admin && !admin.startsWith('atl_')) out['X-Admin-Key'] = admin;
        return out;
    }

    class ApiError extends Error {
        constructor(status, code = null, retry = 0) {
            super(`HTTP ${status}`);
            this.status = status;
            this.code = code;
            this.retry = retry;
        }
    }

    async function api(path, options = {}) {
        const res = await fetch(`${EFTForge.config?.API_BASE || ''}${API}/${_game}${path}`,
            { cache: 'no-store', ...options, headers: headers() });
        if (!res.ok) {
            let detail = null;
            try { detail = (await res.json()).detail; } catch { /* not JSON */ }
            const code = detail && typeof detail === 'object' ? detail.error : null;
            const retry = Number(res.headers.get('Retry-After')) || (detail && detail.retryAfter) || 30;
            throw new ApiError(res.status, code, retry);
        }
        return res.json();
    }

    // A refused key locks the page behind the supporter card; used up allowance says how long
    // to wait, in the preview
    function failed(err) {
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 401 || status === 403) {
            _locked = true;
            if (_supporter && (err.code === 'supporter_key' || err.code === 'expired')) _supporter.refresh();
            renderAll();
            return true;
        }
        if (status === 429) {
            showState($('atlas-data-record'), t('rateTitle'), t('rateText', err.retry), { error: true, retry: true });
            return true;
        }
        return false;
    }

    async function loadFiles() {
        const token = ++_filesToken;
        // a game's files replace the last one's at once: nothing stale stays up while they load
        _files = null;
        _list = null;
        _record = null;
        _listToken++;
        _recordToken++;
        _locked = false;
        _editingAddress = false;
        for (const id of ['atlas-data-tree', 'atlas-data-list', 'atlas-data-record', 'atlas-data-address', 'atlas-data-columns']) {
            $(id).replaceChildren();
        }
        $('atlas-data-count').textContent = '';
        $('atlas-data-selected').textContent = '';
        $('atlas-data-filter').hidden = true;
        $('atlas-data-panes').classList.remove('is-locked', 'has-record');
        renderNav();
        const loading = EFTForge.utils.startPanelLoading(document.querySelector('.atlas-data-explorer'));
        try {
            const data = await api('/files');
            if (token !== _filesToken) return;
            _files = data.files;
            _fileNames = data.names || {};
            _versions = data.versions || {};
            _gameModes = data.modes || [];
            if (_gameModes.length < 2) _only = '';
            // a place this game hasn't got opens its top
            if (_file && !isFile(_file)) _file = '';
            if (_file) _dir = parentOf(_file);
            if (!isFolder(_dir)) _dir = '';
            expandTo(currentDir());
            syncAddress({ replace: true });
            EFTForge.utils.stopPanelLoading(loading);
            renderPlace();
            await loadList();
            if (token !== _filesToken) return;
            if (_key !== null) openRecord(_openFile || _file, _key);
            else renderRecord();
        } catch (err) {
            if (token !== _filesToken) return;
            if (failed(err)) return;
            _files = [];
            const status = err instanceof ApiError ? err.status : 0;
            showState($('atlas-data-record'), t('errorTitle'), status === 503 ? t('notSetUp') : t('errorText'), { error: true, retry: true });
            renderPlace();
        } finally {
            EFTForge.utils.stopPanelLoading(loading);
        }
    }

    function recordsQuery(page) {
        return new URLSearchParams({
            file: _file, dir: _file ? '' : _dir, q: _q, only: _only, sort: _sort,
            lang: _lang === 'zh' ? 'ch' : 'en', page: String(page),
        });
    }

    // The records on show, from the first page: a folder's own contents need no request
    async function loadList() {
        const token = ++_listToken;
        _loadingMore = false;
        const list = $('atlas-data-list');
        list.scrollTop = 0;
        if (!listingRecords()) {
            _list = null;
            renderList();
            return;
        }
        _list = null;
        renderList();
        const stop = EFTForge.utils.startPanelLoading(list, 150);
        try {
            const data = await api(`/records?${recordsQuery(1)}`);
            if (token !== _listToken) return;
            _list = data;
        } catch (err) {
            if (token !== _listToken) return;
            if (failed(err)) return;
            _list = { rows: [], total: 0, page: 1, pages: 1, error: true };
        } finally {
            EFTForge.utils.stopPanelLoading(stop);
        }
        renderList();
    }

    // The next page, added to the end as the list scrolls down to it
    async function loadMore() {
        if (!_list || _loadingMore || _list.page >= _list.pages) return;
        const token = _listToken;
        _loadingMore = true;
        renderStatus();
        try {
            const data = await api(`/records?${recordsQuery(_list.page + 1)}`);
            if (token !== _listToken) return;
            _list = { ...data, rows: [..._list.rows, ...data.rows] };
            appendRows(data.rows);
        } catch (err) {
            if (token === _listToken) failed(err);
        } finally {
            if (token === _listToken) {
                _loadingMore = false;
                renderStatus();
            }
        }
    }

    async function openRecord(file, key, { scroll = false } = {}) {
        const token = ++_recordToken;
        _openFile = file;
        _key = key;
        syncAddress();
        markActive();
        renderAddress();
        if (scroll) document.querySelector('.atlas-data-row.active')?.scrollIntoView({ block: 'nearest' });
        const target = $('atlas-data-record');
        $('atlas-data-panes').classList.add('has-record');
        const stop = EFTForge.utils.startPanelLoading(target, 150);
        try {
            const q = new URLSearchParams({ file, key, mode: _ver });
            const data = await api(`/record?${q}`);
            if (token !== _recordToken) return;
            _record = data;
            indexDiffs(data.diffs || []);
            renderRecord();
            renderAddress();
            renderStatus();
            target.scrollTop = 0;
        } catch (err) {
            if (token !== _recordToken) return;
            if (failed(err)) return;
            showState(target, t('errorTitle'), t('errorText'), { error: true });
        } finally {
            EFTForge.utils.stopPanelLoading(stop);
        }
    }

    // An id chip clicked: the record it is, found by the server where the chip didn't know
    async function openId(id, file) {
        if (file) { openRecord(file, id); return; }
        try {
            const data = await api('/lookup', { method: 'POST', body: JSON.stringify({ ids: [id] }) });
            const hit = (data.found[id] || [])[0];
            if (hit) openRecord(hit.file, hit.key);
        } catch (err) { failed(err); }
    }

    // One part of a record too big to send whole, in place of its placeholder
    async function loadPart(path) {
        const q = new URLSearchParams({ file: _record.file, key: _record.key, mode: _ver, path: path.join('/') });
        const data = await api(`/record?${q}`);
        Object.assign(_record.names, data.names || {});
        _record.labels = { ...(_record.labels || {}), ...(data.labels || {}) };
        return data.value;
    }

    /* ===========================
       GOING PLACES
    =========================== */

    // A folder opened from the tree, the address bar or the list: the search, and the record
    // that was open, stay behind (Back brings them again)
    function goTo(path) {
        if (!_file && path === _dir && !_q && _key === null) return;
        _file = '';
        _dir = path;
        _q = '';
        /** @type {HTMLInputElement} */ ($('atlas-data-search')).value = '';
        _key = null;
        _record = null;
        _recordToken++;
        expandTo(currentDir());
        syncAddress();
        renderPlace();
        loadList();
        renderRecord();
    }

    function openFile(file) {
        if (file === _file && !_q && _key === null) return;
        _file = file;
        _dir = parentOf(file);
        _q = '';
        /** @type {HTMLInputElement} */ ($('atlas-data-search')).value = '';
        _key = null;
        _record = null;
        _recordToken++;
        expandTo(_dir);
        syncAddress();
        renderPlace();
        loadList();
        renderRecord();
    }

    // A path typed into the address bar: a file, a folder, or a file's path and a record's key
    function goToTyped(text) {
        const path = text.trim().replace(/^\/+|\/+$/g, '');
        if (isFile(path)) { openFile(path); return true; }
        if (isFolder(path)) { goTo(path); return true; }
        const file = (_files || []).map(f => f.file).filter(f => path.startsWith(`${f}/`))
            .sort((a, b) => b.length - a.length)[0];
        if (file) {
            openFile(file);
            openRecord(file, path.slice(file.length + 1));
            return true;
        }
        return false;
    }

    /* ===========================
       STATIC TEXT
    =========================== */

    function applyStaticText() {
        document.documentElement.lang = _lang === 'zh' ? 'zh-CN' : 'en';
        document.title = t('pageTitle');
        $('atlas-tz-switch').setAttribute('aria-label', t('tzLabel'));
        document.querySelectorAll('[data-atlas-text]').forEach(node => {
            node.textContent = t(/** @type {HTMLElement} */ (node).dataset.atlasText);
        });
        $('atlas-data-split').title = t('resize');
        $('atlas-data-tree').setAttribute('aria-label', t('folders'));
        const langSelect = /** @type {HTMLSelectElement} */ ($('lang-select'));
        if (langSelect.value !== _lang) {
            langSelect.value = _lang;
            langSelect.dispatchEvent(new Event('input'));
        }
        syncToggles();
    }

    function syncToggles() {
        const local = EFTForge.utils.atlasLocalTime();
        document.querySelectorAll('[data-atlas-tz]').forEach(b =>
            b.classList.toggle('active', (/** @type {HTMLElement} */ (b).dataset.atlasTz === 'local') === local));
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
            row.appendChild(button('modal-btn primary', t('retry'), () => loadFiles()));
            body.appendChild(row);
        }
        card.appendChild(body);
        target.replaceChildren(card);
    }

    // The supporter card, in place of everything, while the browser holds no key the data
    // manager takes; the card itself is made once and kept, so a claim being paid keeps going
    function showGate() {
        const target = $('atlas-data-record');
        const gate = el('div', 'atlas-ig-gate atlas-data-gate');
        if (_supporter) gate.appendChild(_supporter.node);
        target.replaceChildren(gate);
        $('atlas-data-panes').classList.add('is-locked');
        for (const id of ['atlas-data-tree', 'atlas-data-list', 'atlas-data-address', 'atlas-data-columns']) $(id).replaceChildren();
        $('atlas-data-count').textContent = '';
        $('atlas-data-selected').textContent = '';
        $('atlas-data-filter').hidden = true;
    }

    // What's known of the supporter changed: a key that just came good opens the page
    function supporterChanged() {
        if (_locked && _supporter && _supporter.active()) loadFiles();
    }

    function renderAll() {
        renderNav();
        if (_locked) { showGate(); return; }
        $('atlas-data-panes').classList.remove('is-locked');
        renderPlace();
        renderList();
        renderRecord();
    }

    // Everything that shows where the page is: the tree, the address bar, the search box's hint,
    // the filter and the status bar
    function renderPlace() {
        if (_locked) return;
        renderTree();
        renderAddress();
        renderFilter();
        renderViews();
        renderStatus();
        renderNav();
    }

    /* ===========================
       FOLDER TREE
    =========================== */

    function renderTree() {
        const box = $('atlas-data-tree');
        if (!_files) { box.replaceChildren(); return; }
        const root = treeNode('', gameLabel(), 'game', 0);
        box.replaceChildren(treeHead(), root, ...treeLevel('', 1));
        box.querySelector('.atlas-data-tree-row.active')?.scrollIntoView({ block: 'nearest' });
    }

    // The tree's own bar: its name, and every folder opened or closed at once
    function treeHead() {
        const head = el('div', 'atlas-data-tree-head');
        head.appendChild(el('span', 'atlas-data-tree-title', t('folders')));
        const make = (name, label, onClick) => {
            const btn = button('atlas-data-view-btn', null, onClick);
            btn.appendChild(glyph(name));
            btn.title = label;
            btn.setAttribute('aria-label', label);
            return btn;
        };
        head.appendChild(make('expandAll', t('expandAll'), () => {
            for (const f of _files || []) expandTo(parentOf(f.file));
            renderTree();
        }));
        head.appendChild(make('collapseAll', t('collapseAll'), () => {
            _expanded.clear();
            renderTree();
        }));
        return head;
    }

    function treeLevel(dir, depth) {
        const { folders, files } = children(dir);
        const out = [];
        folders.sort((a, b) => a.path.localeCompare(b.path));
        for (const folder of folders) {
            out.push(treeNode(folder.path, partLabel(folder.path.split('/').pop() || ''), 'folder', depth));
            if (_expanded.has(folder.path)) out.push(...treeLevel(folder.path, depth + 1));
        }
        for (const f of files) out.push(treeNode(f.file, partLabel(f.file.split('/').pop() || ''), 'file', depth));
        return out;
    }

    function treeNode(path, label, kind, depth) {
        const row = el('div', 'atlas-data-tree-row');
        row.style.setProperty('--depth', String(depth));
        const active = kind === 'file' ? path === _file : !_file && path === _dir;
        if (active) row.classList.add('active');
        if (kind === 'folder') {
            const open = _expanded.has(path);
            const twist = button(`atlas-data-twist${open ? ' open' : ''}`, null, () => {
                if (_expanded.has(path)) _expanded.delete(path); else _expanded.add(path);
                renderTree();
            });
            twist.appendChild(glyph('chevron'));
            twist.setAttribute('aria-label', label);
            twist.setAttribute('aria-expanded', String(open));
            row.appendChild(twist);
        } else {
            row.appendChild(el('span', 'atlas-data-twist-space'));
        }
        const go = button('atlas-data-tree-label', null, () => {
            if (kind === 'file') openFile(path);
            else {
                // a folder opened from the tree also opens in it, as a file browser's does
                _expanded.add(path);
                goTo(path);
            }
        });
        go.appendChild(glyph(kind === 'game' ? 'game' : kind));
        go.appendChild(el('span', 'atlas-data-tree-name', label));
        go.title = path || gameLabel();
        row.appendChild(go);
        return row;
    }

    /* ===========================
       ADDRESS BAR
    =========================== */

    // The path as steps, each one a click away; a click on the bar beside them types a path
    function renderAddress() {
        const box = $('atlas-data-address');
        const search = /** @type {HTMLInputElement} */ ($('atlas-data-search'));
        search.placeholder = t('searchIn', placeLabel());
        if (!_files) { box.replaceChildren(); return; }
        if (_editingAddress) return;
        const crumbs = el('div', 'atlas-data-crumbs');
        const crumb = (label, onClick, kind, last) => {
            const btn = button(`atlas-data-crumb${last ? ' current' : ''}`, null, onClick);
            if (kind) btn.appendChild(glyph(kind));
            btn.appendChild(el('span', null, label));
            crumbs.appendChild(btn);
            if (!last) crumbs.appendChild(glyph('chevron', 'atlas-data-crumb-sep'));
        };
        const path = _file || _dir;
        const parts = path ? path.split('/') : [];
        const record = _key !== null;
        crumb(gameLabel(), () => goTo(''), 'game', !parts.length && !record && !_q);
        parts.forEach((part, i) => {
            const at = parts.slice(0, i + 1).join('/');
            const last = i === parts.length - 1 && !record && !_q;
            crumb(partLabel(part), () => (at === _file ? openFile(at) : goTo(at)), null, last);
        });
        if (_q) crumb(t('searchResults', _q), () => { if (_key !== null) closeRecord(); }, 'search', !record);
        if (record) {
            const name = _record && _record.key === _key ? nameOf(_record) : '';
            crumb(name && name !== _key ? name : _key || '', () => {}, 'record', true);
        }
        const edit = el('div', 'atlas-data-address-edit');
        edit.title = t('addressTip');
        edit.addEventListener('click', startTyping);
        box.replaceChildren(crumbs, edit);
        // the last step shows; the ones before it scroll away to the left
        crumbs.scrollLeft = crumbs.scrollWidth;
    }

    function startTyping() {
        if (!_files || _locked) return;
        _editingAddress = true;
        const box = $('atlas-data-address');
        const input = /** @type {HTMLInputElement} */ (el('input', 'atlas-data-address-input'));
        input.type = 'text';
        input.spellcheck = false;
        input.autocomplete = 'off';
        input.value = (_file || _dir) + (_key !== null && _openFile === _file && _file ? `/${_key}` : '');
        input.setAttribute('aria-label', t('addressTip'));
        const done = () => {
            if (!_editingAddress) return;
            _editingAddress = false;
            box.classList.remove('wrong');
            renderAddress();
        };
        input.addEventListener('keydown', e => {
            if (e.key === 'Escape') { e.preventDefault(); done(); return; }
            if (e.key !== 'Enter') return;
            e.preventDefault();
            _editingAddress = false;
            if (goToTyped(input.value)) {
                box.classList.remove('wrong');
                renderAddress();
            } else {
                _editingAddress = true;
                box.classList.add('wrong');
                input.title = t('notFound');
            }
        });
        input.addEventListener('blur', done);
        box.replaceChildren(input);
        input.focus();
        input.select();
    }

    /* ===========================
       COMMANDS AND STATUS
    =========================== */

    // All, Differs or Some modes: only for EFT, whose modes can differ
    function renderFilter() {
        const box = $('atlas-data-filter');
        box.hidden = _locked || _gameModes.length < 2;
        if (box.hidden) return;
        const tips = /** @type {Record<string, string>} */ (t('onlyTip'));
        const wrap = el('span', 'atlas-control');
        wrap.appendChild(el('span', 'stat-label', t('show')));
        const group = el('span', 'optimizer-segmented');
        for (const [value, label] of [['', t('onlyAll')], ['differs', t('onlyDiffers')], ['partial', t('onlyPartial')]]) {
            const btn = button(`optimizer-segmented-btn${value === _only ? ' active' : ''}`, label, () => setOnly(value));
            btn.title = tips[value];
            group.appendChild(btn);
        }
        wrap.appendChild(group);
        box.replaceChildren(wrap);
    }

    function setOnly(value) {
        if (value === _only) return;
        _only = value;
        syncAddress();
        renderPlace();
        loadList();
        if (_key === null) renderRecord();
    }

    // Details or Large icons, at the status bar's end as a file browser keeps them
    function renderViews() {
        const box = $('atlas-data-views');
        const make = (layout, name, label) => {
            const btn = button(`atlas-data-view-btn${_layout === layout ? ' active' : ''}`, null, () => {
                if (_layout === layout) return;
                _layout = layout;
                writeStorage(LAYOUT_STORAGE, layout);
                renderViews();
                renderList();
            });
            btn.appendChild(glyph(name));
            btn.title = label;
            btn.setAttribute('aria-label', label);
            btn.setAttribute('aria-pressed', String(_layout === layout));
            return btn;
        };
        box.replaceChildren(make('details', 'details', t('viewDetails')), make('icons', 'icons', t('viewIcons')));
    }

    function renderStatus() {
        const count = $('atlas-data-count');
        const selected = $('atlas-data-selected');
        if (_locked || !_files) { count.textContent = ''; selected.textContent = ''; return; }
        if (listingRecords()) {
            if (!_list) count.textContent = t('loading');
            else {
                const total = _q || _only ? t('found', _list.total) : t('records', _list.total);
                count.textContent = _loadingMore ? `${total} · ${t('loading')}` : total;
            }
        } else {
            count.textContent = t('items', folderTotals(_dir).items);
        }
        if (_key !== null && _record && _record.key === _key) {
            const size = _record.variants[_record.shown] ? _record.variants[_record.shown].size : _record.size;
            selected.textContent = `${t('selected')} · ${formatBytes(size || 0)}`;
        } else selected.textContent = '';
    }

    /* ===========================
       THE LIST
    =========================== */

    // Name, then size, sort one way, the other way, then not at all (a file's own order)
    function cycleSort(column) {
        const order = column === 'size' ? ['-size', 'size', ''] : [column, `-${column}`, ''];
        const at = order.indexOf(_sort);
        _sort = at < 0 ? order[0] : order[(at + 1) % order.length];
        syncAddress();
        if (listingRecords()) loadList(); else renderList();
    }

    function renderColumns() {
        const box = $('atlas-data-columns');
        if (_layout !== 'details' || !_files) { box.replaceChildren(); box.hidden = true; return; }
        box.hidden = false;
        const head = (label, column, cls) => {
            const sorted = _sort.replace('-', '') === column && column;
            const btn = button(`atlas-data-col ${cls}${sorted ? ' sorted' : ''}`, null, () => cycleSort(column));
            btn.appendChild(el('span', null, label));
            if (sorted) btn.appendChild(glyph(_sort.startsWith('-') ? 'sortDown' : 'sortUp', 'atlas-data-col-arrow'));
            btn.setAttribute('aria-sort', sorted ? (_sort.startsWith('-') ? 'descending' : 'ascending') : 'none');
            return btn;
        };
        box.replaceChildren(
            head(t('name'), 'name', 'atlas-data-col-name'),
            el('span', 'atlas-data-col atlas-data-col-marks', listingRecords() ? t('modesCol') : t('recordsCol')),
            head(t('size'), 'size', 'atlas-data-col-size'),
        );
    }

    function renderList() {
        const box = $('atlas-data-list');
        if (_locked) return;
        box.classList.toggle('icons', _layout === 'icons');
        renderColumns();
        renderStatus();
        if (!_files) { box.replaceChildren(); return; }
        if (!listingRecords()) {
            renderFolder(box);
            return;
        }
        if (!_list) { box.replaceChildren(); return; }
        if (!_list.rows.length) {
            box.replaceChildren(el('div', 'atlas-empty', _list.error ? t('errorText') : _q || _only ? t('noMatch') : t('emptyFile')));
            return;
        }
        box.replaceChildren(..._list.rows.map(recordItem));
        markActive();
    }

    function appendRows(rows) {
        $('atlas-data-list').append(...rows.map(recordItem));
        markActive();
    }

    // A folder's contents: its folders first, then its files, sorted as the column headers say
    function renderFolder(box) {
        const { folders, files } = children(_dir);
        const by = _sort.replace('-', '');
        const sign = _sort.startsWith('-') ? -1 : 1;
        const name = x => partLabel((x.path || x.file).split('/').pop() || '').toLowerCase();
        const compare = (a, b) => (by === 'size' ? (a.size - b.size) : name(a).localeCompare(name(b))) * sign;
        folders.sort(by ? compare : (a, b) => name(a).localeCompare(name(b)));
        if (by) files.sort(compare);
        const items = [
            ...folders.map(f => entryItem({
                kind: 'folder', name: partLabel(f.path.split('/').pop() || ''), sub: t('items', f.items.size),
                info: t('records', f.records), size: f.size, notes: f, title: f.path, open: () => goTo(f.path),
            })),
            ...files.map(f => entryItem({
                kind: 'file', name: partLabel(f.file.split('/').pop() || ''), sub: t('records', f.records),
                info: t('records', f.records), size: f.size, notes: f, title: f.file, open: () => openFile(f.file),
            })),
        ];
        box.replaceChildren(...(items.length ? items : [el('div', 'atlas-empty', t('emptyFolder'))]));
    }

    // A folder or file in the list: a row in Details, a tile in Large icons
    function entryItem({ kind, name, sub, info, size, notes, title, open }) {
        const item = button(`atlas-data-row atlas-data-entry ${kind}`, null, open);
        item.title = title;
        item.appendChild(el('span', 'atlas-data-row-icon atlas-data-row-glyph')).appendChild(glyph(kind));
        const text = el('span', 'atlas-data-row-text');
        text.appendChild(el('span', 'atlas-data-row-name', name));
        text.appendChild(el('span', 'atlas-data-row-sub', _layout === 'icons' ? sub : title));
        item.appendChild(text);
        const marks = el('span', 'atlas-data-row-marks');
        if (notes.differing) marks.appendChild(el('span', 'atlas-data-tag atlas-data-differs', t('differCount', notes.differing)));
        if (!marks.childElementCount && _layout === 'details') marks.appendChild(el('span', 'atlas-data-row-info', info));
        item.appendChild(marks);
        item.appendChild(el('span', 'atlas-data-row-size', formatBytes(size)));
        return item;
    }

    function recordItem(row) {
        const item = button('atlas-data-row', null, () => openRecord(row.file, row.key));
        item.dataset.file = row.file;
        item.dataset.key = row.key;
        if (row.art) item.appendChild(icon(row.art, 'atlas-data-row-icon'));
        else item.appendChild(el('span', 'atlas-data-row-icon atlas-data-row-glyph', row.key ? '{ }' : '·'));
        const text = el('span', 'atlas-data-row-text');
        const shown = nameOf(row);
        text.appendChild(el('span', 'atlas-data-row-name', shown && shown !== row.key ? shown : row.key || row.file));
        const sub = el('span', 'atlas-data-row-sub');
        sub.textContent = _file ? row.key : `${fileLabel(row.file)} · ${row.key}`;
        text.appendChild(sub);
        item.appendChild(text);
        item.title = _file ? row.key : `${row.file}\n${row.key}`;
        const marks = el('span', 'atlas-data-row-marks');
        if (row.differs) {
            const tag = el('span', 'atlas-data-tag atlas-data-differs', t('differs'));
            tag.title = t('differsTip');
            marks.appendChild(tag);
        }
        if (row.modes && row.modes.length < fileModes(row.file).length) {
            for (const m of sortModes(row.modes)) marks.appendChild(el('span', 'atlas-data-tag atlas-data-only', shortMode(m)));
        }
        item.appendChild(marks);
        item.appendChild(el('span', 'atlas-data-row-size', formatBytes(row.size)));
        return item;
    }

    function markActive() {
        document.querySelectorAll('.atlas-data-row[data-key]').forEach(node => {
            const row = /** @type {HTMLElement} */ (node);
            row.classList.toggle('active', row.dataset.file === _openFile && row.dataset.key === _key);
        });
    }

    // The arrow keys walk the list as a file browser's do, the record under the selection
    // showing in the preview; Enter opens a folder or file
    function onListKey(e) {
        const keys = _layout === 'icons'
            ? ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
            : ['ArrowUp', 'ArrowDown', 'Home', 'End'];
        if (!keys.includes(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
        const items = /** @type {HTMLElement[]} */ ([...$('atlas-data-list').querySelectorAll('.atlas-data-row')]);
        if (!items.length) return;
        e.preventDefault();
        const at = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
        let step = 1;
        if (_layout === 'icons' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            // a row of tiles is as many as share the first one's top
            const top = items[0].offsetTop;
            step = Math.max(1, items.filter(x => x.offsetTop === top).length);
        }
        let next = at;
        if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = items.length - 1;
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = at < 0 ? 0 : Math.max(0, at - step);
        else next = at < 0 ? 0 : Math.min(items.length - 1, at + step);
        const target = items[next];
        target.focus();
        target.scrollIntoView({ block: 'nearest' });
        if (target.dataset.key !== undefined) {
            if (_previewTimer) clearTimeout(_previewTimer);
            _previewTimer = setTimeout(() => openRecord(target.dataset.file || '', target.dataset.key || ''), 120);
        }
    }

    /* ===========================
       DETAILS PANE
    =========================== */

    // With no record open, the right pane tells about the place on show, as a file browser's
    // details pane does about the folder
    function renderDetails(target) {
        const wrap = el('div', 'atlas-data-details');
        const file = _file ? (_files || []).find(f => f.file === _file) : null;
        const kind = file ? 'file' : _dir ? 'folder' : 'game';
        const head = el('div', 'atlas-data-details-head');
        head.appendChild(el('span', 'atlas-data-details-icon')).appendChild(glyph(kind));
        const text = el('div', 'atlas-data-details-text');
        text.appendChild(el('div', 'atlas-data-details-name', placeLabel()));
        text.appendChild(el('div', 'atlas-data-details-path', file ? file.file : _dir || gameLabel()));
        head.appendChild(text);
        wrap.appendChild(head);
        if (kind === 'game') {
            const versions = versionBlock();
            if (versions) wrap.appendChild(versions);
        }
        const facts = el('dl', 'atlas-data-facts');
        const fact = (label, value, onClick) => {
            facts.appendChild(el('dt', null, label));
            const dd = el('dd');
            if (onClick) dd.appendChild(button('atlas-data-fact-link', value, onClick));
            else dd.textContent = value;
            facts.appendChild(dd);
        };
        const totals = file
            ? { files: 1, records: file.records, size: file.size, differing: file.differing, partial: file.partial, updated: file.updated }
            : folderTotals(_dir);
        fact(t('type'), file ? t('fileType') : _dir ? t('folder') : t('game'));
        if (!file) fact(t('filesCol'), t('filesCount', totals.files));
        fact(t('recordsCol'), t('records', totals.records));
        fact(t('size'), formatBytes(totals.size));
        if (_gameModes.length > 1) fact(t('modesCol'), modeList(file ? fileModes(file.file) : _gameModes));
        if (totals.differing) fact(t('onlyDiffers'), t('differCount', totals.differing), () => setOnly('differs'));
        if (totals.partial) fact(t('onlyPartial'), t('partialCount', totals.partial), () => setOnly('partial'));
        if (totals.updated) fact(t('updated'), when(totals.updated));
        wrap.appendChild(facts);
        wrap.appendChild(el('p', 'atlas-data-details-hint', file || _q || _only ? t('pickRecord') : t('pickPlace')));
        target.replaceChildren(wrap);
    }

    // The game version the data is from, big: the newest first, any mode still on an older
    // build (a mode whose data hasn't caught up) under it
    function versionBlock() {
        /** @type {Map<string, string[]>} */
        const groups = new Map();
        for (const mode of sortModes(Object.keys(_versions))) {
            const v = _versions[mode];
            groups.set(v, [...(groups.get(v) || []), mode]);
        }
        if (!groups.size) return null;
        const newer = (a, b) => {
            const x = a.split('.').map(Number);
            const y = b.split('.').map(Number);
            for (let i = 0; i < Math.max(x.length, y.length); i++) {
                if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
            }
            return 0;
        };
        const box = el('div', 'atlas-data-versions-block');
        box.appendChild(el('div', 'atlas-data-version-label', t('gameVersion')));
        [...groups.keys()].sort(newer).forEach((version, i) => {
            const line = el('div', `atlas-data-version${i ? ' older' : ''}`);
            line.appendChild(el('span', 'atlas-data-version-number', version));
            if (_gameModes.length > 1) line.appendChild(el('span', 'atlas-data-version-modes', modeList(groups.get(version) || [])));
            box.appendChild(line);
        });
        return box;
    }

    function renderRecord() {
        const target = $('atlas-data-record');
        const panes = $('atlas-data-panes');
        if (_locked) return;
        const open = !!_record && _key !== null;
        panes.classList.toggle('has-record', open || _key !== null);
        if (!_files) { target.replaceChildren(); return; }
        if (!open) {
            if (_key === null) renderDetails(target);
            return;
        }
        const r = _record;
        const wrap = el('div', 'atlas-data-view');
        wrap.appendChild(recordHead(r));
        if (_view === 'raw') wrap.appendChild(rawView(r.value));
        else wrap.appendChild(friendlyView(r));
        target.replaceChildren(wrap);
    }

    /* ===========================
       DIVIDER
    =========================== */

    // The line between the list and the preview drags to share the room between them, or moves
    // with the arrow keys while it has the focus
    function setupSplit() {
        const split = $('atlas-data-split');
        const panes = $('atlas-data-panes');
        const apply = width => {
            const list = /** @type {HTMLElement} */ (document.querySelector('.atlas-data-listpane'));
            const room = panes.getBoundingClientRect().right - list.getBoundingClientRect().left;
            const w = Math.round(Math.min(Math.max(width, LIST_MIN), Math.max(LIST_MIN, room - PREVIEW_MIN)));
            panes.style.setProperty('--list-w', `${w}px`);
            return w;
        };
        const stored = Number(readStorage(LIST_WIDTH_STORAGE));
        if (stored) panes.style.setProperty('--list-w', `${stored}px`);
        split.addEventListener('pointerdown', e => {
            if (e.button !== 0) return;
            e.preventDefault();
            const list = /** @type {HTMLElement} */ (document.querySelector('.atlas-data-listpane'));
            const left = list.getBoundingClientRect().left;
            split.classList.add('dragging');
            let width = list.getBoundingClientRect().width;
            EFTForge.interact.pressDrag(e, {
                onMove: ev => { width = apply(ev.clientX - left); },
                onEnd: () => { split.classList.remove('dragging'); writeStorage(LIST_WIDTH_STORAGE, String(width)); },
                onCancel: () => split.classList.remove('dragging'),
            });
        });
        split.addEventListener('keydown', e => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            const list = /** @type {HTMLElement} */ (document.querySelector('.atlas-data-listpane'));
            const width = apply(list.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? -24 : 24));
            writeStorage(LIST_WIDTH_STORAGE, String(width));
        });
    }

    /* ===========================
       ONE RECORD
    =========================== */

    // A picture by its address; one that won't load takes itself away
    function icon(src, cls) {
        const img = /** @type {HTMLImageElement} */ (el('img', cls));
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.draggable = false;
        img.addEventListener('error', () => img.classList.add('missing'), { once: true });
        img.src = src;
        return img;
    }

    // The picture the server knows for an id (an item, achievement, clothing piece, trader...)
    function artOf(id) {
        const known = _record && _record.names[id];
        return (known && known.art) || null;
    }

    // tarkov.dev's picture of a skill, by its name
    function skillArt(name) {
        return /^[A-Za-z]+$/.test(name) ? `https://assets.tarkov.dev/skill-${name}-icon.webp` : null;
    }

    // A key as the tree and the comparison show it: a list entry by what it calls itself, an id
    // (or a locale key that starts with one) by its name, a skill with its picture; the raw key
    // on hover
    function keyNode(key, path, cls) {
        const node = el('span', cls);
        const label = _record && _record.labels && _record.labels[path.join('/')];
        const lead = /^([0-9a-f]{24})( .*)?$/.exec(key);
        const named = lead && _record && _record.names[lead[1]] && nameOf(_record.names[lead[1]]);
        const skill = (path.length >= 2 && path[path.length - 2] === 'SkillsSettings')
            || (path.length === 1 && _record && /(^|\/)SkillsSettings$/.test(_record.key)) ? skillArt(key) : null;
        if (label) {
            node.appendChild(el('span', 'atlas-data-k-index', key));
            node.appendChild(document.createTextNode(nameOf(label)));
            node.title = key;
            node.classList.add('named');
        } else if (named) {
            const art = artOf(lead[1]);
            if (art) node.appendChild(icon(art, 'atlas-data-k-icon'));
            node.appendChild(document.createTextNode(named + (lead[2] || '')));
            node.title = key;
            node.classList.add('named');
        } else {
            if (skill) node.appendChild(icon(skill, 'atlas-data-k-icon'));
            node.appendChild(document.createTextNode(key));
        }
        return node;
    }

    // An id as a chip: icon, name and the id itself on hover; a click opens the record it is
    function idChip(id) {
        const known = (_record && _record.names[id]) || null;
        const name = nameOf(known);
        const chip = button(`atlas-data-id${name ? '' : ' unnamed'}`, null, () => openId(id, known && known.file));
        const art = artOf(id);
        if (art) chip.appendChild(icon(art, 'atlas-data-id-icon'));
        chip.appendChild(el('span', 'atlas-data-id-name', name || id));
        chip.title = name ? `${name}\n${id}` : id;
        return chip;
    }

    function recordHead(r) {
        const head = el('div', 'atlas-data-rhead');
        const leaf = r.key.split('/').pop();
        const art = ID_RE.test(leaf) ? artOf(leaf) : null;
        if (art) head.appendChild(icon(art, 'atlas-data-rhead-icon'));
        const text = el('div', 'atlas-data-rhead-text');
        const name = nameOf(r);
        text.appendChild(el('div', 'atlas-data-rhead-name', name && name !== r.key ? name : r.key || r.file));
        const sub = el('div', 'atlas-data-rhead-sub');
        sub.appendChild(el('span', 'atlas-data-mono', r.key || '-'));
        sub.appendChild(el('span', 'atlas-data-dot', '·'));
        sub.appendChild(el('span', null, r.file));
        sub.appendChild(el('span', 'atlas-data-dot', '·'));
        sub.appendChild(el('span', null, formatBytes(r.size)));
        text.appendChild(sub);
        const where = modeLine(r);
        if (where) text.appendChild(where);
        head.appendChild(text);

        const tools = el('div', 'atlas-data-rhead-tools');
        const versions = versionSwitch(r);
        if (versions) tools.appendChild(versions);
        const seg = el('span', 'optimizer-segmented');
        for (const [view, label] of [['friendly', t('friendly')], ['raw', t('raw')]]) {
            const b = button(`optimizer-segmented-btn${view === _view ? ' active' : ''}`, label, () => {
                if (view === _view) return;
                _view = view;
                syncAddress();
                renderRecord();
            });
            seg.appendChild(b);
        }
        tools.appendChild(seg);
        if (r.key) tools.appendChild(copyButton(t('copyId'), () => r.key));
        tools.appendChild(copyButton(t('copy'), () => JSON.stringify(r.value, null, 2)));
        head.appendChild(tools);
        return head;
    }

    function copyButton(label, text) {
        const btn = button('modal-btn atlas-export-btn', label, async () => {
            try {
                await navigator.clipboard.writeText(text());
                btn.textContent = t('copied');
                setTimeout(() => { btn.textContent = label; }, 1200);
            } catch { /* no clipboard: nothing to say */ }
        });
        return btn;
    }

    /* --- raw --- */

    function rawView(value) {
        const pre = el('pre', 'atlas-data-raw');
        const text = JSON.stringify(value, null, 2);
        if (text.length > HIGHLIGHT_LIMIT) {
            pre.textContent = text;
            return pre;
        }
        const frag = document.createDocumentFragment();
        for (const [part, kind] of tokens(text)) {
            if (kind === 'punct') frag.appendChild(document.createTextNode(part));
            else frag.appendChild(el('span', `atlas-json-${kind}`, part));
        }
        pre.appendChild(frag);
        return pre;
    }

    /* --- friendly --- */

    function pathKey(path) { return path.join('\u0000'); }

    function indexDiffs(diffs) {
        _diffAt = new Map();
        _diffUnder = new Set();
        for (const d of diffs) {
            _diffAt.set(pathKey(d.path), d);
            for (let i = 0; i < d.path.length; i++) _diffUnder.add(pathKey(d.path.slice(0, i)));
        }
    }

    // A record some modes don't have says which do; one every mode has needs no line at all
    function modeLine(r) {
        if (_gameModes.length < 2 || r.modes.length >= fileModes(r.file).length) return null;
        const line = el('div', 'atlas-data-modeline');
        line.appendChild(el('span', 'atlas-data-tag atlas-data-only', t('onlyIn', modeList(r.modes))));
        return line;
    }

    // Which mode's version is on show, for a record that isn't the same in every mode
    function versionSwitch(r) {
        if (!r.variants || r.variants.length < 2) return null;
        const wrap = el('span', 'atlas-control atlas-data-versions');
        wrap.appendChild(el('span', 'stat-label', t('version')));
        const group = el('span', 'optimizer-segmented');
        orderedVariants(r).forEach(({ v, i }) => {
            const btn = button(`optimizer-segmented-btn${i === r.shown ? ' active' : ''}`, modeList(v.modes), () => pickVersion(v.modes));
            group.appendChild(btn);
        });
        wrap.appendChild(group);
        return wrap;
    }

    function pickVersion(modes) {
        const shown = _record && _record.variants[_record.shown];
        if (shown && shown.modes.join() === modes.join()) return;
        _ver = modes[0];
        syncAddress();
        if (_key !== null) openRecord(_openFile || _file, _key);
    }

    // One side of a difference as text or a chip: the value, cut JSON, or that it isn't there
    function diffValue(entry, unit) {
        if (entry.missing) return el('span', 'atlas-data-missing', t('missing'));
        const v = entry.value;
        if (v && typeof v === 'object' && '$atlas_cut' in v) {
            const node = el('span', 'atlas-json-string long', `${v.$atlas_cut}...`);
            node.title = t('cut', formatBytes(v.bytes));
            return node;
        }
        if (typeof v === 'string' && ID_RE.test(v)) return idChip(v);
        if (v && typeof v === 'object') return el('span', 'atlas-json-string', JSON.stringify(v));
        if (typeof v === 'number' && unit) return el('span', 'atlas-json-number', `${formatNumber(v)} ${unit}`);
        return scalar(v);
    }

    // A difference's other values as one line of text, for the marker's tooltip
    function diffTitle(path) {
        const diff = _diffAt.get(pathKey(path));
        if (!diff) return '';
        const values = [...diff.values].sort((a, b) => byMode(sortModes(a.modes)[0], sortModes(b.modes)[0]));
        return values.map(e => `${modeList(e.modes)}: ${e.missing ? t('missing')
            : typeof e.value === 'object' && e.value !== null ? JSON.stringify(e.value).slice(0, 80) : String(e.value)}`).join('\n');
    }

    // A field's name as the comparison shows it: the item stat's own label where it is one,
    // ids by their names, with the raw path under it
    function fieldLabel(path) {
        const box = el('div', 'atlas-data-cmp-field');
        const stat = path.length === 2 && path[0] === '_props' ? ITEM_STATS.find(s => s[0] === path[1]) : null;
        const labels = /** @type {Record<string, string>} */ (t('stat'));
        const pretty = stat ? labels[stat[1]] : null;
        const raw = el('div', 'atlas-data-cmp-path');
        if (!path.length) raw.appendChild(el('span', null, t('wholeRecord')));
        path.forEach((step, i) => {
            if (i) raw.appendChild(el('span', 'atlas-data-dot', '.'));
            raw.appendChild(keyNode(step, path.slice(0, i + 1), null));
        });
        if (pretty) box.appendChild(el('div', 'atlas-data-cmp-name', pretty));
        box.appendChild(raw);
        return { box, unit: stat ? stat[2] || null : null };
    }

    // Every field the modes' versions differ in, as a table with one column per version, the
    // version on show lit; a column's head switches to that version
    function diffSection(r) {
        const diffs = r.diffs || [];
        if (!diffs.length) return null;
        const variants = orderedVariants(r);
        const table = el('div', 'atlas-data-cmp');
        table.style.setProperty('--cmp-cols', String(variants.length));
        const head = el('div', 'atlas-data-cmp-row atlas-data-cmp-head');
        head.appendChild(el('div', 'atlas-data-cmp-field', t('field')));
        variants.forEach(({ v, i }) => {
            const col = button(`atlas-data-cmp-col${i === r.shown ? ' shown' : ''}`, modeList(v.modes), () => pickVersion(v.modes));
            head.appendChild(col);
        });
        table.appendChild(head);
        for (const d of diffs) {
            const row = el('div', 'atlas-data-cmp-row');
            const { box, unit } = fieldLabel(d.path);
            row.appendChild(box);
            variants.forEach(({ v, i }) => {
                const entry = d.values.find(e => e.modes.join() === v.modes.join()) || { missing: true };
                const cell = el('div', `atlas-data-cmp-cell${i === r.shown ? ' shown' : ''}`);
                cell.appendChild(diffValue(entry, unit));
                row.appendChild(cell);
            });
            table.appendChild(row);
        }
        return section(t('differences'), table, { extra: el('span', 'atlas-count-label', t('fieldCount', diffs.length)) });
    }

    // A picture, name and description up top for a record that has a picture (an achievement,
    // a clothing piece, a trader, a quest...)
    function recordHero(r, art) {
        const locale = (r.locale && (r.locale[_lang === 'zh' ? 'ch' : 'en'] || r.locale.en)) || {};
        const hero = el('div', 'atlas-data-hero atlas-data-hero-small');
        const cell = el('div', 'atlas-data-hero-pic');
        cell.appendChild(icon(art, 'atlas-data-hero-pic-img'));
        hero.appendChild(cell);
        const facts = el('div', 'atlas-data-hero-text');
        facts.appendChild(el('div', 'atlas-data-hero-name', nameOf(r) || r.key));
        const description = locale.Description || locale.description;
        if (description) facts.appendChild(el('div', 'atlas-data-text atlas-data-hero-desc', description));
        hero.appendChild(facts);
        return hero;
    }

    function friendlyView(r) {
        const box = el('div', 'atlas-data-friendly');
        const value = r.value;
        if (r.file.startsWith('client/locale/') || typeof value !== 'object' || value === null) {
            box.appendChild(section(null, scalarBlock(value)));
        } else if (r.file === 'client/items' && value && value._props) {
            itemView(box, r);
        } else {
            const leaf = r.key.split('/').pop();
            const art = ID_RE.test(leaf) ? artOf(leaf) : null;
            if (art) box.appendChild(recordHero(r, art));
            box.appendChild(section(null, tree(value, [])));
        }
        // the differences right under the item's picture, or first for anything else
        const diffs = diffSection(r);
        if (diffs) box.insertBefore(diffs, box.querySelector('.atlas-data-hero') ? box.children[1] || null : box.firstChild);
        return box;
    }

    function section(title, content, { extra = null } = {}) {
        const sec = el('section', 'atlas-data-section');
        if (title) {
            const head = el('div', 'atlas-data-section-head');
            head.appendChild(el('span', null, title));
            if (extra) head.appendChild(extra);
            sec.appendChild(head);
        }
        sec.appendChild(content);
        return sec;
    }

    function scalarBlock(value) {
        if (typeof value === 'string') {
            if (ID_RE.test(value)) return idChip(value);
            return el('div', 'atlas-data-text', value);
        }
        return scalar(value);
    }

    // The short name in the cell's top right, as every grid on the site draws it (.slot-shortname)
    function shortNameCaption(text) {
        const caption = el('div', 'slot-shortname');
        let last = 0;
        for (const m of text.matchAll(CJK_RUN)) {
            if (m.index > last) caption.appendChild(document.createTextNode(text.slice(last, m.index)));
            caption.appendChild(el('span', 'sn-cjk', m[0]));
            last = m.index + m[0].length;
        }
        if (last < text.length) caption.appendChild(document.createTextNode(text.slice(last)));
        return caption;
    }

    function itemView(box, r) {
        const item = r.value;
        const props = item._props || {};
        const locale = (r.locale && (r.locale[_lang === 'zh' ? 'ch' : 'en'] || r.locale.en)) || {};

        const hero = el('div', 'atlas-data-hero');
        const cell = el('div', 'atlas-data-hero-cell');
        // the item's own size in inventory cells, drawn as that many grid squares the way
        // tarkov.dev does, each square shrunk for a big item so the picture stays a sane size
        const w = Math.max(1, Number(props.Width) || 1);
        const h = Math.max(1, Number(props.Height) || 1);
        const square = Math.min(64, Math.floor(320 / w), Math.floor(256 / h));
        cell.style.setProperty('--cols', String(w));
        cell.style.setProperty('--rows', String(h));
        cell.style.setProperty('--square', `${square}px`);
        const art = /** @type {HTMLImageElement} */ (el('img', 'atlas-data-hero-img'));
        art.alt = '';
        art.draggable = false;
        const sources = IMAGE_URLS(r.key);
        art.addEventListener('error', () => {
            sources.shift();
            if (sources.length) art.src = sources[0];
            else cell.classList.add('missing');
        });
        art.src = sources[0];
        if (props.BackgroundColor) hero.dataset.bg = String(props.BackgroundColor);
        cell.appendChild(art);
        const shortName = locale.ShortName || (r.locale && r.locale.en && r.locale.en.ShortName);
        if (shortName) cell.appendChild(shortNameCaption(shortName));
        hero.appendChild(cell);
        const facts = el('div', 'atlas-data-hero-text');
        facts.appendChild(el('div', 'atlas-data-hero-name', locale.Name || nameOf(r) || item._name));
        if (shortName && shortName !== locale.Name) facts.appendChild(el('div', 'atlas-data-hero-short', shortName));
        const tags = el('div', 'atlas-data-hero-tags');
        tags.appendChild(el('span', 'atlas-data-tag', item._type || 'Item'));
        tags.appendChild(el('span', 'atlas-data-tag atlas-data-mono', item._name));
        if (item._parent) {
            const parent = el('span', 'atlas-data-parent');
            parent.appendChild(el('span', 'stat-label', t('parent')));
            parent.appendChild(idChip(item._parent));
            tags.appendChild(parent);
        }
        facts.appendChild(tags);
        hero.appendChild(facts);
        box.appendChild(hero);

        if (locale.Description) box.appendChild(section(t('description'), el('div', 'atlas-data-text', locale.Description)));

        const labels = /** @type {Record<string, string>} */ (t('stat'));
        const grid = el('div', 'atlas-data-stats');
        const stat = (label, val, path = null) => {
            const cell = el('div', 'atlas-data-stat');
            cell.appendChild(el('span', 'atlas-data-stat-label', label));
            cell.appendChild(val);
            if (path && _diffAt.has(pathKey(path))) {
                cell.classList.add('differs');
                cell.title = diffTitle(path);
            }
            grid.appendChild(cell);
        };
        if (props.Width && props.Height) stat(labels.size, el('span', 'atlas-data-stat-value', `${props.Width} x ${props.Height}`));
        for (const [prop, label, unit] of ITEM_STATS) {
            const v = props[prop];
            if (v === undefined || v === null || v === '' || (typeof v === 'number' && v === 0 && prop !== 'Weight')) continue;
            const shown = typeof v === 'number' ? formatNumber(v) : String(v);
            stat(labels[label], el('span', 'atlas-data-stat-value', unit ? `${shown} ${unit}` : shown), ['_props', prop]);
        }
        if (props.BackgroundColor) {
            const swatch = el('span', 'atlas-data-stat-value atlas-data-swatch');
            swatch.dataset.bg = String(props.BackgroundColor);
            swatch.textContent = String(props.BackgroundColor);
            stat(labels.color, swatch);
        }
        if (grid.childElementCount) box.appendChild(section(t('stats'), grid));

        // every slot like list: Slots, Chambers, Cartridges, each with what it takes
        for (const [prop, list] of Object.entries(props)) {
            if (!Array.isArray(list) || !list.length || !list.every(s => s && typeof s === 'object' && s._props && s._name)) continue;
            const rows = el('div', 'atlas-data-slots');
            for (const slot of list) {
                const row = el('div', 'atlas-data-slot');
                const name = el('div', 'atlas-data-slot-name');
                name.appendChild(el('span', 'atlas-data-mono', slot._name));
                if (slot._required) name.appendChild(el('span', 'atlas-data-tag atlas-data-req', t('required')));
                if (typeof slot._max_count === 'number') name.appendChild(el('span', 'atlas-data-tag', `x${slot._max_count}`));
                row.appendChild(name);
                const chips = el('div', 'atlas-data-chips');
                for (const filter of (slot._props.filters || [])) {
                    for (const id of (filter.Filter || [])) chips.appendChild(idChip(id));
                }
                row.appendChild(chips);
                rows.appendChild(row);
            }
            const title = prop === 'Slots' ? t('slots') : prop;
            box.appendChild(section(title, rows, { extra: el('span', 'atlas-count-label', t('entries', list.length)) }));
        }

        if (Array.isArray(props.ConflictingItems) && props.ConflictingItems.length) {
            const chips = el('div', 'atlas-data-chips');
            for (const id of props.ConflictingItems) chips.appendChild(idChip(id));
            box.appendChild(section(t('conflicts'), chips, { extra: el('span', 'atlas-count-label', t('entries', props.ConflictingItems.length)) }));
        }

        const all = /** @type {HTMLDetailsElement} */ (el('details', 'atlas-data-all-props'));
        all.appendChild(el('summary', null, t('allProps')));
        all.addEventListener('toggle', () => {
            if (all.open && all.childElementCount === 1) all.appendChild(tree(item, []));
        });
        box.appendChild(section(null, all));
    }

    // A value as nested rows: objects and arrays fold, ids are chips, the rest as they are
    function tree(value, path) {
        const box = el('div', 'atlas-data-tree');
        const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value);
        for (const [key, v] of entries) box.appendChild(treeRow(key, v, [...path, key]));
        if (!entries.length) box.appendChild(el('span', 'atlas-data-empty-val', Array.isArray(value) ? '[ ]' : '{ }'));
        return box;
    }

    function treeRow(key, value, path) {
        if (value && typeof value === 'object' && '$atlas_more' in value) {
            const row = el('div', 'atlas-data-kv');
            row.appendChild(keyNode(key, path, 'atlas-data-k'));
            const slot = el('div', 'atlas-data-v');
            const more = button('modal-btn atlas-export-btn', t('loadMore', formatBytes(value.$atlas_more)), async () => {
                more.disabled = true;
                try {
                    const part = await loadPart(path);
                    row.replaceWith(treeRow(key, part, path));
                } catch (err) { if (!failed(err)) more.disabled = false; }
            });
            slot.appendChild(more);
            if (value.count) slot.appendChild(el('span', 'atlas-count-label', t('entries', value.count)));
            row.appendChild(slot);
            return row;
        }
        if (value && typeof value === 'object') {
            const size = Array.isArray(value) ? value.length : Object.keys(value).length;
            // a list of nothing but ids reads best as chips
            if (Array.isArray(value) && size && value.every(v => typeof v === 'string' && ID_RE.test(v))) {
                const row = el('div', 'atlas-data-kv');
                row.appendChild(keyNode(key, path, 'atlas-data-k'));
                const chips = el('div', 'atlas-data-v atlas-data-chips');
                for (const id of value) chips.appendChild(idChip(id));
                row.appendChild(chips);
                return row;
            }
            const fold = /** @type {HTMLDetailsElement} */ (el('details', 'atlas-data-fold'));
            const summary = el('summary', `atlas-data-kv${_diffUnder.has(pathKey(path)) || _diffAt.has(pathKey(path)) ? ' differs' : ''}`);
            summary.appendChild(keyNode(key, path, 'atlas-data-k'));
            const hint = el('span', 'atlas-data-v atlas-data-hint', Array.isArray(value) ? `[${size}]` : `{${size}}`);
            summary.appendChild(hint);
            fold.appendChild(summary);
            const fill = () => { if (fold.childElementCount === 1) fold.appendChild(tree(value, path)); };
            fold.addEventListener('toggle', () => { if (fold.open) fill(); });
            if (size && size <= OPEN_LIMIT && path.length <= 2) { fold.open = true; fill(); }
            return fold;
        }
        const row = el('div', 'atlas-data-kv');
        row.appendChild(keyNode(key, path, 'atlas-data-k'));
        const v = el('div', 'atlas-data-v');
        v.appendChild(typeof value === 'string' && ID_RE.test(value) ? idChip(value) : scalar(value));
        if (_diffAt.has(pathKey(path))) {
            row.classList.add('differs');
            row.title = diffTitle(path);
        }
        row.appendChild(v);
        return row;
    }

    function scalar(value) {
        if (typeof value === 'number') return el('span', 'atlas-json-number', formatNumber(value));
        if (typeof value === 'boolean') return el('span', `atlas-data-bool ${value ? 'on' : 'off'}`, String(value));
        if (value === null) return el('span', 'atlas-json-literal', 'null');
        const text = String(value);
        return el('span', `atlas-json-string${text.length > 80 ? ' long' : ''}`, text === '' ? '""' : text);
    }

    /* ===========================
       SETUP
    =========================== */

    function setLang(lang) {
        if (lang === _lang) return;
        _lang = lang;
        writeStorage(LANG_STORAGE, lang);
        applyStaticText();
        if (_supporter) _supporter.render();
        renderAll();
    }

    function init() {
        EFTForge.utils.initDotParallax(
            /** @type {HTMLElement} */ (document.querySelector('.atlas-bg-dots')),
            /** @type {HTMLElement} */ (document.querySelector('.atlas-bg'))
        );
        const stored = readStorage(LANG_STORAGE);
        _lang = stored === 'zh' || stored === 'en' ? stored
            : (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const query = readQuery(location.search);
        _file = query.file;
        _dir = query.file ? parentOf(query.file) : query.dir;
        _key = query.key;
        _openFile = query.openFile;
        _q = query.q;
        _only = query.only || '';
        _sort = query.sort;
        _view = query.view;
        _layout = readStorage(LAYOUT_STORAGE) === 'icons' ? 'icons' : 'details';
        /** @type {HTMLInputElement} */ ($('atlas-data-search')).value = _q;
        // a reload or a return by Back keeps its place in our history; a fresh visit starts it
        const entry = history.state && history.state[NAV_STATE];
        _navAt = entry ? entry.n : 0;
        _navMax = entry ? Math.max(_navAt, Number(readSession(NAV_MAX_STORAGE)) || 0) : 0;
        writeSession(NAV_MAX_STORAGE, String(_navMax));
        if (!entry) {
            try { history.replaceState({ ...(history.state || {}), [NAV_STATE]: { n: 0, at: null } }, ''); } catch { /* no history */ }
        }
        setupCustomSelect('lang-select');
        buildNav();
        setupSplit();
        applyStaticText();
        _ver = query.ver;
        // Main (PvP, PvP Season and PvE as one) or Arena: the address' game, else Arena when it's the
        // mode the other Atlas pages last had
        _game = query.game || (EFTForge.atlasMode.stored() === 'arena' ? 'arena' : 'eft');
        EFTForge.atlasMode.init({
            page: 'data',
            current: _game === 'arena' ? 'arena' : 'main',
            available: ['main', 'arena'],
            onSelect: m => {
                if (_restoring) return;
                _game = m === 'arena' ? 'arena' : 'eft';
                _key = null;
                _record = null;
                _only = '';
                _file = '';
                _dir = '';
                _q = '';
                /** @type {HTMLInputElement} */ ($('atlas-data-search')).value = '';
                _ver = '';
                _expanded.clear();
                syncAddress();
                loadFiles();
            },
        });

        $('lang-select').addEventListener('change', e => setLang(/** @type {HTMLSelectElement} */ (e.target).value));
        document.querySelectorAll('[data-atlas-tz]').forEach(btn => btn.addEventListener('click', () => {
            EFTForge.utils.setAtlasLocalTime(/** @type {HTMLElement} */ (btn).dataset.atlasTz === 'local');
            syncToggles();
            renderRecord();
        }));
        const search = /** @type {HTMLInputElement} */ ($('atlas-data-search'));
        search.addEventListener('input', () => {
            const value = search.value.trim();
            if (_searchTimer) clearTimeout(_searchTimer);
            _searchTimer = setTimeout(() => {
                if (value === _q) return;
                _q = value;
                syncAddress();
                renderPlace();
                loadList();
                if (_key === null) renderRecord();
            }, 250);
        });
        search.addEventListener('keydown', e => {
            if (e.key === 'Escape' && search.value) { e.preventDefault(); search.value = ''; search.dispatchEvent(new Event('input')); }
        });
        const list = $('atlas-data-list');
        list.addEventListener('keydown', onListKey);
        // the next page comes in as the list nears its end
        list.addEventListener('scroll', () => {
            if (list.scrollTop + list.clientHeight > list.scrollHeight - 400) loadMore();
        }, { passive: true });
        window.addEventListener('popstate', onPopState);
        document.addEventListener('keydown', e => {
            const target = /** @type {HTMLElement} */ (e.target);
            const typing = target.closest('input, textarea, select, [contenteditable="true"]');
            // Explorer's Alt+Up; Alt+Left and Alt+Right are the browser's own Back and Forward
            if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowUp') {
                if (!_files || _locked || !upTarget()) return;
                e.preventDefault();
                goUp();
            } else if (e.key === 'Backspace' && !typing && !e.altKey && !e.ctrlKey && !e.metaKey && _navAt > 0) {
                // and its Backspace, back a step
                e.preventDefault();
                history.back();
            } else if (e.key === 'F4' && !typing && !e.altKey) {
                // and F4, the address bar
                e.preventDefault();
                startTyping();
            }
        });
        _supporter = EFTForge.atlasSupporter.mount(document.createElement('div'), {
            lang: () => _lang,
            text: { en: STRINGS.en.supporter, zh: STRINGS.zh.supporter },
            apiHref: '/atlas/data/api',
            onChange: supporterChanged,
        });
        syncAddress({ replace: true });
        loadFiles();
    }

    return {
        init,
        // pure helpers, for tests
        _test: { formatBytes, splitFile, tokens, readQuery, writeQuery, parentOf },
    };
})();

if (typeof document !== 'undefined' && document.getElementById('atlas-data-app')) {
    window.EFTForge.atlasData.init();
}
