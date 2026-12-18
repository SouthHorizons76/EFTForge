window.EFTForge = window.EFTForge || {};

/* ============================================================
   ATLAS SUPPORTER CARD
   The supporter card a supporters only Atlas page shows in place of its tool until the browser
   holds an active key: what the subscription is for, the Afdian button with its months, and
   under "I have a key" a key to type in or an Afdian order number to take a new one with.
   One subscription covers every supporter feature, so the key is kept in the same localStorage
   entry the image generator keeps it in, and a claim made on one page is picked up on another.

   Supporters pay on Afdian (routers/atlas_image_gen.py, services/supporters.py): the card asks
   for a claim, opens Afdian's order page carrying the claim's id, and asks after the claim with
   its secret until the order is in, when the key comes back once and is kept here. Where the
   server can't read Afdian's orders (payments off) but knows its Afdian page, the button only
   opens that page.

   mount(host, options) builds the card into host and returns its handle:
     options.lang()       the page's language, 'en' or 'zh'
     options.text         {en: {...}, zh: {...}}: the page's own gateTitle, supNone,
                          supNonePrice(price), apiNote, apiLink and keyPlaceholder
     options.apiHref      where apiLink goes
     options.renderFoot   (foot, active): fills the note at the card's foot, or hides it (the
                          image generator's free way in)
     options.onChange     called whenever what's known of the supporter changes
   handle: key(), active(), checked(), node, render() (after a language change), refresh()
   (after the server said the time ran out), rejected() (after it refused the key outright:
   the key is dropped and the card says so). Everything from the server goes in through
   textContent. The image generator and the database both use it.
============================================================ */

