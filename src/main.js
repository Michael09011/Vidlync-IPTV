const { randomUUID } = require('node:crypto');
const { fetchText } = require('./playlist-fetch');
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const { session } = require('electron');
const path = require('path');
const fs = require('fs');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { StreamConversion, findMediaExecutable } = require('./stream-conversion');

// Settings file stored in userData
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
function loadSettingsSync() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {};
    }
  } catch (e) {}
  return {};
}
function saveSettingsSync(s) {
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), 'utf8'); } catch (e) {}
}

// Read settings synchronously before app ready so we can apply GPU setting
const _initialSettings = loadSettingsSync();
try {
  if (_initialSettings.disableHardwareAcceleration !== false) {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
  }
  // Enable H.265 decoding support
  app.commandLine.appendSwitch('--enable-hevc-decoding');
  app.commandLine.appendSwitch('--enable-features', 'PlatformHEVCDecoderSupport,HEVCDecoder');
  app.commandLine.appendSwitch('--enable-accelerated-video-decode');
  app.commandLine.appendSwitch('--disable-web-security');
  app.commandLine.appendSwitch('--allow-running-insecure-content');
} catch (e) { /* ignore */ }

const RULES_FILE = path.join(app.getPath('userData'), 'auth_rules.json');
let authRules = [];

function loadAuthRules() {
  try {
    if (fs.existsSync(RULES_FILE)) {
      authRules = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')) || [];
    }
  } catch (e) { authRules = []; }
}

function saveAuthRules() {
  try { fs.writeFileSync(RULES_FILE, JSON.stringify(authRules, null, 2)); } catch (e) {}
}

loadAuthRules();

const PLAYLISTS_FILE = path.join(app.getPath('userData'), 'playlists.json');
let playlists = [];

function loadPlaylists() {
  try {
    if (fs.existsSync(PLAYLISTS_FILE)) {
      const stored = JSON.parse(fs.readFileSync(PLAYLISTS_FILE, 'utf8'));
      playlists = Array.isArray(stored) ? stored.filter(entry => entry && typeof entry === 'object')
        .map((entry, index) => ({ ...entry, id: entry.id || `legacy-${index}` })) : [];
    } else {
      // First run: initialize with default playlists
      playlists = [
        { id: 'sample-playlist', name: '샘플 플레이리스트', url: '', content: '#EXTM3U\n#EXTINF:-1,샘플 채널\nhttp://example.com/sample.m3u8' }
      ];
      savePlaylists(); // Save the initial playlists
    }
  } catch (e) { playlists = []; }
}

