const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Client, GatewayIntentBits, Partials, ChannelType, PermissionFlagsBits, EmbedBuilder } = require('discord.js');

const PORT = Number(process.env.PORT) || 8787;
// Pas de valeur par defaut : sans ADMIN_PASSWORD, l'API admin est desactivee
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'config.json');
const LIBRARY_PATH = process.env.LIBRARY_PATH || path.join(__dirname, 'library.json');
const LIBRARY_MAX_ENTRIES = 5000;
const STATS_PATH = process.env.STATS_PATH || path.join(__dirname, 'stats.json');
// Classement hebdo : poste le dimanche a 18h, heure de Paris
const LEADERBOARD_TZ = 'Europe/Paris';
const LEADERBOARD_DAY = 0;   // dimanche
const LEADERBOARD_HOUR = 18;
// Pied de l'embed : sert aussi a reconnaitre nos messages de classement pour
// ne jamais les relayer vers les apps
const LEADERBOARD_FOOTER = 'MemeDrop · Classement hebdo';
const UPDATE_MANIFEST_URL = process.env.UPDATE_MANIFEST_URL || 'https://memedrop.57-131-40-94.sslip.io/latest.json';
const UPDATE_POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 min

const MEDIA_RE = {
  image: /\.(png|jpe?g|gif|webp|bmp)$/i,
  video: /\.(mp4|webm|mov|m4v)$/i,
  audio: /\.(mp3|wav|ogg|m4a|flac|opus)$/i
};

let config = loadConfig();
let library = loadLibrary();
let stats = loadStats();
let discordClient = null;
let reconnectTimer = null;
let discordStatus = 'stopped';
let discordTag = '';
const ownWebhookIds = new Set(); // IDs des webhooks que nous avons crees/utilises

const wss = new WebSocketServer({ noServer: true });
const clients = new Set();

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      botToken: raw.botToken || '',
      rooms: Array.isArray(raw.rooms) ? raw.rooms : []
    };
  } catch (_) {
    return { botToken: '', rooms: [] };
  }
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

// --- Bibliotheque ---

function loadLibrary() {
  try {
    const raw = JSON.parse(fs.readFileSync(LIBRARY_PATH, 'utf8'));
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.entries)) return raw.entries;
    return [];
  } catch (_) {
    return [];
  }
}

let librarySaveTimer = null;
function saveLibrary() {
  // Debounce les ecritures (les memes arrivent en rafale parfois)
  if (librarySaveTimer) return;
  librarySaveTimer = setTimeout(() => {
    librarySaveTimer = null;
    try { fs.writeFileSync(LIBRARY_PATH, JSON.stringify(library, null, 2)); }
    catch (e) { console.error('[library] save error:', e.message); }
  }, 2000);
}

function libraryHash(s) {
  // Hash simple non cryptographique pour dedup
  let h = 0;
  s = String(s);
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return 'e' + Math.abs(h).toString(36);
}

// --- Classement hebdo ---
// Compte les memes (avec media) envoyes par chaque personne, par salon. Le
// dimanche a 18h (heure de Paris), le bot poste le top 10 dans le channel de
// chaque salon puis remet les compteurs a zero.

// Date / heure actuelles a Paris : { day: 'YYYY-MM-DD', weekday: 0-6, hour }
function parisNow(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: LEADERBOARD_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: weekdays[parts.weekday],
    hour: parseInt(parts.hour, 10)
  };
}

function isLeaderboardTime(now) {
  return now.weekday === LEADERBOARD_DAY && now.hour >= LEADERBOARD_HOUR;
}

function loadStats() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
    return { rooms: raw.rooms || {}, lastPostedDay: raw.lastPostedDay || null };
  } catch (_) {
    // Premier lancement un dimanche soir : on ne poste pas un classement vide
    // tout de suite, on attend la semaine prochaine
    const now = parisNow();
    return { rooms: {}, lastPostedDay: isLeaderboardTime(now) ? now.day : null };
  }
}

let statsSaveTimer = null;
function saveStats() {
  if (statsSaveTimer) return;
  statsSaveTimer = setTimeout(() => {
    statsSaveTimer = null;
    try { fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2)); }
    catch (e) { console.error('[stats] save error:', e.message); }
  }, 2000);
}

// who : { key, userId, name, avatarUrl }
function recordMeme(roomCode, who) {
  if (!who || !who.key) return;
  if (!stats.rooms[roomCode]) stats.rooms[roomCode] = { since: Date.now(), users: {} };
  const users = stats.rooms[roomCode].users;
  const u = users[who.key] || (users[who.key] = { userId: who.userId || null, name: '', avatarUrl: null, count: 0 });
  // Garde le pseudo / avatar le plus recent
  u.name = who.name || u.name;
  u.avatarUrl = who.avatarUrl || u.avatarUrl;
  u.count += 1;
  saveStats();
}

// Les renvois depuis la bibliotheque passent par un webhook (ou le bot) : on
// note qui a clique "Envoyer" pour lui attribuer le meme a son arrivee.
const pendingAuthors = [];
function addPendingAuthor(channelId, content, who) {
  const now = Date.now();
  while (pendingAuthors.length && pendingAuthors[0].expires < now) pendingAuthors.shift();
  pendingAuthors.push({ channelId, content: String(content).trim(), who, expires: now + 60000 });
}
function takePendingAuthor(channelId, content) {
  const now = Date.now();
  const c = String(content || '').trim();
  const i = pendingAuthors.findIndex((p) => p.expires >= now && p.channelId === channelId && p.content === c);
  if (i < 0) return null;
  return pendingAuthors.splice(i, 1)[0].who;
}

// Qui compte pour ce message : l'auteur Discord, ou la personne qui a renvoye
// depuis la bibliotheque. null = message du bot sans auteur connu (pas compte).
function statsAuthorFor(message, author) {
  const botId = discordClient?.user?.id;
  const isRelay = !!message.webhookId || message.author.id === botId;
  if (isRelay) {
    const pending = takePendingAuthor(message.channelId, message.content);
    if (pending) return pending;
    if (message.author.id === botId) return null;
    return { key: 'name:' + author.name.toLowerCase(), userId: null, name: author.name, avatarUrl: author.avatarUrl };
  }
  return { key: message.author.id, userId: message.author.id, name: author.name, avatarUrl: author.avatarUrl };
}

