const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const WebSocket = require('ws');

// Autoriser autoplay sans gesture utilisateur (necessaire pour YouTube/TikTok dans l'overlay)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// =============================================================================
// CONSTANTES A EDITER AVANT DE BUILD POUR DISTRIBUTION
// =============================================================================
// URL du serveur MemeDrop (mets celle de ton VPS avant de build le .exe pour tes potes)
const DEFAULT_SERVER_URL = 'ws://57.131.40.94:8787';

// Le panneau "Gestion" n'a pas de mot de passe en dur : il se debloque avec
// le ADMIN_PASSWORD du serveur, verifie par le serveur lui-meme.

// Manifest de la derniere version, publie sur le VPS par la GitHub Action release.yml.
const UPDATE_MANIFEST_URL = 'https://memedrop.57-131-40-94.sslip.io/latest.json';
const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 min
// =============================================================================

const store = new Store({
  defaults: {
    mode: null, // null = pas encore configure | 'user' ('admin' = legacy, migre)
    serverUrl: DEFAULT_SERVER_URL,
    serverAdminPassword: '',
    adminEnabled: false, // panneau Gestion debloque (mdp serveur valide)
    userCode: '',
    userCodes: [],     // multi-salon : liste des codes (priorite sur userCode legacy)
    overlayDurationMs: 8000,
    overlayPosition: 'bottom-right',
    overlayDisplayId: null, // id de l'ecran Electron (null = ecran principal)
    overlayDisplayInfo: null, // empreinte { label, x, y, width, height } : l'id change au reboot sous Windows
    overlayOpacity: 100, // 0-100, 100 = opaque
    autoLaunch: true,
    volume: 80,        // 0-100
    muted: false,
    disabled: false,
    displayName: '',           // (legacy, plus utilise) pseudo manuel
    displayAvatarUrl: '',      // (legacy, plus utilise) avatar manuel
    discordUserId: '',         // Discord User ID : le serveur fetch automatiquement pseudo + avatar
    favorites: []              // IDs des entries library mises en favori (local par user)
  }
});

// Migration : userCode (legacy) -> userCodes (array)
(function migrateUserCodes() {
  const codes = store.get('userCodes');
  if (Array.isArray(codes) && codes.length > 0) return;
  const legacy = store.get('userCode');
  if (legacy && typeof legacy === 'string') {
    store.set('userCodes', [legacy.trim()]);
  }
})();

// Migration : l'ancien "mode admin" devient le mode normal + panneau Gestion.
// On garde les salons, reglages et le mdp serveur.
// Idem si l'ancien "Changer de mode" avait remis l'app sur l'accueil alors
// que des salons sont encore enregistres. Si le mdp n'est plus valide, le
// panneau Gestion se deconnecte tout seul au premier refus du serveur.
(function migrateAdminMode() {
  const mode = store.get('mode');
  const hasCodes = (store.get('userCodes') || []).filter(Boolean).length > 0;
  if (mode !== 'admin' && !(mode == null && hasCodes)) return;
  store.set('mode', 'user');
  store.set('adminEnabled', !!store.get('serverAdminPassword'));
})();

// Statut du bot Discord (partage entre toutes les rooms)
let serverBotStatus = null;
// roomName par code (recu via WS hello)
let roomNameByCode = {};

// Info de mise a jour : { version, name, downloadUrl } | null
let updateInfo = null;
let updateDownloadState = 'idle'; // 'idle' | 'downloading' | 'ready' | 'error'

