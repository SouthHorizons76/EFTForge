window.EFTForge = window.EFTForge || {};

const _PROFILE_KEY = "eftforge_user_profile";
const _AVATAR_MAX_BYTES = 2 * 1024 * 1024;
// Allowlist: Unicode letters, Unicode digits, space, hyphen, underscore, period
const _INVALID_USERNAME_RE = /[^\p{L}\p{N} \-_.]/gu;

function getProfile() {
    try {
        const raw = localStorage.getItem(_PROFILE_KEY);
        if (!raw) return { username: "", avatar_url: "" };
        const p = JSON.parse(raw);
        return { username: p.username || "", avatar_url: p.avatar_url || "" };
    } catch {
        return { username: "", avatar_url: "" };
    }
}

function setProfile(data) {
    localStorage.setItem(_PROFILE_KEY, JSON.stringify({
        username:   (data.username  || "").trim().slice(0, 30),
        avatar_url: data.avatar_url || "",
    }));
    EFTForge.accountSync?.noteChange();
}

// A name or avatar set on another device came in (account-sync.js)
window.addEventListener("eftforge:account-synced", e => {
    if (/** @type {CustomEvent} */ (e).detail?.collections?.includes("profile")) _updateProfileBtn();
});

// Returns username or null (when user is anonymous)
function getDisplayName() {
    return getProfile().username || null;
}

// Returns avatar_url or null
function getAvatarUrl() {
    return getProfile().avatar_url || null;
}

// -------------------------------------------------------
// Avatar crop modal
// -------------------------------------------------------

function _showAvatarCropModal(file, onConfirm, onCancel) {
    const reader = new FileReader();
    reader.onerror = () => onCancel();
    reader.onload  = e => {
        const dataUrl = /** @type {string} */ (e.target.result);
        const img = new Image();
        img.onload  = () => _buildCropModal(img, onConfirm, onCancel);
        img.onerror = () => onCancel();
        img.src = dataUrl;
    };
    reader.readAsDataURL(file);
}

