const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const protocols = 'http,https,tcp,tls,crypto,rtmp,rtmps,rtp,udp';
const inputOptions = ['-protocol_whitelist', protocols, '-rw_timeout', '8000000'];
const maxStartupMs = 28000;

function findMediaExecutable(name) {
  const binary = process.platform === 'win32' ? `${name}.exe` : name;
  const standard = process.platform === 'darwin'
    ? [process.arch === 'arm64' ? '/opt/homebrew/bin' : '/usr/local/bin', '/usr/local/bin', '/opt/homebrew/bin']
    : process.platform === 'win32' ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', name)] : ['/usr/bin'];
  let incompatible = false;
  for (const directory of new Set([...standard, ...(process.env.PATH || '').split(path.delimiter)])) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, binary);
    try { fs.accessSync(candidate, fs.constants.X_OK); } catch { continue; }
    if (process.platform === 'darwin') {
      const check = spawnSync('/usr/bin/lipo', ['-archs', candidate], { encoding: 'utf8', timeout: 3000 });
      const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
      if (check.status !== 0 || !check.stdout.trim().split(/\s+/).includes(arch)) {
        incompatible = true;
        continue;
      }
    }
    return candidate;
  }
  const packageName = name === 'ffprobe' ? 'ffmpeg' : name;
  const install = process.platform === 'darwin' ? ` (brew install ${packageName})` : '';
  throw new Error(incompatible ? `${name}: ${process.arch} 실행 파일이 필요합니다${install}`
    : `${name}이 설치되어 있지 않습니다${install}`);
}

function processOutput(child) {
  return new Promise((resolve, reject) => {
    let output = '';
    child.stdout?.on('data', chunk => { output += chunk; });
    child.stderr?.resume();
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve(output);
      else reject(new Error('스트림 분석에 실패했습니다'));
    });
  });
}

function runProbe(job, url, headers) {
  const child = spawn(findMediaExecutable('ffprobe'), [
    '-v', 'error', ...inputOptions, ...headers, '-analyzeduration', '3000000', '-probesize', '1500000',
    '-show_entries', 'stream=codec_type,codec_name,codec_tag_string,profile,width,height,avg_frame_rate,r_frame_rate:format=format_name',
    '-of', 'json', url
  ], { signal: job.abort.signal, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  job.child = child;
  const timer = setTimeout(() => child.kill('SIGKILL'), 12000);
  return processOutput(child).then(JSON.parse).finally(() => {
    clearTimeout(timer);
    if (job.child === child) job.child = null;
  });
}

function outputArguments(mode, probe) {
  if (mode === 'legacy') return ['-c:v', 'copy', '-c:a', 'aac'];
  const video = probe.streams.find(stream => stream.codec_type === 'video');
  const audio = probe.streams.find(stream => stream.codec_type === 'audio');
  const audioOptions = audio?.codec_name === 'aac' && /^(LC|HE-AAC(?:v2)?)$/i.test(audio.profile)
    ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '160k'];
  if (mode === 'remux') return ['-c:v', 'copy', '-tag:v', 'hvc1', ...audioOptions];
  const [numerator, denominator] = (video.avg_frame_rate === '0/0' ? video.r_frame_rate : video.avg_frame_rate || '30/1')
    ?.split('/').map(Number) || [30, 1];
  const fps = numerator / denominator || 30;
  const bitrate = Math.max(1800000, Math.round((video.width || 1920) * (video.height || 1080) * fps * 0.095));
  return [
    '-c:v', 'h264_videotoolbox', '-allow_sw', '0', '-realtime', '1', '-b:v', String(bitrate),
    '-profile:v', 'high', '-bf', '0', '-force_key_frames', 'expr:gte(t,n_forced*2)',
    ...audioOptions
  ];
}

function serveHls(job) {
  const token = randomUUID();
  const types = { m3u8: 'application/vnd.apple.mpegurl', ts: 'video/mp2t', m4s: 'video/iso.segment', mp4: 'video/mp4' };
  const server = http.createServer((req, res) => {
    const match = new RegExp(`^/${token}/(stream\\.m3u8|init\\.mp4|segment-\\d+\\.(?:ts|m4s))$`).exec(req.url);
    if (!match || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404).end(); return; }
    const file = path.join(job.directory, match[1]);
    fs.stat(file, (error, info) => {
      if (error) { res.writeHead(404).end(); return; }
      const type = types[path.extname(file).slice(1)];
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size, 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') { res.end(); return; }
      const source = fs.createReadStream(file);
      source.on('error', () => res.destroy());
      res.on('close', () => source.destroy());
      source.pipe(res);
    });
  });
  job.server = server;
  server.listen(0, '127.0.0.1');
  return once(server, 'listening', { signal: job.abort.signal })
    .then(() => `http://127.0.0.1:${server.address().port}/${token}/stream.m3u8`);
}