function compareSemver(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

async function checkForUpdate() {
  try {
    const res = await fetch(UPDATE_MANIFEST_URL, {
      headers: { 'User-Agent': 'MemeDrop-Updater' },
      cache: 'no-store'
    });
    if (!res.ok) return;
    const data = await res.json();
    const latest = String(data.version || '').replace(/^v/i, '').trim();
    const current = app.getVersion();
    if (!latest) return;
    if (compareSemver(latest, current) <= 0) {
      // Pas de nouvelle version
      if (updateInfo) {
        updateInfo = null;
        notifyAllUpdate();
      }
      return;
    }
    if (!data.url) return;
    updateInfo = {
      version: latest,
      name: data.name || ('MemeDrop v' + latest),
      downloadUrl: data.url
    };
    notifyAllUpdate();
  } catch (_) { /* offline ou VPS down */ }
}

function notifyAllUpdate() {
  const payload = {
    available: !!updateInfo,
    version: updateInfo?.version || null,
    name: updateInfo?.name || null,
    state: updateDownloadState
  };
  if (userWindow && !userWindow.isDestroyed()) {
    userWindow.webContents.send('update:status', payload);
  }
  if (adminWindow && !adminWindow.isDestroyed()) {
    adminWindow.webContents.send('update:status', payload);
  }
}

async function downloadAndLaunchUpdate() {
  if (!updateInfo || !updateInfo.downloadUrl) return { ok: false, error: 'no_update' };
  updateDownloadState = 'downloading';
  notifyAllUpdate();
  try {
    const dest = path.join(app.getPath('temp'), 'MemeDrop-Setup-' + updateInfo.version + '.exe');
    const res = await fetch(updateInfo.downloadUrl, { redirect: 'follow' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(dest, buf);
    updateDownloadState = 'ready';
    notifyAllUpdate();
    // Lance l'installeur puis quitte l'app pour qu'il puisse remplacer les fichiers
    await shell.openPath(dest);
    setTimeout(() => { app.isQuiting = true; app.quit(); }, 800);
    return { ok: true };
  } catch (e) {
    updateDownloadState = 'error';
    notifyAllUpdate();
    return { ok: false, error: e.message };
  }
}

function resolveIconPath() {
  const assetsDir = path.join(__dirname, '..', 'assets');
  for (const name of ['icon.png', 'icon.jpg', 'icon.jpeg', 'icon.ico']) {
    const p = path.join(assetsDir, name);
    if (fs.existsSync(p)) return p;
  }
  return path.join(assetsDir, 'icon.png');
}

const iconPath = resolveIconPath();

let tray = null;
let welcomeWindow = null;
let adminWindow = null;
let userWindow = null;
let libraryWindow = null;
let overlayWindow = null;
let trayPopupWindow = null;

// WS state : multi-connexion (un WS par code de salon en mode user)
let wsByCode = {};            // code -> WebSocket
let wsStateByCode = {};       // code -> 'connecting' | 'connected' | 'disconnected' | 'error'
let wsReconnectByCode = {};   // code -> setTimeout id

// --- helpers ---

function getTrayIcon() {
  try {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) return img.resize({ width: 20, height: 20 });
  } catch (_) {}
  return nativeImage.createEmpty();
}

function ensureAutoLaunch() {
  if (process.platform !== 'win32') return;
  if (!app.isPackaged) return;
  const wanted = !!store.get('autoLaunch');
  try {
    app.setLoginItemSettings({
      openAtLogin: wanted,
      path: process.execPath,
      args: ['--hidden']
    });
  } catch (_) {}
}

function httpUrlFromWs(wsUrl) {
  return (wsUrl || '').replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/\/feed\/?.*$/, '');
}

// --- overlay ---

function createOverlayWindow() {
  const { x: ox, y: oy, width, height } = getOverlayDisplay().workArea;

  overlayWindow = new BrowserWindow({
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    x: ox + width - OVERLAY_WIDTH - 24,
    y: oy + height - OVERLAY_HEIGHT - 24,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    show: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Lance le preload dans l'iframe YouTube pour masquer l'UI du lecteur
      // (voir preload.js ; les iframes n'ont pas acces a l'API memedrop)
      nodeIntegrationInSubFrames: true,
      // Necessaire pour permettre l'embed YouTube/TikTok dans l'overlay
      // (l'overlay ne charge que des medias publics, pas de risque)
      webSecurity: false,
      allowRunningInsecureContent: true
    }
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver', 1);
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  // Applique l'opacite configuree (100 = totalement opaque)
  try { overlayWindow.setOpacity(Math.max(0, Math.min(100, Number(store.get('overlayOpacity')) || 100)) / 100); } catch (_) {}

  // YouTube et TikTok envoient X-Frame-Options et CSP qui bloquent
  // l'embed iframe dans Chromium. On strip ces headers pour ces domaines.
  overlayWindow.webContents.session.webRequest.onHeadersReceived(
    {
      urls: [
        '*://*.youtube.com/*',
        '*://*.youtube-nocookie.com/*',
        '*://*.ytimg.com/*',
        '*://*.googlevideo.com/*',
        '*://*.tiktok.com/*',
        '*://*.tiktokcdn.com/*',
        '*://*.tiktokv.com/*'
      ]
    },
    (details, callback) => {
      const responseHeaders = {};
      for (const key in details.responseHeaders) {
        const lk = key.toLowerCase();
        if (lk === 'x-frame-options' ||
            lk === 'content-security-policy' ||
            lk === 'content-security-policy-report-only' ||
            lk === 'cross-origin-embedder-policy' ||
            lk === 'cross-origin-opener-policy' ||
            lk === 'cross-origin-resource-policy') {
          continue;
        }
        responseHeaders[key] = details.responseHeaders[key];
      }
      callback({ responseHeaders });
    }
  );

  // L'overlay est en file:// donc l'iframe YouTube part sans Referer, ce que
  // YouTube refuse ("Erreur 153"). On injecte un Referer https valide
  // (pas youtube.com lui-meme, sinon "Erreur 152").
  overlayWindow.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'] },
    (details, callback) => {
      const requestHeaders = { ...details.requestHeaders };
      if (!requestHeaders.Referer && !requestHeaders.referer) {
        requestHeaders.Referer = 'https://memedrop.app/';
      }
      callback({ requestHeaders });
    }
  );

  overlayWindow.loadFile(path.join(__dirname, 'overlay.html'));
}

const OVERLAY_WIDTH = 560;
const OVERLAY_HEIGHT = 460;

// Ecran cible de l'overlay : celui choisi par l'user, sinon le principal
// (aussi si l'ecran choisi a ete debranche)
function displayFingerprint(d) {
  return {
    label: d.label || '',
    x: d.bounds.x,
    y: d.bounds.y,
    width: d.bounds.width,
    height: d.bounds.height
  };
}

function getOverlayDisplay() {
  const id = store.get('overlayDisplayId');
  const info = store.get('overlayDisplayInfo');
  if (id == null && !info) return screen.getPrimaryDisplay();
  const all = screen.getAllDisplays();
  let d = all.find((x) => x.id === id);
  if (d && !info) store.set('overlayDisplayInfo', displayFingerprint(d)); // migration
  // L'id Electron n'est pas stable entre deux sessions sous Windows :
  // on retrouve l'ecran via son empreinte (position + taille, puis nom)
  if (!d && info) {
    const samePos = (x) => x.bounds.x === info.x && x.bounds.y === info.y;
    const sameSize = (x) => x.bounds.width === info.width && x.bounds.height === info.height;
    const sameLabel = (x) => info.label && x.label === info.label;
    d = all.find((x) => samePos(x) && sameSize(x) && (!info.label || sameLabel(x)))
      || all.find((x) => samePos(x) && sameSize(x))
      || all.find((x) => sameLabel(x))
      || all.find((x) => samePos(x));
    if (d) store.set('overlayDisplayId', d.id); // resynchronise le nouvel id
  }
  return d || screen.getPrimaryDisplay();
}

// Liste des ecrans pour l'UI, tries de gauche a droite
function listDisplays() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays()
    .slice()
    .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
    .map((d, i) => ({
      id: d.id,
      index: i + 1,
      label: d.label || '',
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
      primary: d.id === primaryId
    }));
}

