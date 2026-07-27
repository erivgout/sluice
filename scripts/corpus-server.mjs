#!/usr/bin/env node
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Static file server for the generated test corpus — PLAN §7.
 *
 * Integration tests start this on an ephemeral port and point the pipeline at
 * it, so detection is exercised against real HTTP responses with real
 * `Content-Type` and `Content-Length` headers rather than headers a test author
 * imagined. We never test against third-party sites.
 *
 * Import it (`startCorpusServer`) from tests, or run it directly to poke at the
 * corpus in a browser:
 *
 *   node scripts/corpus-server.mjs           # serves test-corpus/ on :8930
 *   node scripts/corpus-server.mjs 9000
 */
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CORPUS_DIR = join(ROOT, 'test-corpus');

/**
 * Mirrors what a real CDN sends. `.m3u8` intentionally gets the Apple type
 * while `.mpd` gets the DASH type; the "CDN sends text/plain" case is covered by
 * unit tests instead, since one server cannot serve both truths at once.
 */
const CONTENT_TYPES = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'video/webm',
  '.html': 'text/html; charset=utf-8',
};

/**
 * Starts the server on an ephemeral port. Returns the base URL and a `close`
 * that resolves once every connection is torn down, so tests do not leak
 * handles between files.
 */
export function startCorpusServer({ root = CORPUS_DIR, port = 0 } = {}) {
  const sockets = new Set();

  const server = createServer((req, res) => {
    void serve(root, req, res);
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        port: actualPort,
        baseUrl: `http://127.0.0.1:${actualPort}`,
        url: (path) => `http://127.0.0.1:${actualPort}/${String(path).replace(/^\/+/, '')}`,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done(undefined));
          }),
      });
    });
  });
}

/**
 * A page that requests every media kind the detector is supposed to notice, as
 * ordinary subresources of a real document — which is the path a player takes
 * and therefore the path worth testing.
 */
const TEST_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>sluice detection test</title>
<meta property="og:title" content="Sluice Browser Test Video">
<meta property="og:image" content="/poster.svg">
<style>body{font:14px system-ui;background:#111;color:#eee;padding:2rem;max-width:44rem}
code{background:#222;padding:.1rem .3rem;border-radius:3px}li{margin:.4rem 0}</style>
<h1>sluice detection test</h1>
<p>This page requests one of each. The toolbar badge should reach <b>3</b>.</p>
<ul id="log"></ul>
<video controls width="480" poster="/poster.svg" src="/progressive/clip.mp4"></video>
<script>
const log = document.getElementById('log');
const note = (text) => { const li = document.createElement('li'); li.textContent = text; log.append(li); };

// Fetch a master and one child the way an adaptive player does. The child is
// part of the master's video and must not become a fourth popup card.
fetch('/hls-multi/master.m3u8')
  .then(async (response) => {
    note('HLS master playlist: HTTP ' + response.status + ' ' + (response.headers.get('content-type') ?? ''));
    await response.text();
    return fetch('/hls-multi/stream_0.m3u8');
  })
  .then((response) => note('HLS child playlist: HTTP ' + response.status))
  .catch((error) => note('HLS playlist: FAILED ' + error));

fetch('/dash/manifest.mpd')
  .then((response) => note('DASH manifest: HTTP ' + response.status + ' ' + (response.headers.get('content-type') ?? '')))
  .catch((error) => note('DASH manifest: FAILED ' + error));
note('Progressive MP4: requested by the <video> element below');
</script>`;

async function serve(root, req, res) {
  const requestUrl = new URL(req.url ?? '/', 'http://x');
  const pathname = requestUrl.pathname;
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(TEST_PAGE);
    return;
  }
  if (pathname === '/poster.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="100%" height="100%" fill="#13242b"/><circle cx="240" cy="135" r="54" fill="#14b2cd"/><path d="M225 102l55 33-55 33z" fill="white"/></svg>',
    );
    return;
  }
  // This fixture is intentionally gated like a hotlink-protected CDN. The
  // browser smoke test makes the page request it with this player token, then
  // resolves it through the extension. A successful resolve proves the
  // captured request headers were replayed rather than merely recorded.
  if (
    pathname === '/hls-fmp4/index.m3u8' &&
    requestUrl.searchParams.has('protected') &&
    (req.headers['x-playback-token'] !== 'browser-smoke-token' ||
      req.headers['sec-fetch-site'] !== 'same-origin')
  ) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('missing player request context');
    return;
  }

  const relative = safeJoin(root, pathname);
  if (relative === null) {
    res.writeHead(403).end('forbidden');
    return;
  }

  let info;
  try {
    info = await stat(relative);
  } catch {
    res.writeHead(404).end('not found');
    return;
  }
  if (!info.isFile()) {
    res.writeHead(404).end('not found');
    return;
  }

  const type = CONTENT_TYPES[extname(relative).toLowerCase()] ?? 'application/octet-stream';
  const headers = {
    'content-type': type,
    'content-length': String(info.size),
    'accept-ranges': 'bytes',
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, headers).end();
    return;
  }

  // Range support, because the engine relies on it for EXT-X-BYTERANGE (M3).
  const range = parseRange(req.headers.range, info.size);
  if (range === 'invalid') {
    res.writeHead(416, { 'content-range': `bytes */${info.size}` }).end();
    return;
  }
  if (range) {
    res.writeHead(206, {
      ...headers,
      'content-length': String(range.end - range.start + 1),
      'content-range': `bytes ${range.start}-${range.end}/${info.size}`,
    });
    createReadStream(relative, { start: range.start, end: range.end }).pipe(res);
    return;
  }

  res.writeHead(200, headers);
  createReadStream(relative).pipe(res);
}

/** Resolves a request path under `root`, refusing anything that escapes it. */
function safeJoin(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const resolved = normalize(join(root, decoded));
  return resolved === root || resolved.startsWith(root + sep) ? resolved : null;
}

function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;

  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return 'invalid';

  let start;
  let end;
  if (rawStart === '') {
    // Suffix range: the last N bytes.
    start = Math.max(0, size - Number(rawEnd));
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return 'invalid';
  }
  return { start, end };
}

// Direct execution: serve on a fixed port for manual poking.
if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('corpus-server.mjs')
) {
  const port = Number(process.argv[2]) || 8930;
  const server = await startCorpusServer({ port });
  console.log(`serving ${CORPUS_DIR} on ${server.baseUrl}`);
}
