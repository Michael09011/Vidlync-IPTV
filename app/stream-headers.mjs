export function streamHeaders(input) {
  const headers = {};
  const userAgent = typeof input?.userAgent === 'string' ? input.userAgent : '';
  if (/^[\x20-\x7e]{1,512}$/.test(userAgent.trim())) headers.userAgent = userAgent.trim();
  const referrer = typeof input?.referer === 'string' ? input.referer.trim() : '';
  if (/^[\x21-\x7e]{1,2048}$/.test(referrer)) {
    try {
      const url = new URL(referrer);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
        url.hash = '';
        headers.referer = url.href;
      }
    } catch {
      // Ignore malformed playlist hints.
    }
  }
  return headers;
}
