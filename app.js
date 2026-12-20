/* ==========================================================================
   LUFTRAUM — Schreibtisch Flugdisplay Logic
   100% Client-Side ADS-B Live Display + Caching + Demo Mode
   ========================================================================== */

(function () {
  'use strict';

  const SETTINGS_KEY = 'luftraum_settings_v1';
  const CACHE_KEY = 'luftraum_cache_v1';
  const LAST_FLIGHT_KEY = 'luftraum_last_flight_v1';

  const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
  const POLL_INTERVAL_MS = 12 * 1000;  // 12 seconds (active flights)
  const POLL_QUIET_INTERVAL_MS = 25 * 1000; // 25 seconds (quiet sky, daytime)
  const POLL_NIGHT_INTERVAL_MS = 45 * 1000; // 45 seconds (quiet sky, night window)
  const POLL_BACKOFF_MAX_MS = 120 * 1000; // 2 minutes max retry backoff
  const RETRY_AFTER_MAX_MS = 10 * 60 * 1000; // 10 minutes cap for Retry-After
  const ENRICH_ERROR_TTL_MS = 3 * 60 * 1000; // 3 minutes negative cache for transient API errors
  const CACHE_PERSIST_DEBOUNCE_MS = 1500;
  const LAST_FLIGHT_TOUCH_INTERVAL_MS = 60 * 1000;
  const STALE_DATA_THRESHOLD_MS = 35 * 1000; // Show stale age badge after 35s without fresh poll
  const ROTATION_INTERVAL_MS = 10 * 1000; // 10 seconds
  const REQUEST_TIMEOUT_MS = 7000;
  const MAX_CACHE_ENTRIES = 200;
  const MAX_FAILED_THUMB_URLS = 100;
  const STANDBY_TAP_COUNT = 5;
  const STANDBY_TAP_WINDOW_MS = 2500;
  const POWER_LONG_PRESS_MS = 1100;
  const POWER_MOVE_CANCEL_PX = 15;
  const SW_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
  // Produktiver Cloudflare-Worker-Proxy:
  const DEFAULT_PROD_PROXY_URL = 'https://luftraum-adsb-proxy.hmlethen.workers.dev';

  const DEFAULT_SETTINGS = {
    locationName: 'Kegelgasse',
    lat: 48.2077,
    lon: 16.3937,
    radiusKm: 10,
    hideCruise: false,
    units: 'metric', // 'metric' | 'aviation'
    nightMode: 'auto', // 'auto' | 'day' | 'night'
    nightStart: '22:30',
    nightEnd: '06:30',
    showSeconds: false,
    autoStandby: false,
    autoStandbyStart: '00:30',
    autoStandbyEnd: '06:30',
    demoMode: false,
    demoView: 'active', // 'active' | 'quiet' | 'cycle'
    corsProxy: '',
    airplanesApiKey: ''
  };

  const VALID_UNITS = new Set(['metric', 'aviation']);
  const VALID_NIGHT_MODES = new Set(['auto', 'day', 'night']);
  const VALID_DEMO_VIEWS = new Set(['active', 'quiet', 'cycle']);

  const COMPASS_LABELS = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
  const COMPASS_ARROWS = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];

  const SILHOUETTE_PATHS = {
    jet: 'M 52 96 L 72 60 L 89 60 L 83 89 L 138 89 L 166 86 L 234 86 C 254 86 268 92 272 98 C 266 103 252 105 234 105 L 176 105 L 138 124 L 116 124 L 132 105 L 82 105 L 64 114 L 54 114 L 62 103 Z',
    widebody: 'M 42 96 L 64 56 L 84 56 L 77 86 L 142 86 L 178 82 L 246 82 C 266 82 280 90 284 97 C 278 104 264 106 244 106 L 182 106 L 140 128 L 116 128 L 134 106 L 74 106 L 56 116 L 46 116 L 54 104 Z',
    regional: 'M 64 98 L 80 68 L 95 68 L 90 91 L 146 91 L 172 89 L 228 89 C 244 89 256 94 260 99 C 255 103 244 105 228 105 L 154 105 L 128 118 L 112 118 L 126 105 L 88 105 L 74 112 L 66 112 L 73 103 Z',
    heli: 'M 56 64 L 240 64 L 240 68 L 152 68 L 152 80 L 184 80 C 206 80 222 90 224 102 C 222 110 208 115 186 115 L 134 115 L 72 100 L 58 84 L 64 84 L 78 95 L 132 95 L 144 80 L 144 68 L 56 68 Z M 112 124 L 204 124 L 204 128 L 112 128 Z'
  };

  // Number & Date Formatters (German locale)
  const fmtInt = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 0 });
  const fmtDec1 = new Intl.NumberFormat('de-AT', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const fmtDateLong = new Intl.DateTimeFormat('de-AT', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
  const fmtTimeHM = new Intl.DateTimeFormat('de-AT', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });

  // --------------------------------------------------------------------------
  // TTL Cache (In-Memory Map + localStorage, 30 min)
  // --------------------------------------------------------------------------
  class TtlCache {
    constructor(storageKey, defaultTtlMs) {
      this.storageKey = storageKey;
      this.defaultTtlMs = defaultTtlMs;
      this.memory = new Map();
      this.persistTimerId = null;
      this.dirty = false;
      this.load();
    }

    load() {
      try {
        const raw = localStorage.getItem(this.storageKey);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        const now = Date.now();
        if (parsed && typeof parsed === 'object') {
          for (const [key, entry] of Object.entries(parsed)) {
            if (entry && typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
              this.memory.set(key, entry);
            }
          }
        }
      } catch (_err) {
        // Ignore corrupt storage
      }
    }

    persist() {
      try {
        const obj = Object.fromEntries(this.memory);
        localStorage.setItem(this.storageKey, JSON.stringify(obj));
        this.dirty = false;
      } catch (_err) {
        // Ignore storage quota / private mode restrictions
      }
    }

    schedulePersist() {
      this.dirty = true;
      if (this.persistTimerId !== null) return;
      this.persistTimerId = setTimeout(() => {
        this.persistTimerId = null;
        if (this.dirty) {
          this.persist();
        }
      }, CACHE_PERSIST_DEBOUNCE_MS);
    }

    flushPersist() {
      if (this.persistTimerId !== null) {
        clearTimeout(this.persistTimerId);
        this.persistTimerId = null;
      }
      if (this.dirty) {
        this.persist();
      }
    }

    get(key) {
      const entry = this.memory.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        this.memory.delete(key);
        this.schedulePersist();
        return null;
      }
      return entry.value;
    }

    set(key, value, ttlMs = this.defaultTtlMs) {
      const now = Date.now();
      for (const [k, v] of this.memory.entries()) {
        if (v.expiresAt <= now) this.memory.delete(k);
      }
      while (this.memory.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = this.memory.keys().next().value;
        if (oldestKey === undefined) break;
        this.memory.delete(oldestKey);
      }
      this.memory.delete(key);
      this.memory.set(key, { value, expiresAt: now + ttlMs });
      this.schedulePersist();
    }

    clear() {
      if (this.persistTimerId !== null) {
        clearTimeout(this.persistTimerId);
        this.persistTimerId = null;
      }
      this.dirty = false;
      this.memory.clear();
      try {
        localStorage.removeItem(this.storageKey);
      } catch (_err) {
        // Ignore
      }
    }
  }

  const cache = new TtlCache(CACHE_KEY, CACHE_TTL_MS);
  const enrichErrorBackoff = new Map();
  const failedThumbUrls = new Set();
  const inFlightMeta = new Map();
  const inFlightPhoto = new Map();

  // --------------------------------------------------------------------------
  // App State
  // --------------------------------------------------------------------------
  let settings = loadSettings();
  let lastFlight = loadLastFlight();
  let activeFlights = [];
  let selectedHex = null;
  let lastViewMode = null; // 'active' | 'quiet'
  let lastRenderedHex = null;
  let apiErrorNote = '';
  let lastSuccessTimestamp = 0;

  let pollTimerId = null;
  let pollGeneration = 0;
  let consecutivePollErrors = 0;
  let rotationTimerId = null;
  let clockTimerId = null;
  let themeTimerId = null;
  let demoCycleStep = 0; // 0 = flight 1, 1 = flight 2, 2 = quiet sky
  let demoCycleTimerId = null;
  let wakeLockSentinel = null;
  let isNightActive = false;
  let isStandby = false;
  let suppressAutoStandbyForWindow = false;
  let standbyTapTimestamps = [];
  let standbyTapResetTimerId = null;
  let powerHoldTimerId = null;
  let powerHoldStart = { x: 0, y: 0 };
  let suppressNextPowerClick = false;
  let radarAbortController = null;
  let enrichAbortController = null;
  let swRegistration = null;
  let lastSwUpdateCheck = 0;

  // --------------------------------------------------------------------------
  // DOM References
  // --------------------------------------------------------------------------
  const dom = {
    colorSchemeMeta: document.querySelector('meta[name="color-scheme"]'),
    themeColorMeta: document.querySelector('meta[name="theme-color"]'),
    stage: document.getElementById('app-stage'),
    viewActive: document.getElementById('view-active'),
    viewQuiet: document.getElementById('view-quiet'),

    // Triggers, Standby & Dialogs
    secretTapZone: document.getElementById('secret-tap-zone'),
    cornerControls: document.getElementById('corner-controls'),
    powerTriggerBtn: document.getElementById('power-trigger-btn'),
    setupTriggerBtn: document.getElementById('setup-trigger-btn'),
    standbyOverlay: document.getElementById('standby-overlay'),
    standbyWakeBtn: document.getElementById('standby-wake-btn'),
    standbyStatusLabel: document.getElementById('standby-status-label'),
    powerDialog: document.getElementById('power-dialog'),
    powerForm: document.getElementById('power-form'),
    setupDialog: document.getElementById('setup-dialog'),
    setupForm: document.getElementById('setup-form'),
    closeSetupBtn: document.getElementById('close-setup-btn'),
    useGpsBtn: document.getElementById('use-gps-btn'),
    presetViennaBtn: document.getElementById('preset-vienna-btn'),
    clearCacheBtn: document.getElementById('clear-cache-btn'),
    gpsStatusMsg: document.getElementById('gps-status-msg'),

    // Form Inputs
    optLocationName: document.getElementById('opt-location-name'),
    optLat: document.getElementById('opt-lat'),
    optLon: document.getElementById('opt-lon'),
    optRadiusKm: document.getElementById('opt-radius-km'),
    radiusNmHint: document.getElementById('radius-nm-hint'),
    optHideCruise: document.getElementById('opt-hide-cruise'),
    optNightStart: document.getElementById('opt-night-start'),
    optNightEnd: document.getElementById('opt-night-end'),
    optShowSeconds: document.getElementById('opt-show-seconds'),
    optAutoStandby: document.getElementById('opt-auto-standby'),
    autoStandbyTimeGroup: document.getElementById('auto-standby-time-group'),
    optAutoStandbyStart: document.getElementById('opt-auto-standby-start'),
    optAutoStandbyEnd: document.getElementById('opt-auto-standby-end'),
    optDemoMode: document.getElementById('opt-demo-mode'),
    demoStateGroup: document.getElementById('demo-state-group'),
    optCorsProxy: document.getElementById('opt-cors-proxy'),
    optApiKey: document.getElementById('opt-api-key'),

    // Zustand A Elements
    liveDot: document.getElementById('live-dot'),
    liveSourceTag: document.getElementById('live-source-tag'),
    staleAgeBadge: document.getElementById('stale-age-badge'),
    phaseBadge: document.getElementById('phase-badge'),
    phaseLabelDe: document.getElementById('phase-label-de'),
    statusBadges: document.getElementById('status-badges'),
    airspaceLabelActive: document.getElementById('airspace-label-active'),
    routeKnownBlock: document.getElementById('route-known-block'),
    routeUnknownBlock: document.getElementById('route-unknown-block'),
    originIata: document.getElementById('origin-iata'),
    originCity: document.getElementById('origin-city'),
    destIata: document.getElementById('dest-iata'),
    destCity: document.getElementById('dest-city'),
    routeArrowLabel: document.getElementById('route-arrow-label'),
    pathArcFlown: document.getElementById('path-arc-flown'),
    pathArcRemain: document.getElementById('path-arc-remain'),
    pathPlaneMarker: document.getElementById('path-plane-marker'),
    unknownHeadline: document.getElementById('unknown-headline'),
    unknownSub: document.getElementById('unknown-sub'),

    aircraftPhoto: document.getElementById('aircraft-photo'),
    aircraftFallback: document.getElementById('aircraft-fallback'),
    silhouettePath: document.getElementById('silhouette-path'),
    fallbackTypeTag: document.getElementById('fallback-type-tag'),
    photoCredit: document.getElementById('photo-credit'),
    photoCreditLink: document.getElementById('photo-credit-link'),

    telFlight: document.getElementById('tel-flight'),
    telAirline: document.getElementById('tel-airline'),
    telCategory: document.getElementById('tel-category'),
    telType: document.getElementById('tel-type'),
    telReg: document.getElementById('tel-reg'),
    telAltLabel: document.getElementById('tel-alt-label'),
    telAlt: document.getElementById('tel-alt'),
    telTargetAlt: document.getElementById('tel-target-alt'),
    telSpeed: document.getElementById('tel-speed'),
    telTrack: document.getElementById('tel-track'),
    telDist: document.getElementById('tel-dist'),
    telBearing: document.getElementById('tel-bearing'),
    telSquawkCell: document.getElementById('tel-squawk-cell'),
    telSquawk: document.getElementById('tel-squawk'),
    telHex: document.getElementById('tel-hex'),

    activeFooter: document.getElementById('active-footer'),
    rotationPills: document.getElementById('rotation-pills'),
    singleFlightMeta: document.getElementById('single-flight-meta'),
    demoToQuietBtn: document.getElementById('demo-to-quiet-btn'),
    radarStatusText: document.getElementById('radar-status-text'),
    wakeBadge: document.getElementById('wake-badge'),
    rotationProgress: document.getElementById('rotation-progress'),

    // Zustand B Elements
    airspaceLabelQuiet: document.getElementById('airspace-label-quiet'),
    quietFilterNote: document.getElementById('quiet-filter-note'),
    quietConnectionNote: document.getElementById('quiet-connection-note'),
    wakeBadgeQuiet: document.getElementById('wake-badge-quiet'),
    demoToActiveBtn: document.getElementById('demo-to-active-btn'),
    clockHm: document.getElementById('clock-hm'),
    clockSec: document.getElementById('clock-sec'),
    quietClock: document.getElementById('quiet-clock'),
    quietDate: document.getElementById('quiet-date'),
    lastFlightContent: document.getElementById('last-flight-content'),
    lastFlightEmpty: document.getElementById('last-flight-empty'),
    lastThumbImg: document.getElementById('last-thumb-img'),
    lastThumbSvg: document.getElementById('last-thumb-svg'),
    lastFlightNum: document.getElementById('last-flight-num'),
    lastFlightType: document.getElementById('last-flight-type'),
    lastFlightRoute: document.getElementById('last-flight-route'),
    lastFlightTime: document.getElementById('last-flight-time')
  };

  // --------------------------------------------------------------------------
  // Persistence Helpers
  // --------------------------------------------------------------------------
  function parseTimeSetting(raw, fallback) {
    if (typeof raw !== 'string') return fallback;
    const trimmed = raw.trim();
    const m = trimmed.match(/^(\d{2}):(\d{2})$/);
    if (!m) return fallback;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
      return fallback;
    }
    return trimmed;
  }

  function parseClampedSetting(raw, min, max, fallback) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
      return fallback;
    }
    return clampNumber(Number(raw), min, max, fallback);
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return structuredClone(DEFAULT_SETTINGS);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return structuredClone(DEFAULT_SETTINGS);
      }
      const locationName = typeof parsed.locationName === 'string' && parsed.locationName.trim()
        ? parsed.locationName.trim().slice(0, 28)
        : DEFAULT_SETTINGS.locationName;
      return {
        locationName,
        lat: parseClampedSetting(parsed.lat, -90, 90, DEFAULT_SETTINGS.lat),
        lon: parseClampedSetting(parsed.lon, -180, 180, DEFAULT_SETTINGS.lon),
        radiusKm: parseClampedSetting(parsed.radiusKm, 1, 200, DEFAULT_SETTINGS.radiusKm),
        hideCruise: typeof parsed.hideCruise === 'boolean' ? parsed.hideCruise : DEFAULT_SETTINGS.hideCruise,
        units: VALID_UNITS.has(parsed.units) ? parsed.units : DEFAULT_SETTINGS.units,
        nightMode: VALID_NIGHT_MODES.has(parsed.nightMode) ? parsed.nightMode : DEFAULT_SETTINGS.nightMode,
        nightStart: parseTimeSetting(parsed.nightStart, DEFAULT_SETTINGS.nightStart),
        nightEnd: parseTimeSetting(parsed.nightEnd, DEFAULT_SETTINGS.nightEnd),
        showSeconds: typeof parsed.showSeconds === 'boolean' ? parsed.showSeconds : DEFAULT_SETTINGS.showSeconds,
        autoStandby: typeof parsed.autoStandby === 'boolean' ? parsed.autoStandby : DEFAULT_SETTINGS.autoStandby,
        autoStandbyStart: parseTimeSetting(parsed.autoStandbyStart, DEFAULT_SETTINGS.autoStandbyStart),
        autoStandbyEnd: parseTimeSetting(parsed.autoStandbyEnd, DEFAULT_SETTINGS.autoStandbyEnd),
        demoMode: typeof parsed.demoMode === 'boolean' ? parsed.demoMode : DEFAULT_SETTINGS.demoMode,
        demoView: VALID_DEMO_VIEWS.has(parsed.demoView) ? parsed.demoView : DEFAULT_SETTINGS.demoView,
        corsProxy: typeof parsed.corsProxy === 'string' ? normalizeHttpBaseUrl(parsed.corsProxy) : '',
        airplanesApiKey: typeof parsed.airplanesApiKey === 'string' ? parsed.airplanesApiKey.trim() : ''
      };
    } catch (_err) {
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  function saveSettings(next) {
    settings = next;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (_err) {
      // Ignore
    }
  }

  function loadLastFlight() {
    try {
      const raw = localStorage.getItem(LAST_FLIGHT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.hex !== 'string') {
        return null;
      }
      if (parsed.isDemo && !settings.demoMode) {
        return null;
      }
      return {
        ...parsed,
        thumbSrc: sanitizeHttpsUrl(parsed.thumbSrc) || null
      };
    } catch (_err) {
      return null;
    }
  }

  function saveLastFlight(entry) {
    lastFlight = entry;
    try {
      localStorage.setItem(LAST_FLIGHT_KEY, JSON.stringify(entry));
    } catch (_err) {
      // Ignore
    }
  }

  function clampNumber(val, min, max, fallback) {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, val));
  }

  // --------------------------------------------------------------------------
  // Theme & Night Mode Window
  // --------------------------------------------------------------------------
  function isTimeInNightWindow(now, startStr, endStr) {
    const toMins = (str) => {
      if (typeof str !== 'string') return NaN;
      const parts = str.split(':');
      if (parts.length !== 2) return NaN;
      const h = Number(parts[0]);
      const m = Number(parts[1]);
      if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return NaN;
      return h * 60 + m;
    };
    const start = toMins(startStr);
    const end = toMins(endStr);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
    const current = now.getHours() * 60 + now.getMinutes();
    if (start < end) {
      return current >= start && current < end;
    }
    return current >= start || current < end;
  }

  function updateTheme(now = new Date()) {
    let nextNight = false;
    if (settings.nightMode === 'night') {
      nextNight = true;
    } else if (settings.nightMode === 'auto') {
      nextNight = isTimeInNightWindow(now, settings.nightStart, settings.nightEnd);
    }

    const nextTheme = nextNight ? 'night' : 'day';
    if (nextNight !== isNightActive || document.documentElement.dataset.theme !== nextTheme) {
      isNightActive = nextNight;
      document.documentElement.dataset.theme = nextTheme;
      const nextColorScheme = nextNight ? 'dark' : 'light';
      if (dom.colorSchemeMeta && dom.colorSchemeMeta.content !== nextColorScheme) {
        dom.colorSchemeMeta.content = nextColorScheme;
      }
    }
    const nextThemeColor = isStandby ? '#000000' : (nextNight ? '#0B0B0B' : '#F4F2EE');
    if (dom.themeColorMeta && dom.themeColorMeta.content !== nextThemeColor) {
      dom.themeColorMeta.content = nextThemeColor;
    }
  }

  // --------------------------------------------------------------------------
  // Geodesy & Aviation Calculations
  // --------------------------------------------------------------------------
  function haversineDistanceKm(lat1, lon1, lat2, lon2) {
    const R = 6371.0;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  function initialBearingDeg(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const toDeg = (rad) => (rad * 180) / Math.PI;
    const phi1 = toRad(lat1);
    const phi2 = toRad(lat2);
    const dLambda = toRad(lon2 - lon1);
    const y = Math.sin(dLambda) * Math.cos(phi2);
    const x =
      Math.cos(phi1) * Math.sin(phi2) -
      Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }

  function compassFromBearing(deg) {
    const norm = ((deg % 360) + 360) % 360;
    const idx = Math.round(norm / 45) % 8;
    return {
      label: COMPASS_LABELS[idx],
      arrow: COMPASS_ARROWS[idx],
      deg: Math.round(norm)
    };
  }

  function classifyPhase(altFt, vRateFpm) {
    const v = Number.isFinite(vRateFpm) ? vRateFpm : 0;
    if (altFt == null) {
      if (v >= 250) return 'CLIMB';
      if (v <= -250) return 'APPROACH';
      return 'CRUISE';
    }
    if (altFt < 20000) {
      if (v >= 250) return 'CLIMB';
      if (v <= -250) return 'APPROACH';
      if (altFt < 7000) return 'APPROACH';
      return 'CRUISE';
    }
    if (v >= 500) return 'CLIMB';
    if (v <= -500) return 'APPROACH';
    return 'CRUISE';
  }

  function getPhaseMeta(phase) {
    switch (phase) {
      case 'CLIMB':
        return { badge: 'CLIMB', de: 'STEIGFLUG', t: 0.22, angle: -10 };
      case 'APPROACH':
        return { badge: 'APPROACH', de: 'ANFLUG', t: 0.78, angle: 10 };
      default:
        return { badge: 'CRUISE', de: 'REISEFLUG', t: 0.50, angle: 0 };
    }
  }

  function formatFlightCode(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return '';
    const m = clean.match(/^([A-Z]{2}|[A-Z]\d|\d[A-Z])(\d+[A-Z]?)$/);
    return m ? `${m[1]} ${m[2]}` : clean;
  }

  const CATEGORY_LABELS = {
    A1: 'LIGHT',
    A2: 'SMALL',
    A3: 'LARGE',
    A4: 'VORTEX',
    A5: 'HEAVY',
    A6: 'FAST JET',
    A7: 'HELI',
    B1: 'GLIDER',
    B2: 'BALLOON',
    B4: 'SKYDIVER',
    B6: 'DRONE'
  };

  const MANUFACTURER_PREFIX_RE = /^(?:airbus\s+helicopters|de\s+havilland\s+canada|mcdonnell\s+douglas|lockheed\s+martin|mhi\s+rj|airbus|boeing|embraer|bombardier|lockheed|gulfstream|dassault|pilatus|cessna|beechcraft|piper|diamond|cirrus|sikorsky|eurocopter|leonardo|agustawestland|bell|robinson|saab|fokker|antonov|ilyushin|comac|sukhoi|mitsubishi)\s+/i;

  function silhouetteKindForType(typeCode, category) {
    const t = String(typeCode || '').toUpperCase();
    if (category === 'A7' || /^(EC|H1|B06|B4|AS3|R22|R44|R66|S76|AW1)/.test(t)) return 'heli';
    if (/^(B74|B77|B78|A33|A34|A35|A38|MD11|IL96)/.test(t)) return 'widebody';
    if (/^(DH8|AT4|AT7|E17|E19|E75|CRJ|SF3|D328|PC12)/.test(t)) return 'regional';
    return 'jet';
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function formatCompactModel(typeDesc, icaoType, manufacturer = '') {
    const rawIcao = String(icaoType || '').trim();
    const rawDesc = String(typeDesc || '').trim().replace(/\s+/g, ' ');
    if (!rawDesc) return rawIcao;

    let cleaned = rawDesc;
    const rawMfr = String(manufacturer || '').trim();
    if (rawMfr && rawMfr.toUpperCase() !== 'ATR') {
      const mfrRe = new RegExp(`^${escapeRegExp(rawMfr)}\\s+`, 'i');
      cleaned = cleaned.replace(mfrRe, '');
    }
    cleaned = cleaned.replace(MANUFACTURER_PREFIX_RE, '').trim();

    if (cleaned.length >= 2 && cleaned.length <= 12 && /\d/.test(cleaned)) {
      return cleaned;
    }
    const tokenMatch = cleaned.match(/^([A-Z0-9]+(?:-[A-Z0-9]+)+)\b/i);
    if (tokenMatch && tokenMatch[1].length <= 12 && /\d/.test(tokenMatch[1])) {
      return tokenMatch[1];
    }
    return rawIcao || rawDesc;
  }

  function getEmergencyInfo(emergencyRaw, squawkRaw) {
    const emg = String(emergencyRaw || '').trim().toLowerCase();
    const sq = String(squawkRaw || '').trim();

    if (sq === '7700' || emg === 'general') {
      return { label: sq === '7700' ? '7700 NOTFALL' : 'NOTFALL', shortLabel: 'NOTFALL' };
    }
    if (sq === '7600' || emg === 'nordo') {
      return { label: sq === '7600' ? '7600 FUNKAUSFALL' : 'FUNKAUSFALL', shortLabel: 'FUNKAUSFALL' };
    }
    if (sq === '7500' || emg === 'unlawful') {
      return { label: sq === '7500' ? '7500 ALARM' : 'ALARM', shortLabel: 'ALARM' };
    }
    if (emg === 'lifeguard') {
      return { label: 'RETTUNGSFLUG', shortLabel: 'MEDEVAC' };
    }
    if (emg === 'minfuel') {
      return { label: 'MINFUEL', shortLabel: 'MINFUEL' };
    }
    if (emg === 'downed') {
      return { label: 'NOTLAGE', shortLabel: 'NOTLAGE' };
    }
    return null;
  }

  function getStatusBadges(flight) {
    const badges = [];
    const emg = getEmergencyInfo(flight.emergency, flight.squawk);
    if (emg) {
      badges.push({ text: emg.label, kind: 'emg' });
    }
    const flags = Number.isInteger(flight.dbFlags) ? flight.dbFlags : 0;
    if (flags & 1) badges.push({ text: 'MIL', kind: 'mil' });
    if (flags & 2) badges.push({ text: 'INT', kind: 'int' });
    if (flags & 4) badges.push({ text: 'PIA', kind: 'privacy' });
    if (flags & 8) badges.push({ text: 'LADD', kind: 'privacy' });
    return badges;
  }

  function computeRouteProgress(flight) {
    const origin = flight.meta?.origin;
    const dest = flight.meta?.destination;
    if (
      !Number.isFinite(origin?.lat) ||
      !Number.isFinite(origin?.lon) ||
      !Number.isFinite(dest?.lat) ||
      !Number.isFinite(dest?.lon) ||
      !Number.isFinite(flight.lat) ||
      !Number.isFinite(flight.lon)
    ) {
      return null;
    }

    const totalKm = haversineDistanceKm(origin.lat, origin.lon, dest.lat, dest.lon);
    if (!Number.isFinite(totalKm) || totalKm <= 5) {
      return null;
    }

    const fromOriginKm = haversineDistanceKm(origin.lat, origin.lon, flight.lat, flight.lon);
    const toDestKm = haversineDistanceKm(flight.lat, flight.lon, dest.lat, dest.lon);
    const denom = fromOriginKm + toDestKm;
    if (!Number.isFinite(denom) || denom <= 0.1) {
      return null;
    }

    const ratio = clampNumber(fromOriginKm / denom, 0.04, 0.96, 0.5);
    const markerT = clampNumber(ratio, 0.06, 0.94, 0.5);
    const flownKm = Math.min(totalKm, Math.max(0, totalKm * ratio));
    const remainKm = Math.max(0, totalKm - flownKm);

    let etaTime = '';
    if (Number.isFinite(flight.gsKt) && flight.gsKt >= 60 && remainKm > 5) {
      const remMs = (remainKm / (flight.gsKt * 1.852)) * 3600000;
      etaTime = fmtTimeHM.format(new Date(Date.now() + remMs));
    }

    return { totalKm, flownKm, remainKm, markerT, etaTime };
  }

  function splitQuadraticArc(t) {
    const p0 = { x: 14, y: 50 };
    const p1 = { x: 210, y: 6 };
    const p2 = { x: 406, y: 50 };
    const q0 = { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t };
    const q1 = { x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t };
    const r = { x: q0.x + (q1.x - q0.x) * t, y: q0.y + (q1.y - q0.y) * t };
    const dx = q1.x - q0.x;
    const dy = q1.y - q0.y;
    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    return {
      flownD: `M ${p0.x} ${p0.y} Q ${q0.x.toFixed(1)} ${q0.y.toFixed(1)} ${r.x.toFixed(1)} ${r.y.toFixed(1)}`,
      remainD: `M ${r.x.toFixed(1)} ${r.y.toFixed(1)} Q ${q1.x.toFixed(1)} ${q1.y.toFixed(1)} ${p2.x} ${p2.y}`,
      x: r.x,
      y: r.y,
      angleDeg
    };
  }

  function resolveDisplayPhoto(flight) {
    const psSrc = sanitizeHttpsUrl(flight.photo?.src);
    if (psSrc && !failedThumbUrls.has(psSrc)) {
      const creditText = flight.photo.photographer
        ? `© ${flight.photo.photographer} · Planespotters`
        : '';
      return {
        src: psSrc,
        creditText,
        link: sanitizeHttpsUrl(flight.photo.link) || 'https://www.planespotters.net/'
      };
    }

    const fbSrc = sanitizeHttpsUrl(flight.meta?.photoUrl);
    if (fbSrc && !failedThumbUrls.has(fbSrc)) {
      let hostLabel = 'adsbdb';
      try {
        hostLabel = new URL(fbSrc).hostname.replace(/^www\./i, '') || 'adsbdb';
      } catch (_err) {
        // Keep default label
      }
      return {
        src: fbSrc,
        creditText: `© ${hostLabel} · adsbdb`,
        link: fbSrc
      };
    }

    return null;
  }

  // --------------------------------------------------------------------------
  // External APIs (adsb, adsbdb, planespotters)
  // --------------------------------------------------------------------------
  function normalizeHttpBaseUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    // Strip legacy ?url= / /?url= suffixes from older open-proxy configs
    const cleaned = trimmed.replace(/\/?\?url=.*$/i, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      if (parsed.username || parsed.password) {
        return '';
      }
      const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
      return `${parsed.origin}${pathname}`;
    } catch (_err) {
      return '';
    }
  }

  function resolveAdsbProxyBaseUrl() {
    try {
      const params = new URLSearchParams(window.location?.search || '');
      const queryProxy = normalizeHttpBaseUrl(params.get('proxy'));
      if (queryProxy) return queryProxy;
    } catch (_err) {
      // Ignore malformed location search
    }

    const settingsProxy = normalizeHttpBaseUrl(settings.corsProxy);
    if (settingsProxy) return settingsProxy;

    const runtimeProxy = normalizeHttpBaseUrl(window.__LUFTRAUM_CONFIG__?.adsbProxyUrl);
    if (runtimeProxy) return runtimeProxy;

    const host = window.location?.hostname || '';
    const proto = window.location?.protocol || '';
    if (host === 'localhost' || host === '127.0.0.1' || proto === 'file:') {
      return 'http://127.0.0.1:8787';
    }

    return normalizeHttpBaseUrl(DEFAULT_PROD_PROXY_URL);
  }

  function buildAdsbLolUrl(adsbPath) {
    const cleanPath = adsbPath.startsWith('/') ? adsbPath : `/${adsbPath}`;
    const proxyBase = resolveAdsbProxyBaseUrl();
    if (proxyBase) {
      return `${proxyBase}${cleanPath}`;
    }
    return `https://api.adsb.lol${cleanPath}`;
  }

  function createCombinedSignal(timeoutMs, externalSignal = null) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!externalSignal) return timeoutSignal;
    if (typeof AbortSignal.any === 'function') {
      return AbortSignal.any([timeoutSignal, externalSignal]);
    }
    const controller = new AbortController();
    const abortFrom = (src) => {
      if (!controller.signal.aborted) {
        controller.abort(src.reason);
      }
    };
    if (externalSignal.aborted) {
      abortFrom(externalSignal);
    } else {
      externalSignal.addEventListener('abort', () => abortFrom(externalSignal), { once: true });
      timeoutSignal.addEventListener('abort', () => abortFrom(timeoutSignal), { once: true });
    }
    return controller.signal;
  }

  function sanitizeHttpsUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        return '';
      }
      return parsed.href;
    } catch (_err) {
      return '';
    }
  }

  function parseRetryAfterMs(headerVal) {
    if (!headerVal) return null;
    const trimmed = String(headerVal).trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const sec = Number(trimmed);
      if (Number.isFinite(sec) && sec >= 0) {
        return Math.min(RETRY_AFTER_MAX_MS, Math.max(POLL_INTERVAL_MS, sec * 1000));
      }
    }
    const ts = Date.parse(trimmed);
    if (Number.isFinite(ts)) {
      const delta = ts - Date.now();
      if (delta > 0) {
        return Math.min(RETRY_AFTER_MAX_MS, Math.max(POLL_INTERVAL_MS, delta));
      }
    }
    return null;
  }

  function computeRetryDelayMs(errorCount, retryAfterMs = null, withJitter = true) {
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return Math.min(RETRY_AFTER_MAX_MS, Math.max(POLL_INTERVAL_MS, Math.round(retryAfterMs)));
    }
    const exp = Math.min(POLL_BACKOFF_MAX_MS, POLL_INTERVAL_MS * (2 ** Math.max(0, errorCount - 1)));
    if (!withJitter || errorCount <= 1) {
      return exp;
    }
    return Math.min(POLL_BACKOFF_MAX_MS, Math.round(exp * (0.9 + Math.random() * 0.2)));
  }

  function setEnrichBackoff(cacheKey, retryAfterMs = null) {
    const ttl = Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(RETRY_AFTER_MAX_MS, Math.max(ENRICH_ERROR_TTL_MS, retryAfterMs))
      : ENRICH_ERROR_TTL_MS;
    const now = Date.now();
    if (enrichErrorBackoff.size >= MAX_CACHE_ENTRIES) {
      for (const [k, exp] of enrichErrorBackoff.entries()) {
        if (exp <= now) enrichErrorBackoff.delete(k);
      }
      if (enrichErrorBackoff.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = enrichErrorBackoff.keys().next().value;
        if (oldestKey !== undefined) enrichErrorBackoff.delete(oldestKey);
      }
    }
    enrichErrorBackoff.set(cacheKey, now + ttl);
  }

  function isEnrichBackedOff(cacheKey) {
    const exp = enrichErrorBackoff.get(cacheKey);
    if (!exp) return false;
    if (exp <= Date.now()) {
      enrichErrorBackoff.delete(cacheKey);
      return false;
    }
    return true;
  }

  function recordFailedThumbUrl(url) {
    if (!url) return;
    if (failedThumbUrls.size >= MAX_FAILED_THUMB_URLS) {
      const oldest = failedThumbUrls.values().next().value;
      if (oldest !== undefined) failedThumbUrls.delete(oldest);
    }
    failedThumbUrls.add(url);
  }

  function isAbortError(err) {
    return err?.name === 'AbortError';
  }

  async function fetchJsonWithTimeout(url, timeoutMs = REQUEST_TIMEOUT_MS, extraHeaders = null, externalSignal = null) {
    const headers = extraHeaders ? { Accept: 'application/json', ...extraHeaders } : { Accept: 'application/json' };
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: createCombinedSignal(timeoutMs, externalSignal)
    });
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}`);
      err.status = response.status;
      if (response.status === 429 || response.status === 503) {
        err.retryAfterMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
      }
      throw err;
    }
    return await response.json();
  }

  async function fetchLivePoint(externalSignal = null) {
    const lat = settings.lat.toFixed(4);
    const lon = settings.lon.toFixed(4);
    const radiusNm = Math.min(250, Math.max(1, Math.ceil(settings.radiusKm / 1.852)));

    const adsbUrl = buildAdsbLolUrl(`/v2/point/${lat}/${lon}/${radiusNm}`);

    try {
      const data = await fetchJsonWithTimeout(adsbUrl, REQUEST_TIMEOUT_MS, null, externalSignal);
      apiErrorNote = '';
      consecutivePollErrors = 0;
      lastSuccessTimestamp = Date.now();
      return { source: 'adsb.lol', ac: Array.isArray(data?.ac) ? data.ac : [] };
    } catch (primaryErr) {
      if (isAbortError(primaryErr) || externalSignal?.aborted) {
        throw primaryErr;
      }
      const apiKey = String(settings.airplanesApiKey || '').trim();
      if (apiKey) {
        try {
          const fallbackUrl = `https://api.airplanes.live/v2/point/${lat}/${lon}/${radiusNm}`;
          const data = await fetchJsonWithTimeout(fallbackUrl, REQUEST_TIMEOUT_MS, { 'X-API-Key': apiKey }, externalSignal);
          apiErrorNote = '';
          consecutivePollErrors = 0;
          lastSuccessTimestamp = Date.now();
          return { source: 'airplanes.live', ac: Array.isArray(data?.ac) ? data.ac : [] };
        } catch (_fallbackErr) {
          // Preserve primaryErr status classification
        }
      }

      consecutivePollErrors += 1;
      const retryDelayMs = computeRetryDelayMs(consecutivePollErrors, primaryErr?.retryAfterMs, false);
      const retrySec = Math.round(retryDelayMs / 1000);
      apiErrorNote = primaryErr?.status === 403
        ? `Worker-Proxy: Origin blockiert (403) · Retry ${retrySec}s`
        : `Proxy/API-Verbindung gestört · Retry in ${retrySec}s`;
      throw primaryErr;
    }
  }

  function normalizeAdsbdbPayload(json) {
    const resp = json?.response;
    if (!resp || typeof resp !== 'object') return null;

    const ac = resp.aircraft && typeof resp.aircraft === 'object' ? resp.aircraft : null;
    const fr = resp.flightroute && typeof resp.flightroute === 'object' ? resp.flightroute : null;

    const origin = fr?.origin
      ? {
          iata: fr.origin.iata_code || fr.origin.icao_code || '',
          icao: fr.origin.icao_code || '',
          city: fr.origin.municipality || fr.origin.city || fr.origin.name || '',
          lat: Number.isFinite(fr.origin.latitude) ? fr.origin.latitude : null,
          lon: Number.isFinite(fr.origin.longitude) ? fr.origin.longitude : null
        }
      : null;

    const destination = fr?.destination
      ? {
          iata: fr.destination.iata_code || fr.destination.icao_code || '',
          icao: fr.destination.icao_code || '',
          city: fr.destination.municipality || fr.destination.city || fr.destination.name || '',
          lat: Number.isFinite(fr.destination.latitude) ? fr.destination.latitude : null,
          lon: Number.isFinite(fr.destination.longitude) ? fr.destination.longitude : null
        }
      : null;

    const midpoint = fr?.midpoint
      ? {
          iata: fr.midpoint.iata_code || fr.midpoint.icao_code || ''
        }
      : null;

    return {
      found: Boolean(ac || fr),
      typeName: ac?.type || '',
      icaoType: ac?.icao_type || '',
      manufacturer: ac?.manufacturer || '',
      registration: ac?.registration || '',
      owner: ac?.registered_owner || '',
      photoUrl: sanitizeHttpsUrl(ac?.url_photo || ac?.url_photo_thumbnail) || '',
      callsignIata: fr?.callsign_iata || '',
      callsignIcao: fr?.callsign_icao || fr?.callsign || '',
      airlineName: fr?.airline?.name || '',
      origin: origin && origin.iata ? origin : null,
      destination: destination && destination.iata ? destination : null,
      midpoint: midpoint && midpoint.iata ? midpoint : null
    };
  }

  async function fetchAircraftMetadata(hex, callsign, externalSignal = null) {
    const cleanHex = String(hex || '').trim().toLowerCase();
    const cleanCall = String(callsign || '').trim().toUpperCase();
    if (!cleanHex) return null;

    const cacheKey = `meta:${cleanHex}:${cleanCall}`;
    const cached = cache.get(cacheKey);
    if (cached !== null) return cached;
    if (isEnrichBackedOff(cacheKey)) return null;

    if (inFlightMeta.has(cacheKey)) {
      return inFlightMeta.get(cacheKey);
    }

    const promise = (async () => {
      const qs = cleanCall ? `?callsign=${encodeURIComponent(cleanCall)}` : '';
      const url = `https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(cleanHex)}${qs}`;

      try {
        const json = await fetchJsonWithTimeout(url, 6500, null, externalSignal);
        const normalized = normalizeAdsbdbPayload(json) || { found: false };
        // If callsign route wasn't returned on aircraft endpoint, query callsign endpoint directly
        if (cleanCall && !normalized.origin && !normalized.destination) {
          try {
            const routeJson = await fetchJsonWithTimeout(
              `https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cleanCall)}`,
              5500,
              null,
              externalSignal
            );
            const routeNorm = normalizeAdsbdbPayload(routeJson);
            if (routeNorm) {
              normalized.callsignIata = normalized.callsignIata || routeNorm.callsignIata;
              normalized.airlineName = normalized.airlineName || routeNorm.airlineName;
              normalized.origin = routeNorm.origin;
              normalized.destination = routeNorm.destination;
              normalized.midpoint = routeNorm.midpoint;
              normalized.found = normalized.found || routeNorm.found;
            }
          } catch (_routeErr) {
            // Route fallback optional
          }
        }
        enrichErrorBackoff.delete(cacheKey);
        cache.set(cacheKey, normalized);
        return normalized;
      } catch (err) {
        if (err && err.status === 404) {
          // Aircraft hex not in adsbdb; still try callsign route lookup once
          let fallbackResult = { found: false };
          if (cleanCall) {
            try {
              const routeJson = await fetchJsonWithTimeout(
                `https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cleanCall)}`,
                5500,
                null,
                externalSignal
              );
              const routeNorm = normalizeAdsbdbPayload(routeJson);
              if (routeNorm) fallbackResult = routeNorm;
            } catch (_e) {
              // Ignore
            }
          }
          enrichErrorBackoff.delete(cacheKey);
          cache.set(cacheKey, fallbackResult);
          return fallbackResult;
        }
        if (!isAbortError(err) && !externalSignal?.aborted) {
          setEnrichBackoff(cacheKey, err?.retryAfterMs);
        }
        return null;
      } finally {
        inFlightMeta.delete(cacheKey);
      }
    })();

    inFlightMeta.set(cacheKey, promise);
    return promise;
  }

  async function fetchAircraftPhoto(hex, externalSignal = null) {
    const cleanHex = String(hex || '').trim().toLowerCase();
    if (!cleanHex) return null;

    const cacheKey = `photo:${cleanHex}`;
    const cached = cache.get(cacheKey);
    if (cached !== null) return cached;
    if (isEnrichBackedOff(cacheKey)) return null;

    if (inFlightPhoto.has(cacheKey)) {
      return inFlightPhoto.get(cacheKey);
    }

    const promise = (async () => {
      const url = `https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(cleanHex)}`;
      try {
        const json = await fetchJsonWithTimeout(url, 6500, null, externalSignal);
        const first = Array.isArray(json?.photos) ? json.photos[0] : null;
        const rawSrc = first?.thumbnail_large?.src || first?.thumbnail?.src || '';
        const src = sanitizeHttpsUrl(rawSrc) || null;
        const link = sanitizeHttpsUrl(first?.link) || 'https://www.planespotters.net/';
        const result = src
          ? {
              src,
              photographer: first.photographer || '',
              link
            }
          : { src: null };
        enrichErrorBackoff.delete(cacheKey);
        cache.set(cacheKey, result);
        return result;
      } catch (err) {
        if (err && err.status === 404) {
          const empty = { src: null };
          enrichErrorBackoff.delete(cacheKey);
          cache.set(cacheKey, empty);
          return empty;
        }
        if (!isAbortError(err) && !externalSignal?.aborted) {
          setEnrichBackoff(cacheKey, err?.retryAfterMs);
        }
        return null;
      } finally {
        inFlightPhoto.delete(cacheKey);
      }
    })();

    inFlightPhoto.set(cacheKey, promise);
    return promise;
  }

  // --------------------------------------------------------------------------
  // Demo Flights Generator (Vienna Realistic Traffic)
  // --------------------------------------------------------------------------
  function getDemoFlights() {
    const baseLat = settings.lat;
    const baseLon = settings.lon;

    // Relative coordinates so Haversine & Compass Bearing evaluate accurately around configured position
    const rawDemo = [
      {
        hex: '4408df',
        flight: 'AUA451',
        r: 'OE-LBZ',
        t: 'A320',
        desc: 'Airbus A320-214',
        alt_baro: 6040,
        baro_rate: 2240,
        nav_altitude_mcp: 12000,
        gs: 280,
        track: 294,
        squawk: '1000',
        category: 'A3',
        lat: baseLat + 0.0092,
        lon: baseLon + 0.0138,
        demoMeta: {
          found: true,
          typeName: 'Airbus A320-214',
          icaoType: 'A320',
          manufacturer: 'Airbus',
          registration: 'OE-LBZ',
          callsignIata: 'OS451',
          callsignIcao: 'AUA451',
          airlineName: 'Austrian Airlines',
          origin: { iata: 'VIE', icao: 'LOWW', city: 'Wien', lat: 48.1103, lon: 16.5697 },
          destination: { iata: 'LHR', icao: 'EGLL', city: 'London', lat: 51.47, lon: -0.4543 },
          midpoint: null
        }
      },
      {
        hex: '896210',
        flight: 'UAE127',
        r: 'A6-EGO',
        t: 'B77W',
        desc: 'Boeing 777-300ER',
        alt_baro: 3020,
        baro_rate: -810,
        nav_altitude_mcp: 2000,
        gs: 168,
        track: 308,
        squawk: '3412',
        category: 'A5',
        lat: baseLat - 0.0205,
        lon: baseLon - 0.0285,
        demoMeta: {
          found: true,
          typeName: 'Boeing 777-300ER',
          icaoType: 'B77W',
          manufacturer: 'Boeing',
          registration: 'A6-EGO',
          callsignIata: 'EK127',
          callsignIcao: 'UAE127',
          airlineName: 'Emirates',
          origin: { iata: 'DXB', icao: 'OMDB', city: 'Dubai', lat: 25.2528, lon: 55.3644 },
          destination: { iata: 'VIE', icao: 'LOWW', city: 'Wien', lat: 48.1103, lon: 16.5697 },
          midpoint: null
        }
      }
    ];

    return rawDemo
      .map((ac) => enrichAircraft(ac, ac.demoMeta, true))
      .filter((item) => {
        if (settings.hideCruise && item.altMeters != null && item.altMeters > 5000) return false;
        return item.distanceKm <= settings.radiusKm;
      })
      .toSorted((a, b) => a.distanceKm - b.distanceKm);
  }

  function enrichAircraft(ac, presetMeta = null, isDemo = false) {
    const hex = String(ac.hex || '').trim().toLowerCase();
    const callsign = String(ac.flight || '').trim().toUpperCase();
    const altFt = typeof ac.alt_baro === 'number'
      ? ac.alt_baro
      : (typeof ac.alt_geom === 'number' ? ac.alt_geom : null);
    const vRateFpm = typeof ac.baro_rate === 'number'
      ? ac.baro_rate
      : (typeof ac.geom_rate === 'number' ? ac.geom_rate : 0);
    const targetAltFt = typeof ac.nav_altitude_mcp === 'number' && Number.isFinite(ac.nav_altitude_mcp)
      ? ac.nav_altitude_mcp
      : (typeof ac.nav_altitude_fms === 'number' && Number.isFinite(ac.nav_altitude_fms) ? ac.nav_altitude_fms : null);
    const gsKt = typeof ac.gs === 'number' ? ac.gs : null;
    const trackDeg = typeof ac.track === 'number' ? Math.round(ac.track) : null;

    const distanceKm = haversineDistanceKm(settings.lat, settings.lon, ac.lat, ac.lon);
    const bearingDeg = initialBearingDeg(settings.lat, settings.lon, ac.lat, ac.lon);
    const compass = compassFromBearing(bearingDeg);
    const altMeters = altFt != null ? altFt * 0.3048 : null;

    const cachedMeta = presetMeta || cache.get(`meta:${hex}:${callsign}`);
    const cachedPhoto = cache.get(`photo:${hex}`);

    return {
      hex,
      callsign,
      registration: ac.r || cachedMeta?.registration || '',
      icaoType: ac.t || cachedMeta?.icaoType || '',
      typeDesc: ac.desc || cachedMeta?.typeName || '',
      owner: ac.ownOp || cachedMeta?.owner || '',
      category: String(ac.category || '').trim().toUpperCase(),
      squawk: ac.squawk || '—',
      emergency: typeof ac.emergency === 'string' ? ac.emergency.trim().toLowerCase() : '',
      dbFlags: Number.isInteger(ac.dbFlags) ? ac.dbFlags : 0,
      lat: Number.isFinite(ac.lat) ? ac.lat : null,
      lon: Number.isFinite(ac.lon) ? ac.lon : null,
      altFt,
      altMeters,
      targetAltFt,
      vRateFpm,
      gsKt,
      trackDeg,
      distanceKm,
      compass,
      phase: classifyPhase(altFt, vRateFpm),
      meta: cachedMeta || null,
      photo: cachedPhoto || null,
      isDemo
    };
  }

  // --------------------------------------------------------------------------
  // Polling & Refresh Pipeline
  // --------------------------------------------------------------------------
  function abortRadarFetch() {
    if (radarAbortController) {
      radarAbortController.abort(new DOMException('Superseded or paused', 'AbortError'));
      radarAbortController = null;
    }
  }

  function abortActiveFetches() {
    abortRadarFetch();
    if (enrichAbortController) {
      enrichAbortController.abort(new DOMException('Entered standby or hidden', 'AbortError'));
      enrichAbortController = null;
    }
  }

  function getEnrichSignal() {
    if (!enrichAbortController || enrichAbortController.signal.aborted) {
      enrichAbortController = new AbortController();
    }
    return enrichAbortController.signal;
  }

  function getHydrationTargets(flights) {
    if (!Array.isArray(flights) || flights.length === 0) return [];
    const currentIdx = flights.findIndex((f) => f.hex === selectedHex);
    const idx = currentIdx === -1 ? 0 : currentIdx;
    const targets = [flights[idx]];
    if (flights.length > 1) {
      targets.push(flights[(idx + 1) % flights.length]);
    }
    return targets;
  }

  function clearPollTimer() {
    if (pollTimerId !== null) {
      clearTimeout(pollTimerId);
      pollTimerId = null;
    }
  }

  function canRunBackgroundLoops() {
    return !isStandby && document.visibilityState !== 'hidden';
  }

  function computeNextPollDelayMs(result) {
    if (settings.demoMode) return null;
    if (navigator.onLine === false) return null;
    if (result && !result.ok) {
      return computeRetryDelayMs(consecutivePollErrors, result.retryAfterMs, true);
    }
    if (activeFlights.length > 0) {
      return POLL_INTERVAL_MS;
    }
    return isNightActive ? POLL_NIGHT_INTERVAL_MS : POLL_QUIET_INTERVAL_MS;
  }

  function scheduleNextPoll(delayMs, generation = pollGeneration) {
    clearPollTimer();
    if (delayMs === null || generation !== pollGeneration || !canRunBackgroundLoops()) {
      return;
    }
    pollTimerId = setTimeout(() => {
      pollTimerId = null;
      if (generation !== pollGeneration || !canRunBackgroundLoops()) return;
      runPollCycle();
    }, delayMs);
  }

  function runPollCycle() {
    if (!canRunBackgroundLoops()) return Promise.resolve();
    clearPollTimer();
    const generation = ++pollGeneration;
    return refreshRadar().then((result) => {
      if (generation !== pollGeneration || !canRunBackgroundLoops() || result?.aborted) {
        return;
      }
      const nextDelay = computeNextPollDelayMs(result);
      scheduleNextPoll(nextDelay, generation);
    });
  }

  async function refreshRadar() {
    if (!canRunBackgroundLoops()) return { ok: true, aborted: true };
    if (settings.demoMode) {
      applyDemoState();
      return { ok: true, aborted: false };
    }
    if (navigator.onLine === false) {
      apiErrorNote = 'Offline · Pause bis Verbindung besteht';
      renderCurrentState();
      return { ok: false, retryAfterMs: null, aborted: true };
    }

    abortRadarFetch();
    const controller = new AbortController();
    radarAbortController = controller;
    const cycleSignal = controller.signal;

    try {
      const { ac } = await fetchLivePoint(cycleSignal);
      if (!canRunBackgroundLoops() || cycleSignal.aborted) {
        return { ok: true, aborted: true };
      }
      const filtered = [];

      for (const raw of ac) {
        if (typeof raw?.lat !== 'number' || typeof raw?.lon !== 'number') continue;
        if (raw.alt_baro === 'ground') continue;
        if (raw.category === 'C1' || raw.category === 'C2' || raw.category === 'C3') continue;

        const item = enrichAircraft(raw, null, false);
        if (item.distanceKm > settings.radiusKm) continue;
        if (settings.hideCruise && item.altMeters != null && item.altMeters > 5000) continue;
        filtered.push(item);
      }

      const sorted = filtered.toSorted((a, b) => a.distanceKm - b.distanceKm);
      activeFlights = sorted;

      if (activeFlights.length > 0) {
        const stillPresent = activeFlights.some((f) => f.hex === selectedHex);
        if (!stillPresent) {
          selectedHex = activeFlights[0].hex;
        }
        renderCurrentState();
        // Lazy-hydrate only the active flight + next flight in rotation
        hydrateFlights(getHydrationTargets(activeFlights), getEnrichSignal());
      } else {
        selectedHex = null;
        renderCurrentState();
      }
      return { ok: true, retryAfterMs: null, aborted: false };
    } catch (err) {
      if (!canRunBackgroundLoops() || cycleSignal.aborted || isAbortError(err)) {
        return { ok: false, retryAfterMs: null, aborted: true };
      }
      // Keep rendering quiet or existing state on transient API outage
      renderCurrentState();
      return { ok: false, retryAfterMs: err?.retryAfterMs ?? null, aborted: false };
    } finally {
      if (radarAbortController === controller) {
        radarAbortController = null;
      }
    }
  }

  async function hydrateFlights(flights, enrichSignal = null) {
    if (!Array.isArray(flights) || flights.length === 0) return;
    await Promise.all(
      flights.map(async (flight) => {
        if (!flight || flight.isDemo) return;
        const [meta, photo] = await Promise.all([
          flight.meta ? Promise.resolve(flight.meta) : fetchAircraftMetadata(flight.hex, flight.callsign, enrichSignal),
          flight.photo ? Promise.resolve(flight.photo) : fetchAircraftPhoto(flight.hex, enrichSignal)
        ]);
        if (!canRunBackgroundLoops() || enrichSignal?.aborted) return;

        let changed = false;
        if (meta && !flight.meta) {
          flight.meta = meta;
          if (!flight.registration && meta.registration) flight.registration = meta.registration;
          if (!flight.icaoType && meta.icaoType) flight.icaoType = meta.icaoType;
          if (!flight.typeDesc && meta.typeName) flight.typeDesc = meta.typeName;
          changed = true;
        }
        if (photo && !flight.photo) {
          flight.photo = photo;
          changed = true;
        }

        if (changed && flight.hex === selectedHex) {
          renderActiveFlight(flight, false);
          recordLastFlight(flight);
        }
      })
    );
  }

  function applyDemoState() {
    if (!canRunBackgroundLoops()) return;
    abortRadarFetch();
    const demoAll = getDemoFlights();

    // Ensure if user radius < 3.5 km in settings, demo flights still show nicely by clamping demo display fallback
    const flights = demoAll.length > 0
      ? demoAll
      : [
          enrichAircraft(
            {
              hex: '4408df',
              flight: 'AUA451',
              r: 'OE-LBZ',
              t: 'A320',
              desc: 'Airbus A320-214',
              alt_baro: 6040,
              baro_rate: 2240,
              nav_altitude_mcp: 12000,
              gs: 280,
              track: 294,
              squawk: '1000',
              category: 'A3',
              lat: settings.lat + 0.0045,
              lon: settings.lon + 0.0065
            },
            {
              found: true,
              typeName: 'Airbus A320-214',
              icaoType: 'A320',
              manufacturer: 'Airbus',
              registration: 'OE-LBZ',
              callsignIata: 'OS451',
              airlineName: 'Austrian Airlines',
              origin: { iata: 'VIE', city: 'Wien', lat: 48.1103, lon: 16.5697 },
              destination: { iata: 'LHR', city: 'London', lat: 51.47, lon: -0.4543 }
            },
            true
          )
        ];

    const showQuiet =
      settings.demoView === 'quiet' ||
      (settings.demoView === 'cycle' && demoCycleStep === 2);

    if (showQuiet) {
      if (!lastFlight) {
        recordLastFlight(flights[0]);
      }
      activeFlights = [];
      selectedHex = null;
      renderCurrentState();
      return;
    }

    activeFlights = flights;
    if (settings.demoView === 'cycle') {
      const idx = demoCycleStep % activeFlights.length;
      selectedHex = activeFlights[idx].hex;
    } else if (!activeFlights.some((f) => f.hex === selectedHex)) {
      selectedHex = activeFlights[0].hex;
    }

    renderCurrentState();
    // Try fetching real planespotters photos for displayed + next demo flight (negative-cached on failure)
    const enrichSignal = getEnrichSignal();
    Promise.all(
      getHydrationTargets(activeFlights).map(async (f) => {
        if (f.photo) return;
        const photo = await fetchAircraftPhoto(f.hex, enrichSignal);
        if (!canRunBackgroundLoops() || enrichSignal.aborted) return;
        if (photo && !f.photo) {
          f.photo = photo;
          if (f.hex === selectedHex) {
            renderActiveFlight(f, false);
            recordLastFlight(f);
          }
        }
      })
    );
  }

  function recordLastFlight(flight) {
    if (!flight) return;
    const isDemo = Boolean(flight.isDemo);
    if (isDemo && lastFlight && !lastFlight.isDemo) {
      return;
    }
    const flightNum =
      formatFlightCode(flight.meta?.callsignIata) ||
      flight.callsign ||
      flight.registration ||
      flight.hex.toUpperCase();
    const modelLabel = formatCompactModel(flight.typeDesc, flight.icaoType, flight.meta?.manufacturer);
    const typeText = [modelLabel || flight.icaoType || flight.typeDesc, flight.registration]
      .filter(Boolean)
      .join(' · ');
    const routeText =
      flight.meta?.origin && flight.meta?.destination
        ? `${flight.meta.origin.iata} → ${flight.meta.destination.iata}`
        : 'Lokaler Überflug';
    const thumbSrc = resolveDisplayPhoto(flight)?.src || null;
    const silhouetteKind = silhouetteKindForType(flight.icaoType, flight.category);
    const now = Date.now();

    const isSame =
      lastFlight &&
      lastFlight.hex === flight.hex &&
      lastFlight.flightNum === flightNum &&
      lastFlight.typeText === (typeText || 'Unbekannt') &&
      lastFlight.routeText === routeText &&
      (lastFlight.thumbSrc || null) === thumbSrc &&
      lastFlight.silhouetteKind === silhouetteKind &&
      Boolean(lastFlight.isDemo) === isDemo;

    if (isSame && now - (lastFlight.timestamp || 0) < LAST_FLIGHT_TOUCH_INTERVAL_MS) {
      return;
    }

    saveLastFlight({
      hex: flight.hex,
      flightNum,
      typeText: typeText || 'Unbekannt',
      routeText,
      thumbSrc,
      silhouetteKind,
      timestamp: now,
      isDemo
    });
  }

  // --------------------------------------------------------------------------
  // Rendering (With Progressive View Transitions)
  // --------------------------------------------------------------------------
  function runWithViewTransition(shouldAnimate, updateFn) {
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (shouldAnimate && !prefersReduced && typeof document.startViewTransition === 'function') {
      document.startViewTransition(() => {
        updateFn();
      });
    } else {
      updateFn();
    }
  }

  function createFlapHalf(className, ch) {
    const half = document.createElement('span');
    half.className = className;
    const glyph = document.createElement('span');
    glyph.className = 'flap-glyph';
    glyph.textContent = ch === ' ' ? '\u00A0' : ch;
    half.appendChild(glyph);
    return half;
  }

  function renderFlipCode(container, rawCode) {
    if (!container) return;
    const nextCode = String(rawCode || '').trim().toUpperCase();
    const prevCode = container.dataset.code || '';
    if (prevCode === nextCode && container.children.length > 0) {
      return;
    }

    container.dataset.code = nextCode;
    container.setAttribute('aria-label', nextCode);

    const prefersReduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const shouldFlipBoard = prevCode !== nextCode && !prefersReduced;

    const nextChars = Array.from(nextCode);
    const prevChars = Array.from(prevCode);
    const cards = nextChars.map((nextCh, idx) => {
      const prevCh = prevChars[idx] || ' ';
      const card = document.createElement('span');
      card.className = 'flap-card';
      card.setAttribute('aria-hidden', 'true');

      if (shouldFlipBoard && prevCh !== nextCh) {
        card.classList.add('is-flipping');
        const topStatic = createFlapHalf('flap-top', nextCh);
        const botStatic = createFlapHalf('flap-bottom', prevCh);
        const topFlip = createFlapHalf('flap-flip-top', prevCh);
        const botFlip = createFlapHalf('flap-flip-bottom', nextCh);
        card.appendChild(topStatic);
        card.appendChild(botStatic);
        card.appendChild(topFlip);
        card.appendChild(botFlip);

        const settleCard = () => {
          card.classList.remove('is-flipping');
          card.replaceChildren(
            createFlapHalf('flap-top', nextCh),
            createFlapHalf('flap-bottom', nextCh)
          );
        };

        botFlip.addEventListener('animationend', settleCard, { once: true });
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            if (typeof botFlip.getAnimations === 'function' && botFlip.getAnimations().length === 0) {
              settleCard();
            }
          });
        } else {
          settleCard();
        }
      } else {
        card.appendChild(createFlapHalf('flap-top', nextCh));
        card.appendChild(createFlapHalf('flap-bottom', nextCh));
      }

      return card;
    });

    container.replaceChildren(...cards);
  }

  function renderCurrentState({ forceRotationReset = false } = {}) {
    const nextMode = activeFlights.length > 0 ? 'active' : 'quiet';
    const modeChanged = lastViewMode !== null && lastViewMode !== nextMode;

    if (nextMode === 'active') {
      const current = activeFlights.find((f) => f.hex === selectedHex) || activeFlights[0];
      const selectedChanged = lastRenderedHex !== current.hex;
      selectedHex = current.hex;

      runWithViewTransition(modeChanged, () => {
        dom.viewQuiet.hidden = true;
        dom.viewActive.hidden = false;
        renderActiveFlight(current, true);
      });

      lastViewMode = 'active';
      lastRenderedHex = current.hex;
      recordLastFlight(current);
      syncRotationTimer(forceRotationReset || modeChanged || selectedChanged);
    } else {
      stopRotationTimer();
      runWithViewTransition(modeChanged, () => {
        dom.viewActive.hidden = true;
        dom.viewQuiet.hidden = false;
        renderQuietSky();
      });
      lastViewMode = 'quiet';
      lastRenderedHex = null;
    }
    syncClockTimer();
  }

  function formatStaleAge(ageSec) {
    if (ageSec < 60) return `VOR ${ageSec}S`;
    if (ageSec < 3600) return `VOR ${Math.floor(ageSec / 60)} MIN`;
    return `VOR ${Math.floor(ageSec / 3600)} STD`;
  }

  function updateStaleDataBadge(now = Date.now()) {
    const isLiveActive = !settings.demoMode && !dom.viewActive.hidden && lastSuccessTimestamp > 0;
    const ageMs = isLiveActive ? Math.max(0, now - lastSuccessTimestamp) : 0;
    const isStale = isLiveActive && (Boolean(apiErrorNote) || ageMs >= STALE_DATA_THRESHOLD_MS);

    if (dom.staleAgeBadge) {
      if (isStale) {
        const label = formatStaleAge(Math.floor(ageMs / 1000));
        if (dom.staleAgeBadge.textContent !== label) {
          dom.staleAgeBadge.textContent = label;
        }
        dom.staleAgeBadge.hidden = false;
      } else {
        dom.staleAgeBadge.hidden = true;
      }
    }
    if (dom.liveDot) {
      const staleVal = isStale ? 'true' : 'false';
      if (dom.liveDot.dataset.stale !== staleVal) {
        dom.liveDot.dataset.stale = staleVal;
      }
    }
    if (dom.liveSourceTag) {
      const staleVal = isStale ? 'true' : 'false';
      if (dom.liveSourceTag.dataset.stale !== staleVal) {
        dom.liveSourceTag.dataset.stale = staleVal;
      }
    }
  }

  function renderActiveFlight(flight, updatePills = true) {
    const phaseMeta = getPhaseMeta(flight.phase);
    const useAviation = settings.units === 'aviation';
    const iataFlight = formatFlightCode(flight.meta?.callsignIata);
    const flightId = iataFlight || flight.callsign || flight.hex.toUpperCase();
    const airlineLabel = flight.meta?.airlineName || flight.owner || (iataFlight && flight.callsign ? flight.callsign : 'Privat / Unbekannt');

    // Status row & conditional badges (MIL / INT / emergency)
    dom.liveSourceTag.textContent = flight.isDemo ? 'DEMO' : 'LIVE';
    dom.liveSourceTag.dataset.demo = flight.isDemo ? 'true' : 'false';
    dom.phaseBadge.textContent = phaseMeta.badge;
    dom.phaseLabelDe.textContent = phaseMeta.de;
    if (dom.statusBadges) {
      const badges = getStatusBadges(flight);
      const badgeSig = badges.map((b) => `${b.kind}:${b.text}`).join('|');
      if (dom.statusBadges.dataset.sig !== badgeSig) {
        dom.statusBadges.dataset.sig = badgeSig;
        if (badges.length > 0) {
          const nodes = badges.map((b) => {
            const span = document.createElement('span');
            span.className = `status-badge status-badge--${b.kind}`;
            span.textContent = b.text;
            return span;
          });
          dom.statusBadges.replaceChildren(...nodes);
          dom.statusBadges.hidden = false;
        } else {
          dom.statusBadges.replaceChildren();
          dom.statusBadges.hidden = true;
        }
      }
    }
    dom.airspaceLabelActive.textContent = settings.locationName.toUpperCase();

    // Route & Flight Path SVG (real progress arc + distance + ETA when airport coords exist)
    const origin = flight.meta?.origin;
    const dest = flight.meta?.destination;
    if (origin && dest) {
      dom.routeKnownBlock.hidden = false;
      dom.routeUnknownBlock.hidden = true;
      renderFlipCode(dom.originIata, origin.iata);
      dom.originCity.textContent = origin.city || origin.iata;
      renderFlipCode(dom.destIata, dest.iata);
      dom.destCity.textContent = dest.city || dest.iata;

      const progress = computeRouteProgress(flight);
      if (progress) {
        const arc = splitQuadraticArc(progress.markerT);
        if (dom.pathArcFlown) {
          dom.pathArcFlown.setAttribute('d', arc.flownD);
        }
        if (dom.pathArcRemain) {
          dom.pathArcRemain.setAttribute('d', arc.remainD);
          dom.pathArcRemain.hidden = false;
        }
        dom.pathPlaneMarker.setAttribute(
          'transform',
          `translate(${arc.x.toFixed(1)}, ${arc.y.toFixed(1)}) rotate(${arc.angleDeg.toFixed(1)})`
        );

        const distUnit = useAviation ? 'NM' : 'KM';
        const flownVal = useAviation ? progress.flownKm / 1.852 : progress.flownKm;
        const totalVal = useAviation ? progress.totalKm / 1.852 : progress.totalKm;
        const distPart = `${fmtInt.format(Math.round(flownVal))} / ${fmtInt.format(Math.round(totalVal))} ${distUnit}`;
        const parts = [];
        if (flight.meta?.midpoint?.iata) {
          parts.push(`VIA ${flight.meta.midpoint.iata}`);
        }
        parts.push(distPart);
        if (progress.etaTime) {
          parts.push(`ETA ~${progress.etaTime}`);
        }
        dom.routeArrowLabel.textContent = parts.join(' · ');
        dom.routeArrowLabel.dataset.rich = 'true';
      } else {
        if (dom.pathArcFlown) {
          dom.pathArcFlown.setAttribute('d', 'M 14 50 Q 210 6 406 50');
        }
        if (dom.pathArcRemain) {
          dom.pathArcRemain.hidden = true;
        }
        dom.routeArrowLabel.textContent = flight.meta?.midpoint?.iata
          ? `VIA ${flight.meta.midpoint.iata}`
          : 'DIREKTFLUG';
        dom.routeArrowLabel.dataset.rich = 'false';

        const t = phaseMeta.t;
        const x = 14 + 392 * t;
        const y = (1 - t) * (1 - t) * 50 + 2 * (1 - t) * t * 6 + t * t * 50;
        dom.pathPlaneMarker.setAttribute(
          'transform',
          `translate(${x.toFixed(1)}, ${y.toFixed(1)}) rotate(${phaseMeta.angle})`
        );
      }
    } else {
      dom.routeKnownBlock.hidden = true;
      dom.routeUnknownBlock.hidden = false;
      renderFlipCode(
        dom.unknownHeadline,
        flight.callsign || flight.registration || flight.hex.toUpperCase()
      );
      dom.unknownSub.textContent = flight.meta?.airlineName
        ? `${flight.meta.airlineName} · Route nicht hinterlegt`
        : 'Route nicht hinterlegt · Lokaler Überflug';
    }

    // Aircraft Photo (Planespotters primary, adsbdb url_photo fallback) / Silhouette Fallback
    const silKind = silhouetteKindForType(flight.icaoType, flight.category);
    if (dom.silhouettePath.dataset.kind !== silKind) {
      dom.silhouettePath.dataset.kind = silKind;
      dom.silhouettePath.setAttribute('d', SILHOUETTE_PATHS[silKind] || SILHOUETTE_PATHS.jet);
    }
    const compactModel = formatCompactModel(flight.typeDesc, flight.icaoType, flight.meta?.manufacturer);
    dom.fallbackTypeTag.textContent = compactModel || flight.icaoType || 'SILHOUETTE';

    const displayPhoto = resolveDisplayPhoto(flight);
    if (displayPhoto) {
      if (dom.aircraftPhoto.dataset.srcLoaded !== displayPhoto.src) {
        dom.aircraftPhoto.hidden = true;
        dom.aircraftFallback.hidden = false;
        dom.aircraftPhoto.dataset.srcLoaded = displayPhoto.src;
        dom.aircraftPhoto.alt = `${flight.typeDesc || flight.icaoType || 'Flugzeug'} ${flight.registration || ''}`.trim();
        dom.aircraftPhoto.src = displayPhoto.src;
      } else if (dom.aircraftPhoto.complete && dom.aircraftPhoto.naturalWidth > 0) {
        dom.aircraftPhoto.hidden = false;
        dom.aircraftFallback.hidden = true;
      }
      if (displayPhoto.creditText) {
        dom.photoCreditLink.textContent = displayPhoto.creditText;
        dom.photoCreditLink.href = displayPhoto.link;
        dom.photoCredit.hidden = false;
      } else {
        dom.photoCredit.hidden = true;
      }
    } else {
      dom.aircraftPhoto.hidden = true;
      dom.aircraftPhoto.removeAttribute('src');
      delete dom.aircraftPhoto.dataset.srcLoaded;
      dom.aircraftFallback.hidden = false;
      dom.photoCredit.hidden = true;
    }

    // Telemetry Grid (Right Column)
    dom.telFlight.textContent = flightId;
    dom.telAirline.textContent = airlineLabel;

    const categoryLabel = CATEGORY_LABELS[flight.category] || '';
    if (dom.telCategory) {
      if (categoryLabel) {
        dom.telCategory.textContent = categoryLabel;
        dom.telCategory.hidden = false;
      } else {
        dom.telCategory.hidden = true;
      }
    }
    dom.telType.textContent = compactModel || '—';
    dom.telReg.textContent = flight.registration || (compactModel ? 'REG —' : flight.typeDesc || 'REG —');

    // Altitude + optional MCP Target Altitude (v-rate removed)
    if (flight.altFt != null) {
      dom.telAlt.textContent = useAviation
        ? `${fmtInt.format(Math.round(flight.altFt))} ft`
        : `${fmtInt.format(Math.round(flight.altMeters))} m`;
    } else {
      dom.telAlt.textContent = '—';
    }

    const showTargetAlt =
      flight.targetAltFt != null &&
      (flight.altFt == null || Math.abs(flight.targetAltFt - flight.altFt) >= 150);
    if (dom.telTargetAlt) {
      if (showTargetAlt) {
        dom.telTargetAlt.textContent = useAviation
          ? `ZIEL ${fmtInt.format(Math.round(flight.targetAltFt))} ft`
          : `ZIEL ${fmtInt.format(Math.round(flight.targetAltFt * 0.3048))} m`;
        dom.telTargetAlt.hidden = false;
      } else {
        dom.telTargetAlt.textContent = '';
        dom.telTargetAlt.hidden = true;
      }
    }
    if (dom.telAltLabel) {
      dom.telAltLabel.textContent = showTargetAlt ? 'HÖHE / ZIEL' : 'HÖHE';
    }

    // Speed + Ground Track (TRK)
    if (flight.gsKt != null) {
      dom.telSpeed.textContent = useAviation
        ? `${fmtInt.format(Math.round(flight.gsKt))} kt`
        : `${fmtInt.format(Math.round(flight.gsKt * 1.852))} km/h`;
    } else {
      dom.telSpeed.textContent = '—';
    }
    dom.telTrack.textContent = flight.trackDeg != null ? `TRK ${String(flight.trackDeg).padStart(3, '0')}°` : 'TRK —';

    // Distance & Compass Bearing (unchanged)
    const distValue = useAviation
      ? `${fmtDec1.format(flight.distanceKm / 1.852)} nm`
      : `${fmtDec1.format(flight.distanceKm)} km`;
    dom.telDist.textContent = `${distValue} ${flight.compass.arrow} ${flight.compass.label}`;
    dom.telBearing.textContent = `${flight.compass.deg}° PEILUNG`;

    // Squawk & ICAO Hex (+ alert highlight for emergencies)
    const emergencyInfo = getEmergencyInfo(flight.emergency, flight.squawk);
    dom.telSquawk.textContent = flight.squawk || '—';
    dom.telSquawk.classList.toggle('is-alert', Boolean(emergencyInfo));
    dom.telSquawkCell?.classList.toggle('is-alert', Boolean(emergencyInfo));
    dom.telHex.textContent = emergencyInfo
      ? `${emergencyInfo.shortLabel} · ${flight.hex.toUpperCase()}`
      : `HEX ${flight.hex.toUpperCase()}`;

    // Footer & Rotation Pills
    const radiusDisplay = useAviation
      ? `${fmtDec1.format(settings.radiusKm / 1.852)} NM`
      : `${settings.radiusKm} KM`;
    dom.radarStatusText.textContent = (!flight.isDemo && apiErrorNote)
      ? 'OFFLINE / RETRY'
      : `RADIUS ${radiusDisplay}${settings.hideCruise ? ' · < 5KM HÖHE' : ''}`;

    dom.demoToQuietBtn.hidden = !settings.demoMode;
    updateStaleDataBadge();

    if (updatePills) {
      renderRotationPills();
    }
  }

  function renderRotationPills() {
    if (activeFlights.length <= 1) {
      if (dom.rotationPills.children.length > 0) {
        dom.rotationPills.replaceChildren();
      }
      dom.rotationPills.hidden = true;
      dom.singleFlightMeta.hidden = false;
      const singleLabel = activeFlights.length === 1 ? '1 FLUGZEUG IM RADIUS' : '';
      if (dom.singleFlightMeta.textContent !== singleLabel) {
        dom.singleFlightMeta.textContent = singleLabel;
      }
      return;
    }

    dom.rotationPills.hidden = false;
    dom.singleFlightMeta.hidden = true;

    const existing = dom.rotationPills.children;
    const canReuse =
      existing.length === activeFlights.length &&
      activeFlights.every((f, idx) => existing[idx]?.dataset?.hex === f.hex);

    const updatePill = (btn, f, index) => {
      const isActive = f.hex === selectedHex;
      btn.classList.toggle('is-active', isActive);
      const labelCode = formatFlightCode(f.meta?.callsignIata) || f.callsign || f.hex.toUpperCase();
      const distStr = settings.units === 'aviation'
        ? `${fmtDec1.format(f.distanceKm / 1.852)} nm`
        : `${fmtDec1.format(f.distanceKm)} km`;
      const nextText = `${index + 1}/${activeFlights.length} ${labelCode} · ${distStr}`;
      if (btn.textContent !== nextText) {
        btn.textContent = nextText;
      }
      const pressedVal = isActive ? 'true' : 'false';
      if (btn.getAttribute('aria-pressed') !== pressedVal) {
        btn.setAttribute('aria-pressed', pressedVal);
      }
    };

    if (canReuse) {
      activeFlights.forEach((f, index) => updatePill(existing[index], f, index));
      return;
    }

    const buttons = activeFlights.map((f, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'flight-pill';
      btn.dataset.hex = f.hex;
      updatePill(btn, f, index);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const targetIdx = activeFlights.findIndex((item) => item.hex === btn.dataset.hex);
        if (targetIdx !== -1) {
          selectFlightByIndex(targetIdx);
        }
      });
      return btn;
    });

    dom.rotationPills.replaceChildren(...buttons);
  }

  function renderQuietSky() {
    dom.airspaceLabelQuiet.textContent = settings.locationName.toUpperCase();
    const radiusDisplay = settings.units === 'aviation'
      ? `${fmtDec1.format(settings.radiusKm / 1.852)} nm`
      : `${settings.radiusKm} km`;
    dom.quietFilterNote.textContent = settings.hideCruise
      ? `Radius ${radiusDisplay} · An-/Abflug (< 5.000 m)`
      : `Radius ${radiusDisplay} · Alle Höhen`;

    if (apiErrorNote && !settings.demoMode) {
      dom.quietConnectionNote.textContent = apiErrorNote;
      dom.quietConnectionNote.hidden = false;
    } else {
      dom.quietConnectionNote.hidden = true;
    }

    dom.demoToActiveBtn.hidden = !settings.demoMode;
    renderClock();
    renderLastFlightRow();
    checkForServiceWorkerUpdate(false);
  }

  function renderClock() {
    const now = new Date();
    updateTheme(now);

    const hm = fmtTimeHM.format(now);
    if (dom.clockHm.textContent !== hm) dom.clockHm.textContent = hm;
    if (dom.clockSec) {
      dom.clockSec.hidden = !settings.showSeconds;
      if (settings.showSeconds) {
        const sec = String(now.getSeconds()).padStart(2, '0');
        if (dom.clockSec.textContent !== `:${sec}`) dom.clockSec.textContent = `:${sec}`;
      }
    }

    const dateStr = fmtDateLong.format(now);
    if (dom.quietDate.textContent !== dateStr) dom.quietDate.textContent = dateStr;

    // Keep relative age updated on Last Flight row while in Quiet Sky
    if (!dom.viewQuiet.hidden && lastFlight) {
      dom.lastFlightTime.textContent = formatLastFlightTimestamp(lastFlight.timestamp);
    }
  }

  function renderLastFlightRow() {
    if (!lastFlight) {
      dom.lastFlightContent.hidden = true;
      dom.lastFlightEmpty.hidden = false;
      return;
    }

    dom.lastFlightContent.hidden = false;
    dom.lastFlightEmpty.hidden = true;

    dom.lastFlightNum.textContent = lastFlight.flightNum;
    dom.lastFlightType.textContent = lastFlight.typeText;
    dom.lastFlightRoute.textContent = lastFlight.routeText;
    dom.lastFlightTime.textContent = formatLastFlightTimestamp(lastFlight.timestamp);

    const thumbSrc = sanitizeHttpsUrl(lastFlight.thumbSrc);
    if (thumbSrc && !failedThumbUrls.has(thumbSrc)) {
      if (dom.lastThumbImg.dataset.srcLoaded !== thumbSrc) {
        dom.lastThumbImg.dataset.srcLoaded = thumbSrc;
        dom.lastThumbImg.src = thumbSrc;
      }
      dom.lastThumbImg.hidden = false;
      dom.lastThumbSvg.hidden = true;
    } else {
      dom.lastThumbImg.hidden = true;
      dom.lastThumbImg.removeAttribute('src');
      delete dom.lastThumbImg.dataset.srcLoaded;
      dom.lastThumbSvg.hidden = false;
    }
  }

  function formatLastFlightTimestamp(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const timeStr = fmtTimeHM.format(d);
    const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    if (diffMin < 1) return `${timeStr} · gerade eben`;
    if (diffMin < 60) return `${timeStr} · vor ${diffMin} Min`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `${timeStr} · vor ${diffH} Std`;
    return `${timeStr} · ${d.toLocaleDateString('de-AT')}`;
  }

  // --------------------------------------------------------------------------
  // Rotation & Tap-to-Switch
  // --------------------------------------------------------------------------
  function selectFlightByIndex(idx) {
    if (activeFlights.length === 0) return;
    const safeIdx = ((idx % activeFlights.length) + activeFlights.length) % activeFlights.length;
    selectedHex = activeFlights[safeIdx].hex;
    renderCurrentState({ forceRotationReset: true });
    hydrateFlights(getHydrationTargets(activeFlights), getEnrichSignal());
  }

  function cycleNextFlight() {
    if (activeFlights.length <= 1) return;
    const idx = activeFlights.findIndex((f) => f.hex === selectedHex);
    const nextIdx = idx === -1 ? 0 : (idx + 1) % activeFlights.length;
    selectFlightByIndex(nextIdx);
  }

  function restartRotationProgress() {
    dom.rotationProgress.classList.remove('is-running');
    void dom.rotationProgress.offsetWidth;
    if (activeFlights.length > 1) {
      dom.rotationProgress.classList.add('is-running');
    }
  }

  function syncRotationTimer(forceRestart = false) {
    if (activeFlights.length <= 1) {
      stopRotationTimer();
      return;
    }
    if (rotationTimerId !== null && !forceRestart) {
      return;
    }

    stopRotationTimer();
    restartRotationProgress();
    rotationTimerId = setInterval(() => {
      if (settings.demoMode && settings.demoView === 'cycle') return;
      cycleNextFlight();
    }, ROTATION_INTERVAL_MS);
  }

  function stopRotationTimer() {
    if (rotationTimerId !== null) {
      clearInterval(rotationTimerId);
      rotationTimerId = null;
    }
    dom.rotationProgress.classList.remove('is-running');
  }

  function syncDemoCycleTimer() {
    if (demoCycleTimerId !== null) {
      clearInterval(demoCycleTimerId);
      demoCycleTimerId = null;
    }
    if (!isStandby && settings.demoMode && settings.demoView === 'cycle') {
      demoCycleTimerId = setInterval(() => {
        demoCycleStep = (demoCycleStep + 1) % 3;
        applyDemoState();
      }, ROTATION_INTERVAL_MS);
    }
  }

  // --------------------------------------------------------------------------
  // Screen Wake Lock API & Soft-Off Standby Mode
  // --------------------------------------------------------------------------
  function setWakeBadgeState(label, active) {
    const activeVal = active ? 'true' : 'false';
    if (dom.wakeBadge) {
      dom.wakeBadge.textContent = label;
      dom.wakeBadge.dataset.active = activeVal;
    }
    if (dom.wakeBadgeQuiet) {
      dom.wakeBadgeQuiet.textContent = label;
      dom.wakeBadgeQuiet.dataset.active = activeVal;
      dom.wakeBadgeQuiet.hidden = Boolean(active);
    }
  }

  async function acquireWakeLock() {
    if (isStandby) return;
    if (!('wakeLock' in navigator)) {
      setWakeBadgeState('KEIN WAKE LOCK', false);
      return;
    }
    if (document.visibilityState !== 'visible') return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (isStandby) {
        if (typeof sentinel?.release === 'function') {
          sentinel.release().catch(() => {});
        }
        return;
      }
      wakeLockSentinel = sentinel;
      setWakeBadgeState('DISPLAY WACH', true);
      wakeLockSentinel.addEventListener('release', () => {
        if (wakeLockSentinel === sentinel) {
          wakeLockSentinel = null;
        }
        setWakeBadgeState('WAKE STANDBY', false);
      });
    } catch (_err) {
      setWakeBadgeState('WAKE STANDBY', false);
    }
  }

  async function releaseWakeLock() {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (sentinel && !sentinel.released && typeof sentinel.release === 'function') {
      try {
        await sentinel.release();
      } catch (_err) {
        // Ignore release errors
      }
    }
    setWakeBadgeState('WAKE STANDBY', false);
  }

  function stopClockTimers() {
    if (clockTimerId !== null) {
      clearInterval(clockTimerId);
      clockTimerId = null;
    }
    if (themeTimerId !== null) {
      clearTimeout(themeTimerId);
      themeTimerId = null;
    }
  }

  function scheduleNextThemeTick() {
    if (themeTimerId !== null) {
      clearTimeout(themeTimerId);
      themeTimerId = null;
    }
    if (!canRunBackgroundLoops()) return;
    const now = new Date();
    const msToNextMin = Math.max(1050, (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50);
    themeTimerId = setTimeout(() => {
      themeTimerId = null;
      if (!canRunBackgroundLoops()) return;
      const tickNow = new Date();
      updateTheme(tickNow);
      if (checkAutoStandby(tickNow)) return;
      if (!dom.viewQuiet.hidden) {
        renderClock();
      } else {
        updateStaleDataBadge(tickNow.getTime());
      }
      syncClockTimer();
    }, msToNextMin);
  }

  function syncClockTimer() {
    if (!canRunBackgroundLoops()) {
      stopClockTimers();
      return;
    }
    if (!dom.viewQuiet.hidden && settings.showSeconds) {
      if (themeTimerId !== null) {
        clearTimeout(themeTimerId);
        themeTimerId = null;
      }
      renderClock();
      if (clockTimerId === null) {
        clockTimerId = setInterval(() => {
          renderClock();
          checkAutoStandby();
        }, 1000);
      }
    } else {
      if (clockTimerId !== null) {
        clearInterval(clockTimerId);
        clockTimerId = null;
      }
      if (!dom.viewQuiet.hidden) {
        renderClock();
      } else {
        updateTheme();
        updateStaleDataBadge();
      }
      scheduleNextThemeTick();
    }
  }

  function stopAllTimers() {
    pollGeneration += 1;
    clearPollTimer();
    stopClockTimers();
    if (demoCycleTimerId !== null) {
      clearInterval(demoCycleTimerId);
      demoCycleTimerId = null;
    }
    stopRotationTimer();
  }

  function startRuntimeTimers() {
    if (!canRunBackgroundLoops()) return;
    syncClockTimer();
    syncDemoCycleTimer();
    runPollCycle();
  }

  function resetStandbyTapFeedback() {
    standbyTapTimestamps = [];
    if (standbyTapResetTimerId !== null) {
      clearTimeout(standbyTapResetTimerId);
      standbyTapResetTimerId = null;
    }
    if (dom.standbyOverlay) {
      dom.standbyOverlay.classList.remove('is-tapping');
    }
    if (dom.standbyStatusLabel) {
      dom.standbyStatusLabel.textContent = `STANDBY · ${STANDBY_TAP_COUNT}× TIPPEN`;
    }
  }

  function clearPowerHoldTimer() {
    if (powerHoldTimerId !== null) {
      clearTimeout(powerHoldTimerId);
      powerHoldTimerId = null;
    }
    dom.powerTriggerBtn?.classList.remove('is-holding');
  }

  function checkAutoStandby(now = new Date(), ignoreDialogs = false) {
    if (!settings.autoStandby) {
      suppressAutoStandbyForWindow = false;
      return false;
    }
    const inWindow = isTimeInNightWindow(now, settings.autoStandbyStart, settings.autoStandbyEnd);
    if (!inWindow) {
      suppressAutoStandbyForWindow = false;
      return false;
    }
    if (isStandby || suppressAutoStandbyForWindow || (!ignoreDialogs && (dom.setupDialog?.open || dom.powerDialog?.open))) {
      return false;
    }
    enterStandby('schedule');
    return true;
  }

  function enterStandby(reason = 'manual') {
    if (isStandby) return;
    isStandby = true;
    clearPowerHoldTimer();
    suppressNextPowerClick = false;

    if (dom.setupDialog?.open) dom.setupDialog.close('');
    if (dom.powerDialog?.open) dom.powerDialog.close('');

    cache.flushPersist();
    abortActiveFetches();
    stopAllTimers();
    releaseWakeLock();
    resetStandbyTapFeedback();

    document.documentElement.dataset.standby = 'true';
    if (dom.themeColorMeta && dom.themeColorMeta.content !== '#000000') {
      dom.themeColorMeta.content = '#000000';
    }

    if (dom.stage) dom.stage.hidden = true;
    if (dom.secretTapZone) dom.secretTapZone.hidden = true;
    if (dom.cornerControls) dom.cornerControls.hidden = true;
    if (dom.standbyOverlay) {
      dom.standbyOverlay.dataset.reason = reason;
      dom.standbyOverlay.hidden = false;
      dom.standbyOverlay.focus?.();
    }
  }

  function exitStandby() {
    if (!isStandby) return;
    isStandby = false;
    if (settings.autoStandby && isTimeInNightWindow(new Date(), settings.autoStandbyStart, settings.autoStandbyEnd)) {
      suppressAutoStandbyForWindow = true;
    }
    resetStandbyTapFeedback();

    if (dom.standbyOverlay) {
      delete dom.standbyOverlay.dataset.reason;
      dom.standbyOverlay.hidden = true;
    }
    delete document.documentElement.dataset.standby;

    if (dom.stage) dom.stage.hidden = false;
    if (dom.secretTapZone) dom.secretTapZone.hidden = false;
    if (dom.cornerControls) dom.cornerControls.hidden = false;

    updateTheme();
    consecutivePollErrors = 0;
    acquireWakeLock();
    startRuntimeTimers();
    checkForServiceWorkerUpdate(true);
    dom.stage?.focus?.();
  }

  // --------------------------------------------------------------------------
  // Hidden Setup Dialog & Interactions
  // --------------------------------------------------------------------------
  function populateSetupForm() {
    dom.optLocationName.value = settings.locationName;
    dom.optLat.value = settings.lat;
    dom.optLon.value = settings.lon;
    dom.optRadiusKm.value = settings.radiusKm;
    updateRadiusHint();
    dom.optHideCruise.checked = Boolean(settings.hideCruise);

    const unitRadio = dom.setupForm.querySelector(`input[name="units"][value="${settings.units}"]`);
    if (unitRadio) unitRadio.checked = true;

    const nightRadio = dom.setupForm.querySelector(`input[name="nightMode"][value="${settings.nightMode}"]`);
    if (nightRadio) nightRadio.checked = true;

    dom.optNightStart.value = settings.nightStart;
    dom.optNightEnd.value = settings.nightEnd;
    if (dom.optShowSeconds) dom.optShowSeconds.checked = Boolean(settings.showSeconds);
    if (dom.optAutoStandby) dom.optAutoStandby.checked = Boolean(settings.autoStandby);
    if (dom.optAutoStandbyStart) dom.optAutoStandbyStart.value = settings.autoStandbyStart;
    if (dom.optAutoStandbyEnd) dom.optAutoStandbyEnd.value = settings.autoStandbyEnd;
    if (dom.autoStandbyTimeGroup) {
      dom.autoStandbyTimeGroup.style.opacity = settings.autoStandby ? '1' : '0.5';
    }

    dom.optDemoMode.checked = Boolean(settings.demoMode);
    const demoRadio = dom.setupForm.querySelector(`input[name="demoView"][value="${settings.demoView}"]`);
    if (demoRadio) demoRadio.checked = true;
    dom.demoStateGroup.style.opacity = settings.demoMode ? '1' : '0.5';
    dom.optCorsProxy.value = settings.corsProxy || '';
    dom.optApiKey.value = settings.airplanesApiKey || '';
    dom.gpsStatusMsg.textContent = '';
  }

  function updateRadiusHint() {
    const km = Number(dom.optRadiusKm.value);
    if (Number.isFinite(km) && km > 0) {
      dom.radiusNmHint.textContent = `≈ ${fmtDec1.format(km / 1.852)} nm`;
    } else {
      dom.radiusNmHint.textContent = '—';
    }
  }

  function openSetupDialog() {
    if (isStandby) return;
    populateSetupForm();
    if (!dom.setupDialog.open) {
      dom.setupDialog.showModal();
    }
  }

  function openPowerDialog() {
    if (isStandby || !dom.powerDialog) return;
    if (!dom.powerDialog.open) {
      dom.powerDialog.showModal();
    }
  }

  function bindLightDismissFallback(dialog) {
    if (!dialog || ('closedBy' in HTMLDialogElement.prototype)) return;
    const isOutside = (e, dlg) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e, dialog)) {
        dialog.close('');
      }
    });
  }

  function bindPowerEvents() {
    if (dom.powerTriggerBtn) {
      dom.powerTriggerBtn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
      });

      dom.powerTriggerBtn.addEventListener('pointerdown', (e) => {
        if (isStandby) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        clearPowerHoldTimer();
        suppressNextPowerClick = false;
        powerHoldStart = { x: e.clientX ?? 0, y: e.clientY ?? 0 };
        dom.powerTriggerBtn.classList.add('is-holding');
        powerHoldTimerId = setTimeout(() => {
          powerHoldTimerId = null;
          suppressNextPowerClick = true;
          dom.powerTriggerBtn.classList.remove('is-holding');
          enterStandby();
        }, POWER_LONG_PRESS_MS);
      });

      dom.powerTriggerBtn.addEventListener('pointermove', (e) => {
        if (powerHoldTimerId === null) return;
        const dx = (e.clientX ?? 0) - powerHoldStart.x;
        const dy = (e.clientY ?? 0) - powerHoldStart.y;
        if (Math.hypot(dx, dy) > POWER_MOVE_CANCEL_PX) {
          clearPowerHoldTimer();
        }
      });

      for (const cancelEvt of ['pointerup', 'pointercancel', 'pointerleave']) {
        dom.powerTriggerBtn.addEventListener(cancelEvt, clearPowerHoldTimer);
      }

      dom.powerTriggerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (suppressNextPowerClick) {
          suppressNextPowerClick = false;
          return;
        }
        openPowerDialog();
      });
    }

    if (dom.powerDialog) {
      bindLightDismissFallback(dom.powerDialog);
      dom.powerDialog.addEventListener('close', () => {
        const action = dom.powerDialog.returnValue;
        dom.powerDialog.returnValue = '';
        if (action === 'standby') {
          enterStandby();
        }
      });
    }

    if (dom.standbyWakeBtn) {
      dom.standbyWakeBtn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
      });
      dom.standbyWakeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        exitStandby();
      });
    }

    if (dom.standbyOverlay) {
      dom.standbyOverlay.addEventListener('contextmenu', (e) => {
        e.preventDefault();
      });
      dom.standbyOverlay.addEventListener('click', (e) => {
        if (!isStandby) return;
        if (e.target?.closest?.('#standby-wake-btn')) return;

        const now = Date.now();
        standbyTapTimestamps.push(now);
        standbyTapTimestamps = standbyTapTimestamps.filter((ts) => now - ts <= STANDBY_TAP_WINDOW_MS);

        if (standbyTapTimestamps.length >= STANDBY_TAP_COUNT) {
          exitStandby();
          return;
        }

        const remaining = STANDBY_TAP_COUNT - standbyTapTimestamps.length;
        dom.standbyOverlay.classList.add('is-tapping');
        if (dom.standbyStatusLabel) {
          dom.standbyStatusLabel.textContent = `STANDBY · NOCH ${remaining}×`;
        }
        if (standbyTapResetTimerId !== null) {
          clearTimeout(standbyTapResetTimerId);
        }
        standbyTapResetTimerId = setTimeout(() => {
          standbyTapResetTimerId = null;
          resetStandbyTapFeedback();
        }, STANDBY_TAP_WINDOW_MS);
      });
    }
  }

  function bindSetupEvents() {
    // 1. Triple-tap in top-left corner
    let tapTimestamps = [];
    const registerCornerTap = () => {
      const now = Date.now();
      tapTimestamps.push(now);
      tapTimestamps = tapTimestamps.filter((ts) => now - ts <= 900);
      if (tapTimestamps.length >= 3) {
        tapTimestamps = [];
        openSetupDialog();
      }
    };

    dom.secretTapZone.addEventListener('click', (e) => {
      e.stopPropagation();
      registerCornerTap();
    });

    // 2. Hidden button (Invoker Command + fallback)
    dom.setupTriggerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      populateSetupForm();
      if (!('commandForElement' in HTMLButtonElement.prototype)) {
        if (!dom.setupDialog.open) dom.setupDialog.showModal();
      }
    });

    // Keyboard shortcuts: ',' / 's' for setup, 'p' for standby dialog
    document.addEventListener('keydown', (e) => {
      if (isStandby || dom.setupDialog.open || dom.powerDialog?.open) return;
      if (e.target?.closest?.('input, textarea, select')) return;
      const key = e.key.toLowerCase();
      if (e.key === ',' || key === 's') {
        e.preventDefault();
        openSetupDialog();
      } else if (key === 'p') {
        e.preventDefault();
        openPowerDialog();
      }
    });

    // Fallback light-dismiss for browsers without <dialog closedby="any">
    bindLightDismissFallback(dom.setupDialog);

    dom.closeSetupBtn.addEventListener('click', () => {
      dom.setupDialog.close('cancel');
    });

    dom.setupDialog.addEventListener('close', () => {
      dom.setupDialog.returnValue = '';
    });

    dom.optRadiusKm.addEventListener('input', updateRadiusHint);

    dom.optDemoMode.addEventListener('change', () => {
      dom.demoStateGroup.style.opacity = dom.optDemoMode.checked ? '1' : '0.5';
    });

    if (dom.optAutoStandby) {
      dom.optAutoStandby.addEventListener('change', () => {
        if (dom.autoStandbyTimeGroup) {
          dom.autoStandbyTimeGroup.style.opacity = dom.optAutoStandby.checked ? '1' : '0.5';
        }
      });
    }

    dom.useGpsBtn.addEventListener('click', () => {
      if (!('geolocation' in navigator)) {
        dom.gpsStatusMsg.textContent = 'GPS nicht verfügbar.';
        return;
      }
      dom.gpsStatusMsg.textContent = 'Ermittle Position …';
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          dom.optLat.value = pos.coords.latitude.toFixed(4);
          dom.optLon.value = pos.coords.longitude.toFixed(4);
          dom.gpsStatusMsg.textContent = 'Position übernommen.';
        },
        () => {
          dom.gpsStatusMsg.textContent = 'Standortfreigabe abgelehnt.';
        },
        { enableHighAccuracy: false, timeout: 8000 }
      );
    });

    dom.presetViennaBtn.addEventListener('click', () => {
      dom.optLocationName.value = DEFAULT_SETTINGS.locationName;
      dom.optLat.value = DEFAULT_SETTINGS.lat;
      dom.optLon.value = DEFAULT_SETTINGS.lon;
      dom.optRadiusKm.value = DEFAULT_SETTINGS.radiusKm;
      updateRadiusHint();
      dom.gpsStatusMsg.textContent = 'Kegelgasse geladen.';
    });

    dom.clearCacheBtn.addEventListener('click', () => {
      cache.clear();
      enrichErrorBackoff.clear();
      failedThumbUrls.clear();
      dom.gpsStatusMsg.textContent = '30-Min-Cache geleert.';
    });

    dom.setupForm.addEventListener('submit', () => {
      const unitsChecked = dom.setupForm.querySelector('input[name="units"]:checked');
      const nightChecked = dom.setupForm.querySelector('input[name="nightMode"]:checked');
      const demoChecked = dom.setupForm.querySelector('input[name="demoView"]:checked');

      const nextSettings = {
        locationName: dom.optLocationName.value.trim() || DEFAULT_SETTINGS.locationName,
        lat: clampNumber(parseFloat(dom.optLat.value), -90, 90, DEFAULT_SETTINGS.lat),
        lon: clampNumber(parseFloat(dom.optLon.value), -180, 180, DEFAULT_SETTINGS.lon),
        radiusKm: clampNumber(parseFloat(dom.optRadiusKm.value), 1, 200, DEFAULT_SETTINGS.radiusKm),
        hideCruise: dom.optHideCruise.checked,
        units: unitsChecked ? unitsChecked.value : 'metric',
        nightMode: nightChecked ? nightChecked.value : 'auto',
        nightStart: dom.optNightStart.value || '22:30',
        nightEnd: dom.optNightEnd.value || '06:30',
        showSeconds: dom.optShowSeconds ? dom.optShowSeconds.checked : false,
        autoStandby: dom.optAutoStandby ? dom.optAutoStandby.checked : false,
        autoStandbyStart: dom.optAutoStandbyStart?.value || '00:30',
        autoStandbyEnd: dom.optAutoStandbyEnd?.value || '06:30',
        demoMode: dom.optDemoMode.checked,
        demoView: demoChecked ? demoChecked.value : 'active',
        corsProxy: normalizeHttpBaseUrl(dom.optCorsProxy.value),
        airplanesApiKey: dom.optApiKey.value.trim()
      };

      const prevDemo = settings.demoMode;
      const autoStandbyChanged =
        settings.autoStandby !== nextSettings.autoStandby ||
        settings.autoStandbyStart !== nextSettings.autoStandbyStart ||
        settings.autoStandbyEnd !== nextSettings.autoStandbyEnd;
      saveSettings(nextSettings);
      if (autoStandbyChanged) {
        suppressAutoStandbyForWindow = false;
      }
      updateTheme();
      syncClockTimer();
      demoCycleStep = 0;
      syncDemoCycleTimer();

      if (prevDemo && !nextSettings.demoMode) {
        activeFlights = [];
        selectedHex = null;
        lastRenderedHex = null;
        stopRotationTimer();
        if (lastFlight?.isDemo) {
          // Clear simulated demo entry if no real flight had been logged
          lastFlight = null;
          try {
            localStorage.removeItem(LAST_FLIGHT_KEY);
          } catch (_err) {
            // Ignore
          }
        }
        renderCurrentState();
      }

      if (!checkAutoStandby(new Date(), true)) {
        consecutivePollErrors = 0;
        runPollCycle();
      }
    });
  }

  function bindStageEvents() {
    // Photo load & error handlers
    dom.aircraftPhoto.addEventListener('load', () => {
      if (dom.aircraftPhoto.naturalWidth > 0) {
        dom.aircraftPhoto.hidden = false;
        dom.aircraftFallback.hidden = true;
      }
    });
    dom.aircraftPhoto.addEventListener('error', () => {
      recordFailedThumbUrl(dom.aircraftPhoto.dataset.srcLoaded || dom.aircraftPhoto.src);
      dom.aircraftPhoto.hidden = true;
      dom.aircraftFallback.hidden = false;
      const current = activeFlights.find((f) => f.hex === selectedHex);
      if (current && resolveDisplayPhoto(current)) {
        renderActiveFlight(current, false);
      }
    });

    dom.lastThumbImg.addEventListener('error', () => {
      recordFailedThumbUrl(dom.lastThumbImg.dataset.srcLoaded || dom.lastThumbImg.src);
      dom.lastThumbImg.hidden = true;
      dom.lastThumbSvg.hidden = false;
    });

    // Tap anywhere on Zustand A view (except links/buttons/secret corner) cycles flights
    dom.viewActive.addEventListener('click', (e) => {
      if (e.target.closest('a, button, .secret-tap-zone')) return;
      if (activeFlights.length > 1) {
        cycleNextFlight();
      }
    });

    // Quick Demo A <-> B toggle buttons in footer/header
    dom.demoToQuietBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      saveSettings({ ...settings, demoView: 'quiet' });
      syncDemoCycleTimer();
      applyDemoState();
    });

    dom.demoToActiveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      saveSettings({ ...settings, demoView: 'active' });
      syncDemoCycleTimer();
      applyDemoState();
    });

    // Accessibility switch polyfill semantics on browsers without native switch
    if (!('switch' in HTMLInputElement.prototype)) {
      for (const sw of document.querySelectorAll('input[type="checkbox"][switch]')) {
        sw.setAttribute('role', 'switch');
      }
    }

    // Pause timers & flush cache when hidden; resume cleanly when visible (unless in Standby)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        cache.flushPersist();
        abortActiveFetches();
        stopAllTimers();
        return;
      }
      if (document.visibilityState === 'visible') {
        if (isStandby) return;
        updateTheme();
        if (checkAutoStandby()) return;
        acquireWakeLock();
        syncClockTimer();
        syncDemoCycleTimer();
        syncRotationTimer();
        if (settings.demoMode) {
          applyDemoState();
        } else if (navigator.onLine === false) {
          apiErrorNote = 'Offline · Pause bis Verbindung besteht';
          renderCurrentState();
        } else if (Date.now() - lastSuccessTimestamp > POLL_INTERVAL_MS || activeFlights.length === 0) {
          runPollCycle();
        } else {
          scheduleNextPoll(POLL_INTERVAL_MS, pollGeneration);
        }
      }
    });

    window.addEventListener('pagehide', () => {
      cache.flushPersist();
    });

    window.addEventListener('offline', () => {
      if (isStandby) return;
      pollGeneration += 1;
      clearPollTimer();
      abortRadarFetch();
      if (!settings.demoMode) {
        apiErrorNote = 'Offline · Pause bis Verbindung besteht';
        renderCurrentState();
      }
    });

    window.addEventListener('online', () => {
      if (!canRunBackgroundLoops()) return;
      consecutivePollErrors = 0;
      if (!settings.demoMode) {
        runPollCycle();
      }
    });

    document.addEventListener(
      'pointerdown',
      () => {
        if (isStandby) return;
        if (!wakeLockSentinel || wakeLockSentinel.released) {
          acquireWakeLock();
        }
      },
      { passive: true }
    );
  }

  // --------------------------------------------------------------------------
  // Service Worker Registration, Auto-Update & Boot
  // --------------------------------------------------------------------------
  function checkForServiceWorkerUpdate(force = false) {
    if (!swRegistration || typeof swRegistration.update !== 'function') return;
    const now = Date.now();
    if (!force && now - lastSwUpdateCheck < SW_UPDATE_INTERVAL_MS) return;
    lastSwUpdateCheck = now;
    swRegistration.update().catch(() => {});
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.location.protocol.startsWith('http')) {
      return;
    }
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;

    navigator.serviceWorker.addEventListener?.('controllerchange', () => {
      if (!hadController || refreshing || isStandby) return;
      refreshing = true;
      window.location.reload();
    });

    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js')
        .then((reg) => {
          swRegistration = reg;
          lastSwUpdateCheck = Date.now();
        })
        .catch(() => {
          // Silent failure if SW cannot register
        });
    });
  }

  function start() {
    updateTheme();
    bindSetupEvents();
    bindPowerEvents();
    bindStageEvents();
    registerServiceWorker();
    if (!checkAutoStandby()) {
      acquireWakeLock();
      startRuntimeTimers();
    }
  }

  start();
})();
