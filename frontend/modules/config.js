window.EFTForge = window.EFTForge || {};

// Set by the desktop app's local backend, which injects a flag object into
// index.html: { appVersion, adminKey }. The desktop app deliberately behaves
// like a dev environment (devtools and all localhost-gated features enabled) -
// it's the user's own machine and own data.
const _desktop = window.__EFTFORGE_DESKTOP__ || null;

// Local dev opened from another device (a phone) by the PC's private address, its .local
// name, or its Tailscale address (100.64.0.0/10) or name. The backend and the 3D viewer run
// on that PC too.
const _isLanDev = /^(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|[a-z0-9-]+\.local|[a-z0-9.-]+\.ts\.net)$/i.test(location.hostname);
const _isLocalDev = ["localhost", "127.0.0.1"].includes(location.hostname) || _isLanDev;
const _devHost = _isLanDev ? location.hostname : "127.0.0.1";
// The phone can open local dev over HTTPS through `tailscale serve` (its .ts.net name), which
// gives it what browsers keep for secure pages (the clipboard, crypto.randomUUID). A secure
// page can't call plain http, so the backend and the Kitbash! viewer come through it too,
// on their own HTTPS ports: 8443 for the backend's 8000, 10000 for the viewer's 8765.
const _devHttps = _isLanDev && location.protocol === "https:";
const _devBackend = _devHttps ? `https://${_devHost}:8443` : `http://${_devHost}:8000`;
const _devViewer = _devHttps ? `https://${_devHost}:10000` : `http://${_devHost}:8765`;

// The beta is a second copy of the site served under /beta/ with its own backend
const _isBeta = !_desktop && /^\/beta(\/|$)/.test(location.pathname);

