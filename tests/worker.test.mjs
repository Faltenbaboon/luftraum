import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { createProxyHandler } from '../worker/src/index.ts';

const DEFAULT_ORIGINS = [
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'https://YOUR-GITHUB-USERNAME.github.io'
].join(',');

function makeEnv(overrides = {}) {
  return {
    ALLOWED_ORIGINS: DEFAULT_ORIGINS,
    UPSTREAM_TIMEOUT_MS: '8000',
    ...overrides
  };
}

function makeNoCallFetcher(calls) {
  return async (input, init) => {
    calls.push({ url: typeof input === 'string' ? input : input.url, init });
    throw new Error('Upstream fetcher should not have been called');
  };
}

test('OPTIONS preflight allows configured exact origins and loopback port wildcards', async () => {
  const cases = [
    {
      name: 'localhost exact',
      origin: 'http://localhost:8080',
      allowed: DEFAULT_ORIGINS
    },
    {
      name: 'github pages placeholder',
      origin: 'https://YOUR-GITHUB-USERNAME.github.io',
      allowed: DEFAULT_ORIGINS
    },
    {
      name: 'localhost wildcard port',
      origin: 'http://localhost:5173',
      allowed: 'http://localhost:*'
    },
    {
      name: '127.0.0.1 wildcard port',
      origin: 'http://127.0.0.1:4173',
      allowed: 'http://127.0.0.1:*'
    }
  ];

  for (const tc of cases) {
    const upstreamCalls = [];
    const handler = createProxyHandler({ fetcher: makeNoCallFetcher(upstreamCalls) });
    const req = new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
      method: 'OPTIONS',
      headers: {
        Origin: tc.origin,
        'Access-Control-Request-Method': 'GET'
      }
    });

    const res = await handler(req, makeEnv({ ALLOWED_ORIGINS: tc.allowed }));
    assert.equal(res.status, 204, `${tc.name}: status`);
    assert.equal(res.headers.get('access-control-allow-origin'), tc.origin, `${tc.name}: ACAO`);
    assert.equal(res.headers.get('vary'), 'Origin', `${tc.name}: Vary`);
    assert.equal(res.headers.get('access-control-allow-methods'), 'GET, OPTIONS', `${tc.name}: methods`);
    assert.match(res.headers.get('access-control-allow-headers') || '', /Content-Type/i, `${tc.name}: headers`);
    assert.equal(res.headers.get('access-control-max-age'), '86400', `${tc.name}: max-age`);
    assert.equal(await res.text(), '', `${tc.name}: empty body`);
    assert.equal(upstreamCalls.length, 0, `${tc.name}: upstream not called`);
  }
});

test('GET /v2/point uses FlyItalyADSB when FLYITALYADSB_API_KEY is configured, enforces CORS, and strips upstream ACAO/cookies', async () => {
  const samplePayload = {
    ac: [{ hex: '4408df', flight: 'AUA451  ', r: 'OE-LBZ', t: 'A320', alt_baro: 6040 }],
    msg: 'No error',
    now: 1734177342000
  };
  const captured = [];

  const handler = createProxyHandler({
    cache: null,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const headers = new Headers(init?.headers);
      captured.push({ url, init, headers });
      return new Response(JSON.stringify(samplePayload), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Set-Cookie': 'secret=should-never-leak; HttpOnly'
        }
      });
    }
  });

  const origin = 'http://localhost:8080';
  const res = await handler(
    new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
      method: 'GET',
      headers: { Origin: origin }
    }),
    makeEnv({ FLYITALYADSB_API_KEY: 'test-flyitaly-key' })
  );

  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://api.flyitalyadsb.com/api/aircraft/v2/lat/48.2082/lon/16.3738/dist/5');
  assert.equal(captured[0].headers.get('x-api-key'), 'test-flyitaly-key');
  assert.equal(captured[0].init?.method, 'GET');

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), origin);
  assert.match(res.headers.get('access-control-expose-headers') || '', /Retry-After/i);
  assert.equal(res.headers.get('x-luftraum-upstream'), 'flyitalyadsb');
  assert.equal(res.headers.get('vary'), 'Origin');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('set-cookie'), null);
  assert.deepEqual(await res.json(), samplePayload);
});

