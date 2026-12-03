import { streamHeaders } from './stream-headers.mjs';

function parseM3U(content, sourcePath) {
  const lines = content.split(/\r?\n/).map(l => l.trim());
  const items = [];
  let current = {};
  function setHeader(key, value) {
    const field = key.toLowerCase() === 'http-user-agent' ? 'userAgent'
      : /^(?:http-referrer|http-referer)$/i.test(key) ? 'referer' : '';
    if (field) current.headers = { ...current.headers, [field]: value };
  }
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      current = {};
      const rest = line.substring(8);
      // attributes before comma
      const separator = /^(?:[^",]|"[^"]*")*,/.exec(rest)?.[0].length;
      const attrPart = separator ? rest.slice(0, separator - 1) : rest;
      const namePart = separator ? rest.slice(separator).trim() : '';
      current.name = namePart || attrPart || 'Unknown';
      // parse attrs like tvg-id, tvg-logo, group-title
      const attrRegex = /([a-zA-Z0-9\-]+)=\"([^\"]*)\"|([a-zA-Z0-9\-]+)=([^\s\"]+)/g;
      let m;
      while ((m = attrRegex.exec(attrPart)) !== null) {
        const key = m[1] || m[3];
        const val = m[2] || m[4] || '';
        if (key.toLowerCase() === 'tvg-logo') current.logo = val;
        if (key.toLowerCase() === 'tvg-name') current.tvgName = val;
        if (/^(tvg-id|tvgid|id)$/i.test(key)) current.tvgId = val;
        if (/^(group-title|group)$/i.test(key)) current.group = val;
        setHeader(key, val);
      }
    } else if (/^#EXTVLCOPT:/i.test(line)) {
      const match = /^#EXTVLCOPT:([^=]+)=(.*)$/i.exec(line);
      if (match) setHeader(match[1].trim(), match[2].trim());
    } else if (line.startsWith('#')) {
      // skip other comments
    } else {
      // URL line
      current.url = line;
      current.source = sourcePath;
      if (!current.name) current.name = line;
      items.push(current);
      current = {};
    }
  }
  return items;
}

export const MAX_PLAYLIST_BYTES = 32 * 1024 * 1024;

const webProtocols = ['http:', 'https:'];
const streamProtocols = [...webProtocols, 'rtmp:', 'rtmps:', 'rtsp:', 'rtsps:', 'udp:', 'rtp:', 'srt:', 'mms:'];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' ? value.trim() : '';
const identifier = value => typeof value === 'number' ? String(value) : string(value);

function validatedUrl(value, protocols, base) {
  const input = string(value);
  if (!input || /[\u0000-\u001f\u007f]/.test(input)) return '';
  try {
    const url = new URL(input, base || undefined);
    if (!protocols.includes(url.protocol) || !url.hostname) return '';
    return url.href;
  } catch {
    return '';
  }
}

