const DEFAULT_FLYITALY_UPSTREAM_ORIGIN = 'https://api.flyitalyadsb.com';
const DEFAULT_FALLBACK_UPSTREAM_ORIGIN = 'https://api.adsb.lol';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 8000;
const MIN_UPSTREAM_TIMEOUT_MS = 500;
const MAX_UPSTREAM_TIMEOUT_MS = 25000;
const POINT_PRIMARY_TIMEOUT_CAP_MS = 3500;
const POINT_FALLBACK_TIMEOUT_CAP_MS = 3000;
const EDGE_CACHE_TTL_SEC = 10;
const ALLOWED_METHODS = 'GET, OPTIONS';
const ALLOWED_HEADERS = 'Content-Type, Accept';
const EXPOSED_HEADERS = 'Retry-After, X-Luftraum-Upstream, X-Luftraum-Cache';
const PREFLIGHT_MAX_AGE_SEC = '86400';

const FORBIDDEN_QUERY_PARAMS = new Set([
  'url',
  'target',
  'host',
  'upstream',
  'proxy',
  'dest',
  'redirect',
]);

const ALLOWED_V2_PATH_RE = /^\/v2\/[A-Za-z0-9._/-]+$/;
const POINT_V2_PATH_RE = /^\/v2\/point\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/;
const FORBIDDEN_SCHEME_RE = /https?:/i;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export interface ProxyEnv {
  ALLOWED_ORIGINS?: string;
  UPSTREAM_TIMEOUT_MS?: string;
  FLYITALYADSB_API_KEY?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

export interface ProxyHandlerOptions {
  upstreamOrigin?: string;
  fallbackOrigin?: string;
  fetcher?: typeof fetch;
  cache?: CacheLike | null;
}

interface UpstreamCandidate {
  name: string;
  origin: string;
  url: URL;
  headers?: Record<string, string>;
}

interface ParsedAllowlist {
  exactOrigins: Set<string>;
  allowLocalhostWildcard: boolean;
  allowLoopbackIpWildcard: boolean;
}

interface ParsedOrigin {
  raw: string;
  origin: string;
  protocol: string;
  hostname: string;
}

function parseStrictOrigin(raw: string): ParsedOrigin | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed === '*' || trimmed.endsWith('/')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  if (parsed.origin !== trimmed.toLowerCase()) {
    return null;
  }

  return {
    raw: trimmed,
    origin: parsed.origin,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
  };
}

function parseAllowedOrigins(rawAllowlist?: string): ParsedAllowlist {
  const result: ParsedAllowlist = {
    exactOrigins: new Set<string>(),
    allowLocalhostWildcard: false,
    allowLoopbackIpWildcard: false,
  };

  if (!rawAllowlist) {
    return result;
  }

  for (const part of rawAllowlist.split(',')) {
    const entry = part.trim();
    if (!entry || entry === '*') {
      continue;
    }
    if (entry === 'http://localhost:*') {
      result.allowLocalhostWildcard = true;
      continue;
    }
    if (entry === 'http://127.0.0.1:*') {
      result.allowLoopbackIpWildcard = true;
      continue;
    }

    const parsed = parseStrictOrigin(entry);
    if (parsed) {
      result.exactOrigins.add(parsed.origin);
    }
  }

  return result;
}

function isOriginAllowed(parsedOrigin: ParsedOrigin, allowlist: ParsedAllowlist): boolean {
  if (allowlist.exactOrigins.has(parsedOrigin.origin)) {
    return true;
  }
  if (
    allowlist.allowLocalhostWildcard &&
    parsedOrigin.protocol === 'http:' &&
    parsedOrigin.hostname === 'localhost'
  ) {
    return true;
  }
  if (
    allowlist.allowLoopbackIpWildcard &&
    parsedOrigin.protocol === 'http:' &&
    parsedOrigin.hostname === '127.0.0.1'
  ) {
    return true;
  }
  return false;
}

function parseTimeoutMs(rawTimeout?: string): number {
  if (!rawTimeout) {
    return DEFAULT_UPSTREAM_TIMEOUT_MS;
  }
  const parsed = Number(rawTimeout);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_UPSTREAM_TIMEOUT_MS;
  }
  return Math.min(MAX_UPSTREAM_TIMEOUT_MS, Math.max(MIN_UPSTREAM_TIMEOUT_MS, Math.floor(parsed)));
}