test('GET /health returns proxy status with and without Origin', async () => {
  const upstreamCalls = [];
  const handler = createProxyHandler({ fetcher: makeNoCallFetcher(upstreamCalls) });

  const withOrigin = await handler(
    new Request('https://proxy.example/health', {
      method: 'GET',
      headers: { Origin: 'http://localhost:8080' }
    }),
    makeEnv()
  );
  assert.equal(withOrigin.status, 200);
  assert.equal(withOrigin.headers.get('access-control-allow-origin'), 'http://localhost:8080');
  assert.equal(withOrigin.headers.get('cache-control'), 'no-store');
  const body1 = await withOrigin.json();
  assert.equal(body1.ok, true);
  assert.equal(body1.upstream, 'https://api.adsb.lol');
  assert.equal(body1.fallback, null);

  const withFlyKey = await handler(
    new Request('https://proxy.example/health', { method: 'GET' }),
    makeEnv({ FLYITALYADSB_API_KEY: 'super-secret' })
  );
  const bodyKey = await withFlyKey.json();
  assert.equal(bodyKey.upstream, 'https://api.flyitalyadsb.com');
  assert.equal(bodyKey.fallback, 'https://api.adsb.lol');
  assert.equal(JSON.stringify(bodyKey).includes('super-secret'), false);

  const withoutOrigin = await handler(
    new Request('https://proxy.example/health', { method: 'GET' }),
    makeEnv()
  );
  assert.equal(withoutOrigin.status, 200);
  assert.equal(withoutOrigin.headers.get('access-control-allow-origin'), null);
  assert.equal(withoutOrigin.headers.get('vary'), 'Origin');
  assert.equal(upstreamCalls.length, 0);
});

test('GET without Origin reaches upstream for CLI checks without emitting ACAO', async () => {
  const captured = [];
  const handler = createProxyHandler({
    fetcher: async (input) => {
      captured.push(typeof input === 'string' ? input : input.url);
      return new Response(JSON.stringify({ ac: [] }), { status: 200 });
    }
  });

  const res = await handler(
    new Request('https://proxy.example/v2/point/48.2082/16.3738/5', { method: 'GET' }),
    makeEnv()
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.equal(res.headers.get('vary'), 'Origin');
  assert.equal(captured.length, 1);
});

test('disallowed and malformed Origins receive 403 on OPTIONS and GET without calling upstream', async () => {
  const badOrigins = [
    'https://evil.example',
    'http://localhost:8080.evil.com',
    'https://localhost.evil.com',
    'http://user@localhost:8080',
    'http://localhost:8080/subpath',
    'null',
    'file://',
    'https://localhost:8080'
  ];

  for (const badOrigin of badOrigins) {
    for (const method of ['OPTIONS', 'GET']) {
      const upstreamCalls = [];
      const handler = createProxyHandler({ fetcher: makeNoCallFetcher(upstreamCalls) });
      const res = await handler(
        new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
          method,
          headers: { Origin: badOrigin }
        }),
        makeEnv({ ALLOWED_ORIGINS: `${DEFAULT_ORIGINS},http://localhost:*` })
      );

      assert.equal(res.status, 403, `${method} ${badOrigin}: expected 403`);
      assert.equal(res.headers.get('access-control-allow-origin'), null, `${method} ${badOrigin}: must not emit ACAO`);
      assert.equal(res.headers.get('vary'), 'Origin', `${method} ${badOrigin}: Vary`);
      assert.equal(upstreamCalls.length, 0, `${method} ${badOrigin}: upstream not called`);
    }
  }

  // Missing Origin on OPTIONS must also be 403
  const upstreamCalls = [];
  const handler = createProxyHandler({ fetcher: makeNoCallFetcher(upstreamCalls) });
  const missingOriginOptions = await handler(
    new Request('https://proxy.example/v2/point/48.2082/16.3738/5', { method: 'OPTIONS' }),
    makeEnv()
  );
  assert.equal(missingOriginOptions.status, 403);
  assert.equal(missingOriginOptions.headers.get('access-control-allow-origin'), null);
  assert.equal(missingOriginOptions.headers.get('vary'), 'Origin');
  assert.equal(upstreamCalls.length, 0);
});