export function playlistUrl(value) {
  if (!/^https?:\/\//i.test(string(value))) return '';
  return validatedUrl(value, webProtocols);
}

export function streamUrl(value, base) {
  return validatedUrl(value, streamProtocols, base);
}

export function isHls(channel) {
  if (!channel.url) return false;
  if (channel.streamType) return channel.streamType === 'hls';
  return /\.m3u8(?:$|[?#])/i.test(channel.url);
}

function streamType(value) {
  switch (string(value).toLowerCase()) {
    case 'hls': case 'm3u8': case 'application/vnd.apple.mpegurl': case 'application/x-mpegurl':
      return 'hls';
    case 'dash': case 'mpd': case 'application/dash+xml':
      return 'dash';
    case 'mp4': case 'video/mp4':
      return 'mp4';
    case 'mpegts': case 'ts': case 'mpeg-ts': case 'rtmp':
      return string(value).toLowerCase();
    default:
      return '';
  }
}

function baseChannel(item, source) {
  return {
    name: string(item.name || item.title || item.tvg_name),
    logo: validatedUrl(item.logo || item.tvg_logo || item.icon, webProtocols, source),
    group: string(item.group || item.category || item.groupTitle),
    tvgId: identifier(item.epg || item.tvg_id || item.tvgId || item.id || item.tvg),
    number: identifier(item.number),
    country: string(item.country),
    description: string(item.description),
    live: typeof item.live === 'boolean' ? item.live : undefined,
    featured: typeof item.featured === 'boolean' ? item.featured : undefined,
    source
  };
}

const adapters = [
  {
    format: 'tv-json',
    matches: (data, list) => Array.isArray(data.categories) || list.some(item =>
      object(item) && ('stream_url' in item || 'stream_type' in item || 'category_id' in item)),
    prepare: data => new Map((Array.isArray(data.categories) ? data.categories : [])
      .filter(item => object(item) && identifier(item.id) && string(item.name))
      .map(item => [identifier(item.id), string(item.name)])),
    channel: (item, base, categories) => ({
      ...base,
      url: streamUrl(item.stream_url, base.source),
      streamType: streamType(item.stream_type),
      group: categories.get(identifier(item.category_id)) || base.group
    })
  },
  {
    format: 'channel-metadata',
    matches: (data, list) => ('updated' in data) || list.some(item =>
      object(item) && !legacyStream(item) && ('channels' in item || 'quality' in item || 'number' in item || 'epg' in item)),
    channel: (item, base) => ({
      ...base,
      url: '',
      aliases: stringList(item.channels),
      quality: object(item.quality) ? Object.entries(item.quality)
        .map(([label, names]) => [label, stringList(names)]) : []
    })
  },
  {
    format: 'json',
    matches: () => true,
    channel: (item, base) => ({
      ...base,
      url: streamUrl(legacyStream(item), base.source),
      streamType: streamType(item.streamType)
    })
  }
];

function legacyStream(item) {
  return item.url || item.file || item.link || item.stream;
}

function stringList(value) {
  return (Array.isArray(value) ? value : [value]).map(string).filter(Boolean);
}

export function readPlaylist(content, sourcePath = '') {
  if (typeof content !== 'string' || content.length > MAX_PLAYLIST_BYTES) {
    throw new Error('Invalid playlist size or content');
  }
  const source = playlistUrl(sourcePath);
  const trimmed = content.trim();
  if (/^[{\[]/.test(trimmed)) {
    let data;
    try { data = JSON.parse(trimmed); } catch { throw new Error('Invalid JSON'); }
    const list = Array.isArray(data) ? data : object(data) && data.channels;
    if (!Array.isArray(list)) throw new Error('JSON must contain a channels array');
    const adapter = adapters.find(candidate => candidate.matches(data, list));
    const context = adapter.prepare?.(data);
    const channels = list.flatMap(item => {
      if (!object(item)) return [];
      const base = baseChannel(item, source);
      if (!base.name) {
        if (adapter.format !== 'json' || !legacyStream(item)) return [];
        base.name = 'Unnamed';
      }
      const channel = adapter.channel(item, base, context);
      return adapter.format === 'json' && !channel.url ? [] : [channel];
    });
    return { format: adapter.format, channels, failed: list.length - channels.length };
  }
  const extended = /^#EXT(?:M3U|INF)/m.test(trimmed);
  const entries = parseM3U(trimmed, source);
  const channels = entries.flatMap((item, index) => {
    // Bare lists must contain absolute URLs so an HTML/error response cannot
    // be interpreted as relative paths.
    const url = streamUrl(item.url, extended ? source : '');
    if (!url || (!extended && !/^[a-z][a-z\d+.-]*:\/\//i.test(item.url))) return [];
    return [{
      ...item, url, headers: streamHeaders(item.headers), logo: validatedUrl(item.logo, webProtocols, source),
      name: extended ? item.name : `item ${index + 1}`
    }];
  });
  if (!channels.length) throw new Error('No valid playlist entries');
  return { format: 'm3u', channels, failed: entries.length - channels.length };
}

function normalizedName(name) {
  return string(name).normalize('NFKC').toLowerCase().replace(/[◉●○]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}

export function resolveMetadata(result, m3uChannels = []) {
  if (result.format !== 'channel-metadata') return result;
  const index = new Map();
  for (const channel of m3uChannels) {
    for (const name of new Set([channel.name, channel.tvgName].map(normalizedName).filter(Boolean))) {
      if (!index.has(name)) index.set(name, []);
      index.get(name).push(channel);
    }
  }
  return {
    ...result,
    channels: result.channels.map(channel => {
      const streams = new Map();
      const candidates = [...channel.quality.flatMap(([quality, names]) =>
        names.map(name => [name, quality])), ...channel.aliases.map(name => [name, '']),
        [channel.name, '']];
      for (const [name, quality] of candidates) {
        for (const match of index.get(normalizedName(name)) || []) {
          if (!streams.has(match.url)) streams.set(match.url, { ...match, quality });
        }
      }
      const alternatives = [...streams.values()];
      const primary = alternatives[0];
      return { ...channel, url: primary?.url || '', streamType: primary?.streamType, headers: primary?.headers,
        source: primary?.source || channel.source, logo: channel.logo || primary?.logo || '',
        tvgId: channel.tvgId || primary?.tvgId || '', epgUrl: primary?.epgUrl,
        externalPlayerOnly: primary?.externalPlayerOnly, fallbackTvgId: primary?.tvgId, alternatives };
    })
  };
}

export function playlistStats(result) {
  const unavailable = result.channels.filter(channel => !channel.url).length;
  return { imported: result.channels.length, failed: result.failed, unavailable,
    unmatched: result.format === 'channel-metadata' ? unavailable : 0 };
}