function extractRawPath(rawUrl: string, fallbackPathname: string): string {
  const match = rawUrl.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*([^?#]*)/);
  return match ? match[1] : fallbackPathname;
}

function hasForbiddenPathSequence(pathValue: string): boolean {
  return (
    pathValue.includes('\0') ||
    pathValue.includes('\\') ||
    pathValue.includes('..') ||
    pathValue.includes('//') ||
    pathValue.includes('@') ||
    FORBIDDEN_SCHEME_RE.test(pathValue)
  );
}

function createBaseHeaders(allowedOrigin: string | null): Headers {
  const headers = new Headers();
  headers.set('Vary', 'Origin');
  if (allowedOrigin !== null) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Access-Control-Allow-Methods', ALLOWED_METHODS);
    headers.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    headers.set('Access-Control-Expose-Headers', EXPOSED_HEADERS);
  }
  return headers;
}

function getEdgeCache(explicitCache?: CacheLike | null): CacheLike | null {
  if (explicitCache !== undefined) {
    return explicitCache;
  }
  if (typeof caches === 'object' && caches !== null && 'default' in caches) {
    const candidate = (caches as { default?: CacheLike }).default;
    if (candidate && typeof candidate.match === 'function' && typeof candidate.put === 'function') {
      return candidate;
    }
  }
  return null;
}

function labelForOrigin(origin: string): string {
  if (origin === DEFAULT_FLYITALY_UPSTREAM_ORIGIN) return 'flyitalyadsb';
  if (origin === DEFAULT_FALLBACK_UPSTREAM_ORIGIN) return 'adsb.lol';
  return 'custom';
}

function parsePointCoordinates(pathname: string): { lat: string; lon: string; dist: string } | null {
  const match = pathname.match(POINT_V2_PATH_RE);
  if (!match) return null;
  const lat = Number(match[1]);
  const lon = Number(match[2]);
  const dist = Number(match[3]);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return null;
  if (!Number.isFinite(dist) || dist <= 0 || dist > 250) return null;
  return { lat: match[1], lon: match[2], dist: match[3] };
}

function extractRetryAfter(headers: Headers): string | null {
  const direct = headers.get('Retry-After')?.trim();
  if (direct) return direct;
  const alt = headers.get('X-Rate-Limit-Retry-After-Seconds')?.trim();
  if (alt && /^\d+$/.test(alt)) return alt;
  return null;
}

function shouldFallbackStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

function jsonResponse(
  payload: unknown,
  status: number,
  baseHeaders: Headers,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(baseHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === 'TimeoutError' || error.name === 'AbortError';
  }
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    return name === 'TimeoutError' || name === 'AbortError';
  }
  return false;
}

