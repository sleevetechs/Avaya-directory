// ── Country colors: logo forest (#005826) → lime (#DEE516), 12 steps ──
const GREEN_PALETTE = [
  { bg: '#005826', text: '#ffffff', light: true },
  { bg: '#146525', text: '#ffffff', light: true },
  { bg: '#287223', text: '#ffffff', light: true },
  { bg: '#3d7e22', text: '#ffffff', light: true },
  { bg: '#518b20', text: '#ffffff', light: true },
  { bg: '#65981f', text: '#ffffff', light: true },
  { bg: '#79a51d', text: '#0f3315', light: false },
  { bg: '#8db21c', text: '#0f3315', light: false },
  { bg: '#a1bf1a', text: '#0f3315', light: false },
  { bg: '#b6cb19', text: '#0f3315', light: false },
  { bg: '#cad817', text: '#0f3315', light: false },
  { bg: '#dee516', text: '#0f3315', light: false },
];

const countryColorIndex = new Map();

/** Give every country its own shade, in the order countries appear. */
function getBranchColor(branch) {
  const name = String(branch || '').trim();
  if (!name) return GREEN_PALETTE[0];
  if (!countryColorIndex.has(name)) {
    const order = (typeof DIRECTORY_TREE !== 'undefined' ? DIRECTORY_TREE : []).map(c => c.name);
    order.forEach((n, i) => { if (n && !countryColorIndex.has(n)) countryColorIndex.set(n, i); });
    if (!countryColorIndex.has(name)) countryColorIndex.set(name, countryColorIndex.size);
  }
  return GREEN_PALETTE[countryColorIndex.get(name) % GREEN_PALETTE.length];
}

/** Badge / station title parts: state only when country has multiple states (then omit country). */
function placeLabelParts(countryName, stateName, locationName) {
  const multi = countryNeedsStatePicker(countryName);
  const state = stateName && stateName !== 'Main' ? stateName : '';
  const loc = locationName && locationName !== 'Main' ? locationName : '';
  if (multi) return [state, loc].filter(Boolean);
  return [countryName, loc].filter(Boolean);
}

function getNumbers(emp) {
  if (emp.numbers) {
    emp.numbers.forEach(n => { if (n.sd_no !== undefined) n.sdNo = n.sd_no; });
    return emp.numbers;
  }
  return [{ label: "", ext: emp.ext || "", mobile: emp.mobile || "", sd: emp.sd || "", sdNo: emp.sdNo || emp.sd_no || "" }];
}

function getAllExts(emp) {
  return getNumbers(emp).map(n => n.ext).filter(Boolean).join(" / ");
}

function cleanNum(val) {
  return String(val || '').replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
}

let EMPLOYEES = [];
let filtered = [];
let DIRECTORY_TREE = [];
let selectedCountry = '';
let selectedStateId = null;
let selectedLocationId = null;

function countryNode(name) {
  return DIRECTORY_TREE.find(x => x.name === name) || null;
}

function statesForCountry(countryName) {
  const c = countryNode(countryName);
  return c ? (c.states || []) : [];
}

/** True when UI should show state cards (multiple real states). */
function countryNeedsStatePicker(countryName) {
  const states = statesForCountry(countryName).filter(s => (s.locations || []).length);
  if (states.length <= 1) return false;
  return states.some(s => s.name !== 'Main');
}

function isCeoCountry(name) {
  return String(name || '').trim().toUpperCase() === 'CEO';
}

function locationsForState(state) {
  return state ? (state.locations || []) : [];
}

function allLocationsForCountry(countryName) {
  return statesForCountry(countryName).flatMap(s => s.locations || []);
}

function activeState() {
  if (!selectedCountry) return null;
  const states = statesForCountry(selectedCountry).filter(s => (s.locations || []).length);
  if (!states.length) return null;
  if (selectedStateId) return states.find(s => s.id === selectedStateId) || null;
  if (!countryNeedsStatePicker(selectedCountry) && states.length === 1) return states[0];
  return null;
}

function activeLocation() {
  const state = activeState();
  if (!state) return null;
  const locs = locationsForState(state);
  if (!locs.length) return null;
  if (selectedLocationId) return locs.find(l => l.id === selectedLocationId) || null;
  if (locs.length === 1) return locs[0];
  return null;
}

let directoryUiReady = false;
let accessWatchTimer = null;
let directorySyncTimer = null;
let directoryFetchInFlight = null;
let lastDirectorySyncAt = 0;
let directoryDataSource = 'none'; // live | cache | none

const DIRECTORY_IDB_NAME = 'compass-directory-pwa';
const DIRECTORY_IDB_VERSION = 1;
const DIRECTORY_IDB_STORE = 'directory';
const DIRECTORY_CACHE_KEY = 'snapshot';