window.EFTForge.config = {
    // On localhost the backend runs on a separate port; in production and in
    // the desktop app the API is served from the same origin, so relative
    // paths work. The beta's backend sits behind /beta on that same origin.
    API_BASE: (_isLocalDev && !_desktop) ? _devBackend : _isBeta ? "/beta" : "",

    IS_LOCAL_DEV: _isLocalDev,

    IS_BETA: _isBeta,

    IS_DESKTOP: !!_desktop,
    DESKTOP:    _desktop,

    // Desktop local mode: community features (community builds, ratings,
    // comments, publishing, leaderboards, profile) are stripped from the UI
    // until the user explicitly connects to EFTForge.com live services.
    COMMUNITY_DISABLED: !!(_desktop && _desktop.communityMode === "local"),

    // The beta reads community data from the live site but never writes to it: its
    // backend refuses every community write, and we turn the buttons away up front.
    COMMUNITY_READ_ONLY: _isBeta,

    // The Kitbash! 3D viewer's embeddable page (an iframe, driven over postMessage).
    // Null leaves the builder 2D only. Local dev serves the Kitbash! repo root on 8765,
    // production loads it from the Kitbash! CDN. The desktop app only reaches the CDN in
    // connected mode: fully local mode talks to no live service, so it stays 2D. The beta
    // stays 2D too, so its testers never add to the Kitbash! CDN's traffic.
    VIEWER_URL: _isBeta ? null
        : _desktop
        ? (_desktop.communityMode === "connected" ? "https://kitbash.eftforge.com/viewer/frame.html" : null)
        : _isLocalDev ? `${_devViewer}/viewer/frame.html`
        : "https://kitbash.eftforge.com/viewer/frame.html",

    // The same viewer served beside our own pages, for its game files mode: a browser only
    // lets a frame on the page's own origin read a folder the user picks, so the textures
    // can come from the player's game install while the CDN sends each part's shape. Local
    // dev serves it from the Kitbash! repo (scripts/serve_frontend.py, KITBASH_DIR), the
    // desktop app gets the live site's copy through its own server (backend/desktop.py), in
    // connected mode only, as VIEWER_URL. Null hides the switch: the beta, so its testers
    // never add to the Kitbash! CDN's traffic.
    VIEWER_GAME_URL: _isBeta ? null
        : _desktop
        ? (_desktop.communityMode === "connected" ? "/kitbash/viewer/frame.html" : null)
        : "/kitbash/viewer/frame.html",

    // Static announcements fetched as fallback when the backend is unreachable.
    // Edit frontend/offline/announcements.json and deploy - nginx serves it at the same path in production.
    // Format: [{id, message, level, expires_at, dismissible}] - use string IDs like "maint-2026-05-25".
    STATIC_ANNOUNCEMENTS_URL: "/offline/announcements.json",

    // The beta: typing BETA_KEYWORD exactly into the gun search shows a card that opens
    // BETA_URL, so testers can reach it and nobody else runs into its bugs. Set BETA_URL to
    // null to take the card away between test rounds. For a round, the desktop app has no
    // beta of its own, so it sends testers to the live one:
    // _desktop ? "https://eftforge.com/beta/" : "/beta/"
    BETA_URL:     null,
    BETA_KEYWORD: "vzwramw8vy5f7jhalzc3",
    BETA_NAME:    "BETA-ballistics-sim",

    APP_VERSION:    "v2.4.12",
    APP_BUILD_DATE: "2026-12-18T21:56:07.695Z", // new Date().toISOString()

    CALIBER_DISPLAY_MAP: {
        "Caliber20x1mm":      "20x1mm disk",
        "Caliber762x39":      "7.62x39mm",
        "Caliber762x51":      "7.62x51mm NATO",
        "Caliber762x54R":     "7.62x54mmR",
        "Caliber556x45NATO":  "5.56x45mm NATO",
        "Caliber545x39":      "5.45x39mm",
        "Caliber58x42":       "5.8x42mm",
        "Caliber9x19PARA":    "9x19mm Parabellum",
        "Caliber9x18PM":      "9x18mm Makarov",
        "Caliber9x18PMM":     "9x18mm Makarov",
        "Caliber9x21":        "9x21mm Gyurza",
        "Caliber9x39":        "9x39mm",
        "Caliber57x28":       "5.7x28mm FN",
        "Caliber366TKM":      ".366 TKM",
        "Caliber127x55":      "12.7x55mm",
        "Caliber12g":         "12/70",
        "Caliber20g":         "20/70",
        "Caliber23x75":       "23x75mmR",
        "Caliber1143x23ACP":  ".45 ACP",
        "Caliber127x99":      ".50 BMG",
        "Caliber762x25TT":    "7.62x25mm Tokarev",
        "Caliber784x49":      ".308 Marlin Express",
        "Caliber762x35":      ".300 Blackout",
        "Caliber68x51":       "6.8x51mm",
        "Caliber40x46":       "40x46mm",
        "Caliber40mmRU":      "40mm VOG-25",
        "Caliber26x75":       "26x75mm",
        "Caliber9x33R":       ".357 Magnum",
        "Caliber46x30":       "4.6x30mm HK",
        "Caliber86x70":       ".338 Lapua Magnum",
        "Caliber127x33":      ".50 Action Express",
        "Caliber93x64":       "9.3x64mm",
    },

    CLASS_DISPLAY_NAMES: {
        "Assault rifle":    "Assault Rifles",
        "Assault carbine":  "Assault Carbines",
        "Marksman rifle":   "Marksman Rifles",
        "Sniper rifle":     "Bolt-Action Rifles",
        "Machinegun":       "Machine Guns",
        "Machine gun":      "Machine Guns",
        "Machine Gun":      "Machine Guns",
        "SMG":              "Submachine Guns",
        "Submachine gun":   "Submachine Guns",
        "Shotgun":          "Shotguns",
        "Handgun":          "Pistols",
        "Revolver":         "Revolvers",
        "Grenade launcher": "Grenade Launchers",
        "Grenade Launcher": "Grenade Launchers",
        "Special weapon":   "Special Weapons",
        "Primary":          "Other",
    },

    CALIBER_ORDER: [
        "5.45x39mm", "5.56x45mm NATO", "5.8x42mm", "6.8x51mm",
        "7.62x39mm", "7.62x51mm NATO", "7.62x54mmR", "7.62x25mm Tokarev",
        ".300 Blackout", ".308 Marlin Express", ".338 Lapua Magnum", ".366 TKM", "9.3x64mm",
        "9x18mm Makarov", "9x19mm Parabellum", "9x21mm Gyurza", "9x39mm", "5.7x28mm FN", "4.6x30mm HK", ".357 Magnum",
        ".45 ACP", ".50 Action Express",
        "12/70", "20/70", "23x75mmR",
        "12.7x55mm", "40x46mm", "40mm VOG-25", ".50 BMG",
    ],

    CLASS_ORDER: [
        "Assault rifle", "Assault carbine", "Marksman rifle", "Sniper rifle",
        "Machinegun", "Machine gun", "Machine Gun",
        "SMG", "Submachine gun",
        "Shotgun",
        "Handgun", "Revolver",
        "Grenade launcher", "Grenade Launcher",
        "Special weapon",
        "Primary",
    ],

    // Item IDs to exclude from combo calc child/grandchild slots.
    // Add item IDs here to prevent them from appearing as combo options.
    COMBO_EXCLUDE_ITEM_IDS: [
        "69fa0168e72acd254602c64a",
        "6a157e289bbb889992032c22",
        "6a16dc0b82cfbdc3ab09f58a",
        "6a16dc17b7b9778bee072c65",
        "6269545d0e57f218e4548ca2",
        "689c8b454b91399db3085f2a",
        "669a6a4a525be1d2d004b8eb",
        "5b7be47f5acfc400170e2dd2",
        "6269220d70b6c02e665f2635",
        "689c8981bce76ccfbf01862f",
        "646f6322f43d0c5d62063715",
        "5cc9c20cd7f00c001336c65d",
        "5a7b483fe899ef0016170d15",
        "6267c6396b642f77f56f5c1c",
        "57d17e212459775a1179a0f5",
        "5a800961159bd4315e3a1657",
        "5b07dd285acfc4001754240d",
        "6272379924e29f06af4d5ecb",
        "6272370ee4013c5d7e31f418",
        "56def37dd2720bec348b456a",
        "5d2369418abbc306c62e0c80",
        "560d657b4bdc2da74d8b4572",
        "5a5f1ce64f39f90b401987bc",
        "544909bb4bdc2d6f028b4577",
        "68bedc0365e7dcf94f0cb0fc",
        "57fd23e32459772d0805bcf1",
        "61605d88ffa6e502ac5e7eeb",
        "626becf9582c3e319310b837",
        "5c06595c0db834001a66af6c",
        "644a3df63b0b6f03e101e065",
        "5c5952732e2216398b5abda2",
        "5649a2464bdc2d91118b45a8",
        "6388c4478d895f557a0c6512",
        "671126b049e181972e0681fa",
        "623c2f652febb22c2777d8d7",
        "59e0be5d86f7742d48765bd2",
        "67112695fe5c8bf33f02476d",
        "59e0bdb186f774156f04ce82",
        "5b30bc165acfc40016387293",
        "676175bb48fa5c377e06fc36",
        "6644920d49817dc7d505ca71",
        "5888961624597754281f93f3",
        "6357c98711fb55120211f7e1",
        "5b800ed086f7747baf6e2f9e",
        "5b84038986f774774913b0c1",
        "689c8a2b4b91399db3085f27",
        "67111094d1758189fc0bd223",
        "5a9d6d00a2750c5c985b5305",
        "623c2f4242aee3103f1c44b7",
        "5b4736a986f774040571e998",
        "5b7be4575acfc400161d0832",
        "5b7be4645acfc400170e2dcc",
        "68712b57a1be89347f0d8179",
        "58a56f8d86f774651579314c",
        "62444cd3674028188b052799",
        "67069d3bb29a2cd338033390",
        "616554fe50224f204c1da2aa",
        "58d39d3d86f77445bb794ae7",
        "61714b2467085e45ef140b2c",
        "5b31163c5acfc400153b71cb",
        "577d128124597739d65d0e56",
        "6985bed26be2752c150e6898",
        "58d2664f86f7747fec5834f6",
        "615d8d878004cc50514c3233",
        "5c7d55f52e221644f31bff6a",
        "57ae0171245977343c27bfcf",
        "616584766ef05c2ce828ef57",
        "5a33b652c4a28232996e407c",
        "5a33b2c9c4a282000c5a9511",
        "5649a2464bdc2d91118b45a8",
        "688a0bf28cdd409ce60911ce",
        "544909bb4bdc2d6f028b4577",
        "68bedc0365e7dcf94f0cb0fc",
        "57fd23e32459772d0805bcf1",
        "570fd721d2720bc5458b4596",
        "5d10b49bd7ad1a1a560708b0",
        "5c06595c0db834001a66af6c",
        "61605d88ffa6e502ac5e7eeb",
        "644a3df63b0b6f03e101e065",
        "584984812459776a704a82a6",
        "655f13e0a246670fb0373245",
        "58491f3324597764bc48fa02",
        "584924ec24597768f12ae244",
        "591c4efa86f7741030027726",
        "5c5952732e2216398b5abda2",
        "5d2da1e948f035477b1ce2ba",
        "6165ac8c290d254f5e6b2f6c", 
        "6985beb1812f88c79b0eed39",
        "558022b54bdc2dac148b458d",
        "68a5ab09c44fa287ba0a97b5",
        "570fd6c2d2720bc6458b457f",
        "570fd79bd2720bc7458b4583",
        "64785e7c19d732620e045e15",
        "5c0505e00db834001b735073",
        "59f9d81586f7744c7506ee62",
        "60a23797a37c940de7062d02",
        "5b30b0dc5acfc400153b7124",
        "609a63b6e2ff132951242d09",
        "671126a210d67adb5b08e925",
        "628120d309427b40ab14e76d",
        "628120dd308cb521f87a8fa1",
        "682317390ee6ef08a60e4547",
        "627bce33f21bc425b06ab967",
        "5c1cdd302e221602b3137250",
        "5b3a337e5acfc4704b4a19a0",
    ],
};

// Desktop app: the local backend generates its own admin key (it only grants
// admin over the user's own local data - /admin is never proxied to prod).
// Keep localStorage in sync so the existing admin tools work out of the box.
if (_desktop && _desktop.adminKey) {
    try { localStorage.setItem("eftforge_admin_key", _desktop.adminKey); } catch {}
}

// Desktop builds show a distinct version string everywhere the app version
// appears (about modal, settings modal, backups): e.g. "v1.4.7-desktop".
if (_desktop) {
    window.EFTForge.config.APP_VERSION += "-desktop";
}