class StreamConversion {
  async stop() {
    const job = this.job;
    this.job = null;
    if (!job) return;
    const child = job.child;
    job.abort.abort();
    job.server?.close();
    job.server?.closeAllConnections();
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve));
      const force = setTimeout(() => child.kill('SIGKILL'), 650);
      await closed;
      clearTimeout(force);
    }
    if (job.directory) await fs.promises.rm(job.directory, { recursive: true, force: true });
  }

  async start(url, mode, isCurrent, headers = {}) {
    await this.stop();
    if (!isCurrent()) throw new Error('재생 요청이 변경되었습니다');
    const job = { abort: new AbortController() };
    this.job = job;
    try {
      const ffmpeg = findMediaExecutable('ffmpeg');
      if (mode === 'hardware' && (process.platform !== 'darwin' || process.arch !== 'arm64')) {
        throw new Error('HEVC 하드웨어 변환은 macOS Apple Silicon에서 지원됩니다');
      }
      const headerOptions = [];
      if (/^https?:/i.test(url)) {
        if (headers.userAgent) headerOptions.push('-user_agent', headers.userAgent);
        if (headers.referer) headerOptions.push('-referer', headers.referer);
      }
      const probe = mode === 'legacy' ? {} : await runProbe(job, url, headerOptions);
      if (mode !== 'legacy' && probe.streams?.find(stream => stream.codec_type === 'video')?.codec_name !== 'hevc') {
        throw new Error('HEVC 비디오를 확인하지 못했습니다');
      }
      if (job.abort.signal.aborted) throw new Error('재생 요청이 변경되었습니다');
      job.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlync-hls-'));
      const hlsUrl = await serveHls(job);
      const manifest = path.join(job.directory, 'stream.m3u8');
      const segmentedMp4 = mode === 'remux';
      const hardware = mode === 'hardware' ? ['-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld'] : [];
      const child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'warning', '-nostdin', ...inputOptions, ...headerOptions, ...hardware,
        '-i', url, '-map', '0:v:0', '-map', '0:a:0?', ...outputArguments(mode, probe),
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '5', '-hls_delete_threshold', '2',
        '-hls_flags', 'delete_segments+temp_file',
        ...segmentedMp4 ? ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4'] : [],
        '-hls_segment_filename', path.join(job.directory, `segment-%06d.${segmentedMp4 ? 'm4s' : 'ts'}`), manifest
      ], { signal: job.abort.signal, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      job.child = child;
      child.stderr.on('data', chunk => {
        job.diagnostic = ((job.diagnostic || '') + chunk.toString()).slice(-2500);
      });
      child.on('error', error => { job.error = error; });
      child.on('close', code => {
        job.finished = true;
        if (code !== 0 && !job.abort.signal.aborted) job.error ||= new Error(
          mode === 'hardware' ? 'VideoToolbox 변환을 시작하거나 유지할 수 없습니다' : 'FFmpeg 변환 실패');
      });
      const deadline = Date.now() + maxStartupMs;
      while (Date.now() < deadline) {
        if (job.error) throw job.error;
        if (fs.existsSync(manifest)) return { hlsUrl, mode };
        if (job.finished) throw new Error('변환된 HLS 세그먼트가 없습니다');
        await delay(100, undefined, { signal: job.abort.signal });
      }
      throw new Error('FFmpeg 시작 시간이 초과되었습니다');
    } catch (error) {
      if (this.job === job) {
        if (job.diagnostic && !job.abort.signal.aborted) console.warn('[FFmpeg]', job.diagnostic
          .replace(/\b(?:https?|rtmps?):\/\/[^\s'"]+/gi, '[stream URL]'));
        await this.stop();
      }
      throw error;
    }
  }
}

module.exports = { StreamConversion, findMediaExecutable };
