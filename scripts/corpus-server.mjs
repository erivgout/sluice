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

async function serve(root, req, res) {
  const relative = safeJoin(root, new URL(req.url ?? '/', 'http://x').pathname);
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