window.EFTForge.atlasSupporter = (function () {

    const KEY_STORAGE = 'eftforge_atlas_supporter_key';   // the image generator's, one key for all of Atlas
    const CLAIM_STORAGE = 'eftforge_atlas_supporter_claim';
    const KEY_RE = /^sup_[A-Za-z0-9_-]{32}$/;
    const POLL_MS = 5000;
    const CLAIM_POLL_FOR_MS = 30 * 60 * 1000;   // how long a claim is asked after on its own
    const CLAIM_KEEP_MS = 7 * 24 * 3600 * 1000;   // the server forgets an unpaid claim after a week

    const STRINGS = {
        en: {
            supporterTitle: 'Atlas Supporter',
            supActive: date => `You're a supporter until ${date}. Thank you!`,
            supExpired: date => `Your supporter time ended on ${date}. Renew on Afdian to keep using it.`,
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
            errNetwork: 'Can\'t reach Atlas. Check your connection.',
            errRate: s => `Too many tries. Try again in ${s} s.`,
            errOther: 'Something went wrong. Try again in a moment.',
            errAfdian: 'Afdian can\'t be reached right now. Try again in a minute.',
        },
        zh: {
            supporterTitle: 'Atlas 支持者',
            supActive: date => `你是支持者，有效期至 ${date}。感谢支持！`,
            supExpired: date => `你的支持者时长已于 ${date} 到期。在爱发电续费后即可继续使用。`,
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
            errNetwork: '无法连接 Atlas，请检查网络。',
            errRate: s => `尝试次数过多，请 ${s} 秒后再试。`,
            errOther: '出现错误，请稍后重试。',
            errAfdian: '暂时无法连接爱发电，请一分钟后重试。',
        },
    };

    const api = path => `${EFTForge.config?.API_BASE || ''}${path}`;

    function readStorage(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }
    function writeStorage(key, value) {
        try {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        } catch { /* private window: kept for this visit only */ }
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    async function request(path, options = {}) {
        try {
            return await fetch(api(path), { cache: 'no-store', ...options });
        } catch {
            return null;
        }
    }

    // The error code and wait in an API answer's detail, as the backend sends them
    async function failure(res) {
        let detail = null;
        try { detail = (await res.json()).detail; } catch { /* not JSON */ }
        const code = detail && typeof detail === 'object' ? detail.error : null;
        const retry = Number(res.headers.get('Retry-After')) || (detail && detail.retryAfter) || 30;
        return { status: res.status, code, retry };
    }

    function priceTimes(price, n) {
        return String(Math.round(Number(price) * n * 100) / 100);
    }

    /** The stored supporter key, when it looks like one. */
    function storedKey() {
        const key = readStorage(KEY_STORAGE);
        return key && KEY_RE.test(key) ? key : null;
    }

    /**
     * @param {HTMLElement} host
     * @param {{ lang: () => string, text: Record<string, Record<string, any>>, apiHref?: string,
     *           renderFoot?: (foot: HTMLElement, active: boolean) => void, onChange?: () => void }} options
     */
    function mount(host, options) {
        let _key = storedKey();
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
        let _checked = false;
        try {
            const claim = JSON.parse(readStorage(CLAIM_STORAGE) || 'null');
            if (claim && typeof claim.id === 'string' && Date.now() - claim.created < CLAIM_KEEP_MS) _claim = claim;
        } catch { /* none */ }

        function t(key) {
            const lang = options.lang() === 'zh' ? 'zh' : 'en';
            const own = options.text[lang] || {};
            if (key in own) return own[key];
            const table = /** @type {Record<string, any>} */ (STRINGS[lang]);
            return key in table ? table[key] : /** @type {Record<string, any>} */ (STRINGS.en)[key];
        }

        function dateText(seconds) {
            return new Date(seconds * 1000).toLocaleDateString(options.lang() === 'zh' ? 'zh-CN' : 'en-US',
                { year: 'numeric', month: 'short', day: 'numeric' });
        }

        function errorText(err) {
            if (!err || err.status === 0) return t('errNetwork');
            if (err.status === 429) return /** @type {(s: number) => string} */ (t('errRate'))(err.retry);
            if (err.code === 'afdian') return t('errAfdian');
            return t('errOther');
        }

        // the card, as the image generator's is laid out
        const card = el('section', 'atlas-lookup-search atlas-ig-card');
        const band = el('div', 'atlas-lookup-band');
        band.innerHTML = '<svg class="atlas-lookup-band-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/></svg>';
        const title = el('h2', 'atlas-lookup-title');
        band.appendChild(title);
        const body = el('div', 'atlas-lookup-search-body');
        const gateTitle = el('h3', 'atlas-ig-gate-title');
        const state = el('p', 'atlas-ig-sup-state');
        state.setAttribute('role', 'status');
        const once = el('div', 'atlas-ig-key-once');
        once.hidden = true;
        const onceNote = el('p', 'atlas-lookup-note');
        const onceRow = el('div', 'atlas-ig-row');
        const onceText = el('code', 'atlas-ig-key-text');
        const copy = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn'));
        copy.type = 'button';
        onceRow.append(onceText, copy);
        once.append(onceNote, onceRow);
        const buyRow = el('div', 'atlas-ig-row atlas-sup-buy');
        const monthsBox = el('span', 'optimizer-segmented');
        monthsBox.setAttribute('role', 'group');
        const buyBtn = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn primary'));
        buyBtn.type = 'button';
        buyRow.append(monthsBox, buyBtn);
        const wait = el('p', 'atlas-lookup-note atlas-ig-wait');
        wait.hidden = true;
        const moreBtn = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn atlas-ig-more-btn'));
        moreBtn.type = 'button';
        moreBtn.setAttribute('aria-expanded', 'false');
        const more = el('div', 'atlas-ig-more');
        more.hidden = true;
        const keyForm = /** @type {HTMLFormElement} */ (el('form', 'atlas-lookup-form'));
        keyForm.autocomplete = 'off';
        const keyInput = /** @type {HTMLInputElement} */ (el('input', 'atlas-search atlas-ig-input'));
        keyInput.type = 'text';
        keyInput.spellcheck = false;
        keyInput.maxLength = 40;
        const keySubmit = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn'));
        keySubmit.type = 'submit';
        keyForm.append(keyInput, keySubmit);
        const redeemNote = el('p', 'atlas-lookup-note');
        const redeemForm = /** @type {HTMLFormElement} */ (el('form', 'atlas-lookup-form'));
        redeemForm.autocomplete = 'off';
        const orderInput = /** @type {HTMLInputElement} */ (el('input', 'atlas-search atlas-ig-input'));
        orderInput.type = 'text';
        orderInput.inputMode = 'numeric';
        orderInput.spellcheck = false;
        orderInput.maxLength = 40;
        const redeemSubmit = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn'));
        redeemSubmit.type = 'submit';
        redeemForm.append(orderInput, redeemSubmit);
        const forget = /** @type {HTMLButtonElement} */ (el('button', 'modal-btn atlas-ig-forget'));
        forget.type = 'button';
        forget.hidden = true;
        more.append(keyForm, redeemNote, redeemForm, forget);
        const apiNote = el('p', 'atlas-lookup-note atlas-ig-api-note');
        const apiText = el('span');
        const apiLink = /** @type {HTMLAnchorElement} */ (el('a'));
        if (options.apiHref) apiLink.href = options.apiHref;
        apiNote.append(apiText, ' ', apiLink);
        apiNote.hidden = !options.apiHref;
        const foot = el('p', 'atlas-ig-sup-free');
        foot.hidden = true;
        body.append(gateTitle, state, once, buyRow, wait, moreBtn, more, apiNote, foot);
        card.append(band, body);
        host.appendChild(card);

        function changed() {
            render();
            if (options.onChange) options.onChange();
        }

        function render() {
            const active = Boolean(_supporter && _supporter.active);
            title.textContent = t('supporterTitle');
            gateTitle.textContent = t('gateTitle');
            gateTitle.hidden = active;
            if (_supporter && active) state.textContent = /** @type {(d: string) => string} */ (t('supActive'))(dateText(_supporter.expires));
            else if (_supporter) state.textContent = /** @type {(d: string) => string} */ (t('supExpired'))(dateText(_supporter.expires));
            else if (_plans.price) state.textContent = /** @type {(p: string) => string} */ (t('supNonePrice'))(_plans.price);
            else state.textContent = t('supNone');
            if (!_plans.payments && !_plans.page) state.textContent += ` ${t('supOff')}`;
            onceNote.textContent = t('keyOnce');
            if (!onceText.textContent) copy.textContent = t('copy');

            // with payments off the button can only open the Afdian page: no month choice to carry
            buyRow.hidden = !_plans.payments && !_plans.page;
            monthsBox.hidden = !_plans.payments;
            monthsBox.replaceChildren(...(_plans.months || [1]).map(n => {
                const btn = /** @type {HTMLButtonElement} */ (el('button', 'optimizer-segmented-btn' + (n === _months ? ' active' : '')));
                btn.type = 'button';
                btn.textContent = _plans.price
                    ? /** @type {(n: number, total: string) => string} */ (t('monthsPrice'))(n, priceTimes(_plans.price, n))
                    : /** @type {(n: number) => string} */ (t('months'))(n);
                btn.addEventListener('click', () => { _months = n; render(); });
                return btn;
            }));
            buyBtn.textContent = _supporter ? t('renew') : t('buy');
            moreBtn.textContent = t('haveKey');
            keyInput.placeholder = t('keyPlaceholder');
            keySubmit.textContent = t('useKey');
            redeemNote.textContent = t('redeemNote');
            orderInput.placeholder = t('orderPlaceholder');
            redeemSubmit.textContent = t('redeem');
            forget.textContent = t('forgetKey');
            forget.hidden = !_key;
            apiText.textContent = t('apiNote');
            apiLink.textContent = t('apiLink');
            if (options.renderFoot) options.renderFoot(foot, active);
            renderWait();
        }

        function renderWait() {
            wait.replaceChildren();
            wait.hidden = !_claim;
            if (!_claim) return;
            wait.append(t('waiting'), ' ');
            const again = /** @type {HTMLAnchorElement} */ (el('a', '', t('openAgain')));
            again.href = _claim.url;
            again.target = '_blank';
            again.rel = 'noopener';
            const check = /** @type {HTMLButtonElement} */ (el('button', 'atlas-ig-link-btn', t('checkNow')));
            check.type = 'button';
            check.addEventListener('click', () => pollClaim());
            wait.append(again, ' · ', check);
        }

        function setKey(key) {
            _key = key;
            writeStorage(KEY_STORAGE, key);
        }

        async function refresh() {
            if (!_key) { _supporter = null; _checked = true; changed(); return; }
            const res = await request('/atlas/api/supporter/me', { headers: { 'X-Supporter-Key': _key } });
            _checked = true;
            if (res && res.ok) {
                _supporter = await res.json();
            } else if (res && res.status === 401) {
                // revoked (a newer key replaced it) or never valid
                setKey(null);
                _supporter = null;
            }
            changed();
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
            render();
        }

        async function buy() {
            if (!_plans.payments) {
                if (_plans.page) window.open(_plans.page, '_blank', 'noopener');
                return;
            }
            // opened now, inside the click, so the browser doesn't take it for a popup
            const tab = window.open('', '_blank');
            /** @type {Record<string, string>} */
            const headers = { 'Content-Type': 'application/json' };
            if (_key) headers['X-Supporter-Key'] = _key;
            const res = await request('/atlas/api/supporter/claim', {
                method: 'POST',
                headers,
                body: JSON.stringify({ months: _months }),
            });
            if (!res || !res.ok) {
                if (tab) tab.close();
                state.textContent = errorText(res ? await failure(res) : null);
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
            refresh();
        }

        function dropClaim() {
            _claim = null;
            writeStorage(CLAIM_STORAGE, null);
            stopPolling();
            renderWait();
        }

        function showKeyOnce(key) {
            onceText.textContent = key;
            once.hidden = false;
            copy.textContent = t('copy');
        }

        async function useKey(e) {
            e.preventDefault();
            const key = keyInput.value.trim();
            if (!key) return;
            if (!KEY_RE.test(key)) { state.textContent = t('badKey'); return; }
            const res = await request('/atlas/api/supporter/me', { headers: { 'X-Supporter-Key': key } });
            if (res && res.ok) {
                setKey(key);
                keyInput.value = '';
                _supporter = await res.json();
                changed();
            } else {
                state.textContent = res && res.status === 401 ? t('unknownKey') : errorText(res ? await failure(res) : null);
            }
        }

        async function redeem(e) {
            e.preventDefault();
            const order = orderInput.value.trim();
            if (!/^[0-9]{10,40}$/.test(order)) { state.textContent = t('badOrder'); return; }
            const res = await request('/atlas/api/supporter/redeem', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ order }),
            });
            if (res && res.ok) {
                const got = await res.json();
                setKey(got.key);
                showKeyOnce(got.key);
                orderInput.value = '';
                refresh();
            } else {
                const err = res ? await failure(res) : null;
                state.textContent = err && err.code === 'order' ? t('badOrder') : errorText(err);
            }
        }

        function toggleMore() {
            const show = moreBtn.getAttribute('aria-expanded') !== 'true';
            moreBtn.setAttribute('aria-expanded', String(show));
            more.hidden = !show;
            if (show) keyInput.focus();
        }

        buyBtn.addEventListener('click', buy);
        moreBtn.addEventListener('click', toggleMore);
        keyForm.addEventListener('submit', useKey);
        redeemForm.addEventListener('submit', redeem);
        forget.addEventListener('click', () => { setKey(null); _supporter = null; changed(); });
        copy.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(onceText.textContent || '');
                copy.textContent = t('copied');
            } catch { /* the key stays on screen to copy by hand */ }
        });
        // back from Afdian's tab: ask after the claim right away
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && _claim) pollClaim();
        });

        render();
        loadPlans();
        refresh();
        if (_claim) { startPolling(); pollClaim(); }

        return {
            node: card,
            key: () => _key,
            active: () => Boolean(_supporter && _supporter.active),
            checked: () => _checked,
            render,
            refresh,
            rejected() {
                setKey(null);
                _supporter = null;
                changed();
                state.textContent = t('unknownKey');
            },
        };
    }

    return { mount, storedKey, KEY_STORAGE };
})();