function buildUpstreamCandidates(
  reqUrl: URL,
  hasCustomPrimary: boolean,
  primaryOrigin: string,
  fallbackOrigin: string | null,
  flyItalyApiKey: string,
): { candidates: UpstreamCandidate[]; isPointRoute: boolean } | { error: string; status: number } {
  const isPointPrefix = reqUrl.pathname.startsWith('/v2/point/');
  if (isPointPrefix) {
    const coords = parsePointCoordinates(reqUrl.pathname);
    if (!coords) {
      return { error: 'Invalid point coordinates or radius', status: 400 };
    }

    if (hasCustomPrimary) {
      const customUrl = new URL(reqUrl.pathname + reqUrl.search, primaryOrigin);
      if (customUrl.origin !== primaryOrigin) {
        return { error: 'Invalid upstream target', status: 400 };
      }
      const candidates: UpstreamCandidate[] = [
        { name: labelForOrigin(primaryOrigin), origin: primaryOrigin, url: customUrl },
      ];
      if (fallbackOrigin && fallbackOrigin !== primaryOrigin) {
        const fbUrl = new URL(reqUrl.pathname + reqUrl.search, fallbackOrigin);
        if (fbUrl.origin === fallbackOrigin) {
          candidates.push({
            name: labelForOrigin(fallbackOrigin),
            origin: fallbackOrigin,
            url: fbUrl,
          });
        }
      }
      return { candidates, isPointRoute: true };
    }

    const candidates: UpstreamCandidate[] = [];
    if (flyItalyApiKey) {
      const flyPath = `/api/aircraft/v2/lat/${coords.lat}/lon/${coords.lon}/dist/${coords.dist}`;
      const flyUrl = new URL(flyPath, DEFAULT_FLYITALY_UPSTREAM_ORIGIN);
      if (flyUrl.origin === DEFAULT_FLYITALY_UPSTREAM_ORIGIN) {
        candidates.push({
          name: 'flyitalyadsb',
          origin: DEFAULT_FLYITALY_UPSTREAM_ORIGIN,
          url: flyUrl,
          headers: { 'X-Api-Key': flyItalyApiKey },
        });
      }
    }

    const adsbLolUrl = new URL(reqUrl.pathname + reqUrl.search, DEFAULT_FALLBACK_UPSTREAM_ORIGIN);
    if (adsbLolUrl.origin === DEFAULT_FALLBACK_UPSTREAM_ORIGIN) {
      candidates.push({
        name: 'adsb.lol',
        origin: DEFAULT_FALLBACK_UPSTREAM_ORIGIN,
        url: adsbLolUrl,
      });
    }

    if (candidates.length === 0) {
      return { error: 'Invalid upstream target', status: 400 };
    }
    return { candidates, isPointRoute: true };
  }

  // Non-point /v2/* endpoints route to custom origin or adsb.lol directly
  const nonPointOrigin = hasCustomPrimary ? primaryOrigin : (fallbackOrigin ?? DEFAULT_FALLBACK_UPSTREAM_ORIGIN);
  const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, nonPointOrigin);
  if (upstreamUrl.origin !== nonPointOrigin) {
    return { error: 'Invalid upstream target', status: 400 };
  }
  return {
    candidates: [{ name: labelForOrigin(nonPointOrigin), origin: nonPointOrigin, url: upstreamUrl }],
    isPointRoute: false,
  };
}

