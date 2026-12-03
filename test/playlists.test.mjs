import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { isHls, playlistStats, playlistUrl, readPlaylist, resolveMetadata } from '../app/parsers.mjs';
import fetcher from '../src/playlist-fetch.js';

const fixture = (key) => readFileSync(process.env[key], 'utf8');

test('M3U keeps channel attributes, relative URLs, signed HLS URLs, and plain URL lists', () => {
  const result = readPlaylist([
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="news" tvg-name="News, TV" tvg-logo="/logo.png" group-title="News",News, Live',
    '../news.m3u8?token=abc',
    '#EXTINF:-1,Radio',
    'http://example.test/radio'
  ].join('\n'), 'https://example.test/raw/list');
  assert.equal(result.format, 'm3u');
  const [news, radio] = result.channels;
  assert.equal(news.name, 'News, Live');
  assert.equal(news.tvgName, 'News, TV');
  assert.equal(news.tvgId, 'news');
  assert.equal(news.logo, 'https://example.test/logo.png');
  assert.equal(news.group, 'News');
  assert.equal(news.url, 'https://example.test/news.m3u8?token=abc');
  assert.ok(isHls(news));
  assert.equal(radio.name, 'Radio');
  assert.equal(readPlaylist('https://example.test/raw').channels[0].name, 'item 1');
});

test('M3U keeps supported playback hints per channel and rejects unsafe values', () => {
  const { channels } = readPlaylist([
    '#EXTM3U',
    '#EXTINF:-1 http-user-agent="First Agent",First',
    '#EXTVLCOPT:http-referrer=https://provider.test/watch#section',
    '#EXTVLCOPT:http-user-agent=Override Agent',
    '#EXTVLCOPT:http-cookie=secret',
    'https://example.test/first.m3u8',
    '#EXTINF:-1 http-referer="https://name:secret@provider.test",Second',
    'https://example.test/second.m3u8'
  ].join('\n'));
  assert.deepEqual(channels[0].headers, { userAgent: 'Override Agent', referer: 'https://provider.test/watch' });
  assert.deepEqual(channels[1].headers, {});
});

test('JSON validates its structure, skips invalid records, and retains unavailable TV channels', () => {
  assert.throws(() => readPlaylist('{"channels":['), /Invalid JSON/);
  assert.throws(() => readPlaylist('{"channels":42}'), /channels array/);
  assert.throws(() => readPlaylist('<html>HTTP error</html>', 'https://example.test/'), /No valid/);
  const result = readPlaylist(JSON.stringify({
    categories: [{ id: 1, name: 'News' }],
    channels: [null, { stream_type: 'hls' }, { name: 'Missing' },
      { name: 'Unsafe', stream_url: 'file:///private/file', logo: 'javascript:alert(1)' },
      { name: '<b>TV</b>', category_id: '1', stream_type: 'hls', stream_url: '/stream.php' }]
  }), 'https://example.test/raw');
  assert.deepEqual(playlistStats(result), { imported: 3, failed: 2, unavailable: 2, unmatched: 0 });
  assert.equal(result.channels[1].logo, '');
  assert.equal(result.channels[1].url, '');
  assert.equal(result.channels[2].name, '<b>TV</b>');
  assert.equal(result.channels[2].group, 'News');
  assert.equal(result.channels[2].url, 'https://example.test/stream.php');
  assert.ok(isHls(result.channels[2]));
  assert.equal(isHls({ url: 'https://example.test/file.m3u8', streamType: 'mp4' }), false);
  assert.equal(playlistUrl('file:///tmp/list'), '');
});

test('legacy JSON channel arrays keep their existing aliases', () => {
  const result = readPlaylist(JSON.stringify([{ title: 'Legacy', number: 10, file: 'https://example.test/live' }]));
  assert.equal(result.format, 'json');
  assert.equal(result.channels[0].name, 'Legacy');
  assert.equal(result.channels[0].url, 'https://example.test/live');
});

test('attached tv.json preserves all channels, categories and explicit PHP HLS markers', { skip: !process.env.TV_JSON }, () => {
  const content = fixture('TV_JSON');
  const input = JSON.parse(content);
  const result = readPlaylist(content, 'https://example.test/no-extension');
  assert.equal(result.format, 'tv-json');
  assert.equal(result.channels.length, 58);
  assert.equal(new Set(result.channels.map(ch => ch.group)).size, 4);
  assert.equal(result.failed, 0);
  assert.ok(result.channels.every(isHls));
  assert.equal(result.channels[0].url, input.channels[0].stream_url);
  assert.equal(result.channels[0].country, input.channels[0].country);
  assert.equal(result.channels[0].description, input.channels[0].description);
  assert.equal(result.channels[0].live, true);
  assert.equal(result.channels[0].featured, true);
});

test('attached channels.json resolves exact normalized aliases and quality alternatives against M3U', { skip: !process.env.CHANNELS_JSON }, () => {
  const content = fixture('CHANNELS_JSON');
  const result = readPlaylist(content);
  assert.equal(result.format, 'channel-metadata');
  assert.deepEqual(playlistStats(resolveMetadata(result)), { imported: 308, failed: 0, unavailable: 308, unmatched: 308 });
  const streams = readPlaylist([
    '#EXTM3U',
    '#EXTINF:-1,UK: E4 4K',
    'https://example.test/e4.m3u8',
    '#EXTINF:-1 tvg-name="UK: E4 HEVC 4K",HD Alternative',
    'https://example.test/e4-fhd.m3u8',
    '#EXTINF:-1,UK: BBC ONE SCOT HD',
    'https://example.test/bbc.m3u8'
  ].join('\n')).channels;
  const resolved = resolveMetadata(result, streams);
  const [bbc] = resolved.channels;
  const e4 = resolved.channels.find(ch => ch.number === '135');
  assert.equal(bbc.url, streams[2].url);
  assert.equal(bbc.tvgId, 'sky:2082');
  assert.equal(e4.group, 'Entertainment');
  assert.deepEqual(e4.alternatives.map(stream => [stream.url, stream.quality]), [
    [streams[1].url, 'FHD'], [streams[0].url, '']
  ]);
  assert.equal(playlistStats(resolved).unmatched, 306);
});

test('remote fetch follows safe redirects and rejects HTTP errors and oversized bodies', async t => {
  const server = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { Location: '/raw' }).end();
    } else if (request.url === '/unsafe') {
      response.writeHead(302, { Location: 'file:///tmp/list' }).end();
    } else if (request.url === '/missing') {
      response.writeHead(404).end();
    } else if (request.url === '/list.json') {
      response.end('#EXTM3U\n#EXTINF:-1,News\nhttps://example.test/news.m3u8');
    } else if (request.url === '/large') {
      response.write('a'.repeat(100));
      response.end('b'.repeat(100));
    } else {
      response.end('{"channels":[]}');
    }
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const options = { validateUrl: playlistUrl, maxBytes: 160 };
  const fetched = await fetcher.fetchText(base + '/redirect', options);
  assert.equal(fetched.url, base + '/raw');
  assert.equal(readPlaylist(fetched.content).format, 'json');
  const m3u = await fetcher.fetchText(base + '/list.json', options);
  assert.equal(readPlaylist(m3u.content).channels[0].name, 'News');
  await assert.rejects(fetcher.fetchText(base + '/missing', options), /HTTP 404/);
  await assert.rejects(fetcher.fetchText(base + '/unsafe', options), /Invalid redirect/);
  await assert.rejects(fetcher.fetchText(base + '/large', options), /size limit/);
});