function topUsers(roomCode, limit = 10) {
  const users = Object.values(stats.rooms[roomCode]?.users || {});
  return users.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, limit);
}

function plural(n, word) {
  return `${n} ${word}${n > 1 ? 's' : ''}`;
}

function buildLeaderboard(roomCode, preview) {
  const top = topUsers(roomCode);
  if (top.length === 0) return null;
  const total = Object.values(stats.rooms[roomCode].users).reduce((sum, u) => sum + u.count, 0);
  const medals = ['🥇', '🥈', '🥉'];
  const lines = top.map((u, i) => {
    const rank = medals[i] || `\`${String(i + 1).padStart(2, ' ')}.\``;
    return `${rank} **${u.name}** · ${plural(u.count, 'meme')}`;
  });
  const winner = top[0];
  const title = '🏆 Classement des memes de la semaine' + (preview ? ' (aperçu)' : '');
  const intro = `👑 **${winner.name}** est le roi des memes cette semaine avec **${plural(winner.count, 'meme')}** !`;
  const footer = `${LEADERBOARD_FOOTER} · ${plural(total, 'meme')} cette semaine`;
  const embed = new EmbedBuilder()
    .setColor(0xF5B700)
    .setTitle(title)
    .setDescription(intro + '\n\n' + lines.join('\n'))
    .setFooter({ text: footer })
    .setTimestamp(new Date());
  if (winner.avatarUrl) embed.setThumbnail(winner.avatarUrl);
  // Version texte si le bot n'a pas la permission "Integrer des liens"
  const text = `**${title}**\n${intro}\n\n${lines.join('\n')}\n-# ${footer}`;
  return { embed, text };
}

// Poste le classement d'un salon dans son channel. Renvoie true si poste.
async function postLeaderboard(room, preview) {
  const lb = buildLeaderboard(room.code, preview);
  if (!lb || !discordClient) return false;
  const channel = discordClient.channels.cache.get(room.channelId)
    || await discordClient.channels.fetch(room.channelId).catch(() => null);
  if (!channel || !channel.send) return false;
  const me = channel.guild?.members?.me;
  const canEmbed = !me || channel.permissionsFor(me)?.has(PermissionFlagsBits.EmbedLinks);
  // Pas de mentions : les pseudos sont en texte, personne n'est notifie
  const payload = canEmbed
    ? { embeds: [lb.embed], allowedMentions: { parse: [] } }
    : { content: lb.text, allowedMentions: { parse: [] } };
  await channel.send(payload);
  return true;
}

async function postAllLeaderboards() {
  for (const room of config.rooms) {
    try {
      if (await postLeaderboard(room, false)) console.log(`[leaderboard] poste pour ${room.code}`);
    } catch (e) {
      console.log(`[leaderboard] echec pour ${room.code}: ${e.message}`);
    }
  }
  // Nouvelle semaine : tout le monde repart de zero
  stats.rooms = {};
}

async function checkLeaderboardSchedule() {
  const now = parisNow();
  if (!isLeaderboardTime(now) || stats.lastPostedDay === now.day) return;
  if (discordStatus !== 'connected') return; // on reessaiera au prochain tour
  stats.lastPostedDay = now.day;
  await postAllLeaderboards();
  saveStats();
}

// Recupere l'identite Discord (pseudo + avatar) d'un user a partir de son ID.
// Prefere le nickname du serveur (member.displayName) si dispo, sinon globalName/username.
// Renvoie { name, avatarUrl } ou null si fetch echoue.
async function fetchDiscordIdentity(channel, userId) {
  if (!userId || !discordClient) return null;
  // Tente d'abord member (pour avoir le nickname du serveur)
  try {
    const member = await channel.guild.members.fetch(userId);
    return {
      name: member.displayName || member.user.globalName || member.user.username,
      avatarUrl: member.displayAvatarURL({ size: 128, extension: 'png' })
    };
  } catch (_) {}
  // Fallback : juste l'user global
  try {
    const user = await discordClient.users.fetch(userId);
    return {
      name: user.globalName || user.username,
      avatarUrl: user.displayAvatarURL({ size: 128, extension: 'png' })
    };
  } catch (_) {
    return null;
  }
}

// Recupere ou cree un webhook "MemeDrop Relay" pour pouvoir poster avec un
// pseudo + avatar custom (= l'auteur original du meme).
// Requiert la permission Manage Webhooks sur le bot dans le channel.
async function getOrCreateRelayWebhook(channel) {
  try {
    const all = await channel.fetchWebhooks();
    let wh = all.find((w) => w.name === 'MemeDrop Relay' && w.owner?.id === discordClient.user?.id);
    if (!wh) {
      wh = await channel.createWebhook({ name: 'MemeDrop Relay', reason: 'MemeDrop library relay' });
    }
    if (wh?.id) ownWebhookIds.add(wh.id);
    return wh;
  } catch (e) {
    console.log('[webhook] fetch/create failed: ' + (e.message || e));
    return null;
  }
}

function addToLibrary({ mediaUrl, mediaKind, audioUrl, text, author, source }) {
  // On stocke uniquement si il y a un media (les texte-seuls ne servent a rien dans la lib)
  if (!mediaUrl) return;
  const id = libraryHash(mediaUrl);
  const existing = library.find((e) => e.id === id);
  if (existing) {
    existing.usageCount = (existing.usageCount || 1) + 1;
    existing.lastSeenAt = Date.now();
    saveLibrary();
    return;
  }
  const entry = {
    id,
    mediaUrl,
    mediaKind: mediaKind || 'image',
    audioUrl: audioUrl || null,
    text: text || '',
    author: author || null,
    source: source || null,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    usageCount: 1
  };
  library.unshift(entry);
  if (library.length > LIBRARY_MAX_ENTRIES) {
    library.length = LIBRARY_MAX_ENTRIES;
  }
  saveLibrary();
}

function findRoomByCode(code) {
  return config.rooms.find((r) => r.code === code) || null;
}

function findRoomByChannelId(channelId) {
  return config.rooms.find((r) => r.channelId === channelId) || null;
}