function openDirectoryIdb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB not supported'));
      return;
    }
    const req = indexedDB.open(DIRECTORY_IDB_NAME, DIRECTORY_IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DIRECTORY_IDB_STORE)) {
        db.createObjectStore(DIRECTORY_IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

async function saveDirectoryCache(employees, tree) {
  const payload = {
    employees: Array.isArray(employees) ? employees : [],
    tree: Array.isArray(tree) ? tree : [],
    updatedAt: Date.now(),
  };
  try {
    const db = await openDirectoryIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DIRECTORY_IDB_STORE, 'readwrite');
      tx.objectStore(DIRECTORY_IDB_STORE).put(payload, DIRECTORY_CACHE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    lastDirectorySyncAt = payload.updatedAt;
    try {
      localStorage.setItem('directory_cache_meta', JSON.stringify({ updatedAt: payload.updatedAt, count: payload.employees.length }));
    } catch (_) { /* ignore quota */ }
    return payload;
  } catch (err) {
    console.warn('[pwa] save cache failed', err);
    // Fallback localStorage for small datasets
    try {
      localStorage.setItem('directory_cache_fallback', JSON.stringify(payload));
      lastDirectorySyncAt = payload.updatedAt;
      return payload;
    } catch (_) {
      return null;
    }
  }
}

async function loadDirectoryCache() {
  try {
    const db = await openDirectoryIdb();
    const payload = await new Promise((resolve, reject) => {
      const tx = db.transaction(DIRECTORY_IDB_STORE, 'readonly');
      const req = tx.objectStore(DIRECTORY_IDB_STORE).get(DIRECTORY_CACHE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (payload && Array.isArray(payload.employees)) return payload;
  } catch (err) {
    console.warn('[pwa] idb cache read failed', err);
  }
  try {
    const raw = localStorage.getItem('directory_cache_fallback');
    if (!raw) return null;
    const payload = JSON.parse(raw);
    if (payload && Array.isArray(payload.employees)) return payload;
  } catch (_) { /* ignore */ }
  return null;
}

async function hasDirectoryCache() {
  const cached = await loadDirectoryCache();
  return !!(cached && Array.isArray(cached.employees) && cached.employees.length >= 0 && cached.updatedAt);
}

function formatCacheTime(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString(undefined, {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function setSyncBanner(mode, updatedAt) {
  const wrap = document.getElementById('syncBanner');
  const inner = document.getElementById('syncBannerInner');
  if (!wrap || !inner) return;
  if (!mode || mode === 'live') {
    wrap.classList.add('hidden');
    inner.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  const when = formatCacheTime(updatedAt || lastDirectorySyncAt);
  if (mode === 'offline') {
    inner.className = 'mt-3 rounded-xl px-3.5 py-2.5 text-xs font-medium flex items-center justify-between gap-3 border bg-amber-50 border-amber-200 text-amber-900';
    inner.innerHTML = `<span>Offline — showing saved directory${when ? ' (updated ' + when + ')' : ''}.</span>
      <button type="button" onclick="refreshDirectoryFromNetwork({ force: true })" class="shrink-0 underline font-semibold cursor-pointer">Retry</button>`;
  } else if (mode === 'updating') {
    inner.className = 'mt-3 rounded-xl px-3.5 py-2.5 text-xs font-medium flex items-center justify-between gap-3 border bg-sky-50 border-sky-200 text-sky-900';
    inner.innerHTML = `<span>Updating directory from server…</span>`;
  } else if (mode === 'cached') {
    inner.className = 'mt-3 rounded-xl px-3.5 py-2.5 text-xs font-medium flex items-center justify-between gap-3 border bg-slate-50 border-slate-200 text-slate-700';
    inner.innerHTML = `<span>Showing saved directory${when ? ' from ' + when : ''}. Connect to office network to refresh.</span>
      <button type="button" onclick="refreshDirectoryFromNetwork({ force: true })" class="shrink-0 underline font-semibold cursor-pointer">Refresh</button>`;
  }
}

function applyDirectoryData(employees, tree, source) {
  EMPLOYEES = Array.isArray(employees) ? employees : [];
  DIRECTORY_TREE = Array.isArray(tree) ? tree : [];
  directoryDataSource = source || 'live';
  countryColorIndex.clear();
  invalidateWorksForLabelsCache();
  filtered = [...EMPLOYEES];
  ensureDirectoryUiBound();
  populateFilters();
  renderStationStrip();
  updateSelectedStation();
  applyFilters();
  const badge = document.getElementById('totalBadge');
  if (badge) badge.textContent = `${EMPLOYEES.length} employees`;
}

function ensureDirectoryUiBound() {
  if (directoryUiReady) return;
  directoryUiReady = true;
  const search = document.getElementById('searchInput');
  const branch = document.getElementById('branchFilter');
  const dept = document.getElementById('deptFilter');
  const works = document.getElementById('worksForFilter');
  if (search) search.addEventListener('input', applyFilters);
  if (branch) branch.addEventListener('change', () => {
    selectCountry(document.getElementById('branchFilter').value || '');
  });
  if (dept) dept.addEventListener('change', applyFilters);
  if (works) works.addEventListener('change', applyFilters);
}

async function init() {
  const allowed = await ensureDirectoryAccess();
  if (!allowed) return;
  await loadDirectoryData();
  startDirectoryAutoSync();
}

async function loadDirectoryData(options = {}) {
  const silent = !!options.silent;
  const background = !!options.background;
  if (getDirectoryAccessToken() && isDirectorySessionExpired()) {
    if (background || silent) {
      const cached = await loadDirectoryCache();
      if (cached) {
        lastDirectorySyncAt = cached.updatedAt || 0;
        applyDirectoryData(cached.employees, cached.tree, 'cache');
        setSyncBanner(navigator.onLine ? 'cached' : 'offline', cached.updatedAt);
        return true;
      }
    }
    lockDirectoryForPasscode();
    return false;
  }

  // Prefer live network; fall back to IndexedDB/local cache
  const online = typeof navigator.onLine === 'boolean' ? navigator.onLine : true;
  if (!online) {
    const cached = await loadDirectoryCache();
    if (cached) {
      lastDirectorySyncAt = cached.updatedAt || 0;
      applyDirectoryData(cached.employees, cached.tree, 'cache');
      setSyncBanner('offline', cached.updatedAt);
      return true;
    }
    if (!silent) {
      applyDirectoryData([], [], 'none');
      setSyncBanner('offline', 0);
    }
    return false;
  }

  if (!silent && directoryDataSource === 'cache') setSyncBanner('updating', lastDirectorySyncAt);

  try {
    const headers = directoryFetchHeaders();
    const [empRes, treeRes] = await Promise.all([
      fetch('/api/employees', { headers, cache: 'no-store' }),
      fetch('/api/directory-tree', { headers, cache: 'no-store' }),
    ]);
    if (empRes.status === 403 || treeRes.status === 403) {
      const cached = await loadDirectoryCache();
      if (cached) {
        lastDirectorySyncAt = cached.updatedAt || 0;
        applyDirectoryData(cached.employees, cached.tree, 'cache');
        setSyncBanner('cached', cached.updatedAt);
        return true;
      }
      lockDirectoryForPasscode((await empRes.json().catch(() => ({}))).clientIp);
      return false;
    }
    if (empRes.status === 503 || treeRes.status === 503) {
      throw new Error('Offline response from service worker');
    }
    if (!empRes.ok || !treeRes.ok) {
      throw new Error('Directory API error');
    }
    const employees = await empRes.json();
    const tree = await treeRes.json();
    if (!Array.isArray(employees) || !Array.isArray(tree)) {
      throw new Error('Invalid directory payload');
    }
    applyDirectoryData(employees, tree, 'live');
    await saveDirectoryCache(employees, tree);
    setSyncBanner('live');
    return true;
  } catch (err) {
    console.warn('[pwa] live directory fetch failed', err);
    const cached = await loadDirectoryCache();
    if (cached) {
      lastDirectorySyncAt = cached.updatedAt || 0;
      applyDirectoryData(cached.employees, cached.tree, 'cache');
      setSyncBanner(online ? 'cached' : 'offline', cached.updatedAt);
      return true;
    }
    if (!silent && !background) {
      applyDirectoryData([], [], 'none');
      setSyncBanner('offline', 0);
    }
    return false;
  }
}

async function refreshDirectoryFromNetwork(options = {}) {
  if (directoryFetchInFlight) return directoryFetchInFlight;
  const force = !!options.force;
  if (!force && typeof navigator.onLine === 'boolean' && !navigator.onLine) return false;
  directoryFetchInFlight = loadDirectoryData({
    silent: !force,
    background: options.background !== undefined ? !!options.background : false,
  }).finally(() => { directoryFetchInFlight = null; });
  return directoryFetchInFlight;
}

function startDirectoryAutoSync() {
  if (directorySyncTimer) return;
  window.addEventListener('online', () => {
    setSyncBanner('updating', lastDirectorySyncAt);
    refreshDirectoryFromNetwork({ force: true, background: true });
  });
  window.addEventListener('offline', async () => {
    const cached = await loadDirectoryCache();
    if (cached) setSyncBanner('offline', cached.updatedAt);
    else setSyncBanner('offline', 0);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine) {
      refreshDirectoryFromNetwork({ force: false, background: true });
    }
  });
  // Periodic refresh while tab is open and online
  directorySyncTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && navigator.onLine) {
      refreshDirectoryFromNetwork({ force: false, background: true });
    }
  }, 60 * 1000);
}

function getDirectoryAccessToken() {
  return localStorage.getItem('directory_access_token') || '';
}

function getTokenExpiryMs(token) {
  try {
    const part = token.split('.')[1];
    if (!part) return 0;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json);
    return payload.exp ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function getStoredAccessExpiryMs() {
  const stored = parseInt(localStorage.getItem('directory_access_expires_at') || '0', 10);
  if (stored) return stored;
  const token = getDirectoryAccessToken();
  return token ? getTokenExpiryMs(token) : 0;
}

function isDirectorySessionExpired() {
  const token = getDirectoryAccessToken();
  if (!token) return false;
  const exp = getStoredAccessExpiryMs();
  if (!exp) return false;
  return Date.now() >= exp;
}

function clearDirectorySession() {
  localStorage.removeItem('directory_access_token');
  localStorage.removeItem('directory_access_expires_at');
  stopAccessWatch();
}

function stopAccessWatch() {
  if (accessWatchTimer) {
    clearInterval(accessWatchTimer);
    accessWatchTimer = null;
  }
}

function startAccessWatch() {
  stopAccessWatch();
  if (!getDirectoryAccessToken()) return;
  accessWatchTimer = setInterval(() => {
    if (!getDirectoryAccessToken()) {
      stopAccessWatch();
      return;
    }
    if (isDirectorySessionExpired()) {
      lockDirectoryForPasscode(document.getElementById('accessGateIp')?.textContent);
    }
  }, 1000);
}

function lockDirectoryForPasscode(clientIp) {
  clearDirectorySession();
  EMPLOYEES = [];
  DIRECTORY_TREE = [];
  filtered = [];
  selectedCountry = '';
  selectedStateId = null;
  selectedLocationId = null;
  const grid = document.getElementById('employeeGrid');
  if (grid) grid.innerHTML = '';
  const strip = document.getElementById('stationStrip');
  if (strip) strip.innerHTML = '';
  const stationBox = document.getElementById('selectedStationBox');
  if (stationBox) stationBox.classList.add('hidden');
  const badge = document.getElementById('totalBadge');
  if (badge) badge.textContent = '';
  showAccessGate(clientIp, { officeIpOnly: false });
  const btn = document.getElementById('accessGateBtn');
  if (btn) btn.disabled = false;
  const input = document.getElementById('accessGateInput');
  if (input) {
    input.value = '';
    setTimeout(() => input.focus(), 50);
  }
}

function normalizeClientIp(ip) {
  let v = String(ip || '').trim();
  if (!v) return '';
  const zoneIdx = v.indexOf('%');
  if (zoneIdx !== -1) v = v.slice(0, zoneIdx);
  const bracket = v.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracket) v = bracket[1];
  v = v.replace(/^::ffff:/i, '');
  const v4Port = v.match(/^((?:\d{1,3}\.){3}\d{1,3}):(\d+)$/);
  if (v4Port) v = v4Port[1];
  return v.trim();
}

function directoryFetchHeaders() {
  const headers = {};
  const dirToken = getDirectoryAccessToken();
  if (dirToken) headers['X-Directory-Access'] = dirToken;
  const adminToken = localStorage.getItem('token') || sessionStorage.getItem('token');
  if (adminToken) headers['Authorization'] = 'Bearer ' + adminToken;
  // Browser ISP IP(s) — used for office whitelist (must match gate display)
  const ips = browserPublicIps.length ? browserPublicIps : (browserPublicIp ? [browserPublicIp] : []);
  const cleanIps = ips.map(normalizeClientIp).filter(Boolean);
  if (cleanIps.length) {
    headers['X-Client-Public-Ip'] = cleanIps[0];
    if (cleanIps.length > 1) headers['X-Client-Public-Ips'] = cleanIps.join(',');
  }
  if (browserLocalIp) headers['X-Client-Local-Ip'] = browserLocalIp;
  return headers;
}

let browserPublicIp = normalizeClientIp(sessionStorage.getItem('browserPublicIp') || '');
let browserPublicIps = [];
try {
  browserPublicIps = JSON.parse(sessionStorage.getItem('browserPublicIps') || '[]').map(normalizeClientIp).filter(Boolean);
} catch (_) {
  browserPublicIps = browserPublicIp ? [browserPublicIp] : [];
}
let browserLocalIp = sessionStorage.getItem('browserLocalIp') || '';

function isLanIpv4(ip) {
  return /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(String(ip || ''));
}

async function detectBrowserLocalIp() {
  if (browserLocalIp && isLanIpv4(browserLocalIp)) return browserLocalIp;
  const found = new Set();
  const tryPc = async (iceServers) => {
    try {
      const pc = new RTCPeerConnection({ iceServers });
      pc.createDataChannel('');
      await new Promise((resolve) => {
        const done = () => { try { pc.close(); } catch (_) {} resolve(); };
        const timer = setTimeout(done, 2000);
        pc.onicecandidate = (e) => {
          if (!e || !e.candidate) {
            clearTimeout(timer);
            done();
            return;
          }
          const c = e.candidate;
          if (c.address && /^\d+\.\d+\.\d+\.\d+$/.test(c.address)) found.add(c.address);
          const m = String(c.candidate || '').match(/([0-9]{1,3}(?:\.[0-9]{1,3}){3})/);
          if (m) found.add(m[1]);
        };
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(done);
      });
    } catch (_) { /* ignore */ }
  };
  await tryPc([]);
  if (![...found].some(isLanIpv4)) {
    await tryPc([{ urls: 'stun:stun.l.google.com:19302' }]);
  }
  const list = [...found].filter((ip) => ip && !ip.startsWith('127.') && ip !== '0.0.0.0');
  const lan = list.find(isLanIpv4) || '';
  if (lan) {
    browserLocalIp = lan;
    sessionStorage.setItem('browserLocalIp', lan);
  }
  return browserLocalIp;
}

async function detectBrowserPublicIp(forceRefresh = false) {
  const found = new Set();
  if (!forceRefresh && browserPublicIp) found.add(normalizeClientIp(browserPublicIp));
  browserPublicIps.forEach((ip) => { if (ip) found.add(normalizeClientIp(ip)); });

  const urls = [
    'https://api.ipify.org?format=json',
    'https://api64.ipify.org?format=json',
  ];
  for (const url of urls) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(url + (url.includes('?') ? '&' : '?') + '_=' + Date.now(), {
        signal: ctrl.signal,
        cache: 'no-store',
      });
      clearTimeout(t);
      if (!res.ok) continue;
      const data = await res.json();
      const ip = normalizeClientIp(String(data.ip || '').trim());
      if (ip) found.add(ip);
    } catch (_) { /* try next */ }
  }

  // Same-origin fallback when ipify is blocked (Firefox Strict, ad-blockers, etc.)
  if (!found.size) {
    try {
      const res = await fetch('/api/access/my-ip?_=' + Date.now(), { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        const ip = normalizeClientIp(String(data.ip || '').trim());
        if (ip) found.add(ip);
      }
    } catch (_) { /* ignore */ }
  }

  const list = [...found].filter(Boolean);
  if (list.length) {
    const v4 = list.find((ip) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip));
    browserPublicIp = v4 || list[0];
    browserPublicIps = list;
    sessionStorage.setItem('browserPublicIp', browserPublicIp);
    sessionStorage.setItem('browserPublicIps', JSON.stringify(list));
    return browserPublicIp;
  }
  return browserPublicIp || sessionStorage.getItem('browserPublicIp') || '';
}

async function detectBrowserIps(forceRefresh = false) {
  await Promise.all([detectBrowserPublicIp(forceRefresh), detectBrowserLocalIp()]);
}

function pickDisplayIp(serverIp, browserIp) {
  const b = normalizeClientIp(browserIp);
  const s = normalizeClientIp(serverIp);
  if (b && b !== '…') return b;
  if (s && s !== '…' && !/^127\.|^::1|^192\.168\.|^10\./.test(s)) return s;
  return b || s || '…';
}

function showAccessGate(clientIp, options = {}) {
  const officeIpOnly = options.officeIpOnly === true;
  const browserIpMissing = options.browserIpMissing === true;
  const gate = document.getElementById('accessGate');
  const shell = document.getElementById('appShell');
  const form = document.getElementById('accessGateForm');
  const officeOnly = document.getElementById('accessGateOfficeOnly');
  const subtitle = document.getElementById('accessGateSubtitle');
  const err = document.getElementById('accessGateError');
  if (shell) shell.classList.add('hidden');
  if (gate) gate.classList.remove('hidden');
  if (form) form.classList.toggle('hidden', officeIpOnly);
  if (officeOnly) officeOnly.classList.toggle('hidden', !officeIpOnly);
  if (subtitle) {
    if (browserIpMissing) {
      subtitle.textContent = 'Could not detect your network IP in this browser. If you use Firefox Strict privacy or an ad-blocker, switch to Standard mode or allow this site, then refresh.';
    } else {
      subtitle.textContent = officeIpOnly
        ? 'Your IP is not on the allowed office list. Ask admin to add the IP shown below.'
        : 'You are outside the office network. Enter the passcode to continue.';
    }
    subtitle.classList.toggle('hidden', false);
  }
  if (err) err.classList.add('hidden');
  const shown = pickDisplayIp(clientIp, browserPublicIp);
  if (shown && shown !== '…') document.getElementById('accessGateIp').textContent = shown;
}

function hideAccessGate() {
  const gate = document.getElementById('accessGate');
  const shell = document.getElementById('appShell');
  if (gate) gate.classList.add('hidden');
  if (shell) shell.classList.remove('hidden');
}

async function ensureDirectoryAccess() {
  try {
    if (getDirectoryAccessToken() && isDirectorySessionExpired()) {
      clearDirectorySession();
    }
    await detectBrowserIps(true);
    const res = await fetch('/api/access/check', { headers: directoryFetchHeaders(), cache: 'no-store' });
    let data = {};
    try { data = await res.json(); } catch (_) { data = {}; }
    if (res.status === 503 || data.offline) {
      // Offline via SW / network — allow cached directory
      if (await hasDirectoryCache()) {
        hideAccessGate();
        stopAccessWatch();
        return true;
      }
      showAccessGate(browserPublicIp || '…', { officeIpOnly: false });
      const err = document.getElementById('accessGateError');
      if (err) {
        err.textContent = 'You are offline. Connect once to unlock, or reopen after a previous successful visit.';
        err.classList.remove('hidden');
      }
      stopAccessWatch();
      return false;
    }
    const shownIp = pickDisplayIp(data.clientIp, browserPublicIp);
    document.getElementById('accessGateIp').textContent = shownIp;
    if (data.allowed) {
      hideAccessGate();
      if (data.reason === 'passcode' && getDirectoryAccessToken()) startAccessWatch();
      else stopAccessWatch();
      return true;
    }
    // Outside office network but we have a saved copy from a previous office visit
    if (await hasDirectoryCache()) {
      hideAccessGate();
      stopAccessWatch();
      return true;
    }
    showAccessGate(shownIp, {
      officeIpOnly: data.officeIpOnly === true,
      browserIpMissing: data.browserIpMissing === true,
    });
    stopAccessWatch();
    return false;
  } catch {
    // Network hard-fail: use local cache if available
    if (await hasDirectoryCache()) {
      hideAccessGate();
      stopAccessWatch();
      return true;
    }
    showAccessGate(browserPublicIp || '…', { officeIpOnly: false });
    const err = document.getElementById('accessGateError');
    if (err) {
      err.textContent = 'Cannot reach server. Connect to the internet to unlock the directory.';
      err.classList.remove('hidden');
    }
    stopAccessWatch();
    return false;
  }
}

async function submitAccessPasscode(e) {
  e.preventDefault();
  const input = document.getElementById('accessGateInput');
  const err = document.getElementById('accessGateError');
  const btn = document.getElementById('accessGateBtn');
  err.classList.add('hidden');
  btn.disabled = true;
  try {
    await detectBrowserIps();
    const res = await fetch('/api/access/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...directoryFetchHeaders() },
      body: JSON.stringify({ passcode: input.value }),
    });
    const data = await res.json();
    if (!res.ok) {
      err.textContent = data.error || 'Incorrect passcode';
      err.classList.remove('hidden');
      btn.disabled = false;
      return;
    }
    if (data.token) {
      localStorage.setItem('directory_access_token', data.token);
      const sec = Number(data.expiresInSeconds) || 0;
      const expMs = sec > 0 ? (Date.now() + sec * 1000) : getTokenExpiryMs(data.token);
      if (expMs) localStorage.setItem('directory_access_expires_at', String(expMs));
      startAccessWatch();
    }
    hideAccessGate();
    await loadDirectoryData();
    startDirectoryAutoSync();
    btn.disabled = false;
  } catch {
    err.textContent = 'Network error';
    err.classList.remove('hidden');
    btn.disabled = false;
  }
}

function stationTypeLabel(t) {
  if (t === 'internet') return 'Internet';
  if (t === 'both') return 'Tel + Internet';
  return 'Tel';
}

function normPlaceName(value) {
  return String(value || '').trim().toLowerCase();
}

function addWorksForLabel(labels, raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'Main' || /^none$/i.test(s) || s === '—') return;
  labels.add(s);
}

let worksForLabelsCacheKey = '';
let worksForLabelsCache = null;

/** Names that count as “working for” a country (country, states, sites, cities, station names). */
function worksForLabelsForCountry(countryName) {
  const country = String(countryName || '').trim();
  if (!country) return new Set();
  if (worksForLabelsCacheKey === country && worksForLabelsCache) return worksForLabelsCache;

  const labels = new Set();
  const countryNorm = normPlaceName(country);
  addWorksForLabel(labels, country);

  for (const state of statesForCountry(country)) {
    addWorksForLabel(labels, state.name);
    for (const loc of locationsForState(state)) {
      addWorksForLabel(labels, loc.name);
      addWorksForLabel(labels, loc.city);
      for (const p of loc.phones || []) {
        addWorksForLabel(labels, p.station_name);
        addWorksForLabel(labels, p.branch);
      }
    }
  }

  const localNorm = new Set();
  for (const emp of EMPLOYEES) {
    if (normPlaceName(emp.branch) !== countryNorm) continue;
    for (const field of [emp.station_name, emp.location_name, emp.location_city, emp.state_name]) {
      addWorksForLabel(labels, field);
      const n = normPlaceName(field);
      if (n) localNorm.add(n);
    }
  }

  for (const label of labels) {
    const n = normPlaceName(label);
    if (n) localNorm.add(n);
  }
  for (const emp of EMPLOYEES) {
    const wf = String(emp.works_for_station || '').trim();
    if (!wf) continue;
    if (localNorm.has(normPlaceName(wf))) addWorksForLabel(labels, wf);
  }

  worksForLabelsCacheKey = country;
  worksForLabelsCache = labels;
  return labels;
}

function invalidateWorksForLabelsCache() {
  worksForLabelsCacheKey = '';
  worksForLabelsCache = null;
}

function employeeMatchesCountryFilter(emp, countryName, labelsForCountry) {
  const country = String(countryName || '').trim();
  if (!country) return true;
  if (normPlaceName(emp.branch) === normPlaceName(country)) return true;
  const wf = String(emp.works_for_station || '').trim();
  if (!wf) return false;
  const wfLower = normPlaceName(wf);
  const labels = labelsForCountry || worksForLabelsForCountry(country);
  for (const label of labels) {
    if (normPlaceName(label) === wfLower) return true;
  }
  return false;
}

function selectCountry(country) {
  const next = String(country || '').trim();
  if (next && selectedCountry === next) {
    selectedCountry = '';
    selectedStateId = null;
    selectedLocationId = null;
    document.getElementById('branchFilter').value = '';
    applyFilters();
    return;
  }
  selectedCountry = next;
  selectedStateId = null;
  selectedLocationId = null;
  document.getElementById('branchFilter').value = selectedCountry;
  applyFilters();
}

function selectState(stateId) {
  selectedStateId = stateId;
  selectedLocationId = null;
  const state = activeState();
  const locs = locationsForState(state);
  if (locs.length === 1) selectedLocationId = locs[0].id;
  applyFilters();
}

function selectLocation(locationId) {
  selectedLocationId = locationId;
  applyFilters();
}

function renderStationStrip() {
  const wrap = document.getElementById('stationStripWrap');
  const strip = document.getElementById('stationStrip');
  if (!wrap || !strip) return;
  strip.innerHTML = '';
  const withSites = DIRECTORY_TREE.filter(c => (c.states || []).some(s => (s.locations || []).length));
  if (!withSites.length) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  withSites.forEach(c => {
    const color = getBranchColor(c.name);
    const isActive = selectedCountry === c.name;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'inline-flex items-center gap-1.5 sm:gap-2 px-3 py-2 sm:px-4 sm:py-2.5 rounded-lg sm:rounded-xl text-xs sm:text-sm font-semibold border transition-all cursor-pointer shrink-0 snap-start whitespace-nowrap' +
      (isActive ? ' ring-2 ring-brand-600/30 border-brand-600' : ' border-transparent hover:ring-1 hover:ring-black/10');
    if (isActive) {
      chip.style.backgroundColor = '#296F35';
      chip.style.color = '#ffffff';
    } else {
      chip.style.backgroundColor = color.bg;
      chip.style.color = color.text;
    }
    const locCount = allLocationsForCountry(c.name);
    const multiState = countryNeedsStatePicker(c.name);
    const hint = !multiState && locCount > 1 ? `${locCount} sites` : '';
    chip.innerHTML = `<span class="font-semibold">${c.name}</span>${hint ? `<span class="opacity-80">${hint}</span>` : ''}`;
    chip.onclick = () => selectCountry(c.name);
    strip.appendChild(chip);
  });
}

function cardButtonHtml(opts) {
  const { id, title, subtitle, phone, active, onClick } = opts;
  return `<button type="button" onclick="${onClick}"
    class="text-left rounded-xl sm:rounded-2xl border p-3 sm:p-4 transition-all cursor-pointer ${
      active
        ? 'bg-brand-600 text-white border-brand-600 shadow-md ring-2 ring-brand-600/30'
        : 'bg-white text-slate-800 border-brand-200 hover:border-brand-400 hover:shadow-sm'
    }">
    <p class="font-bold text-sm">${title}</p>
    ${subtitle ? `<p class="text-xs mt-1 ${active ? 'text-white/80' : 'text-slate-400'}">${subtitle}</p>` : ''}
    ${phone ? `<p class="font-mono text-xs mt-2 ${active ? 'text-white/90' : 'text-brand-700'}">${cleanNum(phone)}</p>` : ''}
  </button>`;
}

function updateSelectedStation() {
  const box = document.getElementById('selectedStationBox');
  const content = document.getElementById('selectedStationContent');
  if (!box || !content) return;

  if (!selectedCountry) {
    box.classList.add('hidden');
    content.innerHTML = '';
    return;
  }

  if (isCeoCountry(selectedCountry)) {
    box.classList.add('hidden');
    content.innerHTML = '';
    return;
  }

  const needStates = countryNeedsStatePicker(selectedCountry);
  const states = statesForCountry(selectedCountry).filter(s => (s.locations || []).length);
  if (!states.length) {
    box.classList.add('hidden');
    content.innerHTML = '';
    return;
  }

  box.classList.remove('hidden');
  let html = '';

  if (needStates) {
    html += `
      <p class="text-xs text-slate-500 mb-3">Choose a state in <span class="font-semibold text-slate-700">${selectedCountry}</span>:</p>
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 mb-4">
        ${states.map(s => cardButtonHtml({
          id: s.id,
          title: s.name,
          subtitle: `${(s.locations || []).length} site${(s.locations || []).length === 1 ? '' : 's'}`,
          phone: '',
          active: selectedStateId === s.id,
          onClick: `selectState(${s.id})`,
        })).join('')}
      </div>`;
    if (!selectedStateId) {
      html += `<p class="text-sm text-slate-500">Select a state to see companies.</p>`;
      content.innerHTML = html;
      return;
    }
  }

  const state = activeState();
  const locs = locationsForState(state);
  const multiLoc = locs.length > 1;
  const active = activeLocation();

  if (multiLoc) {
    html += `
      <p class="text-xs text-slate-500 mb-3">Choose a company${state && state.name !== 'Main' ? ` in <span class="font-semibold text-slate-700">${state.name}</span>` : ''}:</p>
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 mb-4">
        ${locs.map(l => {
          const phone = (l.phones && l.phones[0]) ? l.phones[0].phone : '';
          return cardButtonHtml({
            id: l.id,
            title: l.name,
            subtitle: l.city || '',
            phone,
            active: selectedLocationId === l.id,
            onClick: `selectLocation(${l.id})`,
          });
        }).join('')}
      </div>`;
  }

  if (!active) {
    html += `<p class="text-sm text-slate-500">Select a company above to see address, phones, and staff.</p>`;
    content.innerHTML = html;
    return;
  }

  const phones = active.phones || [];
  const titleParts = placeLabelParts(selectedCountry, state && state.name, active.name);
  html += `
    <div class="w-full space-y-3 rounded-2xl border border-brand-200 bg-white/80 p-4">
      <div class="flex flex-wrap items-center gap-3">
        <span class="font-bold text-brand-800 text-sm">${titleParts.join(' — ')}</span>
        ${phones.map(s => `
          <span class="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-brand-50 border border-brand-200 text-sm">
            <span class="text-[10px] font-bold uppercase tracking-wider text-brand-600">${stationTypeLabel(s.number_type)}</span>
            ${s.label ? `<span class="text-slate-400 text-xs">${s.label}</span>` : ''}
            <a href="tel:${String(s.phone).replace(/[\s.]/g,'')}" class="font-mono font-bold text-brand-700 hover:underline">${cleanNum(s.phone)}</a>
          </span>`).join('')}
      </div>
      ${(active.address || active.maps_url) ? `
      <div class="flex flex-wrap items-start gap-3 text-sm">
        ${active.address ? `<p class="text-slate-600 flex-1 min-w-[200px]"><span class="text-[10px] font-bold uppercase tracking-wider text-brand-600 block mb-0.5">Address</span>${active.address}</p>` : ''}
        ${active.maps_url ? `<a href="${active.maps_url}" target="_blank" rel="noopener" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-brand-200 text-brand-700 font-semibold hover:bg-brand-50 shrink-0">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
          Open in Google Maps
        </a>` : ''}
      </div>` : ''}
    </div>`;
  content.innerHTML = html;
}

function populateFilters() {
  const countries = [...new Set([
    ...DIRECTORY_TREE.map(b => b.name),
    ...EMPLOYEES.map(e => e.branch),
  ])].filter(Boolean).sort();
  const depts = [...new Set(EMPLOYEES.map(e => e.dept))].filter(Boolean).sort();
  const worksFor = [...new Set(EMPLOYEES.map(e => e.works_for_station).filter(Boolean))].sort();

  const bf = document.getElementById('branchFilter');
  bf.innerHTML = '<option value="">All Countries</option>';
  countries.forEach(b => { const o = document.createElement('option'); o.value = b; o.textContent = b; bf.appendChild(o); });

  const df = document.getElementById('deptFilter');
  df.innerHTML = '<option value="">All Departments</option>';
  depts.forEach(d => { const o = document.createElement('option'); o.value = d; o.textContent = d; df.appendChild(o); });

  const wf = document.getElementById('worksForFilter');
  if (wf) {
    const cur = wf.value;
    wf.innerHTML = '<option value="">Works for: Any</option>';
    worksFor.forEach(w => { const o = document.createElement('option'); o.value = w; o.textContent = w; wf.appendChild(o); });
    if (cur && [...wf.options].some(o => o.value === cur)) wf.value = cur;
  }
}

function applyFilters() {
  const q = document.getElementById('searchInput').value.toLowerCase().trim();
  const country = document.getElementById('branchFilter').value || selectedCountry;
  selectedCountry = country;
  const dept = document.getElementById('deptFilter').value;
  const worksFor = document.getElementById('worksForFilter')?.value || '';
  const state = activeState();
  const active = activeLocation();
  const needStates = countryNeedsStatePicker(country);
  const locsInState = state ? locationsForState(state) : [];
  const multiLoc = locsInState.length > 1;
  const countryWorksForLabels = country ? worksForLabelsForCountry(country) : null;

  filtered = EMPLOYEES.filter(e => {
    const matchCountry = employeeMatchesCountryFilter(e, country, countryWorksForLabels);
    const matchDept = !dept || e.dept === dept;
    const matchWorksFor = !worksFor || e.works_for_station === worksFor;
    if (!matchCountry || !matchDept || !matchWorksFor) return false;
    if (selectedStateId) {
      if (e.state_id != null && Number(e.state_id) !== Number(selectedStateId)) return false;
      if (e.state_id == null && state && e.state_name && e.state_name !== state.name) return false;
    }
    if (selectedLocationId && e.location_id != null && Number(e.location_id) !== Number(selectedLocationId)) return false;
    if (!q) return true;
    const baseMatch = [e.name, e.email, e.dept, e.branch, e.state_name, e.station_name, e.location_name, e.works_for_station].some(f => f && String(f).toLowerCase().includes(q));
    if (baseMatch) return true;
    return getNumbers(e).some(n =>
      [n.ext, n.mobile, n.sd, n.sdNo, n.label].some(f => f && String(f).toLowerCase().includes(q))
    );
  });

  renderGrid(filtered);
  renderStationStrip();
  updateSelectedStation();

  const count = document.getElementById('resultCount');
  count.textContent = filtered.length < EMPLOYEES.length
    ? `Showing ${filtered.length} of ${EMPLOYEES.length} employees`
    : `Showing all ${EMPLOYEES.length} employees`;
}

function clearFilters() {
  document.getElementById('searchInput').value = '';
  document.getElementById('branchFilter').value = '';
  document.getElementById('deptFilter').value = '';
  const wf = document.getElementById('worksForFilter');
  if (wf) wf.value = '';
  selectedCountry = '';
  selectedStateId = null;
  selectedLocationId = null;
  applyFilters();
}

function renderCardContact(numbers) {
  const primary = numbers[0] || {};
  const tel = primary.mobile ? primary.mobile.replace(/[\s.]/g, '') : '';
  const ext = primary.ext ? cleanNum(primary.ext) : '';
  const mobile = primary.mobile ? cleanNum(primary.mobile) : '';
  const metaParts = [];
  if (primary.sd) metaParts.push(`DL ${cleanNum(primary.sd)}`);
  if (primary.sdNo) metaParts.push(`SD ${cleanNum(primary.sdNo)}`);
  let metaLine = metaParts.join(' · ');
  if (!metaLine && numbers.length > 1) {
    metaLine = `${numbers.length} extensions · tap to view all`;
  } else if (numbers.length > 1) {
    metaLine += ` · +${numbers.length - 1} more`;
  }
  if (!ext && !mobile && !metaLine) metaLine = 'No contact details';

  const extLabel = numbers.length > 1 ? (primary.label || 'Ext 1') : 'Extension';

  return `
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-400">${ext || mobile ? extLabel : 'Contact'}</p>
        <p class="font-mono text-base sm:text-lg font-bold text-slate-900 leading-none mt-1">${ext || mobile || '—'}</p>
      </div>
      ${mobile && ext ? `
        <a href="tel:${tel}" onclick="event.stopPropagation()" class="shrink-0 text-right group/mobile">
          <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Mobile</p>
          <p class="text-xs sm:text-sm font-medium text-brand-600 group-hover/mobile:text-brand-700 leading-tight mt-1">${mobile}</p>
        </a>` : ''}
    </div>
    <p class="text-[11px] text-slate-500 mt-2 min-h-[1rem] leading-snug line-clamp-2">${metaLine || '&nbsp;'}</p>`;
}

function renderGrid(data) {
  const grid  = document.getElementById('employeeGrid');
  const empty = document.getElementById('emptyState');
  grid.innerHTML = '';

  if (!data.length) { empty.classList.remove('hidden'); return; }
  empty.classList.add('hidden');

  data.forEach(emp => {
    const c       = getBranchColor(emp.branch);
    const numbers = getNumbers(emp);
    const isMulti = numbers.length > 1;
    const initials = emp.name.split(/[\s,]+/).filter(Boolean).slice(0,2).map(w=>w[0].toUpperCase()).join('');
    const locLabel = emp.location_name && emp.location_name !== 'Main' ? emp.location_name : (emp.station_name && emp.station_name !== 'Main' ? emp.station_name : '');
    const badgeParts = placeLabelParts(emp.branch, emp.state_name, locLabel);

    const badgeLabel = badgeParts.join(' · ');

    const card = document.createElement('div');
    card.className = 'emp-card bg-white rounded-xl sm:rounded-2xl border border-slate-200/90 p-4 sm:p-5 card-hover shadow-sm hover:border-brand-200/80 hover:shadow-md active:scale-[0.995] transition-all';
    card.onclick = () => openModal(emp);

    card.innerHTML = `
      <div class="emp-card-header flex items-start gap-3">
        <div class="w-10 h-10 sm:w-11 sm:h-11 rounded-xl flex items-center justify-center text-sm font-bold flex-shrink-0 relative ring-2 ring-white shadow-sm" style="background-color:${c.bg};color:${c.text}">
          ${initials}
          ${isMulti ? `<span class="absolute -top-1 -right-1 w-4 h-4 bg-brand-600 text-white rounded-full flex items-center justify-center text-[9px] font-bold leading-none ring-2 ring-white">${numbers.length}</span>` : ''}
        </div>
        <div class="min-w-0 flex-1 pt-0.5">
          <p class="font-semibold text-slate-900 text-sm sm:text-[15px] leading-snug line-clamp-2">${emp.name}</p>
          <p class="text-xs text-slate-500 mt-1 line-clamp-2 leading-snug">${emp.dept}${emp.works_for_station ? ` · <span class="text-amber-700 font-medium">→ ${emp.works_for_station}</span>` : ''}</p>
        </div>
      </div>
      <div class="emp-card-body">${renderCardContact(numbers)}</div>
      <div class="emp-card-footer min-w-0">
        <span class="emp-card-badge" title="${badgeLabel}">${badgeLabel}</span>
      </div>`;
    grid.appendChild(card);
  });
}

let currentModalEmployee = null;

const employeePhotoCache = new Map();

async function employeePhotoUrl(email) {
  const key = String(email || '').trim().toLowerCase();
  if (!key) return '';
  if (employeePhotoCache.has(key)) return employeePhotoCache.get(key);
  let url = '';
  try {
    const res = await fetch('/api/employee-photo?email=' + encodeURIComponent(key), {
      headers: directoryFetchHeaders(),
      cache: 'force-cache',
    });
    if (res.ok) {
      const blob = await res.blob();
      if (blob && blob.size) url = URL.createObjectURL(blob);
    }
  } catch (e) { /* no photo: keep initials */ }
  employeePhotoCache.set(key, url);
  return url;
}

// Show the Outlook photo in the opened card. Falls back to the initials.
async function showEmployeePhoto(emp) {
  const box = document.getElementById('modalAvatar');
  if (!box || !emp || !emp.email) return;
  const url = await employeePhotoUrl(emp.email);
  if (!url || currentModalEmployee !== emp) return;
  const img = document.createElement('img');
  img.src = url;
  img.alt = '';
  img.className = 'absolute inset-0 w-full h-full object-cover';
  box.textContent = '';
  box.appendChild(img);
}

function telHref(value) {
  return 'tel:' + String(value || '').replace(/[\s.\-()]/g, '');
}

function firstDialNumber(numbers) {
  for (const n of numbers) {
    const v = n.mobile || n.sd || n.ext;
    if (v) return v;
  }
  return '';
}

function contactLines(emp) {
  const numbers = getNumbers(emp);
  const lines = [];
  numbers.forEach((n, i) => {
    const group = numbers.length > 1 ? (n.label || 'Line ' + (i + 1)) : '';
    if (n.ext) lines.push({ group, name: 'Extension', value: cleanNum(n.ext), href: '' });
    if (n.mobile) lines.push({ group, name: 'Mobile', value: cleanNum(n.mobile), href: telHref(n.mobile) });
    if (n.sd) lines.push({ group, name: 'Direct line', value: cleanNum(n.sd), href: telHref(n.sd) });
    if (n.sdNo) lines.push({ group, name: 'Speed dial', value: cleanNum(n.sdNo), href: '' });
  });
  return lines;
}

function contactLinesText(emp) {
  const parts = [emp.name];
  const sub = [emp.dept, emp.works_for_station].filter(Boolean).join(' · ');
  if (sub) parts.push(sub);
  contactLines(emp).forEach(l => parts.push(`${l.name}: ${l.value}`));
  if (emp.email) parts.push(`Email: ${emp.email}`);
  return parts.join('\n');
}

function contactVCard(emp) {
  const esc = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const numbers = getNumbers(emp);
  const out = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${esc(emp.name)}`, `N:${esc(emp.name)};;;;`];
  if (emp.works_for_station) out.push(`ORG:${esc(emp.works_for_station)}`);
  if (emp.dept) out.push(`TITLE:${esc(emp.dept)}`);
  if (emp.email) out.push(`EMAIL;TYPE=WORK:${esc(emp.email)}`);
  numbers.forEach(n => {
    if (n.mobile) out.push(`TEL;TYPE=CELL:${esc(n.mobile)}`);
    if (n.sd) out.push(`TEL;TYPE=WORK,VOICE:${esc(n.sd)}`);
    if (n.ext) out.push(`TEL;TYPE=WORK,VOICE:${esc(n.ext)}`);
    if (n.sdNo) out.push(`NOTE:${esc('Speed dial ' + cleanNum(n.sdNo))}`);
  });
  out.push('END:VCARD');
  return out.join('\r\n');
}

function downloadContact() {
  const emp = currentModalEmployee;
  if (!emp) return;
  const blob = new Blob([contactVCard(emp)], { type: 'text/vcard;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = String(emp.name || 'contact').replace(/[\\/:*?"<>|]/g, '').trim() + '.vcf';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function shareContact() {
  const emp = currentModalEmployee;
  if (!emp) return;
  const text = contactLinesText(emp);
  if (navigator.share) {
    try { await navigator.share({ title: emp.name, text }); } catch (e) { /* user closed */ }
    return;
  }
  try { await navigator.clipboard.writeText(text); } catch (e) { return; }
  const label = document.getElementById('shareLabel');
  if (label) {
    label.textContent = 'Copied';
    setTimeout(() => { label.textContent = 'Share'; }, 1600);
  }
}

// Open the Teams app (desktop or phone) on that person's chat.
// If the app does not open, the web chat opens in a new tab instead.
function openTeamsChat(email) {
  const value = String(email || '').trim();
  if (!value) return;
  const webUrl = 'https://teams.microsoft.com/l/chat/0/0?users=' + encodeURIComponent(value);
  const appUrl = 'msteams:/l/chat/0/0?users=' + encodeURIComponent(value);

  let win = null;
  try { win = window.open('about:blank', '_blank'); } catch (e) { win = null; }

  let appOpened = false;
  const markOpened = () => { appOpened = true; };
  document.addEventListener('visibilitychange', markOpened);
  window.addEventListener('blur', markOpened);

  setTimeout(() => {
    document.removeEventListener('visibilitychange', markOpened);
    window.removeEventListener('blur', markOpened);
    if (appOpened) {
      try { if (win) win.close(); } catch (e) { /* ignore */ }
      return;
    }
    if (win && !win.closed) {
      try { win.location.href = webUrl; return; } catch (e) { /* ignore */ }
    }
    window.location.href = webUrl;
  }, 1500);

  window.location.href = appUrl;
}

function contactIcon(kind) {
  const base = 'w-5 h-5';
  if (kind === 'call') return `<svg class="${base}" style="color:#296F35" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.948V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"/></svg>`;
  if (kind === 'teams') return `<svg class="${base}" style="color:#2563eb" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 4v-4z"/></svg>`;
  if (kind === 'email') return `<svg class="${base} text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>`;
  return `<svg class="${base} text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8.684 13.342a3 3 0 100 2.316m6.632-7.316a3 3 0 100-2.316M8.684 10.658l6.632-3.316"/><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/></svg>`;
}

function contactActionTile(kind, label, href, disabled, extra) {
  const cls = 'flex flex-col items-center justify-center gap-1.5 rounded-xl border py-3 transition-colors ' +
    (disabled
      ? 'border-slate-200 bg-slate-50 opacity-40 pointer-events-none'
      : 'border-slate-200 bg-slate-50 hover:bg-white hover:border-brand-300 cursor-pointer');
  const inner = `${contactIcon(kind)}<span id="${kind === 'share' ? 'shareLabel' : ''}" class="text-sm font-semibold text-slate-700">${label}</span>`;
  if (href && !disabled) return `<a href="${href}" ${extra || ''} class="${cls}">${inner}</a>`;
  if (disabled) return `<div class="${cls}">${inner}</div>`;
  return `<button type="button" onclick="${extra}" class="${cls}">${inner}</button>`;
}

function openModal(emp) {
  currentModalEmployee = emp;
  const c       = getBranchColor(emp.branch);
  const numbers = getNumbers(emp);
  const initials = emp.name.split(/[\s,]+/).filter(Boolean).slice(0,2).map(w=>w[0].toUpperCase()).join('');
  const locLabel = emp.location_name && emp.location_name !== 'Main' ? emp.location_name : (emp.station_name && emp.station_name !== 'Main' ? emp.station_name : '');
  const placeLine = locLabel || (emp.state_name && emp.state_name !== 'Main' ? emp.state_name : '') || emp.branch || '';
  const subLine = [emp.dept, placeLine].filter(Boolean).join(' · ');
  const dial = firstDialNumber(numbers);
  const teamsAction = emp.email ? "openTeamsChat('" + String(emp.email).replace(/['"<>]/g, '') + "')" : '';

  const rows = contactLines(emp);
  const rowsHtml = rows.length ? rows.map((r, i) => `
    ${r.group && (i === 0 || r.group !== rows[i-1].group) ? `<p class="text-[11px] font-semibold uppercase tracking-wider text-brand-600 mt-3 first:mt-0">${r.group}</p>` : ''}
    <div class="flex items-center justify-between gap-3 py-2">
      <span class="text-sm text-slate-500">${r.name}</span>
      ${r.href
        ? `<a href="${r.href}" class="font-mono text-sm sm:text-base font-semibold text-slate-900 hover:text-brand-600">${r.value}</a>`
        : `<span class="font-mono text-sm sm:text-base font-semibold text-slate-900 text-right">${r.value}</span>`}
    </div>`).join('') : '<p class="text-sm text-slate-400 py-3">No contact details</p>';

  document.getElementById('modalContent').innerHTML = `
    <div class="max-h-[90vh] overflow-y-auto">
      <div class="p-4 sm:p-5">
        <div class="flex items-start gap-3 sm:gap-4">
          <div id="modalAvatar" class="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center text-lg sm:text-xl font-bold flex-shrink-0 relative overflow-hidden" style="background-color:${c.bg};color:${c.text}">${initials}</div>
          <div class="min-w-0 flex-1">
            <h2 class="text-lg sm:text-xl font-bold text-slate-900 leading-tight">${emp.name}</h2>
            ${subLine ? `<p class="text-sm text-slate-500 mt-1 leading-snug">${subLine}</p>` : ''}
            ${emp.works_for_station ? `<p class="text-sm text-slate-500 mt-0.5 leading-snug">${emp.works_for_station}</p>` : ''}
          </div>
          <button onclick="closeModal()" class="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 flex items-center justify-center flex-shrink-0 cursor-pointer transition-colors">
            <svg class="w-4 h-4 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
          </button>
        </div>

        <div class="grid grid-cols-2 gap-2.5 sm:gap-3 mt-4">
          ${contactActionTile('call', 'Call', dial ? telHref(dial) : '', !dial, '')}
          ${contactActionTile('teams', 'Teams', '', !emp.email, teamsAction)}
          ${contactActionTile('email', 'Email', emp.email ? 'mailto:' + emp.email : '', !emp.email, '')}
          ${contactActionTile('share', 'Share', '', false, 'shareContact()')}
        </div>

        <button type="button" onclick="downloadContact()" class="w-full mt-3 flex items-center justify-center gap-2 bg-brand-600 hover:bg-brand-700 text-white font-semibold text-sm sm:text-base rounded-xl py-3 transition-colors cursor-pointer">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/></svg>
          Add to Phone Contacts
        </button>
      </div>

      <div class="border-t border-slate-200 px-4 sm:px-5 py-3">
        ${rowsHtml}
      </div>
    </div>`;
  document.getElementById('modal').classList.remove('hidden');
  showEmployeePhoto(emp);
}

function closeModal() {
  document.getElementById('modal').classList.add('hidden');
}

// ── PWA install ──
let deferredPwaPrompt = null;

function isIosSafari() {
  const ua = navigator.userAgent || '';
  const iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const webkit = /WebKit/.test(ua);
  const isChrome = /CriOS|Chrome/.test(ua);
  return iOS && webkit && !isChrome;
}

function isStandalonePwa() {
  return window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true ||
    document.referrer.includes('android-app://');
}

function updateInstallButtons() {
  const installBtn = document.getElementById('installAppBtn');
  const helpBtn = document.getElementById('installHelpBtn');
  if (!installBtn || !helpBtn) return;
  if (isStandalonePwa()) {
    installBtn.classList.add('hidden');
    installBtn.classList.remove('inline-flex');
    helpBtn.classList.add('hidden');
    return;
  }
  if (deferredPwaPrompt) {
    installBtn.classList.remove('hidden');
    installBtn.classList.add('inline-flex');
    helpBtn.classList.add('hidden');
  } else {
    installBtn.classList.add('hidden');
    installBtn.classList.remove('inline-flex');
    helpBtn.classList.remove('hidden');
  }
}

async function installPwaApp() {
  if (!deferredPwaPrompt) {
    showInstallHelp();
    return;
  }
  deferredPwaPrompt.prompt();
  const choice = await deferredPwaPrompt.userChoice.catch(() => null);
  deferredPwaPrompt = null;
  updateInstallButtons();
  if (choice && choice.outcome === 'accepted') closeInstallHelp();
}

function showInstallHelp() {
  const modal = document.getElementById('installHelpModal');
  const body = document.getElementById('installHelpBody');
  const action = document.getElementById('installHelpAction');
  if (!modal || !body) return;

  const secure = window.isSecureContext;
  const host = location.hostname;
  const isLocalHost = host === 'localhost' || host === '127.0.0.1';
  const isLanHttp = location.protocol === 'http:' && !isLocalHost;

  let html = '';
  if (isStandalonePwa()) {
    html = `<p>Already installed. Open it from your home screen / app list.</p>`;
    if (action) action.classList.add('hidden');
  } else if (deferredPwaPrompt) {
    html = `<p>Tap <strong>Install now</strong> to add Compass Directory to your device.</p>`;
    if (action) action.classList.remove('hidden');
  } else if (isIosSafari()) {
    html = `
      <p><strong>iPhone / iPad (Safari)</strong></p>
      <ol class="list-decimal pl-5 space-y-1.5">
        <li>Tap the <strong>Share</strong> button</li>
        <li>Scroll and tap <strong>Add to Home Screen</strong></li>
        <li>Tap <strong>Add</strong></li>
      </ol>
      <p class="text-xs text-slate-400">Safari does not show an automatic Install popup.</p>`;
    if (action) action.classList.add('hidden');
  } else if (isLanHttp || (!secure && !isLocalHost)) {
    html = `
      <p><strong>Install is blocked on this address.</strong></p>
      <p>Android Chrome only allows installing apps from <strong>HTTPS</strong> sites (or laptop <code>localhost</code>).</p>
      <p>You opened: <code class="text-xs bg-slate-100 px-1.5 py-0.5 rounded">${location.origin}</code></p>
      <p class="font-medium text-slate-800">What to do:</p>
      <ol class="list-decimal pl-5 space-y-1.5">
        <li>Upload the PWA files to <strong>https://directory.compasslog.com</strong></li>
        <li>Open that HTTPS link on your phone (Chrome)</li>
        <li>Then tap <strong>Install</strong> / menu → <strong>Install app</strong></li>
      </ol>`;
    if (action) action.classList.add('hidden');
  } else {
    html = `
      <p><strong>Android Chrome</strong></p>
      <ol class="list-decimal pl-5 space-y-1.5">
        <li>Open Chrome menu (⋮)</li>
        <li>Tap <strong>Install app</strong> or <strong>Add to Home screen</strong></li>
      </ol>
      <p class="text-xs text-slate-400 mt-2">On laptop Chrome/Edge, look for the install icon in the address bar.</p>
      <p class="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">For your phone, use the live HTTPS site. Opening the PC’s local IP over HTTP will not show Install.</p>`;
    if (action) action.classList.add('hidden');
  }

  body.innerHTML = html;
  modal.classList.remove('hidden');
}

function closeInstallHelp() {
  const modal = document.getElementById('installHelpModal');
  if (modal) modal.classList.add('hidden');
}

function formatReportPrivateIpLabel() {
  if (browserLocalIp && isLanIpv4(browserLocalIp)) return browserLocalIp;
  if (browserLocalIp) return browserLocalIp;
  return 'Not detected — your message will still be sent';
}

async function openChangeReportModal() {
  const modal = document.getElementById('changeReportModal');
  if (!modal) return;
  document.getElementById('changeReportError')?.classList.add('hidden');
  document.getElementById('changeReportSuccess')?.classList.add('hidden');
  const ipEl = document.getElementById('changeReportPrivateIp');
  if (ipEl) ipEl.textContent = 'Detecting…';
  modal.classList.remove('hidden');
  await detectBrowserLocalIp();
  if (ipEl) ipEl.textContent = formatReportPrivateIpLabel();
}

function closeChangeReportModal() {
  document.getElementById('changeReportModal')?.classList.add('hidden');
}

async function submitChangeReport(e) {
  e.preventDefault();
  const errEl = document.getElementById('changeReportError');
  const okEl = document.getElementById('changeReportSuccess');
  const btn = document.getElementById('changeReportSubmitBtn');
  errEl?.classList.add('hidden');
  okEl?.classList.add('hidden');
  const message = document.getElementById('changeReportMessage')?.value?.trim() || '';
  const reporter_name = document.getElementById('changeReportName')?.value?.trim() || '';
  if (!message) {
    if (errEl) { errEl.textContent = 'Please describe the change.'; errEl.classList.remove('hidden'); }
    return;
  }
  if (btn) btn.disabled = true;
  try {
    await detectBrowserLocalIp();
    const res = await fetch('/api/directory/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...directoryFetchHeaders() },
      body: JSON.stringify({
        message,
        reporter_name,
        local_ip: browserLocalIp || '',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (errEl) {
        errEl.textContent = data.error || 'Could not send report';
        errEl.classList.remove('hidden');
      }
      return;
    }
    if (okEl) {
      okEl.textContent = 'Thank you — your report was sent to IT.';
      okEl.classList.remove('hidden');
    }
    document.getElementById('changeReportMessage').value = '';
    document.getElementById('changeReportName').value = '';
    setTimeout(closeChangeReportModal, 1800);
  } catch {
    if (errEl) {
      errEl.textContent = 'Network error. Try again.';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function setupPwaInstallUi() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaPrompt = e;
    updateInstallButtons();
  });
  window.addEventListener('appinstalled', () => {
    deferredPwaPrompt = null;
    updateInstallButtons();
    closeInstallHelp();
  });
  updateInstallButtons();
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    closeModal();
    closeInstallHelp();
    closeChangeReportModal();
  }
});
document.addEventListener('DOMContentLoaded', () => {
  setupPwaInstallUi();
  init();
});

