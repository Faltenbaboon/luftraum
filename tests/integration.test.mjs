import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProxyHandler } from '../worker/src/index.ts';
import {
  createBrowserHarness,
  createServiceWorkerHarness
} from './helpers/browser-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function listenServer(server, port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://${host}:${addr.port}` });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let relPath = decodeURIComponent(reqUrl.pathname);
      if (relPath === '/') relPath = '/index.html';
      const resolved = path.resolve(WORKSPACE_ROOT, `.${relPath}`);
      if (!resolved.startsWith(WORKSPACE_ROOT + path.sep) && resolved !== WORKSPACE_ROOT) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const data = await fs.readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  return listenServer(server, 0, '127.0.0.1');
}

function startMockAdsbServer(getHandler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const handler = getHandler();
    handler(req, res);
  });
  return listenServer(server, 0, '127.0.0.1').then((info) => ({ ...info, requests }));
}

function startWorkerServer({ upstreamOrigin, allowedOriginsProvider, port = 0 }) {
  const handler = createProxyHandler({ upstreamOrigin });
  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const targetUrl = new URL(req.url || '/', `http://127.0.0.1:${addr.port}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }
      const webReq = new Request(targetUrl.toString(), {
        method: req.method,
        headers
      });
      const allowedOrigins = typeof allowedOriginsProvider === 'function'
        ? allowedOriginsProvider()
        : allowedOriginsProvider;
      const webRes = await handler(webReq, {
        ALLOWED_ORIGINS: allowedOrigins,
        UPSTREAM_TIMEOUT_MS: '5000'
      });
      const resHeaders = {};
      for (const [k, v] of webRes.headers.entries()) {
        resHeaders[k] = v;
      }
      res.writeHead(webRes.status, resHeaders);
      if (webRes.status === 204 || webRes.status === 205 || webRes.status === 304) {
        res.end();
        return;
      }
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
    }
  });
  return listenServer(server, port, '127.0.0.1');
}

const FLIGHT_POLL_1 = {
  ac: [
    {
      hex: '4408df',
      flight: 'AUA451  ',
      r: 'OE-LBZ',
      t: 'A320',
      desc: 'Airbus A320-214',
      alt_baro: 6040,
      baro_rate: 2240,
      gs: 280,
      track: 294,
      squawk: '1000',
      category: 'A3',
      lat: 48.2174,
      lon: 16.3876
    }
  ],
  msg: 'No error',
  now: 1734177342000
};

const FLIGHT_POLL_2 = {
  ac: [
    {
      hex: '896210',
      flight: 'UAE127  ',
      r: 'A6-EGO',
      t: 'B77W',
      desc: 'Boeing 777-300ER',
      alt_baro: 3020,
      baro_rate: -810,
      gs: 168,
      track: 308,
      squawk: '3412',
      category: 'A5',
      lat: 48.1877,
      lon: 16.3453
    }
  ],
  msg: 'No error',
  now: 1734177354000
};

test('E2E: web app polls local Worker proxy at 12s interval and renders live aircraft without CORS/runtime errors', async (t) => {
  let pollResponse = FLIGHT_POLL_1;
  const mockAdsb = await startMockAdsbServer(() => (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(pollResponse));
  });
  t.after(() => closeServer(mockAdsb.server));

  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));

  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const workerSrv = await startWorkerServer({
    upstreamOrigin: mockAdsb.url,
    allowedOriginsProvider: pageOrigin
  });
  t.after(() => closeServer(workerSrv.server));

  const [htmlRes, appRes] = await Promise.all([
    fetch(`${pageOrigin}/index.html`),
    fetch(`${pageOrigin}/app.js`)
  ]);
  assert.equal(htmlRes.status, 200);
  assert.equal(appRes.status, 200);
  const html = await htmlRes.text();
  const appCode = await appRes.text();

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=${encodeURIComponent(workerSrv.url)}`
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();

  // Verify 12s radar polling timeout is registered (chained setTimeout) and no 1s clock interval runs while active
  const pollTimeouts = harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 12000);
  assert.equal(pollTimeouts.length, 1, 'should register 12000ms radar polling timeout');
  assert.equal(harness.intervals.filter((i) => !i.cleared && i.delay === 1000).length, 0, 'should pause 1s clock interval in active view');

  // Verify initial poll hit Worker proxy with Origin and passed CORS
  const workerFetches1 = harness.fetchLog.filter((f) => f.url.startsWith(workerSrv.url));
  assert.equal(workerFetches1.length, 1);
  assert.equal(workerFetches1[0].url, `${workerSrv.url}/v2/point/48.2077/16.3937/6`);
  assert.equal(workerFetches1[0].originHeaderSent, pageOrigin);
  assert.equal(workerFetches1[0].status, 200);
  assert.equal(workerFetches1[0].acao, pageOrigin);
  assert.equal(workerFetches1[0].corsOk, true);

  // Verify offline stubbing intercepted external enrichment APIs cleanly
  const externalFetches = harness.fetchLog.filter((f) => f.stubbed);
  assert.ok(externalFetches.length >= 2, 'adsbdb and planespotters calls should be stubbed offline');

  // Verify DOM updates for Poll #1 (Vienna AUA451)
  assert.equal(harness.runtimeErrors.length, 0);
  assert.equal(harness.getElementById('view-active').hidden, false);
  assert.equal(harness.getElementById('view-quiet').hidden, true);
  assert.equal(harness.getElementById('tel-flight').textContent, 'AUA451');
  assert.equal(harness.getElementById('tel-type').textContent, 'A320-214');
  assert.equal(harness.getElementById('tel-category').textContent, 'LARGE');
  assert.equal(harness.getElementById('tel-category').hidden, false);
  assert.equal(harness.getElementById('tel-reg').textContent, 'OE-LBZ');
  assert.equal(harness.getElementById('tel-track').textContent, 'TRK 294°');
  assert.equal(harness.getElementById('tel-alt-label').textContent, 'HÖHE');
  assert.equal(harness.getElementById('tel-target-alt').hidden, true);
  assert.match(harness.getElementById('tel-bearing').textContent, /^\d+° PEILUNG$/);
  assert.equal(harness.getElementById('status-badges').hidden, true);
  assert.equal(harness.getElementById('tel-hex').textContent, 'HEX 4408DF');

  // Switch mock upstream payload for Poll #2 and trigger 12s timeout tick
  pollResponse = FLIGHT_POLL_2;
  await harness.triggerTimeout(12000);

  const workerFetches2 = harness.fetchLog.filter((f) => f.url.startsWith(workerSrv.url));
  assert.equal(workerFetches2.length, 2);
  assert.equal(workerFetches2[1].corsOk, true);
  assert.equal(mockAdsb.requests.length, 2);
  assert.equal(mockAdsb.requests[1].url, '/v2/point/48.2077/16.3937/6');

  assert.equal(harness.getElementById('tel-flight').textContent, 'UAE127');
  assert.equal(harness.getElementById('tel-type').textContent, '777-300ER');
  assert.equal(harness.getElementById('tel-category').textContent, 'HEAVY');
  assert.equal(harness.getElementById('tel-reg').textContent, 'A6-EGO');
  assert.equal(harness.getElementById('tel-track').textContent, 'TRK 308°');
  assert.equal(harness.getElementById('tel-hex').textContent, 'HEX 896210');
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: flight details show route progress/ETA, MCP target alt without v-rate, MIL/7700 badges, and adsbdb photo fallback', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let currentAc = [
    {
      hex: '4408df',
      flight: 'AUA451',
      r: 'OE-LBZ',
      t: 'A320',
      desc: 'Airbus A320-214',
      alt_baro: 6040,
      baro_rate: 2240,
      nav_altitude_mcp: 12000,
      gs: 280,
      track: 294,
      squawk: '1000',
      category: 'A3',
      lat: 48.2174,
      lon: 16.3876
    }
  ];

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day' })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      logEntry.corsOk = true;
      return new Response(JSON.stringify({ ac: currentAc, msg: 'ok', now: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    },
    externalMocks: async (url) => {
      if (url.hostname === 'api.adsbdb.com') {
        if (url.pathname.includes('4408df')) {
          return new Response(JSON.stringify({
            response: {
              aircraft: {
                type: 'Airbus A320-214',
                icao_type: 'A320',
                manufacturer: 'Airbus',
                registration: 'OE-LBZ',
                url_photo: 'https://www.airport-data.com/images/aircraft/s/000/123/000123456.jpg'
              },
              flightroute: {
                callsign_iata: 'OS451',
                airline: { name: 'Austrian Airlines' },
                origin: { iata_code: 'VIE', icao_code: 'LOWW', municipality: 'Wien', latitude: 48.1103, longitude: 16.5697 },
                destination: { iata_code: 'LHR', icao_code: 'EGLL', municipality: 'London', latitude: 51.47, longitude: -0.4543 }
              }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      }
      if (url.hostname === 'api.planespotters.net') {
        return new Response(JSON.stringify({ photos: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return null;
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();

  // Route progress split arc + distance + ETA
  assert.equal(harness.getElementById('path-arc-remain').hidden, false);
  assert.equal(harness.getElementById('route-arrow-label').dataset.rich, 'true');
  assert.match(harness.getElementById('route-arrow-label').textContent, /KM · ETA ~\d{2}:\d{2}$/);

  // Compact model + category + target alt (no v-rate element) + unchanged bearing
  assert.equal(harness.getElementById('tel-type').textContent, 'A320-214');
  assert.equal(harness.getElementById('tel-category').textContent, 'LARGE');
  assert.equal(harness.getElementById('tel-vrate'), null);
  assert.equal(harness.getElementById('tel-alt-label').textContent, 'HÖHE / ZIEL');
  assert.equal(harness.getElementById('tel-target-alt').hidden, false);
  assert.match(harness.getElementById('tel-target-alt').textContent, /^ZIEL 3[\s.]658 m$/);
  assert.match(harness.getElementById('tel-bearing').textContent, /^\d+° PEILUNG$/);

  // adsbdb photo fallback loaded when Planespotters returned empty array
  assert.equal(
    harness.getElementById('aircraft-photo').src,
    'https://www.airport-data.com/images/aircraft/s/000/123/000123456.jpg'
  );
  assert.equal(harness.getElementById('photo-credit').hidden, false);
  assert.equal(harness.getElementById('photo-credit-link').textContent, '© airport-data.com · adsbdb');

  // Switch to MIL + INT + 7700 emergency flight on next poll
  currentAc = [
    {
      hex: '44f421',
      flight: 'OSF21',
      r: '8T-CA',
      t: 'C130',
      desc: 'Lockheed C-130K Hercules',
      alt_baro: 3800,
      nav_altitude_mcp: 3800,
      gs: 190,
      track: 112,
      squawk: '7700',
      emergency: 'general',
      dbFlags: 3,
      category: 'A5',
      lat: 48.209,
      lon: 16.41
    }
  ];
  await harness.triggerTimeout(12000);

  assert.equal(harness.getElementById('tel-type').textContent, 'C-130K');
  assert.equal(harness.getElementById('tel-category').textContent, 'HEAVY');
  // Target alt equals current alt -> secondary line stays hidden and label falls back to HÖHE
  assert.equal(harness.getElementById('tel-target-alt').hidden, true);
  assert.equal(harness.getElementById('tel-alt-label').textContent, 'HÖHE');
  // Status badges show emergency + MIL + INT and squawk cell highlights alert
  const badgesEl = harness.getElementById('status-badges');
  assert.equal(badgesEl.hidden, false);
  assert.deepEqual(badgesEl.children.map((c) => c.textContent), ['7700 NOTFALL', 'MIL', 'INT']);
  assert.equal(harness.getElementById('tel-squawk-cell').classList.contains('is-alert'), true);
  assert.equal(harness.getElementById('tel-hex').textContent, 'NOTFALL · 44F421');
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: omitting ?proxy= on localhost resolves default http://127.0.0.1:8787 proxy automatically', async (t) => {
  const mockAdsb = await startMockAdsbServer(() => (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(FLIGHT_POLL_1));
  });
  t.after(() => closeServer(mockAdsb.server));

  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));

  const pageOrigin = `http://localhost:${staticSrv.port}`;
  let workerSrv;
  let redirectPort8787 = false;

  try {
    workerSrv = await startWorkerServer({
      upstreamOrigin: mockAdsb.url,
      allowedOriginsProvider: pageOrigin,
      port: 8787
    });
  } catch (err) {
    if (err?.code !== 'EADDRINUSE') throw err;
    // Port 8787 is already occupied on host; bind ephemeral Worker and forward 127.0.0.1:8787 to it
    redirectPort8787 = true;
    workerSrv = await startWorkerServer({
      upstreamOrigin: mockAdsb.url,
      allowedOriginsProvider: pageOrigin,
      port: 0
    });
  }
  t.after(() => closeServer(workerSrv.server));

  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html`,
    interceptFetch: redirectPort8787
      ? async (reqUrl, init, logEntry) => {
          const parsed = new URL(reqUrl);
          if (parsed.origin === 'http://127.0.0.1:8787') {
            logEntry.originHeaderSent = pageOrigin;
            const forwarded = await fetch(`${workerSrv.url}${parsed.pathname}${parsed.search}`, {
              method: init.method || 'GET',
              headers: { Origin: pageOrigin },
              signal: init.signal
            });
            logEntry.acao = forwarded.headers.get('access-control-allow-origin');
            logEntry.corsOk = logEntry.acao === pageOrigin;
            return forwarded;
          }
          return null;
        }
      : null
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();

  const defaultProxyCalls = harness.fetchLog.filter((f) =>
    f.url.startsWith('http://127.0.0.1:8787/v2/point/')
  );
  assert.equal(defaultProxyCalls.length, 1);
  assert.equal(defaultProxyCalls[0].url, 'http://127.0.0.1:8787/v2/point/48.2077/16.3937/6');
  assert.equal(defaultProxyCalls[0].corsOk, true);
  assert.equal(harness.getElementById('view-active').hidden, false);
  assert.equal(harness.getElementById('tel-flight').textContent, 'AUA451');
});

test('E2E: mid-flight 502 outage preserves #view-active with OFFLINE / RETRY status', async (t) => {
  const mockAdsb = await startMockAdsbServer(() => (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(FLIGHT_POLL_1));
  });
  let mockAdsbClosed = false;
  t.after(() => (mockAdsbClosed ? Promise.resolve() : closeServer(mockAdsb.server)));

  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));

  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const workerSrv = await startWorkerServer({
    upstreamOrigin: mockAdsb.url,
    allowedOriginsProvider: pageOrigin
  });
  t.after(() => closeServer(workerSrv.server));

  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=${encodeURIComponent(workerSrv.url)}`
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();
  assert.equal(harness.getElementById('view-active').hidden, false);
  assert.equal(harness.getElementById('tel-flight').textContent, 'AUA451');

  // Shut down mock api.adsb.lol so Worker returns real 502 Bad Gateway with CORS headers
  await closeServer(mockAdsb.server);
  mockAdsbClosed = true;

  await harness.triggerTimeout(12000);

  const workerCalls = harness.fetchLog.filter((f) => f.url.startsWith(workerSrv.url));
  assert.equal(workerCalls.length, 2);
  assert.equal(workerCalls[1].status, 502);
  assert.equal(workerCalls[1].acao, pageOrigin);
  assert.equal(workerCalls[1].corsOk, true);

  assert.equal(harness.getElementById('view-active').hidden, false);
  assert.equal(harness.getElementById('view-quiet').hidden, true);
  assert.equal(harness.getElementById('radar-status-text').textContent, 'OFFLINE / RETRY');
  assert.equal(harness.getElementById('stale-age-badge').hidden, false);
  assert.match(harness.getElementById('stale-age-badge').textContent, /^VOR /);
  assert.equal(harness.getElementById('live-dot').dataset.stale, 'true');
  assert.equal(harness.getElementById('live-source-tag').dataset.stale, 'true');
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: initial/empty-sky 502 and 403 outages render #view-quiet with #quiet-connection-note', async (t) => {
  // Reserve an unreachable local upstream port by starting and immediately closing a server
  const closedAdsb = await startMockAdsbServer(() => (_req, res) => {
    res.writeHead(200);
    res.end('{}');
  });
  await closeServer(closedAdsb.server);

  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));

  const pageOrigin = `http://localhost:${staticSrv.port}`;
  let allowedOrigins = pageOrigin;
  const workerSrv = await startWorkerServer({
    upstreamOrigin: closedAdsb.url,
    allowedOriginsProvider: () => allowedOrigins
  });
  t.after(() => closeServer(workerSrv.server));

  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  // Case A: Initial 502 outage in fresh session
  const harness502 = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=${encodeURIComponent(workerSrv.url)}`
  });
  t.after(() => harness502.destroy());

  await harness502.flushAsync();

  const calls502 = harness502.fetchLog.filter((f) => f.url.startsWith(workerSrv.url));
  assert.equal(calls502.length, 1);
  assert.equal(calls502[0].status, 502);
  assert.equal(harness502.getElementById('view-quiet').hidden, false);
  assert.equal(harness502.getElementById('view-active').hidden, true);
  assert.equal(harness502.getElementById('quiet-connection-note').hidden, false);
  assert.match(harness502.getElementById('quiet-connection-note').textContent, /12s/);
  assert.equal(harness502.runtimeErrors.length, 0);

  // Case B: Initial 403 rejection when Origin is not allowed by Worker
  allowedOrigins = 'https://other.example';
  const harness403 = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=${encodeURIComponent(workerSrv.url)}`
  });
  t.after(() => harness403.destroy());

  await harness403.flushAsync();

  const calls403 = harness403.fetchLog.filter((f) => f.url.startsWith(workerSrv.url));
  assert.equal(calls403.length, 1);
  assert.equal(calls403[0].status, 403);
  assert.equal(calls403[0].corsOk, false);
  assert.equal(harness403.getElementById('view-quiet').hidden, false);
  assert.equal(harness403.getElementById('view-active').hidden, true);
  assert.equal(harness403.getElementById('quiet-connection-note').hidden, false);
  assert.ok(harness403.getElementById('quiet-connection-note').textContent.length > 0);
  assert.equal(harness403.runtimeErrors.length, 0);
});

test('ServiceWorker sw.js bypasses /v2/point, /health, external APIs, and cross-origin Worker URLs while handling ./index.html', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));

  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const swCode = await fetch(`${pageOrigin}/sw.js`).then((r) => r.text());

  const swFetchCalls = [];
  const sw = createServiceWorkerHarness({
    swCode,
    origin: pageOrigin,
    fetchImpl: async (req) => {
      const url = typeof req === 'string' ? req : req.url;
      swFetchCalls.push(url);
      return fetch(url);
    }
  });

  // 1. Local shell asset ./index.html IS handled network-first by SW
  const shellRes = await sw.dispatchFetch(`${pageOrigin}/index.html`, 'GET');
  assert.equal(shellRes.intercepted, true);
  assert.equal(shellRes.response.status, 200);

  // 2. Same-origin /v2/point/... and /health MUST bypass SW
  const sameOriginV2 = await sw.dispatchFetch(`${pageOrigin}/v2/point/48.2082/16.3738/3`, 'GET');
  assert.equal(sameOriginV2.intercepted, false);

  const sameOriginHealth = await sw.dispatchFetch(`${pageOrigin}/health`, 'GET');
  assert.equal(sameOriginHealth.intercepted, false);

  // 3. Cross-origin local Worker URL MUST bypass SW
  const crossOriginWorker = await sw.dispatchFetch('http://127.0.0.1:8787/v2/point/48.2082/16.3738/3', 'GET');
  assert.equal(crossOriginWorker.intercepted, false);

  // 4. External API hosts MUST bypass SW
  const adsbdb = await sw.dispatchFetch('https://api.adsbdb.com/v0/aircraft/4408df', 'GET');
  assert.equal(adsbdb.intercepted, false);

  const planespotters = await sw.dispatchFetch('https://api.planespotters.net/pub/photos/hex/4408df', 'GET');
  assert.equal(planespotters.intercepted, false);

  assert.deepEqual(swFetchCalls, [`${pageOrigin}/index.html`]);
});

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

