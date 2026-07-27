#!/usr/bin/env node
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Real-browser smoke test for the Chromium binding layer.
 *
 * Launches Brave with an isolated profile and the production extension loaded,
 * drives it through the DevTools protocol, and leaves the user's normal browser
 * profile and download directory untouched.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { startCorpusServer } from './corpus-server.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_DIR = join(ROOT, 'extension', '.output', 'chrome-mv3');
const ARTIFACT_DIR = join(ROOT, 'extension', '.output', 'browser-smoke');
const BRAVE_CANDIDATES = [
  process.env.SLUICE_BRAVE,
  'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
].filter(Boolean);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(read, accept, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (accept(last)) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(
    `Timed out waiting for ${label}${
      last === undefined
        ? ''
        : `; last result: ${last instanceof Error ? last.message : JSON.stringify(last)}`
    }`,
  );
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveOpen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveOpen);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    await new Promise((resolveOpen, reject) => {
      this.socket.addEventListener('open', resolveOpen, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error)
          pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
        else pending.resolve(message.result);
        return;
      }
      this.events.push(message);
    });
    this.socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('DevTools connection closed'));
      }
      this.pending.clear();
    });
    return this;
  }

  send(method, params = {}, sessionId, timeoutMs = 15_000) {
    const id = this.nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolveResult, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`DevTools command ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveResult, reject, timer });
      this.socket.send(JSON.stringify(message));
    });
  }

  close() {
    this.socket?.close();
  }
}

async function main() {
  const brave = BRAVE_CANDIDATES.find((candidate) => existsSync(candidate));
  assert(brave, 'Brave was not found. Set SLUICE_BRAVE to brave.exe.');
  assert(existsSync(join(EXTENSION_DIR, 'manifest.json')), 'Build the extension before this test.');

  const workspace = await mkdtemp(join(tmpdir(), 'sluice-brave-smoke-'));
  const profile = join(workspace, 'profile');
  const downloads = join(workspace, 'downloads');
  await mkdir(downloads, { recursive: true });
  await mkdir(ARTIFACT_DIR, { recursive: true });

  const corpus = await startCorpusServer();
  const port = await freePort();
  const stderr = [];
  let browserProcess;
  let cdp;

  try {
    browserProcess = spawn(
      brave,
      [
        `--user-data-dir=${profile}`,
        `--remote-debugging-port=${port}`,
        '--remote-allow-origins=*',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--disable-features=BraveRewards,BraveWallet',
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        '--window-size=1100,800',
        corpus.baseUrl,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    browserProcess.stderr.on('data', (chunk) => {
      stderr.push(chunk.toString());
      if (stderr.join('').length > 20_000) stderr.shift();
    });

    const version = await waitFor(
      async () => {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        return response.ok ? response.json() : null;
      },
      (value) => Boolean(value?.webSocketDebuggerUrl),
      'Brave DevTools endpoint',
    );

    cdp = await new CdpClient(version.webSocketDebuggerUrl).connect();
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloads,
      eventsEnabled: true,
    });

    const targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
    const workerTarget = await waitFor(
      targets,
      (items) =>
        items.find(
          (item) =>
            item.type === 'service_worker' &&
            item.url.startsWith('chrome-extension://') &&
            item.url.endsWith('/background.js'),
        ),
      'extension service worker',
    ).then((items) =>
      items.find(
        (item) =>
          item.type === 'service_worker' &&
          item.url.startsWith('chrome-extension://') &&
          item.url.endsWith('/background.js'),
      ),
    );
    const extensionId = new URL(workerTarget.url).host;
    console.log(`loaded extension ${extensionId}`);
    const pageTarget = await waitFor(
      targets,
      (items) => items.find((item) => item.type === 'page' && item.url === `${corpus.baseUrl}/`),
      'corpus page',
    ).then((items) =>
      items.find((item) => item.type === 'page' && item.url === `${corpus.baseUrl}/`),
    );

    const workerSession = (
      await cdp.send('Target.attachToTarget', { targetId: workerTarget.targetId, flatten: true })
    ).sessionId;
    const pageSession = (
      await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true })
    ).sessionId;
    await cdp.send('Runtime.enable', {}, workerSession);
    await cdp.send('Runtime.enable', {}, pageSession);
    await cdp.send('Page.enable', {}, pageSession);

    const evaluate = async (sessionId, expression) => {
      const response = await cdp.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        sessionId,
      );
      if (response.exceptionDetails) {
        throw new Error(
          response.exceptionDetails.exception?.description ?? 'Runtime evaluation failed',
        );
      }
      return response.result.value;
    };
    const capture = async (sessionId, filename) => {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId, 5_000);
        await writeFile(join(ARTIFACT_DIR, filename), Buffer.from(shot.data, 'base64'));
      } catch (error) {
        // Screenshot capture is a diagnostic artifact, not part of extension
        // correctness. Brave occasionally leaves this CDP command unanswered.
        console.warn(`warning: could not capture ${filename}: ${error.message}`);
      }
    };

    // The startup URL can win the race with a just-installed service worker.
    // Reload only after the worker is listening, matching the first real page
    // visit after installation.
    await cdp.send('Page.reload', { ignoreCache: true }, pageSession);
    const pageLog = await waitFor(
      () =>
        evaluate(
          pageSession,
          `Array.from(document.querySelectorAll('#log li')).map((item) => item.textContent)`,
        ),
      (items) => Array.isArray(items) && items.length === 4,
      'the progressive, HLS child, and DASH corpus requests',
    );
    assert(
      pageLog.some((line) => line.includes('application/vnd.apple.mpegurl')),
      'HLS MIME missing',
    );
    assert(
      pageLog.some((line) => line.includes('application/dash+xml')),
      'DASH MIME missing',
    );

    const registry = async () =>
      evaluate(
        workerSession,
        `(async () => {
          const tabs = await chrome.tabs.query({ url: ${JSON.stringify(`${corpus.baseUrl}/*`)} });
          const stored = await chrome.storage.session.get('registry-snapshot');
          const tab = tabs.find((candidate) => candidate.url === ${JSON.stringify(`${corpus.baseUrl}/`)});
          const items = tab ? (stored['registry-snapshot']?.[String(tab.id)] ?? []) : [];
          return { tabId: tab?.id ?? null, items };
        })()`,
      );

    const initialRegistry = await waitFor(
      registry,
      (value) =>
        value?.items?.length === 4 &&
        value.items.every(
          (item) =>
            item.title === 'Sluice Browser Test Video' &&
            item.thumbnailUrl?.endsWith('/poster.svg'),
        ),
      'four raw media requests with page metadata',
    );
    assert(
      initialRegistry.items
        .map((item) => item.kind)
        .toSorted()
        .join(',') === 'dash,hls,hls,progressive',
      `Unexpected detected kinds: ${initialRegistry.items.map((item) => item.kind).join(', ')}`,
    );

    await evaluate(
      pageSession,
      `fetch('/hls-fmp4/index.m3u8?protected=1', {
        headers: { 'X-Playback-Token': 'browser-smoke-token' }
      }).then((response) => {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.text();
      })`,
    );
    const expandedRegistry = await waitFor(
      registry,
      (value) =>
        value?.items?.length === 5 &&
        value.items.some((item) => item.url.endsWith('/hls-fmp4/index.m3u8?protected=1')),
      'fMP4 detection',
    );
    const tabId = expandedRegistry.tabId;
    const badge = await evaluate(
      workerSession,
      `chrome.action.getBadgeText({ tabId: ${JSON.stringify(tabId)} })`,
    );
    assert(badge === '5', `Expected raw badge 5, received ${JSON.stringify(badge)}`);

    const createTab = async (path) =>
      evaluate(
        workerSession,
        `chrome.tabs.create({ url: chrome.runtime.getURL(${JSON.stringify(path)}), active: false })`,
      );
    const attachPage = async (url, label) => {
      const target = await waitFor(
        targets,
        (items) => items.find((item) => item.type === 'page' && item.url === url),
        label,
      ).then((items) => items.find((item) => item.type === 'page' && item.url === url));
      const sessionId = (
        await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
      ).sessionId;
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      return sessionId;
    };

    await createTab('options.html');
    const optionsUrl = `chrome-extension://${extensionId}/options.html`;
    const optionsSession = await attachPage(optionsUrl, 'options page');
    const optionsText = await waitFor(
      () => evaluate(optionsSession, 'document.body.innerText'),
      (text) =>
        typeof text === 'string' &&
        text.includes('sluice settings') &&
        !text.includes('Loading…') &&
        !text.includes('Checking…'),
      'options UI',
    );
    assert(optionsText.includes('Companion app'), 'Companion-app options card missing');
    assert(
      optionsText.includes('Ready'),
      `Native host is not ready for ${extensionId}:\n${optionsText}`,
    );

    await evaluate(
      optionsSession,
      `(() => {
        const inputs = Array.from(document.querySelectorAll('input'));
        const range = inputs.find((input) => input.type === 'range');
        const filename = inputs.find((input) => input.type === 'text' && !input.placeholder);
        const warning = inputs.find((input) => input.type === 'checkbox');
        if (!range || !filename || !warning) throw new Error('Expected settings controls are missing');
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setValue.call(range, '8');
        range.dispatchEvent(new Event('input', { bubbles: true }));
        setValue.call(filename, '{title}-browser-smoke');
        filename.dispatchEvent(new Event('input', { bubbles: true }));
        warning.click();
        return true;
      })()`,
    );
    const savedSettings = await waitFor(
      () => evaluate(optionsSession, `chrome.storage.local.get('settings')`),
      (stored) =>
        stored?.settings?.concurrency === 8 &&
        stored.settings.filenameTemplate === '{title}-browser-smoke' &&
        stored.settings.warnWithoutHost === false,
      'settings persistence',
    );
    assert(savedSettings.settings.outputDirectory === '', 'Unexpected output directory default');

    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 900, height: 800, deviceScaleFactor: 1, mobile: false },
      optionsSession,
    );
    await capture(optionsSession, 'options.png');

    await createTab('popup.html');
    const popupUrl = `chrome-extension://${extensionId}/popup.html`;
    const popupSession = await attachPage(popupUrl, 'popup page');
    const popupText = await waitFor(
      () => evaluate(popupSession, 'document.body.innerText'),
      (text) => typeof text === 'string' && text.includes('Media (4)'),
      'popup media list',
    );
    for (const expected of ['FILE', 'HLS', 'DASH', 'Sluice Browser Test Video', '127.0.0.1']) {
      assert(popupText.includes(expected), `Popup is missing ${expected}`);
    }
    const groupedBadge = await evaluate(
      workerSession,
      `chrome.action.getBadgeText({ tabId: ${JSON.stringify(tabId)} })`,
    );
    assert(
      groupedBadge === '4',
      `Expected grouped badge 4 after opening the popup, received ${JSON.stringify(groupedBadge)}`,
    );
    const thumbnailCount = await evaluate(
      popupSession,
      `Array.from(document.querySelectorAll('img')).filter(
        (image) => image.src.endsWith('/poster.svg')).length`,
    );
    assert(thumbnailCount === 4, `Expected four media thumbnails, found ${thumbnailCount}`);

    const hostStatus = await evaluate(
      popupSession,
      `chrome.runtime.sendMessage({ type: 'host-status' })`,
    );
    assert(hostStatus?.type === 'host-status', 'Host status message did not receive a response');
    assert(hostStatus.status.available, `Native host unavailable: ${hostStatus.status.reason}`);
    assert(
      hostStatus.status.ffmpeg.found,
      `ffmpeg unavailable: ${hostStatus.status.ffmpeg.reason}`,
    );
    assert(
      hostStatus.status.ytDlp?.found,
      `yt-dlp unavailable: ${hostStatus.status.ytDlp?.reason}`,
    );

    const youtubeTab = await evaluate(
      workerSession,
      `chrome.tabs.create({
        url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        active: false
      })`,
    );
    const youtubeItem = await waitFor(
      () =>
        evaluate(
          workerSession,
          `(async () => {
            const stored = await chrome.storage.session.get('registry-snapshot');
            return stored['registry-snapshot']?.[${JSON.stringify(String(youtubeTab.id))}]?.[0] ?? null;
          })()`,
        ),
      (item) => item?.kind === 'youtube',
      'YouTube watch-page detection',
      30_000,
    );
    assert(
      youtubeItem.url.includes('youtube.com/watch?v=aqz-KE-bpKQ'),
      `Unexpected YouTube item: ${JSON.stringify(youtubeItem)}`,
    );
    assert(
      youtubeItem.requestContext?.userAgent?.includes('Brave') ||
        youtubeItem.requestContext?.userAgent?.includes('Chrome'),
      `YouTube item is missing the browser user agent: ${JSON.stringify(youtubeItem)}`,
    );
    await evaluate(workerSession, `chrome.tabs.remove(${JSON.stringify(youtubeTab.id)})`);

    await evaluate(
      popupSession,
      `(() => {
        const row = Array.from(document.querySelectorAll('li')).find((item) =>
          item.querySelector('[title$="/hls-fmp4/index.m3u8?protected=1"]'));
        const button = row?.querySelector(':scope > button');
        if (!button) throw new Error('fMP4 row button missing');
        button.click();
        return true;
      })()`,
    );
    await waitFor(
      () =>
        evaluate(
          popupSession,
          `Array.from(document.querySelectorAll('button')).filter(
            (button) => button.textContent.trim() === 'Download').length`,
        ),
      (count) => count === 1,
      'resolved fMP4 variant',
    );

    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 420, height: 620, deviceScaleFactor: 1, mobile: false },
      popupSession,
    );
    const variantLayout = await evaluate(
      popupSession,
      `(() => {
        const download = Array.from(document.querySelectorAll('button')).find(
          (button) => button.textContent.trim() === 'Download');
        const row = download?.closest('li');
        const labels = row ? Array.from(row.children).filter((item) => item.tagName === 'SPAN') : [];
        if (labels.length < 2) {
          return {
            missing: true,
            buttonCount: document.querySelectorAll('button').length,
            children: row ? Array.from(row.children).map((item) => item.tagName) : [],
          };
        }
        const first = labels[0].getBoundingClientRect();
        const second = labels[1].getBoundingClientRect();
        return { firstRight: first.right, secondLeft: second.left };
      })()`,
    );
    assert(
      !variantLayout.missing && variantLayout.firstRight <= variantLayout.secondLeft,
      `Variant labels overlap: ${JSON.stringify(variantLayout)}`,
    );
    await capture(popupSession, 'popup.png');

    await evaluate(
      popupSession,
      `(() => {
        const row = Array.from(document.querySelectorAll('li')).find((item) =>
          item.querySelector('[title$="/hls-fmp4/index.m3u8?protected=1"]'));
        const button = Array.from(row?.querySelectorAll('button') ?? []).find(
          (candidate) => candidate.textContent.trim() === 'Download');
        if (!button) throw new Error('fMP4 download button missing');
        button.click();
        return true;
      })()`,
    );

    const completedJob = await waitFor(
      async () => {
        const stored = await evaluate(workerSession, `chrome.storage.local.get('jobs')`);
        return Object.values(stored.jobs ?? {})[0];
      },
      (job) => job?.state === 'completed' || job?.state === 'failed',
      'browser download completion',
      30_000,
    );
    assert(
      completedJob.state === 'completed',
      `Browser download failed: ${completedJob.error?.message ?? 'unknown error'}`,
    );
    assert(completedJob.delivery?.kind === 'saved', 'Expected the fMP4 browser-save path');

    const downloadedFiles = await readdir(downloads);
    assert(
      downloadedFiles.length === 1,
      `Expected one downloaded file, found ${downloadedFiles.length}`,
    );
    const downloaded = join(downloads, downloadedFiles[0]);
    const downloadedInfo = await stat(downloaded);
    assert(downloadedInfo.size > 0, 'Downloaded file is empty');
    assert(
      completedJob.delivery.filename.includes('browser-smoke'),
      `Filename setting was ignored: ${completedJob.delivery.filename}`,
    );

    const progressive = expandedRegistry.items.find((item) => item.kind === 'progressive');
    assert(progressive, 'Progressive corpus item disappeared from the registry');
    const resolvedProgressive = await evaluate(
      popupSession,
      `chrome.runtime.sendMessage(${JSON.stringify({
        type: 'resolve-media',
        tabId,
        id: progressive.id,
      })})`,
    );
    assert(
      resolvedProgressive?.type === 'media-resolved',
      `Progressive item did not resolve: ${JSON.stringify(resolvedProgressive)}`,
    );
    const directVariant = resolvedProgressive.item.variants[0];
    const directStart = await evaluate(
      popupSession,
      `chrome.runtime.sendMessage(${JSON.stringify({
        type: 'start-download',
        id: progressive.id,
        variantId: directVariant.id,
      })})`,
    );
    assert(
      directStart?.type === 'job-started',
      `Progressive download did not start: ${JSON.stringify(directStart)}`,
    );

    const directJob = await waitFor(
      () => evaluate(popupSession, `chrome.runtime.sendMessage({ type: 'list-jobs' })`),
      (response) =>
        response?.jobs?.some(
          (job) => job.directDownload && (job.state === 'completed' || job.state === 'failed'),
        ),
      'direct progressive download completion',
      30_000,
    ).then((response) => response.jobs.find((job) => job.directDownload));
    assert(
      directJob.state === 'completed',
      `Direct browser download failed: ${directJob.error?.message ?? 'unknown error'}`,
    );
    assert(
      directJob.directDownloadId !== undefined,
      'Direct download did not retain its browser download ID',
    );
    assert(
      directJob.progress.completed === 1 &&
        directJob.progress.bytes > 0 &&
        directJob.progress.totalBytes === directJob.progress.bytes,
      `Direct byte progress is wrong: ${JSON.stringify(directJob.progress)}`,
    );
    assert(directJob.delivery?.kind === 'saved', 'Direct download did not produce a saved file');
    assert(
      directJob.delivery.filename.includes('browser-smoke'),
      `Direct filename setting was ignored: ${directJob.delivery.filename}; outputName=${directJob.outputName}; start=${directStart.job?.outputName}`,
    );

    const allDownloadedFiles = await waitFor(
      () => readdir(downloads),
      (files) => files.length === 2,
      'both downloaded files on disk',
    );
    for (const file of allDownloadedFiles) {
      const path = join(downloads, file);
      const info = await stat(path);
      assert(info.size > 0, `${file} is empty`);
      const probe = spawnSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', path],
        { encoding: 'utf8' },
      );
      assert(probe.status === 0, `ffprobe failed for ${file}: ${probe.stderr}`);
      const streams = JSON.parse(probe.stdout).streams.map((stream) => stream.codec_type);
      assert(streams.includes('video'), `${file} has no video stream: ${streams.join(', ')}`);
    }

    const logErrors = cdp.events.filter(
      (event) =>
        event.method === 'Runtime.exceptionThrown' ||
        (event.method === 'Log.entryAdded' && event.params?.entry?.level === 'error'),
    );
    assert(
      logErrors.length === 0,
      `Browser console errors:\n${JSON.stringify(logErrors, null, 2)}`,
    );

    console.log(`ok extension loaded in Brave (${extensionId})`);
    console.log('ok detected progressive, HLS, DASH, and fMP4 media; badge reached 4');
    console.log('ok popup and options rendered; settings persisted');
    console.log('ok native host and ffmpeg handshake succeeded');
    console.log(
      `ok downloaded and ffprobed segmented and direct files (${allDownloadedFiles.join(', ')})`,
    );
    console.log(`screenshots: ${ARTIFACT_DIR}`);
  } finally {
    cdp?.close();
    if (browserProcess && browserProcess.exitCode === null) {
      const exited = new Promise((resolveExit) => browserProcess.once('exit', resolveExit));
      browserProcess.kill();
      await Promise.race([exited, new Promise((done) => setTimeout(done, 5_000))]);
    }
    await corpus.close();
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