function broadcastToRoom(roomCode, payload) {
  // Capture dans la bibliotheque (sauf si pas de media)
  if (payload && payload.type === 'meme' && payload.mediaUrl) {
    addToLibrary({
      mediaUrl: payload.mediaUrl,
      mediaKind: payload.mediaKind,
      audioUrl: payload.audioUrl,
      text: payload.text,
      author: payload.author,
      source: payload.source
    });
  }
  const data = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    if (ws._admin || ws._room === roomCode) {
      try { ws.send(data); } catch (_) {}
    }
  }
}

function broadcastToAll(payload) {
  const data = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) {
      try { ws.send(data); } catch (_) {}
    }
  }
}

function pickMediaFromAttachments(attachments) {
  if (!attachments || !attachments.size) return null;
  for (const a of attachments.values()) {
    const ct = (a.contentType || '').toLowerCase();
    const name = (a.name || a.url || '').split('?')[0];
    if (ct.startsWith('image/') || MEDIA_RE.image.test(name)) return { url: a.url, kind: 'image' };
    if (ct.startsWith('video/') || MEDIA_RE.video.test(name)) return { url: a.url, kind: 'video' };
    if (ct.startsWith('audio/') || MEDIA_RE.audio.test(name)) return { url: a.url, kind: 'audio' };
  }
  return null;
}

const TIKTOK_LONG_RE = /tiktok\.com\/(?:@[^/]+\/(?:video|photo)\/|v\/)([0-9]+)/i;
const TIKTOK_PHOTO_RE = /tiktok\.com\/@[^/]+\/photo\/[0-9]+/i;
const TIKTOK_SHORT_RE = /(?:vm|vt)\.tiktok\.com\/([A-Za-z0-9]+)/i;

function extractTikTokId(url) {
  if (!url) return null;
  const m = String(url).match(TIKTOK_LONG_RE);
  return m ? m[1] : null;
}

// Resout les short URLs tiktok (vm.tiktok.com / vt.tiktok.com) vers leur URL longue
// pour en extraire le video ID. Retourne null si echec.
async function resolveTikTokShortUrl(shortUrl) {
  try {
    const res = await fetch(shortUrl, { method: 'HEAD', redirect: 'follow' });
    return extractTikTokId(res.url);
  } catch (_) {
    return null;
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Recupere les infos TikTok via tikwm. Renvoie soit :
// - { kind: 'video', url: mp4Url }
// - { kind: 'image-audio', imageUrl, audioUrl } pour les TikTok photo+audio
// - null en cas d'echec
async function resolveTikTokDirectMp4(originalUrl, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    try {
      const apiUrl = 'https://tikwm.com/api/?url=' + encodeURIComponent(originalUrl);
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MemeDrop)' }
      });
      if (!res.ok) {
        console.log(`[tikwm] HTTP ${res.status} attempt ${i + 1}/${attempts}`);
        if (i < attempts - 1) await sleep(1500);
        continue;
      }
      const data = await res.json();
      if (data && data.code === 0 && data.data) {
        // TikTok photo+audio : data.images (array) + data.music
        if (Array.isArray(data.data.images) && data.data.images.length > 0) {
          const imageUrl = data.data.images[0];
          const audioUrl = data.data.music || null;
          return { kind: 'image-audio', imageUrl, audioUrl };
        }
        // TikTok video classique
        const play = data.data.play || data.data.wmplay;
        if (play) return { kind: 'video', url: play };
      }
      // Rate limited / video privee / autre
      const msg = (data && data.msg) || 'unknown';
      console.log(`[tikwm] code=${data && data.code} msg="${msg}" attempt ${i + 1}/${attempts}`);
      if (data && data.code === -1 && i < attempts - 1) {
        await sleep(2000);
        continue;
      }
      return null;
    } catch (e) {
      console.log(`[tikwm] error attempt ${i + 1}/${attempts}: ${e.message}`);
      if (i < attempts - 1) await sleep(1500);
    }
  }
  return null;
}

const INSTAGRAM_RE = /instagram\.com\/(reel|reels|p)\/([A-Za-z0-9_-]+)/i;
const TWITTER_RE = /(?:twitter\.com|x\.com)\/([^/\s?#]+)\/status\/(\d+)/i;
// YouTube : shorts, watch, youtu.be, embed, live. Les URLs googlevideo sont
// liees a l'IP du serveur -> on ne resout pas en MP4, l'overlay utilise l'embed.
const YOUTUBE_RE = /(?:youtube\.com\/(?:shorts\/|watch\?(?:[^#\s]*&)?v=|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i;

// Renvoie { id, vertical } ou null. vertical = Short (format 9:16)
function parseYouTubeUrl(url) {
  const m = String(url).match(YOUTUBE_RE);
  if (!m) return null;
  return { id: m[1], vertical: /\/shorts\//i.test(url) };
}

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function ytDlpGetUrlOnce(originalUrl, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let proc;
    try {
      proc = spawn('yt-dlp', [
        '-g',
        '-f', 'best[ext=mp4]/best',
        '--no-warnings',
        '--no-playlist',
        '--socket-timeout', '12',
        '--user-agent', MOBILE_UA,
        originalUrl
      ]);
    } catch (e) {
      console.log(`[yt-dlp] spawn error: ${e.message}`);
      return resolve(null);
    }
    let out = '';
    let err = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      console.log(`[yt-dlp] timeout after ${timeoutMs}ms for ${originalUrl}`);
      try { proc.kill(); } catch (_) {}
      resolve(null);
    }, timeoutMs);
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', (e) => {
      clearTimeout(timer);
      if (killed) return;
      console.log(`[yt-dlp] proc error: ${e.message}`);
      resolve(null);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return;
      const ms = Date.now() - t0;
      if (code !== 0) {
        const lastErr = err.trim().split('\n').pop() || '';
        console.log(`[yt-dlp] exit ${code} (${ms}ms) :: ${lastErr.slice(0, 200)}`);
        return resolve(null);
      }
      const url = (out.trim().split('\n')[0] || '').trim();
      if (!url || !url.startsWith('http')) {
        console.log(`[yt-dlp] invalid url output (${ms}ms): ${out.slice(0, 200)}`);
        return resolve(null);
      }
      console.log(`[yt-dlp] OK (${ms}ms) ${originalUrl}`);
      resolve(url);
    });
  });
}

// Wrapper avec retry : TikTok flag parfois les requetes consecutives, un retry
// apres delai resout souvent le probleme.
async function ytDlpGetUrl(originalUrl, timeoutMs = 25000, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    const url = await ytDlpGetUrlOnce(originalUrl, timeoutMs);
    if (url) return url;
    if (i < attempts - 1) {
      const wait = 1500 + i * 1000; // 1.5s, 2.5s
      console.log(`[yt-dlp] retry ${i + 2}/${attempts} in ${wait}ms`);
      await sleep(wait);
    }
  }
  return null;
}