function sendRawHttpRequest({ host = '127.0.0.1', port, rawRequest }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const headerEnd = text.indexOf('\r\n\r\n');
      const head = headerEnd === -1 ? text : text.slice(0, headerEnd);
      const lines = head.split('\r\n');
      const statusMatch = lines[0]?.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      const headers = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        headers,
        body: headerEnd === -1 ? '' : text.slice(headerEnd + 4)
      });
    });
  });
}

test('Regression: scripts/dev-local.mjs --mock-upstream hardens static routes and Worker HTTP adapter over real sockets', async (t) => {
  let webPort = 8080;
  if (!(await isPortFree(8080, '::')) || !(await isPortFree(8080, '127.0.0.1'))) {
    webPort = (await isPortFree(4173, '::')) && (await isPortFree(4173, '127.0.0.1')) ? 4173 : 0;
  }

  const devScript = path.join(WORKSPACE_ROOT, 'scripts', 'dev-local.mjs');
  const child = spawn(
    process.execPath,
    [devScript, '--mock-upstream', '--web-port', String(webPort), '--worker-port', '0'],
    {
      cwd: WORKSPACE_ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }, 2000);
      if (typeof timer.unref === 'function') timer.unref();
      await exited;
      clearTimeout(timer);
    }
  });

  const { actualWebPort, actualWorkerPort } = await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let foundWebPort = null;
    let foundWorkerPort = null;

    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for dev-local.mjs startup.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`));
    }, 8000);
    if (typeof timeout.unref === 'function') timeout.unref();

    const checkReady = () => {
      const webMatch = stdoutBuf.match(/\[web\] Static server listening at http:\/\/localhost:(\d+)/);
      const workerMatch = stdoutBuf.match(/\[worker\] Local Worker proxy listening at http:\/\/127\.0\.0\.1:(\d+)/);
      if (webMatch) foundWebPort = Number(webMatch[1]);
      if (workerMatch) foundWorkerPort = Number(workerMatch[1]);
      if (foundWebPort !== null && foundWorkerPort !== null) {
        clearTimeout(timeout);
        resolve({ actualWebPort: foundWebPort, actualWorkerPort: foundWorkerPort });
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      checkReady();
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`dev-local.mjs exited early with code ${code}.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`));
    });
  });

  // 1. Static server blocks internal files/directories with 404 and serves /index.html with 200
  const blockedPaths = [
    '/worker/src/index.ts',
    '/worker/wrangler.jsonc',
    '/scripts/dev-local.mjs',
    '/tests/worker.test.mjs',
    '/package.json',
    '/.gitignore'
  ];
  for (const p of blockedPaths) {
    const res = await fetch(`http://localhost:${actualWebPort}${p}`);
    assert.equal(res.status, 404, `static server must block ${p} with 404`);
  }

  const indexRes = await fetch(`http://localhost:${actualWebPort}/index.html`);
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.match(indexHtml, /Luftraum/);

  // 2. Worker Node HTTP adapter hardens TRACE, absolute-form request-target, and malformed Host
  const traceRes = await sendRawHttpRequest({
    port: actualWorkerPort,
    rawRequest: `TRACE /health HTTP/1.1\r\nHost: 127.0.0.1:${actualWorkerPort}\r\nConnection: close\r\n\r\n`
  });
  assert.equal(traceRes.status, 405);
  assert.equal(traceRes.headers.allow, 'GET, OPTIONS');

  const absFormRes = await sendRawHttpRequest({
    port: actualWorkerPort,
    rawRequest: 'GET http://evil.com/health HTTP/1.1\r\nHost: evil.com\r\nConnection: close\r\n\r\n'
  });
  assert.equal(absFormRes.status, 400);

  const badHostRes = await sendRawHttpRequest({
    port: actualWorkerPort,
    rawRequest: 'GET /health HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n'
  });
  assert.equal(badHostRes.status, 400);

  // 3. Valid /v2/point request with allowed Origin succeeds via --mock-upstream
  const allowedOrigin = `http://localhost:${actualWebPort}`;
  const validRes = await fetch(`http://127.0.0.1:${actualWorkerPort}/v2/point/48.2082/16.3738/5`, {
    method: 'GET',
    headers: { Origin: allowedOrigin }
  });
  assert.equal(validRes.status, 200);
  assert.equal(validRes.headers.get('access-control-allow-origin'), allowedOrigin);
  const data = await validRes.json();
  assert.ok(Array.isArray(data.ac) && data.ac.length > 0);
});