function _buildCropModal(img, onConfirm, onCancel) {
    if (document.getElementById("avatar-crop-overlay")) return;

    const t = EFTForge.lang.t;

    const CANVAS_SIZE = Math.min(320, EFTForge.shell.viewport().width - 56);
    const CIRCLE_R    = Math.floor(CANVAS_SIZE * 0.42);
    const MIN_SCALE   = Math.max((CIRCLE_R * 2) / img.naturalWidth, (CIRCLE_R * 2) / img.naturalHeight);

    let scale = MIN_SCALE;
    let ox = CANVAS_SIZE / 2 - (img.naturalWidth  * scale) / 2;
    let oy = CANVAS_SIZE / 2 - (img.naturalHeight * scale) / 2;

    const overlay = _createModalOverlay("avatar-crop-overlay", t("profile.cropTitle"), {
        maxWidth: `min(${CANVAS_SIZE + 40}px, 95vw)`,
    });
    if (!overlay) { onCancel(); return; }
    overlay.style.zIndex = "1100";

    const body = document.getElementById("avatar-crop-overlay-body");
    body.innerHTML = `
        <div style="position:relative;width:${CANVAS_SIZE}px;height:${CANVAS_SIZE}px;
                    overflow:hidden;cursor:grab;touch-action:none;border-radius:4px;align-self:center;">
            <canvas id="avatar-crop-canvas" width="${CANVAS_SIZE}" height="${CANVAS_SIZE}" style="display:block;"></canvas>
            <div style="
                position:absolute;
                width:${CIRCLE_R * 2}px;height:${CIRCLE_R * 2}px;border-radius:50%;
                top:50%;left:50%;transform:translate(-50%,-50%);
                box-shadow:0 0 0 2000px rgba(0,0,0,0.6);
                border:2px solid rgba(255,255,255,0.22);
                pointer-events:none;
            "></div>
        </div>
        <div style="font-size:11px;color:#666;text-align:center;">${escapeHtml(t("profile.cropHint"))}</div>
        <div class="modal-row" style="justify-content:flex-end;">
            <button id="avatar-crop-cancel"  class="modal-btn">${escapeHtml(t("profile.cancel"))}</button>
            <button id="avatar-crop-confirm" class="modal-btn primary">${escapeHtml(t("profile.cropConfirm"))}</button>
        </div>
    `;

    const canvas = /** @type {HTMLCanvasElement | null} */ (document.getElementById("avatar-crop-canvas"));
    const ctx    = canvas.getContext("2d");

    function draw() {
        ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
        ctx.drawImage(img, ox, oy, img.naturalWidth * scale, img.naturalHeight * scale);
    }

    function clamp() {
        const iw = img.naturalWidth  * scale;
        const ih = img.naturalHeight * scale;
        const cx = CANVAS_SIZE / 2;
        const cy = CANVAS_SIZE / 2;
        ox = Math.min(cx - CIRCLE_R, Math.max(cx + CIRCLE_R - iw, ox));
        oy = Math.min(cy - CIRCLE_R, Math.max(cy + CIRCLE_R - ih, oy));
    }

    draw();

    // Zoom about the circle's center, the picture kept covering the circle
    function zoomBy(factor) {
        const newScale = Math.max(MIN_SCALE, Math.min(scale * factor, MIN_SCALE * 10));
        const cx = CANVAS_SIZE / 2, cy = CANVAS_SIZE / 2;
        ox = cx - (cx - ox) * (newScale / scale);
        oy = cy - (cy - oy) * (newScale / scale);
        scale = newScale;
    }

    // --- pan and pinch: one pointer (a mouse, a pen or a finger) pans, two fingers zoom ---
    // The frame's touch-action: none keeps the browser from scrolling or zooming the page
    // instead, and capture keeps a drag going past the canvas's edge.
    const pointers = new Map();
    let pinchDist = 0;
    const spread = () => {
        const [a, b] = [...pointers.values()];
        return Math.hypot(a.x - b.x, a.y - b.y);
    };

    canvas.addEventListener("pointerdown", e => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        e.preventDefault();
        canvas.setPointerCapture?.(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        pinchDist = pointers.size === 2 ? spread() : 0;
        canvas.style.cursor = "grabbing";
    });

    canvas.addEventListener("pointermove", e => {
        const last = pointers.get(e.pointerId);
        if (!last) return;
        const dx = e.clientX - last.x, dy = e.clientY - last.y;
        last.x = e.clientX; last.y = e.clientY;
        if (pointers.size === 1) {
            ox += dx; oy += dy;
        } else if (pointers.size === 2) {
            const d = spread();
            if (pinchDist > 0) zoomBy(d / pinchDist);
            pinchDist = d;
        } else {
            return;
        }
        clamp(); draw();
    });

    const release = e => {
        if (!pointers.delete(e.pointerId)) return;
        // From two fingers back to one: it pans from where it is, without a jump
        pinchDist = pointers.size === 2 ? spread() : 0;
        if (pointers.size === 0) canvas.style.cursor = "grab";
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);

    // --- scroll zoom ---
    canvas.addEventListener("wheel", e => {
        e.preventDefault();
        zoomBy(e.deltaY < 0 ? 1.08 : 1 / 1.08);
        clamp(); draw();
    }, { passive: false });

    function cleanup() {
        overlay.remove();
    }

    // Factory wires X-btn and backdrop to overlay.remove() - extend both to also cleanup
    document.getElementById("avatar-crop-overlay-close").addEventListener("click", () => { cleanup(); onCancel(); });
    EFTForge.interact.onBackdrop(overlay, () => { cleanup(); onCancel(); });

    document.getElementById("avatar-crop-cancel").addEventListener("click", () => {
        cleanup();
        onCancel();
    });

    document.getElementById("avatar-crop-confirm").addEventListener("click", () => {
        const diameter = CIRCLE_R * 2;
        const srcX    = (CANVAS_SIZE / 2 - CIRCLE_R - ox) / scale;
        const srcY    = (CANVAS_SIZE / 2 - CIRCLE_R - oy) / scale;
        const srcSize = diameter / scale;

        const out  = document.createElement("canvas");
        out.width  = diameter;
        out.height = diameter;
        out.getContext("2d").drawImage(img, srcX, srcY, srcSize, srcSize, 0, 0, diameter, diameter);

        out.toBlob(blob => {
            cleanup();
            onConfirm(new File([blob], "avatar.jpg", { type: "image/jpeg" }));
        }, "image/jpeg", 0.92);
    });
}

