import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createProxyHandler } from '../worker/src/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const WORKER_DIR = path.join(ROOT_DIR, 'worker');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function parseJsonc(text) {
  let noComments = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 1;
      while (i + 1 < text.length && text[i + 1] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      let closed = false;
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError('Unterminated block comment in JSONC');
      }
      noComments += ' ';
      continue;
    }

    noComments += ch;
  }

  let cleaned = '';
  inString = false;
  escaped = false;

  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];

    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) {
        j += 1;
      }
      if (noComments[j] === '}' || noComments[j] === ']') {
        continue;
      }
    }

    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

function parseDotEnv(content) {
  const vars = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

function loadWorkerEnv() {
  const wranglerPath = path.join(WORKER_DIR, 'wrangler.jsonc');
  const wranglerRaw = fs.readFileSync(wranglerPath, 'utf8');
  const wranglerConfig = parseJsonc(wranglerRaw);
  const env = { ...(wranglerConfig?.vars ?? {}) };

  const devVarsPath = path.join(WORKER_DIR, '.dev.vars');
  if (fs.existsSync(devVarsPath)) {
    Object.assign(env, parseDotEnv(fs.readFileSync(devVarsPath, 'utf8')));
  }

  return {
    ALLOWED_ORIGINS: String(env.ALLOWED_ORIGINS ?? ''),
    UPSTREAM_TIMEOUT_MS: String(env.UPSTREAM_TIMEOUT_MS ?? '8000'),
  };
}

function parseArgs(argv) {
  const opts = {
    webOnly: false,
    workerOnly: false,
    webPort: 8080,
    workerPort: 8787,
    mockUpstream: false,
    wrangler: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--web-only') {
      opts.webOnly = true;
    } else if (arg === '--worker-only') {
      opts.workerOnly = true;
    } else if (arg === '--mock-upstream') {
      opts.mockUpstream = true;
    } else if (arg === '--wrangler') {
      opts.wrangler = true;
    } else if (arg === '--web-port' && argv[i + 1]) {
      opts.webPort = Number(argv[++i]);
    } else if (arg === '--worker-port' && argv[i + 1]) {
      opts.workerPort = Number(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/dev-local.mjs [--web-only | --worker-only] [--web-port 8080] [--worker-port 8787] [--mock-upstream] [--wrangler]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.webOnly && opts.workerOnly) {
    throw new Error('Cannot combine --web-only and --worker-only');
  }
  if (!Number.isInteger(opts.webPort) || opts.webPort < 0 || opts.webPort > 65535) {
    throw new Error(`Invalid --web-port: ${opts.webPort}`);
  }
  if (!Number.isInteger(opts.workerPort) || opts.workerPort < 0 || opts.workerPort > 65535) {
    throw new Error(`Invalid --worker-port: ${opts.workerPort}`);
  }

  return opts;
}

function createStaticServer() {
  return http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    let pathname;
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname.includes('\0')) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(ROOT_DIR, relPath);

    if (filePath !== ROOT_DIR && !filePath.startsWith(ROOT_DIR + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    // Never expose internal dotfiles, worker/scripts/tests sources, or package manifests via static web server
    const relFromRoot = path.relative(ROOT_DIR, filePath);
    const segments = relFromRoot.split(path.sep);
    const topSeg = segments[0]?.toLowerCase();
    if (
      segments.some((seg) => seg.startsWith('.')) ||
      topSeg === 'worker' ||
      topSeg === 'scripts' ||
      topSeg === 'tests' ||
      (segments.length === 1 && (topSeg === 'package.json' || topSeg === 'package-lock.json'))
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
      });

      if (method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(filePath);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end('Internal Server Error');
      });
      stream.pipe(res);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
}

function createMockAdsbUpstream() {
  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/v2/point/')) {
      const parts = url.pathname.split('/').filter(Boolean);
      const baseLat = Number(parts[2]) || 48.2077;
      const baseLon = Number(parts[3]) || 16.3937;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          now: Date.now(),
          msg: 'No error',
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
              lat: baseLat + 0.008,
              lon: baseLon + 0.011,
            },
          ],
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Mock endpoint not found' }));
  });
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function createWorkerAdapterServer(handler, workerEnv) {
  return http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'TRACE' || method === 'CONNECT' || method === 'TRACK') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          Allow: 'GET, OPTIONS',
          Vary: 'Origin',
        });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (!req.url || !req.url.startsWith('/')) {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
          Vary: 'Origin',
        });
        res.end(JSON.stringify({ error: 'Invalid request target' }));
        return;
      }

      const host = req.headers.host || '127.0.0.1:8787';
      let targetUrl;
      try {
        const hostUrl = new URL(`http://${host}`);
        if (
          hostUrl.username ||
          hostUrl.password ||
          hostUrl.pathname !== '/' ||
          hostUrl.search ||
          hostUrl.hash
        ) {
          throw new Error('Malformed host');
        }
        targetUrl = new URL(`http://${host}${req.url}`).toString();
      } catch {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
          Vary: 'Origin',
        });
        res.end(JSON.stringify({ error: 'Invalid Host header' }));
        return;
      }

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else {
          headers.set(key, value);
        }
      }

      const body =
        method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
          ? undefined
          : await readRequestBody(req);

      const webRequest = new Request(targetUrl, {
        method,
        headers,
        body,
      });

      const pendingTasks = [];
      const ctx = {
        waitUntil(promise) {
          pendingTasks.push(Promise.resolve(promise).catch(() => {}));
        },
      };

      const webResponse = await handler(webRequest, workerEnv, ctx);

      res.statusCode = webResponse.status;
      webResponse.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (webResponse.body) {
        const nodeStream = Readable.fromWeb(webResponse.body);
        nodeStream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Local Worker adapter error',
        }),
      );
    }
  });
}

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const servers = [];
  let wranglerProc = null;

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (wranglerProc && !wranglerProc.killed) {
      wranglerProc.kill('SIGTERM');
    }
    await Promise.all(servers.map((srv) => closeServer(srv)));
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (!opts.workerOnly) {
    const webServer = createStaticServer();
    const addr = await listenServer(webServer, opts.webPort);
    servers.push(webServer);
    const actualPort = typeof addr === 'object' && addr ? addr.port : opts.webPort;
    console.log(`[web] Static server listening at http://localhost:${actualPort}`);
  }

  if (!opts.webOnly) {
    if (opts.wrangler) {
      const cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      wranglerProc = spawn(cmd, ['wrangler', 'dev', '--port', String(opts.workerPort)], {
        cwd: WORKER_DIR,
        stdio: 'inherit',
      });
      wranglerProc.on('exit', (code) => {
        if (!shuttingDown) {
          process.exitCode = code ?? 1;
          shutdown();
        }
      });
      console.log(`[worker] Starting Wrangler dev on port ${opts.workerPort}...`);
    } else {
      let upstreamOrigin = 'https://api.adsb.lol';
      if (opts.mockUpstream) {
        const mockServer = createMockAdsbUpstream();
        const mockAddr = await listenServer(mockServer, 0, '127.0.0.1');
        servers.push(mockServer);
        const mockPort = typeof mockAddr === 'object' && mockAddr ? mockAddr.port : 0;
        upstreamOrigin = `http://127.0.0.1:${mockPort}`;
        console.log(`[mock-upstream] Mock api.adsb.lol listening at ${upstreamOrigin}`);
      }

      const workerEnv = loadWorkerEnv();
      const handler = createProxyHandler({ upstreamOrigin });
      const workerServer = createWorkerAdapterServer(handler, workerEnv);
      const workerAddr = await listenServer(workerServer, opts.workerPort, '127.0.0.1');
      servers.push(workerServer);
      const actualWorkerPort =
        typeof workerAddr === 'object' && workerAddr ? workerAddr.port : opts.workerPort;
      console.log(
        `[worker] Local Worker proxy listening at http://127.0.0.1:${actualWorkerPort} (upstream: ${upstreamOrigin})`,
      );
    }
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