function guessKindFromUrl(url) {
  const c = url.split('?')[0].split('#')[0].toLowerCase();
  if (/\.(mp4|webm|mov|m4v|m3u8)$/i.test(c)) return 'video';
  if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(c)) return 'image';
  if (/\.(mp3|wav|ogg|m4a|flac|opus)$/i.test(c)) return 'audio';
  return 'video'; // par defaut, on suppose video (cas du streaming)
}

// Instagram : utilise yt-dlp (les proxies publics ddinstagram/etc sont morts)
async function resolveInstagramMedia(originalUrl) {
  const direct = await ytDlpGetUrl(originalUrl);
  if (direct) return { url: direct, kind: guessKindFromUrl(direct) };
  return null;
}

// Twitter/X : essaie vxtwitter API (rapide, JSON propre), fallback yt-dlp
async function resolveTwitterMedia(originalUrl) {
  try {
    const m = String(originalUrl).match(TWITTER_RE);
    if (m) {
      const apiUrl = 'https://api.vxtwitter.com/' + encodeURIComponent(m[1]) + '/status/' + m[2];
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MemeDrop)' }
      });
      if (res.ok) {
        const data = await res.json();
        const items = (data && data.media_extended) || [];
        for (const it of items) {
          if (!it || !it.url) continue;
          if (it.type === 'video' || it.type === 'gif') return { url: it.url, kind: 'video' };
          if (it.type === 'image') return { url: it.url, kind: 'image' };
        }
      }
    }
  } catch (_) {}
  // Fallback yt-dlp
  const direct = await ytDlpGetUrl(originalUrl);
  if (direct) return { url: direct, kind: guessKindFromUrl(direct) };
  return null;
}

// Hostnames de CDN connus qui servent du media sans extension dans le path
const CDN_VIDEO_HOSTS = /(?:tiktokcdn|tiktokcdn-us|tiktokv|muscdn)/i;
const CDN_IMAGE_HOSTS = /(?:i\.imgur\.com|media\.tenor\.com)/i;

function pickMediaFromUrl(url) {
  const cleaned = url.split('?')[0].split('#')[0];
  if (MEDIA_RE.image.test(cleaned)) return { url, kind: 'image' };
  if (MEDIA_RE.video.test(cleaned)) return { url, kind: 'video' };
  if (MEDIA_RE.audio.test(cleaned)) return { url, kind: 'audio' };

  // Detection via le parametre mime_type (CDN qui ne mettent pas d'extension dans le path)
  if (/[?&]mime_type=video/i.test(url)) return { url, kind: 'video' };
  if (/[?&]mime_type=image/i.test(url)) return { url, kind: 'image' };
  if (/[?&]mime_type=audio/i.test(url)) return { url, kind: 'audio' };

  // Detection via le hostname (CDN connus)
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (CDN_VIDEO_HOSTS.test(h)) return { url, kind: 'video' };
    if (CDN_IMAGE_HOSTS.test(h)) return { url, kind: 'image' };
  } catch (_) {}

  return null;
}

function pickMediaFromEmbeds(embeds) {
  if (!embeds || !embeds.length) return null;
  for (const e of embeds) {
    // Pour les embeds TikTok : on accepte UNIQUEMENT le MP4 direct dans
    // embed.video.url. Pas de fallback iframe TikTok (cookie wall non cliquable).
    // Si pas de MP4 direct, on prend la thumbnail comme image statique.
    const isTikTokEmbed = extractTikTokId(e.url) || extractTikTokId(e.video?.url);

    const vidUrl = e.video?.url;
    if (vidUrl) {
      const c = vidUrl.split('?')[0];
      if (MEDIA_RE.video.test(c)) return { url: vidUrl, kind: 'video' };
    }

    if (isTikTokEmbed) {
      // TikTok embed sans MP4 direct -> fallback thumbnail statique
      if (e.thumbnail?.url) return { url: e.thumbnail.url, kind: 'image' };
      if (e.image?.url) return { url: e.image.url, kind: 'image' };
      continue;
    }

    if (e.image?.url) return { url: e.image.url, kind: 'image' };
    if (e.thumbnail?.url) return { url: e.thumbnail.url, kind: 'image' };
  }
  return null;
}

function extractUrls(text) {
  return text.match(/https?:\/\/[^\s<>]+/g) || [];
}

function cleanTextFromUrl(text, url) {
  return text.replace(url, '').replace(/\s+/g, ' ').trim();
}

// Parse une commande de duree custom en fin de texte: ":15", ":15s", ":60s"
// Retourne { text: texteNettoye, duration: msNumber | null }. Cap a 60s.
function parseCustomDuration(text) {
  if (!text) return { text: text || '', duration: null };
  const re = /\s*:(\d{1,2})s?\s*$/i;
  const m = text.match(re);
  if (!m) return { text, duration: null };
  const n = parseInt(m[1], 10);
  if (isNaN(n) || n < 1) return { text, duration: null };
  const duration = Math.min(60, n) * 1000;
  const cleaned = text.replace(re, '').trim();
  return { text: cleaned, duration };
}

// Parse une commande de timestamp de depart en fin de texte: "/5", "/30"
// Retourne { text: texteNettoye, startTime: secondsNumber | null }
// Si le texte contient une URL, on exige un espace devant le '/' pour ne pas
// matcher la fin d'une URL. Sinon (attachment seul), on accepte sans espace.
function parseStartTime(text) {
  if (!text) return { text: text || '', startTime: null };
  const hasUrl = /https?:\/\//i.test(text);
  const re = hasUrl ? /\s+\/(\d{1,3})\s*$/i : /\s*\/(\d{1,3})\s*$/i;
  const m = text.match(re);
  if (!m) return { text, startTime: null };
  const n = parseInt(m[1], 10);
  if (isNaN(n) || n < 0) return { text, startTime: null };
  const cleaned = text.replace(re, '').trim();
  return { text: cleaned, startTime: n };
}