// -------------------------------------------------------
// Profile modal
// -------------------------------------------------------

function showProfileModal() {
    if (blockedInBeta()) return;
    const t = EFTForge.lang.t;
    const overlay = _createModalOverlay("profile-modal-overlay", t("profile.title"), { maxWidth: "500px" });
    if (!overlay) return;

    if (!localStorage.getItem("eftforge_profile_seen")) {
        localStorage.setItem("eftforge_profile_seen", "1");
        const profileBtn = document.getElementById("profile-nav-btn");
        if (profileBtn) profileBtn.dataset.badge = "";
    }

    const profile = getProfile();
    const defaultAvatar = "./assets/images/tarkovcitizen.jpg";
    const avatarSrc = proxyAvatarUrl(profile.avatar_url) || defaultAvatar;

    const body = document.getElementById("profile-modal-overlay-body");
    body.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;gap:10px;">
            <div id="profile-avatar-wrap" style="position:relative;cursor:pointer;">
                <img id="profile-avatar-preview"
                     src="${escapeHtml(avatarSrc)}"
                     onerror="this.src='${defaultAvatar}'"
                     style="width:72px;height:72px;border-radius:50%;object-fit:cover;border:2px solid #444;background:#2a2a2a;display:block;" />
                <div style="
                    position:absolute;inset:0;border-radius:50%;
                    background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;
                    font-size:11px;color:#fff;text-align:center;line-height:1.2;
                " class="avatar-hover-hint">${escapeHtml(t("profile.changeAvatar"))}</div>
                <input id="profile-avatar-input" type="file" accept="image/jpeg,image/png,image/webp" style="display:none;" />
            </div>
            <div id="profile-avatar-username" style="font-size:18px;color:#f5c542;text-align:center;font-weight:700;">${escapeHtml(profile.username)}</div>
            <div id="profile-avatar-status" style="font-size:11px;color:#888;text-align:center;display:none;"></div>
        </div>

        <hr class="modal-divider">

        <div class="modal-section" style="gap:6px;">
            <label style="font-size:12px;color:#aaa;">${escapeHtml(t("profile.username"))}</label>
            <input id="profile-username-input"
                   type="text"
                   maxlength="30"
                   placeholder="${escapeHtml(t("profile.usernamePlaceholder"))}"
                   value="${escapeHtml(profile.username)}"
                   style="background:#111;border:1px solid #444;border-radius:4px;
                          color:#eee;padding:7px 10px;font-size:13px;font-family:inherit;
                          outline:none;width:100%;box-sizing:border-box;" />
            <div id="profile-username-hint" style="font-size:11px;color:#666;">${escapeHtml(t("profile.usernameHint"))}</div>
        </div>

        <hr class="modal-divider">

        <div class="modal-section" style="gap:8px;">
            <div class="modal-label">${escapeHtml(t("profile.accountSection"))}</div>
            <div style="display:flex;align-items:flex-start;gap:8px;">
                <span style="font-size:12px;color:#777;padding-top:5px;white-space:nowrap;">${escapeHtml(t("profile.accountId"))}</span>
                <div id="profile-uuid-area" style="margin-left:auto;display:flex;flex-direction:column;align-items:flex-end;gap:5px;min-width:0;"></div>
            </div>
        </div>

        <hr class="modal-divider">

        <div class="modal-section" id="profile-sync-section" style="gap:8px;">
            <div class="modal-label">${escapeHtml(t("sync.section"))}</div>
            <div id="profile-sync-area" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>

        <hr class="modal-divider" id="profile-sync-divider">

        <div class="modal-row" style="justify-content:flex-end;">
            <button id="profile-modal-close" class="modal-btn" style="min-width:70px;">${escapeHtml(t("profile.cancel"))}</button>
            <button id="profile-modal-save"  class="modal-btn primary" style="min-width:70px;">${escapeHtml(t("profile.save"))}</button>
        </div>
    `;

    const avatarWrap        = body.querySelector("#profile-avatar-wrap");
    const avatarInput       = /** @type {HTMLInputElement | null} */ (body.querySelector("#profile-avatar-input"));
    const avatarPreview     = /** @type {HTMLImageElement | null} */ (body.querySelector("#profile-avatar-preview"));
    const avatarStatus      = /** @type {HTMLElement | null} */ (body.querySelector("#profile-avatar-status"));
    const avatarUsername    = body.querySelector("#profile-avatar-username");
    const usernameInput     = /** @type {HTMLInputElement | null} */ (body.querySelector("#profile-username-input"));
    const usernameHint      = /** @type {HTMLElement | null} */ (body.querySelector("#profile-username-hint"));
    const saveBtn       = /** @type {HTMLButtonElement | null} */ (body.querySelector("#profile-modal-save"));
    const closeBtn      = body.querySelector("#profile-modal-close");

    let pendingAvatarUrl  = profile.avatar_url || "";
    let pendingAvatarFile = null;

    avatarWrap.addEventListener("click", () => avatarInput.click());

    avatarInput.addEventListener("change", () => {
        const file = avatarInput.files[0];
        if (!file) return;

        if (file.size > _AVATAR_MAX_BYTES) {
            avatarStatus.textContent = t("profile.avatarTooLarge");
            avatarStatus.style.color = "#c0392b";
            avatarStatus.style.display = "";
            return;
        }

        _showAvatarCropModal(
            file,
            croppedFile => {
                pendingAvatarFile = croppedFile;
                avatarStatus.textContent = t("profile.avatarSelected");
                avatarStatus.style.color = "#888";
                avatarStatus.style.display = "";
                const reader = new FileReader();
                reader.onload = e => { avatarPreview.src = /** @type {string} */ (e.target.result); };
                reader.readAsDataURL(croppedFile);
            },
            () => { avatarInput.value = ""; },
        );
    });

    let _hintResetTimer = null;
    usernameInput.addEventListener("input", () => {
        const before = usernameInput.value;
        const after  = before.replace(_INVALID_USERNAME_RE, "");
        if (after !== before) {
            const pos = usernameInput.selectionStart - (before.length - after.length);
            usernameInput.value = after;
            usernameInput.setSelectionRange(pos, pos);
            usernameHint.textContent = t("profile.usernameInvalidChars");
            usernameHint.style.color = "#c0392b";
            clearTimeout(_hintResetTimer);
            _hintResetTimer = setTimeout(() => {
                usernameHint.textContent = t("profile.usernameHint");
                usernameHint.style.color = "#666";
            }, 2000);
        }
        avatarUsername.textContent = usernameInput.value;
    });

    closeBtn.addEventListener("click", _closeProfileModal);

    saveBtn.addEventListener("click", async () => {
        const newName = usernameInput.value.trim().slice(0, 30);

        const nameChanged   = newName !== (profile.username || "");
        const avatarChanged = pendingAvatarFile !== null || (!newName && !!(profile.avatar_url));
        const hasChanges    = nameChanged || avatarChanged;

        // going fully anonymous - clear avatar too
        if (!newName) {
            pendingAvatarUrl  = "";
            pendingAvatarFile = null;
        }
        if (!hasChanges) {
            _closeProfileModal();
            return;
        }

        saveBtn.disabled = true;
        saveBtn.textContent = t("profile.saving");

        if (pendingAvatarFile) {
            avatarStatus.textContent = t("profile.avatarUploading");
            avatarStatus.style.color = "#f5c542";
            avatarStatus.style.display = "";
            try {
                const result = await EFTForge.api.uploadAvatar(pendingAvatarFile);
                pendingAvatarUrl  = result.avatar_url;
                pendingAvatarFile = null;
            } catch (err) {
                avatarStatus.textContent = err.message || t("profile.avatarError");
                avatarStatus.style.color = "#c0392b";
                avatarStatus.style.display = "";
                avatarPreview.src = proxyAvatarUrl(profile.avatar_url) || "./assets/images/tarkovcitizen.jpg";
                pendingAvatarUrl  = profile.avatar_url || "";
                pendingAvatarFile = null;
                saveBtn.disabled  = false;
                saveBtn.textContent = t("profile.save");
                return;
            }
        }

        try {
            await EFTForge.api.updateUserProfile(newName, pendingAvatarUrl);
        } catch (err) {
            const msg = err.message || "";
            const isRateLimit = msg.toLowerCase().includes("wait") || msg.includes("429");
            if (isRateLimit) {
                avatarStatus.textContent = t("profile.profileRateLimit");
                avatarStatus.style.color = "#c0392b";
                avatarStatus.style.display = "";
                saveBtn.disabled = false;
                saveBtn.textContent = t("profile.save");
                return;
            }
            // other server errors are best-effort - don't block local save
            console.warn("profile update server error:", msg);
        }

        setProfile({ username: newName, avatar_url: pendingAvatarUrl });
        _updateProfileBtn();
        _closeProfileModal();
        if (hasChanges && typeof showToast === "function") {
            showToast(t("profile.savedTitle"), t("profile.savedMsg"), 2500, "#4CAF50");
        }
    });

    // UUID reveal (3-state)
    function _renderUuidArea(state) {
        const area = body.querySelector("#profile-uuid-area");
        if (!area) return;
        if (state === 0) {
            area.innerHTML = `<button id="uuid-reveal-btn" class="modal-btn" style="font-size:11px;padding:2px 10px;">${escapeHtml(t("profile.revealId"))}</button>`;
            area.querySelector("#uuid-reveal-btn").addEventListener("click", () => _renderUuidArea(1));
        } else if (state === 1) {
            area.innerHTML = `
                <div style="font-size:11px;color:#f5c542;text-align:right;max-width:340px;line-height:1.4;">${escapeHtml(t("profile.revealWarning"))}</div>
                <div style="display:flex;gap:4px;">
                    <button id="uuid-yes-btn" class="modal-btn" style="font-size:11px;padding:2px 8px;">${escapeHtml(t("profile.revealConfirm"))}</button>
                    <button id="uuid-no-btn"  class="modal-btn" style="font-size:11px;padding:2px 8px;">${escapeHtml(t("profile.cancel"))}</button>
                </div>`;
            area.querySelector("#uuid-yes-btn").addEventListener("click", () => _renderUuidArea(2));
            area.querySelector("#uuid-no-btn").addEventListener("click",  () => _renderUuidArea(0));
        } else {
            const uuid = localStorage.getItem("eftforge_client_id") || "";
            area.innerHTML = `
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                    <span style="font-size:11px;color:#ccc;background:#111;padding:3px 7px;border-radius:3px;letter-spacing:0.5px;word-break:break-all;font-family:Bender,Arial,sans-serif;">${escapeHtml(uuid)}</span>
                    <button id="uuid-copy-btn" class="modal-btn" style="font-size:11px;padding:2px 8px;flex-shrink:0;">${escapeHtml(t("profile.copyId"))}</button>
                    <button id="uuid-hide-btn" class="modal-btn" style="font-size:11px;padding:2px 8px;flex-shrink:0;">${escapeHtml(t("profile.hideId"))}</button>
                </div>`;
            area.querySelector("#uuid-copy-btn").addEventListener("click", () => {
                navigator.clipboard.writeText(uuid).then(() => {
                    const btn = area.querySelector("#uuid-copy-btn");
                    if (!btn) return;
                    btn.textContent = t("profile.copied");
                    setTimeout(() => { if (btn) btn.textContent = t("profile.copyId"); }, 2000);
                }).catch(() => {});
            });
            area.querySelector("#uuid-hide-btn").addEventListener("click", () => _renderUuidArea(0));
        }
    }
    _renderUuidArea(0);

    // Devices and sync (account-sync.js); gone where there's no community to sync with
    if (EFTForge.accountSync?.available()) {
        EFTForge.accountSync.renderPanel(body.querySelector("#profile-sync-area"));
    } else {
        body.querySelector("#profile-sync-section")?.remove();
        body.querySelector("#profile-sync-divider")?.remove();
    }

    // A finger would get the on-screen keyboard over the dialog before it has even looked at it
    if (!EFTForge.shell.input().coarse) setTimeout(() => usernameInput.focus(), 50);
}

function _closeProfileModal() {
    const el = document.getElementById("profile-modal-overlay");
    if (el) el.remove();
}

function _updateProfileBtn() {
    const btn = document.getElementById("profile-nav-btn");
    if (!btn) return;
    const profile = getProfile();
    const img = /** @type {HTMLImageElement | null} */ (btn.querySelector(".profile-nav-avatar"));
    if (img) {
        img.src = proxyAvatarUrl(profile.avatar_url) || "./assets/images/tarkovcitizen.jpg";
    }
    const label = btn.querySelector(".profile-nav-label");
    if (label) {
        const t = EFTForge.lang.t;
        const name = profile.username || t("modal.anonymousAuthor");
        label.innerHTML = `<span class="profile-nav-label-text">${escapeHtml(name)}</span>`;
    }
}

function _setupProfileMarquee() {
    const btn = document.getElementById("profile-nav-btn");
    if (!btn) return;
    const label = btn.querySelector(".profile-nav-label");
    if (!label) return;

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    let gen = 0;

    // A mouse or pen's hover only: a tap opens the profile, and would leave the name scrolling
    EFTForge.interact.onHover(btn, { enter: _startMarquee, leave: _stopMarquee });

    async function _startMarquee() {
        const myGen = ++gen;
        const inner = /** @type {HTMLElement | null} */ (label.querySelector(".profile-nav-label-text"));
        if (!inner) return;

        await new Promise(r => requestAnimationFrame(r));
        if (gen !== myGen) return;

        const overflow = inner.offsetWidth - label.clientWidth;
        if (overflow <= 2) return;

        const duration = Math.max(1200, (overflow / 45) * 1000);

        async function runCycle() {
            if (gen !== myGen) return;

            if (document.hidden) {
                await sleep(1000);
                runCycle();
                return;
            }

            inner.style.transition = "none";
            inner.style.transform = "translateX(0)";
            inner.style.opacity = "1";

            inner.style.transition = `transform ${duration}ms linear`;
            inner.style.transform = `translateX(-${overflow}px)`;
            await sleep(duration);
            if (gen !== myGen) return;

            await sleep(700);
            if (gen !== myGen) return;

            inner.style.transition = "opacity 0.35s ease";
            inner.style.opacity = "0";
            await sleep(400);
            if (gen !== myGen) return;

            inner.style.transition = "none";
            inner.style.transform = "translateX(0)";

            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            if (gen !== myGen) return;

            inner.style.transition = "opacity 0.35s ease";
            inner.style.opacity = "1";
            await sleep(1500);

            runCycle();
        }

        runCycle();
    }

    function _stopMarquee() {
        gen++;
        const inner = /** @type {HTMLElement | null} */ (label.querySelector(".profile-nav-label-text"));
        if (!inner) return;
        inner.style.transition = "none";
        inner.style.transform = "translateX(0)";
        inner.style.opacity = "1";
    }
}

EFTForge.profile = { getProfile, setProfile, getDisplayName, getAvatarUrl, showProfileModal, updateBtn: _updateProfileBtn };

// Initialize the nav button immediately - scripts run after the DOM at end of body
_updateProfileBtn();
_setupProfileMarquee();