function positionOverlay(position) {
  if (!overlayWindow) return;
  const { x: ox, y: oy, width, height } = getOverlayDisplay().workArea;
  const w = OVERLAY_WIDTH;
  const h = OVERLAY_HEIGHT;
  const margin = 24;
  const positions = {
    'top-left': [margin, margin],
    'top-right': [width - w - margin, margin],
    'bottom-left': [margin, height - h - margin],
    'bottom-right': [width - w - margin, height - h - margin],
    'center': [Math.floor((width - w) / 2), Math.floor((height - h) / 2)]
  };
  const [x, y] = positions[position] || positions['bottom-right'];
  const bounds = { x: ox + x, y: oy + y, width: w, height: h };
  overlayWindow.setBounds(bounds);
  // Windows + ecrans a DPI differents : le 1er setBounds peut mal calculer la
  // taille quand la fenetre change d'ecran, le 2e la corrige.
  overlayWindow.setBounds(bounds);
}

function showMeme({ mediaUrl, mediaKind, audioUrl, text, author, source, customDuration, forceDuration, startTime }) {
  if (store.get('disabled')) return; // user a coupe la reception
  if (!overlayWindow) createOverlayWindow();
  positionOverlay(store.get('overlayPosition'));
  // duration custom (commande Discord ":15") override la config locale, capee a 60s
  const baseDuration = customDuration && customDuration > 0
    ? Math.min(60000, customDuration)
    : store.get('overlayDurationMs');
  const duration = baseDuration;
  const muted = !!store.get('muted');
  const volume = Math.max(0, Math.min(100, Number(store.get('volume')) || 0));

  const send = () => {
    overlayWindow.webContents.send('meme:show', {
      mediaUrl: mediaUrl || null,
      mediaKind: mediaKind || null,
      audioUrl: audioUrl || null,
      text: text || '',
      author: author || null,
      source: source || null,
      duration,
      forceDuration: !!forceDuration,
      startTime: typeof startTime === 'number' && startTime > 0 ? startTime : null,
      volume,
      muted
    });
    // Re-affirme le topmost a chaque show : certaines apps (jeux, video
    // players) creent leur fenetre en topmost APRES le demarrage de l'overlay,
    // ce qui peut cacher notre overlay. On force la priorite a nouveau.
    try {
      overlayWindow.setAlwaysOnTop(false);
      overlayWindow.setAlwaysOnTop(true, 'screen-saver', 1);
    } catch (_) {}
    overlayWindow.showInactive();
    try { overlayWindow.moveTop(); } catch (_) {}
  };

  if (overlayWindow.webContents.isLoading()) {
    overlayWindow.webContents.once('did-finish-load', send);
  } else {
    send();
  }
}

// --- WebSocket client (une connexion par salon) ---

function feedBaseUrl() {
  const base = store.get('serverUrl');
  if (!base) return null;
  return base.replace(/\/+$/, '') + '/feed';
}

function handleWsMessage(msg) {
  if (msg.type === 'hello') {
    serverBotStatus = msg.status || serverBotStatus;
    if (msg.room) roomNameByCode[msg.room] = msg.roomName || null;
    notifyUserState();
  }
  if (msg.type === 'update-available') {
    // Le serveur a detecte une nouvelle release (latest.json) -> on re-check immediat
    checkForUpdate();
  }
  if (msg.type === 'stop') {
    // "!!STOP" sur Discord : coupe le meme en cours s'il vient de ce salon, passe au suivant
    if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.webContents.send('meme:stop', { roomCode: msg.roomCode || null });
  }
  if (msg.type === 'meme') {
    showMeme({
      mediaUrl: msg.mediaUrl,
      mediaKind: msg.mediaKind,
      audioUrl: msg.audioUrl || null,
      text: msg.text,
      author: msg.author,
      source: msg.source || null,
      customDuration: msg.duration || null,
      forceDuration: !!msg.forceDuration,
      startTime: typeof msg.startTime === 'number' ? msg.startTime : null
    });
  }
}

