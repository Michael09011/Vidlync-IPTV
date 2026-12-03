const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const Module = require('node:module');
const test = require('node:test');

test('playlist IPC imports local M3U, refreshes by response body, and keeps the last valid cache', async t => {
  const userData = mkdtempSync(join(tmpdir(), 'vidlync-playlists-'));
  t.after(() => rmSync(userData, { recursive: true, force: true }));
  const m3uPath = join(userData, 'channels.m3u');
  writeFileSync(m3uPath, '#EXTM3U\n#EXTINF:-1,Example HD\nhttps://example.test/stream.m3u8');
  const handlers = new Map();
  let ready;
  let beforeRequest;
  const fakeElectron = {
    app: { getPath: () => userData, on() {}, whenReady: () => ({ then: callback => { ready = callback; } }) },
    BrowserWindow: class {
      webContents = { on() {}, setWindowOpenHandler() {} };
      on() {}
      loadFile() {}
    },
    session: { defaultSession: { webRequest: { onBeforeSendHeaders: listener => { beforeRequest = listener; } } } },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    dialog: { showOpenDialog: async () => ({ filePaths: [m3uPath, join(userData, 'missing.json')] }) }
  };
  const originalLoad = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'electron' ? fakeElectron : originalLoad.call(this, id, ...args);
    };
    require('../src/main.js');
  } finally {
    Module._load = originalLoad;
  }
  const invoke = (name, ...args) => handlers.get(name)(null, ...args);
  const opened = await invoke('dialog:openFile');
  assert.match(opened.files[0].content, /^#EXTM3U/);
  assert.ok(opened.files[1].error);
  assert.ok((await invoke('playlists:add', { name: 'Local', content: opened.files[0].content })).ok);

  let requestCount = 0;
  let body = JSON.stringify({ channels: [{ number: 1, name: 'Example', channels: ['Example HD'] }] });
  const server = createServer((request, response) => {
    requestCount++;
    response.end(body);
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/wrong-extension.m3u`;
  const fetched = await invoke('fetch:url', url);
  const added = await invoke('playlists:add', { name: 'Remote', url, content: fetched.content });
  assert.ok(added.ok);
  assert.equal(added.stats.unmatched, 0);
  const id = added.playlist.id;
  assert.equal((await invoke('playlists:channels', id)).channels[0].url, 'https://example.test/stream.m3u8');

  body = '{"channels":[';
  assert.equal((await invoke('playlists:refresh', id)).ok, false);
  assert.equal((await invoke('playlists:get', id)).playlist.content, fetched.content);
  await invoke('playlists:list');
  assert.equal(requestCount, 2);

  body = JSON.stringify({ channels: [{ name: 'New TV', stream_url: '/channel.php', stream_type: 'hls' }] });
  const [manual, automatic] = await Promise.all([
    invoke('playlists:refresh', id), invoke('playlists:list', true)
  ]);
  assert.ok(manual.changed);
  assert.ok(automatic.changed);
  assert.equal(requestCount, 3);
  const cache = JSON.parse(readFileSync(join(userData, 'playlists.json'), 'utf8'));
  assert.equal(cache.find(entry => entry.id === id).content, body);
  assert.equal((await invoke('playlists:channels', id)).channels[0].streamType, 'hls');

  ready();
  const sender = { id: 7 };
  const target = 'https://stream.test/segment.ts';
  const headers = { referer: 'https://provider.test/watch', userAgent: 'PlaylistPlayer/1.0' };
  await handlers.get('playback:begin')({ sender }, 'session', headers);
  assert.equal(await handlers.get('playback:request-headers')({ sender }, 'session', target), true);
  assert.equal(await handlers.get('playback:request-headers')({ sender: { id: 8 } }, 'session', target), false);
  function request(url, webContentsId = 7, resourceType = 'xhr') {
    let result;
    beforeRequest({ url, webContentsId, resourceType, requestHeaders: { 'user-agent': 'Default' } },
      ({ requestHeaders }) => { result = requestHeaders; });
    return result;
  }
  assert.deepEqual(request(target), { 'User-Agent': headers.userAgent, Referer: headers.referer });
  assert.deepEqual(request(target, 8), { 'user-agent': 'Default' });
  assert.deepEqual(request(target, 7, 'image'), { 'user-agent': 'Default' });
  assert.deepEqual(request('https://stream.test/unregistered.ts'), { 'user-agent': 'Default' });
  await handlers.get('playback:begin')({ sender }, 'next-channel', {});
  assert.deepEqual(request(target), { 'user-agent': 'Default' });
  assert.equal(await handlers.get('playback:request-headers')({ sender }, 'session', target), false);

});
