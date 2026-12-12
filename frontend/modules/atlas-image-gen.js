window.EFTForge = window.EFTForge || {};

/* ============================================================
   ATLAS IMAGE GENERATOR
   Standalone page at /atlas/image-gen. Its Character tab draws a character in 3D with Kitbash!'s
   render service, and is for supporters only: until the browser holds an active key the tab shows
   just the gate (the supporter card, saying why and linking to Afdian).

   The character comes from one of three sources:
   - Player: looked up as the players page does (/atlas/api/lookup, by name through
     /atlas/api/lookup/search first), whose character.full3d is the character's spec, the
     weapons it can hold and the poses for each. Its plain full body at no turn is the players
     page's own picture, so it's taken from there.
   - Preset: a bot, boss or NPC dressed as the game dresses it (/atlas/api/image-gen/catalog's
     presets), with its seasonal variants.
   - Custom: built piece by piece from the catalog (head, body, feet, each gear slot, melee) with
     guns from EFTForge build codes, decoded here by build-codes.js, loaded the first time a code
     is used. Customize copies the player or preset on show into it.
   A preset or custom character becomes a spec through /atlas/api/image-gen/character; every
   picture but the player's free one is drawn by /atlas/api/image-gen/body. The key goes in
   X-Supporter-Key.

   Supporters pay on Afdian (routers/atlas_image_gen.py, services/supporters.py): the page asks
   for a claim, opens Afdian's order page carrying the claim's id, and asks after the claim with
   its secret until the order is in, when the key comes back once and is kept here. A key can also
   be typed in, or a new one taken with an Afdian order number (paid without our link, or a lost key).
   Where the server can't read Afdian's orders (payments off) but knows its Afdian page, the button
   only opens that page. Every picture is transparent, downloaded as PNG or as the WebP it is.
   Everything from the server goes in through textContent, never innerHTML.
============================================================ */

