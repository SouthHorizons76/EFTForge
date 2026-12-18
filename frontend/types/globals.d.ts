// Globals shared across the frontend's classic <script> files, for the type checker
// (`npm run typecheck`). Nothing here exists at runtime.
//
// Every script shares one global scope, so a top-level function in one file is
// already visible to the checker in every other file. Only names reached through
// `window.` or the EFTForge namespace need declaring here. When a script hangs a new
// name on either, add it below, or `npm run typecheck` will fail where it is used.
//
// Each script starts from `window.EFTForge = window.EFTForge || {}` and adds its own
// member, so all of them are optional. They are `any` for now; give one a real type
// once its module is checked.

interface EFTForgeNamespace {
    _dev?: any;
    // modules/account-sync.js: devices linked to one account, and syncing their saved data
    accountSync?: any;
    ammoTable?: any;
    // modules/arena.js, modules/arena-loadout.js and modules/arena-shop.js: Arena mode,
    // its class picker and preset builder, and BlastGang's shop
    arena?: any;
    arenaLoadout?: any;
    arenaShop?: any;
    // modules/arena-community.js: community Arena presets, publishing and browsing them
    arenaCommunity?: any;
    // data/arena-rig-layouts.js: every Arena rig's grid layout
    arenaRigLayouts?: { layouts: Record<string, { w: number, h: number, grids: number[][] }>, rigs: Record<string, string> };
    armorSim?: any;
    ballisticsEngine?: any;
    ballisticsLocal?: any;
    ballisticsTools?: any;
    bwCharts?: any;
    workbench?: any;
    api?: any;
    atlas?: any;
    atlasDocs?: any;
    atlasLookup?: any;
    atlasMatching?: any;
    atlasImageGen?: any;
    atlasStats?: any;
    atlasData?: any;
    atlasSupporter?: any;
    atlasMode?: any;
    atlasStatusPage?: any;
    buildCodeCatalogs?: any;
    // data/atlas-skill-buffs.js, on the Atlas players page
    atlasSkillBuffs?: {
        skills: Record<string, { id: string, t: string, k?: number, b?: number, cap?: number, e?: number | boolean }[]>,
        text: Record<string, Record<string, string>>,
    };
    builder3d?: any;
    builder3dPanels?: any;
    calc?: any;
    com?: any;
    config?: any;
    desktopSettings?: any;
    dotParallax?: any;
    lang?: any;
    leaderboard?: any;
    mediaViewer?: any;
    news?: any;
    optimizer?: any;
    perfMetrics?: any;
    profile?: any;
    season?: any;
    // modules/shell.js: layout (wide or narrow) and input (hover, coarse) for the whole app
    shell?: EFTForgeShell;
    state?: any;
    statsPanel?: any;
    tabs?: any;
    tooltip?: any;
    tracker?: any;
    // modules/interact.js: input that works the same under a mouse and a finger
    interact?: EFTForgeInteract;
    // modules/header-menu.js: a header bar too narrow for its contents moves them into a drawer
    headerMenu?: { sync(): void; isOpen(): boolean; setOpen(open: boolean): void; };
    utils?: any;
}

type ShellLayout = "wide" | "narrow";
interface ShellInput { hover: boolean; coarse: boolean; }
interface ShellChange { layout: ShellLayout; input: ShellInput; layoutChanged: boolean; inputChanged: boolean; }
interface EFTForgeShell {
    NARROW_QUERY: string;
    layout(): ShellLayout;
    isNarrow(): boolean;
    input(): ShellInput;
    viewport(): { width: number, height: number };
    onChange(fn: (change: ShellChange) => void): () => void;
    openSide(): void;
    closeSide(): void;
    isSideOpen(): boolean;
    holdBack(onBack: () => void): () => void;
    needWidth(owner: string, px: number | null): void;
    wantWidth(owner: string, px: number | null): void;
    uiScale(): { mode: string, scale: number, modes: string[] };
    setUiScale(mode: string): void;
    _scaleFor(mode: string, shortSide: number): number;
    _viewportContent(scale: number, idealWidth: number): string;
}