function savePlaylists() {
  const temporary = PLAYLISTS_FILE + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(playlists, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, PLAYLISTS_FILE);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

loadPlaylists();

const conversion = new StreamConversion();
let playbackToken;
let playbackOwner;
let playbackHeaders = {};
const playbackRequests = new Set();
const headerValidator = import('../app/stream-headers.mjs');
let pendingCleanup = Promise.resolve();
let externalProcess;

function stopPlayback() {
  playbackToken = undefined;
  playbackOwner = undefined;
  playbackHeaders = {};
  playbackRequests.clear();
  const external = externalProcess;
  externalProcess = undefined;
  const stopping = [pendingCleanup, conversion.stop(), stopMpv(), stopChild(external)];
  pendingCleanup = Promise.allSettled(stopping).then(() => {});
  return pendingCleanup;
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
  return new Promise(resolve => {
    const force = setTimeout(() => child.kill('SIGKILL'), 650);
    child.once('close', () => { clearTimeout(force); resolve(); });
    child.kill();
  });
}

ipcMain.handle('playback:begin', async (event, token, inputHeaders) => {
  if (typeof token !== 'string' || token.length > 64) return;
  const { streamHeaders } = await headerValidator;
  const cleanup = stopPlayback();
  playbackToken = token;
  playbackOwner = event.sender?.id;
  playbackHeaders = streamHeaders(inputHeaders);
  await cleanup;
});

ipcMain.handle('playback:request-headers', async (event, token, input) => {
  const url = (await playlistParser).playlistUrl(input).split('#')[0];
  if (!url || playbackToken !== token || event.sender?.id !== playbackOwner) return false;
  playbackRequests.delete(url);
  playbackRequests.add(url);
  if (playbackRequests.size > 512) playbackRequests.delete(playbackRequests.values().next().value);
  return true;
});

ipcMain.handle('start-ffmpeg-stream', async (event, token, input, mode) => {
  try {
    const url = (await playlistParser).streamUrl(input);
    const isCurrent = () => playbackToken === token && typeof token === 'string';
    if (!isCurrent() || !url || !['legacy', 'remux', 'hardware'].includes(mode) ||
        !/^(?:https?|rtmps?|rtp|udp):/i.test(url)) throw new Error('지원하지 않는 변환 요청입니다');
    await pendingCleanup;
    return { ok: true, ...await conversion.start(url, mode, isCurrent, playbackHeaders) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('stop-ffmpeg-stream', (event, token) => {
  if (playbackToken === token) return conversion.stop();
});

const BACKUP_DIR = path.join(app.getPath('userData'), 'playlists_backups');

function ensureBackupDir() {
  try { if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch (e) {}
}

function savePlaylistsBackup() {
  try {
    ensureBackupDir();
    const name = `playlists_backup_${Date.now()}.json`;
    const full = path.join(BACKUP_DIR, name);
    fs.writeFileSync(full, JSON.stringify(playlists, null, 2), 'utf8');
    // prune old backups (keep last 20)
    const files = fs.readdirSync(BACKUP_DIR).map(f => ({ f, t: fs.statSync(path.join(BACKUP_DIR,f)).mtimeMs })).sort((a,b)=>b.t-a.t);
    if (files.length > 20) {
      for (let i = 20; i < files.length; i++) {
        try { fs.unlinkSync(path.join(BACKUP_DIR, files[i].f)); } catch (e) {}
      }
    }
    return { ok: true, path: full };
  } catch (e) { return { ok: false, error: e.message }; }
}

ipcMain.handle('playlists:backups', async () => {
  try {
    ensureBackupDir();
    const files = fs.readdirSync(BACKUP_DIR).map(f => ({ name: f, path: path.join(BACKUP_DIR, f), mtime: fs.statSync(path.join(BACKUP_DIR,f)).mtimeMs }));
    files.sort((a,b)=>b.mtime-a.mtime);
    return { ok: true, backups: files };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('playlists:restore', async (event, filename) => {
  try {
    const full = path.join(BACKUP_DIR, filename);
    if (!fs.existsSync(full)) return { ok: false, error: 'not found' };
    const data = JSON.parse(fs.readFileSync(full, 'utf8'));
    if (!Array.isArray(data)) return { ok: false, error: 'invalid backup' };
    // backup current before restore
    savePlaylistsBackup();
    playlists = data.map(p => ({ id: p.id || Date.now().toString(), name: p.name||'', url: p.url||'', sourceUrl: p.sourceUrl||'', epgUrl: p.epgUrl||'', content: p.content||'', externalPlayerOnly: typeof p.externalPlayerOnly === 'boolean' ? p.externalPlayerOnly : false, created: p.created||new Date().toISOString() }));
    savePlaylists();
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('playlists:createBackup', async () => {
  try {
    const r = savePlaylistsBackup();
    return r;
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('playlists:openBackupDir', async () => {
  try {
    ensureBackupDir();
    const res = await shell.openPath(BACKUP_DIR);
    return { ok: true, result: res };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Settings IPC: get/set and restart
ipcMain.handle('settings:get', async () => {
  return loadSettingsSync();
});
ipcMain.handle('settings:set', async (event, obj) => {
  const cur = loadSettingsSync();
  const next = Object.assign({}, cur, obj || {});
  saveSettingsSync(next);
  return { ok: true };
});
ipcMain.handle('app:restart', async () => {
  try {
    app.relaunch();
    app.quit();
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message } }
});

ipcMain.handle('open-external', async (event, url) => {
  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message } }
});

async function spawnExternal(url, executable, token) {
  const validated = (await playlistParser).streamUrl(url);
  if (!validated || (token && playbackToken !== token)) throw new Error('Invalid playback request');
  const child = spawn(executable, [validated], { stdio: 'ignore', windowsHide: true });
  externalProcess = child;
  child.on('error', () => {});
  child.on('close', () => { if (externalProcess === child) externalProcess = undefined; });
  await once(child, 'spawn');
  return { ok: true, pid: child.pid };
}

ipcMain.handle('spawn-vlc', async (event, url, executable, token) => {
  const defaultPath = process.platform === 'darwin' ? '/Applications/VLC.app/Contents/MacOS/VLC'
    : process.platform === 'win32' ? 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe' : 'vlc';
  try { return await spawnExternal(url, executable || defaultPath, token); }
  catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.handle('spawn-iina', async (event, url, executable, token) => {
  const defaultPath = process.platform === 'darwin' ? '/Applications/IINA.app/Contents/MacOS/IINA' : 'iina';
  try { return await spawnExternal(url, executable || defaultPath, token); }
  catch (error) { return { ok: false, error: error.message }; }
});

// ===== MPV Player Support =====
const os = require('os');
const net = require('net');

global.mpvProcess = null;
global.mpvSocket = null;
global.mpvSocketPath = null;
global.mpvEventQueue = [];
global.mpvCmdId = 0;
global.mpvPendingRequests = new Map();

/**
 * Get mpv socket path based on platform
 */
function getMpvSocketPath() {
  const sockName = `vidlync-mpv-${process.pid}-${randomUUID().slice(0, 8)}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${sockName}`;
  } else {
    return path.join(os.tmpdir(), sockName);
  }
}

function removeMpvSocket(socketPath) {
  if (socketPath && process.platform !== 'win32') {
    try { fs.rmSync(socketPath, { force: true }); } catch (error) {
      console.warn('mpv socket cleanup failed:', error.code);
    }
  }
}

async function stopMpv() {
  const { mpvProcess, mpvSocket, mpvSocketPath } = global;
  global.mpvProcess = global.mpvSocket = global.mpvSocketPath = null;
  global.mpvEventQueue.length = 0;
  mpvSocket?.destroy();
  await stopChild(mpvProcess);
  removeMpvSocket(mpvSocketPath);
}

ipcMain.handle('spawn-mpv', async (event, input, token) => {
  try {
    const url = input ? (await playlistParser).streamUrl(input) : '';
    if (input && (!url || playbackToken !== token)) throw new Error('Invalid playback request');
    await pendingCleanup;
    await stopMpv();
    if (input && playbackToken !== token) throw new Error('재생 요청이 변경되었습니다');
    const executable = findMediaExecutable('mpv');
    const socketPath = getMpvSocketPath();
    const child = spawn(executable, [
      `--input-ipc-server=${socketPath}`,
      '--no-terminal', '--force-window=immediate', '--keep-open=yes', '--idle=yes',
      ...(url ? ['--hwdec=auto-safe', '--ytdl=no', '--', url] : [])
    ], { stdio: 'ignore', windowsHide: true });
    global.mpvProcess = child;
    global.mpvSocketPath = socketPath;
    child.on('error', () => {});
    child.on('close', () => {
      removeMpvSocket(socketPath);
      if (global.mpvProcess === child) {
        global.mpvProcess = null;
        global.mpvSocket?.destroy();
        global.mpvSocket = global.mpvSocketPath = null;
      }
    });
    await once(child, 'spawn');
    return { ok: true, pid: child.pid, socketPath };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('connect-mpv-socket', async (event, socketPath) => {
  return new Promise((resolve) => {
    try {
      if (!global.mpvProcess || socketPath !== global.mpvSocketPath) {
        resolve({ ok: false, error: 'Invalid mpv socket' });
        return;
      }
      if (global.mpvSocket) {
        try { global.mpvSocket.destroy(); } catch (e) {}
      }

      const client = net.createConnection(socketPath);

      client.on('connect', () => {
        console.log('[IPC] Connected to mpv socket');
        global.mpvSocket = client;

        // Listen for data
        client.on('data', (data) => {
          const lines = data.toString().split('\n');
          for (const line of lines) {
            if (line.trim()) {
              try {
                const evt = JSON.parse(line);
                global.mpvEventQueue.push(evt);
                if (global.mpvEventQueue.length > 300) global.mpvEventQueue.shift();
              } catch (e) {
                console.error('[IPC] Parse error:', e.message);
              }
            }
          }
        });

        client.on('error', (e) => {
          console.error('[IPC] Socket error:', e.message);
          global.mpvSocket = null;
        });

        client.on('end', () => {
          console.log('[IPC] Socket closed');
          global.mpvSocket = null;
        });

        resolve({ ok: true });
      });

      client.on('error', (e) => {
        console.error('[IPC] Connection error:', e.message);
        resolve({ ok: false, error: e.message });
      });

      // Timeout after 10 seconds
      setTimeout(() => {
        if (!global.mpvSocket) {
          client.destroy();
          resolve({ ok: false, error: 'Connection timeout' });
        }
      }, 10000);
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
});

ipcMain.handle('send-mpv-command', async (event, request) => {
  try {
    if (!global.mpvSocket || !global.mpvSocket.writable) {
      return { ok: false, error: 'Socket not connected' };
    }

    const line = JSON.stringify(request) + '\n';
    global.mpvSocket.write(line);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('get-mpv-events', async (event) => {
  try {
    const events = global.mpvEventQueue.splice(0);
    return events;
  } catch (e) {
    return [];
  }
});

ipcMain.handle('kill-mpv', async () => {
  await stopMpv();
  return { ok: true };
});

ipcMain.handle('win-resize', async (event, w, h) => {
  if (win) win.setSize(w, h);
});

// register webRequest header injection after app is ready
function registerSessionHooks() {
  try {
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      try {
        const url = details.url || '';
        for (const rule of authRules) {
          try {
            if (!rule.pattern) continue;
            const match = rule.useRegex ? new RegExp(rule.pattern).test(url) : url.includes(rule.pattern);
            if (match && rule.headers) {
              details.requestHeaders = Object.assign({}, details.requestHeaders, rule.headers);
              break;
            }
          } catch (e) { continue; }
        }
      } catch (e) {}
      if (details.webContentsId === playbackOwner && playbackRequests.has(details.url) &&
          ['xhr', 'media'].includes(details.resourceType)) {
        for (const [key, value] of Object.entries({
          'User-Agent': playbackHeaders.userAgent,
          Referer: playbackHeaders.referer
        })) {
          if (!value) continue;
          for (const existing of Object.keys(details.requestHeaders)) {
            if (existing.toLowerCase() === key.toLowerCase()) delete details.requestHeaders[existing];
          }
          details.requestHeaders[key] = value;
        }
      }
      callback({ requestHeaders: details.requestHeaders });
    });
  } catch (e) {
    // ignore if session not available yet
  }
}

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
      experimentalFeatures: {
        webkit: {
          webRTC: true,
          webGL: true
        },
        modules: true
      }
    }
  });

  // hide native menu bar and remove application menu
  try {
    Menu.setApplicationMenu(null);
    win.setMenuBarVisibility(false);
    win.autoHideMenuBar = true;
  } catch (e) {}

  win.on('closed', () => { stopPlayback(); });
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, '..', 'app', 'index.html'));
}

app.whenReady().then(() => {
  registerSessionHooks();
  createWindow();
});

let playbackCleaned = false;
app.on('before-quit', event => {
  if (playbackCleaned) return;
  event.preventDefault();
  stopPlayback().finally(() => {
    playbackCleaned = true;
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

ipcMain.handle('dialog:openFile', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Playlists', extensions: ['m3u', 'm3u8', 'json', 'txt'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  if (result.canceled) return { canceled: true };

  const { MAX_PLAYLIST_BYTES } = await playlistParser;
  const files = [];
  for (const filePath of result.filePaths) {
    try {
      const info = await fs.promises.stat(filePath);
      if (!info.isFile() || info.size > MAX_PLAYLIST_BYTES) throw new Error('Invalid file or file size');
      const buffer = await fs.promises.readFile(filePath);
      if (buffer.length > MAX_PLAYLIST_BYTES) throw new Error('File exceeds the size limit');
      files.push({ path: filePath, content: buffer.toString('utf8') });
    } catch (error) {
      files.push({ path: filePath, error: error.message });
    }
  }
  return { canceled: false, files };
});

const playlistParser = import('../app/parsers.mjs');

async function fetchUrlContent(url) {
  try {
    const { playlistUrl, MAX_PLAYLIST_BYTES } = await playlistParser;
    return await fetchText(url, { validateUrl: playlistUrl, maxBytes: MAX_PLAYLIST_BYTES });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

ipcMain.handle('fetch:url', (event, url) => fetchUrlContent(url));

ipcMain.handle('auth:set', async (event, rule) => {
  // rule: { id?, pattern, useRegex, headers: {k:v} }
  if (!rule || !rule.pattern) return { ok: false, error: 'invalid' };
  if (!rule.id) rule.id = Date.now().toString();
  authRules = authRules.filter(r => r.id !== rule.id);
  authRules.push(rule);
  saveAuthRules();
  return { ok: true, rule };
});

ipcMain.handle('auth:list', async () => {
  return authRules;
});

ipcMain.handle('auth:remove', async (event, id) => {
  authRules = authRules.filter(r => r.id !== id);
  saveAuthRules();
  return { ok: true };
});

function parseStoredPlaylist(parser, playlist) {
  return parser.readPlaylist(playlist.content, playlist.sourceUrl || playlist.url);
}

function resolvedPlaylist(parser, playlist, catalog) {
  const result = parseStoredPlaylist(parser, playlist);
  if (result.format !== 'channel-metadata') return result;
  const m3uChannels = catalog.flatMap(entry => {
    if (entry.id === playlist.id) return [];
    try {
      const parsed = parseStoredPlaylist(parser, entry);
      return parsed.format === 'm3u' ? parsed.channels.map(channel => ({
        ...channel, epgUrl: entry.epgUrl, externalPlayerOnly: entry.externalPlayerOnly
      })) : [];
    } catch {
      return [];
    }
  });
  return parser.resolveMetadata(result, m3uChannels);
}

function savePlaylistContent(parser, input) {
  loadPlaylists();
  const existing = input.id ? playlists.find(entry => entry.id === input.id) : undefined;
  if (input.url && !parser.playlistUrl(input.url)) throw new Error('Invalid playlist URL');
  if (input.epgUrl && !parser.playlistUrl(input.epgUrl)) throw new Error('Invalid EPG URL');
  const playlist = {
    ...existing,
    ...input,
    id: existing?.id || randomUUID(),
    created: existing?.created || new Date().toISOString()
  };
  if (existing && existing.url !== playlist.url && (!input.sourceUrl || input.sourceUrl === existing.sourceUrl)) {
    playlist.sourceUrl = '';
  }
  const result = resolvedPlaylist(parser, playlist, playlists);
  if (!result.channels.length && result.failed) throw new Error(`No valid channels (${result.failed} failed)`);
  savePlaylistsBackup();
  playlists = existing ? playlists.map(entry => entry.id === playlist.id ? playlist : entry) : [...playlists, playlist];
  try { savePlaylists(); } catch (error) { loadPlaylists(); throw error; }
  return { ok: true, playlist, stats: parser.playlistStats(result) };
}

const refreshes = new Map();

async function refreshPlaylist(id) {
  const parser = await playlistParser;
  loadPlaylists();
  const initial = playlists.find(entry => entry.id === id);
  if (!initial?.url) return { ok: false, error: 'Remote playlist not found' };
  const fetched = await fetchUrlContent(initial.url);
  if (!fetched.ok) return fetched;
  try {
    loadPlaylists();
    const latest = playlists.find(entry => entry.id === id);
    if (!latest || latest.url !== initial.url || latest.content !== initial.content) {
      throw new Error('Playlist changed during refresh');
    }
    const changed = fetched.content !== latest.content || fetched.url !== (latest.sourceUrl || latest.url);
    if (changed) return { ...savePlaylistContent(parser, { id, content: fetched.content, sourceUrl: fetched.url }), changed };
    return { ok: true, changed, stats: parser.playlistStats(resolvedPlaylist(parser, latest, playlists)) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function refreshOnce(id) {
  if (!refreshes.has(id)) {
    refreshes.set(id, refreshPlaylist(id).finally(() => refreshes.delete(id)));
  }
  return refreshes.get(id);
}

ipcMain.handle('playlists:refresh', (event, id) => refreshOnce(id));

ipcMain.handle('playlists:list', async (event, refresh = false) => {
  loadPlaylists();
  const results = refresh === true
    ? await Promise.all(playlists.filter(entry => entry.url).map(entry => refreshOnce(entry.id)))
    : [];
  return {
    playlists: playlists.map(({ content, sourceUrl, ...entry }) => entry),
    changed: results.some(result => result.changed),
    failed: results.filter(result => !result.ok).length
  };
});

ipcMain.handle('playlists:get', async (event, id) => {
  loadPlaylists();
  const playlist = playlists.find(entry => entry.id === id);
  return playlist ? { ok: true, playlist } : { ok: false, error: 'not found' };
});

ipcMain.handle('playlists:channels', async (event, id) => {
  try {
    const parser = await playlistParser;
    loadPlaylists();
    const playlist = playlists.find(entry => entry.id === id);
    if (!playlist) throw new Error('Playlist not found');
    const result = resolvedPlaylist(parser, playlist, playlists);
    return { ok: true, channels: result.channels, stats: parser.playlistStats(result) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('playlists:add', async (event, input) => {
  try {
    if (!input || typeof input !== 'object') throw new Error('Invalid playlist');
    const { id, name, url, epgUrl, content, sourceUrl, externalPlayerOnly } = input;
    const fields = { id, name, url, epgUrl, content, sourceUrl, externalPlayerOnly };
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) delete fields[key];
      else if (typeof value !== (key === 'externalPlayerOnly' ? 'boolean' : 'string')) {
        throw new Error(`Invalid ${key}`);
      }
    }
    const parser = await playlistParser;
    if (sourceUrl && !parser.playlistUrl(sourceUrl)) throw new Error('Invalid source URL');
    return savePlaylistContent(parser, fields);
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('playlists:remove', async (event, id) => {
  try { savePlaylistsBackup(); } catch (e) {}
  playlists = playlists.filter(x => x.id !== id);
  savePlaylists();
  return { ok: true };
});

ipcMain.handle('playlists:update', async (event, newList) => {
  // newList: array of playlist objects { id, name, url, content, epgUrl?, externalPlayerOnly?, created? }
  if (!Array.isArray(newList)) return { ok: false, error: 'invalid' };
  try {
    // backup current
    try { savePlaylistsBackup(); } catch (e) {}
    playlists = newList.map(p => ({
      id: p.id || Date.now().toString(),
      name: p.name || '',
      url: p.url || '',
      sourceUrl: p.sourceUrl || '',
      epgUrl: p.epgUrl || '',
      content: p.content || '',
      externalPlayerOnly: typeof p.externalPlayerOnly === 'boolean' ? p.externalPlayerOnly : false,
      created: p.created || new Date().toISOString()
    }));
    savePlaylists();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('playlists:export', async (event) => {
  try {
    loadPlaylists();
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '플레이리스트 내보내기',
      defaultPath: 'playlists.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    await fs.promises.writeFile(filePath, JSON.stringify(playlists, null, 2), 'utf8');
    return { ok: true, path: filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('playlists:import', async (event) => {
  try {
    const res = await dialog.showOpenDialog({
      title: '플레이리스트 가져오기',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, canceled: true };
    const data = await fs.promises.readFile(res.filePaths[0], 'utf8');
    const parsed = JSON.parse(data);
    if (!Array.isArray(parsed)) return { ok: false, error: 'invalid format' };
    // backup current then normalize and replace current playlists
    try { savePlaylistsBackup(); } catch (e) {}
    playlists = parsed.map(p => ({
      id: p.id || Date.now().toString(),
      name: p.name || '',
      url: p.url || '',
      sourceUrl: p.sourceUrl || '',
      epgUrl: p.epgUrl || '',
      content: p.content || '',
      externalPlayerOnly: typeof p.externalPlayerOnly === 'boolean' ? p.externalPlayerOnly : false,
      created: p.created || new Date().toISOString()
    }));
    savePlaylists();
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Favorites file save/load handlers (renderer passes/receives JSON-serializable object)
ipcMain.handle('favorites:saveFile', async (event, content) => {
  try {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '즐겨찾기 내보내기',
      defaultPath: 'favorites.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    // content may be object or string
    const data = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    await fs.promises.writeFile(filePath, data, 'utf8');
    return { ok: true, path: filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('favorites:loadFile', async (event) => {
  try {
    const res = await dialog.showOpenDialog({ title: '즐겨찾기 가져오기', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, canceled: true };
    const data = await fs.promises.readFile(res.filePaths[0], 'utf8');
    const parsed = JSON.parse(data);
    return { ok: true, favorites: parsed };
  } catch (e) { return { ok: false, error: e.message }; }
});