// Connecte une WS user pour un code de salon
function connectUserWs(code) {
  if (!code) return;
  closeUserWs(code);
  const base = feedBaseUrl();
  if (!base) { wsStateByCode[code] = 'no_url'; notifyUserState(); return; }

  const wsUrl = base + '?code=' + encodeURIComponent(code);
  wsStateByCode[code] = 'connecting';
  notifyUserState();

  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch (_) {
    wsStateByCode[code] = 'error';
    notifyUserState();
    scheduleUserReconnect(code);
    return;
  }
  wsByCode[code] = ws;

  ws.on('open', () => { wsStateByCode[code] = 'connected'; notifyUserState(); });
  ws.on('message', (data) => {
    try { handleWsMessage(JSON.parse(data.toString())); } catch (_) {}
  });
  ws.on('close', () => {
    wsStateByCode[code] = 'disconnected';
    notifyUserState();
    scheduleUserReconnect(code);
  });
  ws.on('error', () => {
    wsStateByCode[code] = 'error';
    notifyUserState();
  });
}

function closeUserWs(code) {
  if (wsReconnectByCode[code]) { clearTimeout(wsReconnectByCode[code]); delete wsReconnectByCode[code]; }
  const ws = wsByCode[code];
  if (ws) {
    try { ws.removeAllListeners(); ws.close(); } catch (_) {}
    delete wsByCode[code];
  }
}

function scheduleUserReconnect(code) {
  if (wsReconnectByCode[code]) return;
  // Si le code n'est plus dans la liste, on reconnecte pas
  const current = (store.get('userCodes') || []).map(String);
  if (!current.includes(code)) return;
  wsReconnectByCode[code] = setTimeout(() => {
    delete wsReconnectByCode[code];
    connectUserWs(code);
  }, 5000);
}

// Point d'entree : connecte un WS par salon
function connectAllWs() {
  closeAllWs();
  if (!store.get('mode')) return;
  const codes = (store.get('userCodes') || []).filter(Boolean);
  for (const code of codes) connectUserWs(code);
}

function closeAllWs() {
  for (const code of Object.keys(wsByCode)) closeUserWs(code);
  for (const code of Object.keys(wsReconnectByCode)) {
    clearTimeout(wsReconnectByCode[code]);
    delete wsReconnectByCode[code];
  }
  wsByCode = {};
  wsStateByCode = {};
}

function aggregateUserWsState() {
  const codes = (store.get('userCodes') || []).filter(Boolean);
  if (codes.length === 0) return 'no_url';
  let anyConnected = false;
  let allError = true;
  for (const code of codes) {
    const s = wsStateByCode[code];
    if (s === 'connected') { anyConnected = true; allError = false; }
    else if (s !== 'error' && s !== 'no_url' && s) allError = false;
  }
  if (anyConnected) return 'connected';
  if (allError) return 'error';
  return 'connecting';
}

function buildRoomsState() {
  const codes = (store.get('userCodes') || []).filter(Boolean);
  return codes.map((code) => ({
    code,
    roomName: roomNameByCode[code] || null,
    wsState: wsStateByCode[code] || 'idle'
  }));
}

function notifyUserState() {
  if (userWindow && !userWindow.isDestroyed()) {
    userWindow.webContents.send('user:state', {
      rooms: buildRoomsState(),
      serverStatus: serverBotStatus,
      wsState: aggregateUserWsState(),
      volume: store.get('volume'),
      muted: store.get('muted'),
      disabled: store.get('disabled'),
      autoLaunch: store.get('autoLaunch'),
      overlayPosition: store.get('overlayPosition'),
      overlayDisplayId: getOverlayDisplay().id,
      displays: listDisplays(),
      overlayOpacity: store.get('overlayOpacity'),
      adminEnabled: !!store.get('adminEnabled')
    });
  }
}

// --- HTTP helpers ---

// serverUrl / password : permet de tester des identifiants avant de les enregistrer
async function adminFetch(pathname, options = {}, serverUrl = store.get('serverUrl'), password = store.get('serverAdminPassword')) {
  const httpBase = httpUrlFromWs(serverUrl);
  if (!httpBase) return { ok: false, status: 0, body: { error: 'no_server_url' } };
  const url = httpBase + pathname;
  const headers = {
    'Content-Type': 'application/json',
    'X-Admin-Password': password || ''
  };
  try {
    const res = await fetch(url, { ...options, headers });
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: { error: e.message } };
  }
}

// Fetch authentifie par mdp admin si le panneau Gestion est debloque
// (acces a tous les salons), sinon par les codes de salon de l'user.
async function userOrAdminFetch(pathname, options = {}) {
  const httpBase = httpUrlFromWs(store.get('serverUrl'));
  if (!httpBase) return { ok: false, status: 0, body: { error: 'no_server_url' } };
  const url = httpBase + pathname;
  const headers = { 'Content-Type': 'application/json' };
  if (store.get('adminEnabled')) {
    headers['X-Admin-Password'] = store.get('serverAdminPassword') || '';
  } else {
    const codes = (store.get('userCodes') || []).filter(Boolean);
    headers['X-User-Codes'] = codes.join(',');
  }
  try {
    const res = await fetch(url, { ...options, headers });
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: { error: e.message } };
  }
}