export function createProxyHandler(
  options: ProxyHandlerOptions = {},
): (request: Request, env?: ProxyEnv, ctx?: ExecutionContextLike) => Promise<Response> {
  const hasCustomPrimary = options.upstreamOrigin !== undefined;
  const primaryOrigin = new URL(options.upstreamOrigin ?? DEFAULT_FALLBACK_UPSTREAM_ORIGIN).origin;
  const fallbackOrigin =
    options.fallbackOrigin !== undefined
      ? new URL(options.fallbackOrigin).origin
      : (hasCustomPrimary ? null : DEFAULT_FALLBACK_UPSTREAM_ORIGIN);
  const customFetcher = options.fetcher;
  const useCacheDefault = options.cache !== undefined ? options.cache !== null : !hasCustomPrimary;

  return async function handleRequest(
    request: Request,
    env: ProxyEnv = {},
    ctx?: ExecutionContextLike,
  ): Promise<Response> {
    const method = request.method.toUpperCase();
    const allowlist = parseAllowedOrigins(env?.ALLOWED_ORIGINS);
    const originHeader = request.headers.get('Origin');

    // 1. Origin validation (must run before method/path/upstream checks)
    let allowedOrigin: string | null = null;
    if (originHeader !== null) {
      const parsedOrigin = parseStrictOrigin(originHeader);
      if (!parsedOrigin || !isOriginAllowed(parsedOrigin, allowlist)) {
        const forbiddenHeaders = createBaseHeaders(null);
        console.log(
          JSON.stringify({
            message: 'origin rejected',
            method,
            originPresent: true,
            status: 403,
          }),
        );
        return jsonResponse({ error: 'Origin not allowed' }, 403, forbiddenHeaders);
      }
      allowedOrigin = parsedOrigin.raw;
    } else if (method === 'OPTIONS') {
      const forbiddenHeaders = createBaseHeaders(null);
      console.log(
        JSON.stringify({
          message: 'preflight missing origin',
          method,
          originPresent: false,
          status: 403,
        }),
      );
      return jsonResponse({ error: 'Missing Origin header' }, 403, forbiddenHeaders);
    }

    const baseHeaders = createBaseHeaders(allowedOrigin);

    // 2. Method check
    if (method !== 'GET' && method !== 'OPTIONS') {
      return jsonResponse({ error: 'Method not allowed' }, 405, baseHeaders, {
        Allow: ALLOWED_METHODS,
      });
    }

    // 3. OPTIONS preflight
    if (method === 'OPTIONS') {
      const preflightHeaders = new Headers(baseHeaders);
      preflightHeaders.set('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SEC);
      return new Response(null, { status: 204, headers: preflightHeaders });
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(request.url);
    } catch {
      return jsonResponse({ error: 'Malformed request URL' }, 400, baseHeaders);
    }

    const flyItalyApiKey = typeof env?.FLYITALYADSB_API_KEY === 'string'
      ? env.FLYITALYADSB_API_KEY.trim()
      : '';

    // 4. Local health route
    if (reqUrl.pathname === '/health') {
      const activePrimary = hasCustomPrimary
        ? primaryOrigin
        : (flyItalyApiKey ? DEFAULT_FLYITALY_UPSTREAM_ORIGIN : DEFAULT_FALLBACK_UPSTREAM_ORIGIN);
      const activeFallback = hasCustomPrimary
        ? fallbackOrigin
        : (flyItalyApiKey ? DEFAULT_FALLBACK_UPSTREAM_ORIGIN : null);
      return jsonResponse(
        {
          ok: true,
          service: 'luftraum-adsb-proxy',
          upstream: activePrimary,
          fallback: activeFallback,
        },
        200,
        baseHeaders,
      );
    }

    // 5. Query & path validation (anti-open-proxy / SSRF)
    for (const key of reqUrl.searchParams.keys()) {
      if (FORBIDDEN_QUERY_PARAMS.has(key.toLowerCase())) {
        return jsonResponse({ error: 'Upstream target override is not permitted' }, 400, baseHeaders);
      }
    }

    const rawPath = extractRawPath(request.url, reqUrl.pathname);
    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(reqUrl.pathname);
    } catch {
      return jsonResponse({ error: 'Malformed request path' }, 400, baseHeaders);
    }

    if (
      hasForbiddenPathSequence(rawPath) ||
      hasForbiddenPathSequence(reqUrl.pathname) ||
      hasForbiddenPathSequence(decodedPathname)
    ) {
      return jsonResponse({ error: 'Invalid request path' }, 400, baseHeaders);
    }

    if (
      reqUrl.pathname.endsWith('/') ||
      decodedPathname.endsWith('/') ||
      !ALLOWED_V2_PATH_RE.test(reqUrl.pathname) ||
      !ALLOWED_V2_PATH_RE.test(decodedPathname)
    ) {
      return jsonResponse(
        { error: 'Not found; only /v2/* endpoints are proxied' },
        404,
        baseHeaders,
      );
    }

    const routePlan = buildUpstreamCandidates(
      reqUrl,
      hasCustomPrimary,
      primaryOrigin,
      fallbackOrigin,
      flyItalyApiKey,
    );
    if ('error' in routePlan) {
      return jsonResponse({ error: routePlan.error }, routePlan.status, baseHeaders);
    }

    const { candidates, isPointRoute } = routePlan;
    const edgeCache = isPointRoute && useCacheDefault ? getEdgeCache(options.cache) : null;
    const cacheKeyUrl = new URL(reqUrl.pathname, reqUrl.origin);
    const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

    if (edgeCache) {
      try {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          const hitHeaders = new Headers(baseHeaders);
          hitHeaders.set('Content-Type', cached.headers.get('Content-Type') || 'application/json; charset=utf-8');
          hitHeaders.set('Cache-Control', 'no-store');
          hitHeaders.set('X-Luftraum-Upstream', cached.headers.get('X-Luftraum-Upstream') || 'cache');
          hitHeaders.set('X-Luftraum-Cache', 'HIT');
          console.log(
            JSON.stringify({
              message: 'served cached point response',
              method,
              path: reqUrl.pathname,
              upstream: hitHeaders.get('X-Luftraum-Upstream'),
              cacheStatus: 'HIT',
            }),
          );
          return new Response(cached.body, { status: cached.status, headers: hitHeaders });
        }
      } catch (cacheErr) {
        console.error(
          JSON.stringify({
            message: 'edge cache match error',
            path: reqUrl.pathname,
            error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
          }),
        );
      }
    }

    // 6. Upstream fetch (with fallback on 403/429/5xx/network error/timeout) & stream response
    const timeoutMs = parseTimeoutMs(env?.UPSTREAM_TIMEOUT_MS);
    const startedAt = Date.now();
    const hasFallback = candidates.length > 1;
    let selectedCandidate: UpstreamCandidate = candidates[0];
    let upstreamRes: Response | null = null;
    let fallbackUsed = false;
    let lastError: unknown = null;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const isLast = i === candidates.length - 1;
      const attemptTimeoutMs =
        hasFallback && isPointRoute
          ? Math.min(timeoutMs, i === 0 ? POINT_PRIMARY_TIMEOUT_CAP_MS : POINT_FALLBACK_TIMEOUT_CAP_MS)
          : timeoutMs;

      if (i > 0) {
        fallbackUsed = true;
      }

      try {
        const fetchInit: RequestInit = {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': 'Luftraum-Flight-Tracker-Proxy/1.2',
            ...(candidate.headers ?? {}),
          },
          signal: AbortSignal.timeout(attemptTimeoutMs),
        };

        const res = customFetcher
          ? await customFetcher(candidate.url.toString(), fetchInit)
          : await globalThis.fetch(candidate.url.toString(), fetchInit);

        if (!isLast && shouldFallbackStatus(res.status)) {
          console.log(
            JSON.stringify({
              message: 'upstream triggered fallback',
              method,
              path: reqUrl.pathname,
              upstream: candidate.name,
              upstreamStatus: res.status,
              durationMs: Date.now() - startedAt,
            }),
          );
          if (res.body) {
            await res.body.cancel().catch(() => {});
          }
          continue;
        }

        selectedCandidate = candidate;
        upstreamRes = res;
        break;
      } catch (error) {
        lastError = error;
        console.error(
          JSON.stringify({
            message: 'upstream fetch error',
            path: reqUrl.pathname,
            upstream: candidate.name,
            willFallback: !isLast,
            durationMs: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }

    if (!upstreamRes) {
      const timedOut = isTimeoutError(lastError);
      const status = timedOut ? 504 : 502;
      const errorMessage = timedOut ? 'Upstream request timed out' : 'Upstream request failed';
      return jsonResponse({ error: errorMessage }, status, baseHeaders, {
        'X-Luftraum-Cache': edgeCache ? 'MISS' : 'BYPASS',
      });
    }

    const responseHeaders = new Headers(baseHeaders);
    const upstreamContentType = upstreamRes.headers.get('Content-Type') || 'application/json; charset=utf-8';
    responseHeaders.set('Content-Type', upstreamContentType);
    responseHeaders.set('Cache-Control', 'no-store');
    responseHeaders.set('X-Luftraum-Upstream', selectedCandidate.name);
    responseHeaders.set('X-Luftraum-Cache', edgeCache ? 'MISS' : 'BYPASS');

    const retryAfter = extractRetryAfter(upstreamRes.headers);
    if (retryAfter !== null) {
      responseHeaders.set('Retry-After', retryAfter);
    }

    const isNullBody = NULL_BODY_STATUSES.has(upstreamRes.status);
    if (isNullBody && upstreamRes.body) {
      const cancelPromise = upstreamRes.body.cancel().catch(() => {});
      if (ctx) {
        ctx.waitUntil(cancelPromise);
      } else {
        await cancelPromise;
      }
    }

    console.log(
      JSON.stringify({
        message: 'proxied upstream response',
        method,
        path: reqUrl.pathname,
        upstream: selectedCandidate.name,
        fallbackUsed,
        upstreamStatus: upstreamRes.status,
        cacheStatus: edgeCache ? 'MISS' : 'BYPASS',
        durationMs: Date.now() - startedAt,
      }),
    );

    if (edgeCache && ctx && upstreamRes.status === 200 && upstreamRes.body) {
      const [clientBody, cacheBody] = upstreamRes.body.tee();
      const cacheHeaders = new Headers();
      cacheHeaders.set('Content-Type', upstreamContentType);
      cacheHeaders.set('Cache-Control', `public, max-age=${EDGE_CACHE_TTL_SEC}`);
      cacheHeaders.set('X-Luftraum-Upstream', selectedCandidate.name);
      const cacheWrite = edgeCache
        .put(cacheKey, new Response(cacheBody, { status: 200, headers: cacheHeaders }))
        .catch(() => {});
      ctx.waitUntil(cacheWrite);
      return new Response(clientBody, {
        status: 200,
        headers: responseHeaders,
      });
    }

    return new Response(isNullBody ? null : upstreamRes.body, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  };
}

export default {
  fetch: createProxyHandler(),
};
