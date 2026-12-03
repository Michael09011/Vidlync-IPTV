const http = require('node:http');
const https = require('node:https');

async function fetchText(value, { validateUrl, maxBytes, timeout = 15000 }) {
  const signal = AbortSignal.timeout(timeout);
  let url = validateUrl(value);
  if (!url) throw new Error('Enter a valid HTTP(S) URL');
  for (let redirects = 0; redirects <= 5; redirects++) {
    const client = url.startsWith('https:') ? https : http;
    const response = await new Promise((resolve, reject) => {
      client.get(url, { signal }, resolve).on('error', reject);
    });
    const status = response.statusCode;
    if ([301, 302, 303, 307, 308].includes(status)) {
      response.destroy();
      const next = response.headers.location;
      if (!next) throw new Error('Redirect has no location');
      url = validateUrl(new URL(next, url).href);
      if (!url) throw new Error('Invalid redirect URL');
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`HTTP ${status}`);
    }
    if (Number(response.headers['content-length']) > maxBytes) {
      response.destroy();
      throw new Error('Response exceeds the size limit');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('Response exceeds the size limit');
      chunks.push(chunk);
    }
    return { ok: true, status, url, content: Buffer.concat(chunks).toString('utf8') };
  }
  throw new Error('Too many redirects');
}

module.exports = { fetchText };