// --- Windows ---

function createWelcomeWindow() {
  if (welcomeWindow && !welcomeWindow.isDestroyed()) {
    if (!welcomeWindow.isVisible()) welcomeWindow.show();
    if (welcomeWindow.isMinimized()) welcomeWindow.restore();
    welcomeWindow.focus();
    return;
  }
  welcomeWindow = new BrowserWindow({
    width: 520,
    height: 460,
    resizable: false,
    title: 'MemeDrop',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  welcomeWindow.setMenu(null);
  welcomeWindow.loadFile(path.join(__dirname, 'welcome.html'));
  // Welcome = ecran d'onboarding : on ne demande pas "que faire au close"
  welcomeWindow.on('closed', () => { welcomeWindow = null; });
}

function createLibraryWindow() {
  if (libraryWindow && !libraryWindow.isDestroyed()) {
    if (!libraryWindow.isVisible()) libraryWindow.show();
    if (libraryWindow.isMinimized()) libraryWindow.restore();
    libraryWindow.focus();
    return;
  }
  libraryWindow = new BrowserWindow({
    width: 900,
    height: 700,
    minWidth: 600,
    minHeight: 500,
    title: 'MemeDrop - Bibliotheque',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  libraryWindow.setMenu(null);
  libraryWindow.loadFile(path.join(__dirname, 'library.html'));
  attachCloseBehavior(libraryWindow);
  libraryWindow.on('closed', () => { libraryWindow = null; });
}

function createUserWindow() {
  if (userWindow && !userWindow.isDestroyed()) {
    if (!userWindow.isVisible()) userWindow.show();
    if (userWindow.isMinimized()) userWindow.restore();
    userWindow.focus();
    return;
  }
  userWindow = new BrowserWindow({
    width: 460,
    height: 540,
    resizable: false,
    title: 'MemeDrop',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  userWindow.setMenu(null);
  userWindow.loadFile(path.join(__dirname, 'user.html'));
  attachCloseBehavior(userWindow);
  userWindow.on('closed', () => { userWindow = null; });
}

function createAdminWindow() {
  if (adminWindow && !adminWindow.isDestroyed()) {
    if (!adminWindow.isVisible()) adminWindow.show();
    if (adminWindow.isMinimized()) adminWindow.restore();
    adminWindow.focus();
    return;
  }
  adminWindow = new BrowserWindow({
    width: 760,
    height: 820,
    minWidth: 560,
    minHeight: 500,
    resizable: true,
    title: 'MemeDrop - Gestion',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  adminWindow.setMenu(null);
  adminWindow.loadFile(path.join(__dirname, 'admin.html'));
  attachCloseBehavior(adminWindow);
  adminWindow.on('closed', () => { adminWindow = null; });
}

function attachCloseBehavior(win) {
  // Clic sur la croix = cache la fenetre dans le tray (icone fleche en bas
  // a droite). Pour quitter completement, utiliser "Quitter MemeDrop" dans
  // la page ou "Quitter" dans le menu tray (clic droit).
  win.on('close', (e) => {
    if (app.isQuiting) return;
    e.preventDefault();
    win.hide();
  });
}

function createTrayPopupWindow() {
  if (trayPopupWindow) return;
  trayPopupWindow = new BrowserWindow({
    width: 280,
    height: 240,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    transparent: false,
    movable: false,
    fullscreenable: false,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  trayPopupWindow.setMenu(null);
  trayPopupWindow.loadFile(path.join(__dirname, 'tray-popup.html'));
  trayPopupWindow.on('blur', () => {
    if (trayPopupWindow && trayPopupWindow.isVisible()) trayPopupWindow.hide();
  });
}

function positionTrayPopup() {
  if (!trayPopupWindow || !tray) return;
  const bounds = tray.getBounds();
  const [w, h] = trayPopupWindow.getSize();
  const primary = screen.getPrimaryDisplay();
  const sw = primary.workAreaSize.width;
  const sh = primary.workAreaSize.height;
  let x = Math.round(bounds.x + bounds.width / 2 - w / 2);
  let y = bounds.y - h - 8;
  if (y < 0) y = bounds.y + bounds.height + 8;
  if (x + w > sw) x = sw - w - 4;
  if (x < 4) x = 4;
  if (y + h > sh) y = sh - h - 4;
  trayPopupWindow.setPosition(x, y);
}

function toggleTrayPopup() {
  if (!trayPopupWindow) createTrayPopupWindow();
  if (trayPopupWindow.isVisible()) {
    trayPopupWindow.hide();
    return;
  }
  positionTrayPopup();
  trayPopupWindow.show();
  trayPopupWindow.focus();
}

// --- Tray ---

function buildTrayMenu() {
  const mode = store.get('mode');
  const items = [
    { label: mode ? 'MemeDrop' : 'MemeDrop (non configure)', enabled: false },
    { type: 'separator' },
    {
      label: 'Ouvrir l\'app',
      click: () => openApp()
    },
    {
      label: 'Recevoir les memes',
      type: 'checkbox',
      checked: !store.get('disabled'),
      click: (item) => {
        store.set('disabled', !item.checked);
        notifyPopupState();
      }
    },
    {
      label: 'Test overlay (local)',
      click: () => showMeme({ text: 'Test MemeDrop !', mediaUrl: null, mediaKind: null })
    }
  ];

  if (mode) {
    const codes = (store.get('userCodes') || []).filter(Boolean);
    items.push({
      label: codes.length === 0
        ? 'Aucun salon'
        : codes.length === 1
        ? `Salon: ${codes[0]}`
        : `Salons: ${codes.join(', ')}`,
      enabled: false
    });
  }

  items.push(
    { label: 'Reconnecter au serveur', click: () => connectAllWs() },
    { type: 'separator' },
    {
      label: 'Lancer au demarrage',
      type: 'checkbox',
      checked: store.get('autoLaunch'),
      click: (item) => {
        store.set('autoLaunch', item.checked);
        ensureAutoLaunch();
      }
    },
    {
      label: 'Gestion du serveur',
      click: () => createAdminWindow()
    },
    { type: 'separator' },
    {
      label: 'Redemarrer l\'app',
      click: () => {
        app.isQuiting = true;
        // Relance sans --hidden pour que la fenetre principale reapparaisse
        const args = process.argv.slice(1).filter((a) => a !== '--hidden');
        app.relaunch({ args });
        app.quit();
      }
    },
    { label: 'Quitter', click: () => { app.isQuiting = true; app.quit(); } }
  );
  return Menu.buildFromTemplate(items);
}

function openApp() {
  if (store.get('mode')) createUserWindow();
  else createWelcomeWindow();
  if (trayPopupWindow && trayPopupWindow.isVisible()) trayPopupWindow.hide();
}

function notifyPopupState() {
  if (trayPopupWindow && !trayPopupWindow.isDestroyed()) {
    trayPopupWindow.webContents.send('popup:state', {
      volume: store.get('volume'),
      muted: store.get('muted'),
      disabled: store.get('disabled')
    });
  }
  if (tray) tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  tray = new Tray(getTrayIcon());
  tray.setToolTip('MemeDrop');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => toggleTrayPopup());
  tray.on('double-click', () => openApp());
}

// --- IPC ---

ipcMain.handle('welcome:choose-user', (_e, code) => {
  const c = String(code || '').trim();
  if (!c) return false;
  store.set('mode', 'user');
  store.set('userCode', c); // legacy compat
  store.set('userCodes', [c]);
  if (welcomeWindow && !welcomeWindow.isDestroyed()) { welcomeWindow.destroy(); welcomeWindow = null; }
  if (tray) tray.setContextMenu(buildTrayMenu());
  createUserWindow();
  connectAllWs();
  return true;
});

// Verifie l'URL + le mdp admin aupres du serveur, puis les enregistre et
// debloque le panneau Gestion. Renvoie { ok, error? }.
async function adminLogin(serverUrl, password) {
  const url = String(serverUrl || '').trim().replace(/\/+$/, '');
  if (!/^wss?:\/\/.+/i.test(url)) return { ok: false, error: 'bad_url' };
  if (!password) return { ok: false, error: 'missing_password' };
  const res = await adminFetch('/admin/status', { method: 'GET' }, url, password);
  if (res.status === 401) return { ok: false, error: 'bad_password' };
  if (!res.ok) return { ok: false, error: 'unreachable' };
  const serverChanged = url !== store.get('serverUrl');
  store.set('serverUrl', url);
  store.set('serverAdminPassword', password);
  store.set('adminEnabled', true);
  // Nouveau serveur : les codes de salon de l'ancien n'y existent pas forcement
  if (serverChanged) connectAllWs();
  notifyUserState();
  if (tray) tray.setContextMenu(buildTrayMenu());
  return { ok: true };
}

// Heberger son propre serveur : debloque la Gestion directement depuis l'accueil
ipcMain.handle('welcome:setup-admin', async (_e, data) => {
  const r = await adminLogin(data?.serverUrl, data?.password);
  if (!r.ok) return r;
  store.set('mode', 'user');
  if (welcomeWindow && !welcomeWindow.isDestroyed()) { welcomeWindow.destroy(); welcomeWindow = null; }
  if (tray) tray.setContextMenu(buildTrayMenu());
  createUserWindow();
  createAdminWindow();
  connectAllWs();
  return { ok: true };
});

ipcMain.handle('welcome:get-defaults', () => ({ serverUrl: store.get('serverUrl') }));

ipcMain.handle('user:get-state', () => ({
  rooms: buildRoomsState(),
  serverStatus: serverBotStatus,
  wsState: aggregateUserWsState(),
  volume: store.get('volume'),
  muted: store.get('muted'),
  disabled: store.get('disabled'),
  autoLaunch: store.get('autoLaunch'),
  overlayPosition: store.get('overlayPosition'),
  overlayDisplayId: getOverlayDisplay().id,
  displays: listDisplays(),
  overlayOpacity: store.get('overlayOpacity'),
  adminEnabled: !!store.get('adminEnabled')
}));

ipcMain.handle('user:add-code', (_e, code) => {
  const c = String(code || '').trim();
  if (!c) return { ok: false, error: 'empty' };
  const codes = (store.get('userCodes') || []).map(String);
  if (codes.includes(c)) return { ok: false, error: 'duplicate' };
  codes.push(c);
  store.set('userCodes', codes);
  connectUserWs(c);
  notifyUserState();
  return { ok: true };
});

ipcMain.handle('user:remove-code', (_e, code) => {
  const c = String(code || '').trim();
  if (!c) return { ok: false };
  const codes = (store.get('userCodes') || []).map(String).filter((x) => x !== c);
  store.set('userCodes', codes);
  closeUserWs(c);
  delete roomNameByCode[c];
  notifyUserState();
  return { ok: true };
});

ipcMain.handle('common:set-auto-launch', (_e, enabled) => {
  store.set('autoLaunch', !!enabled);
  ensureAutoLaunch();
  if (tray) tray.setContextMenu(buildTrayMenu());
  return !!enabled;
});

ipcMain.handle('common:set-overlay-position', (_e, pos) => {
  const allowed = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'];
  if (!allowed.includes(pos)) return false;
  store.set('overlayPosition', pos);
  // Repositionne tout de suite l'overlay
  positionOverlay(pos);
  notifyUserState();
  return true;
});

ipcMain.handle('common:get-displays', () => ({
  displays: listDisplays(),
  overlayDisplayId: getOverlayDisplay().id
}));

ipcMain.handle('common:set-overlay-display', (_e, id) => {
  const displayId = Number(id);
  const d = screen.getAllDisplays().find((x) => x.id === displayId);
  if (!d) return false;
  store.set('overlayDisplayId', displayId);
  store.set('overlayDisplayInfo', displayFingerprint(d));
  positionOverlay(store.get('overlayPosition'));
  notifyUserState();
  return true;
});

ipcMain.handle('common:set-overlay-opacity', (_e, opacity) => {
  const o = Math.max(0, Math.min(100, Number(opacity) || 0));
  store.set('overlayOpacity', o);
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    try { overlayWindow.setOpacity(o / 100); } catch (_) {}
  }
  notifyUserState();
  return o;
});

ipcMain.handle('common:quit-app', () => {
  app.isQuiting = true;
  app.quit();
  return true;
});

ipcMain.handle('update:get', () => ({
  available: !!updateInfo,
  version: updateInfo?.version || null,
  name: updateInfo?.name || null,
  state: updateDownloadState,
  currentVersion: app.getVersion()
}));

ipcMain.handle('update:check-now', async () => {
  await checkForUpdate();
  return { ok: true };
});

ipcMain.handle('update:download', async () => {
  return await downloadAndLaunchUpdate();
});

// --- Library ---

ipcMain.handle('library:open', () => {
  createLibraryWindow();
  return true;
});

ipcMain.handle('library:list', async (_e, opts) => {
  const params = new URLSearchParams();
  if (opts?.limit) params.set('limit', String(opts.limit));
  if (opts?.offset) params.set('offset', String(opts.offset));
  const qs = params.toString();
  return await userOrAdminFetch('/library' + (qs ? '?' + qs : ''));
});

ipcMain.handle('library:send', async (_e, data) => {
  return await userOrAdminFetch('/library/send', {
    method: 'POST',
    body: JSON.stringify({
      mediaUrl: data.mediaUrl || '',
      text: data.text || '',
      roomCode: data.roomCode || '',
      senderDiscordId: (store.get('discordUserId') || '').trim()
    })
  });
});

ipcMain.handle('identity:get', () => ({
  discordUserId: store.get('discordUserId') || ''
}));

ipcMain.handle('identity:set', (_e, data) => {
  if (typeof data?.discordUserId === 'string') {
    // Garde uniquement les chiffres (les User ID Discord sont des snowflakes numeriques)
    const cleaned = data.discordUserId.replace(/\D+/g, '');
    store.set('discordUserId', cleaned);
  }
  return true;
});

// Favoris (local par user)
ipcMain.handle('favorites:get', () => {
  const favs = store.get('favorites');
  return Array.isArray(favs) ? favs : [];
});

ipcMain.handle('favorites:toggle', (_e, id) => {
  if (!id) return { ok: false };
  const favs = (store.get('favorites') || []).filter(Boolean);
  const i = favs.indexOf(id);
  if (i >= 0) {
    favs.splice(i, 1);
    store.set('favorites', favs);
    return { ok: true, favorited: false };
  }
  favs.unshift(id);
  store.set('favorites', favs);
  return { ok: true, favorited: true };
});

ipcMain.handle('library:rooms', () => {
  // Renvoie les rooms ou l'user peut envoyer (codes connus dans son userCodes,
  // ou tous les rooms si la Gestion est debloquee, avec roomName quand dispo).
  if (store.get('adminEnabled')) {
    // On va chercher la liste cote serveur via adminFetch
    return adminFetch('/admin/status').then((r) => {
      if (!r.ok) return [];
      return (r.body.rooms || []).map((rr) => ({ code: rr.code, name: rr.name || '' }));
    });
  }
  // User : on liste les codes + le roomName si on l'a recu via WS hello
  const codes = (store.get('userCodes') || []).filter(Boolean);
  return codes.map((c) => ({ code: c, name: roomNameByCode[c] || '' }));
});

ipcMain.handle('admin:open', () => {
  createAdminWindow();
  return true;
});

ipcMain.handle('admin:get-state', () => ({
  serverUrl: store.get('serverUrl'),
  adminEnabled: !!store.get('adminEnabled'),
  userCodes: (store.get('userCodes') || []).filter(Boolean)
}));

ipcMain.handle('admin:login', async (_e, data) => adminLogin(data?.serverUrl, data?.password));

ipcMain.handle('admin:logout', () => {
  store.set('adminEnabled', false);
  store.set('serverAdminPassword', '');
  notifyUserState();
  return true;
});

ipcMain.handle('admin:guilds', async () => adminFetch('/admin/guilds', { method: 'GET' }));

ipcMain.handle('admin:leaderboard-post', async (_e, code) => {
  return await adminFetch('/admin/leaderboard/post', { method: 'POST', body: JSON.stringify({ code }) });
});

ipcMain.handle('admin:leave-guild', async (_e, guildId) => {
  return await adminFetch('/admin/guilds/' + encodeURIComponent(String(guildId)), { method: 'DELETE' });
});

ipcMain.handle('admin:push-token', async (_e, token) => {
  return await adminFetch('/admin/token', {
    method: 'POST',
    body: JSON.stringify({ botToken: token })
  });
});

ipcMain.handle('admin:add-room', async (_e, room) => {
  return await adminFetch('/admin/rooms', {
    method: 'POST',
    body: JSON.stringify({
      code: room.code,
      channelId: room.channelId,
      name: room.name || ''
    })
  });
});

ipcMain.handle('admin:delete-room', async (_e, code) => {
  return await adminFetch('/admin/rooms/' + encodeURIComponent(code), { method: 'DELETE' });
});

ipcMain.handle('admin:server-status', async () => {
  return await adminFetch('/admin/status', { method: 'GET' });
});

ipcMain.handle('admin:broadcast-test', async (_e, code) => {
  return await adminFetch('/admin/test', {
    method: 'POST',
    body: JSON.stringify(code ? { code } : {})
  });
});

ipcMain.handle('admin:test-overlay-local', () => {
  showMeme({ text: 'Test MemeDrop (local) !', mediaUrl: null, mediaKind: null });
  return true;
});

ipcMain.handle('common:open-link', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
});

// Tray popup
ipcMain.handle('popup:get-state', () => ({
  volume: store.get('volume'),
  muted: store.get('muted'),
  disabled: store.get('disabled')
}));

function notifyOverlayAudio() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send('overlay:audio', {
      volume: store.get('volume'),
      muted: !!store.get('muted')
    });
  }
}

function broadcastAudioState() {
  notifyOverlayAudio();
  notifyPopupState();
  notifyUserState();
}

ipcMain.handle('popup:set-volume', (_e, v) => {
  const vol = Math.max(0, Math.min(100, Number(v) || 0));
  store.set('volume', vol);
  broadcastAudioState();
  return vol;
});

ipcMain.handle('popup:set-muted', (_e, m) => {
  store.set('muted', !!m);
  if (tray) tray.setContextMenu(buildTrayMenu());
  broadcastAudioState();
  return !!m;
});

ipcMain.handle('popup:set-disabled', (_e, d) => {
  store.set('disabled', !!d);
  if (tray) tray.setContextMenu(buildTrayMenu());
  broadcastAudioState();
  return !!d;
});

ipcMain.handle('popup:open-app', () => {
  openApp();
  return true;
});

ipcMain.handle('popup:hide', () => {
  if (trayPopupWindow) trayPopupWindow.hide();
  return true;
});

// --- bootstrap ---

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => openApp());

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('com.memedrop.app');
    createTray();
    createOverlayWindow();
    ensureAutoLaunch();

    // Ecran branche / debranche / resolution changee : on recale l'overlay
    // et on rafraichit la liste des ecrans dans l'UI
    const onDisplaysChanged = () => {
      positionOverlay(store.get('overlayPosition'));
      notifyUserState();
    };
    screen.on('display-added', onDisplaysChanged);
    screen.on('display-removed', onDisplaysChanged);
    screen.on('display-metrics-changed', onDisplaysChanged);

    const mode = store.get('mode');
    const isBootHidden = process.argv.includes('--hidden');
    if (!mode) {
      createWelcomeWindow();
    } else {
      if (!isBootHidden) createUserWindow();
      // Au boot Windows (--hidden), on laisse ~5s au reseau pour se preparer
      // avant de tenter la connexion WS. Sinon on connecte tout de suite.
      const wsDelayMs = isBootHidden ? 5000 : 0;
      setTimeout(connectAllWs, wsDelayMs);
    }
    // Check pour les mises a jour au demarrage et toutes les 15 min
    setTimeout(checkForUpdate, 3000);
    setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);
  });

  app.on('window-all-closed', (e) => { e.preventDefault(); });
  app.on('before-quit', () => { closeAllWs(); });
}
