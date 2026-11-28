import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { handleMailProxy } from './server/mail-proxy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.join(__dirname, 'dist');

const rawPort = String(process.env.PORT || '4321').trim();
const parsedPort = /^\d+$/.test(rawPort) ? parseInt(rawPort, 10) : null;
const PORT = parsedPort ?? rawPort;
const HOST = process.env.HOST || '0.0.0.0';

// Canonical domain configuration
const SITE_URL = process.env.SITE_URL || 'https://tempoemails.com';
let canonicalHostname = 'tempoemails.com';
try {
  canonicalHostname = new URL(SITE_URL).hostname;
} catch {
  canonicalHostname = 'tempoemails.com';
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

// Security headers applied to EVERY response (200, 301, 404, 405, 400).
// HSTS in particular must also ride on ordinary 200 responses: browsers only
// learn the policy from responses they actually load, so sending it solely on
// redirect responses leaves user agents (and their logs/crawls) hitting the
// http:// and www variants that show up in Search Console redirect reports.
const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

// Applied to documents only (HTML): images/JSON/XML keep the lighter set above.
// GA4 and AdSense load only after cookie consent, but once loaded they need
// these origins: GA4 beacons go over fetch/sendBeacon (connect-src) and every
// ad renders in a cross-origin iframe (frame-src). With the previous
// `connect-src 'self'` / `frame-src 'none'` analytics recorded nothing and no
// ad could render. The email reader is a sandboxed `srcdoc` iframe, which
// frame-src does not govern.
const GOOGLE_ADS_ORIGINS = [
  'https://pagead2.googlesyndication.com',
  'https://*.googlesyndication.com',
  'https://*.doubleclick.net',
  'https://*.adtrafficquality.google',
  'https://www.google.com',
];
const CSP_VALUE = [
  "default-src 'self'",
  ["script-src 'self' 'unsafe-inline' https://www.googletagmanager.com", ...GOOGLE_ADS_ORIGINS].join(' '),
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https:",
  [
    "connect-src 'self'",
    'https://*.google-analytics.com',
    'https://*.analytics.google.com',
    'https://*.googletagmanager.com',
    ...GOOGLE_ADS_ORIGINS,
  ].join(' '),
  ['frame-src', ...GOOGLE_ADS_ORIGINS].join(' '),
  "object-src 'none'",
  "base-uri 'self'",
  'form-action \'none\'',
].join('; ');

const COMPRESSIBLE_TYPES = new Set([
  'text/html; charset=utf-8',
  'text/css; charset=utf-8',
  'application/javascript; charset=utf-8',
  'application/json; charset=utf-8',
  'application/manifest+json; charset=utf-8',
  'application/xml; charset=utf-8',
  'text/plain; charset=utf-8',
  'image/svg+xml',
]);

const server = http.createServer((req, res) => {
  // Never let a throw inside the async handler escape: an unhandled rejection
  // terminates the Node process (default `--unhandled-rejections=throw`) and
  // takes the whole site down with it.
  handleServerRequest(req, res).catch((err) => {
    console.error('Request handler failed:', req.method, req.url, err);
    if (!res.headersSent) {
      res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Internal Server Error');
  });
});

async function handleServerRequest(req, res) {
  // Same-origin mail API proxy (provider allowlist lives in server/mail-proxy.mjs).
  // Runs before the static-file handling and before the GET/HEAD-only gate,
  // so POST/DELETE (mail.tm auth, deletes) can be forwarded too.
  // Parse the raw request target manually. `new URL('//foo', base)` would treat
  // a leading double slash as a protocol-relative URL (host="foo"), silently
  // dropping path segments: that served duplicate 200s on the canonical host
  // and built broken Location headers (lost segment -> 404) on www/http hosts.
  const requestTarget = req.url || '/';
  const queryIndex = requestTarget.indexOf('?');
  const rawPathname = queryIndex >= 0 ? requestTarget.slice(0, queryIndex) : requestTarget;
  const search = queryIndex >= 0 ? requestTarget.slice(queryIndex) : '';

  if (!rawPathname.startsWith('/')) {
    res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (rawPathname === '/api/mail' || rawPathname.startsWith('/api/mail/')) {
    await handleMailProxy(req, res, rawPathname.slice('/api/mail'.length) + search);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  const hostHeader = (req.headers['host'] || '').split(':')[0].toLowerCase();
  const protoHeader = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();

  // Local development check
  const isLocal =
    hostHeader === 'localhost' ||
    hostHeader === '127.0.0.1' ||
    hostHeader.startsWith('192.168.') ||
    hostHeader.startsWith('10.') ||
    hostHeader.endsWith('.local');

  // Percent-decode defensively: a malformed escape (e.g. "%") must produce a
  // 400, not an unhandled throw that takes down the request handler.
  let pathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  // Collapse duplicate slashes (e.g. //contact/ -> /contact/)
  let cleanPathname = pathname.replace(/\/+/g, '/');

  // `/index.html` is a static-build artefact, not a public URL. Left alone the
  // server answers 200 for both /about/ and /about/index.html, so every page on
  // the site gets a duplicate twin — the exact shape Google reports as
  // "Duplicate without user-selected canonical". Fold the artefact into the
  // single-hop canonicalisation below rather than serving it.
  if (/\/index\.html$/.test(cleanPathname)) {
    const withoutIndex = cleanPathname.slice(0, -'index.html'.length);
    const dirIndex = path.join(DIST_DIR, path.normalize(withoutIndex), 'index.html');
    // Only rewrite when the directory it names really exists: /nope/index.html
    // must 404 on its own path instead of 301ing into a dead end.
    if (fs.existsSync(dirIndex) && fs.statSync(dirIndex).isFile()) {
      cleanPathname = withoutIndex;
    }
  }

  // Legacy /sitemap.xml: @astrojs/sitemap publishes /sitemap-index.xml. The old
  // shim answered with a sitemap index pointing at that index, and nested
  // indexes are not valid for crawlers. Folding the alias in here keeps the
  // redirect inside the same single canonicalising hop.
  if (cleanPathname === '/sitemap.xml') {
    cleanPathname = '/sitemap-index.xml';
  }

  let safePath = path.normalize(cleanPathname).replace(/^(\.\.[\/\\])+/, '');
  let filePath = path.join(DIST_DIR, safePath);

  // Belt-and-braces path traversal guard: the resolved file must stay in dist/.
  if (path.relative(DIST_DIR, filePath).startsWith('..') || path.isAbsolute(path.relative(DIST_DIR, filePath))) {
    res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  if (path.basename(filePath).startsWith('.')) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  // Check if this path represents a directory or has an index.html that needs a trailing slash
  let isDirectoryPath = false;
  if (!cleanPathname.endsWith('/')) {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      isDirectoryPath = true;
    } else {
      const asDir = path.join(DIST_DIR, safePath, 'index.html');
      if (fs.existsSync(asDir) && fs.statSync(asDir).isFile()) {
        isDirectoryPath = true;
      }
    }
  }

  if (cleanPathname !== pathname) {
    // Resolve the trailing slash during the collapse as well, so even malformed
    // inputs (//blog/slug) reach their canonical URL in a single hop.
    // In local dev keep the collapse same-origin; in production jump straight
    // to the absolute canonical URL so chains never form.
    const targetPath = isDirectoryPath ? `${cleanPathname}/` : cleanPathname;
    const redirectUrl = isLocal
      ? `${targetPath}${search}`
      : `https://${canonicalHostname}${targetPath}${search}`;
    res.writeHead(301, {
      Location: redirectUrl,
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end(`301 Moved Permanently: Redirecting to ${redirectUrl}`);
    return;
  }

  // Automatic 301 Canonical & HTTPS Enforcement
  // Redirects http://, www.*, or any non-canonical domain to https://tempoemails.com/*
  // Resolves canonical host, HTTPS, and trailing slash in a single 301 hop to eliminate redirect chains.
  if (!isLocal) {
    const isHttp = protoHeader === 'http';
    const isWwwOrNonCanonical =
      hostHeader.startsWith('www.') || (hostHeader && hostHeader !== canonicalHostname);

    if (isHttp || isWwwOrNonCanonical) {
      const targetPath = isDirectoryPath ? `${cleanPathname}/` : cleanPathname;
      const targetUrl = `https://${canonicalHostname}${targetPath}${search}`;
      res.writeHead(301, {
        Location: targetUrl,
        ...SECURITY_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end(`301 Moved Permanently: Redirecting to ${targetUrl}`);
      return;
    }
  }

  // Trailing slash enforcement for directory routes. Local/staging requests
  // must stay on the origin the operator is actually testing — an absolute
  // https://canonical/ Location here sent every `npm start` visitor (and every
  // LAN-IP health check) straight to production.
  if (isDirectoryPath) {
    const redirectUrl = isLocal
      ? `${cleanPathname}/${search}`
      : `https://${canonicalHostname}${cleanPathname}/${search}`;
    res.writeHead(301, {
      Location: redirectUrl,
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end(`301 Moved Permanently: Redirecting to ${redirectUrl}`);
    return;
  }

  // Directory handling: serve index.html
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }

  // The 404 documents are templates, never pages. Serving them with a 200 turns
  // /404.html (and /<locale>/404.html) into a soft 404, so fall through to the
  // not-found branch below, which returns the same body with a real 404 status.
  const isNotFoundDocument = /(^|[\\/])404\.html$/.test(filePath);

  // Check if file exists; if not, render 404
  if (isNotFoundDocument || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    // 404 fallback: prefer a localized 404 page when the path starts with a
    // supported locale prefix, otherwise use the root 404 page. Astro emits
    // both layouts (404.html and 404/index.html) depending on config.
    const SUPPORTED_LOCALES = ['es', 'pt', 'fr', 'de', 'ja', 'ar', 'id'];
    const pathLocale = pathname.split('/').filter(Boolean)[0];
    const localeCandidates =
      pathLocale && SUPPORTED_LOCALES.includes(pathLocale)
        ? [
            path.join(DIST_DIR, pathLocale, '404.html'),
            path.join(DIST_DIR, pathLocale, '404', 'index.html'),
          ]
        : [];
    const notFoundPath = [...localeCandidates, path.join(DIST_DIR, '404.html')].find((p) =>
      fs.existsSync(p)
    );
    if (notFoundPath) {
      res.writeHead(404, {
        ...SECURITY_HEADERS,
        // 404 pages are HTML documents and previously shipped without the CSP.
        'Content-Security-Policy': CSP_VALUE,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        const stream = fs.createReadStream(notFoundPath);
        stream.on('error', () => {
          if (!res.headersSent) res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('404 Not Found');
        });
        stream.pipe(res);
      }
      return;
    }

    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  const headers = {
    'Content-Type': contentType,
    ...SECURITY_HEADERS,
    // Documents get the full CSP; static assets do not need one and shipping it
    // on every hashed bundle byte is pure overhead.
    ...(contentType.startsWith('text/html') ? { 'Content-Security-Policy': CSP_VALUE } : {}),
  };

  // Cache headers
  if (pathname.startsWith('/_astro/')) {
    headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  } else if (['.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico', '.woff2'].includes(ext)) {
    headers['Cache-Control'] = 'public, max-age=86400';
  } else {
    headers['Cache-Control'] = 'public, max-age=3600, must-revalidate';
  }

  const acceptEncoding = req.headers['accept-encoding'] || '';
  const canGzip = COMPRESSIBLE_TYPES.has(contentType) && acceptEncoding.includes('gzip');
  // Without this, a shared cache can hand the gzip variant to a client that
  // never asked for (or cannot decode) it.
  if (canGzip) headers['Vary'] = 'Accept-Encoding';

  // Conditional requests: static assets are content-hashed or long-lived, so a
  // cheap size+mtime validator saves re-sending unchanged files.
  const stat = fs.statSync(filePath);
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  headers['ETag'] = etag;
  headers['Last-Modified'] = stat.mtime.toUTCString();

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ...SECURITY_HEADERS, ETag: etag, 'Cache-Control': headers['Cache-Control'] });
    res.end();
    return;
  }

  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }

  if (canGzip) {
    headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    const rawStream = fs.createReadStream(filePath);
    rawStream.on('error', () => {
      if (!res.headersSent) res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    });
    const gzip = zlib.createGzip({ level: 6 });
    gzip.on('error', () => {
      if (!res.headersSent) res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    });
    rawStream.pipe(gzip).pipe(res);
  } else {
    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    });
    stream.pipe(res);
  }
}

const onListen = () => {
  const addr = typeof PORT === 'string' ? PORT : `http://${HOST}:${PORT}`;
  console.log(`TempoEmails production server listening on ${addr}`);
  console.log(`Canonical domain: https://${canonicalHostname}`);
};

if (typeof PORT === 'string') {
  server.listen(PORT, onListen);
} else {
  server.listen(PORT, HOST, onListen);
}
