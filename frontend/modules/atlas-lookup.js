/* global _buildGridDOM, _readEventStream -- attachment-grid.js, loaded after this file, and api.js, before it */
window.EFTForge = window.EFTForge || {};
// The builder's Kitbash! "working" logo, which the attachment grid puts in its gun cell. This
// page always has its drawing already (build-preview.js isn't loaded), so the logo stays out.
window._bpWorkingLogoHtml = window._bpWorkingLogoHtml || (() => '');
// The builder's shared state, as far as the attachment grid (attachment-grid.js, loaded after
// this file) reads it: it sets gridView at load and keeps its slot lists in slotCache.
window.EFTForge.state = window.EFTForge.state || { lang: 'en', slotCache: {} };

/* ============================================================
   ATLAS PLAYER LOOKUP (testing)
   Standalone page at /atlas/players, linked from every Atlas page's header (Players). Takes a nickname (found
   with /atlas/api/lookup/search) or an account ID and shows what the game's profile screen
   shows of that player, from /atlas/api/lookup, which gets it from Atlas' upstream provider; the backend adds pictures,
   Kitbash! drawings, armor classes and each weapon's builder payload.

   The result is one page in Atlas' look, laid out in the game's 1920 px coordinates (from
   UI dumps of the game) with the game's art (assets/images/atlas-lookup) and scaled to the
   page, a section after another:
   - the other player profile window as the live game draws it: the character panel
     (level, side, ending, prestige, league badge, the loadout board where the game draws
     the model, nickname, experience, battle pass), the EFT dashboard, then rare
     achievements (tarkov.dev's icons), favorite weapons and items, and the selected
     modifiers. The board is the Ballistics
     Workbench's loadout slots (.bw-slot), laid out like the game's gear panel (TarkTetris
     theme.js GEAR_SLOTS) with plates and helmet attachments around their parent as the
     workbench places them (armor-sim.js);
   - statistics: every counter, for the PMC and the Scav together and apart;
   - a weapon clicked on the board pops out beside it as the builder's own attachment grid
     (attachment-grid.js: collectAllVisibleSlots, computeGridPositions, _buildGridDOM),
     read only, with a link into the builder, as EFTForge's advanced stats popover does;
   - skills and achievements: the level and experience bar across, the skills (as the
     character screen's tab draws them) on the left, the achievements on the right as a
     compact table sortable by any column.
   Under the board, a row has what the game's window doesn't show (account ID, highest league
   rank, editions owned and displayed, last active, lookup time).
   What's inside a player's rig, backpack and pouch never shows: the game only shares it
   with friends of the account the lookups come from.
   Open to everyone; the backend rate limits each connection (a 429 says how long to wait) and
   keeps answers for a minute. Data goes into the page through textContent or element properties; the only
   markup is utils.js shortNameHtml and the hover cards (data-tooltip-html), both escaped first.
============================================================ */