async function handleIncomingMessage(message) {
  const room = findRoomByChannelId(message.channelId);
  if (!room) return; // ce channel n'est pas mappe a une room

  const rawText = (message.content || '').trim();
  // "!!STOP" (exactement, en majuscules) : coupe le meme en cours s'il vient de ce salon
  if (rawText === '!!STOP') {
    broadcastToRoom(room.code, { type: 'stop', roomCode: room.code });
    return;
  }
  // Parse les commandes en fin de texte : ":Ns" pour duree, "/N" pour timestamp de depart.
  // Les deux peuvent etre combines dans n'importe quel ordre.
  let textAfterCmds = rawText;
  let customDuration = null;
  let startTime = null;
  for (let i = 0; i < 2; i++) {
    const dur = parseCustomDuration(textAfterCmds);
    if (dur.duration != null) { customDuration = dur.duration; textAfterCmds = dur.text; continue; }
    const st = parseStartTime(textAfterCmds);
    if (st.startTime != null) { startTime = st.startTime; textAfterCmds = st.text; continue; }
    break;
  }
  const text = textAfterCmds;
  const author = {
    name: message.member?.displayName || message.author.globalName || message.author.username,
    avatarUrl: message.author.displayAvatarURL({ size: 128, extension: 'png' })
  };
  // Source = provenance Discord : nom du serveur + icone du serveur (guild)
  // Fallback sur le nom de la room MemeDrop si pas d'info guild.
  const source = {
    guildName: message.guild?.name || null,
    guildIcon: message.guild?.iconURL?.({ size: 128, extension: 'png' }) || null,
    roomName: room.name || null,
    roomCode: room.code
  };

  const statsAuthor = statsAuthorFor(message, author);

  // helper pour construire le payload meme avec la duration custom propagee
  // forceDuration: true indique au client d'utiliser duration tel quel
  // (sans le combiner avec la duree du media)
  // startTime: secondes pour demarrer la lecture (video/audio) plus tard
  const meme = (extra) => {
    // Appele uniquement au moment de diffuser : un meme avec media = +1 au classement
    if (extra.mediaUrl) recordMeme(room.code, statsAuthor);
    return memePayload(extra);
  };
  const memePayload = (extra) => ({
    type: 'meme',
    author,
    source,
    duration: customDuration,
    forceDuration: customDuration != null,
    startTime,
    ...extra
  });

  const fromAttach = pickMediaFromAttachments(message.attachments);
  if (fromAttach) {
    broadcastToRoom(room.code, meme({ mediaUrl: fromAttach.url, mediaKind: fromAttach.kind, text }));
    return;
  }

  const urls = extractUrls(text);
  for (const u of urls) {
    // TikTok : essayer tikwm puis yt-dlp en fallback (les 2 evitent le cookie wall)
    if (TIKTOK_LONG_RE.test(u) || TIKTOK_SHORT_RE.test(u)) {
      const tt = await resolveTikTokDirectMp4(u);
      if (tt && tt.kind === 'image-audio') {
        broadcastToRoom(room.code, meme({
          mediaUrl: tt.imageUrl,
          mediaKind: 'image-audio',
          audioUrl: tt.audioUrl,
          text: cleanTextFromUrl(text, u)
        }));
        return;
      }
      let mp4 = tt && tt.kind === 'video' ? tt.url : null;
      if (!mp4) {
        // Fallback yt-dlp (gere mieux le rate limit / videos privees / variants)
        mp4 = await ytDlpGetUrl(u);
      }
      if (mp4) {
        broadcastToRoom(room.code, meme({ mediaUrl: mp4, mediaKind: 'video', text: cleanTextFromUrl(text, u) }));
        return;
      }
      // Pas de fallback iframe : cause un cookie wall qu'on peut pas cliquer.
      // On laisse le flow continuer pour potentiellement chopper la thumbnail via embed Discord.
    }

    // Instagram (reel/reels/p) : resolution media direct via yt-dlp
    if (INSTAGRAM_RE.test(u)) {
      const ig = await resolveInstagramMedia(u);
      if (ig) {
        broadcastToRoom(room.code, meme({ mediaUrl: ig.url, mediaKind: ig.kind, text: cleanTextFromUrl(text, u) }));
        return;
      }
    }

    // YouTube (Shorts inclus) : lu via l'embed YouTube dans l'overlay
    const yt = parseYouTubeUrl(u);
    if (yt) {
      const ytUrl = yt.vertical
        ? 'https://www.youtube.com/shorts/' + yt.id
        : 'https://www.youtube.com/watch?v=' + yt.id;
      broadcastToRoom(room.code, meme({ mediaUrl: ytUrl, mediaKind: 'youtube', text: cleanTextFromUrl(text, u) }));
      return;
    }

    // Twitter/X : resolution video via vxtwitter API (rapide) ou yt-dlp en fallback
    if (TWITTER_RE.test(u)) {
      const tw = await resolveTwitterMedia(u);
      if (tw) {
        broadcastToRoom(room.code, meme({ mediaUrl: tw.url, mediaKind: tw.kind, text: cleanTextFromUrl(text, u) }));
        return;
      }
    }

    const m = pickMediaFromUrl(u);
    if (m) {
      broadcastToRoom(room.code, meme({ mediaUrl: m.url, mediaKind: m.kind, text: cleanTextFromUrl(text, u) }));
      return;
    }
  }

  const fromEmbedNow = pickMediaFromEmbeds(message.embeds);
  if (fromEmbedNow) {
    const usedUrl = urls[0];
    broadcastToRoom(room.code, meme({
      mediaUrl: fromEmbedNow.url,
      mediaKind: fromEmbedNow.kind,
      text: usedUrl ? cleanTextFromUrl(text, usedUrl) : text
    }));
    return;
  }

  if (urls.length > 0) {
    const onUpdate = (_oldMsg, newMsg) => {
      if (newMsg.id !== message.id) return;
      const m = pickMediaFromEmbeds(newMsg.embeds);
      if (m) {
        cleanup();
        broadcastToRoom(room.code, meme({
          mediaUrl: m.url,
          mediaKind: m.kind,
          text: cleanTextFromUrl(text, urls[0])
        }));
      }
    };
    const cleanup = () => {
      if (discordClient) discordClient.off('messageUpdate', onUpdate);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      cleanup();
      if (text) broadcastToRoom(room.code, meme({ mediaUrl: null, mediaKind: null, text }));
    }, 5000);
    if (discordClient) discordClient.on('messageUpdate', onUpdate);
    return;
  }

  if (text) broadcastToRoom(room.code, meme({ mediaUrl: null, mediaKind: null, text }));
}

