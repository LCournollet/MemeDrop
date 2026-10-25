const { contextBridge, ipcRenderer, webFrame } = require('electron');

// L'overlay execute aussi ce preload dans ses iframes (nodeIntegrationInSubFrames).
// Dans l'embed YouTube : on cache toute l'interface du lecteur (titre, pause,
// "Plus de videos", logo) avant le premier affichage. insertCSS passe outre la CSP.
// Les iframes n'ont jamais acces a l'API memedrop.
const isSubFrame = window.self !== window.top;
if (isSubFrame && /(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname)) {
  webFrame.insertCSS(
    // Nouvelle UI (#player-controls, hors du player) + ancienne UI (.ytp-*)
    '#player-controls, #player-control-overlay, #bottom-sheet-wrapper,'
    + ' .html5-video-player > :not(.html5-video-container)'
    + ' { display: none !important; }'
    + ' .html5-video-player { cursor: none !important; }'
  );
}

if (!isSubFrame) contextBridge.exposeInMainWorld('memedrop', {
  // Overlay
  onMeme: (cb) => ipcRenderer.on('meme:show', (_e, data) => cb(data)),
  onStop: (cb) => ipcRenderer.on('meme:stop', (_e, data) => cb(data || {})),
  onAudioChange: (cb) => ipcRenderer.on('overlay:audio', (_e, data) => cb(data)),

  // Welcome screen
  chooseUser: (code) => ipcRenderer.invoke('welcome:choose-user', code),
  setupAdmin: (data) => ipcRenderer.invoke('welcome:setup-admin', data),
  getWelcomeDefaults: () => ipcRenderer.invoke('welcome:get-defaults'),

  // Panneau Gestion (admin du serveur)
  openAdmin: () => ipcRenderer.invoke('admin:open'),
  getAdminState: () => ipcRenderer.invoke('admin:get-state'),
  adminLogin: (data) => ipcRenderer.invoke('admin:login', data),
  adminLogout: () => ipcRenderer.invoke('admin:logout'),
  adminGuilds: () => ipcRenderer.invoke('admin:guilds'),
  leaveGuild: (guildId) => ipcRenderer.invoke('admin:leave-guild', guildId),
  postLeaderboard: (code) => ipcRenderer.invoke('admin:leaderboard-post', code),
  pushToken: (token) => ipcRenderer.invoke('admin:push-token', token),
  addRoom: (room) => ipcRenderer.invoke('admin:add-room', room),
  deleteRoom: (code) => ipcRenderer.invoke('admin:delete-room', code),
  serverStatus: () => ipcRenderer.invoke('admin:server-status'),
  broadcastTest: (code) => ipcRenderer.invoke('admin:broadcast-test', code),
  testOverlayLocal: () => ipcRenderer.invoke('admin:test-overlay-local'),

  // Common
  openLink: (url) => ipcRenderer.invoke('common:open-link', url),
  quitApp: () => ipcRenderer.invoke('common:quit-app'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('common:set-auto-launch', enabled),
  setOverlayPosition: (pos) => ipcRenderer.invoke('common:set-overlay-position', pos),
  getDisplays: () => ipcRenderer.invoke('common:get-displays'),
  setOverlayDisplay: (id) => ipcRenderer.invoke('common:set-overlay-display', id),
  setOverlayOpacity: (opacity) => ipcRenderer.invoke('common:set-overlay-opacity', opacity),

  // Update system
  getUpdate: () => ipcRenderer.invoke('update:get'),
  checkUpdate: () => ipcRenderer.invoke('update:check-now'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  onUpdateStatus: (cb) => ipcRenderer.on('update:status', (_e, data) => cb(data)),

  // Library
  openLibrary: () => ipcRenderer.invoke('library:open'),
  libraryList: (opts) => ipcRenderer.invoke('library:list', opts || {}),
  librarySend: (data) => ipcRenderer.invoke('library:send', data),
  libraryRooms: () => ipcRenderer.invoke('library:rooms'),

  // Identity (pour les renvois depuis la library)
  getIdentity: () => ipcRenderer.invoke('identity:get'),
  setIdentity: (data) => ipcRenderer.invoke('identity:set', data),

  // Favoris (local par user)
  getFavorites: () => ipcRenderer.invoke('favorites:get'),
  toggleFavorite: (id) => ipcRenderer.invoke('favorites:toggle', id),

  // User panel
  getUserState: () => ipcRenderer.invoke('user:get-state'),
  onUserState: (cb) => ipcRenderer.on('user:state', (_e, data) => cb(data)),
  addUserCode: (code) => ipcRenderer.invoke('user:add-code', code),
  removeUserCode: (code) => ipcRenderer.invoke('user:remove-code', code),

  // Tray popup
  popupGetState: () => ipcRenderer.invoke('popup:get-state'),
  popupSetVolume: (v) => ipcRenderer.invoke('popup:set-volume', v),
  popupSetMuted: (m) => ipcRenderer.invoke('popup:set-muted', m),
  popupSetDisabled: (d) => ipcRenderer.invoke('popup:set-disabled', d),
  popupOpenApp: () => ipcRenderer.invoke('popup:open-app'),
  popupHide: () => ipcRenderer.invoke('popup:hide'),
  onPopupState: (cb) => ipcRenderer.on('popup:state', (_e, data) => cb(data))
});
