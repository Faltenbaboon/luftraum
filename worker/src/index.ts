const DEFAULT_UPSTREAM_ORIGIN = 'https://api.adsb.lol';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 8000;
const MIN_UPSTREAM_TIMEOUT_MS = 500;
const MAX_UPSTREAM_TIMEOUT_MS = 25000;
const ALLOWED_METHODS = 'GET, OPTIONS';
const ALLOWED_HEADERS = 'Content-Type, Accept';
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
const FORBIDDEN_SCHEME_RE = /https?:/i;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export interface ProxyEnv {
  ALLOWED_ORIGINS?: string;
  UPSTREAM_TIMEOUT_MS?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ProxyHandlerOptions {
  upstreamOrigin?: string;
  fetcher?: typeof fetch;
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
  }
  return headers;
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

export function createProxyHandler(
  options: ProxyHandlerOptions = {},
): (request: Request, env?: ProxyEnv, ctx?: ExecutionContextLike) => Promise<Response> {
  const normalizedUpstreamOrigin = new URL(options.upstreamOrigin ?? DEFAULT_UPSTREAM_ORIGIN).origin;
  const customFetcher = options.fetcher;

  return async function handleRequest(
    request: Request,
    env: ProxyEnv = {},
    _ctx?: ExecutionContextLike,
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

    // 4. Local health route
    if (reqUrl.pathname === '/health') {
      return jsonResponse(
        {
          ok: true,
          service: 'luftraum-adsb-proxy',
          upstream: normalizedUpstreamOrigin,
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

    const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, normalizedUpstreamOrigin);
    if (upstreamUrl.origin !== normalizedUpstreamOrigin) {
      return jsonResponse({ error: 'Invalid upstream target' }, 400, baseHeaders);
    }

    // 6. Upstream fetch & stream response
    const timeoutMs = parseTimeoutMs(env?.UPSTREAM_TIMEOUT_MS);
    const startedAt = Date.now();

    let upstreamRes: Response;
    try {
      const fetchInit: RequestInit = {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Luftraum-Flight-Tracker-Proxy/1.0',
        },
        signal: AbortSignal.timeout(timeoutMs),
      };

      upstreamRes = customFetcher
        ? await customFetcher(upstreamUrl.toString(), fetchInit)
        : await globalThis.fetch(upstreamUrl.toString(), fetchInit);
    } catch (error) {
      const timedOut = isTimeoutError(error);
      const status = timedOut ? 504 : 502;
      const errorMessage = timedOut ? 'Upstream request timed out' : 'Upstream request failed';
      console.error(
        JSON.stringify({
          message: 'upstream fetch error',
          path: reqUrl.pathname,
          status,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return jsonResponse({ error: errorMessage }, status, baseHeaders);
    }

    const responseHeaders = new Headers(baseHeaders);
    const upstreamContentType = upstreamRes.headers.get('Content-Type');
    responseHeaders.set('Content-Type', upstreamContentType || 'application/json; charset=utf-8');
    responseHeaders.set('Cache-Control', 'no-store');

    const isNullBody = NULL_BODY_STATUSES.has(upstreamRes.status);
    if (isNullBody && upstreamRes.body) {
      upstreamRes.body.cancel().catch(() => {});
    }

    console.log(
      JSON.stringify({
        message: 'proxied upstream response',
        method,
        path: reqUrl.pathname,
        upstreamStatus: upstreamRes.status,
        durationMs: Date.now() - startedAt,
      }),
    );

    return new Response(isNullBody ? null : upstreamRes.body, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  };
}

export default {
  fetch: createProxyHandler(),
};