function setStatus(status, tag = '') {
  discordStatus = status;
  discordTag = tag;
  console.log(`[discord] ${status}${tag ? ' as ' + tag : ''}`);
}

function startDiscord() {
  stopDiscord();
  if (!config.botToken) {
    setStatus('unconfigured');
    return;
  }
  setStatus('connecting');

  discordClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ],
    partials: [Partials.Message, Partials.Channel]
  });

  discordClient.once('clientReady', () => {
    setStatus('connected', discordClient.user.tag);
  });

  discordClient.on('messageCreate', (message) => {
    // On accepte nos propres messages bot ET ceux postes via nos webhooks de relai.
    // Tous les autres bots sont ignores.
    if (message.author.bot) {
      const isOwnBot = message.author.id === discordClient.user?.id;
      const isLeaderboard = message.embeds.some((e) => (e.footer?.text || '').startsWith(LEADERBOARD_FOOTER))
        || (message.content || '').includes(LEADERBOARD_FOOTER);
      if (isOwnBot && isLeaderboard) return;
      const isOwnWebhook = ownWebhookIds.has(message.webhookId || message.author.id);
      if (!isOwnBot && !isOwnWebhook) return;
    }
    handleIncomingMessage(message);
  });

  discordClient.on('error', (err) => {
    setStatus('error: ' + err.message);
    scheduleReconnect();
  });

  discordClient.on('shardDisconnect', () => {
    setStatus('disconnected');
    scheduleReconnect();
  });

  discordClient.login(config.botToken).catch((err) => {
    setStatus('login_failed: ' + err.message);
    scheduleReconnect();
  });
}

function stopDiscord() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (discordClient) {
    try { discordClient.destroy(); } catch (_) {}
    discordClient = null;
  }
  setStatus('stopped');
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startDiscord();
  }, 15000);
}

// --- HTTP server ---

function send(res, code, payload, type = 'application/json') {
  res.statusCode = code;
  res.setHeader('Content-Type', type);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Password');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.end(type === 'application/json' ? JSON.stringify(payload) : payload);
}

function isAdminPassword(pwd) {
  if (!ADMIN_PASSWORD || typeof pwd !== 'string' || !pwd) return false;
  const a = Buffer.from(pwd);
  const b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function checkAdmin(req) {
  return isAdminPassword(req.headers['x-admin-password']);
}

// Permissions demandees a l'invitation du bot : voir les salons, envoyer des
// messages (+ embed du classement), lire l'historique, gerer les webhooks
// (renvoi depuis la bibliotheque)
const BOT_INVITE_PERMISSIONS = PermissionFlagsBits.ViewChannel
  | PermissionFlagsBits.SendMessages
  | PermissionFlagsBits.EmbedLinks
  | PermissionFlagsBits.ReadMessageHistory
  | PermissionFlagsBits.ManageWebhooks;

function botInviteUrl() {
  const id = discordClient?.user?.id;
  if (!id) return null;
  return 'https://discord.com/oauth2/authorize?client_id=' + id
    + '&scope=bot&permissions=' + BOT_INVITE_PERMISSIONS.toString();
}

function roomInfo(r, perRoom) {
  return {
    code: r.code,
    channelId: r.channelId,
    name: r.name || '',
    connectedClients: perRoom[r.code] || 0
  };
}

// Tous les serveurs Discord ou le bot est present, avec leurs salons texte
// et les salons MemeDrop rattaches. Les salons MemeDrop dont le channel n'est
// dans aucun serveur connu sont renvoyes a part (orphans).
function buildGuildsSummary() {
  const perRoom = countClientsPerRoom();
  const seenRoomCodes = new Set();
  const guilds = [];
  const cache = discordClient?.guilds?.cache;
  if (cache) {
    for (const g of cache.values()) {
      const me = g.members.me;
      const channels = [...g.channels.cache.values()]
        .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
        .sort((a, b) => a.rawPosition - b.rawPosition)
        .map((c) => {
          const perms = me ? c.permissionsFor(me) : null;
          return {
            id: c.id,
            name: c.name,
            canRead: !!perms?.has(PermissionFlagsBits.ViewChannel),
            canWebhook: !!perms?.has(PermissionFlagsBits.ManageWebhooks)
          };
        });
      const rooms = config.rooms
        .filter((r) => g.channels.cache.has(r.channelId))
        .map((r) => {
          seenRoomCodes.add(r.code);
          return { ...roomInfo(r, perRoom), channelName: g.channels.cache.get(r.channelId)?.name || '' };
        });
      guilds.push({
        id: g.id,
        name: g.name,
        iconUrl: g.iconURL({ size: 64, extension: 'png' }) || null,
        memberCount: g.memberCount || 0,
        channels,
        rooms
      });
    }
  }
  guilds.sort((a, b) => a.name.localeCompare(b.name));
  const orphans = config.rooms
    .filter((r) => !seenRoomCodes.has(r.code))
    .map((r) => roomInfo(r, perRoom));
  return { guilds, orphans };
}

// Code de salon aleatoire lisible (sans 0/o/1/l pour eviter les confusions)
function generateRoomCode() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  for (;;) {
    let code = '';
    for (const b of crypto.randomBytes(6)) code += alphabet[b % alphabet.length];
    if (!findRoomByCode(code)) return code;
  }
}