test('E2E: fullscreen PWA manifest, Quiet Sky wake badge, standby soft-off/wake-lock release, and 5-tap / icon wakeup', async (t) => {
  const manifestRaw = await fs.readFile(path.join(WORKSPACE_ROOT, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.display, 'fullscreen');
  assert.equal(manifest.orientation, 'landscape');

  const mockAdsb = await startMockAdsbServer(() => (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ac: [], msg: 'No error', now: Date.now() }));
  });
  t.after(() => closeServer(mockAdsb.server));

  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));

  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const workerSrv = await startWorkerServer({
    upstreamOrigin: mockAdsb.url,
    allowedOriginsProvider: pageOrigin
  });
  t.after(() => closeServer(workerSrv.server));

  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let wakeRequestCount = 0;
  let wakeReleaseCount = 0;
  let currentSentinel = null;

  const wakeLockMock = {
    async request(type) {
      assert.equal(type, 'screen');
      wakeRequestCount += 1;
      const listeners = new Set();
      const sentinel = {
        released: false,
        addEventListener(evt, fn) {
          if (evt === 'release') listeners.add(fn);
        },
        async release() {
          if (sentinel.released) return;
          sentinel.released = true;
          wakeReleaseCount += 1;
          for (const fn of listeners) fn();
        }
      };
      currentSentinel = sentinel;
      return sentinel;
    }
  };

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=${encodeURIComponent(workerSrv.url)}`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day' })
    },
    navigatorOverrides: {
      wakeLock: wakeLockMock
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();

  // Quiet Sky active: text badge stays hidden in Quiet Sky when wake lock is healthy, visible in active footer
  assert.equal(harness.getElementById('view-quiet').hidden, false);
  assert.equal(wakeRequestCount, 1);
  assert.equal(harness.getElementById('wake-badge').textContent, 'DISPLAY WACH');
  assert.equal(harness.getElementById('wake-badge-quiet').textContent, 'DISPLAY WACH');
  assert.equal(harness.getElementById('wake-badge-quiet').dataset.active, 'true');
  assert.equal(harness.getElementById('wake-badge-quiet').hidden, true);

  const initialWorkerCalls = harness.fetchLog.filter((f) => f.url.startsWith(workerSrv.url)).length;
  assert.equal(initialWorkerCalls, 1);

  // 1. Tap top-right power button -> opens confirmation modal
  const powerBtn = harness.getElementById('power-trigger-btn');
  const powerDialog = harness.getElementById('power-dialog');
  powerBtn.dispatchEvent({ type: 'click' });
  assert.equal(powerDialog.open, true);

  // Confirm standby
  powerDialog.close('standby');
  await harness.flushAsync();

  assert.equal(harness.getElementById('standby-overlay').hidden, false);
  assert.equal(harness.getElementById('app-stage').hidden, true);
  assert.equal(harness.getElementById('corner-controls').hidden, true);
  assert.equal(harness.getElementById('secret-tap-zone').hidden, true);
  assert.equal(harness.document.documentElement.dataset.standby, 'true');
  assert.equal(harness.document.querySelector('meta[name="theme-color"]').content, '#000000');
  assert.equal(wakeReleaseCount, 1);
  assert.equal(currentSentinel.released, true);
  assert.equal(harness.getElementById('wake-badge-quiet').textContent, 'WAKE STANDBY');
  assert.equal(harness.getElementById('wake-badge-quiet').hidden, false);

  // All active timers paused & pointerdown must NOT re-acquire wake lock during standby
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && (t.delay === 12000 || t.delay === 25000 || t.delay === 45000)).length, 0);
  assert.equal(harness.intervals.filter((i) => !i.cleared && i.delay === 1000).length, 0);
  harness.document.dispatchEvent({ type: 'pointerdown' });
  await harness.flushAsync();
  assert.equal(wakeRequestCount, 1);

  // 2. 4 taps reveal subtle daylight cue (.is-tapping) with countdown; 5th tap wakes
  const standbyOverlay = harness.getElementById('standby-overlay');
  const statusLabel = harness.getElementById('standby-status-label');
  for (let i = 1; i <= 4; i += 1) {
    standbyOverlay.dispatchEvent({ type: 'click' });
    assert.equal(standbyOverlay.hidden, false);
    assert.equal(standbyOverlay.classList.contains('is-tapping'), true);
    assert.equal(statusLabel.textContent, `STANDBY · NOCH ${5 - i}×`);
  }

  standbyOverlay.dispatchEvent({ type: 'click' });
  await harness.flushAsync();

  assert.equal(standbyOverlay.hidden, true);
  assert.equal(standbyOverlay.classList.contains('is-tapping'), false);
  assert.equal(harness.getElementById('app-stage').hidden, false);
  assert.equal(harness.getElementById('corner-controls').hidden, false);
  assert.equal(harness.document.documentElement.dataset.standby, undefined);
  assert.equal(harness.document.querySelector('meta[name="theme-color"]').content, '#F4F2EE');
  assert.equal(wakeRequestCount, 2);
  assert.equal(harness.getElementById('wake-badge-quiet').textContent, 'DISPLAY WACH');
  assert.equal(harness.getElementById('wake-badge-quiet').hidden, true);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 25000).length, 1, 'Quiet Sky daytime should poll every 25s');
  assert.equal(harness.intervals.filter((i) => !i.cleared && i.delay === 1000).length, 0, 'seconds default off: no 1s clock interval in Quiet Sky');
  assert.equal(harness.getElementById('clock-sec').hidden, true);
  assert.equal(harness.fetchLog.filter((f) => f.url.startsWith(workerSrv.url)).length, 2);

  // 3a. Finger move > 15px during hold cancels long-press cleanly
  powerBtn.dispatchEvent({ type: 'pointerdown', pointerType: 'touch', button: 0, clientX: 100, clientY: 20 });
  assert.equal(powerBtn.classList.contains('is-holding'), true);
  powerBtn.dispatchEvent({ type: 'pointermove', pointerType: 'touch', clientX: 125, clientY: 20 });
  assert.equal(powerBtn.classList.contains('is-holding'), false);
  await new Promise((resolve) => setTimeout(resolve, 1180));
  await harness.flushAsync();
  assert.equal(standbyOverlay.hidden, true);

  // 3b. Clean long-press (1.1s) enters standby directly without modal, and wake icon exits on 1 tap
  powerBtn.dispatchEvent({ type: 'pointerdown', pointerType: 'touch', button: 0, clientX: 100, clientY: 20 });
  await new Promise((resolve) => setTimeout(resolve, 1180));
  await harness.flushAsync();

  assert.equal(powerDialog.open, false);
  assert.equal(standbyOverlay.hidden, false);
  powerBtn.dispatchEvent({ type: 'pointerup' });
  powerBtn.dispatchEvent({ type: 'click' });
  assert.equal(powerDialog.open, false);

  harness.getElementById('standby-wake-btn').dispatchEvent({ type: 'click' });
  await harness.flushAsync();

  assert.equal(standbyOverlay.hidden, true);
  assert.equal(harness.getElementById('app-stage').hidden, false);
  assert.equal(wakeRequestCount, 3);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: enterStandby aborts in-flight radar fetch and prevents late callback from reviving UI or timers', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;

  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let resolveFirstFetch = null;
  let capturedSignal = null;
  let fetchCount = 0;

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day' })
    },
    interceptFetch: async (reqUrl, init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      fetchCount += 1;
      if (fetchCount === 1) {
        capturedSignal = init.signal;
        return new Promise((resolve, reject) => {
          resolveFirstFetch = () => resolve(new Response(JSON.stringify(FLIGHT_POLL_1), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
          }));
          if (init.signal?.aborted) {
            reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
            return;
          }
          init.signal?.addEventListener('abort', () => {
            reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }
      logEntry.corsOk = true;
      return new Response(JSON.stringify(FLIGHT_POLL_1), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  // First poll is still pending in-flight
  assert.equal(fetchCount, 1);
  assert.ok(capturedSignal, 'fetch should receive combined AbortSignal');
  assert.equal(capturedSignal.aborted, false);

  // Enter standby via confirmation modal while first fetch is still pending
  const powerBtn = harness.getElementById('power-trigger-btn');
  const powerDialog = harness.getElementById('power-dialog');
  powerBtn.dispatchEvent({ type: 'click' });
  powerDialog.close('standby');
  await harness.flushAsync();

  assert.equal(capturedSignal.aborted, true, 'enterStandby must abort in-flight fetch signal');
  assert.equal(harness.getElementById('standby-overlay').hidden, false);
  assert.equal(harness.getElementById('app-stage').hidden, true);
  assert.equal(harness.getElementById('view-active').hidden, true);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 12000).length, 0);

  // Even if an un-aborted late payload resolved, state stays cleanly in standby
  resolveFirstFetch?.();
  await harness.flushAsync();
  assert.equal(harness.getElementById('standby-overlay').hidden, false);
  assert.equal(harness.getElementById('app-stage').hidden, true);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 12000).length, 0);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: Service Worker update check triggers on exitStandby and controllerchange reloads once', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;

  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let updateCalls = 0;
  let reloadCalls = 0;
  const swListeners = new Map();

  const swMock = {
    controller: { scriptURL: `${pageOrigin}/sw.js` },
    addEventListener(type, fn) {
      if (!swListeners.has(type)) swListeners.set(type, new Set());
      swListeners.get(type).add(fn);
    },
    async register(url) {
      assert.equal(url, './sw.js');
      return {
        async update() {
          updateCalls += 1;
        }
      };
    }
  };

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ demoMode: true, demoView: 'quiet', nightMode: 'day' })
    },
    navigatorOverrides: {
      serviceWorker: swMock
    }
  });
  t.after(() => harness.destroy());

  harness.window.location.reload = () => {
    reloadCalls += 1;
  };
  harness.window.dispatchEvent({ type: 'load' });
  await harness.flushAsync();

  // Enter standby then wake up -> must trigger registration.update()
  harness.getElementById('power-trigger-btn').dispatchEvent({ type: 'click' });
  harness.getElementById('power-dialog').close('standby');
  await harness.flushAsync();
  assert.equal(updateCalls, 0);

  harness.getElementById('standby-wake-btn').dispatchEvent({ type: 'click' });
  await harness.flushAsync();
  assert.equal(updateCalls, 1);

  // controllerchange reloads page once when active
  for (const fn of swListeners.get('controllerchange') || []) fn();
  for (const fn of swListeners.get('controllerchange') || []) fn();
  assert.equal(reloadCalls, 1);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: visibilitychange hidden pauses timers/aborts fetches; visible resumes cleanly', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let pollCount = 0;
  let capturedSignal = null;
  let blockPoll = false;
  let resolveBlockedPoll = null;

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day' })
    },
    interceptFetch: async (reqUrl, init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      pollCount += 1;
      capturedSignal = init.signal;
      logEntry.corsOk = true;
      if (blockPoll) {
        return new Promise((resolve, reject) => {
          resolveBlockedPoll = () => resolve(new Response(JSON.stringify({ ac: [], msg: 'No error', now: Date.now() }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
          }));
          init.signal?.addEventListener('abort', () => {
            reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }
      return new Response(JSON.stringify({ ac: [], msg: 'No error', now: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();
  assert.equal(pollCount, 1);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 25000).length, 1);
  assert.equal(harness.intervals.filter((i) => !i.cleared && i.delay === 1000).length, 0);
  assert.equal(harness.getElementById('clock-sec').hidden, true);

  // Start an in-flight radar poll, then hide document: timers cleared & in-flight fetch aborted
  blockPoll = true;
  const pendingQuiet = harness.timeouts.find((t) => !t.cleared && !t.fired && t.delay === 25000);
  assert.ok(pendingQuiet);
  pendingQuiet.fired = true;
  pendingQuiet.cleared = true;
  pendingQuiet.fn();
  assert.equal(pollCount, 2);
  assert.equal(capturedSignal.aborted, false);

  harness.document.visibilityState = 'hidden';
  harness.document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(capturedSignal.aborted, true);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && (t.delay === 12000 || t.delay === 25000 || t.delay === 45000)).length, 0);
  assert.equal(harness.intervals.filter((i) => !i.cleared && i.delay === 1000).length, 0);
  resolveBlockedPoll?.();
  await harness.flushAsync();

  // Show document again: restarts clock & refreshes empty radar immediately
  blockPoll = false;
  harness.document.visibilityState = 'visible';
  harness.document.dispatchEvent({ type: 'visibilitychange' });
  await harness.flushAsync();
  assert.equal(pollCount, 3);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 25000).length, 1);
  assert.equal(harness.intervals.filter((i) => !i.cleared && i.delay === 1000).length, 0);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: exponential backoff on 502, Retry-After on 429, and offline/online pause-resume', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let mode = '502';
  let pollCount = 0;

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day' })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      pollCount += 1;
      logEntry.corsOk = true;
      if (mode === '502') {
        return new Response(JSON.stringify({ error: 'down' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
        });
      }
      if (mode === '429') {
        return new Response(JSON.stringify({ error: 'rate limited' }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': pageOrigin,
            'Retry-After': '75'
          }
        });
      }
      return new Response(JSON.stringify({ ac: [], msg: 'ok', now: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  // 1st error -> 12s exact retry
  await harness.flushAsync();
  assert.equal(pollCount, 1);
  assert.match(harness.getElementById('quiet-connection-note').textContent, /12s/);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 12000).length, 1);

  // 2nd error -> 24s backoff (with ±10% jitter: 21600..26400)
  await harness.triggerTimeout(12000);
  assert.equal(pollCount, 2);
  assert.match(harness.getElementById('quiet-connection-note').textContent, /24s/);
  const pending2 = harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay >= 21600 && t.delay <= 26400);
  assert.equal(pending2.length, 1, 'expected ~24s backoff timeout');

  // 3rd error with Retry-After: 75 -> 75000ms timeout
  mode = '429';
  await harness.triggerTimeout(pending2[0].delay);
  assert.equal(pollCount, 3);
  assert.match(harness.getElementById('quiet-connection-note').textContent, /75s/);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 75000).length, 1);

  // Go offline: clears pending retry timeout and displays offline note
  harness.window.navigator.onLine = false;
  harness.window.dispatchEvent({ type: 'offline' });
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 75000).length, 0);
  assert.match(harness.getElementById('quiet-connection-note').textContent, /Offline/i);

  // Come back online -> recovers immediately and returns to 25s Quiet Sky cadence
  mode = 'ok';
  harness.window.navigator.onLine = true;
  harness.window.dispatchEvent({ type: 'online' });
  await harness.flushAsync();
  assert.equal(pollCount, 4);
  assert.equal(harness.getElementById('quiet-connection-note').hidden, true);
  assert.equal(harness.timeouts.filter((t) => !t.cleared && !t.fired && t.delay === 25000).length, 1);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: lazy hydration fetches only active+next flight, negative-caches 503s, and survives radar poll aborts', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  const fiveFlights = {
    ac: [
      { hex: 'aa0001', flight: 'TST1', r: 'OE-AA1', t: 'A320', alt_baro: 5000, lat: 48.2080, lon: 16.3940 },
      { hex: 'aa0002', flight: 'TST2', r: 'OE-AA2', t: 'A320', alt_baro: 5000, lat: 48.2090, lon: 16.3950 },
      { hex: 'aa0003', flight: 'TST3', r: 'OE-AA3', t: 'A320', alt_baro: 5000, lat: 48.2100, lon: 16.3960 },
      { hex: 'aa0004', flight: 'TST4', r: 'OE-AA4', t: 'A320', alt_baro: 5000, lat: 48.2110, lon: 16.3970 },
      { hex: 'aa0005', flight: 'TST5', r: 'OE-AA5', t: 'A320', alt_baro: 5000, lat: 48.2120, lon: 16.3980 }
    ]
  };

  const metaCalls = [];
  const photoCalls = [];
  let resolveSlowMeta = null;
  let slowMetaSignal = null;

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day', radiusKm: 20 })
    },
    interceptFetch: async (reqUrl, init, logEntry) => {
      if (reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) {
        logEntry.corsOk = true;
        return new Response(JSON.stringify(fiveFlights), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
        });
      }
      return null;
    },
    externalMocks: async (url, init) => {
      if (url.hostname === 'api.adsbdb.com') {
        metaCalls.push(url.pathname);
        if (url.pathname.includes('aa0001')) {
          slowMetaSignal = init.signal;
          return new Promise((resolve) => {
            resolveSlowMeta = () => resolve(new Response(JSON.stringify({
              response: {
                aircraft: { registration: 'OE-AA1', icao_type: 'A320', type: 'Airbus A320' },
                flightroute: {
                  callsign_iata: 'OS1',
                  airline: { name: 'Austrian' },
                  origin: { iata_code: 'VIE', municipality: 'Wien' },
                  destination: { iata_code: 'ZRH', municipality: 'Zürich' }
                }
              }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          });
        }
        return new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
      }
      if (url.hostname === 'api.planespotters.net') {
        photoCalls.push(url.pathname);
        if (url.pathname.includes('aa0001')) {
          return new Response(JSON.stringify({
            photos: [{
              thumbnail_large: { src: 'javascript:alert(1)' },
              photographer: 'Tester',
              link: 'javascript:alert(2)'
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
      }
      return null;
    }
  });
  t.after(() => harness.destroy());

  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  // Only active (aa0001) + next (aa0002) should be requested, NOT aa0003..aa0005
  assert.deepEqual(metaCalls.sort(), ['/v0/aircraft/aa0001', '/v0/aircraft/aa0002']);
  assert.deepEqual(photoCalls.sort(), ['/pub/photos/hex/aa0001', '/pub/photos/hex/aa0002']);
  assert.ok(slowMetaSignal && slowMetaSignal.aborted === false);

  // Fire a new 12s radar poll directly (without flushAsync blocking on slowMeta) while aa0001 metadata is still pending
  const nextPoll = harness.timeouts.find((t) => !t.cleared && !t.fired && t.delay === 12000);
  assert.ok(nextPoll, 'should schedule 12s radar poll timeout');
  nextPoll.fired = true;
  nextPoll.cleared = true;
  nextPoll.fn();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slowMetaSignal.aborted, false, 'radar refresh must not abort in-flight enrichment');

  // aa0002 got 503 -> must be negative-cached (NOT retried on the 2nd radar poll)
  assert.equal(metaCalls.filter((p) => p.includes('aa0002')).length, 1);
  assert.equal(photoCalls.filter((p) => p.includes('aa0002')).length, 1);

  // Resolve slow metadata and ensure unsafe javascript: photo/link were stripped
  resolveSlowMeta?.();
  await harness.flushAsync();
  assert.equal(harness.getElementById('aircraft-photo').hidden, true);
  assert.equal(harness.getElementById('photo-credit').hidden, true);
  assert.equal(harness.getElementById('tel-airline').textContent, 'Austrian');
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: corrupted localStorage settings, debounced cache persist, and failed thumb dedup', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let requestedUrl = '';
  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({
        locationName: null,
        lat: null,
        lon: 'invalid',
        radiusKm: false,
        units: 'furlongs',
        nightMode: 'auto',
        nightStart: '22:30',
        nightEnd: '22:30',
        demoMode: 'yes',
        demoView: 'broken'
      }),
      luftraum_last_flight_v1: JSON.stringify({
        hex: '4408df',
        flightNum: 'OS 451',
        typeText: 'A320 · OE-LBZ',
        routeText: 'VIE → LHR',
        thumbSrc: 'https://t.plnspttrs.net/broken.jpg',
        timestamp: Date.now()
      })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      requestedUrl = reqUrl;
      logEntry.corsOk = true;
      return new Response(JSON.stringify({ ac: [], msg: 'empty', now: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();

  // lat: null must fall back to Vienna 48.2077 (NOT 0.0000), locationName: null to KEGELGASSE, equal nightStart/End -> day
  assert.equal(requestedUrl, 'http://127.0.0.1:8787/v2/point/48.2077/16.3937/6');
  assert.equal(harness.getElementById('airspace-label-quiet').textContent, 'KEGELGASSE');
  assert.equal(harness.document.documentElement.dataset.theme, 'day');

  // Verify failed thumbnail in Quiet Sky is NOT re-assigned on subsequent renders
  const lastThumb = harness.getElementById('last-thumb-img');
  assert.equal(lastThumb.src, 'https://t.plnspttrs.net/broken.jpg');
  lastThumb.dispatchEvent({ type: 'error' });
  assert.equal(lastThumb.hidden, true);
  await harness.triggerTimeout(25000);
  assert.equal(lastThumb.hidden, true);
  assert.equal(lastThumb.getAttribute('src'), null);

  // Verify FOUC script agrees with app.js when nightStart === nightEnd
  const foucMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(foucMatch, 'inline FOUC script should exist');
  const mockDoc = {
    documentElement: { dataset: {} },
    querySelector: () => ({ content: '' })
  };
  const fn = new Function('localStorage', 'document', foucMatch[1]);
  fn(harness.localStorage, mockDoc);
  assert.equal(mockDoc.documentElement.dataset.theme, 'day');
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: TtlCache debounces localStorage writes (flushes on pagehide) and recordLastFlight skips redundant writes', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day' })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      logEntry.corsOk = true;
      return new Response(JSON.stringify(FLIGHT_POLL_1), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  const writes = [];
  const origSetItem = harness.localStorage.setItem.bind(harness.localStorage);
  harness.localStorage.setItem = (k, v) => {
    writes.push(k);
    return origSetItem(k, v);
  };

  await harness.flushAsync();
  // TtlCache write should be debounced (not written synchronously yet)
  assert.equal(writes.filter((k) => k === 'luftraum_cache_v1').length, 0);

  // Subsequent poll for identical flight should NOT re-write luftraum_last_flight_v1
  const lastWritesBefore = writes.filter((k) => k === 'luftraum_last_flight_v1').length;
  await harness.triggerTimeout(12000);
  const lastWritesAfter = writes.filter((k) => k === 'luftraum_last_flight_v1').length;
  assert.equal(lastWritesAfter, lastWritesBefore, 'unchanged flight should not rewrite lastFlight on every 12s poll');

  // pagehide flushes debounced cache immediately in a single write
  harness.window.dispatchEvent({ type: 'pagehide' });
  assert.equal(writes.filter((k) => k === 'luftraum_cache_v1').length, 1);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: 12s poll preserves rotation timer and reuses pill DOM nodes; click resets rotation cleanly', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  let latDelta = 0.001;
  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ nightMode: 'day', radiusKm: 20 })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      logEntry.corsOk = true;
      return new Response(JSON.stringify({
        ac: [
          { hex: '4408df', flight: 'AUA451', r: 'OE-LBZ', t: 'A320', alt_baro: 5000, lat: 48.2077 + latDelta, lon: 16.3937 },
          { hex: '896210', flight: 'UAE127', r: 'A6-EGO', t: 'B77W', alt_baro: 3000, lat: 48.2077 + 0.02, lon: 16.3937 }
        ]
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();
  const rotIntervals1 = harness.intervals.filter((i) => !i.cleared && i.delay === 10000);
  assert.equal(rotIntervals1.length, 1);
  const pillsContainer = harness.getElementById('rotation-pills');
  assert.equal(pillsContainer.children.length, 2);
  const firstPillNode = pillsContainer.children[0];
  const secondPillNode = pillsContainer.children[1];
  const firstLabelBefore = firstPillNode.textContent;

  // Poll #2: same 2 flights, slightly moved -> rotation interval and pill nodes MUST be reused in place
  latDelta = 0.006;
  await harness.triggerTimeout(12000);
  const rotIntervals2 = harness.intervals.filter((i) => !i.cleared && i.delay === 10000);
  assert.equal(rotIntervals2.length, 1);
  assert.equal(rotIntervals2[0], rotIntervals1[0], 'rotation interval must not reset on background poll');
  assert.equal(pillsContainer.children[0], firstPillNode, 'pill 0 DOM node must be reused');
  assert.equal(pillsContainer.children[1], secondPillNode, 'pill 1 DOM node must be reused');
  assert.notEqual(firstPillNode.textContent, firstLabelBefore, 'pill label should update distance in place');

  // Manual click on second pill MUST advance selection and restart rotation interval
  secondPillNode.dispatchEvent({ type: 'click' });
  const rotIntervals3 = harness.intervals.filter((i) => !i.cleared && i.delay === 10000);
  assert.equal(rotIntervals3.length, 1);
  assert.notEqual(rotIntervals3[0], rotIntervals1[0], 'manual selection should restart rotation interval');
  assert.equal(harness.getElementById('tel-flight').textContent, 'UAE127');
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: showSeconds enables 1s clock in Quiet Sky and CSS flip keyframes stay filter-free', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode, css] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text()),
    fetch(`${pageOrigin}/styles.css`).then((r) => r.text())
  ]);

  const topFlipBlock = css.match(/@keyframes flapTopDown\s*\{[\s\S]*?\n\}/)?.[0] || '';
  const botFlipBlock = css.match(/@keyframes flapBottomDown\s*\{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(topFlipBlock && botFlipBlock, 'flip keyframes should exist');
  assert.doesNotMatch(topFlipBlock, /filter\s*:/);
  assert.doesNotMatch(botFlipBlock, /filter\s*:/);

  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({
        locationName: 'Testort',
        radiusKm: 15,
        units: 'aviation',
        nightMode: 'day',
        showSeconds: true
      })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      logEntry.corsOk = true;
      return new Response(JSON.stringify({ ac: [], msg: 'ok', now: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();
  assert.equal(harness.getElementById('airspace-label-quiet').textContent, 'TESTORT');
  assert.match(harness.getElementById('quiet-filter-note').textContent, /nm/i);
  assert.equal(harness.getElementById('clock-sec').hidden, false);
  assert.equal(harness.intervals.filter((i) => !i.cleared && i.delay === 1000).length, 1);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: scheduled auto-standby activates inside window and manual wake suppresses re-entry', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  const now = new Date();
  const fmt = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const start = fmt(new Date(now.getTime() - 15 * 60 * 1000));
  const end = fmt(new Date(now.getTime() + 15 * 60 * 1000));

  let pollCount = 0;
  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({
        nightMode: 'day',
        autoStandby: true,
        autoStandbyStart: start,
        autoStandbyEnd: end
      })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      pollCount += 1;
      logEntry.corsOk = true;
      return new Response(JSON.stringify({ ac: [], msg: 'ok', now: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();
  assert.equal(harness.getElementById('standby-overlay').hidden, false);
  assert.equal(harness.getElementById('standby-overlay').dataset.reason, 'schedule');
  assert.equal(pollCount, 0, 'scheduled auto-standby should skip polling on boot');

  // Manual wake during active window should suppress immediate re-entry
  harness.getElementById('standby-wake-btn').dispatchEvent({ type: 'click' });
  await harness.flushAsync();
  assert.equal(harness.getElementById('standby-overlay').hidden, true);
  assert.equal(pollCount, 1);

  // Returning visibility during the same window must keep user's manual override
  harness.document.visibilityState = 'hidden';
  harness.document.dispatchEvent({ type: 'visibilitychange' });
  harness.document.visibilityState = 'visible';
  harness.document.dispatchEvent({ type: 'visibilitychange' });
  await harness.flushAsync();
  assert.equal(harness.getElementById('standby-overlay').hidden, true);
  assert.equal(harness.runtimeErrors.length, 0);
});

test('E2E: disabling demo mode clears demo flights immediately and ignores stale demo lastFlight', async (t) => {
  const staticSrv = await startStaticServer();
  t.after(() => closeServer(staticSrv.server));
  const pageOrigin = `http://localhost:${staticSrv.port}`;
  const [html, appCode] = await Promise.all([
    fetch(`${pageOrigin}/index.html`).then((r) => r.text()),
    fetch(`${pageOrigin}/app.js`).then((r) => r.text())
  ]);

  // 1. Disabling demo mode while live API fails with 429 must NOT keep demo flights or re-save demo lastFlight
  const harness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({
        demoMode: true,
        demoView: 'active',
        nightMode: 'day'
      })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      logEntry.corsOk = true;
      return new Response('', {
        status: 429,
        headers: { 'Access-Control-Allow-Origin': pageOrigin, 'Retry-After': '15' }
      });
    }
  });
  t.after(() => harness.destroy());

  await harness.flushAsync();
  assert.equal(harness.getElementById('view-active').hidden, false);
  assert.equal(harness.getElementById('live-source-tag').textContent, 'DEMO');

  // Open setup, uncheck demo mode, submit
  harness.getElementById('setup-trigger-btn').dispatchEvent({ type: 'click' });
  harness.getElementById('opt-demo-mode').checked = false;
  harness.getElementById('setup-form').dispatchEvent({ type: 'submit' });
  await harness.flushAsync();

  assert.equal(harness.getElementById('view-active').hidden, true);
  assert.equal(harness.getElementById('view-quiet').hidden, false);
  assert.equal(harness.getElementById('last-flight-content').hidden, true);
  assert.equal(harness.getElementById('last-flight-empty').hidden, false);
  assert.equal(harness.localStorage.getItem('luftraum_last_flight_v1'), null);
  assert.equal(harness.runtimeErrors.length, 0);

  // 2. On boot in live mode, a stale persisted isDemo lastFlight entry is ignored
  const staleHarness = createBrowserHarness({
    html,
    appCode,
    pageUrl: `${pageOrigin}/index.html?proxy=http://127.0.0.1:8787`,
    initialStorage: {
      luftraum_settings_v1: JSON.stringify({ demoMode: false, nightMode: 'day' }),
      luftraum_last_flight_v1: JSON.stringify({
        hex: '4408df',
        flightNum: 'OS 451',
        typeText: 'A320 · OE-LBZ',
        routeText: 'VIE → LHR',
        thumbSrc: null,
        silhouetteKind: 'jet',
        timestamp: Date.now(),
        isDemo: true
      })
    },
    interceptFetch: async (reqUrl, _init, logEntry) => {
      if (!reqUrl.startsWith('http://127.0.0.1:8787/v2/point/')) return null;
      logEntry.corsOk = true;
      return new Response(JSON.stringify({ ac: [], msg: 'ok', now: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': pageOrigin }
      });
    }
  });
  t.after(() => staleHarness.destroy());

  await staleHarness.flushAsync();
  assert.equal(staleHarness.getElementById('last-flight-content').hidden, true);
  assert.equal(staleHarness.getElementById('last-flight-empty').hidden, false);
  assert.equal(staleHarness.runtimeErrors.length, 0);
});