window.EFTForge.atlasImageGen = (function () {

    const LANG_STORAGE = 'eftforge_lang';   // shared with the rest of the site
    const KEY_STORAGE = 'eftforge_atlas_supporter_key';
    const CLAIM_STORAGE = 'eftforge_atlas_supporter_claim';
    const SOURCE_STORAGE = 'eftforge_atlas_ig_source';
    const CUSTOM_STORAGE = 'eftforge_atlas_ig_custom';   // the builder's character, kept across visits
    const AUTO_STORAGE = 'eftforge_atlas_ig_auto';   // the builder's regenerate after each change switch
    const KEY_RE = /^sup_[A-Za-z0-9_-]{32}$/;
    const ACCOUNT_RE = /^[0-9]{1,12}$/;
    const NICKNAME_RE = /^[A-Za-z0-9_.-]{3,15}$/;
    const POLL_MS = 5000;
    const CLAIM_POLL_FOR_MS = 30 * 60 * 1000;   // how long a claim is asked after on its own
    const CLAIM_KEEP_MS = 7 * 24 * 3600 * 1000;   // the server forgets an unpaid claim after a week
    const MODES = ['pve', 'pvp', 'arena'];
    const CLOSED = ['season'];
    const SOURCES = ['player', 'preset', 'custom'];
    const OUTFIT = [['head', 'heads'], ['body', 'bodies'], ['feet', 'feet']];
    const GEAR = ['Headwear', 'Earpiece', 'Eyewear', 'FaceCover', 'ArmorVest', 'TacticalVest', 'Backpack', 'ArmBand'];
    const GUNS = ['FirstPrimaryWeapon', 'SecondPrimaryWeapon', 'Holster'];
    const WEAPONS = [...GUNS, 'Scabbard'];
    const GROUPS = ['pmc', 'scav', 'boss', 'follower', 'cultist', 'raider', 'infected', 'other'];
    // the build code decoder and what it needs, loaded the first time a code is used
    const CODE_SCRIPTS = ['/lzstring.min.js', '/data/build-code-catalog-v1.js', '/modules/build-codes.js'];
    // outfit artwork: the game's clothing icons (the players page's), and heads drawn by Kitbash!
    const CLOTHING_ART = '/assets/images/atlas-lookup/clothing/';
    const HEAD_ART = '/assets/images/atlas-lookup/heads/';

    const STRINGS = {
        en: {
            pageTitle: 'Atlas - Image Generator',
            returnTo: 'Return to',
            supporterTitle: 'Atlas Supporter',
            gateTitle: 'The Character generator is for Atlas supporters',
            supNone: 'The character generator draws most pictures in 3D on Atlas\' server, which takes a lot of its resources. To keep the whole project sustainable, please subscribe to Atlas on Afdian. Thank you!',
            supNonePrice: price => `The character generator draws most pictures in 3D on Atlas' server, which takes a lot of its resources. To keep the whole project sustainable, please subscribe to Atlas on Afdian for ¥${price} a month. Thank you!`,
            supFreeTitle: 'Free for your own PMC',
            supFreeBefore: 'Dress your PMC in game, then look your profile up on the ',
            supFreeLink: 'Players page',
            supFreeAfter: '. Its character picture is drawn the same way, just with a few more steps, and for PMCs only.',
            apiNote: 'Run a site? Your subscription includes the API, for your site\'s server.',
            apiLink: 'Image Generator API',
            supActive: date => `You're a supporter until ${date}. Thank you!`,
            supExpired: date => `Your supporter time ended on ${date}. Renew on Afdian to keep generating.`,
            supOff: 'Supporting isn\'t open yet.',
            months: n => n === 1 ? '1 month' : `${n} months`,
            monthsPrice: (n, total) => `${n === 1 ? '1 month' : `${n} months`} · ¥${total}`,
            buy: 'Subscribe on Afdian',
            renew: 'Renew on Afdian',
            waiting: 'Waiting for your payment on Afdian. This page picks it up by itself once it\'s through.',
            openAgain: 'Open the payment page again',
            checkNow: 'Check now',
            keyOnce: 'Your supporter key. It\'s saved in this browser; copy it somewhere safe to use it on another device.',
            copy: 'Copy',
            copied: 'Copied',
            haveKey: 'I have a key or an order number',
            useKey: 'Use key',
            keyPlaceholder: 'sup_...',
            redeemNote: 'Paid on Afdian without this page, or lost your key? Enter the order number (订单号) from your Afdian order. You get a new key, and any older one stops working.',
            orderPlaceholder: 'Afdian order number',
            redeem: 'Get key',
            forgetKey: 'Remove the key from this browser',
            badKey: 'That isn\'t a supporter key.',
            unknownKey: 'That key isn\'t valid (or a newer one replaced it).',
            badOrder: 'No Atlas Supporter order has that number.',
            characterTitle: 'Character',
            sourcePlayer: 'Player',
            sourcePreset: 'Preset',
            sourceCustom: 'Custom',
            modes: { pve: 'PVE', pvp: 'PVP', season: 'PVP S', arena: 'ARENA' },
            seasonClosed: 'Season ended',
            playerPlaceholder: 'Nickname or account ID',
            find: 'Find',
            searching: 'Searching...',
            loading: 'Loading the player...',
            pick: 'Several players have that name. Pick one:',
            noPlayers: 'No player has that name in this game mode.',
            badQuery: 'Enter a nickname (3 to 15 letters, digits, _ . -) or an account ID.',
            noCharacter: 'This player\'s character can\'t be drawn right now.',
            presetFind: 'Search bots, bosses and NPCs',
            noMatches: 'Nothing matches.',
            randomize: 'Randomize',
            rolled: 'random',
            variation: 'Variation',
            presetLook: 'Preset look',
            versionDefault: 'Default',
            groups: {
                pmc: 'PMCs', scav: 'Scavs', boss: 'Bosses', follower: 'Followers',
                cultist: 'Cultists', raider: 'Raiders and Rogues', infected: 'Infected', other: 'Others',
                trader: 'Traders',
                cutscene: 'Cutscene characters',
            },
            catalogLoading: 'Loading the wardrobe...',
            customize: 'Customize',
            customizing: from => `Starts from ${from}.`,
            removeHint: 'Right click a piece to remove it.',
            filterAll: 'All',
            // a gear slot's armored pieces and the rest
            armorSplit: {
                Headwear: ['Helmets', 'Hats and headwear'],
                FaceCover: ['Armored masks', 'Masks and balaclavas'],
                Eyewear: ['Ballistic eyewear', 'Glasses'],
                TacticalVest: ['Armored rigs', 'Rigs'],
            },
            removeHintTouch: 'Long press a piece to remove it.',
            current: name => `Drawing: ${name}`,
            customName: 'Custom character',
            sectionOutfit: 'Outfit',
            sectionGear: 'Gear',
            sectionWeapons: 'Weapons',
            parts: {
                head: 'Head', body: 'Upper body', feet: 'Lower body',
                Headwear: 'Headwear', Earpiece: 'Headset', Eyewear: 'Eyewear', FaceCover: 'Face cover',
                ArmorVest: 'Body armor', TacticalVest: 'Tactical rig', Backpack: 'Backpack', ArmBand: 'Armband',
                FirstPrimaryWeapon: 'Primary weapon', SecondPrimaryWeapon: 'Secondary weapon',
                Holster: 'Holster', Scabbard: 'Melee weapon',
            },
            none: 'None',
            inBody: 'Part of the upper body',
            fromCode: 'From a build code',
            back: 'Back',
            find2: 'Search',
            codeNote: 'Paste an EFTForge build code or a build link. The gun is drawn with every part on it.',
            codePlaceholder: 'Build code or link',
            useCode: 'Use',
            removeWeapon: 'Remove the weapon',
            badCode: 'That isn\'t an EFTForge build code.',
            codeLoading: 'Reading the code...',
            sides: { Usec: 'USEC', Bear: 'BEAR', Savage: 'Scav' },
            optionsTitle: 'Picture',
            viewLabel: 'View',
            viewFull: 'Full body',
            viewAvatar: 'Avatar',
            viewHands: 'Hands',
            avatarNote: 'The avatar is the 2D headshot: it faces the front and holds nothing.',
            handsNote: 'The upper body\'s hands as you see them in game, in two of the game\'s own poses.',
            handsNoteTop: 'The game has no first person hands for this upper body, so these are drawn from its own model, in two of the game\'s own poses.',
            handsPoseLabel: 'Hands',
            handsBack: 'Backs',
            handsPalms: 'Palms',
            noHands: 'There\'s no hands picture for this character.',
            noHandsTrader: 'Traders and cutscene characters have no hands view.',
            weaponLabel: 'In hand',
            noWeapon: 'Nothing',
            poseLabel: 'Pose',
            yawLabel: 'Rotation',
            generate: 'Generate',
            generating: 'Drawing...',
            regenerate: 'Regenerate',
            seeFace: 'See face',
            helmetToggle: 'Helmet attachments on',
            autoRegen: 'Regenerate after each change',
            codeIsPistol: 'That build is a pistol: it only goes in the holster.',
            codeIsPrimary: 'That build is a primary weapon: it can\'t go in the holster.',
            needCharacter: 'Pick a character first.',
            previewTitle: 'Preview',
            previewEmpty: 'Pick a character to see it here.',
            downloadPng: 'Download PNG',
            downloadWebp: 'Download WebP',
            errRate: s => `Too many at once. Try again in ${s} s.`,
            errBusy: 'Atlas is busy right now. Try again in a few seconds.',
            errClosed: 'This season has ended, so its players can\'t be looked up.',
            errMode: 'Players can\'t be looked up in this game mode yet.',
            errNotFound: 'No player with that account ID in this game mode.',
            errRender: 'The renderer is busy. Try again in a moment.',
            errSpec: 'This character has changed since it loaded. Pick it again.',
            errCharacter: 'Kitbash! can\'t draw this character. Try other pieces.',
            errNetwork: 'Atlas can\'t be reached. Check your connection.',
            errOther: 'Something went wrong. Try again in a moment.',
            errAfdian: 'Afdian can\'t be reached right now. Try again in a minute.',
        },
        zh: {
            pageTitle: 'Atlas - 图像生成器',
            returnTo: '返回',
            supporterTitle: 'Atlas 支持者',
            gateTitle: '角色生成器为 Atlas 支持者功能',
            supNone: '角色生成器的大部分图片都在 Atlas 服务器上进行 3D 渲染，需要占用大量服务器资源。为了让整个项目能够持续运营，请在爱发电订阅支持 Atlas。感谢支持！',
            supNonePrice: price => `角色生成器的大部分图片都在 Atlas 服务器上进行 3D 渲染，需要占用大量服务器资源。为了让整个项目能够持续运营，请在爱发电订阅支持 Atlas，每月 ¥${price}。感谢支持！`,
            supFreeTitle: '免费生成自己的 PMC',
            supFreeBefore: '在游戏内搭配好你的 PMC，然后在',
            supFreeLink: '玩家页面',
            supFreeAfter: '查询你的档案。那里的角色图片使用相同的渲染系统，只是多几个步骤，且仅适用于 PMC。',
            apiNote: '运营网站？订阅包含 API，可供你网站的服务器调用。',
            apiLink: '图像生成器 API',
            supActive: date => `你是支持者，有效期至 ${date}。感谢支持！`,
            supExpired: date => `你的支持者时长已于 ${date} 到期。在爱发电续费后即可继续生成。`,
            supOff: '支持者功能尚未开放。',
            months: n => `${n} 个月`,
            monthsPrice: (n, total) => `${n} 个月 · ¥${total}`,
            buy: '在爱发电订阅',
            renew: '在爱发电续费',
            waiting: '正在等待你在爱发电完成付款。付款成功后本页会自动更新。',
            openAgain: '重新打开付款页面',
            checkNow: '立即检查',
            keyOnce: '这是你的支持者密钥，已保存在此浏览器中。如需在其他设备使用，请复制并妥善保存。',
            copy: '复制',
            copied: '已复制',
            haveKey: '我已有密钥或订单号',
            useKey: '使用密钥',
            keyPlaceholder: 'sup_...',
            redeemNote: '没有通过本页在爱发电付款，或丢失了密钥？请输入爱发电订单中的订单号。你会获得一个新密钥，旧密钥将失效。',
            orderPlaceholder: '爱发电订单号',
            redeem: '获取密钥',
            forgetKey: '从此浏览器移除密钥',
            badKey: '这不是支持者密钥。',
            unknownKey: '该密钥无效（或已被新密钥取代）。',
            badOrder: '没有该订单号的 Atlas 支持者订单。',
            characterTitle: '角色',
            sourcePlayer: '玩家',
            sourcePreset: '预设',
            sourceCustom: '自定义',
            modes: { pve: 'PVE', pvp: 'PVP', season: 'PVP 赛季', arena: '竞技场' },
            seasonClosed: '赛季已结束',
            playerPlaceholder: '昵称或账号 ID',
            find: '查找',
            searching: '搜索中...',
            loading: '正在加载玩家...',
            pick: '有多名玩家使用该昵称，请选择：',
            noPlayers: '此游戏模式中没有使用该昵称的玩家。',
            badQuery: '请输入昵称（3 至 15 个字母、数字、_ . -）或账号 ID。',
            noCharacter: '暂时无法绘制该玩家的角色。',
            presetFind: '搜索 Bot、Boss 和 NPC',
            noMatches: '没有匹配项。',
            randomize: '随机',
            rolled: '随机',
            variation: '变体',
            presetLook: '预设外观',
            versionDefault: '默认',
            groups: {
                pmc: 'PMC', scav: 'Scav', boss: 'Boss', follower: '护卫',
                cultist: '邪教徒', raider: 'Raider 与 Rogue', infected: '感染者', other: '其他',
                trader: '商人',
                cutscene: '过场动画角色',
            },
            catalogLoading: '正在加载服装库...',
            customize: '自定义',
            customizing: from => `以 ${from} 为基础。`,
            removeHint: '右键单击物品即可移除。',
            filterAll: '全部',
            armorSplit: {
                Headwear: ['防弹头盔', '帽子与头饰'],
                FaceCover: ['防弹面罩', '面罩与头套'],
                Eyewear: ['防弹眼镜', '普通眼镜'],
                TacticalVest: ['防弹胸挂', '普通胸挂'],
            },
            removeHintTouch: '长按物品即可移除。',
            current: name => `当前角色：${name}`,
            customName: '自定义角色',
            sectionOutfit: '服装',
            sectionGear: '装备',
            sectionWeapons: '武器',
            parts: {
                head: '头部', body: '上身', feet: '下身',
                Headwear: '头部装备', Earpiece: '耳机', Eyewear: '眼部装备', FaceCover: '面部装备',
                ArmorVest: '防弹衣', TacticalVest: '战术背心', Backpack: '背包', ArmBand: '臂章',
                FirstPrimaryWeapon: '主武器', SecondPrimaryWeapon: '副主武器',
                Holster: '手枪', Scabbard: '近战武器',
            },
            none: '无',
            inBody: '包含在上身中',
            fromCode: '来自配装码',
            back: '返回',
            find2: '搜索',
            codeNote: '粘贴 EFTForge 配装码或配装链接。枪械会带着所有配件绘制。',
            codePlaceholder: '配装码或链接',
            useCode: '使用',
            removeWeapon: '移除该武器',
            badCode: '这不是 EFTForge 配装码。',
            codeLoading: '正在读取配装码...',
            sides: { Usec: 'USEC', Bear: 'BEAR', Savage: 'Scav' },
            optionsTitle: '图像',
            viewLabel: '视图',
            viewFull: '全身',
            viewAvatar: '头像',
            viewHands: '手部',
            avatarNote: '头像为 2D 头部特写：始终朝向正面，不持有武器。',
            handsNote: '上身服装在游戏第一人称视角下的手部，采用游戏自带的两种姿势。',
            handsNoteTop: '游戏中没有该上身服装的第一人称手部，此图由其自身模型绘制，采用游戏自带的两种姿势。',
            handsPoseLabel: '手部',
            handsBack: '手背',
            handsPalms: '手心',
            noHands: '该角色暂无手部图片。',
            noHandsTrader: '商人和过场动画角色没有手部视图。',
            weaponLabel: '手持',
            noWeapon: '空手',
            poseLabel: '姿势',
            yawLabel: '旋转',
            generate: '生成',
            generating: '绘制中...',
            regenerate: '重新生成',
            seeFace: '露出面部',
            helmetToggle: '开启头盔配件',
            autoRegen: '每次更改后自动重新生成',
            codeIsPistol: '该配装为手枪，只能放入手枪槽。',
            codeIsPrimary: '该配装为主武器，不能放入手枪槽。',
            needCharacter: '请先选择角色。',
            previewTitle: '预览',
            previewEmpty: '选择角色后即可在此看到。',
            downloadPng: '下载 PNG',
            downloadWebp: '下载 WebP',
            errRate: s => `请求过于频繁，请在 ${s} 秒后重试。`,
            errBusy: 'Atlas 当前繁忙，请稍后重试。',
            errClosed: '本赛季已结束，无法查询其玩家。',
            errMode: '此游戏模式暂不支持查询玩家。',
            errNotFound: '此游戏模式中没有该账号 ID 的玩家。',
            errRender: '渲染器繁忙，请稍后重试。',
            errSpec: '该角色在加载后已变化，请重新选择。',
            errCharacter: 'Kitbash! 无法绘制该角色，请尝试其他部件。',
            errNetwork: '无法连接 Atlas，请检查网络。',
            errOther: '出现错误，请稍后重试。',
            errAfdian: '暂时无法连接爱发电，请一分钟后重试。',
        },
    };

    let _lang = 'en';
    let _mode = 'pvp';
    /** @type {string | null} */
    let _playerId = null;   // the account the player source has on show, looked up again in another mode
    /** @type {string | null} */
    let _key = null;
    /** @type {{ active: boolean, expires: number } | null} */
    let _supporter = null;
    /** @type {{ payments: boolean, months: number[], page: string | null, price: string | null }} */
    let _plans = { payments: false, months: [1], page: null, price: null };
    let _months = 1;
    /** @type {{ id: string, secret: string, url: string, created: number } | null} */
    let _claim = null;
    /** @type {number | null} */
    let _pollTimer = null;
    let _pollUntil = 0;
    let _lookupSeq = 0;
    let _checked = false;   // the key has been asked after once, so the gate or the tool can show
    let _drawSeq = 0;
    let _drawing = false;
    /** @type {string | null} */
    let _drawn = null;   // the settings the picture on show was drawn with (wanted())

    /** @type {any} */
    let _catalog = null;   // /atlas/api/image-gen/catalog
    let _catalogAsked = false;
    /** @type {Map<string, any>} */
    let _byTpl = new Map();   // the catalog's gear and melee by tpl, for names and icons
    let _source = 'player';
    // what each source has on show: its character (a spec the picture endpoint draws), its name,
    // and for the player and preset, the character as the custom builder takes it
    /** @type {Record<string, { full3d: any, label: () => string, build: any, slots: any[], free?: boolean, trader?: boolean } | null>} */
    const _shown = { player: null, preset: null, custom: null };
    // variation: 0 for the preset's own look, n for its numbered variation n, 'rolled' after Randomize
    /** @type {{ id: string, variant: string, variation: number | 'rolled' } | null} */
    let _preset = null;
    /** @type {string | null} */
    let _trader = null;   // the trader the preset source has on show, in place of a preset
    // the custom builder's character: {head, body, feet, gear: {slot: tree}, weapons: {slot: {tree} | {build, label}}}
    /** @type {any} */
    let _custom = null;
    /** @type {(() => string) | null} */
    let _customFrom = null;   // the name of what the builder's character started as
    let _customDirty = false;
    /** @type {string | null} */
    let _picking = null;   // the part whose picker is open
    const _pickFilter = {};   // each picker's filter (a preset group, armored or plain), for this visit
    /** @type {Promise<boolean> | null} */
    let _codeLoad = null;

    let _view = 'full';
    /** @type {string | null} */
    let _hand = null;
    let _pose = 'default';
    let _yaw = 0;
    let _face = false;   // the avatar without anything on the head
    let _auto = false;   // the builder draws the picture again after each change
    let _helmet = true;   // the helmet's attachments on (face shields and NVGs down) or off (up)
    let _handsPose = 'back';   // the hands view's pose: back (the backs of the hands) or palms
    /** @type {{ url: string, name: string } | null} */
    let _picture = null;
    // each source's own picture and the settings it was drawn with, so a tab shows its own
    // character's, never the last tab's
    /** @type {Record<string, { url: string, name: string, drawn: string | null } | null>} */
    const _pictures = { player: null, preset: null, custom: null };

    const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));
    const api = path => `${EFTForge.config?.API_BASE || ''}${path}`;

    function t(key) {
        const table = /** @type {Record<string, any>} */ (STRINGS[_lang]);
        return key in table ? table[key] : /** @type {Record<string, any>} */ (STRINGS.en)[key];
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function readStorage(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }
    function writeStorage(key, value) {
        try {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        } catch { /* private window: kept for this visit only */ }
    }

    function dateText(seconds) {
        return new Date(seconds * 1000).toLocaleDateString(_lang === 'zh' ? 'zh-CN' : 'en-US',
            { year: 'numeric', month: 'short', day: 'numeric' });
    }

    // The error code and wait in an API answer's detail, as the backend sends them
    async function failure(res) {
        let detail = null;
        try { detail = (await res.json()).detail; } catch { /* not JSON */ }
        const code = detail && typeof detail === 'object' ? detail.error : null;
        const retry = Number(res.headers.get('Retry-After')) || (detail && detail.retryAfter) || 30;
        return { status: res.status, code, retry };
    }

    function errorText(err) {
        if (!err || err.status === 0) return t('errNetwork');
        if (err.status === 429 && err.code === 'busy') return t('errBusy');
        if (err.status === 429) return /** @type {(s: number) => string} */ (t('errRate'))(err.retry);
        if (err.code === 'closed') return t('errClosed');
        if (err.code === 'mode') return t('errMode');
        if (err.code === 'not_found' || err.code === 'no_profile') return t('errNotFound');
        if (err.code === 'render') return t('errRender');
        if (err.code === 'character') return t('errCharacter');
        if (err.code === 'afdian') return t('errAfdian');
        return t('errOther');
    }

    async function request(path, options = {}) {
        try {
            return await fetch(api(path), { cache: 'no-store', ...options });
        } catch {
            return null;
        }
    }

    function keyHeaders(extra = {}) {
        return _key ? { ...extra, 'X-Supporter-Key': _key } : extra;
    }

    function note(id, text) {
        const node = $(id);
        node.textContent = text || '';
        node.hidden = !text;
    }

    // An item's name in the page's language, from the catalog's {en, zh} or a lookup node's {en, ch}
    function nameOf(entry, short = false) {
        if (!entry) return '';
        if (entry.ch || (entry.en && typeof entry.en === 'object')) {
            const mine = _lang === 'zh' ? entry.ch : entry.en;
            const other = _lang === 'zh' ? entry.en : entry.ch;
            const pick = n => n && (short ? n.short || n.name : n.name || n.short);
            return pick(mine) || pick(other) || '';
        }
        if (short && entry.short) {
            const s = _lang === 'zh' ? entry.short.zh || entry.short.en : entry.short.en;
            if (s) return s;
        }
        return (_lang === 'zh' ? entry.zh || entry.en : entry.en) || '';
    }

    /* ===========================
       SUPPORTER
    =========================== */

    function renderSupporter() {
        const state = $('atlas-ig-sup-state');
        if (_supporter && _supporter.active) state.textContent = /** @type {(d: string) => string} */ (t('supActive'))(dateText(_supporter.expires));
        else if (_supporter) state.textContent = /** @type {(d: string) => string} */ (t('supExpired'))(dateText(_supporter.expires));
        else if (_plans.price) state.textContent = /** @type {(p: string) => string} */ (t('supNonePrice'))(_plans.price);
        else state.textContent = t('supNone');
        if (!_plans.payments && !_plans.page) state.textContent += ` ${t('supOff')}`;
        // the free way in, a note of its own at the foot of the card
        const free = $('atlas-ig-sup-free');
        free.hidden = Boolean(_supporter && _supporter.active);
        if (!free.hidden) {
            const title = document.createElement('strong');
            title.textContent = t('supFreeTitle');
            const link = document.createElement('a');
            link.href = '/atlas/players';
            link.textContent = t('supFreeLink');
            const body = document.createElement('span');
            body.append(t('supFreeBefore'), link, t('supFreeAfter'));
            free.replaceChildren(title, body);
        }

        // with payments off the button can only open the Afdian page: no month choice to carry
        const buy = $('atlas-ig-sup-buy');
        buy.hidden = !_plans.payments && !_plans.page;
        const months = $('atlas-ig-sup-months');
        months.hidden = !_plans.payments;
        months.replaceChildren(...(_plans.months || [1]).map(n => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'optimizer-segmented-btn' + (n === _months ? ' active' : '');
            btn.textContent = _plans.price
                ? /** @type {(n: number, total: string) => string} */ (t('monthsPrice'))(n, priceTimes(_plans.price, n))
                : /** @type {(n: number) => string} */ (t('months'))(n);
            btn.addEventListener('click', () => { _months = n; renderSupporter(); });
            return btn;
        }));
        $('atlas-ig-sup-buy-btn').textContent = _supporter ? t('renew') : t('buy');
        $('atlas-ig-sup-forget').hidden = !_key;
        renderWait();
        renderGate();
        renderControls();
    }

    // Locked, the supporter card stands alone where the generator would be; unlocked, it goes
    // under the controls, and the builder's catalog is fetched
    function renderGate() {
        const unlocked = Boolean(_supporter && _supporter.active);
        const gate = $('atlas-ig-gate');
        const tool = $('atlas-ig-tool');
        const card = $('atlas-ig-supporter');
        if (unlocked && card.parentElement !== $('atlas-ig-controls')) $('atlas-ig-controls').append(card);
        if (unlocked) loadCatalog();
        if (!unlocked && card.parentElement !== gate) gate.prepend(card);
        $('atlas-ig-gate-title').hidden = unlocked;
        gate.hidden = !_checked || unlocked;
        tool.hidden = !_checked || !unlocked;
    }

    function priceTimes(price, n) {
        return String(Math.round(Number(price) * n * 100) / 100);
    }

    function toggleMore(open) {
        const btn = $('atlas-ig-more-btn');
        const show = open === undefined ? btn.getAttribute('aria-expanded') !== 'true' : open;
        btn.setAttribute('aria-expanded', String(show));
        $('atlas-ig-more').hidden = !show;
        if (show) /** @type {HTMLInputElement} */ ($('atlas-ig-sup-key')).focus();
    }

    function renderWait() {
        const wait = $('atlas-ig-sup-wait');
        wait.replaceChildren();
        wait.hidden = !_claim;
        if (!_claim) return;
        wait.append(t('waiting'), ' ');
        const again = document.createElement('a');
        again.href = _claim.url;
        again.target = '_blank';
        again.rel = 'noopener';
        again.textContent = t('openAgain');
        const check = document.createElement('button');
        check.type = 'button';
        check.className = 'atlas-ig-link-btn';
        check.textContent = t('checkNow');
        check.addEventListener('click', () => pollClaim());
        wait.append(again, ' · ', check);
    }

    async function refreshSupporter() {
        if (!_key) { _supporter = null; _checked = true; renderSupporter(); return; }
        const res = await request('/atlas/api/supporter/me', { headers: keyHeaders() });
        _checked = true;
        if (res && res.ok) {
            _supporter = await res.json();
        } else if (res && res.status === 401) {
            // revoked (a newer key replaced it) or never valid
            setKey(null);
            _supporter = null;
        }
        renderSupporter();
    }

    function setKey(key) {
        _key = key;
        writeStorage(KEY_STORAGE, key);
    }

    function showKeyOnce(key) {
        $('atlas-ig-sup-key-text').textContent = key;
        $('atlas-ig-sup-key-once').hidden = false;
        $('atlas-ig-sup-key-copy').textContent = t('copy');
    }

    async function loadPlans() {
        const res = await request('/atlas/api/supporter/plans');
        if (res && res.ok) {
            const plans = await res.json();
            _plans = {
                payments: Boolean(plans.payments),
                months: Array.isArray(plans.months) ? plans.months : [1],
                page: typeof plans.page === 'string' && plans.page.startsWith('https://afdian.com/') ? plans.page : null,
                price: typeof plans.price === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(plans.price) ? plans.price : null,
            };
            if (!_plans.months.includes(_months)) _months = _plans.months[0] || 1;
        }
        renderSupporter();
    }

    async function buy() {
        if (!_plans.payments) {
            if (_plans.page) window.open(_plans.page, '_blank', 'noopener');
            return;
        }
        // opened now, inside the click, so the browser doesn't take it for a popup
        const tab = window.open('', '_blank');
        const res = await request('/atlas/api/supporter/claim', {
            method: 'POST',
            headers: keyHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ months: _months }),
        });
        if (!res || !res.ok) {
            if (tab) tab.close();
            $('atlas-ig-sup-state').textContent = errorText(res ? await failure(res) : null);
            return;
        }
        const claim = await res.json();
        _claim = { id: claim.id, secret: claim.secret, url: claim.url, created: Date.now() };
        writeStorage(CLAIM_STORAGE, JSON.stringify(_claim));
        if (tab) {
            tab.opener = null;
            tab.location.href = claim.url;
        }
        startPolling();
        renderWait();
    }

    function startPolling() {
        _pollUntil = Date.now() + CLAIM_POLL_FOR_MS;
        if (_pollTimer === null) _pollTimer = window.setInterval(() => {
            if (Date.now() > _pollUntil) stopPolling();
            else pollClaim();
        }, POLL_MS);
    }

    function stopPolling() {
        if (_pollTimer !== null) window.clearInterval(_pollTimer);
        _pollTimer = null;
    }

    async function pollClaim() {
        if (!_claim) return;
        const claim = _claim;
        const res = await request('/atlas/api/supporter/claim/status', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: claim.id, secret: claim.secret }),
        });
        if (!res) return;
        if (res.status === 404) {
            // the server has forgotten it (never paid within a week)
            dropClaim();
            return;
        }
        if (!res.ok) return;
        const status = await res.json();
        if (status.state !== 'paid') return;
        if (status.key) {
            setKey(status.key);
            showKeyOnce(status.key);
        }
        dropClaim();
        refreshSupporter();
    }

    function dropClaim() {
        _claim = null;
        writeStorage(CLAIM_STORAGE, null);
        stopPolling();
        renderWait();
    }

    async function useKey(e) {
        e.preventDefault();
        const input = /** @type {HTMLInputElement} */ ($('atlas-ig-sup-key'));
        const key = input.value.trim();
        if (!KEY_RE.test(key)) { $('atlas-ig-sup-state').textContent = t('badKey'); return; }
        const res = await request('/atlas/api/supporter/me', { headers: { 'X-Supporter-Key': key } });
        if (res && res.ok) {
            setKey(key);
            input.value = '';
            _supporter = await res.json();
            renderSupporter();
        } else {
            $('atlas-ig-sup-state').textContent = res && res.status === 401 ? t('unknownKey') : errorText(res ? await failure(res) : null);
        }
    }

    async function redeem(e) {
        e.preventDefault();
        const input = /** @type {HTMLInputElement} */ ($('atlas-ig-sup-order'));
        const order = input.value.trim();
        if (!/^[0-9]{10,40}$/.test(order)) { $('atlas-ig-sup-state').textContent = t('badOrder'); return; }
        const res = await request('/atlas/api/supporter/redeem', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order }),
        });
        if (res && res.ok) {
            const got = await res.json();
            setKey(got.key);
            showKeyOnce(got.key);
            input.value = '';
            refreshSupporter();
        } else {
            const err = res ? await failure(res) : null;
            $('atlas-ig-sup-state').textContent = err && err.code === 'order' ? t('badOrder') : errorText(err);
        }
    }


    /* ===========================
       SOURCES
    =========================== */

    function current() {
        return _shown[_source];
    }

    function setSource(source) {
        _source = SOURCES.includes(source) ? source : 'player';
        writeStorage(SOURCE_STORAGE, _source);
        document.querySelectorAll('[data-ig-source]').forEach(node => {
            const on = /** @type {HTMLElement} */ (node).dataset.igSource === _source;
            node.classList.toggle('active', on);
            node.setAttribute('aria-selected', String(on));
        });
        document.querySelectorAll('[data-ig-pane]').forEach(node => {
            /** @type {HTMLElement} */ (node).hidden = /** @type {HTMLElement} */ (node).dataset.igPane !== _source;
        });
        if (_source === 'preset') renderPresets();
        if (_source === 'custom') { closePicker(); renderParts(); }
        note('atlas-ig-character-status', '');
        note('atlas-ig-generate-note', '');
        // a draw still running is the tab left's: dropped, and this tab's own picture goes up
        _drawSeq++;
        _drawing = false;
        const kept = _pictures[_source];
        _drawn = kept ? kept.drawn : null;
        if (kept) showPicture(kept.url, kept.name);
        else clearPicture();
        const shown = current();
        _hand = shown ? shown.full3d.hand || null : null;
        _pose = 'default';
        fillHands();
        fillPoses();
        renderCurrent();
        renderControls();
        // its character drawn now, if it never was or the settings changed meanwhile
        if (shown && wanted() !== _drawn) generate();
    }

    // The footer under the sources: who's on show, and the button that takes it into the builder
    function renderCurrent() {
        const shown = current();
        $('atlas-ig-current').textContent = shown ? /** @type {(n: string) => string} */ (t('current'))(shown.label()) : '';
        $('atlas-ig-customize').hidden = !shown || !shown.build || !_catalog;
        $('atlas-ig-preview-name').textContent = shown ? shown.label() : '';
    }

    // A source has a new character: its selects start over and its picture is drawn
    function shownChanged(source) {
        if (source !== _source) return;
        const shown = current();
        _hand = shown ? shown.full3d.hand || null : null;
        _pose = 'default';
        fillHands();
        fillPoses();
        renderCurrent();
        renderControls();
        generate();
    }

    // A part tree as the server takes it, without the names, icons and stats a lookup adds
    function stripTree(node) {
        /** @type {any} */
        const out = {
            slot: node.slot,
            tpl: node.tpl,
            children: (node.children || [])
                .filter(c => c && typeof c.tpl === 'string' && typeof c.slot === 'string')
                .map(stripTree),
        };
        if (typeof node.on === 'boolean') out.on = node.on;
        return out;
    }

    function characterBody(build) {
        /** @type {Record<string, any>} */
        const weapons = {};
        for (const slot of WEAPONS) {
            const w = build.weapons[slot];
            if (w) weapons[slot] = w.build ? { build: w.build } : { tree: stripTree(w.tree) };
        }
        return {
            head: build.head,
            body: build.body,
            feet: build.feet,
            gear: GEAR.map(slot => build.gear[slot]).filter(Boolean).map(stripTree),
            weapons,
        };
    }

    // A 401 or 403 means the key went bad while the page was open: back to the gate
    function keyTrouble(err) {
        if (err && err.status === 401) {
            setKey(null);
            _supporter = null;
            renderSupporter();
            $('atlas-ig-sup-state').textContent = t('unknownKey');
            return true;
        }
        if (err && err.status === 403) { refreshSupporter(); return true; }
        return false;
    }

    // The character's spec (/atlas/api/image-gen/character), or null with the reason shown
    async function makeCharacter(build) {
        const res = await request('/atlas/api/image-gen/character', {
            method: 'POST',
            headers: keyHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(characterBody(build)),
        });
        if (res && res.ok) {
            note('atlas-ig-character-status', '');
            return res.json();
        }
        const err = res ? await failure(res) : null;
        if (!keyTrouble(err)) note('atlas-ig-character-status', errorText(err));
        return null;
    }

    /* ===========================
       CATALOG
    =========================== */

    async function loadCatalog() {
        if (_catalogAsked) return;
        _catalogAsked = true;
        const res = await request('/atlas/api/image-gen/catalog', { cache: 'default' });
        if (!res || !res.ok) {
            _catalogAsked = false;
            note('atlas-ig-character-status', errorText(res ? await failure(res) : null));
            return;
        }
        _catalog = await res.json();
        _byTpl = new Map();
        for (const rows of [...Object.values(_catalog.gear || {}), _catalog.melee || []]) {
            for (const row of rows) _byTpl.set(row.tpl, row);
        }
        if (_source === 'preset') renderPresets();
        if (_source === 'custom') renderParts();
        renderCurrent();
        renderControls();
    }

    function loadingLine() {
        return el('p', 'atlas-ig-empty-line', t('catalogLoading'));
    }

    function matches(query, ...texts) {
        return !query || texts.some(text => String(text || '').toLowerCase().includes(query));
    }

    /* ===========================
       PLAYER
    =========================== */

    // The lookup's game mode switch, starting from the header's mode: a closed one (a season that
    // ended) stays on it greyed out
    function renderModes() {
        const modes = /** @type {Record<string, string>} */ (t('modes'));
        document.querySelectorAll('[data-ig-mode]').forEach(node => {
            const b = /** @type {HTMLButtonElement} */ (node);
            const key = b.dataset.igMode || '';
            b.textContent = modes[key] || key;
            b.classList.toggle('active', key === _mode);
            // the modes players can't be looked up in now (MODES, as the players page has them)
            b.disabled = !MODES.includes(key);
            b.title = CLOSED.includes(key) ? t('seasonClosed') : '';
        });
        /** @type {HTMLInputElement} */ ($('atlas-ig-player')).placeholder = t('playerPlaceholder');
    }

    // A mode picked here is this lookup's alone: the header's switch stays as it was (it still
    // sets this one when it's clicked), and the player on show is looked up in it
    function pickMode(mode) {
        if (mode === _mode || !MODES.includes(mode)) return;
        _mode = mode;
        renderModes();
        if (_playerId && _source === 'player') load(_playerId);
    }

    async function find(e) {
        e.preventDefault();
        const value = /** @type {HTMLInputElement} */ ($('atlas-ig-player')).value.trim();
        $('atlas-ig-player-choices').hidden = true;
        // digits are an account ID, anything else a nickname, as on the players page
        if (ACCOUNT_RE.test(value)) { load(value); return; }
        if (!NICKNAME_RE.test(value)) { note('atlas-ig-player-status', t('badQuery')); return; }
        const seq = ++_lookupSeq;
        note('atlas-ig-player-status', t('searching'));
        const res = await request(`/atlas/api/lookup/search?nickname=${encodeURIComponent(value)}&mode=${_mode}`);
        if (seq !== _lookupSeq) return;
        if (!res || !res.ok) { note('atlas-ig-player-status', errorText(res ? await failure(res) : null)); return; }
        const players = ((await res.json()).players || []).filter(p => p && ACCOUNT_RE.test(String(p.accountId)));
        if (!players.length) { note('atlas-ig-player-status', t('noPlayers')); return; }
        if (players.length === 1) { load(String(players[0].accountId)); return; }
        note('atlas-ig-player-status', t('pick'));
        const choices = $('atlas-ig-player-choices');
        choices.replaceChildren(...players.map(p => {
            const btn = el('button', 'atlas-set-item atlas-ig-item');
            btn.type = 'button';
            btn.append(el('span', 'atlas-ig-item-name', String(p.nickname)));
            if (p.level != null) btn.append(el('span', 'atlas-ig-item-meta', String(p.level)));
            btn.addEventListener('click', () => { choices.hidden = true; load(String(p.accountId)); });
            return btn;
        }));
        choices.hidden = false;
    }

    // The player as the custom builder takes it: their outfit, worn gear and weapons
    function playerBuild(data) {
        const look = data.customization || {};
        const slots = Array.isArray(data.slots) ? data.slots : [];
        /** @type {any} */
        const build = { head: look.head, body: look.body, feet: look.feet, gear: {}, weapons: {} };
        if (typeof look.hands === 'string') build.hands = look.hands;
        for (const node of slots) {
            if (!node || typeof node.tpl !== 'string') continue;
            if (GEAR.includes(node.slot)) build.gear[node.slot] = stripTree(node);
            if (WEAPONS.includes(node.slot)) build.weapons[node.slot] = { tree: stripTree(node), names: { en: node.en, ch: node.ch } };
        }
        return typeof build.head === 'string' && typeof build.body === 'string' && typeof build.feet === 'string' ? build : null;
    }

    async function load(accountId) {
        const seq = ++_lookupSeq;
        note('atlas-ig-player-status', t('loading'));
        const mode = _mode;
        const res = await request(`/atlas/api/lookup?accountId=${accountId}&mode=${mode}`);
        if (seq !== _lookupSeq) return;
        if (!res || !res.ok) { note('atlas-ig-player-status', errorText(res ? await failure(res) : null)); return; }
        const data = await res.json();
        const full3d = data.character && data.character.full3d;
        if (!full3d || typeof full3d.spec !== 'string') { note('atlas-ig-player-status', t('noCharacter')); return; }
        note('atlas-ig-player-status', '');
        _playerId = accountId;
        const nickname = String(data.nickname || accountId);
        _shown.player = { full3d, label: () => nickname, build: playerBuild(data), slots: data.slots || [], free: true };
        shownChanged('player');
    }

    /* ===========================
       PRESETS
    =========================== */

    function presetOf(id) {
        return _catalog ? (_catalog.presets || []).find(p => p.id === id) : null;
    }

    function renderPresets() {
        const list = $('atlas-ig-preset-list');
        if (!_catalog) { list.replaceChildren(loadingLine()); renderVariants(); return; }
        const query = /** @type {HTMLInputElement} */ ($('atlas-ig-preset-find')).value.trim().toLowerCase();
        const nodes = [];
        for (const group of GROUPS) {
            const rows = (_catalog.presets || []).filter(p => p.group === group && matches(query, p.en, p.zh));
            if (!rows.length) continue;
            nodes.push(el('div', 'atlas-section-title atlas-ig-group', t('groups')[group]));
            for (const p of rows) {
                const btn = el('button', 'atlas-set-item atlas-ig-item' + (_preset && _preset.id === p.id ? ' active' : ''));
                btn.type = 'button';
                // its variants show in the switch under the list once it's picked
                btn.append(el('span', 'atlas-ig-item-name', nameOf(p)));
                btn.addEventListener('click', () => pickPreset(p.id, 'default'));
                nodes.push(btn);
            }
        }
        // the traders, then the cutscenes' characters, drawn whole from their own models (no
        // Randomize); a character's other versions (bloodied, another rig) show in the switch
        // under the list once it's picked, not as rows of their own
        const found = (_catalog.traders || []).filter(tr => !tr.parent && matches(query, tr.en, tr.zh));
        const picked = _trader ? traderRoot(_trader) : null;
        for (const [group, rows] of [['trader', found.filter(tr => !tr.group)], ['cutscene', found.filter(tr => tr.group === 'cutscene')]]) {
            if (!rows.length) continue;
            nodes.push(el('div', 'atlas-section-title atlas-ig-group', t('groups')[group]));
            for (const tr of rows) {
                const btn = el('button', 'atlas-set-item atlas-ig-item' + (picked === tr.id ? ' active' : ''));
                btn.type = 'button';
                btn.append(el('span', 'atlas-ig-item-name', nameOf(tr)));
                btn.addEventListener('click', () => pickTrader(tr.id));
                nodes.push(btn);
            }
        }
        if (!nodes.length) nodes.push(el('p', 'atlas-ig-empty-line', t('noMatches')));
        list.replaceChildren(...nodes);
        renderVariants();
    }

    // Under the list once a preset is picked: its variants (where it has more than one) and Randomize
    function traderOf(id) {
        return _catalog ? (_catalog.traders || []).find(x => x.id === id) : null;
    }

    // the character a version belongs to (itself where it's no one's version)
    function traderRoot(id) {
        const tr = traderOf(id);
        return tr && tr.parent ? tr.parent : id;
    }

    function renderVariants() {
        const p = _preset && presetOf(_preset.id);
        const root = _trader && traderOf(traderRoot(_trader));
        const versions = root ? [root, ...(_catalog.traders || []).filter(x => x.parent === root.id)] : [];
        const row = $('atlas-ig-variant-row');
        row.hidden = !p && versions.length < 2;
        const variants = $('atlas-ig-variants');
        const variationRow = $('atlas-ig-variation-row');
        const field = $('atlas-ig-variation-field');
        const select = /** @type {HTMLSelectElement} */ ($('atlas-ig-variation'));
        select.setAttribute('aria-label', t('variation'));
        if (!p || !_preset) {
            // a cutscene character's versions, in the box the presets' variations use; there's
            // nothing to roll for them
            variants.hidden = true;
            variationRow.hidden = versions.length < 2;
            field.hidden = false;
            $('atlas-ig-randomize').hidden = true;
            select.replaceChildren(...versions.map(v => option(v.id,
                v.version ? (_lang === 'zh' ? v.version.zh || v.version.en : v.version.en) : t('versionDefault'),
                v.id === _trader)));
            return;
        }
        $('atlas-ig-randomize').hidden = false;
        const chosen = _preset.variant;
        variants.hidden = p.variants.length < 2;
        variants.replaceChildren(...p.variants.map(v => {
            const btn = el('button', 'optimizer-segmented-btn' + (v.id === chosen ? ' active' : ''), nameOf(v));
            btn.type = 'button';
            btn.addEventListener('click', () => pickPreset(p.id, v.id));
            return btn;
        }));
        variationRow.hidden = false;
        const variant = p.variants.find(v => v.id === chosen);
        const count = variant && Number.isInteger(variant.variations) ? variant.variations : 0;
        field.hidden = !count;
        const options = [option('0', t('presetLook'), _preset.variation === 0)];
        for (let n = 1; n <= count; n++) options.push(option(String(n), `${t('variation')} ${n}`, _preset.variation === n));
        // after Randomize the box says so, until a look is picked from it
        if (_preset.variation === 'rolled') options.unshift(option('rolled', t('rolled'), true));
        select.replaceChildren(...options);
    }

    function presetBuild(variant) {
        /** @type {any} */
        const build = { head: variant.head, body: variant.body, feet: variant.feet, gear: {}, weapons: {} };
        if (typeof variant.hands === 'string') build.hands = variant.hands;
        if (variant.handsFrom === 'top') build.handsFrom = 'top';
        for (const tree of variant.gear || []) build.gear[tree.slot] = tree;
        for (const [slot, tree] of Object.entries(variant.weapons || {})) build.weapons[slot] = { tree };
        return build;
    }

    async function pickPreset(id, variantId) {
        const p = presetOf(id);
        const variant = p && p.variants.find(v => v.id === variantId);
        if (!p || !variant) return;
        _preset = { id, variant: variantId, variation: 0 };
        _trader = null;
        renderPresets();
        const build = presetBuild(variant);
        $('atlas-ig-busy').hidden = false;
        const full3d = await makeCharacter(build);
        if (!_preset || _preset.id !== id || _preset.variant !== variantId || _preset.variation !== 0) return;
        if (!full3d) { $('atlas-ig-busy').hidden = true; return; }
        // the preset's guns are named by the server
        for (const w of full3d.weapons || []) if (build.weapons[w.slot]) build.weapons[w.slot].names = { en: w.en, zh: w.zh };
        const label = () => variant.id === 'default' ? nameOf(p) : `${nameOf(p)} (${nameOf(variant)})`;
        _shown.preset = { full3d, label, build, slots: [] };
        shownChanged('preset');
    }

    // A trader, made into a character by the server from their own model
    async function pickTrader(id) {
        const tr = traderOf(id);
        if (!tr) return;
        _trader = id;
        _preset = null;
        renderPresets();
        $('atlas-ig-busy').hidden = false;
        const res = await request('/atlas/api/image-gen/trader', {
            method: 'POST',
            headers: keyHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ trader: id }),
        });
        if (_trader !== id) return;
        if (!res || !res.ok) {
            $('atlas-ig-busy').hidden = true;
            const err = res ? await failure(res) : null;
            if (!keyTrouble(err)) note('atlas-ig-character-status', errorText(err));
            return;
        }
        note('atlas-ig-character-status', '');
        const full3d = await res.json();
        if (_trader !== id) return;
        // no build: a trader can't be taken into the builder, and has no first-person hands
        _shown.preset = { full3d, label: () => nameOf(tr), build: null, slots: [], trader: true };
        shownChanged('preset');
    }

    // The preset dressed at random, the way the game generates the bot in raid (the server rolls it)
    function randomize() {
        return roll('rolled');
    }

    // The preset as one of its numbered variations: a roll from a fixed seed, the same every time
    function pickVariation(n) {
        if (!_preset) return;
        if (!n) { pickPreset(_preset.id, _preset.variant); return; }
        roll(n);
    }

    async function roll(variation) {
        if (!_preset) return;
        const { id, variant: variantId } = _preset;
        const p = presetOf(id);
        const variant = p && p.variants.find(v => v.id === variantId);
        if (!p || !variant) return;
        _preset = { id, variant: variantId, variation };
        renderVariants();
        const btn = /** @type {HTMLButtonElement} */ ($('atlas-ig-randomize'));
        btn.disabled = true;
        $('atlas-ig-busy').hidden = false;
        const res = await request('/atlas/api/image-gen/random', {
            method: 'POST',
            headers: keyHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ preset: id, variant: variantId, ...(variation === 'rolled' ? {} : { variation }) }),
        });
        btn.disabled = false;
        if (!_preset || _preset.id !== id || _preset.variant !== variantId || _preset.variation !== variation) return;
        if (!res || !res.ok) {
            $('atlas-ig-busy').hidden = true;
            const err = res ? await failure(res) : null;
            if (!keyTrouble(err)) note('atlas-ig-character-status', errorText(err));
            return;
        }
        note('atlas-ig-character-status', '');
        const { build: rolled, ...full3d } = await res.json();
        // a roll names no hands: the catalog's for its upper body, else the preset's own
        const build = presetBuild({ hands: variant.hands, handsFrom: variant.handsFrom, ...rolled });
        for (const w of full3d.weapons || []) if (build.weapons[w.slot]) build.weapons[w.slot].names = { en: w.en, zh: w.zh };
        const label = () => `${variant.id === 'default' ? nameOf(p) : `${nameOf(p)} (${nameOf(variant)})`} · ${variation === 'rolled' ? t('rolled') : `${t('variation')} ${variation}`}`;
        _shown.preset = { full3d, label, build, slots: [] };
        shownChanged('preset');
    }

    /* ===========================
       CUSTOM
    =========================== */

    // Into the builder: the player or preset on show, as it is
    function customize() {
        const shown = current();
        if (!shown || !shown.build) return;
        _custom = JSON.parse(JSON.stringify(shown.build));
        const from = shown.label;
        _customFrom = from;
        _customDirty = false;
        saveCustom();
        _shown.custom = { full3d: shown.full3d, label: () => t('customName'), build: null, slots: shown.slots };
        // the same character: its picture goes along, not drawn again
        const kept = _pictures[_source];
        _pictures.custom = kept ? { ...kept } : null;
        setSource('custom');
    }

    // The builder's character as it was last left, kept with the name it started from
    function saveCustom() {
        if (!_custom) return;
        const from = typeof _customFrom === 'function' ? _customFrom() : _customFrom;
        writeStorage(CUSTOM_STORAGE, JSON.stringify({ build: _custom, from: from || null }));
    }

    // The kept character, if the catalog still has its outfit; gear the catalog no longer
    // has is left off, and the server checks the rest when it's made into a spec
    function restoreCustom() {
        let saved;
        try { saved = JSON.parse(readStorage(CUSTOM_STORAGE) || 'null'); } catch { saved = null; }
        const build = saved && saved.build;
        if (!build || typeof build !== 'object' || !build.gear || !build.weapons) return false;
        const known = (key, id) => (_catalog.outfits[key] || []).some(r => r.id === id);
        if (!OUTFIT.every(([part, key]) => known(key, build[part]))) return false;
        for (const slot of Object.keys(build.gear)) {
            if (!GEAR.includes(slot) || !build.gear[slot] || !_byTpl.has(build.gear[slot].tpl)) delete build.gear[slot];
        }
        for (const slot of Object.keys(build.weapons)) if (!WEAPONS.includes(slot)) delete build.weapons[slot];
        _custom = build;
        const from = typeof saved.from === 'string' ? saved.from : null;
        _customFrom = from ? () => from : null;
        _customDirty = true;
        return true;
    }

    // A first character for the builder: the one kept from last time, else the USEC preset
    function ensureCustom() {
        if (_custom || !_catalog) return;
        if (restoreCustom()) return;
        const usec = presetOf('pmcusec') || (_catalog.presets || [])[0];
        if (!usec) return;
        _custom = presetBuild(JSON.parse(JSON.stringify(usec.variants[0])));
        _customFrom = () => nameOf(usec);
        _customDirty = true;
    }

    // The empty head a body that carries the face goes with (Shturman's, Tagilla's), or null
    function fixedHead(body) {
        const row = _catalog && (_catalog.outfits.bodies || []).find(r => r.id === body);
        return row && row.head ? row.head : null;
    }

    function outfitArt(part, id) {
        if (!id) return null;
        return part === 'head' ? `${HEAD_ART}${id}.webp` : `${CLOTHING_ART}${id}.webp`;
    }

    // An icon in its box; one that fails to load (no artwork yet) leaves the box empty
    function iconBox(className, url) {
        const box = el('span', className);
        if (url) {
            const img = /** @type {HTMLImageElement} */ (el('img'));
            img.src = url;
            img.alt = '';
            img.loading = 'lazy';
            img.addEventListener('error', () => img.remove());
            box.append(img);
        }
        return box;
    }

    function outfitName(key, id) {
        const row = _catalog && (_catalog.outfits[key] || []).find(r => r.id === id);
        return row ? nameOf(row) : id || '';
    }

    // A weapon's catalog entry (a gun's with its factory preset's icon, or a melee weapon's),
    // whether it came as a tree or as a build code
    function weaponEntry(w) {
        const tpl = w && (w.tree ? w.tree.tpl : w.build && w.build.g);
        if (!tpl || !_catalog) return null;
        return (_catalog.guns || {})[tpl] || _byTpl.get(tpl) || null;
    }

    function weaponLabel(slot, w) {
        if (w.names) return nameOf(w.names);
        const entry = weaponEntry(w);
        if (entry) return nameOf(entry);
        return w.build ? t('fromCode') : w.tree ? w.tree.tpl : slot;
    }

    // One row of the builder; a locked one (a head the body carries) shows why and opens nothing
    function partRow(part, value, icon, locked = '', depth = 0) {
        const btn = /** @type {HTMLButtonElement} */ (el('button', 'atlas-ig-part' + (locked ? ' is-locked' : '') + (depth ? ' is-attach' : '')));
        btn.type = 'button';
        btn.dataset.part = part;
        if (depth) btn.style.setProperty('--depth', String(depth));
        btn.disabled = Boolean(locked);
        const text = el('span', 'atlas-ig-part-text');
        const shown = locked || value || t('none');
        text.append(el('span', 'atlas-ig-label', partTitle(part)), el('span', 'atlas-ig-part-value' + (value && !locked ? '' : ' is-none'), shown));
        btn.append(iconBox('atlas-ig-part-icon', locked ? null : icon), text);
        if (!locked) {
            btn.append(el('span', 'atlas-ig-part-go', '›'));
            btn.addEventListener('click', () => openPicker(part));
        }
        return btn;
    }

    function renderParts() {
        const box = $('atlas-ig-parts');
        if (!_catalog) { box.replaceChildren(loadingLine()); return; }
        ensureCustom();
        if (!_custom) { box.replaceChildren(); return; }
        const nodes = [];
        // where it started from, and how to take a piece off (a long press under a finger)
        const notes = el('div', 'atlas-ig-notes');
        if (_customFrom) notes.append(el('p', 'atlas-ig-hint', /** @type {(n: string) => string} */ (t('customizing'))(_customFrom())));
        const touch = EFTForge.shell && EFTForge.shell.input().coarse;
        notes.append(el('p', 'atlas-ig-hint atlas-ig-remove-hint', /** @type {string} */ (t(touch ? 'removeHintTouch' : 'removeHint'))));
        nodes.push(notes);
        const section = (title, rows) => {
            nodes.push(el('div', 'atlas-section-title atlas-ig-group', title));
            const wrap = el('div', 'atlas-ig-part-list');
            wrap.append(...rows);
            nodes.push(wrap);
        };
        const faced = Boolean(fixedHead(_custom.body));
        section(t('sectionOutfit'), OUTFIT.map(([part, key]) =>
            partRow(part, outfitName(key, _custom[part]), outfitArt(part, _custom[part]), part === 'head' && faced ? t('inBody') : '')));
        section(t('sectionGear'), GEAR.flatMap(slot => {
            const tree = _custom.gear[slot];
            const entry = tree && _byTpl.get(tree.tpl);
            const row = partRow(slot, tree ? (entry ? nameOf(entry) : tree.tpl) : null, entry ? entry.icon : null);
            // a helmet's attachment slots under it, and the slots of what's in them
            return slot === 'Headwear' && tree ? [row, ...attachmentRows(slot, tree, 1)] : [row];
        }));
        section(t('sectionWeapons'), WEAPONS.map(slot => {
            const w = _custom.weapons[slot];
            const entry = weaponEntry(w);
            return partRow(slot, w ? weaponLabel(slot, w) : null, entry ? entry.icon : null);
        }));
        box.replaceChildren(...nodes);
        applyFlash();
    }

    function openPicker(part) {
        _picking = part;
        stopFlash();
        $('atlas-ig-auto').hidden = true;
        $('atlas-ig-parts').hidden = true;
        $('atlas-ig-picker').hidden = false;
        $('atlas-ig-picker-title').textContent = partTitle(part);
        const gun = GUNS.includes(part);
        $('atlas-ig-picker-find-wrap').hidden = gun;
        $('atlas-ig-picker-list').hidden = gun;
        if (gun) $('atlas-ig-picker-filters').hidden = true;
        $('atlas-ig-code').hidden = !gun;
        if (gun) {
            const input = /** @type {HTMLInputElement} */ ($('atlas-ig-code-input'));
            input.value = '';
            note('atlas-ig-code-status', '');
            $('atlas-ig-code-remove').hidden = !_custom.weapons[part];
            input.focus();
        } else {
            const input = /** @type {HTMLInputElement} */ ($('atlas-ig-picker-find'));
            input.value = '';
            renderPicker();
            input.focus();
        }
    }

    function closePicker() {
        _picking = null;
        $('atlas-ig-auto').hidden = false;
        $('atlas-ig-picker').hidden = true;
        $('atlas-ig-parts').hidden = false;
    }

    function sidesText(sides) {
        const names = t('sides');
        return (sides || []).map(s => names[s] || s).join(' · ');
    }

    function renderPicker() {
        const part = _picking;
        if (!part || !_catalog || !_custom) return;
        const query = /** @type {HTMLInputElement} */ ($('atlas-ig-picker-find')).value.trim().toLowerCase();
        const outfit = OUTFIT.find(([p]) => p === part);
        /** @type {{ id: string | null, name: string, short?: string, meta?: string, image?: string | null }[]} */
        let rows;
        let chosen;
        // the filters this picker has, each with what it keeps: an outfit's preset groups, a gear
        // slot's armored and plain pieces
        /** @type {{ key: string, label: string, keep: (r: any) => boolean }[]} */
        let filters = [];
        if (isAttach(part)) {
            // a helmet attachment slot: every part tarkov.db says fits it
            const spot = attachmentSpot(part);
            const parts = _catalog.attachments || {};
            rows = [{ id: null, name: t('none') }, ...(spot ? spot.slot.allowed : []).filter(tpl => parts[tpl])
                .map(tpl => ({ id: tpl, name: nameOf(parts[tpl]), short: nameOf(parts[tpl], true), image: parts[tpl].image || parts[tpl].icon }))
                .filter(r => matches(query, r.name, r.short))];
            const on = spot && spot.child;
            chosen = on ? on.tpl : null;
        } else if (outfit) {
            // an empty head is never offered on its own: it comes with the body that carries the face
            const pool = (_catalog.outfits[outfit[1]] || []).filter(r => !r.hidden);
            const names = t('groups');
            filters = GROUPS.filter(g => pool.some(r => (r.groups || []).includes(g)))
                .map(g => ({ key: g, label: names[g] || g, keep: r => (r.groups || []).includes(g) }));
            rows = pool.filter(filterKeep(part, filters))
                .map(r => ({ id: r.id, name: nameOf(r), meta: sidesText(r.side), image: outfitArt(part, r.id) }));
            chosen = _custom[part];
        } else {
            const pool = part === 'Scabbard' ? _catalog.melee || [] : (_catalog.gear || {})[part] || [];
            const split = t('armorSplit')[part];
            if (split && pool.some(r => r.armored) && pool.some(r => !r.armored)) {
                filters = [
                    { key: 'armored', label: split[0], keep: r => Boolean(r.armored) },
                    { key: 'plain', label: split[1], keep: r => !r.armored },
                ];
            }
            rows = [{ id: null, name: t('none') },
                ...pool.filter(filterKeep(part, filters))
                    .map(r => ({ id: r.tpl, name: nameOf(r), short: nameOf(r, true), image: r.image || r.icon }))];
            const have = part === 'Scabbard' ? _custom.weapons.Scabbard && _custom.weapons.Scabbard.tree : _custom.gear[part];
            chosen = have ? have.tpl : null;
        }
        if (!isAttach(part)) rows = rows.filter(r => r.id === null ? !query : matches(query, r.name, r.short, r.meta));
        else if (query) rows = rows.filter(r => r.id !== null);
        // the outfit's art fills its card; gear and knives sit in it as Arena's cards have them
        const fill = outfit ? ' is-outfit' : '';
        // Arena's item cards: the short name top right, the big picture under it, the full name
        // on hover
        const nodes = rows.map(r => {
            const btn = el('button', 'arena-icard atlas-ig-tile' + fill + (r.id === chosen ? ' is-current' : '') + (r.id ? '' : ' is-none'));
            btn.type = 'button';
            btn.title = r.name;
            btn.dataset.pick = r.id || '';
            const head = el('span', 'arena-wcard-head');
            const short = el('span', 'slot-shortname');
            short.innerHTML = shortNameHtml(r.short || r.name);
            head.append(short);
            if (r.meta) head.append(el('span', 'arena-wcard-cal', r.meta));
            btn.append(head);
            if (r.image) {
                const img = /** @type {HTMLImageElement} */ (el('img', 'arena-icard-img'));
                img.src = r.image;
                img.alt = '';
                img.loading = 'lazy';
                img.decoding = 'async';
                img.draggable = false;
                img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
                btn.append(img);
            }
            btn.addEventListener('click', () => choose(part, r.id));
            return btn;
        });
        if (!nodes.length) nodes.push(el('p', 'atlas-ig-empty-line', t('noMatches')));
        $('atlas-ig-picker-list').replaceChildren(...nodes);
        renderFilters(part, filters);
    }

    // What the picker's filter keeps; a filter this picker no longer has falls back to all
    function filterKeep(part, filters) {
        const on = filters.find(f => f.key === _pickFilter[part]);
        return on ? on.keep : () => true;
    }

    function renderFilters(part, filters) {
        const box = $('atlas-ig-picker-filters');
        box.hidden = !filters.length;
        if (!filters.length) { box.replaceChildren(); return; }
        const on = filters.some(f => f.key === _pickFilter[part]) ? _pickFilter[part] : null;
        const chip = (key, label) => {
            const btn = el('button', 'atlas-ig-filter' + (key === on ? ' active' : ''), label);
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(key === on));
            btn.addEventListener('click', () => {
                if (key === on) return;
                if (key) _pickFilter[part] = key;
                else delete _pickFilter[part];
                renderPicker();
                $('atlas-ig-picker-list').scrollTop = 0;
            });
            return btn;
        };
        box.replaceChildren(chip(null, /** @type {string} */ (t('filterAll'))), ...filters.map(f => chip(f.key, f.label)));
    }

    /* A helmet attachment's row and picker are named by its path: the gear slot, then each
       attachment slot down to it, as "Headwear>mod_nvg>mod_nvg" */
    const ATTACH_SEP = '>';
    function isAttach(part) { return part.includes(ATTACH_SEP); }

    // A row's title: the slot's name, or an attachment slot's as tarkov.db names it (Shroud, Mount)
    function partTitle(part) {
        if (!isAttach(part)) return t('parts')[part];
        const spot = attachmentSpot(part);
        return spot ? spot.slot.name : part.split(ATTACH_SEP).pop();
    }

    // Where an attachment path points: the node holding the slot, the slot as the catalog has
    // it and what's in it now; null once the path no longer leads anywhere
    function attachmentSpot(part) {
        if (!_custom || !_catalog) return null;
        const [gear, ...path] = part.split(ATTACH_SEP);
        let node = _custom.gear[gear];
        for (const slot of path.slice(0, -1)) {
            node = node && (node.children || []).find(c => c.slot === slot);
        }
        if (!node) return null;
        const name = path[path.length - 1];
        const slot = ((_catalog.attachSlots || {})[node.tpl] || []).find(r => r.slot === name);
        if (!slot) return null;
        return { node, slot, child: (node.children || []).find(c => c.slot === name) || null };
    }

    function attachmentRows(prefix, node, depth) {
        if (depth > 4) return [];
        const parts = _catalog.attachments || {};
        return ((_catalog.attachSlots || {})[node.tpl] || []).flatMap(slot => {
            const path = prefix + ATTACH_SEP + slot.slot;
            const child = (node.children || []).find(c => c.slot === slot.slot);
            const entry = child && parts[child.tpl];
            const row = partRow(path, child ? (entry ? nameOf(entry) : child.tpl) : null, entry ? entry.icon : null, '', depth);
            return child ? [row, ...attachmentRows(path, child, depth + 1)] : [row];
        });
    }

    // Puts a part in an attachment slot (switched on, a face shield down, as a helmet's own
    // parts are), or empties it with null; what was in the slot goes with everything on it
    function chooseAttachment(part, id) {
        const spot = attachmentSpot(part);
        if (!spot) return;
        spot.node.children = (spot.node.children || []).filter(c => c.slot !== spot.slot.slot);
        if (id) spot.node.children.push({ slot: spot.slot.slot, tpl: id, children: [], on: true });
        customChanged(part, id ? 'install' : 'remove');
    }

    // What a worn piece comes with in game (a helmet's armor and visor, a vest's soft armor and
    // plates), on it as the game puts it; a helmet's are switched on (its visor down), as a
    // rolled bot wears them
    function defaultParts(part, id) {
        const row = ((_catalog.gear || {})[part] || []).find(r => r.tpl === id);
        return ((row && row.parts) || []).map(p => ({
            slot: p.slot, tpl: p.tpl, children: [], ...(part === 'Headwear' ? { on: true } : {}),
        }));
    }

    function choose(part, id) {
        if (isAttach(part)) { chooseAttachment(part, id); return; }
        if (part === 'body') {
            // a body that carries the face takes its empty head; leaving one brings the last real head back
            const fixed = fixedHead(id);
            const wasFixed = fixedHead(_custom.body);
            if (fixed) {
                if (!wasFixed) _custom.lastHead = _custom.head;
                _custom.head = fixed;
            } else if (wasFixed) {
                const heads = (_catalog.outfits.heads || []).filter(r => !r.hidden);
                _custom.head = _custom.lastHead || (heads[0] && heads[0].id);
            }
        }
        if (OUTFIT.some(([p]) => p === part)) _custom[part] = id;
        else if (part === 'Scabbard') {
            if (id) _custom.weapons.Scabbard = { tree: { slot: 'Scabbard', tpl: id, children: [] } };
            else delete _custom.weapons.Scabbard;
        } else if (id) _custom.gear[part] = { slot: part, tpl: id, children: defaultParts(part, id) };
        else delete _custom.gear[part];
        customChanged(part, id ? 'install' : 'remove');
    }

    function renderAuto() {
        const btn = $('atlas-ig-auto');
        btn.classList.toggle('active', _auto);
        btn.setAttribute('aria-pressed', String(_auto));
    }

    function customChanged(part = null, flash = 'install') {
        _customDirty = true;
        saveCustom();
        closePicker();
        renderParts();
        if (part) flashPart(part, flash);
        // generate makes the character into a spec first, so it stands in for refreshCustom
        if (_auto && _source === 'custom') generate();
        else refreshCustom();
    }

    // EFTForge's slot flashes on the row that changed: green sweeping in for a piece put on,
    // red sweeping out for one taken off
    // The rows are drawn again once the change is made into a spec, often within the flash, so
    // the flash is kept here and a redrawn row carries it on from where it was
    const FLASH_MS = 600;
    let _flash = null;
    function flashPart(part, type) {
        _flash = { part, cls: type === 'remove' ? 'slot-flash-remove' : 'slot-flash-install', at: performance.now() };
        applyFlash();
    }

    // Hiding the rows (a picker opening) would restart a flash still on when they show again,
    // so a flash ends there
    function stopFlash() {
        _flash = null;
        $('atlas-ig-parts').querySelectorAll('.slot-flash-install, .slot-flash-remove')
            .forEach(row => row.classList.remove('slot-flash-install', 'slot-flash-remove'));
    }

    function applyFlash() {
        if (!_flash) return;
        const spent = performance.now() - _flash.at;
        if (spent >= FLASH_MS) { _flash = null; return; }
        const row = /** @type {HTMLElement | null} */ ($('atlas-ig-parts').querySelector(`[data-part="${_flash.part}"]`));
        if (!row) return;
        const cls = _flash.cls;
        row.style.setProperty('--flash-delay', `${-spent}ms`);
        row.classList.add(cls);
        row.addEventListener('animationend', () => row.classList.remove(cls), { once: true });
    }

    // The builder's character made into a spec right after each change, so the weapon and pose
    // selects always offer what it has; nothing is drawn until Generate
    let _customSeq = 0;
    async function refreshCustom() {
        if (!_custom) return false;
        const seq = ++_customSeq;
        const full3d = await makeCharacter(_custom);
        if (seq !== _customSeq) return false;
        if (!full3d) return false;
        for (const w of full3d.weapons || []) if (_custom.weapons[w.slot]) _custom.weapons[w.slot].names = { en: w.en, zh: w.zh };
        _customDirty = false;
        _shown.custom = { full3d, label: () => t('customName'), build: null, slots: [] };
        if (_source === 'custom') {
            if (_hand && !full3d.weapons.some(w => w.slot === _hand)) _hand = full3d.hand || null;
            if (!_hand && full3d.hand) _hand = full3d.hand;
            fillHands();
            fillPoses();
            renderCurrent();
            renderControls();
            if (!_picking) renderParts();
        }
        return true;
    }

    // build-codes.js and what it reads, loaded once, the first time a code is used
    function loadCodeScripts() {
        if (typeof decodeBuildCode === 'function') return Promise.resolve(true);
        if (!_codeLoad) {
            const stamp = encodeURIComponent(EFTForge.config?.APP_BUILD_DATE || '');
            _codeLoad = CODE_SCRIPTS.reduce((chain, src) => chain.then(ok => ok && new Promise(resolve => {
                const script = document.createElement('script');
                script.src = `${src}?b=${stamp}`;
                script.addEventListener('load', () => resolve(true));
                script.addEventListener('error', () => resolve(false));
                document.head.appendChild(script);
            })), Promise.resolve(true)).then(ok => {
                if (!ok) _codeLoad = null;
                return ok;
            });
        }
        return _codeLoad;
    }

    async function useCode(e) {
        e.preventDefault();
        const part = _picking;
        if (!part || !GUNS.includes(part)) return;
        const text = /** @type {HTMLInputElement} */ ($('atlas-ig-code-input')).value;
        note('atlas-ig-code-status', t('codeLoading'));
        if (!(await loadCodeScripts())) { note('atlas-ig-code-status', t('errNetwork')); return; }
        const payload = decodeBuildCode(extractBuildCode(text));
        if (!payload) { note('atlas-ig-code-status', t('badCode')); return; }
        // a pistol only in the holster, and a primary weapon never there (the server checks too)
        const gun = (_catalog && _catalog.guns || {})[payload.g];
        if (gun && Boolean(gun.sidearm) !== (part === 'Holster')) {
            note('atlas-ig-code-status', t(gun.sidearm ? 'codeIsPistol' : 'codeIsPrimary'));
            return;
        }
        note('atlas-ig-code-status', '');
        _custom.weapons[part] = { build: { g: payload.g, p: payload.p } };
        customChanged(part, 'install');
    }

    // Whether a part can be left empty: every gear and weapon slot, never the outfit
    function removable(part) {
        if (!_custom || OUTFIT.some(([p]) => p === part)) return false;
        if (isAttach(part)) { const spot = attachmentSpot(part); return Boolean(spot && spot.child); }
        return WEAPONS.includes(part) ? Boolean(_custom.weapons[part]) : Boolean(_custom.gear[part]);
    }

    // Right click (or a long press) empties a slot, from its row or its card in the picker
    function clearPart(part) {
        if (!removable(part)) return;
        if (isAttach(part)) { chooseAttachment(part, null); return; }
        if (WEAPONS.includes(part)) delete _custom.weapons[part];
        else delete _custom.gear[part];
        customChanged(part, 'remove');
    }

    function removeWeapon() {
        const part = _picking;
        if (!part) return;
        delete _custom.weapons[part];
        customChanged(part, 'remove');
    }

    /* ===========================
       PICTURE
    =========================== */

    function option(value, text, selected) {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = text;
        opt.selected = selected;
        return opt;
    }

    function weaponName(w) {
        if (w.en) return nameOf(w, true);
        const shown = current();
        const node = shown && shown.slots.find(n => n.slot === w.slot);
        return node ? nameOf(node, true) : w.slot;
    }

    function fillHands() {
        const select = /** @type {HTMLSelectElement} */ ($('atlas-ig-hand'));
        const shown = current();
        const weapons = shown && Array.isArray(shown.full3d.weapons) ? shown.full3d.weapons : [];
        select.replaceChildren(
            ...weapons.map(w => option(w.slot, weaponName(w), w.slot === _hand)),
            option('none', t('noWeapon'), !_hand),
        );
    }

    function fillPoses() {
        const select = /** @type {HTMLSelectElement} */ ($('atlas-ig-pose'));
        const shown = current();
        const poses = shown ? shown.full3d.poses || {} : {};
        const offered = Array.isArray(poses[_hand || 'none']) ? poses[_hand || 'none'] : [];
        // the game's own hold is always there, so the box never stands empty before a character
        const list = offered.length ? offered : [{ id: 'default', en: 'Default', zh: '默认' }];
        if (!list.some(p => p.id === _pose)) _pose = 'default';
        select.replaceChildren(...list.map(p => option(p.id, _lang === 'zh' ? p.zh || p.en : p.en, p.id === _pose)));
    }

    function renderControls() {
        const trader = Boolean(current() && current().trader);
        // a trader or cutscene character has no hands: their view goes back to the full body,
        // before shownChanged draws
        if (trader && _view === 'hands') _view = 'full';
        document.querySelectorAll('[data-ig-view]').forEach(node => {
            const b = /** @type {HTMLButtonElement} */ (node);
            b.classList.toggle('active', b.dataset.igView === _view);
            const blocked = trader && b.dataset.igView === 'hands';
            b.disabled = blocked;
            b.title = blocked ? t('noHandsTrader') : '';
        });
        const avatar = _view === 'avatar';
        const hands = _view === 'hands';
        const still = avatar || hands;   // neither turns
        // the avatar is the 2D headshot and the hands are baked: neither turns, holds anything
        // or poses, so their controls go
        $('atlas-ig-yaw-field').hidden = still;
        $('atlas-ig-full-fields').hidden = still;
        $('atlas-ig-yaw-value').textContent = `${_yaw}°`;
        $('atlas-ig-yaw-fill').style.width = `${_yaw / 355 * 100}%`;
        // a trader's avatar is drawn in 3D, and their face has nothing to take off
        $('atlas-ig-view-note').hidden = !avatar || trader;
        const handsNote = $('atlas-ig-hands-note');
        handsNote.hidden = !hands;
        // hands drawn from the upper body's own model say so
        handsNote.dataset.atlasText = hands && handsFromTop() ? 'handsNoteTop' : 'handsNote';
        handsNote.textContent = t(handsNote.dataset.atlasText);
        $('atlas-ig-hands-field').hidden = !hands;
        document.querySelectorAll('[data-ig-hands]').forEach(b =>
            b.classList.toggle('active', /** @type {HTMLElement} */ (b).dataset.igHands === _handsPose));
        const helmet = $('atlas-ig-helmet');
        helmet.hidden = !helmetApplies();
        helmet.classList.toggle('active', _helmet);
        helmet.setAttribute('aria-pressed', String(_helmet));
        const face = $('atlas-ig-face');
        face.hidden = !avatar || trader;
        face.classList.toggle('active', _face);
        face.setAttribute('aria-pressed', String(_face));
        const ready = Boolean(current());
        // the picture follows the settings on its own; once it's drawn the button draws it again
        const btn = /** @type {HTMLButtonElement} */ ($('atlas-ig-generate'));
        btn.disabled = _drawing || (!ready && !(_source === 'custom' && _custom)) || (hands && Boolean(_catalog) && !handsOf());
        btn.textContent = t(_drawing ? 'generating' : _drawn !== null ? 'regenerate' : 'generate');
        // the full body's weapon and pose wait for a character
        ['atlas-ig-hand-custom', 'atlas-ig-pose-custom'].forEach(id => {
            const wrap = document.getElementById(id);
            if (wrap) wrap.classList.toggle('ammo-disabled', !ready);
        });
    }

    // The empty preview, for a tab with no picture of its own yet
    function clearPicture() {
        _picture = null;
        const pic = /** @type {HTMLImageElement} */ ($('atlas-ig-picture'));
        pic.hidden = true;
        pic.removeAttribute('src');
        $('atlas-ig-empty').hidden = false;
        $('atlas-ig-busy').hidden = true;
        setDownloads(false);
    }

    // name: the file name it was drawn under, for a tab's kept picture put back up
    // every picture is one of our own API's addresses: anything else the answer carried is dropped
    function pictureAddress(url) {
        try {
            const at = new URL(url, location.href);
            if ((at.protocol === 'https:' || at.protocol === 'http:') && at.pathname.startsWith('/atlas/api/')) return at.href;
        } catch { /* not an address at all */ }
        return null;
    }

    function showPicture(shown, name) {
        const url = pictureAddress(shown);
        if (!url) { clearPicture(); return; }
        const pic = /** @type {HTMLImageElement} */ ($('atlas-ig-picture'));
        $('atlas-ig-busy').hidden = false;
        const next = new Image();
        next.addEventListener('load', () => {
            if (_picture && _picture.url !== url) return;
            pic.src = url;
            pic.hidden = false;
            pic.classList.toggle('is-avatar', next.naturalWidth === next.naturalHeight);
            pic.classList.toggle('is-hands', next.naturalWidth > next.naturalHeight);
            $('atlas-ig-empty').hidden = true;
            $('atlas-ig-busy').hidden = true;
            setDownloads(true);
        });
        next.addEventListener('error', () => { $('atlas-ig-busy').hidden = true; });
        _picture = { url, name: name || fileName() };
        _pictures[_source] = { ..._picture, drawn: _drawn };
        // the players page's free picture may wait its turn behind another of this visitor's
        // being drawn; a supporter's is drawn by the time its address comes back
        if (url.includes('/atlas/api/lookup-render/') && EFTForge.atlasMode) {
            EFTForge.atlasMode.loadPicture(url, () => !!_picture && _picture.url === url).then((ok) => {
                if (ok) next.src = url;
                else next.dispatchEvent(new Event('error'));
            });
        } else {
            next.src = url;
        }
    }

    function fileName() {
        const shown = current();
        const label = shown ? shown.label().replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') : '';
        const extra = _view === 'avatar' ? (_face && !(shown && shown.trader) ? '_face' : '') : _view === 'hands' ? `_${_handsPose}` : _yaw ? `_${_yaw}` : '';
        return `${label || 'atlas'}_${_view}${extra}`;
    }

    function setDownloads(on) {
        /** @type {HTMLButtonElement} */ ($('atlas-ig-download-png')).disabled = !on;
        /** @type {HTMLButtonElement} */ ($('atlas-ig-download-webp')).disabled = !on;
    }

    // The Hands model the character's upper body goes with: the player's own, the preset's, or the
    // one the catalog pairs the body with. null where there's none baked
    function handsOf() {
        const shown = current();
        // the builder's own character, drawn or not: its hands need no spec
        const build = _source === 'custom' ? _custom : shown && shown.build;
        if (!build) return null;
        // the builder's character may have another upper body than the one it started from
        const row = _catalog && (_catalog.outfits.bodies || []).find(r => r.id === build.body);
        if (row && typeof row.hands === 'string') return row.hands;
        return typeof build.hands === 'string' ? build.hands : null;
    }

    // Whether handsOf() is a picture Kitbash! drew from the upper body's own model, for a top
    // the game has no first-person hands for
    function handsFromTop() {
        const shown = current();
        const build = _source === 'custom' ? _custom : shown && shown.build;
        if (!build) return false;
        const row = _catalog && (_catalog.outfits.bodies || []).find(r => r.id === build.body);
        if (row && typeof row.hands === 'string') return row.handsFrom === 'top';
        return typeof build.hands === 'string' && build.handsFrom === 'top';
    }

    // What the picture should be drawn with now: the character and, for the full body only, the
    // weapon in hand, pose and turn (the avatar ignores them), or for the hands their model and pose.
    // null with no character on show
    // Whether the helmet switch changes the picture: a character whose helmet has something on
    // a hinge, drawn in full or as an avatar that shows the head's gear
    function helmetApplies() {
        const shown = current();
        if (!shown || shown.trader || _view === 'hands' || !shown.full3d || !shown.full3d.toggles) return false;
        return !(_view === 'avatar' && _face);
    }

    function wanted() {
        const shown = current();
        if (!shown) return null;
        if (_view === 'hands') return JSON.stringify(['hands', handsOf(), _handsPose]);
        const full = _view === 'full';
        return JSON.stringify([shown.full3d.spec, _view, full ? _hand || 'none' : '', full ? _pose : '', full ? _yaw : 0,
            !full && !shown.trader && _face, helmetApplies() ? _helmet : null]);
    }

    function drawingDone(seq) {
        if (seq !== _drawSeq) return false;
        _drawing = false;
        renderControls();
        return true;
    }

    async function generate() {
        note('atlas-ig-generate-note', '');
        const seq = ++_drawSeq;
        _drawing = true;
        renderControls();
        if (_view === 'hands') { await drawHands(seq); return; }
        if (_source === 'custom' && _custom && (_customDirty || !_shown.custom)) {
            const ok = await refreshCustom();
            if (seq !== _drawSeq) return;
            if (!ok) { drawingDone(seq); return; }
        }
        const shown = current();
        const want = wanted();
        if (!shown || !want) { drawingDone(seq); note('atlas-ig-generate-note', t('needCharacter')); return; }
        const spec = shown.full3d.spec;
        // a looked up player's plain full body is the players page's own picture, unless the
        // helmet switch has a say (the player may have worn a shield up)
        const helmet = helmetApplies() ? _helmet : null;
        if (shown.free && _view === 'full' && _yaw === 0 && helmet === null) {
            _drawn = want;
            drawingDone(seq);
            showPicture(api(`/atlas/api/lookup-render/${spec}/${_hand || 'none'}/${_pose}`));
            return;
        }
        $('atlas-ig-busy').hidden = false;
        const body = JSON.stringify({ spec, hand: _hand || 'none', pose: _pose, view: _view, yaw: _yaw, face: _view === 'avatar' && !shown.trader && _face, helmet });
        let res = null;
        for (let tries = 0; ; tries++) {
            res = await request('/atlas/api/image-gen/body', {
                method: 'POST',
                headers: keyHeaders({ 'Content-Type': 'application/json' }),
                body,
            });
            if (seq !== _drawSeq) return;
            // the key draws one picture at a time: a setting changed while the last one was
            // being drawn waits its turn, for as long as it's still the one wanted
            if (!res || res.status !== 429 || tries >= 60) break;
            const err = await failure(res.clone());
            if (err.code !== 'busy') break;
            await new Promise((done) => setTimeout(done, Math.min(10, Math.max(1, err.retry)) * 1000));
            if (seq !== _drawSeq) return;
        }
        if (res && res.ok) {
            const url = api((await res.json()).url);
            if (seq !== _drawSeq) return;
            _drawn = want;
            drawingDone(seq);
            showPicture(url);
            return;
        }
        drawingDone(seq);
        $('atlas-ig-busy').hidden = true;
        const err = res ? await failure(res) : null;
        if (keyTrouble(err)) return;
        note('atlas-ig-generate-note', err && err.status === 404 ? t('errSpec') : errorText(err));
    }

    // The hands Kitbash! baked for the character's upper body: a copy of a finished picture, no render
    async function drawHands(seq) {
        // the catalog pairs each upper body with its hands, so it's there before the first one
        if (!_catalog) await loadCatalog();
        if (seq !== _drawSeq) return;
        if (!current() && !(_source === 'custom' && _custom)) {
            drawingDone(seq);
            note('atlas-ig-generate-note', t('needCharacter'));
            return;
        }
        const hands = handsOf();
        if (!hands) { drawingDone(seq); note('atlas-ig-generate-note', t('noHands')); return; }
        $('atlas-ig-busy').hidden = false;
        const res = await request('/atlas/api/image-gen/hands', {
            method: 'POST',
            headers: keyHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ hands, pose: _handsPose }),
        });
        if (seq !== _drawSeq) return;
        if (res && res.ok) {
            const url = api((await res.json()).url);
            if (seq !== _drawSeq) return;
            _drawn = wanted();
            drawingDone(seq);
            showPicture(url);
            return;
        }
        drawingDone(seq);
        $('atlas-ig-busy').hidden = true;
        const err = res ? await failure(res) : null;
        if (keyTrouble(err)) return;
        note('atlas-ig-generate-note', err && err.status === 404 ? t('noHands') : errorText(err));
    }

    // A setting changed: draw it at once when there's a character on show
    function settingsChanged() {
        renderControls();
        if (current() && wanted() !== _drawn) generate();
    }

    async function pictureBlob() {
        if (!_picture) return null;
        try {
            // the picture's own address, already on the backend: the browser has it cached
            const res = await fetch(_picture.url);
            return res.ok ? res.blob() : null;
        } catch {
            return null;
        }
    }

    function save(blob, name) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    async function downloadWebp() {
        const blob = await pictureBlob();
        if (blob && _picture) save(blob, `${_picture.name}.webp`);
    }

    async function downloadPng() {
        const blob = await pictureBlob();
        if (!blob || !_picture) return;
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(bitmap, 0, 0);
        const name = _picture.name;
        canvas.toBlob(png => { if (png) save(png, `${name}.png`); }, 'image/png');
    }

    /* ===========================
       PAGE
    =========================== */

    function applyStaticText() {
        document.documentElement.lang = _lang === 'zh' ? 'zh-CN' : 'en';
        document.title = t('pageTitle');
        document.querySelectorAll('[data-atlas-text]').forEach(node => {
            node.textContent = t(/** @type {HTMLElement} */ (node).dataset.atlasText);
        });
        /** @type {HTMLInputElement} */ ($('atlas-ig-sup-key')).placeholder = t('keyPlaceholder');
        /** @type {HTMLInputElement} */ ($('atlas-ig-sup-order')).placeholder = t('orderPlaceholder');
        /** @type {HTMLInputElement} */ ($('atlas-ig-preset-find')).placeholder = t('presetFind');
        /** @type {HTMLInputElement} */ ($('atlas-ig-picker-find')).placeholder = t('find2');
        /** @type {HTMLInputElement} */ ($('atlas-ig-code-input')).placeholder = t('codePlaceholder');
        const langSelect = /** @type {HTMLSelectElement} */ ($('lang-select'));
        if (langSelect.value !== _lang) {
            langSelect.value = _lang;
            langSelect.dispatchEvent(new Event('input'));   // refresh the custom select's trigger
        }
        renderModes();
        renderSupporter();
        if (_source === 'preset') renderPresets();
        if (_source === 'custom') {
            if (_picking) $('atlas-ig-picker-title').textContent = partTitle(_picking);
            if (_picking && !GUNS.includes(_picking)) renderPicker();
            renderParts();
        }
        fillHands();
        fillPoses();
        renderCurrent();
        renderControls();
    }

    function setLang(lang) {
        if (lang === _lang) return;
        _lang = lang;
        writeStorage(LANG_STORAGE, lang);
        applyStaticText();
    }

    function init() {
        EFTForge.utils.initDotParallax(document.querySelector('.atlas-bg-dots'), document.querySelector('.atlas-bg'));
        const stored = readStorage(LANG_STORAGE);
        _lang = stored === 'zh' || stored === 'en' ? stored
            : (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const source = readStorage(SOURCE_STORAGE);
        _source = SOURCES.includes(source || '') ? /** @type {string} */ (source) : 'player';
        const key = readStorage(KEY_STORAGE);
        _key = key && KEY_RE.test(key) ? key : null;
        try {
            const claim = JSON.parse(readStorage(CLAIM_STORAGE) || 'null');
            if (claim && typeof claim.id === 'string' && Date.now() - claim.created < CLAIM_KEEP_MS) _claim = claim;
        } catch { /* none */ }
        setupCustomSelect('lang-select');
        setupCustomSelect('atlas-ig-hand');
        setupCustomSelect('atlas-ig-pose');
        setupCustomSelect('atlas-ig-variation');
        applyStaticText();
        setSource(_source);
        _mode = EFTForge.atlasMode.init({
            page: 'imagegen',
            available: MODES,
            closed: CLOSED,
            onSelect: mode => { _mode = mode; renderModes(); },
        }) || 'pvp';
        renderModes();

        $('lang-select').addEventListener('change', e => setLang(/** @type {HTMLSelectElement} */ (e.target).value));
        $('atlas-ig-sup-buy-btn').addEventListener('click', buy);
        $('atlas-ig-more-btn').addEventListener('click', () => toggleMore());
        $('atlas-ig-sup-key-form').addEventListener('submit', useKey);
        $('atlas-ig-sup-redeem-form').addEventListener('submit', redeem);
        $('atlas-ig-sup-forget').addEventListener('click', () => { setKey(null); _supporter = null; renderSupporter(); });
        $('atlas-ig-sup-key-copy').addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText($('atlas-ig-sup-key-text').textContent || '');
                $('atlas-ig-sup-key-copy').textContent = t('copied');
            } catch { /* the key stays on screen to copy by hand */ }
        });
        document.querySelectorAll('[data-ig-source]').forEach(b =>
            b.addEventListener('click', () => setSource(/** @type {HTMLElement} */ (b).dataset.igSource || 'player')));
        document.querySelectorAll('[data-ig-mode]').forEach(b =>
            b.addEventListener('click', () => pickMode(/** @type {HTMLElement} */ (b).dataset.igMode || '')));
        $('atlas-ig-player-form').addEventListener('submit', find);
        $('atlas-ig-preset-find').addEventListener('input', renderPresets);
        $('atlas-ig-picker-find').addEventListener('input', renderPicker);
        $('atlas-ig-picker-back').addEventListener('click', closePicker);
        const interact = EFTForge.interact;
        if (interact) {
            const partOf = target => /** @type {HTMLElement} */ (target).dataset.part;
            interact.onSecondary($('atlas-ig-parts'), ({ target }) => clearPart(partOf(target)), {
                selector: '[data-part]',
                removes: target => removable(partOf(target)) ? /** @type {HTMLElement} */ (target) : null,
            });
            // in the picker, only the card that's on now takes it off
            interact.onSecondary($('atlas-ig-picker-list'), ({ target }) => {
                if (target.classList.contains('is-current')) clearPart(_picking);
            }, {
                selector: '[data-pick]',
                removes: target => target.classList.contains('is-current') && removable(_picking) ? /** @type {HTMLElement} */ (target) : null,
            });
        }
        $('atlas-ig-code-form').addEventListener('submit', useCode);
        $('atlas-ig-code-remove').addEventListener('click', removeWeapon);
        $('atlas-ig-customize').addEventListener('click', customize);
        $('atlas-ig-randomize').addEventListener('click', randomize);
        $('atlas-ig-variation').addEventListener('change', e => {
            const value = /** @type {HTMLSelectElement} */ (e.target).value;
            // a cutscene character's version, else a preset's variation
            if (_trader) pickTrader(value);
            else if (value !== 'rolled') pickVariation(Number(value));
        });
        document.querySelectorAll('[data-ig-view]').forEach(b => b.addEventListener('click', () => {
            _view = /** @type {HTMLElement} */ (b).dataset.igView || 'full';
            // the catalog pairs each upper body with its hands
            if (_view === 'hands') loadCatalog();
            settingsChanged();
        }));
        $('atlas-ig-hand').addEventListener('change', e => {
            const value = /** @type {HTMLSelectElement} */ (e.target).value;
            _hand = value === 'none' ? null : value;
            fillPoses();
            settingsChanged();
        });
        $('atlas-ig-pose').addEventListener('change', e => {
            _pose = /** @type {HTMLSelectElement} */ (e.target).value;
            settingsChanged();
        });
        $('atlas-ig-yaw').addEventListener('input', e => {
            _yaw = Number(/** @type {HTMLInputElement} */ (e.target).value) || 0;
            renderControls();
        });
        // the turn draws once the thumb is let go, not at every step of the drag
        $('atlas-ig-yaw').addEventListener('change', settingsChanged);
        $('atlas-ig-face').addEventListener('click', () => { _face = !_face; settingsChanged(); });
        $('atlas-ig-helmet').addEventListener('click', () => { _helmet = !_helmet; settingsChanged(); });
        _auto = readStorage(AUTO_STORAGE) === '1';
        renderAuto();
        $('atlas-ig-auto').addEventListener('click', () => {
            _auto = !_auto;
            writeStorage(AUTO_STORAGE, _auto ? '1' : null);
            renderAuto();
        });
        document.querySelectorAll('[data-ig-hands]').forEach(b => b.addEventListener('click', () => {
            _handsPose = /** @type {HTMLElement} */ (b).dataset.igHands === 'palms' ? 'palms' : 'back';
            settingsChanged();
        }));
        $('atlas-ig-generate').addEventListener('click', generate);
        $('atlas-ig-download-png').addEventListener('click', downloadPng);
        $('atlas-ig-download-webp').addEventListener('click', downloadWebp);
        // back from Afdian's tab: ask after the claim right away
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && _claim) pollClaim();
        });

        renderControls();
        loadPlans();
        refreshSupporter();
        if (_claim) { startPolling(); pollClaim(); }
    }

    return { init };
})();

if (typeof document !== 'undefined' && document.getElementById('atlas-image-gen-app')) {
    window.EFTForge.atlasImageGen.init();
}