test('fail-closed when ALLOWED_ORIGINS is missing, empty, or wildcard *', async () => {
  for (const allowed of [undefined, '', '   ', '*', '*,http://evil.invalid']) {
    const upstreamCalls = [];
    const handler = createProxyHandler({ fetcher: makeNoCallFetcher(upstreamCalls) });
    const res = await handler(
      new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
        method: 'GET',
        headers: { Origin: 'http://localhost:8080' }
      }),
      { ALLOWED_ORIGINS: allowed }
    );

    assert.equal(res.status, 403, `ALLOWED_ORIGINS=${String(allowed)}`);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.notEqual(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(upstreamCalls.length, 0);
  }
});

test('open-proxy and SSRF protections block overrides, traversal, non-/v2 paths, and non-GET methods', async () => {
  const origin = 'http://localhost:8080';
  const upstreamCalls = [];
  const handler = createProxyHandler({ fetcher: makeNoCallFetcher(upstreamCalls) });

  // 1. Query param target overrides
  for (const param of ['url', 'target', 'host', 'upstream', 'proxy', 'dest', 'redirect', 'URL']) {
    const res = await handler(
      new Request(`https://proxy.example/v2/point/48.2/16.3/5?${param}=https://evil.com`, {
        method: 'GET',
        headers: { Origin: origin }
      }),
      makeEnv()
    );
    assert.equal(res.status, 400, `query ?${param}= should be 400`);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
  }

  // 2. Traversal / malformed / scheme-injected paths
  const badPaths = [
    '/v2/../admin',
    '/v2/%2e%2e/secret',
    '/v2//evil',
    '/v2/%ZZ',
    '/v2/point%5Cevil',
    '/v2/point@evil',
    '/v2/point%40evil',
    '/v2/point%00evil',
    '/v2/https://evil.com'
  ];
  for (const badPath of badPaths) {
    const res = await handler(
      new Request(`https://proxy.example${badPath}`, {
        method: 'GET',
        headers: { Origin: origin }
      }),
      makeEnv()
    );
    assert.ok(res.status === 400 || res.status === 404, `${badPath}: expected 400/404, got ${res.status}`);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
  }

  // 3. Non-/v2 paths -> 404
  for (const path of ['/', '/admin', '/foo', '/v2/', '/https://evil.com']) {
    const res = await handler(
      new Request(`https://proxy.example${path}`, {
        method: 'GET',
        headers: { Origin: origin }
      }),
      makeEnv()
    );
    assert.ok(res.status === 400 || res.status === 404, `${path}: expected 400/404, got ${res.status}`);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
  }

  // 4. Unsupported HTTP methods -> 405
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
    const res = await handler(
      new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
        method,
        headers: { Origin: origin }
      }),
      makeEnv()
    );
    assert.equal(res.status, 405, `${method}: expected 405`);
    assert.equal(res.headers.get('allow'), 'GET, OPTIONS');
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
  }

  assert.equal(upstreamCalls.length, 0);
});