type FloatSide = "top" | "bottom" | "left" | "right";
type FloatAnchor = { left: number, top: number, right: number, bottom: number } | { x: number, y: number };
interface FloatOptions { side?: FloatSide; align?: "start" | "center" | "end"; gap?: number; margin?: number; }
interface SecondaryEvent { target: Element; origin: Element; x: number; y: number; source: "mouse" | "keyboard" | "touch"; }
interface EFTForgeInteract {
    LONG_PRESS_MS: number;
    DRAG_HOLD_MS: number;
    DOUBLE_TAP_MS: number;
    onDoubleTap(root: Element | Document, handler: (e: PointerEvent) => void, options?: { skip?: ((target: Element) => boolean) | null }): () => void;
    armConfirm(btn: HTMLElement, reset: () => void, options?: { ms?: number }): () => void;
    onBackdrop(overlay: Element, close: (e: MouseEvent) => void): () => void;
    onMouseButton(target: Element | Document | Window, handler: (e: MouseEvent) => void, options?: { capture?: boolean, signal?: AbortSignal | null }): () => void;
    onSecondary(root: Element, handler: (e: SecondaryEvent) => void, options?: { selector?: string | null, delay?: number, removes?: ((target: Element, origin: Element) => HTMLElement | null) | null }): () => void;
    onLongPress(root: Element | Document, handler: (e: SecondaryEvent) => void, options?: { selector?: string | null, delay?: number, skip?: ((target: Element | Document, origin: Element) => boolean) | null, capture?: boolean }): () => void;
    hovers(e: PointerEvent | null | undefined): boolean;
    noMenu(root: Element | Document, options?: { when?: ((target: Element) => boolean) | null }): () => void;
    onHover<T extends Element | Document>(root: T, handlers: { enter?: ((e: PointerEvent, el: any) => void) | null, move?: ((e: PointerEvent, el: any) => void) | null, leave?: ((e: PointerEvent, el: any) => void) | null }, options?: { selector?: string | null }): () => void;
    pressDrag(e: PointerEvent, options?: { onMove?: ((e: PointerEvent) => void) | null, onEnd?: ((e: PointerEvent) => void) | null, onCancel?: (() => void) | null, hold?: number | null, tolerance?: number }): () => void;
    placeFloating(anchor: FloatAnchor, size: { width: number, height: number }, viewport: { width: number, height: number }, options?: FloatOptions): { left: number, top: number, side: FloatSide };
    place(el: HTMLElement, anchor: Element | FloatAnchor, options?: FloatOptions): { left: number, top: number, side: FloatSide };
    floatingMode(): "sheet" | "popover";
    cursorSpot(point: { x: number, y: number }, size: { width: number, height: number }, viewport: { width: number, height: number }, options?: { offsetX?: number, offsetY?: number, margin?: number }): { left: number, top: number };
    placeAtCursor(el: HTMLElement, x: number, y: number, options?: { offsetX?: number, offsetY?: number, margin?: number, size?: { width: number, height: number } | null }): { left: number, top: number };
}

declare var EFTForge: EFTForgeNamespace;

interface Window {
    EFTForge: EFTForgeNamespace;

    // Injected into index.html by backend/desktop.py in the desktop app, absent on the web.
    __EFTFORGE_DESKTOP__?: {
        appVersion: string;
        adminKey: string;
        communityMode: "local" | "connected";
    };
    // Tauri API, desktop app only.
    __TAURI__?: any;

    _AG_OVERRIDES: any;
    _AG_OVERRIDES_BASE: any;
    _SLOT_PLACEHOLDER_MAP: any;
    _agDevTool: any;
    _bpAmmo: any;
    _bpAmmoFor: any;
    _bpAmmoKey: any;
    _bpGetLastImageUrl: any;
    _bpGetLastKey: any;
    _bpGetPlaceholderUrl: any;
    _bpIsAwaiting: any;
    _bpIsEnabled: any;
    _bpIsGloballyDisabled: any;
    _bpIsInflight: any;
    _confirmUnlistMyBuild: any;
    _deleteComment: any;
    _deleteOwnComment: any;
    _devLastBatchResult: any;
    _slotPlaceholderHtml: any;
    _toggleBuildComments: any;
    _toggleCbTagFilter: any;
    _togglePendingTag: any;
    _toggleTagFilter: any;
    _updateTreeViewToggle: any;
    collectAllVisibleSlots: any;
    computeGridPositions: any;
    exportBuildImage: any;
    fetchBuildImageForExport: any;
    flashConflictInGrid: any;
    flashConflictSlotInGrid: any;
    flashGunCellInGrid: any;
    handleFavClick: any;
    initBpGlobalStatus: any;
    renderFullTree: any;
    resetBuildPreview: any;
    scheduleBuildPreview: any;
    showGridView: any;
    showListView: any;
    t: any;
    tClass: any;
    tFmt: any;
    tSlot: any;
    toggleFavoritesFilter: any;
    toggleImgGen: any;
    updateAttTableHeaderImg: any;
}

// State some modules keep on the DOM elements it belongs to.
interface Element {
    _ammoDisabledHandler?: (e: Event) => void; // stats-panel: only ever cleared, nothing sets it any more
    _comboEntry?: any; // slot-selector: the combo result a row renders
    _csPress?: (e: PointerEvent) => void; // utils: custom scrollbar rail press handler
    _csSkip?: boolean; // utils: opted out of the custom scrollbar
    _customScrollbar?: any; // utils: the custom scrollbar attached to this element
    _scrollFades?: any; // utils: the edge fades attached to this sideways scroller
    _displayedBuilds?: any[]; // build-manager: community builds currently listed
    _displayedMyBuilds?: any[]; // build-manager: own builds currently listed
    _fx?: any; // gun-list: card hover effect state
    _myBuilds?: any[]; // build-manager: own builds fetched for this list
    _publicBuilds?: any[]; // build-manager: community builds fetched for this list
}

// Third-party libraries loaded as plain scripts (marked.min.js, lzstring.min.js, and
// modern-screenshot.min.js, which the Atlas player lookup loads when a profile is saved).
declare var marked: any;
declare var LZString: any;
declare var modernScreenshot: any;