window.EFTForge.atlasLookup = (function () {

    const API = '/atlas/api/lookup';
    const LANG_STORAGE = 'eftforge_lang';       // shared with the rest of the site
    const ART = '/assets/images/ballistics-loadout/';
    const ENDING_ART = '/assets/images/atlas-lookup/endings/';
    // Skill and seasonal modifier icons come straight from tarkov.dev, sparing our bandwidth
    const TARKOV_DEV_ART = 'https://assets.tarkov.dev/';
    // The game's icons for the dashboard's first line, and for the editions
    const STAT_ART = '/assets/images/atlas-lookup/stats/';
    // Arena's own art: its stat and level bar icons, level badges, edition icons, battle pass
    const ARENA_ART = '/assets/images/atlas-lookup/arena/';
    const EDITION_ART = '/assets/images/atlas-lookup/editions/';
    const LEAGUE_ART = '/assets/images/atlas-lookup/leagues/';   // <rank>.webp
    const CLOTHING_ART = '/assets/images/atlas-lookup/clothing/';   // <customization piece id>.webp


    const STRINGS = {
        en: {
            pageTitle: 'Atlas - Player Lookup',
            returnTo:  'Return to',
            tzLabel:   'Time zone',
            tzLocal:   'Local',
            title:     'Player lookup',
            note:      "Search by nickname or account ID to see a player's profile, gear and statistics in the game mode picked above.",
            query:     'Nickname or account ID',
            lookup:    'Look up',
            loading:   'Looking up...',
            found:     n => `${n} players found. Pick one:`,
            level:     'Level',
            levelColon:'Level:',
            prestige:  'PRESTIGE',
            ending:    'ENDING',
            upperBody: 'UPPER BODY',
            lowerBody: 'LOWER BODY',
            accountId: 'Account ID',
            pastNames: 'Past names',
            pastNamesNote: 'Names Atlas has seen this account use before, newest first. Only renames Atlas noticed are listed: it learns a name whenever the account is looked up or turns up in a search.',
            pastNamesNone: "Atlas hasn't seen this account under any other name.",
            pastNameCol: 'Name',
            pastNameWhen: 'Changed by',
            pastNamesClose: 'Close',
            leagueBest:'Highest rank',
            when:      'Looked up',
            lastActive:'Last active',
            cached:    'cached',
            edition:   'Edition',
            seasonal:  'Seasonal rewards',
            tabs:      { overall: 'OVERALL', gear: 'GEAR', skills: 'SKILLS', achievements: 'ACHIEVEMENTS' },
            modes:     { pve: 'PVE', pvp: 'PVP', season: 'PVP S', arena: 'ARENA' },
            statistics:'STATISTICS',
            statViews: { overall: 'OVERALL', pmc: 'PMC', scav: 'SCAV' },
            statRows: {
                raids: 'Raids', survived: 'Survived', rate: 'Survival rate', kd: 'K/D', totalKd: 'K/D (all kills)', pmcKills: 'Kills (players)',
                aiKills: 'Kills (AI)', kia: 'KIA', mia: 'Missing in action', awol: 'AWOL',
                runs: 'Run-throughs', transits: 'Transits', leave: 'Leave rate', streak: 'Survived in a row', online: 'Online',
            },
            lastUsed:  'last leveled',
            achRarity: 'Rarity',
            skillShow: 'Show:',
            skillSort: 'Sort:',
            skillTypes:{ all: 'All types', physical: 'Physical', mental: 'Mental', combat: 'Combat', practical: 'Practical' },
            skillSorts:{ default: 'Default', level: 'Most leveled', recent: 'Most recent' },
            noSkills:  'No skills of this type.',
            skillsAndAchievements: 'SKILLS & ACHIEVEMENTS',
            achName:   'Achievement',
            displayed: 'Displayed edition',
            transits:  'Transits',
            aiKills:   'AI kills',
            passProgress:'PROGRESS',
            seasonLabel:n => `SEASON ${n}`,
            passName:  name => `${name} BATTLE PASS`,
            mini:      { raids: 'R: ', kills: 'K: ', leave: 'L/R: ', rate: 'S/R: ', kd: 'K/D: ', online: 'Online: ' },
            // as the game's Arena profile words them
            arenaDash: {
                victories: 'Victories', winrate: 'Win rate', kills: 'Kills', headshots: 'Headshot kills',
                deaths: 'Deaths', online: 'Online', kd: 'K/D', winStreak: 'Highest win streak',
                loseStreak: 'Highest lose streak', losses: 'Defeats', left: 'Matches quit', games: 'Matches played',
                wins: 'Victories', winRate: 'Win rate',
            },
            playerAchievements: 'Player achievements',
            arenaPass: 'Battle pass level',
            // Arena's statistics cards: the worked-out rows, then every counter the game keeps
            arenaRows: {
                registered: 'Registration date', kd: 'K/D', winRate: 'Win rate, %',
                avgKills: 'Average kills per match', headshotRate: 'Headshot kill rate, %',
            },
            arenaCounters: {
                GamesCount: 'Matches played', ArenaWins: 'Victories', ClearWinsCount: 'Flawless victories',
                ArenaLoses: 'Defeats', GamesLeft: 'Matches quit', Kills: 'Player kills', Deaths: 'Deaths',
                Assists: 'Kill assists', Headshots: 'Headshot kills', KnifeKills: 'Melee weapon kills',
                GreanadeKills: 'Grenade kills', DoubleKills: 'Double kills', OverKills: 'Overkills', Ace: 'Aces',
                KilledSavage: 'Scav kills', TeammateKills: 'Teammate kills', ViewerKills: 'Spectator kills',
                GrenadeBlinded: 'Enemies blinded', DamageDealt: 'Damage dealt', HealthRestore: 'Health restored',
                MaxGameKillsCount: 'Most kills in a match', KillsWithoutDeaths: 'Current match kill streak',
                MaxKillsWithoutDeaths: 'Highest match kill streak', LongestKillStreak: 'Longest kill streak',
                WinStreak: 'Current win streak', LongestWinStreak: 'Highest win streak',
                LoseStreak: 'Current lose streak', LongestLoseStreak: 'Highest lose streak',
                Objectives: 'Objectives', ObjectivePoints: 'Objective points', ActivatedObjectCound: 'Devices planted',
                DeactivatedObjectCound: 'Devices defused', ExplodedObjectCound: 'Devices exploded',
                RoundMvpCount: 'Round MVPs received', MatchMvpCount: 'Match MVPs received', BestArp: 'Best ARP',
                KillsExperience: 'Kill XP', HealExperience: 'Healing XP', WinExperience: 'Victory XP',
                MaxWinExperience: 'Most victory XP in a match', MoneyCollected: 'Money earned',
            },
            arenaPasses: 'Battle passes',
            passFrom: date => `Pass of ${date}`,
            prestigeMode: mode => `Prestige earned in ${mode}`,
            // the backend calls PvP "regular"
            prestigeModes: { regular: 'PvP', pve: 'PvE' },
            endingsReached: 'Endings reached',
            // each card's title, as the game's Arena profile writes them ("BlastGang statistics")
            arenaModes: {
                UnrankedOverall: 'Overall', UnrankedTeamFight: 'TeamFight', UnrankedLastHero: 'LastHero',
                UnrankedCheckPoint: 'CheckPoint', UnrankedBlastGang: 'BlastGang', UnrankedShootOutDuo: 'ShootOut',
            },
            modeStats: name => `${name} statistics`,
            registered:'Registered',
            banStatus: 'Ban check',
            banChecking: 'Checking...',
            banLikely: 'Possibly banned',
            banClear: 'No sign of a ban',
            banUnknown: "Can't check",
            banFailed: 'Check failed',
            banAgain: 'Check again',
            banStarting: 'Asking the game. This can take up to a minute.',
            banVerdicts: {
                clear: "The game's search still lists this account.",
                banned: "The game's search doesn't list this account under any of its names. Likely, but not proof.",
            },
            banRenamed: 'Now goes by',
            banRenamedTip: m => `This player changed their in-game name but hasn't logged into ${m} since, so the game still shows their old name in this mode.`,
            banStale: "The game can't be asked right now. This is an earlier answer, up to 6 hours old.",
            banSteps: {
                profile: 'Open the profile', profileNote: id => `By account ID ${id}`,
                search: n => `Search for "${n}"`, searchNote: m => `Its name in ${m}`,
                modes: 'Check the other modes', modesNote: "A renamed player's new name shows up in modes they've played since",
            },
            banResults: {
                read: 'Opened', found: 'Found', missing: 'Not found', other: 'Different player', refused: "Can't be searched",
                none: 'Never played', unread: "Couldn't be read", skipped: 'Not needed',
            },
            banAbout: [
                { icon: 'search', title: 'How it works', numbered: true, items: [
                    ['Open the profile', 'A banned player\'s profile still opens by account ID, which never changes.'],
                    ['Search for the name', "The game's own search leaves banned accounts out, so we look for this account ID in the results."],
                    ['Rule out a rename', "Each mode keeps a player's old name until they log into it, so we search their names from the other modes too."],
                ] },
                { icon: 'alert', title: 'Keep in mind', items: [
                    ['Not official', "The game never confirms bans, so don't use this as proof against anyone."],
                ] },
            ],
            banUnconfirmed: "The search didn't find this account, but it may have been renamed and another mode couldn't be read. Try again in a few minutes.",
            banNoSearch: "The game won't search this nickname, so there's nothing to check.",
            dash: {
                raids: '(R) Raids', survived: '(S) Survived', kia: 'KIA', mia: 'Missing In Action (MIA)', awol: '(L) AWOL',
                kills: '(K) Kills', online: 'Online', runs: '(RT) Run-throughs', rate: '(S/R) Survival rate', lifespan: 'Average life span',
                streak: 'S in a row', leave: '(L/R) Leave rate', kd: '(K/D)', lifetime: 'Account lifetime',
            },
            modifiers: 'SELECTED MODIFIERS',
            noModifiers:'Player has not selected any modifiers',
            bonuses:   'Positive (-)',
            drawbacks: 'Negative (+)',
            points:    n => `${n > 0 ? '+' : ''}${n} points`,
            noneSelected:'No modifiers selected',
            rareAchievements: 'Rare achievements',
            achievements: 'Achievements',
            achProgress: (n, total, pct) => `${n} out of ${total} achievements earned (${pct}%)`,
            earnedBy:  pct => `Achievement earned by ${pct}% players`,
            noAchievements:'No earned achievements',
            achDescription:'Achievement description',
            achPlayers:'% of all players',
            achDate:   'Collection date',
            favWeapons:'Favorite weapons',
            favorites: 'Favorite items',
            noFavWeapons:'No favorite weapons',
            noFavItems:'No favorite items',
            killedBy:  'Killed by',
            with:      'using',
            expCurrent:'current: ',
            expRemaining:'remaining: ',
            eliteLevel:'ELITE Level',
            eliteTag:  'ELITE',
            skillNoBonus:'No bonuses at level 0.',
            maxed:     'maxed',
            skillClass:{ physical: 'Ph', mental: 'M', combat: 'C', practical: 'P' },
            openBuilder:'Open in EFTForge',
            saveImage: 'Save image',
            savingImage:'Saving...',
            saveFailed:'The image couldn\'t be saved.',
            partial:   'Some parts aren\'t in EFTForge\'s data yet and are left out of the builder.',
            gridFailed:'The attachment grid couldn\'t be loaded.',
            hideGear:  'Hide gear',
            showGear:  'Show gear',
            heldWeapon:'Weapon in hand',
            kitbashWorking: 'Kitbash! is working hard to bash your kit!',
            faceName:  (name) => `Face: ${name}`,
            noWeapon:  'Holstered',
            pose:      'Pose',
            gridLoading:'Loading attachments...',
            close:     'Close',
            ammoSlot:  'Magazine',
            chamberSlot:'Chamber',
            rarity: { Common: 'Common', Rare: 'Rare', Legendary: 'Legendary', Seasonal: 'Seasonal' },
            editions: { EOD: 'EOD', Unheard: 'Unheard', Sherpa: 'Sherpa', Emissary: 'Emissary', Developer: 'Developer' },
            errBad:    'Enter a nickname (3 to 15 letters, digits, _ . -) or an account ID.',
            errNoMatch:'No player with that nickname.',
            errUnsearchable:'The game won\'t search this nickname. Look the player up by account ID instead.',
            errRate:   s => `Too many lookups from your connection. Try again in ${s} seconds.`,
            errBusy:   'A lot of players are being looked up right now. Try again in a few seconds.',
            errSession:'Atlas\' upstream provider can\'t look players up right now. Try again later.',
            errBackend:'The game backend refused the lookup.',
            errNotFound:'No profile came back for that account.',
            errUnavailable:'Player lookup isn\'t available right now. Try again later.',
            errNetwork:'Couldn\'t reach the server.',
            errMode:   'There\'s no account to look players up from in this game mode yet.',
            errClosed: 'This season has ended and its servers have closed, so its players can\'t be looked up any more.',
            // after an error another game mode might not have
            tryOtherModes:'The player may play another game mode: switch the mode above and look them up again.',
            pickOtherMode:'Pick another game mode above.',
            errNoProfile: mode => `That account has no profile in ${mode}.`,
            // the error card, as the change tracker draws its own
            errTitles: {
                busy: 'Lookups busy', bad: 'Not a nickname or account ID', rate: 'Too many lookups',
                session: 'Lookup unavailable for now', backend: 'Lookup refused', notFound: 'No profile found',
                noMatch: 'No player found', mode: 'No account for this game mode', network: 'Server unreachable',
                closed: 'Season ended',
                noProfile: 'No profile in this game mode',
                unavailable: 'Player lookup unavailable',
            },
            factQuery: 'Looked up',
            factMode:  'Game mode',
            factStatus:'Status',
            noResponse:'No response',
            slots: {
                FirstPrimaryWeapon: 'On sling', SecondPrimaryWeapon: 'On back', Holster: 'Holster',
                Scabbard: 'Sheath', Headwear: 'Headwear', Earpiece: 'Earpiece', FaceCover: 'Face cover',
                Eyewear: 'Eyewear', ArmorVest: 'Body armor', TacticalVest: 'Tactical rig', Backpack: 'Backpack',
                ArmBand: 'Armband', SecuredContainer: 'Pouch',
                front_plate: 'Front plate', back_plate: 'Back plate', left_side_plate: 'Left plate',
                right_side_plate: 'Right plate', attachment: 'Helmet attachment',
            },
        },
        zh: {
            pageTitle: 'Atlas - 玩家查询',
            returnTo:  '返回',
            tzLabel:   '时区',
            tzLocal:   '本地',
            title:     '玩家查询',
            note:      '输入昵称或账号 ID，查看玩家在上方所选游戏模式中的资料、装备与统计。',
            query:     '昵称或账号 ID',
            lookup:    '查询',
            loading:   '查询中...',
            found:     n => `找到 ${n} 名玩家，请选择：`,
            level:     '等级',
            levelColon:'等级：',
            prestige:  '转生',
            ending:    '结局',
            upperBody: '上半身',
            lowerBody: '下半身',
            accountId: '账号 ID',
            pastNames: '曾用名',
            pastNamesNote: 'Atlas 见过此账号使用的旧昵称，最新的在前。仅列出 Atlas 注意到的改名：每当此账号被查询或出现在搜索结果中，Atlas 都会记下它当时的昵称。',
            pastNamesNone: 'Atlas 尚未见过此账号使用其他昵称。',
            pastNameCol: '昵称',
            pastNameWhen: '最晚更改于',
            pastNamesClose: '关闭',
            leagueBest:'最高段位',
            when:      '查询时间',
            lastActive:'最近活跃',
            cached:    '缓存',
            edition:   '游戏版本',
            seasonal:  '赛季奖励',
            tabs:      { overall: '总览', gear: '装备', skills: '技能', achievements: '成就' },
            modes:     { pve: 'PVE', pvp: 'PVP', season: 'PVP 赛季', arena: '竞技场' },
            statistics:'统计数据',
            statViews: { overall: '总览', pmc: 'PMC', scav: 'SCAV' },
            statRows: {
                raids: '战局数', survived: '幸存数', rate: '幸存率', kd: 'K/D', totalKd: 'K/D（全部击杀）', pmcKills: '击杀数（玩家）',
                aiKills: '击杀数（AI）', kia: '阵亡次数', mia: '行动中失踪', awol: '擅离职守',
                runs: '匆匆逃离', transits: '转移', leave: '擅离率', streak: '连续幸存数', online: '在线',
            },
            lastUsed:  '最后提升',
            achRarity: '稀有度',
            skillShow: '显示:',
            skillSort: '排序:',
            skillTypes:{ all: '所有类型', physical: '生理', mental: '精神', combat: '战斗', practical: '实用' },
            skillSorts:{ default: '默认', level: '等级最高', recent: '最新增长' },
            noSkills:  '没有该类型的技能。',
            skillsAndAchievements: '技能与成就',
            achName:   '成就',
            displayed: '资料页图标',
            transits:  '转移',
            aiKills:   'AI 击杀数',
            passProgress:'进度',
            seasonLabel:n => `第 ${n} 赛季`,
            passName:  name => `${name} 战斗通行证`,
            mini:      { raids: '战局数: ', kills: '击杀数: ', leave: '擅离率: ', rate: '存活率: ', kd: 'K/D: ', online: '在线: ' },
            arenaDash: {
                victories: '胜局数', winrate: '胜率', kills: '击杀数', headshots: '爆头击杀数',
                deaths: '阵亡数', online: '在线', kd: 'K/D比', winStreak: '最高连胜次数',
                loseStreak: '最高连败次数', losses: '战败数', left: '擅离次数', games: '总对局数',
                wins: '胜局数', winRate: '胜率',
            },
            playerAchievements: '玩家成就',
            arenaPass: '通行证等级',
            arenaRows: {
                registered: '注册时间', kd: 'K/D比', winRate: '胜率, %',
                avgKills: '场均击杀', headshotRate: '爆头击杀率, %',
            },
            arenaCounters: {
                GamesCount: '总对局数', ArenaWins: '胜局数', ClearWinsCount: '完胜次数',
                ArenaLoses: '战败数', GamesLeft: '擅离次数', Kills: '玩家击杀数', Deaths: '阵亡数',
                Assists: '助攻数', Headshots: '爆头击杀数', KnifeKills: '近战武器击杀数',
                GreanadeKills: '手雷击杀数', DoubleKills: '双杀', OverKills: '超杀', Ace: 'ACE',
                KilledSavage: 'Scav 击杀数', TeammateKills: '击杀队友数', ViewerKills: '观战击杀数',
                GrenadeBlinded: '致盲敌人数', DamageDealt: '造成伤害', HealthRestore: '恢复生命值',
                MaxGameKillsCount: '单局最多击杀', KillsWithoutDeaths: '当前单局连杀',
                MaxKillsWithoutDeaths: '最高单局连杀', LongestKillStreak: '最长连杀',
                WinStreak: '当前连胜', LongestWinStreak: '最高连胜次数',
                LoseStreak: '当前连败', LongestLoseStreak: '最高连败次数',
                Objectives: '目标', ObjectivePoints: '目标分数', ActivatedObjectCound: '安放装置数',
                DeactivatedObjectCound: '拆除装置数', ExplodedObjectCound: '引爆装置数',
                RoundMvpCount: '回合 MVP 次数', MatchMvpCount: '全场 MVP 次数', BestArp: '最佳 ARP',
                KillsExperience: '击杀经验', HealExperience: '治疗经验', WinExperience: '胜利经验',
                MaxWinExperience: '单局最高胜利经验', MoneyCollected: '获得金钱',
            },
            arenaPasses: '通行证',
            passFrom: date => `${date}的通行证`,
            prestigeMode: mode => `转生获得于 ${mode}`,
            prestigeModes: { regular: 'PvP', pve: 'PvE' },
            endingsReached: '已达成结局',
            arenaModes: {
                UnrankedOverall: '总体', UnrankedTeamFight: 'TeamFight', UnrankedLastHero: 'LastHero',
                UnrankedCheckPoint: 'CheckPoint', UnrankedBlastGang: 'BlastGang', UnrankedShootOutDuo: 'ShootOut',
            },
            modeStats: name => `${name}统计`,
            registered:'注册时间',
            banStatus: '封禁检测',
            banChecking: '正在检测……',
            banLikely: '可能已被封禁',
            banClear: '未发现封禁',
            banUnknown: '无法检测',
            banFailed: '检测失败',
            banAgain: '重新检测',
            banStarting: '正在向游戏查询，最多约需一分钟。',
            banVerdicts: {
                clear: '游戏搜索仍能找到这个账号。',
                banned: '用此账号的所有昵称都无法在游戏搜索中找到它。很可能已被封禁，但并非确证。',
            },
            banRenamed: '当前昵称',
            banRenamedTip: m => `该玩家已更改游戏内昵称，但之后尚未登录过 ${m}，因此游戏在此模式中仍显示其旧昵称。`,
            banStale: '目前无法向游戏查询，此为较早的结果，最多为 6 小时前。',
            banSteps: {
                profile: '打开资料', profileNote: id => `账号 ID：${id}`,
                search: n => `搜索“${n}”`, searchNote: m => `${m} 中的昵称`,
                modes: '查询其他模式', modesNote: '玩家改名后，新昵称会出现在其之后登录过的模式中',
            },
            banResults: {
                read: '已打开', found: '已找到', missing: '未找到', other: '其他玩家', refused: '无法搜索',
                none: '从未游玩', unread: '无法读取', skipped: '无需查询',
            },
            banAbout: [
                { icon: 'search', title: '检测原理', numbered: true, items: [
                    ['打开资料', '账号 ID 永不改变，即使玩家被封禁，按账号 ID 仍能打开其资料。'],
                    ['搜索昵称', '游戏自身的搜索不会列出被封禁的账号，因此我们在结果中查找这个账号 ID。'],
                    ['排除改名', '玩家登录某个模式之前，该模式会保留其旧昵称，所以我们也会搜索其他模式中的昵称。'],
                ] },
                { icon: 'alert', title: '请注意', items: [
                    ['并非官方结果', '游戏从不公布封禁，请不要以此作为指控他人的证据。'],
                ] },
            ],
            banUnconfirmed: '搜索未找到此账号，但它可能改过名，而其他模式无法读取。请过几分钟再试。',
            banNoSearch: '游戏不允许搜索这个昵称，因此无法检测。',
            dash: {
                raids: '(R) 战局数', survived: '(S) 幸存数', kia: '阵亡次数', mia: '行动中失踪 (MIA)', awol: '(L) 擅离职守',
                kills: '(K) 击杀数', online: '在线', runs: '(RT) 匆匆逃离', rate: '(S/R) 幸存率', lifespan: '平均存活时间',
                streak: '连续幸存数', leave: '(LR) 擅离率', kd: '(K/D)', lifetime: '账户存在时间',
            },
            modifiers: '已选定的修正效果',
            noModifiers:'玩家未选择任何修正效果',
            bonuses:   '正面增益 (-)',
            drawbacks: '负面效果 (+)',
            points:    n => `${n > 0 ? '+' : ''}${n} 点数`,
            noneSelected:'未选择修正效果',
            rareAchievements: '稀有成就',
            achievements: '成就',
            achProgress: (n, total, pct) => `已达成 ${total} 个成就中的 ${n} 个（${pct}%）`,
            earnedBy:  pct => `有 ${pct}%玩家获得了此成就`,
            noAchievements:'尚未取得成就',
            achDescription:'成就描述',
            achPlayers:'% 玩家',
            achDate:   '达成时间',
            favWeapons:'最爱武器',
            favorites: '最爱物品',
            noFavWeapons:'暂无最爱武器',
            noFavItems:'暂无最爱物品',
            killedBy:  '击杀者为',
            with:      '使用',
            expCurrent:'当前经验值: ',
            expRemaining:'剩余经验值: ',
            eliteLevel:'精英等级',
            eliteTag:  '精英',
            skillNoBonus:'0级时没有加成。',
            maxed:     '最大',
            skillClass:{ physical: 'Ph', mental: 'M', combat: 'C', practical: 'P' },
            openBuilder:'在 EFTForge 中打开',
            saveImage: '保存图片',
            savingImage:'正在保存……',
            saveFailed:'无法保存图片。',
            partial:   '部分配件尚未收录于 EFTForge 数据，已在改枪器中省略。',
            gridFailed:'无法加载配件网格。',
            hideGear:  '隐藏装备',
            showGear:  '显示装备',
            heldWeapon:'手持武器',
            kitbashWorking: 'Kitbash! 正在努力绘制中！',
            faceName:  (name) => `面部：${name}`,
            noWeapon:  '收起武器',
            pose:      '姿势',
            gridLoading:'正在加载配件...',
            close:     '关闭',
            ammoSlot:  '弹匣',
            chamberSlot:'枪膛',
            rarity: { Common: '普通', Rare: '罕见', Legendary: '传奇', Seasonal: '赛季' },
            editions: { EOD: 'Edge of Darkness', Unheard: '无名者版本', Sherpa: '夏尔巴人', Emissary: '使者', Developer: '开发团队' },
            errBad:    '请输入昵称（3 到 15 个字母、数字或 _ . -）或账号 ID。',
            errNoMatch:'没有该昵称的玩家。',
            errUnsearchable:'游戏不允许搜索这个昵称，请改用账号 ID 查询。',
            errRate:   s => `你的网络查询次数过多，请在 ${s} 秒后再试。`,
            errBusy:   '当前查询人数较多，请几秒后再试。',
            errSession:'Atlas 的上游数据源暂时无法查询玩家，请稍后再试。',
            errBackend:'游戏后端拒绝了这次查询。',
            errNotFound:'该账号没有返回资料。',
            errUnavailable:'玩家查询暂时不可用，请稍后再试。',
            errNetwork:'无法连接服务器。',
            errMode:   '该游戏模式暂时没有可用于查询玩家的账号。',
            errClosed: '本赛季已结束，服务器已关闭，无法再查询该模式的玩家。',
            tryOtherModes:'该玩家可能在其他游戏模式中游玩，可在上方切换游戏模式后重新查询。',
            pickOtherMode:'请在上方选择其他游戏模式。',
            errNoProfile: mode => `该账号在 ${mode} 模式下没有资料。`,
            errTitles: {
                busy: '查询繁忙', bad: '无法识别的输入', rate: '查询过于频繁',
                session: '暂时无法查询', backend: '查询被拒绝', notFound: '未找到资料',
                noMatch: '未找到玩家', mode: '该模式暂无查询账号', network: '无法连接服务器',
                closed: '赛季已结束',
                noProfile: '该模式下没有资料',
                unavailable: '玩家查询不可用',
            },
            factQuery: '查询内容',
            factMode:  '游戏模式',
            factStatus:'状态',
            noResponse:'无响应',
            slots: {
                FirstPrimaryWeapon: '主武器(吊索)', SecondPrimaryWeapon: '主武器(背部)', Holster: '枪套',
                Scabbard: '刀鞘', Headwear: '头部装备', Earpiece: '耳机', FaceCover: '面部装备',
                Eyewear: '眼部装备', ArmorVest: '身体护甲', TacticalVest: '战术胸挂', Backpack: '背包',
                ArmBand: '臂带', SecuredContainer: '安全箱栏',
                front_plate: '前插板', back_plate: '后插板', left_side_plate: '左插板',
                right_side_plate: '右插板', attachment: '头盔配件',
            },
        },
    };

    let _lang = 'en';
    let _last = null;              // the last profile shown, redrawn on a language switch
    const _levels = new Map();     // account id -> level, from searches
    let _open = null;              // the open weapon: a board slot, or 'fav:<n>' for favorites[n]
    let _gearHidden = false;       // the board's slots faded out to show the character alone

    /* ===========================
       HELPERS
    =========================== */

    function readStorage(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }

    function writeStorage(key, value) {
        try {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        } catch { /* private mode: the page still works, it just forgets */ }
    }

    function t(key) {
        const table = STRINGS[_lang] || STRINGS.en;
        return key in table ? table[key] : STRINGS.en[key];
    }

    function $(id) { return document.getElementById(id); }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    // EFTForge's own hover tooltip (utils.js, #eft-tooltip) instead of the browser's
    function tip(node, text) {
        if (text) node.dataset.tooltip = text;
        else delete node.dataset.tooltip;
        return node;
    }

    // The same with markup; every piece of data in `html` must already be escaped
    function tipHtml(node, html) {
        node.dataset.tooltipHtml = html;
        return node;
    }

    function escapeHtml(text) {
        return String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // Kitbash!'s working animation (the site's jumping wordmark, styles.css .kb-working-logo, the
    // markup build-preview.js makes from the same sprite slices) over `box` until `pic` has loaded
    // or failed. The logo waits half a second before it shows, so a picture that comes quickly
    // never flickers it. Its hover text says what it's doing.
    const KB_LOGO_SLICES = [[0, 227], [227, 95], [322, 204], [526, 223], [749, 227], [976, 208], [1184, 233], [1417, 107]];
    const _kbLatest = new WeakMap();   // box -> the picture it's waiting on now
    function kitbashWorking(box, pic) {
        if (!box || !pic || (pic.complete && pic.naturalWidth)) return;
        let logo = box.querySelector(':scope > .kb-working-logo');
        if (!logo) {
            logo = el('div', 'kb-working-logo');
            logo.setAttribute('aria-hidden', 'true');
            KB_LOGO_SLICES.forEach(([x, w], i) => {
                const letter = el('span');
                letter.setAttribute('style', `--x:${x};--w:${w};--i:${i}`);
                logo.appendChild(letter);
            });
            tip(logo, t('kitbashWorking'));
            // over the board it sits under the slots (they paint after it), on the full body;
            // elsewhere over the picture
            if (box.classList.contains('atlas-lookup-board')) box.prepend(logo);
            else box.appendChild(logo);
        }
        box.classList.add('kb-working');
        const done = () => {
            // another picture may have taken over the box meanwhile; only the latest clears it
            if (_kbLatest.get(box) !== pic) return;
            box.classList.remove('kb-working');
        };
        _kbLatest.set(box, pic);
        pic.addEventListener('load', done, { once: true });
        pic.addEventListener('error', done, { once: true });
    }

    function img(src, className) {
        const node = document.createElement('img');
        if (className) node.className = className;
        node.src = src;
        node.alt = '';
        node.decoding = 'async';
        node.draggable = false;
        node.addEventListener('error', () => node.remove());
        return node;
    }

    function shortHtml(node, text) {
        node.innerHTML = window.EFTForge.utils ? window.EFTForge.utils.shortNameHtml(text) : '';   // escapes first
        if (!window.EFTForge.utils) node.textContent = text;
        return node;
    }

    function names(node) {
        const mine = _lang === 'zh' ? node.ch : node.en;
        const other = _lang === 'zh' ? node.en : node.ch;
        return { mine: mine || {}, other: other || {} };
    }

    // The item's name in the page's language, falling back to the other one, then its id.
    function itemName(node) {
        const { mine, other } = names(node);
        return mine.name || other.name || node.tpl || '?';
    }

    function shortName(node) {
        const { mine, other } = names(node);
        return mine.short || other.short || itemName(node);
    }

    function slotLabel(slot) {
        const table = (_lang === 'zh' ? STRINGS.zh : STRINGS.en).slots;
        return table[slot] || slot.replace(/^mod_/, '').replace(/_\d+$/, '').replace(/_/g, ' ');
    }

    // An attachment's slot as the builder names it (tSlot), when the backend matched it
    function partLabel(node) {
        if (node.slot_name && window.EFTForge.lang) return window.EFTForge.lang.tSlot(node.slot_name);
        return slotLabel(node.slot);
    }

    // In the zone the header's UTC+8 / Local switch picks; withZone adds which one it is
    function formatTime(iso, withZone = false) {
        const d = new Date(iso);
        if (isNaN(d.getTime())) return String(iso || '');
        const text = d.toLocaleString(_lang === 'zh' ? 'zh-CN' : 'en-US', EFTForge.utils.atlasZoneOptions());
        return withZone ? `${text} (${EFTForge.utils.atlasZoneLabel(d)})` : text;
    }

    // Two sentences one after the other: a space between them in English, none in Chinese
    function sentences(a, b) {
        return _lang === 'zh' ? `${a}${b}` : `${a} ${b}`;
    }

    // An error's card: its title, its text, its icon, and whether another game mode might
    // have what this one didn't ('try': the player may be there; 'pick': this mode has no account)
    function errorInfo(status, code, retryAfter = 60, asked = _mode) {
        const titles = /** @type {Record<string, string>} */ (t('errTitles'));
        const info = (kind, text, iconName = 'alert', modes = null) => ({ title: titles[kind], text, iconName, modes });
        // a name the game itself filters: well formed, but it won't search it
        if (code === 'unsearchable_name') return info('noMatch', t('errUnsearchable'), 'search');
        if (status === 422 || code === 'bad_account' || code === 'bad_nickname') return info('bad', t('errBad'), 'search');
        if (code === 'busy') return info('busy', t('errBusy'));
        if (status === 429) return info('rate', /** @type {(s: number) => string} */ (t('errRate'))(retryAfter));
        if (code === 'session') return info('session', t('errSession'));
        if (code === 'backend') return info('backend', t('errBackend'));
        if (code === 'not_found') return info('notFound', sentences(t('errNotFound'), t('tryOtherModes')), 'search', 'try');
        // the account exists but never played this mode
        if (code === 'no_profile') {
            const mode = /** @type {Record<string, string>} */ (t('modes'))[asked] || asked;
            return info('noProfile', sentences(/** @type {(m: string) => string} */ (t('errNoProfile'))(mode), t('tryOtherModes')), 'search', 'try');
        }
        if (code === 'mode') return info('mode', sentences(t('errMode'), t('pickOtherMode')), 'search', 'pick');
        // the mode's servers have closed for good (a season that ended)
        if (code === 'closed') return info('closed', sentences(t('errClosed'), t('pickOtherMode')), 'search', 'pick');
        if (status === 0) return info('network', t('errNetwork'));
        return info('unavailable', t('errUnavailable'));
    }

    // The change tracker's icons for its cards (atlas.js ICONS)
    const STATE_ICONS = {
        alert:  ['circle:12,12,9', 'path:M12 7.5v5.5', 'path:M12 16.2v.3'],
        search: ['circle:11,11,6.5', 'path:M16 16l4.5 4.5', 'path:M8.5 11h5'],
        check:  ['path:M6 12.5l4 4 8-9'],
        cross:  ['path:M7 7l10 10', 'path:M17 7L7 17'],
        dash:   ['path:M7 12h10'],
    };

    function stateIcon(name) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        for (const [k, v] of [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.6'],
            ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) svg.setAttribute(k, v);
        for (const part of STATE_ICONS[name] || STATE_ICONS.alert) {
            const [tag, spec] = part.split(':');
            const node = document.createElementNS(ns, tag);
            const n = spec.split(',');
            if (tag === 'path') node.setAttribute('d', spec);
            else if (tag === 'circle') { node.setAttribute('cx', n[0]); node.setAttribute('cy', n[1]); node.setAttribute('r', n[2]); }
            else {
                node.setAttribute('x', n[0]); node.setAttribute('y', n[1]); node.setAttribute('width', n[2]);
                node.setAttribute('height', n[3]); node.setAttribute('rx', n[4]);
            }
            svg.appendChild(node);
        }
        return svg;
    }

    // The error as the change tracker shows its own: a card with the icon and title in a red
    // band, what went wrong (with a hint to switch modes where another might have the player),
    // what was looked up, in which mode, and the answer's status
    function showErrorCard(info, query, status, asked = _mode) {
        const modes = /** @type {Record<string, string>} */ (t('modes'));
        const card = el('div', 'atlas-state error');
        const head = el('div', 'atlas-state-head');
        head.appendChild(stateIcon(info.iconName));
        head.appendChild(el('span', 'atlas-state-title', info.title));
        card.appendChild(head);
        const body = el('div', 'atlas-state-body');
        body.appendChild(el('p', 'atlas-state-text', info.text));
        const facts = el('dl', 'atlas-state-facts');
        for (const [label, value] of [
            ...(query ? [[t('factQuery'), query]] : []),
            [t('factMode'), modes[asked] || asked],
            ...(status !== undefined ? [[t('factStatus'), status ? `HTTP ${status}` : t('noResponse')]] : []),
        ]) {
            facts.appendChild(el('dt', null, label));
            facts.appendChild(el('dd', null, value));
        }
        body.appendChild(facts);
        card.appendChild(body);
        const box = $('atlas-lookup-status');
        box.classList.remove('error');
        box.classList.add('has-card');
        box.replaceChildren(card);
        box.hidden = false;
    }

    // A builder link for a weapon's payload, or null (build-codes.js not loaded, or no payload)
    function builderLink(build) {
        if (!build || !build.payload || typeof encodeBuildCode !== 'function') return null;
        try {
            return '/?build=' + encodeURIComponent(encodeBuildCode(build.payload, 2));
        } catch {
            return null;
        }
    }

    // tarkov.dev's art for a prestige level
    function prestigeIcon(prestige) {
        return prestige ? `https://assets.tarkov.dev/prestige-${prestige}-icon.webp` : null;
    }

    // An achievement's icon: tarkov.dev's for EFT's, our own copy for Arena's (tarkov.dev has none)
    function achievementIcon(id, arena = false) {
        if (!/^[0-9a-f]{24}$/.test(String(id))) return null;
        return arena ? `${ARENA_ART}achievements/${id}.webp` : `https://assets.tarkov.dev/achievement-${id}-icon.webp`;
    }

    // The game's picture of a skill, named by its id (a skill we have no picture for just
    // shows its name: img() drops a picture that fails to load)
    function skillIcon(id) {
        return /^[A-Za-z]+$/.test(String(id)) ? `${TARKOV_DEV_ART}skill-${id}-icon.webp` : null;
    }

    // The page's language out of {en, ch}, falling back to English
    function loc(pair) {
        if (!pair) return '';
        return (_lang === 'zh' ? pair.ch : pair.en) || pair.en || '';
    }

    function unixTime(seconds) {
        return typeof seconds === 'number' && seconds > 0 ? formatTime(seconds * 1000) : '-';
    }

    // When the player was last seen doing something, as tarkov.dev guesses it: the latest of
    // their skills' last gains and their achievements' dates (unix seconds; 0 if neither)
    function lastActive(data) {
        const skills = (data && data.skills && data.skills.common) || [];
        const done = (data && data.achievements && data.achievements.done) || [];
        const times = [...skills.map(s => s.lastAccess), ...done.map(a => a.at)];
        return Math.max(0, ...times.filter(n => typeof n === 'number' && isFinite(n)));
    }

    // A league rank's numeral, as the game writes it after the rank's name
    function rankNumeral(rank) {
        return ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'][rank - 1] || String(rank);
    }

    // The game's editions among an account's member category bits
    /** @type {Array<[number, string]>} */
    const EDITION_BITS = [[2, 'EOD'], [1024, 'Unheard'], [256, 'Sherpa'], [512, 'Emissary'], [1, 'Developer']];

    function editions(category) {
        if (typeof category !== 'number') return [];
        return EDITION_BITS.filter(([bit]) => (category & bit) !== 0).map(([, name]) => name);
    }

    // The one edition the game shows for a member category (its icon and the nickname's color):
    // the first it has in the game's own priority (ChatSpecialIconSettings.Priority)
    const SHOWN_PRIORITY = ['Developer', 'Emissary', 'Sherpa', 'Unheard', 'EOD'];

    function shownEdition(category) {
        const have = editions(category);
        return SHOWN_PRIORITY.find(name => have.includes(name));
    }

    /* ===========================
       STATS
    =========================== */

    // A counter whose key holds every one of `parts`, as tarkov.dev reads overAllCounters
    function counter(side, ...parts) {
        const found = ((side && side.counters) || []).find(([key]) => parts.every(p => key.includes(p)));
        return found ? found[1] : 0;
    }

    // The sides a dashboard view adds up: OVERALL is the PMC and the Scav together, as in game
    function viewSides(stats, view) {
        const sides = [];
        if (view !== 'scav' && stats && stats.pmc) sides.push([stats.pmc, 'Pmc']);
        if (view !== 'pmc' && stats && stats.scav) sides.push([stats.scav, 'Scav']);
        return sides;
    }

    // One counter over a view's sides; `parts` name the side's own tag as '$'
    function viewCounter(sides, ...parts) {
        return sides.reduce((sum, [side, tag]) => sum + counter(side, ...parts.map(p => (p === '$' ? tag : p))), 0);
    }

    function percentOf(part, whole) {
        return whole ? Math.round(part * 100 / whole) : 0;
    }

    // Time online as the dashboard writes it (3068h42m) and as the level bar does (3068.7h)
    function hours(seconds) {
        if (typeof seconds !== 'number') return '-';
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        return `${h}h${String(m).padStart(2, '0')}m`;
    }

    function shortHours(seconds) {
        return typeof seconds === 'number' ? `${(seconds / 3600).toFixed(2)}h` : '-';
    }

    // The game's overall dashboard for a view: its first line (each with the game's icon)
    // and its second. "(K) Kills" is players killed, as in game; average life span and
    // account lifetime aren't in what the lookup gets. Transits and AI kills go on the info line.
    function dashStats(stats, view) {
        const sides = viewSides(stats, view);
        const c = (...parts) => viewCounter(sides, ...parts);
        const raids = c('Sessions', '$');
        const survived = c('ExitStatus', 'Survived', '$');
        const left = c('ExitStatus', 'Left', '$');
        const pmcKills = c('KilledPmc');
        const deaths = c('Deaths');
        // Each side's time is the account's whole time online, so it's never added up
        const time = Math.max(0, ...sides.map(([side]) => (typeof side.time === 'number' ? side.time : 0)));
        // The game adds the PMC's and the Scav's longest streaks, and its dashboard counts a
        // transit as surviving (the level bar's survival rate doesn't)
        const streak = viewCounter(sides, 'LongestWinStreak', '$');
        const transits = c('ExitStatus', 'Transit', '$');
        const kept = survived + transits;
        return {
            raids, pmcKills, time,
            survivalRate: percentOf(survived, raids),
            leaveRate: percentOf(left, raids),
            kd: deaths ? (pmcKills / deaths).toFixed(2) : '0',
            deaths,
            first: [
                ['raids', raids], ['survived', kept], ['kia', c('ExitStatus', 'Killed', '$')],
                ['mia', c('ExitStatus', 'MissingInAction', '$')], ['awol', left], ['kills', pmcKills],
                ['online', hours(time)],
            ],
            second: [
                ['runs', c('ExitStatus', 'Runner', '$')], ['rate', `${percentOf(kept, raids)} %`],
                ['lifespan', '-'], ['streak', streak],
                ['leave', `${percentOf(left, raids)} %`], ['kd', deaths ? (pmcKills / deaths).toFixed(2) : '0'],
                ['lifetime', '-'],
            ],
            transits,
            aiKills: Math.max(0, c('Kills') - pmcKills),
            // every kill, players and AI alike, per death (the game's K/D counts players only)
            totalKd: deaths ? (c('Kills') / deaths).toFixed(2) : '0',
        };
    }

    /* ===========================
       ARENA: no PMC or Scav, raids, skills, favorites or modifiers; its counters come per
       Arena mode instead (UnrankedOverall, UnrankedTeamFight...)
    =========================== */

    const ARENA_MODES = ['UnrankedOverall', 'UnrankedTeamFight', 'UnrankedLastHero', 'UnrankedCheckPoint',
        'UnrankedBlastGang', 'UnrankedShootOutDuo'];
    // The order Arena's counters are listed in on the statistics cards
    const ARENA_COUNTER_ORDER = ['GamesCount', 'ArenaWins', 'ClearWinsCount', 'ArenaLoses', 'GamesLeft', 'Kills',
        'Deaths', 'Assists', 'Headshots', 'KnifeKills', 'GreanadeKills', 'DoubleKills', 'OverKills', 'Ace',
        'KilledSavage', 'TeammateKills', 'ViewerKills', 'GrenadeBlinded', 'DamageDealt', 'HealthRestore',
        'MaxGameKillsCount', 'KillsWithoutDeaths', 'MaxKillsWithoutDeaths', 'LongestKillStreak', 'WinStreak',
        'LongestWinStreak', 'LoseStreak', 'LongestLoseStreak', 'Objectives', 'ObjectivePoints',
        'ActivatedObjectCound', 'DeactivatedObjectCound', 'ExplodedObjectCound', 'RoundMvpCount', 'MatchMvpCount',
        'BestArp', 'KillsExperience', 'HealExperience', 'WinExperience', 'MaxWinExperience', 'MoneyCollected'];
    // Streaks still running, which only mean something per mode
    const ARENA_CURRENT_COUNTERS = ['WinStreak', 'LoseStreak', 'KillsWithoutDeaths'];

    // Arena's seasons by battle pass id: the number, the name and the emblem in ARENA_ART/passes/
    // (Season 0 has none), and each finished season's top level (the data only has the running
    // pass's). A pass not listed here shows its title from the data, or when it began
    const ARENA_SEASONS = {
        '67b8ac64cfb91e762e03ef32': { number: 0, max: 150 },
        '68c7f09ef2c815c21c0ab1fc': { number: 1, name: 'TEMPUS CAMPIONUM', icon: 'season1', max: 120 },
        '69cd05d6ddad8594db0700ca': { number: 2, name: 'CASUS BELLI', icon: 'season2', max: 100 },
        '6a7ef35bf1520fccd107be5d': { number: 3, name: 'MORBUS IMPERIUM', icon: 'season3' },
    };

    // BATTLE PASSES: the player's level in every pass, newest first, each with its season's
    // emblem; the running one out of its top level
    function passesPanel(panels, data) {
        const passes = (data.battlePasses || []).slice().reverse();
        if (!passes.length) return;
        const box = panel(panels, t('arenaPasses'), 'Achivement_icon');
        const row = el('div', 'ga-passes');
        for (const pass of passes) {
            const season = ARENA_SEASONS[pass.id];
            const entry = el('div', 'ga-pass-entry' + (pass.current ? ' is-current' : ''));
            const art = el('div', 'ga-pass-art');
            // each season's metal medallion (its Legendary achievement's art)
            if (season && season.icon) art.appendChild(img(`${ARENA_ART}passes/${season.icon}.webp`, 'ga-pass-icon'));
            entry.appendChild(art);
            const text = el('div', 'ga-pass-text');
            text.appendChild(el('div', 'ga-pass-season-name', season
                ? /** @type {(n: number) => string} */ (t('seasonLabel'))(season.number)
                : (pass.title || passLabel(pass.id))));
            if (season && season.name) text.appendChild(el('div', 'ga-pass-title-name', season.name));
            // a maxed pass says so; the running one counts toward its top level
            const max = typeof pass.max === 'number' ? pass.max : season && season.max;
            const maxed = typeof max === 'number' && pass.level >= max;
            text.appendChild(el('div', 'ga-pass-level', maxed ? `${pass.level} (MAX)`
                : typeof max === 'number' ? `${pass.level} / ${max}` : String(pass.level)));
            entry.appendChild(text);
            row.appendChild(entry);
        }
        box.appendChild(row);
    }

    // A battle pass the data gives no name for, by the month it began (its id's timestamp)
    function passLabel(id) {
        const seconds = parseInt(String(id).slice(0, 8), 16);
        if (!Number.isFinite(seconds)) return String(id);
        const date = new Date(seconds * 1000).toLocaleDateString(_lang === 'zh' ? 'zh-CN' : 'en-US',
            { ...EFTForge.utils.atlasZoneOptions(), year: 'numeric', month: 'short' });
        return /** @type {(d: string) => string} */ (t('passFrom'))(date);
    }

    // Each Arena mode's logo in ARENA_ART/modes/ (the overall card keeps its text title)
    const ARENA_MODE_LOGOS = {
        UnrankedTeamFight: 'TeamFight', UnrankedLastHero: 'LastHero', UnrankedCheckPoint: 'CheckPoint',
        UnrankedBlastGang: 'BlastGang', UnrankedShootOutDuo: 'ShootOut', UnrankedShootOut: 'ShootOut',
    };

    function isArena(data) {
        return !!(data && data.arenaStats);
    }

    // One Arena mode's numbers, with its rates worked out
    function arenaNumbers(counters) {
        const c = key => (counters && typeof counters[key] === 'number' ? counters[key] : 0);
        const games = c('GamesCount');
        const wins = c('ArenaWins');
        const kills = c('Kills');
        const deaths = c('Deaths');
        return {
            games, wins, losses: c('ArenaLoses'), winRate: `${percentOf(wins, games)} %`,
            // the profile writes the win rate as a fraction (0.81)
            winFraction: games ? (wins / games).toFixed(2) : '0',
            loseStreak: c('LongestLoseStreak'),
            kills, deaths, kd: deaths ? (kills / deaths).toFixed(2) : '0',
            assists: c('Assists'), headshots: c('Headshots'), damage: c('DamageDealt'),
            mvps: c('MatchMvpCount'), roundMvps: c('RoundMvpCount'), bestArp: c('BestArp'),
            winStreak: c('LongestWinStreak'), killStreak: c('LongestKillStreak'), left: c('GamesLeft'),
        };
    }

    // The overall counters: Arena's own overall card keeps only some of them, so the rest
    // are the modes' added up
    function arenaOverall(arenaStats) {
        const modes = (arenaStats && arenaStats.modes) || {};
        const overall = { ...(modes.UnrankedOverall || {}) };
        const others = Object.entries(modes).filter(([mode]) => mode !== 'UnrankedOverall').map(([, c]) => c);
        const keys = new Set(others.flatMap(c => Object.keys(c)));
        for (const key of keys) {
            // a current streak belongs to one mode and doesn't add up
            if (typeof overall[key] === 'number' || ARENA_CURRENT_COUNTERS.includes(key)) continue;
            const values = others.map(c => (typeof c[key] === 'number' ? c[key] : 0));
            // records are the best of any mode, everything else the modes' total
            overall[key] = /^(Longest|Max|Best)/.test(key) ? Math.max(0, ...values) : values.reduce((a, b) => a + b, 0);
        }
        return overall;
    }

    // The Arena modes the player has counters for, in the game's order, unknown ones last
    function arenaModeKeys(arenaStats) {
        const keys = Object.keys((arenaStats && arenaStats.modes) || {});
        return [...ARENA_MODES.filter(k => keys.includes(k)), ...keys.filter(k => !ARENA_MODES.includes(k))];
    }

    // Big numbers as the game writes them: groups of three split by spaces
    function spaced(n) {
        return typeof n === 'number' ? Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ') : '-';
    }

    // The game's level badge: one per five levels, the next five up (level 79 shows rank80)
    function rankIcon(level, arena = false) {
        if (typeof level !== 'number' || level < 1) return null;
        // Arena draws its own set of badges, on the same five-level steps
        return `${arena ? ARENA_ART + 'ranks/' : UI}rank${Math.min(80, (Math.floor(level / 5) + 1) * 5)}.webp`;
    }

    /* ===========================
       THE ACCOUNT FACTS: what the lookup knows of the account that the game's profile window
       doesn't show, in a row under the character panel's board
    =========================== */

    function accountFacts(data) {
        const grid = el('div', 'ga-facts');
        const fact = (label, value) => {
            const f = el('div', 'ga-fact');
            f.appendChild(el('div', 'ga-fact-label', label));
            const v = el('div', 'ga-fact-value');
            if (value instanceof Node) v.appendChild(value); else v.textContent = value;
            f.appendChild(v);
            grid.appendChild(f);
        };
        // Each edition as the game badges it, its icon before its name
        const editionList = list => {
            const out = el('span', 'ga-editions');
            for (const name of list) {
                const item = el('span', 'ga-edition-item');
                item.appendChild(img(EDITION_ART + name + '.webp', 'ga-edition-icon'));
                item.appendChild(el('span', '', /** @type {Record<string, string>} */ (t('editions'))[name] || name));
                out.appendChild(item);
            }
            return out;
        };
        // The league badge shows the current rank, so only the best one reached is here
        const league = data.league;
        fact(t('accountId'), String(data.accountId));
        fact(t('leagueBest'), league && league.max ? `${loc(league.maxName)} ${rankNumeral(league.max)}`.trim() : '-');
        const owned = editions(data.memberCategory);
        fact(t('edition'), owned.length ? editionList(owned) : '-');
        const shown = editions(data.selectedMemberCategory);
        fact(t('displayed'), shown.length ? editionList(shown) : '-');
        fact(t('lastActive'), unixTime(lastActive(data)));
        // every ending reached (EFT): its badge, its name on hover
        if (!isArena(data)) {
            const reached = (data.endingsReached || []).filter(e => e.systemName);
            const row = el('span', 'ga-endings');
            for (const e of reached) {
                const badge = img(ENDING_ART + encodeURIComponent(e.systemName) + '.webp', 'ga-ending-icon');
                row.appendChild(tip(badge, String((_lang === 'zh' ? e.ch : e.en) || e.en || e.systemName).replace(/\s*\n\s*/g, ' ')));
            }
            fact(t('endingsReached'), reached.length ? row : '-');
        }
        if (isArena(data) && data.registered) fact(t('registered'), unixTime(data.registered));
        return grid;
    }

    // The game's search refuses these outright, so a miss there says nothing about a ban. The
    // backend's own check (searchable_name in routers/atlas_lookup.py) decides; this copy only
    // spares a click, and a lookup, on a name that can't be checked anyway.
    function searchableName(nickname) {
        return queryKind(nickname) === 'nickname' && !/^tarkovcitizen/i.test(nickname);
    }

    // EFTForge's own modal (styles.css .modal-*) on the page, with a Close button at the bottom;
    // body is what goes above it, row the buttons beside it
    function openDialog(id, titleText, onClose) {
        const overlay = el('div', 'modal-overlay');
        overlay.id = id + '-modal';
        EFTForge.interact.onBackdrop(overlay, onClose);
        const win = el('div', 'modal-window');
        win.setAttribute('role', 'dialog');
        win.setAttribute('aria-modal', 'true');
        win.setAttribute('aria-labelledby', id + '-title');
        const header = el('div', 'modal-header');
        const title = el('span', 'modal-title', titleText);
        title.id = id + '-title';
        const close = /** @type {HTMLButtonElement} */ (el('button', 'modal-close-btn', '\u2715'));
        close.type = 'button';
        close.setAttribute('aria-label', t('pastNamesClose'));
        close.addEventListener('click', onClose);
        header.append(title, close);
        const scroll = el('div', 'modal-body');
        const body = el('div', 'atlas-lookup-dialog-body');
        const row = el('div', 'modal-row');
        row.style.justifyContent = 'flex-end';
        const done = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn primary', t('pastNamesClose')));
        done.type = 'button';
        done.addEventListener('click', onClose);
        row.appendChild(done);
        scroll.append(body, row);
        win.append(header, scroll);
        overlay.appendChild(win);
        // Before #eft-tooltip, which has to stay the last thing on the page
        document.body.insertBefore(overlay, $('eft-tooltip'));
        done.focus({ preventScroll: true });
        return { overlay, body, row };
    }

    // Past names, left of the ban check: a button opening EFTForge's own modal (styles.css
    // .modal-*) with the names Atlas has seen this account use before (pastNames, newest
    // first) and when it noticed each change. A new profile gives the button its names.
    let _pastNames = [];
    let _pastModal = null;

    function showPastNames(data) {
        closePastNames();
        _pastNames = (data.pastNames || []).filter(p => p && p.nickname);
        const button = /** @type {HTMLButtonElement} */ ($('atlas-lookup-names'));
        button.textContent = _pastNames.length ? `${t('pastNames')} (${_pastNames.length})` : t('pastNames');
    }

    function openPastNames() {
        if (_pastModal) return;
        const dialog = openDialog('atlas-lookup-names', t('pastNames'), closePastNames);
        _pastModal = dialog.overlay;
        const body = dialog.body;
        body.appendChild(el('p', 'atlas-lookup-names-note', t('pastNamesNote')));
        if (_pastNames.length) {
            const table = el('table', 'atlas-lookup-names-table');
            const head = el('tr');
            head.append(el('th', '', t('pastNameCol')), el('th', '', t('pastNameWhen')));
            table.appendChild(head);
            for (const p of _pastNames) {
                const row = el('tr');
                const when = typeof p.until === 'number' && p.until > 0 ? formatTime(p.until) : '-';
                row.append(el('td', 'atlas-lookup-names-name', String(p.nickname)), el('td', '', when));
                table.appendChild(row);
            }
            body.appendChild(table);
        } else {
            body.appendChild(el('p', 'atlas-lookup-names-none', t('pastNamesNone')));
        }
        $('atlas-lookup-names').setAttribute('aria-expanded', 'true');
    }

    function closePastNames() {
        if (!_pastModal) return;
        _pastModal.remove();
        _pastModal = null;
        $('atlas-lookup-names').setAttribute('aria-expanded', 'false');
    }

    // The ban check, beside Save image: its button opens a modal and starts the check, which the
    // backend runs (/atlas/api/lookup/banned, the same answer other sites get) and streams a
    // step at a time, so the list in the modal is what's really being done. Beside it, how
    // the check works and what it can't tell. Only on a click, since each check is
    // a lookup against the viewer's allowance. The check goes on with the modal closed, and the
    // button then shows its verdict and opens the modal again. A new profile starts over.
    /** @type {{data: any, state: string, steps: any[], answer: any, failed: any} | null} */
    let _ban = null;
    /** @type {{overlay: HTMLElement, name: HTMLElement, live: HTMLElement, again: HTMLButtonElement} | null} */
    let _banModal = null;
    const BAN_STATES = { possibly_banned: 'banned', no_sign_of_ban: 'clear', unknown: 'unknown' };

    function banLabel(state) {
        return t(/** @type {Record<string, string>} */ ({
            idle: 'banStatus', checking: 'banChecking', banned: 'banLikely', clear: 'banClear', unknown: 'banUnknown', failed: 'banFailed',
        })[state]);
    }

    function showBanCheck(data) {
        // drawn again in another language: the same profile keeps its answer
        if (!_ban || _ban.data !== data) {
            closeBanCheck();
            _ban = { data, state: 'idle', steps: [], answer: null, failed: null };
        }
        const button = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn atlas-lookup-ban-btn'));
        button.type = 'button';
        button.setAttribute('aria-haspopup', 'dialog');
        button.addEventListener('click', openBanCheck);
        $('atlas-lookup-ban').replaceChildren(button);
        drawBanCheck();
    }

    async function runBanCheck() {
        const ban = _ban;
        if (!ban || ban.state === 'checking') return;
        Object.assign(ban, { state: 'checking', steps: [], answer: null, failed: null });
        // a name the game won't search can't be checked, so that costs no lookup
        if (!searchableName(String(ban.data.nickname || ''))) {
            Object.assign(ban, { state: 'unknown', answer: { status: 'unknown', reason: 'unsearchable_name' } });
            drawBanCheck();
            return;
        }
        drawBanCheck();
        const query = new URLSearchParams({ accountId: String(ban.data.accountId), mode: ban.data.mode, stream: '1' });
        let result;
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${API}/banned?${query}`);
            if (res.ok) {
                result = await _readEventStream(res, null, event => {
                    ban.steps[event.step.id] = event.step;
                    if (_ban === ban) drawBanCheck();
                });
            } else {
                const body = await res.json().catch(() => null);
                result = { failed: { status: res.status, error: body?.detail?.error, retryAfter: Number(res.headers.get('Retry-After')) || null } };
            }
        } catch {
            result = { failed: { status: 0 } };
        }
        const state = /** @type {Record<string, string>} */ (BAN_STATES)[result.status];
        if (state) Object.assign(ban, { state, answer: result, steps: result.steps || ban.steps });
        else Object.assign(ban, { state: 'failed', failed: result.failed || { status: 500 } });
        // a newer profile has its own check by now
        if (_ban === ban) drawBanCheck();
    }

    // What the check says, under its verdict
    function banExplained(ban) {
        if (ban.state === 'checking') return t('banStarting');
        if (ban.state === 'failed') {
            const f = ban.failed;
            return errorInfo(f.status, f.error, f.retryAfter || 60, ban.data.mode).text;
        }
        if (ban.state === 'unknown') return t(ban.answer.reason === 'name_unconfirmed' ? 'banUnconfirmed' : 'banNoSearch');
        return /** @type {Record<string, string>} */ (t('banVerdicts'))[ban.state] || '';
    }

    // The player's name now, when the search found them under another mode's: they were renamed,
    // and this mode still has the old one. '' otherwise.
    function banNewName(ban) {
        const hit = ban.steps.find(s => s && s.step === 'search' && s.result === 'found');
        return hit && hit.nickname.toLowerCase() !== String(ban.data.nickname || '').toLowerCase() ? hit.nickname : '';
    }

    // The steps as rows of {text, note, result, state}; the other modes share one row, with a
    // chip of {mode, text, state} each (state "new" for a name the profile doesn't have)
    function banRows(steps, accountId) {
        const texts = /** @type {Record<string, any>} */ (t('banSteps'));
        const results = /** @type {Record<string, any>} */ (t('banResults'));
        const modeName = m => /** @type {Record<string, string>} */ (t('modes'))[m] || m;
        const own = String(steps.find(s => s.step === 'profile')?.nickname || '').toLowerCase();
        const modes = steps.filter(s => s.step === 'mode');
        const rows = [];
        for (const step of steps) {
            if (step.step === 'profile') {
                rows.push({ text: texts.profile, note: texts.profileNote(accountId), result: results[step.result] || '', state: step.result ? 'done' : 'active' });
            } else if (step.step === 'search') {
                // someone else may have taken a name this account had
                const result = step.result === 'missing' && step.players ? results.other : results[step.result] || '';
                rows.push({ text: texts.search(step.nickname), note: texts.searchNote(modeName(step.namedIn)), result, state: step.result || 'active' });
            } else if (step === modes[0]) {
                const chips = modes.map(m => {
                    if (m.result !== 'read') return { mode: modeName(m.mode), text: results[m.result] || '...', state: m.result || 'active' };
                    return { mode: modeName(m.mode), text: m.nickname, state: m.nickname.toLowerCase() === own ? 'same' : 'new' };
                });
                const state = modes.some(m => !m.result) ? 'active' : modes.some(m => m.result === 'unread') ? 'unread' : 'done';
                rows.push({ text: texts.modes, note: texts.modesNote, result: '', state, chips });
            }
        }
        return rows;
    }

    // What a verdict or a finished step is marked with
    const BAN_ICONS = {
        clear: 'check', banned: 'cross', unknown: 'alert', failed: 'alert',
        done: 'check', found: 'check', missing: 'cross', refused: 'dash', unread: 'dash',
    };

    function banMark(className, state) {
        const mark = el('span', className);
        if (state === 'checking' || state === 'active') mark.appendChild(el('span', 'atlas-lookup-throbber'));
        else mark.appendChild(stateIcon(/** @type {Record<string, string>} */ (BAN_ICONS)[state] || 'dash'));
        mark.setAttribute('aria-hidden', 'true');
        return mark;
    }

    // The button, and the modal's verdict and steps when it's open
    function drawBanCheck() {
        const ban = _ban;
        if (!ban) return;
        const button = $('atlas-lookup-ban').querySelector('button');
        if (button) {
            button.textContent = banLabel(ban.state);
            button.className = `modal-btn atlas-lookup-ban-btn is-${ban.state}`;
        }
        if (!_banModal) return;
        const verdict = el('div', `atlas-lookup-ban-verdict is-${ban.state}`);
        const said = el('div', 'atlas-lookup-ban-said');
        said.append(el('div', 'atlas-lookup-ban-verdict-title', banLabel(ban.state)), el('p', '', banExplained(ban)));
        const newName = ban.state === 'clear' ? banNewName(ban) : '';
        // the name this mode has, with the new one after it once the check has found it
        _banModal.name.replaceChildren(String(ban.data.nickname || ban.data.accountId));
        if (newName) {
            const mode = /** @type {Record<string, string>} */ (t('modes'))[ban.data.mode] || ban.data.mode;
            const why = /** @type {(m: string) => string} */ (/** @type {unknown} */ (t('banRenamedTip')))(mode);
            _banModal.name.append(' ', tip(el('span', 'atlas-lookup-ban-newname', `(${newName})`), why));
            const renamed = tip(el('div', 'atlas-lookup-ban-renamed'), why);
            renamed.append(el('span', '', t('banRenamed')), el('strong', '', newName));
            said.appendChild(renamed);
        }
        if (ban.answer?.stale) said.appendChild(el('p', '', t('banStale')));
        verdict.append(banMark('atlas-lookup-ban-mark', ban.state), said);
        const list = el('ol', 'atlas-lookup-ban-steps');
        for (const { text, note, result, state, chips } of banRows(ban.steps.filter(Boolean), ban.data.accountId)) {
            // a failed check leaves the step it stopped at unfinished
            const shown = state === 'active' && ban.state !== 'checking' ? 'unread' : state;
            const item = el('li', `is-${shown}`);
            const what = el('div', 'atlas-lookup-ban-step');
            what.append(el('div', 'atlas-lookup-ban-step-text', text), el('div', 'atlas-lookup-ban-step-note', note));
            if (chips) {
                const row = el('div', 'atlas-lookup-ban-chips');
                for (const chip of chips) {
                    const node = el('span', `atlas-lookup-ban-chip is-${chip.state}`);
                    node.append(el('b', '', chip.mode), el('span', '', chip.text));
                    row.appendChild(node);
                }
                what.appendChild(row);
            }
            item.append(banMark('atlas-lookup-ban-step-mark', shown), what);
            if (result) item.appendChild(el('span', 'atlas-lookup-ban-step-result', result));
            list.appendChild(item);
        }
        const parts = list.childElementCount ? [verdict, list] : [verdict];
        _banModal.live.replaceChildren(...parts);
        _banModal.again.disabled = ban.state === 'checking';
        // nothing to check again when the name can't be searched at all
        _banModal.again.hidden = !searchableName(String(ban.data.nickname || ''));
    }

    function openBanCheck() {
        if (_banModal || !_ban) return;
        const { overlay, body, row } = openDialog('atlas-lookup-ban', t('banStatus'), closeBanCheck);
        const data = _ban.data;
        const mode = /** @type {Record<string, string>} */ (t('modes'))[data.mode] || data.mode;
        const who = el('div', 'atlas-lookup-ban-who');
        const headshot = data.character && data.character.headshot;
        if (typeof headshot === 'string') who.appendChild(img(headshot, 'atlas-lookup-ban-face'));
        const names = el('div', 'atlas-lookup-ban-names');
        const name = el('div', 'atlas-lookup-ban-name');
        names.append(name,
            el('div', 'atlas-lookup-ban-step-note', `${mode} \u00b7 ${t('accountId')} ${data.accountId}`));
        who.appendChild(names);
        const live = el('div', 'atlas-lookup-ban-live');
        live.setAttribute('aria-live', 'polite');
        // the check on the left, how it works on the right (below it where there's no room)
        const check = el('div', 'atlas-lookup-ban-check');
        check.append(who, live);
        const about = el('div', 'atlas-lookup-ban-about');
        for (const part of /** @type {any[]} */ (/** @type {unknown} */ (t('banAbout')))) {
            const card = el('section', `atlas-lookup-ban-card is-${part.icon}`);
            const title = el('div', 'atlas-lookup-ban-card-title');
            title.append(stateIcon(part.icon), el('span', '', part.title));
            const list = el(part.numbered ? 'ol' : 'ul');
            for (const [lead, text] of part.items) {
                const item = el('li');
                item.append(el('strong', '', lead), el('span', '', text));
                list.appendChild(item);
            }
            card.append(title, list);
            about.appendChild(card);
        }
        body.classList.add('atlas-lookup-ban-columns');
        body.append(check, about);
        const again = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn', t('banAgain')));
        again.type = 'button';
        again.addEventListener('click', runBanCheck);
        row.prepend(again);
        _banModal = { overlay, name, live, again };
        if (_ban.state === 'idle') runBanCheck();
        else drawBanCheck();
    }

    function closeBanCheck() {
        if (!_banModal) return;
        _banModal.overlay.remove();
        _banModal = null;
    }

    /* ===========================
       WEAPONS: the builder's attachment grid
    =========================== */

    // A weapon from the upstream provider as the builder's tree: {item, children: {our slot id: node}}
    function builderTree(node) {
        const tree = {
            item: {
                id: node.tpl, name: itemName(node), short_name: shortName(node),
                icon_link: node.icon || '', image_512_link: node.render || node.image || node.icon || '',
            },
            children: {},
        };
        for (const child of node.children || []) {
            if (child.slot_id) tree.children[child.slot_id] = builderTree(child);
        }
        return tree;
    }

    // The builder's own grid for this weapon, read only. attachment-grid.js reads the gun
    // being built from EFTForge.state, so each grid is laid out with its own gun set there.
    // The rounds a weapon is loaded with: each type in its magazines with how many (the
    // provider already folds a magazine's cartridges per type), and the one in the chamber
    function loadedAmmo(node) {
        const mag = new Map();
        const chamber = [];
        const walk = n => {
            for (const a of n.ammo || []) {
                const seen = mag.get(a.tpl);
                mag.set(a.tpl, seen ? { ...seen, count: (seen.count || 0) + (a.count || 0) } : { ...a });
            }
            for (const c of n.children || []) {
                if (c.slot === 'patron_in_weapon') chamber.push(c);
                else walk(c);
            }
        };
        walk(node);
        return { mag: [...mag.values()], chamber };
    }

    // An ammo cell built like the grid's own (.ag-cell), with the count in its corner, no hover card
    function ammoCell(round, label, count) {
        const cell = el('div', 'tree-slot ag-cell atlas-lookup-ammo-cell');
        cell.style.cursor = 'default';
        const inner = el('div', 'tree-slot-inner');
        const item = el('div', 'tree-slot-item');
        if (round.icon) item.appendChild(img(round.icon, 'ag-icon'));
        item.appendChild(el('div', 'slot-shortname', shortName(round)));
        inner.appendChild(item);
        if (count) inner.appendChild(el('span', 'atlas-lookup-ammo-count', `×${count}`));
        cell.appendChild(inner);
        const name = el('div', 'ag-label');
        name.appendChild(el('span', 'marquee-text', label));
        cell.appendChild(name);
        return cell;
    }

    // collectAllVisibleSlots asks for each part's slots one after another as it walks the
    // tree, a round trip per part, which adds up to seconds on the live site. Ask for every
    // part we don't have yet in one batch first, so the walk finds them all cached. When the
    // batch fails we leave the cache alone and the walk fetches them one by one as before.
    async function prefetchSlots(root) {
        const cache = EFTForge.state.slotCache;
        const ids = new Set();
        const walk = tree => {
            if (!cache[tree.item.id]) ids.add(tree.item.id);
            Object.values(tree.children).forEach(walk);
        };
        walk(root);
        if (!ids.size) return;
        try {
            const found = await EFTForge.api.fetchItemSlotsBatch([...ids]);
            for (const id of ids) {
                if (Array.isArray(found[id])) cacheSet(cache, id, found[id]);
            }
        } catch (err) {
            console.warn('[atlas-lookup] slots batch:', err);
        }
    }

    async function showGrid(node, box) {
        const root = builderTree(node);
        await prefetchSlots(root);
        const entries = await collectAllVisibleSlots(root);
        const state = EFTForge.state;
        const saved = { buildTree: state.buildTree, currentGun: state.currentGun };
        state.buildTree = root;
        state.currentGun = root.item;
        try {
            const { positions, gunRow, totalRows } = computeGridPositions(entries);
            box.replaceChildren();
            // nothing here installs or removes parts: the cells only show what's in them
            _buildGridDOM(entries, positions, gunRow, totalRows, box, { readOnly: true });
        } finally {
            state.buildTree = saved.buildTree;
            state.currentGun = saved.currentGun;
        }
        trimGridColumns(box);
        // What it's loaded with, which the builder's grid has no slot for: a cell per round
        // type in its magazines, and the one in the chamber, after the grid's own extras
        const ammo = loadedAmmo(node);
        if (ammo.mag.length || ammo.chamber.length) {
            const wrapper = box.querySelector('.attachment-grid-wrapper') || box;
            let extras = wrapper.querySelector('.ag-extras');
            if (!extras) {
                extras = el('div', 'ag-extras');
                wrapper.appendChild(extras);
            }
            for (const round of ammo.mag) extras.appendChild(ammoCell(round, t('ammoSlot'), round.count));
            for (const round of ammo.chamber) extras.appendChild(ammoCell(round, t('chamberSlot'), 0));
        }
        if (typeof _initMarqueeText === 'function') {
            _initMarqueeText(box, { hoverOnly: true, hoverTarget: '.ag-cell, .ag-gun-cell' });
        }
    }

    // The builder's grid always has its ten columns, the gun in the 7th to 9th; a build that
    // doesn't reach the leftmost leaves them empty. Slide the grid left past those, so a panel
    // sized to its content has no empty strip on the left.
    function trimGridColumns(box) {
        const grid = /** @type {HTMLElement | null} */ (box.querySelector('.attachment-grid'));
        if (!grid) return;
        let first = Infinity;
        for (const cell of Array.from(grid.children)) {
            const start = parseInt(getComputedStyle(cell).gridColumnStart, 10);
            if (start > 0) first = Math.min(first, start);
        }
        const column = parseFloat(getComputedStyle(grid).gridTemplateColumns) || 56;
        if (Number.isFinite(first) && first > 1) grid.style.marginLeft = `${-(first - 1) * column}px`;
    }

    // A weapon opened from the board or from a container: the builder's attachment grid for
    // it, with a link into the builder
    function weaponCard(node) {
        const card = el('section', 'atlas-lookup-weapon');
        const link = builderLink(node.build);
        if (link) {
            const head = el('div', 'atlas-lookup-card-head');
            const open = /** @type {HTMLAnchorElement} */ (el('a', 'modal-btn primary atlas-lookup-open', t('openBuilder')));
            open.href = link;
            open.target = '_blank';
            open.rel = 'noopener';
            if (node.build && !node.build.complete) tip(open, t('partial'));
            head.appendChild(open);
            card.appendChild(head);
        }
        const grid = el('div', 'atlas-lookup-grid');
        // A throbber until the grid is in; showGrid clears the box before it draws
        const loading = el('div', 'atlas-lookup-grid-loading');
        loading.setAttribute('role', 'status');
        loading.appendChild(el('span', 'atlas-lookup-throbber'));
        loading.appendChild(el('span', '', t('gridLoading')));
        grid.appendChild(loading);
        card.appendChild(grid);
        // The panel sizes to the grid, so place it again once the grid is in
        showGrid(node, grid).then(() => positionWeaponPopover()).catch(err => {
            console.warn('[atlas-lookup] attachment grid:', err);
            grid.replaceChildren(el('div', 'atlas-empty error', t('gridFailed')));
        });
        return card;
    }

    /* ===========================
       GEAR: the Ballistics Workbench's loadout board, laid out like the game's gear panel
    =========================== */

    // Board units are the workbench's: 125 px slots with a 131 by 20 header 22 above them.
    // Packed tighter than the workbench: 48 px inserts 4 from their parent, the columns just
    // far enough apart for a side plate or helmet attachment between them (183), and each
    // row just low enough for the back plate above an armor or rig in it. Inserts have no
    // header bar (styles.css .bw-slot-insert), so a plate sits 4 from its parent's edge.
    // The PMC (512 by 768) keeps the workbench's offset from the middle column. The slots
    // keep the game's gear panel order (TarkTetris theme.js GEAR_SLOTS): earpiece, headwear,
    // face cover; armband, body armor, eyewear; the weapons below with the holster and
    // sheath beside them. The containers' column (rig, backpack, pouch) follows on the
    // right, as in the game, with room on its right for an armored rig's side plate. It starts
    // a row down, which leaves the board's top right corner for the player's headshot
    // (HEADSHOT) and its bottom right, which was always empty, holds the pouch.
    const BOARD_W = 738;
    const BOARD_H = 772;
    const SLOT = 125;
    const INSERT = 48;
    const INSERT_GAP = 4;
    const COL = [6, 189, 372, 555];
    const ROW = [78, 281, 484, 639];
    const WEAPON_W = COL[2] - COL[0] - 16;
    const GEAR_LAYOUT = [
        { slot: 'Earpiece', x: COL[0], y: ROW[0] },
        { slot: 'Headwear', x: COL[1], y: ROW[0] },
        { slot: 'FaceCover', x: COL[2], y: ROW[0] },
        { slot: 'ArmBand', x: COL[0], y: ROW[1], h: 44 },
        { slot: 'ArmorVest', x: COL[1], y: ROW[1] },
        { slot: 'Eyewear', x: COL[2], y: ROW[1] },
        { slot: 'FirstPrimaryWeapon', x: COL[0], y: ROW[2], w: WEAPON_W },
        { slot: 'Holster', x: COL[2], y: ROW[2] },
        { slot: 'SecondPrimaryWeapon', x: COL[0], y: ROW[3], w: WEAPON_W },
        { slot: 'Scabbard', x: COL[2], y: ROW[3] },
        { slot: 'TacticalVest', x: COL[3], y: ROW[1] },
        { slot: 'Backpack', x: COL[3], y: ROW[2] },
        { slot: 'SecuredContainer', x: COL[3], y: ROW[3] },
    ];
    // The headshot's square in the top right corner: from the face cover's attachment gap to the
    // board's right edge, ending just above an armored rig's back plate (at ROW[1] - 74)
    const HEADSHOT = { x: 540, y: 4, size: 196 };
    // Slots the Arena profile leaves off the board
    const ARENA_HIDDEN_SLOTS = ['Backpack', 'SecuredContainer', 'ArmBand'];
    // Empty slot art: the workbench's placements where it has them (styles.css .bw-art-*), and
    // TarkTetris' back image rects (in slot px) for the rest, centered at native size otherwise
    const SLOT_ART = {
        Headwear: { file: 'Headwear.png', kind: 'headwear' },
        FaceCover: { file: 'Face_cover.png', kind: 'face_cover' },
        Eyewear: { file: 'Eyewear.png', kind: 'eyewear' },
        ArmorVest: { file: 'Bodyarmor.png', kind: 'armor' },
        TacticalVest: { file: 'TacticalVest.png', kind: 'rig' },
        Earpiece: { file: 'Earpiece.png', rect: [13, 11, 99, 103] },
        ArmBand: { file: 'ArmBand.png', rect: [22.5, -3, 80, 50] },
        FirstPrimaryWeapon: { file: 'On_belt.png', rect: [27, -1.5, 256, 128] },
        SecondPrimaryWeapon: { file: 'On_belt.png', rect: [27, -1.5, 256, 128] },
        Holster: { file: 'Holster.png', rect: [-1.5, -1.5, 128, 128] },
        Scabbard: { file: 'Scabbard.png', rect: [-1, 42.5, 127, 40] },
        Backpack: { file: 'Backpack.png', rect: [-1.5, -1.5, 128, 128] },
        SecuredContainer: { file: 'SecuredContainer.png', rect: [-1.5, -1.5, 128, 128] },
    };
    const PLATE_SPOTS = { front_plate: 'front', back_plate: 'back', left_side_plate: 'left', right_side_plate: 'right' };
    // Helmet attachments around the helmet, by how many it has (armor-sim.js ATTACHMENT_SPOTS)
    const ATTACHMENT_SPOTS = {
        1: ['left'], 2: ['left', 'right'], 3: ['left-top', 'right', 'left-bottom'],
        4: ['left-top', 'right-top', 'left-bottom', 'right-bottom'],
    };
    // The game's inventory tints behind a slot's icon (armor-sim.js SLOT_COLORS)
    const SLOT_COLORS = {
        blue: 'rgba(28, 65, 86, 0.302)', yellow: 'rgba(104, 102, 40, 0.302)', green: 'rgba(21, 45, 0, 0.302)',
        red: 'rgba(109, 36, 24, 0.302)', black: 'rgba(0, 0, 0, 0.302)', grey: 'rgba(29, 29, 29, 0.302)',
        violet: 'rgba(76, 42, 85, 0.302)', orange: 'rgba(60, 25, 0, 0.302)', default: 'rgba(127, 127, 127, 0.302)',
    };

    function place(x, y, w, h) {
        return `left:${x * 100 / BOARD_W}%;top:${y * 100 / BOARD_H}%;width:${w * 100 / BOARD_W}%;height:${h * 100 / BOARD_H}%`;
    }

    // Where an insert sits around its parent at (x, y) (armor-sim.js _insertSpot)
    function insertSpot(spot, x, y) {
        const left = x - INSERT_GAP - INSERT;
        const right = x + SLOT + INSERT_GAP;
        const middle = y + (SLOT - INSERT) / 2;
        const center = x + (SLOT - INSERT) / 2;
        switch (spot) {
            // Right above the parent's header
            case 'back': return [center, y - 22 - INSERT_GAP - INSERT];
            case 'front': return [center, y + SLOT + INSERT_GAP];
            case 'left': return [left, middle];
            case 'right': return [right, middle];
            case 'left-top': return [left, y + 4];
            case 'left-bottom': return [left, y + SLOT - 4 - INSERT];
            case 'right-top': return [right, y + 4];
            case 'right-bottom': return [right, y + SLOT - 4 - INSERT];
            default: return [right, middle];
        }
    }

    // One slot, as armor-sim.js _slotHtml draws it: a header bar over a body with the slot art
    // until something is in it, then the tint, the icon, the short name and the class badge
    function boardSlot(slot, label, node, x, y, w, h, insert) {
        const tile = el('div', 'bw-slot' + (insert ? ' bw-slot-insert' : '') + (node ? ' is-equipped' : ''));
        tile.setAttribute('style', place(x, y, w, h));
        const header = el('div', 'bw-slot-header', label);
        if (w !== SLOT || h !== SLOT) {
            // The workbench's header (131 by 20, 22 above) is in percent of a 125 px slot
            header.style.left = `${-3 * 100 / w}%`;
            header.style.width = `${(w + 6) * 100 / w}%`;
            header.style.top = `${-22 * 100 / h}%`;
            header.style.height = `${20 * 100 / h}%`;
        }
        tile.appendChild(header);
        const body = el('div', 'bw-slot-body');
        if (node) {
            const color = el('span', 'bw-slot-color');
            color.style.background = SLOT_COLORS[node.bg] || SLOT_COLORS.default;
            body.appendChild(color);
            const picture = node.render || node.image || node.icon;
            if (picture) {
                const icon = img(picture, 'bw-slot-icon');
                body.appendChild(icon);
                kitbashWorking(body, icon);
            }
            body.appendChild(shortHtml(el('span', 'bw-slot-short'), shortName(node)));
            if (node.armor_class >= 1 && node.armor_class <= 6) {
                const cls = img(`${ART}armor_class_${node.armor_class}.png`, 'bw-armor-class');
                cls.alt = String(node.armor_class);
                body.appendChild(cls);
            }
        } else if (SLOT_ART[slot]) {
            const art = SLOT_ART[slot];
            const pic = img(ART + art.file, 'bw-slot-art' + (art.kind ? ' bw-art-' + art.kind : ''));
            if (art.rect) {
                const [ax, ay, aw, ah] = art.rect;
                pic.style.left = `${ax * 100 / w}%`;
                pic.style.top = `${ay * 100 / h}%`;
                pic.style.width = `${aw * 100 / w}%`;
                pic.style.height = `${ah * 100 / h}%`;
            }
            body.appendChild(pic);
        }
        tile.appendChild(body);
        return tile;
    }

    function renderBoard(data) {
        const bySlot = new Map((data.slots || []).map(s => [s.slot, s]));
        const board = $('atlas-lookup-board');
        // keep the player's character (renderScreen puts it in once it loads), and Kitbash!'s
        // working wordmark while it's still being drawn, through redraws, which come every time a
        // weapon opens or closes
        board.replaceChildren(...board.querySelectorAll(':scope > .ga-character, :scope > .kb-working-logo'));
        // a favorite weapon's tile is open when it's the one shown
        document.querySelectorAll('.ga-item[data-fav]').forEach(node => {
            const tile = /** @type {HTMLElement} */ (node);
            const open = tile.dataset.fav === _open;
            tile.classList.toggle('active-slot', open);
            tile.setAttribute('aria-expanded', String(open));
        });
        const arena = isArena(data);
        // The player's headshot (Kitbash!), always shown, also while the slots are hidden
        const headshot = data.character && data.character.headshot;
        if (typeof headshot === 'string') {
            const frame = el('div', 'ga-headshot');
            frame.setAttribute('style', place(HEADSHOT.x, HEADSHOT.y, HEADSHOT.size, HEADSHOT.size));
            const pic = img(headshot, 'ga-headshot-img');
            pic.addEventListener('error', () => frame.remove());
            frame.appendChild(pic);
            kitbashWorking(frame, pic);
            // The face's name on hover (the game shares no voice for another player)
            const face = loc((data.clothing || {}).head);
            if (face) tip(frame, /** @type {(name: string) => string} */ (t('faceName'))(face));
            // The player's level in its top left corner, as the skills' level blip
            const level = data.level ?? _levels.get(String(data.accountId));
            if (level != null) {
                const blip = el('div', 'ga-skill-levelpanel ga-headshot-level');
                blip.appendChild(el('span', 'ga-skill-levelnum', level));
                frame.appendChild(blip);
            }
            board.appendChild(frame);
        }
        for (const spot of GEAR_LAYOUT) {
            // Arena's loadouts have no backpack, pouch or armband
            if (arena && ARENA_HIDDEN_SLOTS.includes(spot.slot)) continue;
            const node = bySlot.get(spot.slot) || null;
            const w = spot.w || SLOT;
            const h = spot.h || SLOT;
            const tile = boardSlot(spot.slot, slotLabel(spot.slot), node, spot.x, spot.y, w, h, false);
            board.appendChild(tile);
            if (!node) continue;
            if (openable(node)) {
                const open = _open === spot.slot;
                expandable(tile, node, open, () => {
                    _open = open ? null : spot.slot;
                    renderBoard(data);
                });
            }
            if (spot.slot === 'Headwear') {
                // Attachments (mod_ slots), not the helmet's built-in armor sections
                const parts = (node.children || []).filter(c => c.slot.startsWith('mod_')).slice(0, 4);
                const spots = ATTACHMENT_SPOTS[parts.length] || [];
                parts.forEach((part, i) => {
                    const [ix, iy] = insertSpot(spots[i], spot.x, spot.y);
                    board.appendChild(boardSlot(part.slot, slotLabel('attachment'), part, ix, iy, INSERT, INSERT, true));
                });
            } else if (spot.slot === 'ArmorVest' || spot.slot === 'TacticalVest') {
                for (const child of node.children || []) {
                    const where = PLATE_SPOTS[child.slot.toLowerCase()];
                    if (!where) continue;
                    const [ix, iy] = insertSpot(where, spot.x, spot.y);
                    board.appendChild(boardSlot(child.slot, slotLabel(child.slot.toLowerCase()), child, ix, iy, INSERT, INSERT, true));
                }
            }
        }
        renderWeaponPopover(data);
    }

    /* ===========================
       THE OPEN WEAPON: beside the board on the GEAR tab
    =========================== */

    // Only weapons open beside the board (their build)
    function openable(node) {
        return !!node && !!node.build;
    }

    // Let a tile open its weapon, by click or by Enter or Space
    function expandable(tile, node, open, onOpen) {
        tile.classList.add('is-expandable');
        if (open) tile.classList.add('active-slot');
        tile.tabIndex = 0;
        tile.setAttribute('role', 'button');
        tile.setAttribute('aria-expanded', String(open));
        tile.addEventListener('click', onOpen);
        tile.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); }
        });
    }

    // The open weapon's attachment grid pops out beside its tile on the board, over the page
    // as EFTForge's advanced stats popover does (styles.css .hidden-stats-popover): to the
    // tile's right or else its left, as wide as its grid. It sits on the page rather than the
    // window, so it scrolls with everything else at its full height.
    let _popoverData = null;

    function weaponPopover() {
        return $('atlas-lookup-weapon-pop');
    }

    function closeWeaponPopover() {
        const pop = weaponPopover();
        if (pop) {
            pop.classList.remove('show');
            pop.addEventListener('transitionend', () => pop.remove(), { once: true });
            setTimeout(() => pop.remove(), 250);
        }
        if (_open && _popoverData) {
            _open = null;
            renderBoard(_popoverData);   // the tile loses its open border
        }
        _popoverData = null;
    }

    function positionWeaponPopover() {
        const pop = weaponPopover();
        const tile = document.querySelector('#atlas-lookup-board .bw-slot.active-slot, .ga-item.active-slot');
        if (!pop || !tile) return;
        const margin = 10;
        const header = 76;   // the fixed site header and a little air
        const rect = tile.getBoundingClientRect();
        const width = pop.offsetWidth;
        const view = EFTForge.shell.viewport();
        let left = rect.right + margin;
        if (left + width + margin > view.width) left = Math.max(margin, rect.left - width - margin);
        // Level with the tile, lifted as far as it takes to open fully in view (never under the header)
        const fits = view.height - margin - pop.offsetHeight;
        const top = Math.max(header, Math.min(rect.top, fits));
        pop.style.left = `${left + window.scrollX}px`;
        pop.style.top = `${top + window.scrollY}px`;
    }

    // The node _open names: a board slot's, or a favorite's ('fav:<n>')
    function openNode(data) {
        if (!_open) return null;
        if (_open.startsWith('fav:')) return (data.favorites || [])[Number(_open.slice(4))] || null;
        return (data.slots || []).find(s => s.slot === _open) || null;
    }

    function renderWeaponPopover(data) {
        const shown = openNode(data);
        if (!openable(shown)) {
            const old = weaponPopover();
            if (old) old.remove();
            _popoverData = null;
            _open = null;
            return;
        }
        _popoverData = data;
        let pop = weaponPopover();
        const isNew = !pop;
        if (!pop) {
            pop = el('div', 'atlas-lookup-popover');
            pop.id = 'atlas-lookup-weapon-pop';
            pop.setAttribute('role', 'dialog');
            // Before #eft-tooltip, which has to stay the last thing on the page
            document.body.insertBefore(pop, $('eft-tooltip'));
        }
        pop.replaceChildren();
        const head = el('div', 'atlas-lookup-contents-head');
        const where = shown.slot ? slotLabel(shown.slot) : t('favWeapons');
        head.appendChild(el('span', 'atlas-lookup-crumb current', `${where}: ${itemName(shown)}`));
        const close = el('button', 'atlas-lookup-contents-close', t('close'));
        close.type = 'button';
        close.addEventListener('click', closeWeaponPopover);
        head.appendChild(close);
        pop.appendChild(head);
        pop.appendChild(weaponCard(shown));
        positionWeaponPopover();
        if (isNew) {
            void pop.offsetHeight;
            requestAnimationFrame(() => pop.classList.add('show'));
        } else {
            pop.classList.add('show');
        }
    }

    /* ===========================
       THE PAGE: the profile in the game's own 1920 px wide coordinates (the other player
       profile window and the character screen's tabs, as UI dumps of the game lay them
       out), one section under another, scaled as a whole to the page's width. Every x, y,
       width and height below is the game's, in px at 1920 by 1080, from its section's top.
    =========================== */

    const UI = '/assets/images/atlas-lookup/ui/';
    // Wider than the game's 1920, so the page fills a wide window with everything a bit
    // smaller than in game; the right side and the lower sections stretch across it
    const SCREEN_W = 2560;
    // The skill classes' badge colors and letters, in the game's skill order
    const SKILL_CLASSES = {
        physical: { color: '#67b1b8', skills: ['Endurance', 'Strength', 'Vitality', 'Health', 'StressResistance', 'Metabolism', 'Immunity'] },
        mental: { color: '#dcd7b9', skills: ['Perception', 'Intellect', 'Attention', 'Charisma'] },
        combat: { color: '#b85739', skills: ['Pistol', 'Revolver', 'SMG', 'Assault', 'Shotgun', 'Sniper', 'LMG', 'HMG', 'Launcher',
            'AttachedLauncher', 'Throwing', 'Melee', 'DMR', 'AimDrills', 'TroubleShooting'] },
        practical: { color: '#afdca9', skills: ['Surgery', 'CovertMovement', 'Search', 'MagDrills', 'LightVests', 'HeavyVests',
            'WeaponTreatment', 'Crafting', 'HideoutManagement'] },
    };
    // Every skill in the order the game's skills tab lists them
    const GAME_SKILL_ORDER = Object.values(SKILL_CLASSES).flatMap(c => c.skills);
    const ELITE_PROGRESS = 5100;   // level 51
    // The current season, for the battle pass banner. The game only names it in the banner's
    // own art, not in its data, so update this when a new season starts.
    const SEASON = { number: 2, name: 'UNTAR CONTROL' };
    // The nickname's color for the edition a player shows, the game's own (ChatSpecialIconSettings'
    // IconColor for each member category)
    const NAME_COLORS = {
        Developer: '#0095e2', Emissary: '#7141ca', Sherpa: '#86aa7c', Unheard: '#55d0e6', EOD: '#d49000',
    };


    function at(node, x, y, w, h) {
        node.style.left = `${x}px`;
        node.style.top = `${y}px`;
        if (w !== undefined && w !== null) node.style.width = `${w}px`;
        if (h !== undefined && h !== null) node.style.height = `${h}px`;
        return node;
    }

    // An element placed at the game's coordinates inside `parent`
    function put(parent, tag, cls, x, y, w, h, text) {
        const node = at(el(tag, 'ga-abs' + (cls ? ' ' + cls : ''), text), x, y, w, h);
        parent.appendChild(node);
        return node;
    }

    function uiImg(name, cls) {
        return img(`${UI}${name}.webp`, cls);
    }

    // A white game icon drawn in the text's color (Atlas' gray, or its blue when selected)
    function uiMask(name, cls) {
        const icon = el('span', 'ga-mask' + (cls ? ' ' + cls : ''));
        icon.style.setProperty('--ga-mask', `url("${UI}${name}.webp")`);
        return icon;
    }

    function skillClass(id) {
        return Object.keys(SKILL_CLASSES).find(k => SKILL_CLASSES[k].skills.includes(id)) || 'practical';
    }

    // Size each section to what's in it, then scale the 1920 px page to the frame's width and
    // give the frame the scaled height
    function fitScreen() {
        const frame = $('atlas-lookup-frame');
        const screen = $('atlas-lookup-screen');
        if (!frame || !screen) return;
        screen.querySelectorAll('.ga-section-body').forEach(node => {
            const body = /** @type {HTMLElement} */ (node);
            let bottom = 0;
            for (const child of Array.from(body.children)) {
                const c = /** @type {HTMLElement} */ (child);
                bottom = Math.max(bottom, c.offsetTop + c.offsetHeight);
            }
            body.style.height = `${bottom}px`;
        });
        const scale = frame.clientWidth / SCREEN_W;
        screen.style.transform = `scale(${scale})`;
        frame.style.height = `${screen.offsetHeight * scale}px`;
    }

    // A slot box as the character panel draws PRESTIGE: a header bar, then a framed square
    function slotBox(parent, x, y, label, content, tooltip) {
        const box = put(parent, 'div', 'ga-slotbox', x, y, 128, 146);
        put(box, 'div', 'ga-slotbox-bg', 2, 22, 124, 123);
        put(box, 'div', 'ga-slotbox-border', 1, 21, 126, 125);
        put(box, 'div', 'ga-slotbox-head', 0, 0, 128, 20);
        put(box, 'div', 'ga-slotbox-label', 5, -1, 118, 22, label);
        const inner = put(box, 'div', 'ga-slotbox-inner', 2, 22, 124, 123);
        if (content) inner.appendChild(content);
        else inner.appendChild(at(uiImg('Cross', 'ga-abs'), 52, 51, 20, 20));
        if (tooltip) tip(box, tooltip);
        return box;
    }

    // The character panel (PlayerModelWithStats), wider than the game's so the loadout board
    // fits where the game draws the model: level bar; side, ending, prestige and league down
    // the left; the board; nickname, experience and battle pass
    const LEFT_W = 1000;
    function leftPanel(screen, data, x, y) {
        const panel = put(screen, 'div', 'ga-left', x, y, LEFT_W, 1245);
        const level = data.level ?? _levels.get(String(data.accountId));
        const bar = put(panel, 'div', 'ga-levelbar', 9, 11, LEFT_W - 18, 100);
        const arena = isArena(data);
        const rank = rankIcon(level, arena);
        if (rank) bar.appendChild(at(img(rank, 'ga-abs ga-contain'), 4, 6, 100, 88));
        put(bar, 'div', 'ga-level', 106, 0, 120, 100, level ?? '-');
        const mini = /** @type {Record<string, string>} */ (t('mini'));
        // the bar's full height, the columns centered in it (EFT's three rows, Arena's two)
        const miniCols = put(bar, 'div', 'ga-mini-cols', 426, 0, 180, 100);
        const miniStat = (col, label, value) => {
            const line = el('div', 'ga-mini');
            line.appendChild(el('span', '', label));
            line.appendChild(el('span', 'ga-mini-value', value));
            col.appendChild(line);
        };
        if (arena) {
            // As Arena's level bar has them: three columns of two, each behind the game's icon
            // (matches, K/D, win rate over kills, wins, matches quit)
            const a = arenaNumbers(arenaOverall(data.arenaStats));
            const tips = /** @type {Record<string, string>} */ (t('arenaDash'));
            for (const pair of [[['matches', 'games', a.games], ['kills', 'kills', a.kills]],
                [['kd', 'kd', a.kd], ['wins', 'wins', a.wins]],
                [['winrate', 'winRate', a.winFraction], ['quit', 'left', a.left]]]) {
                const col = el('div', 'ga-mini-col');
                for (const [icon, label, value] of pair) {
                    const line = el('div', 'ga-mini ga-mini-arena');
                    line.appendChild(img(`${ARENA_ART}mini/${icon}.webp`, 'ga-mini-icon'));
                    line.appendChild(el('span', 'ga-mini-value', String(value)));
                    col.appendChild(tip(line, tips[label]));
                }
                miniCols.appendChild(col);
            }
        } else {
            const colA = el('div', 'ga-mini-col');
            const colB = el('div', 'ga-mini-col');
            miniCols.append(colA, colB);
            // The PMC's own numbers, as the game shows them here (the dashboard adds the Scav's)
            const s = dashStats(data.stats, 'pmc');
            miniStat(colA, mini.raids, String(s.raids));
            miniStat(colA, mini.kills, String(s.pmcKills));
            miniStat(colA, mini.leave, `${s.leaveRate}%`);
            miniStat(colB, mini.rate, `${s.survivalRate}%`);
            miniStat(colB, mini.kd, s.kd);
            miniStat(colB, mini.online, shortHours(s.time));
        }
        // The nickname with the shown edition's icon, and the experience under it, centered on
        // the bar between the level and those numbers
        const shown = shownEdition(data.selectedMemberCategory);
        const who = put(bar, 'div', 'ga-barwho', 0, 15, LEFT_W - 18, 70);
        const name = el('div', 'ga-namerow');
        // Arena has its own edition icons, and a player icon when none is shown
        if (arena) name.appendChild(img(`${ARENA_ART}editions/${shown || 'Default'}.webp`, 'ga-edition'));
        else if (shown) name.appendChild(img(EDITION_ART + shown + '.webp', 'ga-edition'));
        const nick = el('span', 'ga-nick', data.nickname || data.accountId);
        nick.style.color = NAME_COLORS[shown] || '#c5c3b2';
        name.appendChild(nick);
        const exp = el('div', 'ga-exprow');
        exp.appendChild(uiImg('icon_experience_big', 'ga-exp-icon'));
        exp.appendChild(el('span', 'ga-exp', spaced(data.experience)));
        who.append(name, exp);

        // Side, then ending, prestige and the league badge below it (Arena has none of the three)
        const side = String(data.side || '').toLowerCase();
        if (side === 'usec' || side === 'bear') panel.appendChild(at(uiImg(`icon_${side}`, 'ga-abs'), 6, 127, 128, 128));
        if (arena) {
            // Arena's battle pass where EFT has ending and prestige: the running season's emblem
            // and the player's level in it, as the game draws them: the emblem in color and the
            // plate orange once the pass is maxed, before that the emblem greyed out and the plate
            // in the pass's own color
            const passes = data.battlePasses || [];
            const current = passes.find(p => p.current) || passes[passes.length - 1];
            if (current) {
                const maxed = typeof current.max === 'number' && current.level >= current.max;
                const emblem = img(`${ARENA_ART}bp-emblem.webp`, 'ga-abs ga-contain ga-bp-emblem' + (maxed ? '' : ' is-unfinished'));
                panel.appendChild(at(emblem, 30, 280, 80, 80));
                const plate = put(panel, 'div', 'ga-bp-level' + (maxed ? ' is-maxed' : ''), 32, 372, 75, 65);
                if (!maxed) plate.style.setProperty('--bp-color', current.color || '#006c87');
                plate.appendChild(el('span', 'ga-bp-level-text', String(current.level)));
                tip(plate, t('arenaPass'));
            }
        }
        const end = arena ? null : data.ending;
        const ending = end && end.systemName ? img(ENDING_ART + encodeURIComponent(end.systemName) + '.webp', 'ga-slotbox-img') : null;
        if (!arena) {
            slotBox(panel, 6, 260, t('ending'), ending,
                ending ? String((_lang === 'zh' ? end.ch : end.en) || end.en || end.systemName).replace(/\s*\n\s*/g, ' ') : null);
            const pIcon = prestigeIcon(data.prestigeLevel);
            // which game mode the prestige was earned in, on hover
            const pMode = data.prestigeLevel && data.prestigeGameMode
                ? /** @type {(m: string) => string} */ (t('prestigeMode'))(
                    /** @type {Record<string, string>} */ (t('prestigeModes'))[data.prestigeGameMode] || data.prestigeGameMode)
                : null;
            slotBox(panel, 6, 411, t('prestige'), pIcon ? img(pIcon, 'ga-slotbox-img') : null, pMode);
        }
        const league = data.league;
        if (league && league.rank) {
            const roman = rankNumeral(league.rank);
            const badge = put(panel, 'div', 'ga-league', 10, 567, 120, 120);
            const numeral = el('span', 'ga-league-numeral', roman);
            badge.appendChild(numeral);
            // The badge's edges are see-through, so the numeral only stays without a picture
            const pic = img(`${LEAGUE_ART}${league.rank}.webp`, 'ga-league-img');
            pic.addEventListener('load', () => numeral.remove());
            badge.appendChild(pic);
            tip(badge, `${(loc(league.name) || '').toUpperCase()} ${roman}`.trim());
        }

        // The worn clothing at the bottom of the column, as the game's clothing service sorts it:
        // the upper body (the profile's body piece) and the lower body (its feet piece), each
        // with the game's icon of it and the name of the suit it comes from on hover. A piece
        // with no icon here yet keeps the empty slot's cross.
        const custom = data.customization || {};
        const names = data.clothing || {};
        [['body', 'upperBody', 711], ['feet', 'lowerBody', 862]].forEach(([part, label, y]) => {
            const id = custom[part];
            if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id)) {
                slotBox(panel, 6, y, t(label), null, null);
                return;
            }
            const icon = img(`${CLOTHING_ART}${id}.webp`, 'ga-clothing-img');
            const box = slotBox(panel, 6, y, t(label), icon, loc(names[part]) || null);
            icon.addEventListener('error', () => {
                const inner = box.querySelector('.ga-slotbox-inner');
                if (inner) inner.appendChild(at(uiImg('Cross', 'ga-abs'), 52, 51, 20, 20));
            });
        });

        // The loadout board, where the game draws the model (renderScreen fills it)
        const boardW = 840;
        const boardH = Math.round(boardW * BOARD_H / BOARD_W);
        const board = put(panel, 'div', 'atlas-lookup-board', 146, 127, boardW, boardH);
        board.id = 'atlas-lookup-board';
        // The player's own character, drawn by Kitbash!, takes the place of the stock PMC behind
        // the slots once it has loaded, darkened under the slots, with a button over the board's
        // free top left corner that fades the slots out to show the character alone. It goes in
        // as an <img>, the board's first child, rather than a background on the board's ::before:
        // Save image copies <img> elements but left the background out. renderBoard keeps it
        // as the first child whenever it redraws the board.
        // With Kitbash!'s 3D full body (character.full3d) the picture holds the player's own
        // weapons, every carried one where the game puts it: a weapon dropdown (with more than
        // one weapon) picks the one in hand, a pose dropdown the pose. Each choice is its own
        // picture address; the sprite full body stays as the fallback when one won't load.
        const full3d = data.character && data.character.full3d;
        const sprite = data.character && data.character.full;
        const full = full3d && typeof full3d.url === 'string' ? full3d.url : sprite;
        if (typeof full === 'string') {
            const pic = new Image();
            pic.addEventListener('error', () => {
                // the 3D picture couldn't be drawn: the sprite one, once
                if (full3d && typeof sprite === 'string' && pic.dataset.fallback !== '1') {
                    pic.dataset.fallback = '1';
                    pic.src = sprite;
                }
            }, { once: true });
            pic.addEventListener('load', () => {
                pic.className = 'ga-character';
                pic.alt = '';
                pic.draggable = false;
                board.prepend(pic);
                board.classList.add('has-character');
                board.classList.toggle('is-gear-hidden', _gearHidden);
                const toggle = put(panel, 'button', 'ga-btn ga-gear-toggle', 154, 133, 150, 40);
                toggle.setAttribute('type', 'button');
                const label = el('span', 'ga-btn-label');
                toggle.appendChild(label);
                // the 3D full body's weapon and pose dropdowns, while the slots are hidden
                const choices = full3d && pic.dataset.fallback !== '1' ? characterChoices(panel, data, full3d, pic) : null;
                const show = () => {
                    label.textContent = t(_gearHidden ? 'showGear' : 'hideGear');
                    toggle.classList.toggle('is-selected', _gearHidden);
                    toggle.setAttribute('aria-pressed', String(_gearHidden));
                    if (choices) choices.style.display = _gearHidden ? '' : 'none';
                };
                show();
                toggle.addEventListener('click', () => {
                    _gearHidden = !_gearHidden;
                    // a weapon opened from the board goes with its slots; a favorite's stays
                    if (_gearHidden && _open && !_open.startsWith('fav:')) closeWeaponPopover();
                    board.classList.toggle('is-gear-hidden', _gearHidden);
                    show();
                });
            }, { once: true });
            kitbashWorking(board, pic);
            if (full3d && full === full3d.url && EFTForge.atlasMode) {
                // a 3D picture may wait its turn behind another of this visitor's being drawn;
                // one that won't load goes to the error handler's sprite
                EFTForge.atlasMode.loadPicture(full, () => document.contains(board))
                    .then((ok) => { if (ok) pic.src = full; else pic.dispatchEvent(new Event('error')); });
            } else {
                pic.src = full;
            }
        }

        // The account, in one row under the board, then the battle pass banner
        put(panel, 'div', 'ga-panelfacts', 0, 127 + boardH + 22, LEFT_W, 60).appendChild(accountFacts(data));
        // The season's progress: the battle pass, and the seasonal rewards beside it. Only the
        // PvP Season mode has a season, though the other modes' profiles carry the fields too
        const pass = data.battlePass;
        const rewards = data.seasonalRewards;
        if (data.mode === 'season' && ((pass && pass.total) || (rewards && rewards.total))) {
            const banner = put(panel, 'div', 'ga-pass', 27, 127 + boardH + 106, LEFT_W - 54, 112);
            const title = put(banner, 'div', 'ga-pass-title', 24, 0, 560, 112);
            title.appendChild(el('div', 'ga-pass-season', /** @type {(n: number) => string} */ (t('seasonLabel'))(SEASON.number)));
            title.appendChild(el('div', 'ga-pass-name', /** @type {(name: string) => string} */ (t('passName'))(SEASON.name)));
            const column = (x, label, p) => {
                if (!p || !p.total) return;
                put(banner, 'div', 'ga-pass-label', x, 34, 200, 16, label);
                put(banner, 'div', 'ga-pass-value', x, 54, 200, 26, `${p.completed} / ${p.total}`);
            };
            column(LEFT_W - 470, t('passProgress'), pass);
            column(LEFT_W - 230, t('seasonal').toUpperCase(), rewards);
        } else {
            // no banner: the panel ends under the account row, with the same margin below it
            panel.style.height = `${127 + boardH + 22 + 60 + 21}px`;
        }
        return panel;
    }

    // The 3D full body's weapon and pose dropdowns (the site's own, utils.js setupCustomSelect),
    // beside the gear toggle in the board's free top band, shown while the slots are hidden
    // (the gear toggle shows and hides them). A new choice loads the picture for it first and
    // only then swaps it in, so the board never shows a blank; one that won't load leaves the
    // last picture. Returns the dropdowns' row.
    function characterChoices(panel, data, full3d, pic) {
        const weapons = Array.isArray(full3d.weapons) ? full3d.weapons : [];
        const poses = full3d.poses || {};
        let hand = full3d.hand || null;
        let pose = 'default';
        const row = put(panel, 'div', 'ga-char-choices', 312, 133, 416, 40);
        const select = (id, label) => {
            // a profile drawn again (another mode) replaces the last one's dropdowns
            const old = document.getElementById(id + '-custom');
            if (old) {
                old.dispatchEvent(new Event('eftforge:dispose-select'));
                old.remove();
            }
            const last = document.getElementById(id);
            if (last) last.remove();
            const node = /** @type {HTMLSelectElement} */ (el('select', 'ga-char-select'));
            node.id = id;
            node.setAttribute('aria-label', label);
            row.appendChild(node);
            return node;
        };
        // on the backend, which locally is another port than the page's (as placeDrawings does)
        const address = () => `${EFTForge.config?.API_BASE || ''}/atlas/api/lookup-render/${full3d.spec}/${hand || 'none'}/${pose}`;
        const board = document.getElementById('atlas-lookup-board');
        const swap = () => {
            // stands for the choice's picture while it loads (it may wait its turn behind
            // another being drawn), so the working logo shows until it's in
            const next = new Image();
            const want = address();
            kitbashWorking(board, next);
            const load = EFTForge.atlasMode ? EFTForge.atlasMode.loadPicture(want, () => address() === want) : Promise.resolve(true);
            load.then((ok) => {
                if (ok && address() === want) pic.src = want;
                next.dispatchEvent(new Event(ok ? 'load' : 'error'));
            });
        };
        const option = (value, text, selected) => {
            const opt = el('option', null, text);
            opt.value = value;
            opt.selected = selected;
            return opt;
        };
        let poseSelect = null;
        const fillPoses = () => {
            const list = Array.isArray(poses[hand || 'none']) ? poses[hand || 'none'] : [];
            if (!list.some((p) => p.id === pose)) pose = 'default';
            if (!poseSelect) return;
            poseSelect.replaceChildren(...list.map((p) => option(p.id, _lang === 'zh' ? p.zh : p.en, p.id === pose)));
            const wrap = document.getElementById('ga-pose-select-custom');
            if (wrap) wrap.style.display = list.length > 1 ? '' : 'none';
        };
        if (weapons.length > 1) {
            const weaponSelect = select('ga-held-select', t('heldWeapon'));
            weaponSelect.replaceChildren(
                ...weapons.map((w) => {
                    const node = (data.slots || []).find((n) => n.slot === w.slot);
                    return option(w.slot, node ? shortName(node) : w.slot, w.slot === hand);
                }),
                option('none', t('noWeapon'), !hand),
            );
            setupCustomSelect('ga-held-select');
            weaponSelect.addEventListener('change', () => {
                hand = weaponSelect.value === 'none' ? null : weaponSelect.value;
                fillPoses();
                swap();
            });
        }
        poseSelect = select('ga-pose-select', t('pose'));
        fillPoses();
        setupCustomSelect('ga-pose-select');
        fillPoses();
        poseSelect.addEventListener('change', () => {
            pose = poseSelect.value;
            swap();
        });
        // the label on the box only: not on the open list's options
        row.querySelectorAll('.custom-select-wrapper').forEach((w, i) => {
            const box = w.querySelector('.custom-select-trigger');
            if (box) tip(/** @type {HTMLElement} */ (box), i === 0 && weapons.length > 1 ? t('heldWeapon') : t('pose'));
        });
        return row;
    }

    // A panel on the profile's right side: a bordered header with an icon, then its body
    function panel(parent, title, icon) {
        const box = el('section', 'ga-panel');
        const head = el('div', 'ga-panel-head');
        if (icon) head.appendChild(uiMask(icon, 'ga-panel-icon'));
        head.appendChild(el('span', '', title));
        box.appendChild(head);
        const body = el('div', 'ga-panel-body');
        box.appendChild(body);
        parent.appendChild(box);
        return body;
    }

    // The game's progress bar: a frame, the gray gradient fill, a 1 px border
    function progressBar(parent, fraction, cls) {
        const bar = el('div', 'ga-progress' + (cls ? ' ' + cls : ''));
        const fill = el('div', 'ga-progress-fill');
        fill.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
        bar.appendChild(fill);
        parent.appendChild(bar);
        return bar;
    }

    // "31 out of 131 achievements earned (24%)", in the page's language
    // An achievement's hover card: its name, what it takes, and how many players have it
    function achievementTooltipHtml(a) {
        const name = loc({ en: a.en?.name, ch: a.ch?.name }) || a.id;
        const desc = loc({ en: a.en?.description, ch: a.ch?.description });
        const share = typeof a.percent === 'number'
            ? `<div class="ga-tip-sub">${escapeHtml(/** @type {(n: number) => string} */ (t('earnedBy'))(a.percent))}</div>` : '';
        return `<div class="atlas-lookup-perk-tip-name">${escapeHtml(name)}</div>${desc ? `<div>${escapeHtml(desc)}</div>` : ''}${share}`;
    }

    // "31/131", the count big, as the game's rare achievements panel shows it
    function bigCount(done, total) {
        const value = el('div', 'ga-bigcount');
        value.appendChild(el('span', 'ga-bigcount-n', done));
        value.appendChild(document.createTextNode(`/${total}`));
        return value;
    }

    function achievementProgress(ach) {
        const done = (ach.done || []).length;
        const total = ach.total || done;
        const fmt = /** @type {(n: number, total: number, pct: number) => string} */ (t('achProgress'));
        return { done, total, text: fmt(done, total, total ? Math.round(done * 100 / total) : 0) };
    }

    function itemTile(node, noLink = false) {
        const tile = el('div', 'ga-item');
        tile.style.background = SLOT_COLORS[node.bg] || SLOT_COLORS.default;
        const picture = node.render || node.image || node.icon;
        if (picture) tile.appendChild(img(picture, 'ga-item-img'));
        const tag = node.dogtag;
        if (tag && tag.nickname) {
            tile.appendChild(el('span', 'ga-item-name', tag.nickname));
            if (tag.level) tile.appendChild(el('span', 'ga-item-sub', tag.level));
        } else {
            tile.appendChild(shortHtml(el('span', 'ga-item-name'), shortName(node)));
        }
        let html = `<div class="atlas-lookup-perk-tip-name">${escapeHtml(itemName(node))}</div>`;
        if (tag) {
            html += `<div>${escapeHtml(tag.nickname)}${tag.level ? ` (${escapeHtml(t('level'))} ${tag.level})` : ''}</div>`;
            if (tag.killer) html += `<div>${escapeHtml(t('killedBy'))} ${escapeHtml(tag.killer)}</div>`;
            if (tag.weapon && loc(tag.weapon)) html += `<div>${escapeHtml(t('with'))} ${escapeHtml(loc(tag.weapon))}</div>`;
            if (tag.time) html += `<div class="ga-tip-sub">${escapeHtml(formatTime(tag.time))}</div>`;
        }
        tipHtml(tile, html);
        const link = noLink ? null : builderLink(node.build);
        if (!link) return tile;
        const a = /** @type {HTMLAnchorElement} */ (el('a', 'ga-item ga-item-link'));
        a.href = link;
        a.target = '_blank';
        a.rel = 'noopener';
        a.append(...Array.from(tile.childNodes));
        a.style.background = tile.style.background;
        tipHtml(a, html + (node.build.complete ? '' : `<div class="ga-tip-sub">${escapeHtml(t('partial'))}</div>`));
        return a;
    }

    // A player's name as a link to their lookup, as tarkov.dev links players: the page looks
    // them up in place (a new tab or window gets the address instead)
    function playerLink(name, accountId) {
        const mode = _last ? _last.mode : _mode;   // the shown profile's
        if (!accountId || !/^[0-9]{1,12}$/.test(accountId)) return document.createTextNode(name);
        const link = /** @type {HTMLAnchorElement} */ (el('a', 'ga-fav-link', name));
        link.href = profilePath(mode, accountId);
        link.addEventListener('click', e => {
            if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
            e.preventDefault();
            openPlayer(accountId, mode);
        });
        return link;
    }

    // A favorite: its tile, and for a dogtag what's on it as tarkov.dev writes it: "<owner>
    // killed by <killer> using <weapon>", both players linked to their profiles, then when
    function favoriteEntry(node) {
        const tile = itemTile(node);
        const tag = node.dogtag;
        if (!tag) return tile;
        const entry = el('div', 'ga-fav');
        entry.appendChild(tile);
        const text = el('div', 'ga-fav-text');
        text.appendChild(el('div', 'ga-fav-name', itemName(node)));
        const line = el('div', 'ga-fav-line');
        line.appendChild(playerLink(tag.nickname, tag.accountId));
        if (tag.killer) {
            const status = tag.status === 'Killed by' || !tag.status ? t('killedBy') : tag.status;
            line.appendChild(document.createTextNode(` ${_lang === 'zh' ? status : status.toLowerCase()} `));
            line.appendChild(playerLink(tag.killer, tag.killerAccountId));
        }
        if (tag.weapon && loc(tag.weapon)) line.appendChild(document.createTextNode(` ${t('with')} ${loc(tag.weapon)}`));
        text.appendChild(line);
        if (tag.time) text.appendChild(el('div', 'ga-fav-time', formatTime(tag.time)));
        entry.appendChild(text);
        return entry;
    }

    // PROFILE: the other player profile window, as the live game draws it
    // The game modes a lookup can come from, in the switch's order. Each needs its own
    // account upstream; one without gets the provider's "mode" error (errMode). A closed one's
    // servers are gone (the season ended), so it stays on the switch greyed out with that reason,
    // and the server answers "closed" for it too (atlas_health.CLOSED_MODES). Reopen both for the
    // next season
    const GAME_MODES = [
        { key: 'pve', live: true },
        { key: 'pvp', live: true },
        { key: 'season', live: true },
        { key: 'arena', live: true },
    ];
    // The mode the next lookup is for: the header's mode switch picks it (EFTForge.atlasMode, set up
    // in init). A profile on the page or still loading keeps the mode it was looked up in (data.mode)
    let _mode = 'pvp';

    // The game mode switch over the dashboard. Each mode needs its own account to look players up
    // from, so only the ones in GAME_MODES marked live can be picked
    function modeSwitch(stats, statsW, mode, accountId) {
        put(stats, 'div', 'ga-stats-buttons', 0, 0, statsW, 50);
        const modes = /** @type {Record<string, string>} */ (t('modes'));
        // filling the band edge to edge, so its border is theirs (no double lines), each mode in
        // its color as in the header's switch
        const modeW = (statsW - 2) / GAME_MODES.length;
        GAME_MODES.forEach(({ key, live, closed }, i) => {
            const state = key === mode ? ' is-selected' : live ? '' : ' is-disabled';
            const last = i === GAME_MODES.length - 1 ? ' is-last' : '';
            const btn = put(stats, 'div', 'ga-btn ga-mode-btn' + state + last, i * modeW, 0, modeW, 49);
            btn.dataset.mode = key;
            if (key !== mode && closed) btn.title = /** @type {Record<string, string>} */ (t('errTitles')).closed;
            btn.appendChild(el('span', 'ga-btn-label', modes[key]));
            if (key === mode || !live) return;
            // looks this player up in that mode, and the header's switch follows (the header's own
            // buttons never look anyone up)
            const open = () => {
                EFTForge.atlasMode.select(key);
                view(accountId, '', key);
            };
            btn.setAttribute('role', 'button');
            btn.tabIndex = 0;
            btn.addEventListener('click', open);
            btn.addEventListener('keydown', e => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                open();
            });
        });
    }

    function profileSection(body, data) {
        leftPanel(body, data, 24, 0);
        const rightX = 24 + LEFT_W + 16;
        const right = put(body, 'div', 'ga-right', rightX, 0, SCREEN_W - 24 - rightX);
        const statsW = SCREEN_W - 24 - rightX - 16;

        // Statistics: the game mode switch over the dashboard
        const stats = el('div', 'ga-stats');
        stats.style.width = `${statsW}px`;
        right.appendChild(stats);
        modeSwitch(stats, statsW, data.mode, String(data.accountId));
        const arena = isArena(data);
        const s = arena ? arenaDash(data) : dashStats(data.stats, 'overall');
        const labels = /** @type {Record<string, string>} */ (t(arena ? 'arenaDash' : 'dash'));
        const shown = value => (typeof value === 'number' ? value.toLocaleString('en-US') : value);
        // EFT's dashboard has seven columns, Arena's six, each line's first row with the game's icons
        const pitch = (statsW - 26) / s.first.length;
        const cellW = pitch - 20;
        s.first.forEach(([key, value], i) => {
            const x = 13 + i * pitch;
            const icon = arena ? `${ARENA_ART}stats/${key}.webp` : `${STAT_ART}${key}.webp`;
            stats.appendChild(at(img(icon, 'ga-abs ga-dash-icon'), x, 70, cellW, 36));
            put(stats, 'div', 'ga-dash-count', x, 106, cellW, 30, shown(value));
            put(stats, 'div', 'ga-dash-desc', x, 136, cellW, 57, labels[key]);
        });
        s.second.forEach(([key, value], i) => {
            const x = 13 + i * pitch;
            put(stats, 'div', 'ga-dash-count', x, 193, cellW, 35, shown(value));
            put(stats, 'div', 'ga-dash-desc', x, 228, cellW, 45, labels[key]);
        });

        const panels = el('div', 'ga-panels');
        panels.style.width = `${statsW}px`;
        right.appendChild(panels);

        // Rare achievements: the progress, then the nine rarest the player has
        const ach = data.achievements || {};
        const rare = panel(panels, t(arena ? 'playerAchievements' : 'rareAchievements'), 'Achivement_icon');
        const prog = achievementProgress(ach);
        const top = el('div', 'ga-ach-progress');
        top.appendChild(el('div', 'ga-ach-text', prog.text));
        const row = el('div', 'ga-ach-barrow');
        progressBar(row, prog.total ? prog.done / prog.total : 0);
        row.appendChild(bigCount(prog.done, prog.total));
        top.appendChild(row);
        rare.appendChild(top);
        // By the share of players who have each, then by its rarity tier, which is all there is in
        // PvE (its backend sends no shares)
        const tier = a => ['Legendary', 'Rare', 'Seasonal', 'Common'].indexOf(a.rarity) >>> 0;
        const rarest = (ach.done || []).slice()
            .sort((a, b) => (a.percent ?? 100) - (b.percent ?? 100) || tier(a) - tier(b)).slice(0, 9);
        const badges = el('div', 'ga-badges');
        if (!rarest.length) badges.appendChild(el('div', 'ga-empty', t('noAchievements')));
        for (const a of rarest) {
            const icon = achievementIcon(a.id, arena);
            const badge = el('div', 'ga-badge');
            if (icon) badge.appendChild(img(icon, 'ga-badge-img'));
            badges.appendChild(tipHtml(badge, achievementTooltipHtml(a)));
        }
        rare.appendChild(badges);
        // Arena keeps no favorites or seasonal modifiers, but has its battle passes
        if (arena) {
            passesPanel(panels, data);
            return;
        }

        // Favorite weapons, then everything else the player favorited
        const favorites = data.favorites || [];
        for (const [weapons, title, icon, empty] of [
            [true, t('favWeapons'), 'Favorite_weapon', t('noFavWeapons')],
            [false, t('favorites'), 'Favorite_item_achivement', t('noFavItems')],
        ]) {
            const box = panel(panels, /** @type {string} */ (title), /** @type {string} */ (icon));
            const list = favorites.filter(f => !!f.build === weapons);
            const items = el('div', 'ga-items');
            if (!list.length) items.appendChild(el('div', 'ga-empty', /** @type {string} */ (empty)));
            for (const f of list) {
                if (!weapons) {
                    items.appendChild(favoriteEntry(f));
                    continue;
                }
                // a weapon opens beside its tile as the board's do, its builder link in there
                const key = `fav:${favorites.indexOf(f)}`;
                const tile = itemTile(f, true);
                tile.classList.add('ga-item-link');   // a weapon's wide tile, as the link was
                tile.dataset.fav = key;
                expandable(tile, f, _open === key, () => {
                    _open = _open === key ? null : key;
                    renderBoard(data);
                });
                items.appendChild(tile);
            }
            box.appendChild(items);
        }

        // Selected modifiers: the bonuses on green, the drawbacks on red, an icon each. Seasonal
        // modifiers only exist in the PvP Season mode
        if (data.mode !== 'season') return;
        const own = (data.perks && data.perks.personal) || [];
        const mods = panel(panels, t('modifiers'), 'Achivement_icon');
        if (!own.length) mods.appendChild(el('div', 'ga-empty', t('noModifiers')));
        else {
            const halves = el('div', 'ga-mods');
            for (const [kind, list] of [
                ['bonus', own.filter(p => (p.points || 0) <= 0)],
                ['drawback', own.filter(p => (p.points || 0) > 0)],
            ]) {
                const half = el('div', 'ga-mods-half ' + kind);
                for (const p of list) half.appendChild(perkTile(p));
                halves.appendChild(half);
            }
            mods.appendChild(halves);
        }
    }

    // Arena's dashboard as the game lays it out: icons over victories, win rate, kills,
    // headshot kills, deaths and time online; then K/D, the streaks, defeats, quits and matches
    function arenaDash(data) {
        const a = arenaNumbers(arenaOverall(data.arenaStats));
        return {
            first: [['victories', a.wins], ['winrate', a.winFraction], ['kills', a.kills],
                ['headshots', a.headshots], ['deaths', a.deaths], ['online', arenaHours(data.arenaStats.time)]],
            second: [['kd', a.kd], ['winStreak', a.winStreak], ['loseStreak', a.loseStreak],
                ['losses', a.losses], ['left', a.left], ['games', a.games]],
        };
    }

    // Time online as Arena writes it: whole hours rounded, then the minutes ("1169h 42m")
    function arenaHours(seconds) {
        if (typeof seconds !== 'number') return '-';
        return `${Math.round(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
    }

    // ARENA STATISTICS: a card per Arena mode, three to a row
    function arenaStatisticsSection(body, data) {
        const W = SCREEN_W - 48;
        const cardW = (W - 2 * 21) / 3;
        const wrap = put(body, 'div', 'ga-arena-cards', 24, 0, W, null);
        const modes = /** @type {Record<string, string>} */ (t('arenaModes'));
        const rows = /** @type {Record<string, string>} */ (t('arenaRows'));
        for (const mode of arenaModeKeys(data.arenaStats)) {
            const counters = mode === 'UnrankedOverall' ? arenaOverall(data.arenaStats) : data.arenaStats.modes[mode];
            const a = arenaNumbers(counters);
            const card = el('div', 'ga-statcard');
            card.style.width = `${cardW}px`;
            const head = el('div', 'ga-panel-head');
            // As in game: the mode's small logo, then "<mode> statistics"
            const logo = ARENA_MODE_LOGOS[mode];
            if (logo) head.appendChild(img(`${ARENA_ART}modes/${logo}.webp`, 'ga-mode-logo'));
            const name = modes[mode] || mode.replace(/^Unranked/, '');
            head.appendChild(el('span', '', /** @type {(name: string) => string} */ (t('modeStats'))(name)));
            card.appendChild(head);
            const list = el('div', 'ga-statlist');
            const line = (label, value) => {
                const row = el('div', 'ga-statrow');
                row.appendChild(el('span', 'ga-statrow-label', label));
                row.appendChild(el('span', 'ga-statrow-dots'));
                row.appendChild(el('span', 'ga-statrow-value', typeof value === 'number' ? value.toLocaleString('en-US') : value));
                list.appendChild(row);
            };
            // The worked-out rows first (the overall card opens with when the account was made),
            // then every counter the game keeps for the mode, in a fixed order, unknown ones last
            if (mode === 'UnrankedOverall' && data.registered) line(rows.registered, unixTime(data.registered));
            line(rows.kd, a.kd);
            if (typeof counters.ArenaWins === 'number') line(rows.winRate, `${percentOf(a.wins, a.games)}%`);
            line(rows.avgKills, a.games ? (a.kills / a.games).toFixed(2) : '0');
            if (typeof counters.Headshots === 'number') line(rows.headshotRate, `${percentOf(a.headshots, a.kills)}%`);
            const known = /** @type {Record<string, string>} */ (t('arenaCounters'));
            const keys = Object.keys(counters || {});
            for (const key of [...ARENA_COUNTER_ORDER.filter(k => keys.includes(k)), ...keys.filter(k => !ARENA_COUNTER_ORDER.includes(k))]) {
                line(known[key] || key.replace(/([a-z])([A-Z])/g, '$1 $2'), counters[key]);
            }
            card.appendChild(list);
            wrap.appendChild(card);
        }
        if (!wrap.children.length) wrap.appendChild(el('div', 'ga-empty', '-'));
    }

    // STATISTICS: every counter the lookup has, for the PMC and the Scav together and apart,
    // as three cards side by side
    function statisticsSection(body, data) {
        const views = /** @type {Record<string, string>} */ (t('statViews'));
        const rows = /** @type {Record<string, string>} */ (t('statRows'));
        ['overall', 'pmc', 'scav'].forEach((view, i) => {
            const s = dashStats(data.stats, view);
            const cardW = (SCREEN_W - 48 - 2 * 21) / 3;
            const card = put(body, 'div', 'ga-statcard', 24 + i * (cardW + 21), 0, cardW, null);
            const head = el('div', 'ga-panel-head');
            head.appendChild(el('span', '', views[view]));
            card.appendChild(head);
            const list = el('div', 'ga-statlist');
            const first = Object.fromEntries(s.first);
            for (const [key, value] of [
                ['raids', s.raids], ['survived', first.survived], ['rate', `${percentOf(first.survived, s.raids)} %`],
                ['kd', s.kd], ['totalKd', s.totalKd], ['pmcKills', s.pmcKills], ['aiKills', s.aiKills],
                ['kia', first.kia], ['mia', first.mia], ['awol', first.awol], ['runs', Object.fromEntries(s.second).runs],
                ['transits', s.transits], ['leave', `${s.leaveRate} %`], ['streak', Object.fromEntries(s.second).streak],
                ['online', first.online],
            ]) {
                const line = el('div', 'ga-statrow');
                line.appendChild(el('span', 'ga-statrow-label', rows[key]));
                line.appendChild(el('span', 'ga-statrow-dots'));
                line.appendChild(el('span', 'ga-statrow-value', typeof value === 'number' ? value.toLocaleString('en-US') : value));
                list.appendChild(line);
            }
            card.appendChild(list);
        });
    }

    // The skills to show, in the order picked: the game's own (default), most leveled first,
    // or most recently leveled first; only one class of skill, or all
    let _skillSort = 'default';
    let _skillType = 'all';
    function skillOrder(skills, sort, type) {
        const list = (skills || []).filter(s => type === 'all' || skillClass(s.id) === type);
        if (sort === 'level') return list.slice().sort((a, b) => (b.progress || 0) - (a.progress || 0));
        if (sort === 'recent') return list.slice().sort((a, b) => (b.lastAccess || 0) - (a.lastAccess || 0));
        // The game's own order, class by class as SKILL_CLASSES lists them; not the order a
        // profile happens to send them in, which differs between modes. Unknown skills go last
        const rank = id => {
            const i = GAME_SKILL_ORDER.indexOf(id);
            return i < 0 ? GAME_SKILL_ORDER.length : i;
        };
        return list.map((s, i) => [s, i]).sort(([a, i], [b, j]) => (rank(a.id) - rank(b.id)) || (i - j)).map(([s]) => s);
    }

    // A number in a .NET style format as the skill texts write them: {0:0.#%} is a percentage
    // with up to one decimal, {0:0.#} the number itself, {0} as it is
    function netFormat(value, format) {
        if (typeof value !== 'number') return String(value);
        const pct = /%$/.test(format || '');
        const digits = ((format || '').match(/\.([#0]+)/) || ['', ''])[1].length;
        const scale = 10 ** digits;
        // toFixed first, so float noise (0.6000000001) doesn't tip the rounding
        const rounded = Math.round(Number((pct ? value * 100 : value).toFixed(6)) * scale) / scale;
        return String(rounded) + (pct ? '%' : '');
    }

    // What one buff is worth at this level: each level adds k up to level 50 (from b, to at
    // most cap); at elite, e where it has one. An elite bonus without a value is just on
    function buffValue(buff, level, elite) {
        if (elite && buff.e !== undefined) return buff.e;
        if (buff.k === undefined) return elite;
        const value = (buff.b || 0) + buff.k * Math.min(level, 50);
        return buff.cap !== undefined ? Math.min(value, buff.cap) : value;
    }

    // A skill's hover card, as the game's skill tooltip has it: the name, the level, what the
    // skill is, then each bonus at the player's level. Elite only bonuses show from elite on,
    // a few the game drops at elite go, and nothing shows at level 0
    function skillTooltipHtml(skill, level, elite) {
        const data = EFTForge.atlasSkillBuffs;
        const texts = data ? (data.text[_lang === 'zh' ? 'ch' : 'en'] || data.text.en) : {};
        const says = key => texts[key] || (data && data.text.en[key]) || '';
        let html = `<div class="ga-skilltip-name">${escapeHtml(loc(skill.name) || skill.id)}</div>`
            + `<div class="ga-skilltip-level${elite ? ' is-elite' : ''}">${escapeHtml(elite ? t('eliteLevel') : `${t('levelColon')} ${level}`)}</div>`;
        const about = says(`${skill.id}Description`);
        if (about) html += `<div class="ga-skilltip-about">${escapeHtml(about)}</div>`;
        const buffs = ((data && data.skills[skill.id]) || [])
            .filter(b => level > 0 && !(b.t === 'E' && !elite) && !(b.t === 'P' && elite))
            // the game lists them by type (sort keeps the order within one): plain ones first,
            // then elite, switching, plebian
            .sort((a, b) => 'SEWP'.indexOf(a.t) - 'SEWP'.indexOf(b.t));
        const lines = buffs.map(b => {
            const raw = says(b.id);
            if (!raw) return '';
            const value = buffValue(b, level, elite);
            const text = escapeHtml(raw.replace(/\{0(?::([^}]*))?\}/g, (_, format) => netFormat(value, format)))
                .replace(/\[/g, '<span class="ga-skilltip-value">').replace(/\]/g, '</span>')
                .replace(/\n/g, '<br>');
            const tag = b.t === 'E' || (b.t === 'W' && elite) ? `<span class="ga-skilltip-elite">${escapeHtml(t('eliteTag'))}</span> ` : '';
            return `<li>${tag}${text}</li>`;
        }).filter(Boolean);
        if (lines.length) html += `<ul class="ga-skilltip-list">${lines.join('')}</ul>`;
        else if (data && data.skills[skill.id] && level === 0) html += `<div class="ga-skilltip-none">${escapeHtml(t('skillNoBonus'))}</div>`;
        return html;
    }

    // One skill as the skills tab draws it (Detailed Skill Panel), at (x, y), with when it
    // last went up
    // Experience a skill level takes, as the game counts it: a skill keeps 100 points a level,
    // but the first nine levels fill on less experience, 10 for level 0 up to 90 for level 8,
    // then 100 from level 9 on
    function skillLevelExp(level) {
        return level < 9 ? (level + 1) * 10 : 100;
    }

    // "<earned>/<needed>" for a skill's current level, as the game's skill screen writes it:
    // the level's share of its 100 points times its experience, rounded to two places and
    // printed without trailing zeros
    function skillProgressText(progress) {
        const level = Math.floor(progress / 100);
        const need = skillLevelExp(level);
        const earned = Math.round((progress % 100) / 100 * need * 100) / 100;
        return { earned: String(earned), need: String(need) };
    }

    function skillRow(parent, skill, x, y, w) {
        const row = put(parent, 'div', 'ga-skill', x, y, w, 100);
        const progress = skill.progress || 0;
        const elite = progress >= ELITE_PROGRESS;
        const level = Math.floor(progress / 100);
        tipHtml(row, skillTooltipHtml(skill, level, elite));
        put(row, 'div', 'ga-skill-frame' + (elite ? ' is-elite' : ''), -4, 0, 104, 104);
        const icon = skillIcon(skill.id);
        if (icon) row.appendChild(at(img(icon, 'ga-abs'), 3, 7, 90, 90));
        const badge = put(row, 'div', 'ga-skill-levelpanel', 0, 75, 25, 25);
        if (elite) badge.appendChild(at(uiImg('elite_icon', 'ga-abs'), 6, 6, 14, 14));
        else badge.appendChild(el('span', 'ga-skill-levelnum', level));
        const cls = SKILL_CLASSES[skillClass(skill.id)];
        const type = put(row, 'div', 'ga-skill-type', 110, 2, 25, 25);
        type.style.backgroundColor = cls.color;
        const letters = /** @type {Record<string, string>} */ (t('skillClass'));
        type.appendChild(el('span', '', letters[skillClass(skill.id)]));
        put(row, 'div', 'ga-skill-name', 138, 5, w - 138 - 210, 20, loc(skill.name) || skill.id);
        if (skill.lastAccess) {
            const day = new Date(skill.lastAccess * 1000).toLocaleDateString(_lang === 'zh' ? 'zh-CN' : 'en-US', EFTForge.utils.atlasZoneOptions());
            put(row, 'div', 'ga-skill-last', w - 203, 7, 200, 18, `${t('lastUsed')} ${day}`);
        }
        const bar = put(row, 'div', 'ga-skill-bar', 110, 41, w - 110, 27);
        const fill = put(bar, 'div', 'ga-skill-fill' + (elite ? ' is-elite' : ''), 0, 0, 0, 27);
        fill.style.width = `${elite ? 100 : progress % 100}%`;
        fill.setAttribute('aria-hidden', 'true');
        const levelText = put(row, 'div', 'ga-skill-level', 113, 70, 561, 21);
        if (elite) levelText.appendChild(el('span', 'ga-elite', t('eliteLevel')));
        else levelText.textContent = `${t('levelColon')} ${level}`;
        const prog = put(row, 'div', 'ga-skill-progress', w - 300, 74, 297, 21);
        if (elite) prog.appendChild(el('span', 'ga-skill-progress-value', t('maxed')));
        else {
            const { earned, need } = skillProgressText(progress);
            prog.appendChild(el('b', 'ga-skill-progress-value', earned));
            prog.appendChild(document.createTextNode(`/${need}`));
        }
    }

    // SKILLS AND ACHIEVEMENTS: the level and experience bar across the page, then the skills
    // (two columns) on the left half and the achievements on the right half
    function skillsSection(body, data) {
        const W = SCREEN_W - 48;
        const prog = put(body, 'div', 'ga-skillprog', 24, 0, W, 159);
        const level = data.level ?? _levels.get(String(data.accountId));
        const rank = rankIcon(level);
        if (rank) prog.appendChild(at(img(rank, 'ga-abs ga-contain'), 116, 30, 100, 100));
        put(prog, 'div', 'ga-level', 221, 44, 120, 72, level ?? '-');
        const bounds = data.levelExp;
        if (typeof level === 'number' && bounds && bounds.next) {
            const nextRank = rankIcon(level + 1);
            if (nextRank) prog.appendChild(at(img(nextRank, 'ga-abs ga-contain'), W - 316, 30, 100, 100));
            put(prog, 'div', 'ga-level', W - 211, 44, 120, 72, level + 1);
        }
        const current = put(prog, 'div', 'ga-exptext', 320, 85, 600, 27);
        current.appendChild(el('span', 'ga-exptext-label', t('expCurrent')));
        current.appendChild(document.createTextNode(spaced(data.experience)));
        const bar = put(prog, 'div', 'ga-expbar', 319, 56, W - 646, 27);
        if (bounds && bounds.next && typeof data.experience === 'number') {
            const fill = put(bar, 'div', 'ga-expbar-fill', 0, 0, 0, 27);
            fill.style.width = `${100 * Math.max(0, Math.min(1, (data.experience - bounds.current) / (bounds.next - bounds.current)))}%`;
            const remaining = put(prog, 'div', 'ga-exptext is-right', W - 927, 85, 600, 27);
            remaining.appendChild(el('span', 'ga-exptext-label', t('expRemaining')));
            remaining.appendChild(document.createTextNode(spaced(bounds.next - data.experience)));
        }
        const skills = ((data.skills && data.skills.common) || []);
        const half = (W - 24) / 2;
        // The game's Show and sort options over the skills, redrawing only the list
        const tools = put(body, 'div', 'ga-skilltools', 24, 179, half, 44);
        const list = put(body, 'div', 'ga-skilllist', 24, 235, half, 0);
        const colW = (half - 24 - 25) / 2;
        // A bar down the middle between the skills and the achievements, as tall as the longer
        const divider = put(body, 'div', 'ga-divider', 24 + half + 11, 179, 2, 0);
        let achCard = null;
        const sizeDivider = () => {
            const bottom = Math.max(list.offsetTop + list.offsetHeight, achCard ? achCard.offsetTop + achCard.offsetHeight : 0);
            divider.style.height = `${Math.max(0, bottom - 179)}px`;
        };
        const draw = () => {
            list.replaceChildren();
            const shown = skillOrder(skills, _skillSort, _skillType);
            list.style.height = `${Math.ceil(shown.length / 2) * 134 + 20}px`;
            if (!shown.length) put(list, 'div', 'ga-empty', 0, 20, half, 40, t('noSkills'));
            shown.forEach((skill, i) => skillRow(list, skill, 24 + (i % 2) * (colW + 25), 20 + Math.floor(i / 2) * 134, colW));
            sizeDivider();
            fitScreen();
        };
        const group = (label, options, current, set) => {
            const box = el('div', 'ga-skilltools-group');
            box.appendChild(el('span', 'ga-skilltools-label', label));
            const buttons = options.map(([key, text]) => {
                const btn = /** @type {HTMLButtonElement} */ (el('button', 'ga-seg' + (key === current() ? ' is-selected' : ''), text));
                btn.type = 'button';
                btn.addEventListener('click', () => {
                    set(key);
                    buttons.forEach(b => b.classList.toggle('is-selected', b === btn));
                    draw();
                });
                box.appendChild(btn);
                return btn;
            });
            tools.appendChild(box);
        };
        const types = /** @type {Record<string, string>} */ (t('skillTypes'));
        group(t('skillShow'), [['all', types.all], ['physical', types.physical], ['mental', types.mental],
            ['combat', types.combat], ['practical', types.practical]], () => _skillType, v => { _skillType = v; });
        const sorts = /** @type {Record<string, string>} */ (t('skillSorts'));
        group(t('skillSort'), [['default', sorts.default], ['level', sorts.level], ['recent', sorts.recent]],
            () => _skillSort, v => { _skillSort = v; });
        achCard = achievementsCard(body, data, 24 + half + 24, 179, half);
        draw();
    }

    // Which column each table is sorted by, kept across redraws
    const _sort = {};

    // Rows in a column's order: numbers and strings each their own way, blanks last either way
    function sortRows(rows, value, dir) {
        return rows.map((row, i) => ({ row, i, v: value(row) }))
            .sort((a, b) => {
                const blankA = a.v === null || a.v === undefined || a.v === '';
                const blankB = b.v === null || b.v === undefined || b.v === '';
                if (blankA || blankB) return blankA === blankB ? a.i - b.i : blankA ? 1 : -1;
                const c = typeof a.v === 'number' && typeof b.v === 'number'
                    ? a.v - b.v : String(a.v).localeCompare(String(b.v), _lang === 'zh' ? 'zh-CN' : 'en');
                return c * dir || a.i - b.i;
            })
            .map(x => x.row);
    }

    // A table sortable by any column. columns: [{label, value(row), cell(row) -> Node|string,
    // className, desc (first click sorts high to low)}]; the order stays in _sort[key].
    function sortableTable(key, columns, rows, initial) {
        const table = el('table', 'ga-table');
        const head = el('tr');
        const body = el('tbody');
        const draw = () => {
            const { col, dir } = _sort[key] || initial;
            head.querySelectorAll('th').forEach((th, i) => {
                th.setAttribute('aria-sort', i === col ? (dir > 0 ? 'ascending' : 'descending') : 'none');
            });
            body.replaceChildren();
            for (const row of sortRows(rows, columns[col].value, dir)) {
                const tr = el('tr');
                for (const c of columns) {
                    const td = el('td', c.className || '');
                    const content = c.cell(row);
                    if (content instanceof Node) td.appendChild(content);
                    else td.textContent = content;
                    tr.appendChild(td);
                }
                body.appendChild(tr);
            }
        };
        columns.forEach((c, i) => {
            const th = el('th', c.className || '');
            const btn = el('button', 'ga-sort', c.label);
            btn.type = 'button';
            btn.addEventListener('click', () => {
                const now = _sort[key] || initial;
                _sort[key] = { col: i, dir: now.col === i ? -now.dir : (c.desc ? -1 : 1) };
                draw();
            });
            th.appendChild(btn);
            head.appendChild(th);
        });
        const thead = el('thead');
        thead.appendChild(head);
        table.appendChild(thead);
        table.appendChild(body);
        draw();
        const wrap = el('div', 'ga-table-wrap');
        wrap.appendChild(table);
        return wrap;
    }

    // An icon and a label in one table cell
    function iconCell(src, text) {
        const cell = el('span', 'ga-iconcell');
        if (src) cell.appendChild(img(src, 'ga-cellicon'));
        cell.appendChild(el('span', '', text));
        return cell;
    }

    // The achievements: a slim summary (the progress, how many of each rarity), then every
    // achievement the player has in a compact table, sortable by any column, newest first
    function achievementsCard(body, data, x, y, w) {
        const ach = data.achievements || {};
        const prog = achievementProgress(ach);
        const card = put(body, 'div', 'ga-ach-card', x, y, w);
        // As the game's achievements tab: the text over the bar with the big count beside it,
        // then each rarity's count in a column of its own ("Common - 17")
        const summary = el('div', 'ga-ach-summary');
        const main = el('div', 'ga-ach-summary-main');
        main.appendChild(el('div', 'ga-ach-text', prog.text));
        const row = el('div', 'ga-ach-barrow');
        progressBar(row, prog.total ? prog.done / prog.total : 0);
        row.appendChild(bigCount(prog.done, prog.total));
        main.appendChild(row);
        summary.appendChild(main);
        const rarities = /** @type {Record<string, string>} */ (t('rarity'));
        const counts = el('div', 'ga-ach-rarities');
        for (const r of ['Common', 'Rare', 'Legendary', 'Seasonal']) {
            const n = (ach.done || []).filter(a => a.rarity === r).length;
            // Seasonal only where the mode has them
            if (r === 'Seasonal' && !n) continue;
            counts.appendChild(el('div', `ga-ach-rarity is-${r.toLowerCase()}`, `${rarities[r]} - ${n}`));
        }
        summary.appendChild(counts);
        card.appendChild(summary);
        const done = ach.done || [];
        if (!done.length) {
            card.appendChild(el('div', 'ga-empty', t('noAchievements')));
            return card;
        }
        const name = a => loc({ en: a.en?.name, ch: a.ch?.name }) || a.id;
        const desc = a => loc({ en: a.en?.description, ch: a.ch?.description });
        const order = ['Common', 'Rare', 'Legendary', 'Seasonal'];
        card.appendChild(sortableTable('achievements', [
            { label: t('achName'), value: name, cell: a => iconCell(achievementIcon(a.id, isArena(data)), name(a)) },
            { label: t('achDescription'), value: desc, cell: desc, className: 'ga-table-desc' },
            { label: t('achRarity'), value: a => order.indexOf(a.rarity), desc: true,
                cell: a => el('span', `ga-ach-rarityname is-${String(a.rarity || 'common').toLowerCase()}`, rarities[a.rarity] || a.rarity || '-') },
            { label: t('achPlayers'), value: a => a.percent, cell: a => (typeof a.percent === 'number' ? `${a.percent}%` : '-'), className: 'num' },
            { label: t('achDate'), value: a => a.at, cell: a => unixTime(a.at), className: 'num', desc: true },
        ], done, { col: 4, dir: -1 }));
        return card;
    }

    // One section of the page: an Atlas header band with the game's icon, then its body,
    // which is laid out in the game's coordinates and sized to what's in it (fitScreen)
    function section(screen, icon, title) {
        const sec = el('section', 'ga-section');
        const head = el('div', 'ga-section-head');
        if (icon) head.appendChild(uiMask(icon, 'ga-section-icon'));
        head.appendChild(el('span', '', title));
        sec.appendChild(head);
        const body = el('div', 'ga-section-body');
        sec.appendChild(body);
        screen.appendChild(sec);
        return body;
    }

    function renderScreen(data) {
        const screen = $('atlas-lookup-screen');
        screen.replaceChildren();
        const titles = /** @type {Record<string, string>} */ (t('tabs'));
        profileSection(section(screen, 'tab_icon_overall', titles.overall), data);
        if (isArena(data)) {
            // Arena: its modes' counters, then the achievements (it has no skills)
            arenaStatisticsSection(section(screen, 'tab_icon_overall', t('statistics')), data);
            achievementsCard(section(screen, 'tab_icon_skills', t('achievements').toUpperCase()), data, 24, 0, SCREEN_W - 48);
        } else {
            statisticsSection(section(screen, 'tab_icon_overall', t('statistics')), data);
            skillsSection(section(screen, 'tab_icon_skills', t('skillsAndAchievements')), data);
        }
        renderBoard(data);
        // When this profile was looked up sits beside the search bar, not in the account row
        $('atlas-lookup-when').textContent =
            `${t('when')}: ${formatTime(data.looked_up, true)}${data.cached ? ` (${t('cached')})` : ''}`;
        showPastNames(data);
        showBanCheck(data);
        fitScreen();
    }

    /* ===========================
       SEASONAL MODIFIERS: an icon each, with the game's text on hover
    =========================== */

    // A seasonal modifier's icon, tarkov.dev's copy named by the modifier's id
    function perkIcon(perk) {
        const id = perk && String(perk.id);
        return id && /^[0-9a-f]{24}$/.test(id) ? `${TARKOV_DEV_ART}${id}.webp` : null;
    }

    // A modifier's hover card: its name, its points, and what it does, a line each
    function perkTooltipHtml(perk) {
        const name = loc({ en: perk.en?.name, ch: perk.ch?.name }) || perk.id;
        const lines = loc({ en: perk.en?.description, ch: perk.ch?.description })
            .split('\n').map(line => line.replace(/^[\s•·-]+/, '').trim()).filter(Boolean);
        const fmt = /** @type {(n: number) => string} */ (t('points'));
        return `<div class="atlas-lookup-perk-tip-name">${escapeHtml(name)}</div>`
            + (perk.points ? `<div class="atlas-lookup-perk-tip-points">${escapeHtml(fmt(perk.points))}</div>` : '')
            + (lines.length ? `<ul class="atlas-lookup-perk-tip-list">${lines.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` : '');
    }

    // One modifier: the game's icon, or its name while we have no icon for it
    function perkTile(perk) {
        const tile = el('span', 'atlas-lookup-perk');
        const icon = perkIcon(perk);
        if (icon) tile.appendChild(img(icon, 'atlas-lookup-perk-icon'));
        tile.appendChild(el('span', 'atlas-lookup-perk-name', loc({ en: perk.en?.name, ch: perk.ch?.name }) || perk.id));
        return tipHtml(tile, perkTooltipHtml(perk));
    }

    /* ===========================
       PAGE
    =========================== */

    // The profile and its past names, ban check and Save image buttons (in the search card) show
    // and hide together
    function showResult(on) {
        $('atlas-lookup-result').hidden = !on;
        $('atlas-lookup-save').hidden = !on;
        $('atlas-lookup-names').hidden = !on;
        $('atlas-lookup-ban').hidden = !on;
        if (!on) {
            closePastNames();
            closeBanCheck();
        }
    }

    function renderResult(data) {
        showResult(true);
        renderScreen(data);
    }

    // A profile takes seconds to come, so its first section stands in for it meanwhile: the same
    // cards at the same places, with gray blocks where the data goes, so nothing jumps once it's in
    let _loading = '';   // the mode of the profile that's loading

    function renderSkeleton() {
        const screen = $('atlas-lookup-screen');
        screen.replaceChildren();
        const arena = _loading === 'arena';
        const season = _loading === 'season';
        const titles = /** @type {Record<string, string>} */ (t('tabs'));
        const body = section(screen, 'tab_icon_overall', titles.overall);
        const bone = (parent, x, y, w, h) => put(parent, 'div', 'ga-bone', x, y, w, h);

        // The character panel (leftPanel)
        const boardW = 840;
        const boardH = Math.round(boardW * BOARD_H / BOARD_W);
        const left = put(body, 'div', 'ga-left', 24, 0, LEFT_W, season ? 1245 : 127 + boardH + 22 + 60 + 21);
        const barW = LEFT_W - 18;
        const bar = put(left, 'div', 'ga-levelbar', 9, 11, barW, 100);
        bone(bar, 12, 12, 76, 76);
        bone(bar, 106, 24, 76, 52);
        bone(bar, barW / 2 - 110, 20, 220, 24);
        bone(bar, barW / 2 - 80, 56, 160, 24);
        bone(bar, barW - 200, 18, 188, 64);
        bone(left, 18, 139, 104, 104);
        if (arena) bone(left, 30, 280, 80, 157);
        const box = (label, y) => slotBox(left, 6, y, t(label), el('div', 'ga-bone ga-slotbox-img'), null);
        if (!arena) {
            box('ending', 260);
            box('prestige', 411);
        }
        box('upperBody', 711);
        box('lowerBody', 862);
        const board = put(left, 'div', 'atlas-lookup-board', 146, 127, boardW, boardH);
        const face = el('div', 'ga-headshot');
        face.setAttribute('style', place(HEADSHOT.x, HEADSHOT.y, HEADSHOT.size, HEADSHOT.size));
        face.appendChild(el('div', 'ga-bone ga-bone-fill'));
        board.appendChild(face);
        for (const spot of GEAR_LAYOUT) {
            if (arena && ARENA_HIDDEN_SLOTS.includes(spot.slot)) continue;
            // no slot name, so no empty slot art: we don't know yet that it's empty
            const tile = boardSlot('', slotLabel(spot.slot), null, spot.x, spot.y, spot.w || SLOT, spot.h || SLOT, false);
            tile.querySelector('.bw-slot-body')?.appendChild(el('div', 'ga-bone ga-bone-fill'));
            board.appendChild(tile);
        }
        for (let i = 0; i < 5; i++) bone(left, 60 + i * 180, 127 + boardH + 32, 150, 36);
        if (season) {
            const pass = put(left, 'div', 'ga-pass', 27, 127 + boardH + 106, LEFT_W - 54, 112);
            bone(pass, 24, 30, 320, 52);
            bone(pass, LEFT_W - 470, 34, 150, 44);
            bone(pass, LEFT_W - 230, 34, 150, 44);
        }

        // The dashboard and the panels under it (profileSection)
        const rightX = 24 + LEFT_W + 16;
        const right = put(body, 'div', 'ga-right', rightX, 0, SCREEN_W - 24 - rightX);
        const statsW = SCREEN_W - 24 - rightX - 16;
        const stats = el('div', 'ga-stats');
        stats.style.width = `${statsW}px`;
        right.appendChild(stats);
        modeSwitch(stats, statsW, _loading, '');
        const columns = arena ? 6 : 7;
        const pitch = (statsW - 26) / columns;
        for (let i = 0; i < columns; i++) {
            const x = 13 + i * pitch + (pitch - 20) / 2 - 50;
            bone(stats, x, 72, 100, 60);
            bone(stats, x, 140, 100, 16);
            bone(stats, x, 198, 100, 26);
            bone(stats, x, 232, 100, 16);
        }
        const panels = el('div', 'ga-panels');
        panels.style.width = `${statsW}px`;
        right.appendChild(panels);
        const ach = panel(panels, t(arena ? 'playerAchievements' : 'rareAchievements'), 'Achivement_icon');
        const progress = el('div', 'ga-ach-progress');
        progress.appendChild(at(el('div', 'ga-bone'), 0, 0, 480, 18));
        const row = el('div', 'ga-ach-barrow');
        progressBar(row, 0);
        row.appendChild(at(el('div', 'ga-bone'), 0, 0, 150, 48));
        progress.appendChild(row);
        ach.appendChild(progress);
        const tiles = (parent, cls, tile, count) => {
            const list = el('div', cls);
            for (let i = 0; i < count; i++) list.appendChild(el('div', `${tile} ga-bone`));
            parent.appendChild(list);
        };
        tiles(ach, 'ga-badges', 'ga-badge', 9);
        if (!arena) {
            tiles(panel(panels, t('favWeapons'), 'Favorite_weapon'), 'ga-items', 'ga-item ga-item-link', 4);
            tiles(panel(panels, t('favorites'), 'Favorite_item_achivement'), 'ga-items', 'ga-item', 4);
            if (season) tiles(panel(panels, t('modifiers'), 'Achivement_icon'), 'ga-items', 'ga-item', 6);
        }
        fitScreen();
    }

    // "Looking up..." goes where the lookup time will be, so no line above the profile comes and goes
    function showSkeleton(mode) {
        const pop = weaponPopover();
        if (pop) pop.remove();
        _popoverData = null;
        _open = null;
        _loading = mode;
        $('atlas-lookup-app').classList.add('is-loading');
        $('atlas-lookup-screen').inert = true;
        $('atlas-lookup-when').textContent = t('loading');
        showStatus('', false);
        closePastNames();
        showResult(true);
        renderSkeleton();
    }

    function hideSkeleton() {
        if (!_loading) return;
        _loading = '';
        $('atlas-lookup-app').classList.remove('is-loading');
        $('atlas-lookup-screen').inert = false;
        $('atlas-lookup-when').textContent = '';
        showResult(false);
    }

    // After a language or time zone switch
    function redraw() {
        if (_loading) showSkeleton(_loading);
        else if (_last) renderResult(_last);
    }

    function showStatus(text, isError) {
        const status = $('atlas-lookup-status');
        status.classList.remove('has-card');
        status.textContent = text;
        status.classList.toggle('error', !!isError);
        status.hidden = !text;
    }

    /* ===========================
       LOOKUP
    =========================== */

    // Digits are an account ID; anything else that could be a nickname is searched first.
    function queryKind(text) {
        if (/^[0-9]{1,12}$/.test(text)) return 'account';
        if (/^[A-Za-z0-9_.-]{3,15}$/.test(text)) return 'nickname';
        return null;
    }

    // Answers kept for a minute, as the backend keeps them: switching back to a mode or going
    // Back costs no request, no data and none of the viewer's lookup allowance
    const RECENT_MS = 60 * 1000;
    const RECENT_MAX = 30;
    const _recent = new Map();   // path -> {at, res}

    // {ok, status, body}
    async function getJSON(path) {
        const hit = _recent.get(path);
        if (hit && Date.now() - hit.at < RECENT_MS) return hit.res;
        _recent.delete(path);
        let out;
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${path}`);
            out = { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
        } catch {
            return { ok: false, status: 0, body: null };
        }
        if (out.ok) {
            _recent.set(path, { at: Date.now(), res: out });
            if (_recent.size > RECENT_MAX) _recent.delete(_recent.keys().next().value);
        }
        return out;
    }

    // The backend sends each drawing as its own address on the backend (/atlas/api/lookup-art/...),
    // which locally is another port than the page's
    function placeDrawings(body) {
        const base = EFTForge.config?.API_BASE || '';
        const fix = node => {
            if (node && typeof node.render === 'string' && node.render.startsWith('/')) node.render = base + node.render;
        };
        for (const node of (body && body.slots) || []) fix(node);
        for (const node of (body && body.favorites) || []) fix(node);
        const character = body && body.character;
        if (character && typeof character === 'object') {
            for (const view of Object.keys(character)) {
                const url = character[view];
                if (typeof url === 'string' && url.startsWith('/')) character[view] = base + url;
            }
            // the 3D full body's default picture; characterChoices puts the base on the rest
            const full3d = character.full3d;
            if (full3d && typeof full3d.url === 'string' && full3d.url.startsWith('/')) full3d.url = base + full3d.url;
        }
    }

    function showError(res, query, mode) {
        const detail = res.body && res.body.detail;
        const wait = Number(detail && detail.retryAfter) || 60;
        showErrorCard(errorInfo(res.status, detail && detail.error, wait, mode), query, res.status, mode);
    }

    function showChoices(players) {
        const list = $('atlas-lookup-choices');
        list.replaceChildren();
        for (const p of players) {
            const btn = document.createElement('button');
            btn.className = 'modal-btn atlas-lookup-choice';
            btn.type = 'button';
            btn.textContent = `${p.nickname} · ${p.side || '-'} · ${t('level')} ${p.level ?? '-'}`;
            btn.addEventListener('click', () => view(p.accountId));
            list.appendChild(btn);
        }
        list.hidden = !players.length;
    }

    // The latest lookup's number: an answer that comes back after a newer lookup started (a
    // mode switch or another player clicked while it loaded) is dropped, so it can't draw the
    // wrong profile or put the wrong mode in the address
    let _seq = 0;
    let _running = 0;

    // The Look up button stays off until the last request in flight is through
    async function run(fn) {
        const go = /** @type {HTMLButtonElement} */ ($('atlas-lookup-go'));
        go.disabled = true;
        _running++;
        try { await fn(); } finally { if (--_running === 0) go.disabled = false; }
    }

    // A loaded profile's own address, as tarkov.dev's /players/regular/<id>: the mode, then
    // the account ID
    function profilePath(mode, accountId) {
        return `/atlas/players/${encodeURIComponent(mode)}/${encodeURIComponent(accountId)}`;
    }

    // How the next loaded profile goes into the address: a new history entry, or in place of
    // the current one (opening the page from an address, or Back and Forward)
    let _historyMode = 'push';

    function syncAddress(accountId, how, mode) {
        const path = profilePath(mode, accountId);
        if (location.pathname === path && !location.search) return;
        const entry = { accountId: String(accountId), mode };
        if (how === 'replace') history.replaceState(entry, '', path);
        else history.pushState(entry, '', path);
    }

    // expect: the nickname searched for, when the search came from the player index. A profile
    // under another name means the index is out of date for it; then nothing is drawn and the
    // promise holds true, so the caller can search the game itself
    function view(accountId, expect = '', mode = _mode) {
        const how = _historyMode;
        _historyMode = 'push';
        const seq = ++_seq;
        let stale = false;
        return run(async () => {
            $('atlas-lookup-choices').hidden = true;
            showSkeleton(mode);
            const res = await getJSON(`${API}?accountId=${encodeURIComponent(accountId)}&mode=${encodeURIComponent(mode)}`);
            // a newer lookup has the page now, its skeleton included
            if (seq !== _seq) return;
            hideSkeleton();
            if (!res.ok) { showError(res, String(accountId), mode); return; }
            if (expect && String(res.body.nickname || '').toLowerCase() !== expect.toLowerCase()) {
                stale = true;
                return;
            }
            placeDrawings(res.body);
            showStatus('', false);
            _last = res.body;
            _last.mode = mode;
            // a new lookup always opens with the gear slots shown
            _gearHidden = false;
            _open = null;   // a new profile opens no weapon until one is clicked
            syncAddress(accountId, how, mode);
            renderResult(res.body);
        }).then(() => stale);
    }

    // live: skip the player index and ask the game's own search
    async function lookup(text, live = false, mode = _mode) {
        const seq = ++_seq;
        hideSkeleton();   // an older lookup's, still loading
        $('atlas-lookup-when').textContent = '';
        const kind = queryKind(text);
        if (!kind) {
            showErrorCard(errorInfo(422, 'bad_nickname'), text);
            return;
        }
        if (kind === 'account') {
            await view(text, '', mode);
            return;
        }
        let players = null;
        let fromIndex = false;
        await run(async () => {
            showResult(false);
            $('atlas-lookup-choices').hidden = true;
            showStatus(t('loading'), false);
            const res = await getJSON(`${API}/search?nickname=${encodeURIComponent(text)}&mode=${encodeURIComponent(mode)}${live ? '&live=1' : ''}`);
            if (seq !== _seq) return;
            if (!res.ok) { showError(res, text, mode); return; }
            players = (res.body && res.body.players) || [];
            fromIndex = res.body.source === 'index';
        });
        if (!players) return;
        // the player index has no levels; only the game's search does
        for (const p of players) if (p.level != null) _levels.set(String(p.accountId), p.level);
        if (!players.length) {
            const titles = /** @type {Record<string, string>} */ (t('errTitles'));
            showErrorCard({ title: titles.noMatch, text: sentences(t('errNoMatch'), t('tryOtherModes')),
                iconName: 'search', modes: 'try' }, text, undefined, mode);
            return;
        }
        if (players.length === 1) {
            const stale = await view(players[0].accountId, fromIndex ? text : '', mode);
            if (stale) await lookup(text, true, mode);
            return;
        }
        const found = /** @type {(n: number) => string} */ (t('found'));
        showStatus(found(players.length), false);
        showChoices(players);
    }

    /* ===========================
       SAVE IMAGE
       The whole profile screen as one long image at its full 2560 px width, as the dev
       console's full size screenshot takes it, saved as WebP at quality 90, which looks the
       same as the PNG at about a third of its size (PNG where WebP can't be had: a browser
       that can't encode it, or an image taller than WebP allows). We don't scale it down:
       the small text is drawn for 2560 and goes soft. modern-screenshot (vendored, MIT) copies
       the screen into an SVG with its styles, fonts and images inlined and draws that onto
       a canvas. We load it only when someone saves, since most visits never do.
    =========================== */

    const SHOT_LIB = '/modern-screenshot.min.js?v=4.7.0';
    let _shotLib = null;

    function loadShotLib() {
        if (window.modernScreenshot) return Promise.resolve(window.modernScreenshot);
        if (!_shotLib) {
            _shotLib = new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = SHOT_LIB;
                script.onload = () => window.modernScreenshot ? resolve(window.modernScreenshot) : reject(new Error('modern-screenshot missing'));
                script.onerror = () => { _shotLib = null; reject(new Error('modern-screenshot failed to load')); };
                document.head.appendChild(script);
            });
        }
        return _shotLib;
    }

    function blobToDataUrl(blob) {
        return new Promise(resolve => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => resolve(false);
            reader.readAsDataURL(blob);
        });
    }

    // A canvas can't read another site's image unless that site allows it, and tarkov.dev's
    // image host doesn't, so its icons come through our asset proxy, as the graph export's
    // do. Our own files are fetched as they are.
    async function proxiedImage(url) {
        if (url.startsWith('data:') || url.startsWith('blob:')) return false;
        const base = EFTForge.config?.API_BASE || '';
        let target;
        try { target = new URL(url, location.href); } catch { return false; }
        if (target.origin === location.origin) return false;
        // Our API on another origin (local dev): the page's <img> loaded it without CORS
        // headers, and the browser cached that copy, which a CORS fetch can't read, so we
        // skip the cache and get one with them
        const ownApi = base && target.href.startsWith(base);
        try {
            const res = ownApi
                ? await fetch(target.href, { cache: 'reload' })
                : await fetch(`${base}/proxy-asset?url=${encodeURIComponent(target.href)}`);
            return res.ok ? blobToDataUrl(await res.blob()) : false;
        } catch {
            return false;
        }
    }

    // The page's own background behind the screen, so the image isn't see-through
    function pageBackground() {
        const color = getComputedStyle(document.body).backgroundColor;
        return color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent' ? color : '#0a0a0a';
    }

    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = reject;
            image.src = src;
        });
    }

    // "Generated: MM/DD/YYYY", worded as the build export's (attachment-grid.js)
    function generatedOn() {
        const now = new Date();
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const dd = String(now.getDate()).padStart(2, '0');
        const date = `${mm}/${dd}/${now.getFullYear()}`;
        return _lang === 'zh' ? `生成于${date}` : `Generated: ${date}`;
    }

    // The capture over a footer strip with the Atlas lockup (wordmark first, logo after it,
    // as the header has them) at the bottom right and the generated date under it
    const FOOTER_H = 84;
    async function withWatermark(shot, background) {
        const canvas = document.createElement('canvas');
        canvas.width = shot.width;
        canvas.height = shot.height + FOOTER_H;
        const ctx = canvas.getContext('2d');
        if (!ctx) return shot;
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(shot, 0, 0);
        const right = canvas.width - 24;
        const top = shot.height + 8;
        try {
            const [wordmark, logo] = await Promise.all([
                loadImage('/assets/images/atlas-wordmark.svg'), loadImage('/assets/images/atlas-logo.svg'),
            ]);
            const logoSize = 48;
            const markH = 24;
            const markW = markH * 364 / 96;   // the wordmark's viewBox
            ctx.drawImage(logo, right - logoSize, top, logoSize, logoSize);
            ctx.drawImage(wordmark, right - logoSize - 6 - markW, top + (logoSize - markH) / 2, markW, markH);
        } catch {
            ctx.font = 'bold 22px Bender, Arial, sans-serif';
            ctx.fillStyle = '#eeeeea';
            ctx.textAlign = 'right';
            ctx.textBaseline = 'top';
            ctx.fillText('Atlas', right, top + 12);
        }
        ctx.font = '14px Bender, Arial, sans-serif';
        ctx.fillStyle = '#666';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        ctx.fillText(generatedOn(), right, top + 54);
        return canvas;
    }

    const WEBP_QUALITY = 0.9;
    const WEBP_MAX_SIDE = 16383;

    function toBlob(canvas, type, quality) {
        return new Promise(resolve => canvas.toBlob(blob => resolve(blob), type, quality));
    }

    // WebP when the browser can encode it (one that can't hands back a PNG instead, so we
    // go by the blob's own type) and the image fits WebP's size limit; PNG otherwise
    async function canvasToBlob(canvas) {
        if (canvas.width <= WEBP_MAX_SIDE && canvas.height <= WEBP_MAX_SIDE) {
            const webp = await toBlob(canvas, 'image/webp', WEBP_QUALITY);
            if (webp && webp.type === 'image/webp') return webp;
        }
        const png = await toBlob(canvas, 'image/png');
        if (!png) throw new Error('canvas.toBlob gave nothing');
        return png;
    }

    function imageName(data, blob) {
        const who = String(data.nickname || data.accountId || 'player').replace(/[^A-Za-z0-9_.-]/g, '');
        const day = new Date().toISOString().slice(0, 10);
        const ext = blob.type === 'image/webp' ? 'webp' : 'png';
        return `atlas-${who}-${data.mode}-${day}.${ext}`;
    }

    async function saveImage() {
        const screen = $('atlas-lookup-screen');
        const btn = /** @type {HTMLButtonElement} */ ($('atlas-lookup-save'));
        if (!screen || !_last || btn.disabled) return;
        const data = _last;
        btn.disabled = true;
        btn.textContent = t('savingImage');
        try {
            const lib = await loadShotLib();
            if (document.fonts && document.fonts.ready) await document.fonts.ready;
            // at its own size, without the scale that fits it to the page
            const background = pageBackground();
            const shot = await lib.domToCanvas(screen, {
                width: SCREEN_W,
                height: screen.offsetHeight,
                scale: 1,
                style: { transform: 'none' },
                backgroundColor: background,
                fetchFn: proxiedImage,
            });
            const blob = await canvasToBlob(await withWatermark(shot, background));
            const href = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = href;
            link.download = imageName(data, blob);
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(href), 10000);
        } catch (err) {
            console.error('Atlas profile image failed:', err);
            showToast(t('saveFailed'), '', 3000);
        } finally {
            btn.disabled = false;
            btn.textContent = t('saveImage');
        }
    }

    /* ===========================
       LANGUAGE, INIT
    =========================== */

    function applyLanguage() {
        EFTForge.state.lang = _lang;   // lang.js (tSlot) and api.js read it from here
        document.documentElement.lang = _lang === 'zh' ? 'zh-CN' : 'en';
        document.title = t('pageTitle');
        document.querySelectorAll('[data-atlas-text]').forEach(node => {
            node.textContent = t(node.getAttribute('data-atlas-text'));
        });
        /** @type {HTMLInputElement} */ ($('atlas-lookup-account')).placeholder = t('query');
        $('atlas-tz-switch').setAttribute('aria-label', t('tzLabel'));
        redraw();
    }

    // Look a player up by account ID from a link on the page: into the search box and the page
    // to the top (the profile goes into the address once it loads, so Back returns to the one before)
    function openPlayer(accountId, mode) {
        if (mode) EFTForge.atlasMode.select(mode);
        const input = /** @type {HTMLInputElement} */ ($('atlas-lookup-account'));
        input.value = accountId;
        window.scrollTo({ top: 0, behavior: 'smooth' });
        lookup(accountId);
    }

    // The player and mode in the address: /atlas/players/<mode>/<account ID>, or the older
    // ?accountId= and ?nickname= links, which keep the remembered mode
    function playerFromAddress() {
        const match = /^\/atlas\/players\/([a-z]+)\/([0-9]{1,12})\/?$/.exec(window.location.pathname);
        if (match && GAME_MODES.some(m => m.live && m.key === match[1])) return { mode: match[1], id: match[2] };
        const params = new URLSearchParams(window.location.search);
        return { mode: null, id: (params.get('accountId') || params.get('nickname') || '').trim() };
    }

    function init() {
        _lang = readStorage(LANG_STORAGE) === 'zh' ? 'zh' : 'en';
        const select = /** @type {HTMLSelectElement} */ ($('lang-select'));
        select.value = _lang;
        // the site's own dropdown in place of the native select, which styles.css hides
        setupCustomSelect('lang-select');
        select.addEventListener('change', () => {
            _lang = select.value === 'zh' ? 'zh' : 'en';
            writeStorage(LANG_STORAGE, _lang);
            applyLanguage();
        });
        const input = /** @type {HTMLInputElement} */ ($('atlas-lookup-account'));
        $('atlas-lookup-form').addEventListener('submit', e => {
            e.preventDefault();
            lookup(input.value.trim());
        });
        $('atlas-lookup-save').addEventListener('click', saveImage);
        $('atlas-lookup-names').addEventListener('click', openPastNames);
        document.addEventListener('keydown', e => {
            if (e.key !== 'Escape') return;
            if (_banModal) closeBanCheck();
            else if (_pastModal) closePastNames();
            else if (weaponPopover()) closeWeaponPopover();
        });
        document.addEventListener('pointerdown', e => {
            const target = /** @type {Element} */ (e.target);
            if (!weaponPopover() || target.closest('#atlas-lookup-weapon-pop, #atlas-lookup-board .bw-slot.is-expandable')) return;
            closeWeaponPopover();
        }, true);
        window.addEventListener('resize', positionWeaponPopover);
        // Back and forward step through the players opened from links
        window.addEventListener('popstate', () => {
            const where = playerFromAddress();
            if (!where.id) return;
            _historyMode = 'replace';
            openPlayer(where.id, where.mode);
        });
        // Keep the game screen scaled to the page as the window changes
        if (typeof ResizeObserver === 'function') new ResizeObserver(() => fitScreen()).observe($('atlas-lookup-frame'));
        // The header's mode switch: only the modes with an account to look players up from
        const named = playerFromAddress();
        _mode = EFTForge.atlasMode.init({
            page: 'players',
            // a profile's address picks its mode over the remembered one
            current: named.mode || undefined,
            available: GAME_MODES.filter(m => m.live).map(m => m.key),
            closed: GAME_MODES.filter(m => m.closed).map(m => m.key),
            // only for the next lookup: looking the last player up again here would spend the
            // viewer's allowance when they're about to search for someone else
            onSelect: mode => { _mode = mode; },
        }) || 'pvp';
        // UTC+8 or the viewer's own zone, shared with every Atlas page
        const syncZone = () => document.querySelectorAll('[data-atlas-tz]').forEach(b =>
            b.classList.toggle('active', (/** @type {HTMLElement} */ (b).dataset.atlasTz === 'local') === EFTForge.utils.atlasLocalTime()));
        document.querySelectorAll('[data-atlas-tz]').forEach(btn => btn.addEventListener('click', () => {
            const local = /** @type {HTMLElement} */ (btn).dataset.atlasTz === 'local';
            if (local === EFTForge.utils.atlasLocalTime()) return;
            EFTForge.utils.setAtlasLocalTime(local);
            syncZone();
            redraw();
        }));
        syncZone();
        applyLanguage();
        if (named.id) {
            input.value = named.id;
            _historyMode = 'replace';   // the address already names this player (or an older link does)
            lookup(named.id);
        }
    }

    return {
        init,
        // pure helpers, for frontend/tests/atlas-lookup.test.js
        _test: {
            itemName, shortName, slotLabel, partLabel, errorInfo, queryKind, builderLink, builderTree,
            prestigeIcon, achievementIcon, skillIcon, perkIcon, perkTooltipHtml, counter, insertSpot,
            openable, editions, dashStats, lastActive, spaced, rankIcon, skillClass, achievementProgress, sortRows, skillOrder,
            netFormat, buffValue, skillTooltipHtml, searchableName, banRows, skillProgressText,
        },
    };
})();

// After the scripts below it have loaded, so the attachment grid is there for a profile
// opened straight away from the remembered query
if (typeof document !== 'undefined' && document.getElementById('atlas-lookup-app')) {
    document.addEventListener('DOMContentLoaded', () => window.EFTForge.atlasLookup.init());
}