test('default worker.fetch locks upstream to api.adsb.lol without key (or FlyItalyADSB with key) and ignores forwarding/sensitive headers', async () => {
  const origin = 'http://localhost:8080';
  const originalFetch = globalThis.fetch;
  const captured = [];

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers = new Headers(init?.headers);
    captured.push({ url, headers });
    return new Response(JSON.stringify({ ac: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  try {
    const res = await worker.fetch(
      new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
        method: 'GET',
        headers: {
          Origin: origin,
          'X-Forwarded-Host': 'evil.com',
          'X-Original-URL': '/evil',
          'X-Rewrite-URL': '/evil',
          Cookie: 'session=secret',
          Authorization: 'Bearer topsecret'
        }
      }),
      makeEnv({ UPSTREAM_ORIGIN: 'https://evil.example' })
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, 'https://api.adsb.lol/v2/point/48.2082/16.3738/5');
    assert.equal(captured[0].headers.get('x-forwarded-host'), null);
    assert.equal(captured[0].headers.get('x-original-url'), null);
    assert.equal(captured[0].headers.get('cookie'), null);
    assert.equal(captured[0].headers.get('authorization'), null);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Invalid coordinates / radius rejected with 400 before upstream call
  for (const badPoint of ['/v2/point/95/16.3/5', '/v2/point/48.2/200/5', '/v2/point/48.2/16.3/0', '/v2/point/48.2/16.3/300']) {
    const badRes = await worker.fetch(
      new Request(`https://proxy.example${badPoint}`, {
        method: 'GET',
        headers: { Origin: origin }
      }),
      makeEnv()
    );
    assert.equal(badRes.status, 400, `${badPoint}: expected 400`);
  }

  // Also ensure ?url= on default worker.fetch is blocked
  const blocked = await worker.fetch(
    new Request('https://proxy.example/?url=https://evil.com', {
      method: 'GET',
      headers: { Origin: origin }
    }),
    makeEnv()
  );
  assert.equal(blocked.status, 400);
  assert.equal(blocked.headers.get('access-control-allow-origin'), origin);
});

test('upstream fallback from FlyItalyADSB to api.adsb.lol, Retry-After forwarding, and CORS-safe edge cache', async () => {
  const origin = 'http://localhost:8080';
  const calls = [];

  // 1. Primary 429 falls back to api.adsb.lol and succeeds
  const fallbackHandler = createProxyHandler({
    cache: null,
    fetcher: async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      calls.push(url);
      if (url.startsWith('https://api.flyitalyadsb.com/')) {
        return new Response('', { status: 429, headers: { 'Retry-After': '10' } });
      }
      return new Response(JSON.stringify({ ac: [{ hex: 'abc123' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });
  const fbRes = await fallbackHandler(
    new Request('https://proxy.example/v2/point/48.2077/16.3937/6', {
      method: 'GET',
      headers: { Origin: origin }
    }),
    makeEnv({ FLYITALYADSB_API_KEY: 'test-key' })
  );
  assert.equal(fbRes.status, 200);
  assert.equal(fbRes.headers.get('x-luftraum-upstream'), 'adsb.lol');
  assert.deepEqual(calls, [
    'https://api.flyitalyadsb.com/api/aircraft/v2/lat/48.2077/lon/16.3937/dist/6',
    'https://api.adsb.lol/v2/point/48.2077/16.3937/6'
  ]);
  assert.deepEqual(await fbRes.json(), { ac: [{ hex: 'abc123' }] });

  // 2. Both fail with 429 -> forwards Retry-After (including X-Rate-Limit-Retry-After-Seconds)
  const both429Handler = createProxyHandler({
    cache: null,
    fetcher: async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('https://api.flyitalyadsb.com/')) {
        return new Response('', { status: 429 });
      }
      return new Response('', { status: 429, headers: { 'X-Rate-Limit-Retry-After-Seconds': '42' } });
    }
  });
  const res429 = await both429Handler(
    new Request('https://proxy.example/v2/point/48.2077/16.3937/6', {
      method: 'GET',
      headers: { Origin: origin }
    }),
    makeEnv({ FLYITALYADSB_API_KEY: 'test-key' })
  );
  assert.equal(res429.status, 429);
  assert.equal(res429.headers.get('retry-after'), '42');
  assert.match(res429.headers.get('access-control-expose-headers') || '', /Retry-After/i);

  // 3. Edge cache caches upstream body without CORS headers and serves HIT to another allowed origin
  const store = new Map();
  let fetchCount = 0;
  const mockCache = {
    async match(key) {
      const k = typeof key === 'string' ? key : key.url;
      const entry = store.get(k);
      return entry ? entry.clone() : undefined;
    },
    async put(key, response) {
      const k = typeof key === 'string' ? key : key.url;
      const body = await response.text();
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      store.set(k, new Response(body, { status: response.status, headers: response.headers }));
    }
  };
  const cachedHandler = createProxyHandler({
    cache: mockCache,
    fetcher: async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ ac: [{ hex: 'c0ffee' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };

  const missRes = await cachedHandler(
    new Request('https://proxy.example/v2/point/48.2077/16.3937/6', {
      method: 'GET',
      headers: { Origin: 'http://localhost:8080' }
    }),
    makeEnv(),
    ctx
  );
  assert.equal(missRes.status, 200);
  assert.equal(missRes.headers.get('x-luftraum-cache'), 'MISS');
  assert.equal(missRes.headers.get('access-control-allow-origin'), 'http://localhost:8080');
  await missRes.json();
  await Promise.all(pending);

  const hitRes = await cachedHandler(
    new Request('https://proxy.example/v2/point/48.2077/16.3937/6', {
      method: 'GET',
      headers: { Origin: 'http://127.0.0.1:8080' }
    }),
    makeEnv(),
    ctx
  );
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.headers.get('x-luftraum-cache'), 'HIT');
  assert.equal(hitRes.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8080');
  assert.equal(fetchCount, 1);
  assert.deepEqual(await hitRes.json(), { ac: [{ hex: 'c0ffee' }] });
});

test('upstream error statuses, null-body statuses, network failures (502), and timeouts (504)', async () => {
  const origin = 'http://localhost:8080';

  // 1. Upstream 503 and 404 forwarded with CORS headers (single custom origin avoids fallback)
  for (const upstreamStatus of [404, 503]) {
    const handler = createProxyHandler({
      upstreamOrigin: 'https://api.adsb.lol',
      cache: null,
      fetcher: async () => new Response(JSON.stringify({ message: 'upstream err' }), {
        status: upstreamStatus,
        headers: { 'Content-Type': 'application/json' }
      })
    });
    const res = await handler(
      new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
        method: 'GET',
        headers: { Origin: origin }
      }),
      makeEnv()
    );
    assert.equal(res.status, upstreamStatus);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  // 2. Upstream null-body status (204 / 304) handled cleanly
  for (const nullStatus of [204, 304]) {
    const handler = createProxyHandler({
      upstreamOrigin: 'https://api.adsb.lol',
      cache: null,
      fetcher: async () => new Response(null, { status: nullStatus })
    });
    const res = await handler(
      new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
        method: 'GET',
        headers: { Origin: origin }
      }),
      makeEnv()
    );
    assert.equal(res.status, nullStatus);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
  }

  // 3. Upstream network rejection -> 502
  const networkFailHandler = createProxyHandler({
    cache: null,
    fetcher: async () => {
      throw new TypeError('fetch failed');
    }
  });
  const res502 = await networkFailHandler(
    new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
      method: 'GET',
      headers: { Origin: origin }
    }),
    makeEnv()
  );
  assert.equal(res502.status, 502);
  assert.equal(res502.headers.get('access-control-allow-origin'), origin);

  // 4. Upstream timeout via AbortSignal -> 504
  const slowHandler = createProxyHandler({
    upstreamOrigin: 'https://api.adsb.lol',
    cache: null,
    fetcher: (_input, init) => new Promise((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) {
        reject(sig.reason || new DOMException('Timed out', 'TimeoutError'));
        return;
      }
      sig?.addEventListener('abort', () => {
        reject(sig.reason || new DOMException('Timed out', 'TimeoutError'));
      }, { once: true });
    })
  });
  const res504 = await slowHandler(
    new Request('https://proxy.example/v2/point/48.2082/16.3738/5', {
      method: 'GET',
      headers: { Origin: origin }
    }),
    makeEnv({ UPSTREAM_TIMEOUT_MS: '500' })
  );
  assert.equal(res504.status, 504);
  assert.equal(res504.headers.get('access-control-allow-origin'), origin);
});