// Renvoie l'array de room codes que le client est autorise a manipuler.
// Admin = tous les rooms. User = uniquement ceux passes en header X-User-Codes.
function getAllowedRoomCodes(req) {
  if (checkAdmin(req)) {
    return config.rooms.map((r) => r.code);
  }
  const raw = req.headers['x-user-codes'];
  if (!raw) return [];
  const codes = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  // Filtrer ceux qui existent reellement
  const known = new Set(config.rooms.map((r) => r.code));
  return codes.filter((c) => known.has(c));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function countClientsPerRoom() {
  const map = {};
  for (const ws of clients) {
    if (ws._room) map[ws._room] = (map[ws._room] || 0) + 1;
  }
  return map;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, '');

  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    return send(res, 200, { ok: true });
  }

  if (url.pathname === '/admin/status' && req.method === 'GET') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    const perRoom = countClientsPerRoom();
    return send(res, 200, {
      status: discordStatus,
      tag: discordTag,
      inviteUrl: botInviteUrl(),
      clients: clients.size,
      hasToken: !!config.botToken,
      rooms: config.rooms.map((r) => roomInfo(r, perRoom))
    });
  }

  // Classement en cours (depuis le dernier dimanche 18h)
  if (url.pathname === '/admin/leaderboard' && req.method === 'GET') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    const rooms = {};
    for (const r of config.rooms) rooms[r.code] = topUsers(r.code);
    return send(res, 200, { rooms, lastPostedDay: stats.lastPostedDay });
  }

  // Poste un apercu du classement en cours dans le channel d'un salon (sans remise a zero)
  if (url.pathname === '/admin/leaderboard/post' && req.method === 'POST') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    try {
      const body = await readJson(req);
      const room = findRoomByCode(String(body.code || ''));
      if (!room) return send(res, 404, { error: 'room_not_found' });
      if (!topUsers(room.code).length) return send(res, 200, { ok: false, error: 'empty' });
      const posted = await postLeaderboard(room, true);
      return send(res, posted ? 200 : 502, { ok: posted });
    } catch (e) {
      return send(res, 500, { error: 'post_failed', message: e.message });
    }
  }

  if (url.pathname === '/admin/guilds' && req.method === 'GET') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    return send(res, 200, buildGuildsSummary());
  }

  const leaveMatch = url.pathname.match(/^\/admin\/guilds\/(\d+)$/);
  if (leaveMatch && req.method === 'DELETE') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    const guild = discordClient?.guilds?.cache.get(leaveMatch[1]);
    if (!guild) return send(res, 404, { error: 'guild_not_found' });
    try {
      // Les salons MemeDrop de ce serveur deviennent inutiles : on les retire
      const before = config.rooms.length;
      config.rooms = config.rooms.filter((r) => !guild.channels.cache.has(r.channelId));
      saveConfig();
      await guild.leave();
      const removedRooms = before - config.rooms.length;
      console.log(`[admin] bot retire du serveur ${guild.name} (${guild.id}), ${removedRooms} salon(s) supprime(s)`);
      return send(res, 200, { ok: true, removedRooms });
    } catch (e) {
      return send(res, 502, { error: 'leave_failed', message: e.message });
    }
  }

  if (url.pathname === '/admin/token' && req.method === 'POST') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    try {
      const body = await readJson(req);
      if (typeof body.botToken !== 'string' || !body.botToken.trim()) {
        return send(res, 400, { error: 'missing_token' });
      }
      config.botToken = body.botToken.trim();
      saveConfig();
      startDiscord();
      return send(res, 200, { ok: true });
    } catch {
      return send(res, 400, { error: 'bad_json' });
    }
  }

  if (url.pathname === '/admin/rooms' && req.method === 'GET') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    const perRoom = countClientsPerRoom();
    return send(res, 200, { rooms: config.rooms.map((r) => roomInfo(r, perRoom)) });
  }

  if (url.pathname === '/admin/rooms' && req.method === 'POST') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    try {
      const body = await readJson(req);
      // Code vide = genere automatiquement
      const code = String(body.code || '').trim() || generateRoomCode();
      const channelId = String(body.channelId || '').trim();
      const name = String(body.name || '').trim();
      if (!/^\d{5,25}$/.test(channelId)) return send(res, 400, { error: 'missing_fields' });
      if (!/^[A-Za-z0-9_-]{2,40}$/.test(code)) return send(res, 400, { error: 'invalid_code' });
      const existing = findRoomByCode(code);
      if (existing) {
        existing.channelId = channelId;
        existing.name = name;
      } else {
        config.rooms.push({ code, channelId, name });
      }
      saveConfig();
      return send(res, 200, { ok: true, code });
    } catch {
      return send(res, 400, { error: 'bad_json' });
    }
  }

  const delMatch = url.pathname.match(/^\/admin\/rooms\/([^/]+)$/);
  if (delMatch && req.method === 'DELETE') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    const code = delMatch[1];
    const before = config.rooms.length;
    config.rooms = config.rooms.filter((r) => r.code !== code);
    saveConfig();
    return send(res, 200, { ok: true, removed: before - config.rooms.length });
  }

  if (url.pathname === '/admin/test' && req.method === 'POST') {
    if (!checkAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    try {
      const body = await readJson(req).catch(() => ({}));
      const code = body && body.code;
      const payload = {
        type: 'meme',
        mediaUrl: null,
        mediaKind: null,
        text: code ? `Test broadcast salon ${code}` : 'Test broadcast (tous salons)'
      };
      if (code) broadcastToRoom(code, payload);
      else broadcastToAll(payload);
      return send(res, 200, { ok: true });
    } catch {
      return send(res, 400, { error: 'bad_json' });
    }
  }

  // Bibliotheque : liste paginee filtree par codes du user (ou tous si admin)
  if (url.pathname === '/library' && req.method === 'GET') {
    const allowedCodes = getAllowedRoomCodes(req);
    if (allowedCodes.length === 0) return send(res, 401, { error: 'unauthorized' });
    const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '200', 10)));
    const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10));
    const allowedSet = new Set(allowedCodes);
    const filtered = library.filter((e) => e.source && allowedSet.has(e.source.roomCode));
    const slice = filtered.slice(offset, offset + limit);
    return send(res, 200, { total: filtered.length, entries: slice });
  }

  // Envoyer un media (depuis la bibliotheque ou directement) vers un salon
  // Body : { mediaUrl, mediaKind?, text?, roomCode } - poste le media dans le channel Discord
  if (url.pathname === '/library/send' && req.method === 'POST') {
    const allowedCodes = getAllowedRoomCodes(req);
    if (allowedCodes.length === 0) return send(res, 401, { error: 'unauthorized' });
    try {
      const body = await readJson(req);
      const targetCode = String(body.roomCode || '').trim();
      const mediaUrl = String(body.mediaUrl || '').trim();
      const text = String(body.text || '').trim();
      if (!targetCode) return send(res, 400, { error: 'missing_roomCode' });
      if (!mediaUrl && !text) return send(res, 400, { error: 'missing_content' });
      if (!allowedCodes.includes(targetCode)) return send(res, 403, { error: 'forbidden_room' });
      const room = findRoomByCode(targetCode);
      if (!room) return send(res, 404, { error: 'room_not_found' });
      if (!discordClient || discordStatus !== 'connected') {
        return send(res, 503, { error: 'bot_not_connected' });
      }
      try {
        const channel = discordClient.channels.cache.get(room.channelId)
          || await discordClient.channels.fetch(room.channelId);
        if (!channel || !channel.send) return send(res, 502, { error: 'channel_unavailable' });
        // URL en premier, texte + commandes (:Ns, /N) en fin pour que le parser les detecte
        const content = [mediaUrl, text].filter(Boolean).join('\n');

        // Determine l'identite a afficher :
        // 1. Discord User ID fourni -> fetch via API (pseudo + avatar reels)
        // 2. Sinon auteur original du meme (fallback)
        let finalName = null;
        let finalAvatar = null;
        let senderIdentified = false;
        const senderId = (body.senderDiscordId && String(body.senderDiscordId).trim()) || null;
        if (senderId) {
          const identity = await fetchDiscordIdentity(channel, senderId);
          if (identity) {
            finalName = identity.name;
            finalAvatar = identity.avatarUrl;
            senderIdentified = true;
          } else {
            console.log('[library/send] fetchDiscordIdentity failed for id=' + senderId);
          }
        }
        if (!finalName) {
          // Fallback : auteur original du meme stocke dans la library
          const entryHash = libraryHash(mediaUrl);
          const entry = library.find((e) => e.id === entryHash);
          finalName = entry?.author?.name || null;
          finalAvatar = entry?.author?.avatarUrl || null;
        }

        // Pour le classement : le meme compte pour celui qui le renvoie
        if (finalName) {
          addPendingAuthor(channel.id, content, senderIdentified
            ? { key: senderId, userId: senderId, name: finalName, avatarUrl: finalAvatar }
            : { key: 'name:' + String(finalName).toLowerCase(), userId: null, name: finalName, avatarUrl: finalAvatar });
        }

        // Tente d'utiliser un webhook pour poster sous l'identite choisie
        if (finalName) {
          const webhook = await getOrCreateRelayWebhook(channel);
          if (webhook) {
            try {
              const safeName = String(finalName).slice(0, 80);
              await webhook.send({
                content,
                username: safeName,
                avatarURL: finalAvatar || undefined
              });
              return send(res, 200, { ok: true, via: 'webhook' });
            } catch (e) {
              console.log('[library/send] webhook send failed, falling back: ' + e.message);
              // continue vers fallback
            }
          }
        }

        // Fallback : poste classique en tant que bot (permission Manage Webhooks manquante ?)
        await channel.send({ content });
        return send(res, 200, { ok: true, via: 'bot' });
      } catch (e) {
        console.error('[library/send] discord error:', e.message);
        return send(res, 500, { error: 'discord_send_failed', detail: e.message });
      }
    } catch {
      return send(res, 400, { error: 'bad_json' });
    }
  }

  send(res, 404, { error: 'not_found' });
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== '/feed') {
    socket.destroy();
    return;
  }

  const adminParam = url.searchParams.get('admin');
  const code = url.searchParams.get('code');

  // Auth admin via mdp
  if (adminParam) {
    if (!isAdminPassword(adminParam)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._admin = true;
      ws._room = null;
      clients.add(ws);
      ws.send(JSON.stringify({ type: 'hello', status: discordStatus, tag: discordTag, admin: true }));
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
    });
    return;
  }

  // Auth user via code de salon
  if (!code) { socket.destroy(); return; }
  const room = findRoomByCode(code);
  if (!room) { socket.destroy(); return; }

  wss.handleUpgrade(req, socket, head, (ws) => {
    ws._admin = false;
    ws._room = room.code;
    clients.add(ws);
    ws.send(JSON.stringify({ type: 'hello', status: discordStatus, tag: discordTag, room: room.code, roomName: room.name }));
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
  });
});

