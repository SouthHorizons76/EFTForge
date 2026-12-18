window.EFTForge = window.EFTForge || {};

/* ============================================================
   ATLAS GUIDE FOR KEY HOLDERS
   Standalone page at /atlas/docs: how to use an access key and the API, from
   /atlas/api/docs (routers/atlas.py). Anyone with the link can read it; the header's
   Docs button (atlas-mode.js) only shows for key holders and the admin.
   Under "What's new" it compares the guide with the revision before it, drawn as the
   change tracker draws its changes.
   The same page draws the image generator's API guide for supporters' sites at
   /atlas/image-gen/api (data-docs="imagegen" on #atlas-docs-app), from
   /atlas/api/image-gen/docs (routers/atlas_image_gen.py), and the database's at /atlas/data/api
   (data-docs="data"), from /atlas/api/data/docs (routers/atlas_data.py).
============================================================ */

window.EFTForge.atlasDocs = (function () {

    const LANG_STORAGE = 'eftforge_lang';             // shared with the rest of the site
    // Each guide this page draws: where it comes from, the revision last read here (the key
    // holders' guide's is the one atlas.js shows its notice until), and its own titles
    const GUIDES = {
        keys: {
            api: '/atlas/api/docs',
            seen: 'eftforge_atlas_docs_seen',
            page: 'docs',
            en: { pageTitle: 'Atlas - Access Key and API Guide', title: 'Access Key Guide' },
            zh: { pageTitle: 'Atlas - 密钥与 API 使用说明', title: '白名单密钥使用说明' },
        },
        imagegen: {
            api: '/atlas/api/image-gen/docs',
            seen: 'eftforge_atlas_ig_docs_seen',
            page: 'imagegen',
            en: { pageTitle: 'Atlas - Image Generator API', title: 'Image Generator API' },
            zh: { pageTitle: 'Atlas - 图像生成器 API', title: '图像生成器 API' },
        },
        data: {
            api: '/atlas/api/data/docs',
            seen: 'eftforge_atlas_data_docs_seen',
            page: 'data',
            en: { pageTitle: 'Atlas - Database API', title: 'Database API' },
            zh: { pageTitle: 'Atlas - 数据库 API', title: '数据库 API' },
        },
    };
    let _guide = GUIDES.keys;

    const STRINGS = {
        en: {
            returnTo:    'Return to',
            updated:     (date, rev) => `Updated ${date} (${rev})`,
            whatsNew:    'What\'s new',
            fullGuide:   'Full guide',
            since:       (n, date, rev) => `${n} ${n === 1 ? 'change' : 'changes'} since ${rev} (${date})`,
            added:       'Added',
            removed:     'Removed',
            changed:     'Changed',
            intro:       'Introduction',
            loading:     'Loading...',
            unavailable: 'The guide is not available right now. Try again later.',
        },
        zh: {
            returnTo:    '返回',
            updated:     (date, rev) => `更新于 ${date}（${rev}）`,
            whatsNew:    '更新内容',
            fullGuide:   '完整说明',
            since:       (n, date, rev) => `与 ${rev}（${date}）相比有 ${n} 处变动`,
            added:       '新增',
            removed:     '移除',
            changed:     '修改',
            intro:       '简介',
            loading:     '加载中...',
            unavailable: '使用说明暂不可用，请稍后再试。',
        },
    };

    let _lang = 'en';
    /** @type {any} */
    let _docs = null;
    let _unread = false;      // this revision hadn't been opened here before
    let _state = 'loading';   // loading, ready or unavailable (STRINGS has the text of the other two)

    function readStorage(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }
    function writeStorage(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch { /* private window: the page still works, it just forgets */ }
    }

    function t(key) { return _guide[_lang][key] ?? STRINGS[_lang][key]; }

    function $(id) { return document.getElementById(id); }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    /* ===========================
       WHAT CHANGED SINCE THE LAST REVISION
    =========================== */

    // The common entries of two lists, as [index in a, index in b] pairs
    function common(a, b) {
        const len = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
        for (let i = a.length - 1; i >= 0; i--) {
            for (let j = b.length - 1; j >= 0; j--) {
                len[i][j] = a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
            }
        }
        const pairs = [];
        for (let i = 0, j = 0; i < a.length && j < b.length;) {
            if (a[i] === b[j]) pairs.push([i++, j++]);
            else if (len[i + 1][j] >= len[i][j + 1]) i++;
            else j++;
        }
        return pairs;
    }

    // Words and the spaces between them; Chinese has none, so each character is its own
    function words(text) {
        return text.match(/[\u3000-\u9fff\uff00-\uffef]|[^\s\u3000-\u9fff\uff00-\uffef]+|\s+/g) || [];
    }

    // Two texts as [text, is it only on this side] parts, and how much they share (0 to 1)
    function compareText(before, after) {
        const a = words(before);
        const b = words(after);
        const pairs = common(a, b);
        const parts = (list, side) => {
            const kept = new Set(pairs.map(p => p[side]));
            const out = [];
            list.forEach((word, i) => {
                const own = !kept.has(i);
                const last = out[out.length - 1];
                if (last && last[1] === own) last[0] += word;
                else out.push([word, own]);
            });
            return out;
        };
        const shared = pairs.reduce((n, [i]) => n + a[i].trim().length, 0);
        const total = Math.max(before.replace(/\s/g, '').length, after.replace(/\s/g, '').length);
        return { before: parts(a, 0), after: parts(b, 1), shared: total ? shared / total : 1 };
    }

    // The changes between two lists of {section, text}, section by section. A removed text and
    // an added one between the same neighbors that share most of their words are one change.
    function diffBlocks(before, after) {
        const sections = [...new Set([...after, ...before].map(b => b.section))];
        const changes = [];
        for (const section of sections) {
            const a = before.filter(b => b.section === section).map(b => b.text);
            const b = after.filter(x => x.section === section).map(x => x.text);
            let i = 0;
            let j = 0;
            for (const [ni, nj] of [...common(a, b), [a.length, b.length]]) {
                const removed = a.slice(i, ni);
                for (const text of b.slice(j, nj)) {
                    const at = removed.findIndex(old => compareText(old, text).shared >= 0.5);
                    if (at < 0) changes.push({ section, kind: 'added', after: text });
                    else changes.push({ section, kind: 'changed', before: removed.splice(at, 1)[0], after: text });
                }
                for (const text of removed) changes.push({ section, kind: 'removed', before: text });
                i = ni + 1;
                j = nj + 1;
            }
        }
        return changes;
    }

    // A guide's text by section: each paragraph, list item, table row and code block
    function blocks(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return Array.from(doc.querySelectorAll('p, li, tr, pre')).map(node => {
            const title = node.closest('.card')?.querySelector('h2');
            const text = node.tagName === 'TR'
                ? Array.from(node.children).map(cell => cell.textContent || '').join(' | ') : node.textContent || '';
            return { section: title ? title.textContent || '' : '', text: text.replace(/\s+/g, ' ').trim() };
        }).filter(b => b.text);
    }

    function changeRow(change) {
        const row = el('div', `atlas-row atlas-kind-${change.kind}`);
        const where = el('div', 'atlas-row-path');
        where.appendChild(el('span', `atlas-kind-tag atlas-kind-${change.kind}`, t(change.kind)));
        where.appendChild(el('span', 'atlas-seg', change.section || t('intro')));
        row.appendChild(where);
        const values = el('div', 'atlas-row-values');
        const both = change.kind === 'changed' ? compareText(change.before, change.after) : null;
        const value = (cls, text, parts) => {
            const node = el('span', `atlas-value ${cls}`);
            for (const [part, own] of parts || [[text, false]]) node.appendChild(el('span', own ? 'atlas-docs-word' : '', part));
            values.appendChild(node);
        };
        if (change.kind !== 'added') value('atlas-old', change.before, both && both.before);
        if (both) values.appendChild(el('span', 'atlas-arrow', '→'));
        if (change.kind !== 'removed') value('atlas-new', change.after, both && both.after);
        row.appendChild(values);
        return row;
    }

    // Open the first time a revision is read, folded after that
    function changesSince(previous) {
        const of = html => blocks(html[_lang] || html.en);
        const changes = diffBlocks(of(previous.html), of(_docs.html));
        if (!changes.length) return null;
        const box = /** @type {HTMLDetailsElement} */ (el('details', 'atlas-docs-diff'));
        box.open = _unread;
        box.appendChild(el('summary', '', t('since')(changes.length, previous.date, previous.rev)));
        for (const change of changes) box.appendChild(changeRow(change));
        return box;
    }

    /* ===========================
       RENDERING
    =========================== */

    function guide() {
        const page = el('div');
        // the guide's title block. Not a <header>: the site's fixed bar is styled by that tag
        const head = el('div', 'atlas-docs-head');
        const lockup = el('div', 'atlas-docs-lockup');
        for (const [name, alt] of [['wordmark', 'Atlas'], ['logo', '']]) {
            const pic = new Image();
            pic.src = `/assets/images/atlas-${name}.svg`;
            pic.alt = alt;
            pic.className = `atlas-docs-${name}`;
            lockup.appendChild(pic);
        }
        head.append(el('h1', '', t('title')), lockup);
        page.appendChild(head);
        page.appendChild(el('div', 'atlas-docs-date', t('updated')(_docs.date, _docs.rev)));

        const layout = el('div', 'atlas-docs-layout');
        const toc = el('nav', 'atlas-docs-toc');
        const content = el('article');
        // our own server's markup, written by the maintainer; nothing a visitor sent is in it
        content.innerHTML = _docs.html[_lang] || _docs.html.en;
        const changes = (_docs.changes && (_docs.changes[_lang] || _docs.changes.en)) || [];
        const diff = _docs.previous ? changesSince(_docs.previous) : null;
        if (changes.length || diff) {
            const card = el('section', 'card news');
            card.appendChild(el('h2', '', t('whatsNew')));
            const body = el('div', 'body');
            const list = el('ul');
            for (const line of changes) list.appendChild(el('li', '', line));
            if (changes.length) body.appendChild(list);
            if (diff) body.appendChild(diff);
            card.appendChild(body);
            // a labeled line under it, so the news doesn't read as the guide's first section
            content.prepend(card, el('div', 'atlas-docs-divider', t('fullGuide')));
        }
        content.querySelectorAll('.card > h2').forEach((title, i) => {
            const card = /** @type {HTMLElement} */ (title.parentElement);
            card.id = `section-${i + 1}`;
            const link = /** @type {HTMLAnchorElement} */ (el('a', '', title.textContent || ''));
            link.href = `#${card.id}`;
            link.classList.toggle('news', card.classList.contains('news'));
            link.addEventListener('click', () => {
                _picked = card.id;
                markSection();
            });
            toc.appendChild(link);
        });
        layout.append(toc, content);
        page.appendChild(layout);
        return page;
    }

    // Light up the section being read: the last one whose top has reached the top of the view. One
    // picked from the list stays lit until the reader scrolls on, since the last few sections are
    // too short to ever get up there.
    let _picked = '';
    function markSection() {
        const top = $('atlas-docs-app').getBoundingClientRect().top + 60;
        let current = _picked;
        if (!current) {
            for (const card of document.querySelectorAll('.atlas-docs-layout .card')) {
                if (!current || card.getBoundingClientRect().top <= top) current = card.id;
            }
        }
        document.querySelectorAll('.atlas-docs-toc a').forEach(link => {
            const on = link.getAttribute('href') === `#${current}`;
            link.classList.toggle('active', on);
            if (on) link.setAttribute('aria-current', 'true'); else link.removeAttribute('aria-current');
        });
    }

    function render() {
        document.documentElement.lang = _lang === 'zh' ? 'zh-CN' : 'en';
        document.title = t('pageTitle');
        document.querySelectorAll('[data-atlas-text]').forEach(node => {
            node.textContent = t(/** @type {HTMLElement} */ (node).dataset.atlasText);
        });
        $('atlas-docs-body').replaceChildren(
            _state === 'ready' ? guide() : el('div', 'atlas-empty', t(_state)));
        markSection();
    }

    /* ===========================
       LOADING
    =========================== */

    async function load() {
        render();
        const sweep = EFTForge.utils.startPanelLoading($('atlas-docs-app'), 150);
        try {
            const res = await fetch(`${EFTForge.config?.API_BASE || ''}${_guide.api}`);
            if (!res.ok) throw new Error(String(res.status));
            _docs = await res.json();
            _unread = readStorage(_guide.seen) !== _docs.rev;
            writeStorage(_guide.seen, _docs.rev);
            // the header's Docs badge is the key holders' guide's alone
            if (_guide === GUIDES.keys) EFTForge.atlasMode.setDocs(_docs);
            _state = 'ready';
        } catch {
            _state = 'unavailable';
        }
        EFTForge.utils.stopPanelLoading(sweep);
        render();
        // the browser looked for the address' section before the guide was in
        const linked = location.hash && document.getElementById(location.hash.slice(1));
        if (linked) {
            _picked = linked.id;
            linked.scrollIntoView({ behavior: 'instant' });
            markSection();
        }
    }

    function init() {
        _guide = GUIDES[$('atlas-docs-app').dataset.docs || 'keys'] || GUIDES.keys;
        EFTForge.utils.initDotParallax(document.querySelector('.atlas-bg-dots'), document.querySelector('.atlas-bg'));
        const stored = readStorage(LANG_STORAGE);
        _lang = stored === 'zh' || stored === 'en' ? stored
            : (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const select = /** @type {HTMLSelectElement} */ ($('lang-select'));
        select.value = _lang;
        setupCustomSelect('lang-select');
        EFTForge.atlasMode.init({ page: _guide.page, current: null, locked: 'docsModes' });
        select.addEventListener('change', () => {
            _lang = select.value === 'zh' ? 'zh' : 'en';
            writeStorage(LANG_STORAGE, _lang);
            render();
        });
        const scroller = $('atlas-docs-app');
        for (const type of ['wheel', 'touchmove', 'pointerdown']) {
            scroller.addEventListener(type, () => { _picked = ''; }, { passive: true });
        }
        window.addEventListener('keydown', () => { _picked = ''; });
        scroller.addEventListener('scroll', markSection, { passive: true });
        load();
    }

    return {
        init,
        // pure helpers, for frontend/tests/atlas-docs.test.js
        _test: { compareText, diffBlocks },
    };
})();

if (typeof document !== 'undefined' && document.getElementById('atlas-docs-app')) {
    window.EFTForge.atlasDocs.init();
}