// Poll le manifest latest.json (site de telechargement) pour detecter une nouvelle version et la pusher aux clients
let lastKnownReleaseTag = null;
async function pollLatestRelease() {
  try {
    const res = await fetch(UPDATE_MANIFEST_URL, {
      headers: { 'User-Agent': 'MemeDrop-Server' },
      cache: 'no-store'
    });
    if (!res.ok) return;
    const data = await res.json();
    const tag = data.version ? 'v' + String(data.version).replace(/^v/i, '').trim() : '';
    if (!tag) return;
    if (lastKnownReleaseTag === null) {
      lastKnownReleaseTag = tag;
      console.log('[update] initial release tag: ' + tag);
      return;
    }
    if (tag !== lastKnownReleaseTag) {
      console.log('[update] new release detected: ' + lastKnownReleaseTag + ' -> ' + tag);
      lastKnownReleaseTag = tag;
      broadcastToAll({ type: 'update-available', tag });
    }
  } catch (e) {
    console.log('[update] poll error: ' + e.message);
  }
}

server.listen(PORT, () => {
  console.log(`[memedrop-server] listening on :${PORT}`);
  if (!ADMIN_PASSWORD) console.warn('[memedrop-server] ADMIN_PASSWORD non defini : API admin desactivee');
  startDiscord();
  // Premier check au demarrage, puis toutes les 5 min
  pollLatestRelease();
  setInterval(pollLatestRelease, UPDATE_POLL_INTERVAL_MS);
  // Classement hebdo : verifie chaque minute si c'est dimanche 18h a Paris
  setInterval(() => { checkLeaderboardSchedule().catch((e) => console.log('[leaderboard] ' + e.message)); }, 60 * 1000);
});

function flushStats() {
  try { fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2)); } catch (_) {}
}
process.on('SIGTERM', () => { flushStats(); stopDiscord(); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { flushStats(); stopDiscord(); server.close(() => process.exit(0)); });
