
import { connect } from 'cloudflare:sockets';

/**
 * UTIC CCTV Proxy v3.16 (KBS cctvPopup credential auto-renew)
 *
 * KV 우선 조회 + 확장자 없는 HLS URL 지원
 *
 * GET /stream?cctvId=12344
 * GET /stream?cctvId=12344&mode=proxy
 * GET /hls?u=<URL>&s=<HMAC>
 * GET /special-cctv/64.m3u8  (allowlisted public CCTV over TCP :1935)
 * GET /special-cctv/68.m3u8  (allowlisted public CCTV over TCP :1935)
 * GET /kbs/{id}.m3u8          (discover fresh cctvRequest URL from KBS popup HTML, then refresh HLS token)
 * Legacy ?api= is accepted but the KBS popup's current #url value is preferred.
 * GET /kbs/direct.m3u8?u=<current KBS HLS URL> (proxy current token URL)
 * GET /tcp-hls?u=<original HTTP :1935 HLS URL> (generic fixed-host TCP HLS proxy)
 * GET /busan-safecity.m3u8?u=<safecity.busan.go.kr playlist URL>
 * GET /khoa-seafog.m3u8?u=<www.khoa.go.kr SEAFOG playlist URL>
 * GET /kbs-weather.m3u8?u=<kbscctv.loomex.net:12903 playlist URL>
 * GET|POST /?url=<길찾기 API 주소>  (출퇴근 페이지용 중계: 네이버 등 브라우저 직접 호출이 막힌 API)
 * GET /debug?cctvId=...&t=<DEBUG_TOKEN>
 * GET /health
 *
 * Secrets:
 *   UTIC_OPEN_DATA_KEY
 *   HLS_SECRET
 *   DEBUG_TOKEN
 *
 * Variables:
 *   ALLOW_ORIGIN
 *   STRICT_ORIGIN   ('1'이면 ALLOW_ORIGIN에 없는 Origin/Referer 요청을 거부. 기본 꺼짐)
 *   STREAM_MAP
 *   BUSAN_ID_PREFIXES
 *   UPSTREAM_REFERER
 *
 * KV binding:
 *   STREAMS = UTIC_CCTV_STREAMS
 *
 * v3.17 변경점
 *   - KBS HLS 토큰(4분)을 KV 대신 isolate 메모리에 캐시: 무료 플랜 KV 쓰기 한도(1,000회/일) 소진 방지
 *   - /stream 성공·실패 캐시에 메모리 캐시 추가: caches.default는 *.workers.dev에서 동작하지 않음
 *   - HMAC CryptoKey 재사용: playlist 한 줄마다 importKey 하던 비용 제거
 *   - 확장자 없는 비-playlist 응답을 두 번 받아오던 문제 수정(앞부분만 읽고 그대로 이어서 스트리밍)
 *   - TCP chunked 디코딩에서 slice 복사 대신 subarray 사용
 *   - 서명/디버그 토큰 비교를 상수 시간 비교로 변경
 *   - 선택적 Origin/Referer 제한(STRICT_ORIGIN)
 */

const VERSION = '3.72';
const UTIC_BASE = 'https://www.utic.go.kr';
const UA = 'Mozilla/5.0';

const BUSAN_STREAM_HOST = 'its-stream6.busan.go.kr:8443';
const BUSAN_STREAM_PREFIX = '2022';

// 명시적으로 등록된 CCTV만 프록시한다. 임의 IP/경로 입력은 허용하지 않는다.
const SPECIAL_CCTV_STREAMS = Object.freeze({
  '64': 'chunklist_w646528960.m3u8',
  '68': 'chunklist_w938283465.m3u8',
});

// KBS cctvPopup에서 매번 최신 #url 값을 추출한다.
// 발급된 cctvRequest 키의 관찰된 약 24시간 유효기간보다 일찍 갱신하도록
// 카메라별 인증 주소와 세션 쿠키를 KV에 20시간만 보관한다.
const KBS_API_STATE_TTL_SECONDS = 20 * 60 * 60;
const KBS_POPUP_REFERER = 'https://d.kbs.co.kr/special/cctv';

const KBS_ALLOWED_HLS_HOSTS = new Set([
  'kbscctv-cache.loomex.net',
  'kakaocctv-cache.loomex.net',
]);

// Generic KBS request URLs are accepted dynamically. The URL must be supplied
// by the user from that camera's cctvRequest request; its opaque path token is
// not derivable from the daily HLS playlist URL alone.
function validateKbsApiUrl(raw, cctvId) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'kbsapi.loomex.net') return false;
    if (u.username || u.password || u.search || u.hash) return false;
    const prefix = `/v1/api/cctvRequest/${String(cctvId)}/`;
    if (!u.pathname.startsWith(prefix)) return false;
    const opaque = u.pathname.slice(prefix.length);
    return opaque.length >= 20 && opaque.length <= 512 && /^[A-Za-z0-9+!/_=-]+$/.test(opaque);
  } catch (_) {
    return false;
  }
}

function validateKbsPlaylistUrl(raw, cctvId = '') {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !KBS_ALLOWED_HLS_HOSTS.has(u.hostname.toLowerCase())) return false;
    const m = u.pathname.match(/^\/lowStream\/_definst_\/(\d+)_low\.stream\/playlist\.m3u8$/i);
    if (!m || (cctvId && m[1] !== String(cctvId))) return false;
    return u.searchParams.has('wowzatokenhash') &&
      u.searchParams.has('wowzatokenstarttime') &&
      u.searchParams.has('wowzatokenendtime');
  } catch (_) {
    return false;
  }
}

// /tcp-hls 가 받는 영상 서버: 옹진군 재난 CCTV(…193·…194), 서울 교통 CCTV(UTIC 공식 페이지가 알려 주는 두 곳)
const TCP_HLS_HOSTS = new Set(['218.148.169.193', '218.148.169.194', '210.179.218.52', '211.236.72.94']);
const TCP_HLS_CITY = {
  '114.53.252.3': /^\/live\/mp4:CCTV\d{1,3}\.stream\/(?:playlist|chunklist_[A-Za-z0-9_-]+)\.m3u8$/i,   // 양산
  '211.34.248.240': /^\/live\/T\d{1,4}\.stream(?:_\d{3,4}p)?\/(?:playlist|chunklist_[A-Za-z0-9_-]+)\.m3u8$/i, // 원주
  '59.27.229.206': /^\/live\/CCTV_\d{1,4}\.stream\/(?:playlist|chunklist_[A-Za-z0-9_-]+)\.m3u8$/i,       // 아산
  '61.85.173.230': /^\/hls-server\/ITS-\d{1,5}\.stream\/(?:playlist|chunklist_[A-Za-z0-9_-]+)\.m3u8$/i,  // 익산
  '211.236.64.77': /^\/\d{1,4}\/(?:playlist|\d{3,4}p)\.m3u8$/i,        // 청주
  '59.8.86.94': /^\/media\/api\/v1\/hls\/vurix\/\d{1,8}\/\d{1,8}\/0\/0$/,        // 영실매표소(8080 포트)
  '211.34.147.236': /^\/live\/\d{1,4}s?\.stream\/(?:playlist|chunklist_[A-Za-z0-9_-]+)\.m3u8$/i,        // 수원(2935 포트)
};
const TCP_HLS_PORT = { '211.34.147.236': '2935', '59.8.86.94': '8080' };   // 나머지는 모두 1935
const tcpHlsPort = host => TCP_HLS_PORT[host] || '1935';
function validateGenericTcpHlsUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' &&
      u.port === tcpHlsPort(u.hostname) &&
      // 시 교통정보센터마다 영상 이름 형식이 다르다(사용자가 각 시 공식 페이지에서 찾은 주소)
      (TCP_HLS_CITY[u.hostname] ? TCP_HLS_CITY[u.hostname].test(u.pathname) :
      TCP_HLS_HOSTS.has(u.hostname) &&
      /^\/live\/\d+\.stream\/(?:playlist|chunklist_[A-Za-z0-9_-]+)\.m3u8$/i.test(u.pathname));
  } catch (_) {
    return false;
  }
}

const POS_TTL_S = 240;
const NEG_TTL_S = 45;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{2,30}$/;

/* ───────────────────────── 공통 ───────────────────────── */

function makeCors(request, env) {
  const allow = (env.ALLOW_ORIGIN || '*')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const reqOrigin = request.headers.get('Origin') || '';
  let origin = '*';

  if (!allow.includes('*')) {
    origin = allow.includes(reqOrigin) ? reqOrigin : allow[0];
  }

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Server-Timing, X-KBS-Steps',
    'Timing-Allow-Origin': '*',   // 브라우저 개발자 도구·Performance API에서 단계별 시간(Server-Timing)을 볼 수 있게
    'Vary': 'Origin',
  };
}

// STRICT_ORIGIN=1 일 때만 동작한다.
// 브라우저가 보내는 Origin 또는 Referer가 ALLOW_ORIGIN 목록에 있어야 통과한다.
// (CORS는 브라우저에서만 막히므로, 다른 사이트나 스크립트가 Worker를
//  무료 요청 한도를 쓰는 공용 프록시로 쓰는 것을 줄이기 위한 장치)
function isRequestOriginAllowed(request, env) {
  if (String(env.STRICT_ORIGIN || '') !== '1') return true;

  const allow = (env.ALLOW_ORIGIN || '')
    .split(',')
    .map(s => s.trim())
    .filter(s => s && s !== '*');
  if (!allow.length) return true;

  const origin = request.headers.get('Origin');
  if (origin) return allow.includes(origin);

  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      return allow.includes(new URL(referer).origin);
    } catch {
      return false;
    }
  }
  return false;
}

function json(data, status = 200, cors = {}, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extra,
    },
  });
}

function firstValue(obj, keys, fallback = '') {
  for (const key of keys) {
    const value = obj?.[key];

    if (
      value !== undefined &&
      value !== null &&
      String(value).trim() !== ''
    ) {
      return String(value).trim();
    }
  }

  return fallback;
}

function normalizeHtml(text) {
  return String(text || '')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003a/gi, ':')
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#47;/g, '/')
    .replace(/&quot;/gi, '"')
    .replace(/\\x3a/gi, ':')
    .replace(/\\x2f/gi, '/');
}

function sanitizeText(text, secrets = []) {
  let result = String(text || '');

  for (const secret of secrets) {
    if (secret && secret.length >= 3) {
      result = result.split(secret).join('[REDACTED]');
    }
  }

  result = result
    .replace(
      /((?:key|passwd|password|token|secret|authorization)\s*[=:]\s*)[^&\s"'<>]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /((?:cctvpasswd|apiKey|access_token)=)[^&\s"'<>]+/gi,
      '$1[REDACTED]'
    );

  return result.slice(0, 3000);
}

function maskUserInfo(s) {
  return String(s || '').replace(/(\w+:\/\/)[^\/@\s]+@/g, '$1***@');
}

// HMAC 키는 isolate가 살아 있는 동안 재사용한다.
// playlist를 다시 쓸 때 줄마다 importKey를 호출하던 CPU 비용을 없앤다.
let hmacKeyCache = { secret: null, key: null };

async function getHmacKey(secret) {
  if (hmacKeyCache.key && hmacKeyCache.secret === secret) return hmacKeyCache.key;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  hmacKeyCache = { secret, key };
  return key;
}

// 길이가 같으면 끝까지 비교해 응답 시간으로 값을 추측하기 어렵게 한다.
function safeEqual(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ───────────── isolate 메모리 캐시 ─────────────
 * caches.default(Cache API)는 *.workers.dev 주소에서는 아무 효과가 없고,
 * KV는 무료 플랜에서 쓰기가 하루 1,000회로 제한된다.
 * 짧은 TTL 값은 같은 isolate 안에서 재사용되는 메모리 캐시에 둔다.
 * (isolate가 재시작되면 비지만, 그때는 원본에서 다시 받으면 된다.)
 */
const memCache = new Map();
const MEM_CACHE_MAX = 500;

function memGet(key) {
  const row = memCache.get(key);
  if (!row) return null;
  if (row.exp <= Date.now()) {
    memCache.delete(key);
    return null;
  }
  return row.value;
}

function memSet(key, value, ttlSeconds) {
  if (memCache.size >= MEM_CACHE_MAX) {
    // 가장 오래 넣은 항목부터 정리한다(Map은 삽입 순서를 유지).
    const oldest = memCache.keys().next().value;
    memCache.delete(oldest);
  }
  memCache.set(key, { value, exp: Date.now() + ttlSeconds * 1000 });
}

function memDelete(key) {
  memCache.delete(key);
}

async function hmacHex(secret, msg) {
  const key = await getHmacKey(secret);

  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(msg)
  );

  return [...new Uint8Array(sig)]
    .slice(0, 16)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function proxied(origin, env, abs) {
  return `${origin}/hls?u=${encodeURIComponent(abs)}&s=${await hmacHex(env.HLS_SECRET, abs)}`;
}

/* ───────────────────────── URL 안전성 검사 ───────────────────────── */

function isSafeUpstream(str) {
  let u;

  try {
    u = new URL(str);
  } catch {
    return false;
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;

  const h = u.hostname.toLowerCase();

  if (
    h === 'localhost' ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  ) {
    return false;
  }

  if (h.includes(':')) return false;

  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);

  if (m) {
    const a = +m[1];
    const b = +m[2];

    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
  }

  const port = u.port
    ? +u.port
    : (u.protocol === 'https:' ? 443 : 80);

  if ([22, 23, 25, 3306, 5432, 6379, 27017].includes(port)) {
    return false;
  }

  return true;
}

// 숫자 주소(IPv4)의 1935 포트는 Workers fetch()로 열 수 없어(403) TCP로 직접 요청한다.
// 여기 오는 주소는 UTIC 공식 페이지에서 찾았거나 워커가 서명한 것뿐이고, 사설망 주소는 isSafeUpstream이 막는다.
function isSpecialTcpUpstream(target) {
  try {
    const u = new URL(target);
    return u.protocol === 'http:' &&
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(u.hostname) &&
      u.port === tcpHlsPort(u.hostname) &&
      isSafeUpstream(target);
  } catch {
    return false;
  }
}

function concatBytes(a, b) {
  if (!a || !a.length) return b || new Uint8Array(0);
  if (!b || !b.length) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function findBytes(haystack, needle) {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

async function readTcpHttpHead(reader, socket) {
  const separator = new Uint8Array([13, 10, 13, 10]);
  let buffer = new Uint8Array(0);
  while (buffer.length <= 65536) {
    const index = findBytes(buffer, separator);
    if (index >= 0) {
      const head = new TextDecoder().decode(buffer.slice(0, index));
      return { head, body: buffer.subarray(index + separator.length) };
    }
    const part = await reader.read();
    if (part.done) throw new Error('tcp_upstream_closed_before_http_headers');
    buffer = concatBytes(buffer, part.value);
  }
  throw new Error('tcp_http_headers_too_large');
}

async function* decodeChunkedBody(reader, initial) {
  let buffer = initial || new Uint8Array(0);
  const crlf = new Uint8Array([13, 10]);

  async function ensure(size) {
    while (buffer.length < size) {
      const part = await reader.read();
      if (part.done) return false;
      buffer = concatBytes(buffer, part.value);
    }
    return true;
  }

  async function readLine() {
    while (true) {
      const index = findBytes(buffer, crlf);
      if (index >= 0) {
        const line = new TextDecoder().decode(buffer.subarray(0, index));
        buffer = buffer.subarray(index + 2);
        return line;
      }
      if (buffer.length > 8192) throw new Error('tcp_chunk_line_too_large');
      if (!await ensure(buffer.length + 1)) return null;
    }
  }

  while (true) {
    const line = await readLine();
    if (line === null) throw new Error('tcp_chunk_size_missing');
    const sizeText = line.split(';', 1)[0].trim();
    if (!/^[0-9a-f]+$/i.test(sizeText)) throw new Error('tcp_chunk_size_invalid');
    const size = parseInt(sizeText, 16);
    if (size === 0) {
      // Trailing headers are ignored.
      while (true) {
        const trailer = await readLine();
        if (trailer === null || trailer === '') break;
      }
      return;
    }
    if (size > 16 * 1024 * 1024) throw new Error('tcp_chunk_too_large');
    // 영상 조각 하나가 통째로 한 덩어리(수 MB)로 오는 서버가 있어, 덩어리가 끝나기를 기다리지 않고 받은 만큼 바로 넘긴다.
    let left = size;
    while (left > 0) {
      if (!buffer.length && !await ensure(1)) throw new Error('tcp_chunk_truncated');
      const data = buffer.subarray(0, Math.min(left, buffer.length));
      buffer = buffer.subarray(data.length);
      left -= data.length;
      yield data;
    }
    if (!await ensure(2)) throw new Error('tcp_chunk_truncated');
    buffer = buffer.subarray(2);
  }
}

// length: Content-Length(모르면 null). 서버가 응답 뒤에도 연결을 9초쯤 열어 두므로
// 연결이 끊기기를 기다리지 않고 그 크기만큼 받으면 바로 끝낸다.
function makeTcpBodyStream(reader, initial, socket, chunked, length = null) {
  if (chunked) {
    const iterator = decodeChunkedBody(reader, initial);
    return new ReadableStream({
      async pull(controller) {
        try {
          const part = await iterator.next();
          if (part.done) {
            controller.close();
            try { await socket.close(); } catch {}
          } else {
            controller.enqueue(part.value);
          }
        } catch (error) {
          controller.error(error);
          try { await socket.close(); } catch {}
        }
      },
      async cancel() {
        try { await reader.cancel(); } catch {}
        try { await socket.close(); } catch {}
      },
    });
  }

  let first = initial || new Uint8Array(0);
  let left = length === null ? Infinity : length;
  const finish = (controller) => {
    controller.close();
    Promise.resolve().then(() => socket.close()).catch(() => {});
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        if (left <= 0) { finish(controller); return; }
        let data;
        if (first.length) {
          data = first;
          first = new Uint8Array(0);
        } else {
          const part = await reader.read();
          if (part.done) {
            if (left !== Infinity) throw new Error('tcp_body_truncated');
            finish(controller);
            return;
          }
          data = part.value;
        }
        if (data.length > left) data = data.subarray(0, left);
        left -= data.length;
        if (data.length) controller.enqueue(data);
        if (left <= 0) finish(controller);
      } catch (error) {
        controller.error(error);
        try { await socket.close(); } catch {}
      }
    },
    async cancel() {
      try { await reader.cancel(); } catch {}
      try { await socket.close(); } catch {}
    },
  });
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Workers fetch()는 일부 비표준 포트를 직접 요청할 수 없으므로,
// 지정 CCTV에 한해 TCP socket으로 HTTP 요청을 보내 Response로 변환한다.
async function fetchSpecialTcpHttp(target, init = {}) {
  if (!isSpecialTcpUpstream(target)) throw new Error('blocked_tcp_upstream');
  const u = new URL(target);
  const method = String(init.method || 'GET').toUpperCase();
  const lines = [
    `${method} ${u.pathname}${u.search} HTTP/1.0`,
    `Host: ${u.host}`,
    `User-Agent: Mozilla/5.0`,
    `Accept: */*`,
    `Accept-Encoding: identity`,
    `Connection: close`,
  ];
  const inputHeaders = new Headers(init.headers || {});
  for (const name of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
    const value = inputHeaders.get(name);
    if (value) lines.push(`${name}: ${value}`);
  }

  const socket = connect(
    { hostname: u.hostname, port: Number(u.port) || 1935 },
    { secureTransport: 'off', allowHalfOpen: true }
  );

  try {
    await withTimeout(socket.opened, 12000, 'tcp_connect_timeout');
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(lines.join('\r\n') + '\r\n\r\n'));
    writer.releaseLock();

    const reader = socket.readable.getReader();
    const parsed = await withTimeout(
      readTcpHttpHead(reader, socket),
      15000,
      'tcp_http_header_timeout'
    );
    const rows = parsed.head.split('\r\n');
    const statusMatch = rows.shift()?.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/i);
    if (!statusMatch) throw new Error('tcp_http_status_invalid');
    const status = Number(statusMatch[1]);
    const headers = new Headers();
    for (const row of rows) {
      const index = row.indexOf(':');
      if (index <= 0) continue;
      const name = row.slice(0, index).trim().toLowerCase();
      const value = row.slice(index + 1).trim();
      if ([
        'content-type', 'content-length', 'content-range', 'accept-ranges',
        'cache-control', 'expires', 'last-modified', 'etag', 'location'
      ].includes(name)) headers.set(name, value);
    }

    const chunked = /(?:^|,)\s*chunked\s*(?:,|$)/i.test(
      rows.filter(x => /^transfer-encoding:/i.test(x)).map(x => x.split(':').slice(1).join(':')).join(',')
    );
    const noBody = method === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);
    if (noBody) {
      try { await socket.close(); } catch {}
      return new Response(null, { status, headers });
    }

    const body = makeTcpBodyStream(
      reader, parsed.body, socket, chunked,
      /^\d+$/.test(headers.get('content-length') || '') ? Number(headers.get('content-length')) : null
    );
    return new Response(body, { status, headers });
  } catch (error) {
    try { await socket.close(); } catch {}
    throw new Error(`tcp_cctv_1935: ${error?.message || error}`);
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/* ───────────────────────── 안전한 영상 서버 요청 ───────────────────────── */

async function safeFetch(target, init, env, timeoutMs = 15000, hops = 0) {
  if (!isSafeUpstream(target)) {
    throw new Error('blocked_upstream');
  }

  const headers = new Headers((init && init.headers) || {});

  if (env.UPSTREAM_REFERER) {
    headers.set('Referer', env.UPSTREAM_REFERER);
  }

  // These origins are proxied only through their dedicated, path-validated
  // endpoints. Server-side fetch bypasses browser CORS; fixed Referer/Origin
  // also preserves the source site's expected request context.
  const upstreamHost = new URL(target).hostname.toLowerCase();
  const busanLive = upstreamHost === 'safecity.busan.go.kr' && new URL(target).port === '30443';
  if (busanLive) {
    headers.set('Referer', 'https://safecity.busan.go.kr/');
    headers.set('Origin', 'https://safecity.busan.go.kr');
    if (!headers.get('Cookie')) {
      try {
        const cookie = await getBusanHlsCookie(env, false);
        if (cookie) headers.set('Cookie', cookie);
      } catch (_) {}
    }
  } else if (upstreamHost === 'safecity.busan.go.kr') {
    headers.set('Referer', 'https://safecity.busan.go.kr/');
    headers.set('Origin', 'https://safecity.busan.go.kr');
  } else if (upstreamHost === 'www.khoa.go.kr') {
    headers.set('Referer', 'https://www.khoa.go.kr/SEAFOG/');
    headers.set('Origin', 'https://www.khoa.go.kr');
  }

  const requestOptions = {
    ...init,
    headers,
    redirect: 'manual',
  };
  const res = isSpecialTcpUpstream(target)
    ? await fetchSpecialTcpHttp(target, requestOptions)
    : await fetchWithTimeout(target, requestOptions, timeoutMs);

  const loc = res.headers.get('location');

  if (res.status >= 300 && res.status < 400 && loc) {
    if (hops >= 3) {
      throw new Error('too_many_redirects');
    }

    return safeFetch(
      new URL(loc, target).toString(),
      init,
      env,
      timeoutMs,
      hops + 1
    );
  }

  return { res, url: target };
}

/* ───────────────────────── HLS 판별 ───────────────────────── */

/**
 * URL 확장자가 없어도 실제 응답 본문이 #EXTM3U이면 HLS로 판별한다.
 * 응답 본문은 스트리밍으로 제한된 크기만 읽는다.
 */
async function readPlaylistResponse(res, maxBytes = MAX_PLAYLIST_BYTES) {
  if (!res.body) {
    return { ok: false, error: 'empty_response' };
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      total += value.byteLength;

      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, error: 'playlist_too_large' };
      }

      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  const merged = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder().decode(merged);
  const normalized = text.replace(/^\uFEFF/, '').trimStart();

  return {
    ok: normalized.startsWith('#EXTM3U'),
    text,
    bytes: total,
  };
}


async function readPlaylistPrefix(res, maxBytes = 8192) {
  if (!res.body) return { ok: false, error: 'empty_response' };

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;

      const remaining = maxBytes - total;
      const part = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(part);
      total += part.byteLength;

      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }

      const text = new TextDecoder().decode(merged);
      const normalized = text.replace(/^\uFEFF/, '').trimStart();

      if (normalized.startsWith('#EXTM3U')) {
        return { ok: true, bytes: total };
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {}
    try {
      reader.releaseLock();
    } catch {}
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder().decode(merged);
  const normalized = text.replace(/^\uFEFF/, '').trimStart();

  return {
    ok: normalized.startsWith('#EXTM3U'),
    error: normalized.startsWith('#EXTM3U') ? null : 'not_hls_playlist',
    bytes: total,
  };
}

/* ───────────────────────── M3U8 추출 ───────────────────────── */

function extractPlaylists(html, baseUrl = '') {
  const source = normalizeHtml(html);
  const found = [];

  const add = value => {
    try {
      const u = new URL(value);
      u.hash = '';

      const s = u.toString();

      if (
        /\.m3u8$/i.test(u.pathname) &&
        isSafeUpstream(s) &&
        !found.includes(s)
      ) {
        found.push(s);
      }
    } catch {}
  };

  const matches =
    source.match(
      /(?:https?:)?\/\/[^"'<>\\\s)]+?\.m3u8(?:\?[^"'<>\\\s)]*)?/gi
    ) || [];

  for (let raw of matches) {
    raw = raw.replace(/[;,]+$/, '');

    if (raw.startsWith('//')) {
      raw = 'https:' + raw;
    }

    add(raw);
  }

  if (baseUrl) {
    for (const line of source.split(/\r?\n/)) {
      const v = line.trim();

      if (!v || v.startsWith('#') || !/\.m3u8(?:\?|$)/i.test(v)) {
        continue;
      }

      try {
        add(new URL(v, baseUrl).toString());
      } catch {}
    }
  }

  const score = s => {
    const u = new URL(s);
    let n = 0;

    if (u.protocol === 'https:') n += 1000;
    if (u.hostname.endsWith('.streamlock.net')) n += 100;
    if (/playlist\.m3u8$/i.test(u.pathname)) n += 10;
    if (/chunklist_/i.test(u.pathname)) n += 5;

    return n;
  };

  return found.sort((a, b) => score(b) - score(a));
}

/* ───────────────────────── UTIC 상세정보 ───────────────────────── */

async function fetchUticDetail(cctvId) {
  const detailUrl = new URL('/map/getCctvInfoById.do', UTIC_BASE);
  detailUrl.searchParams.set('cctvId', cctvId);

  const response = await fetchWithTimeout(detailUrl, {
    headers: {
      'User-Agent': UA,
      'Referer': `${UTIC_BASE}/guide/cctvOpenData.do`,
    },
  });

  const body = await response.text();

  if (!response.ok) {
    throw new Error(`상세정보 조회 실패: HTTP ${response.status}`);
  }

  let info;

  try {
    info = JSON.parse(body);
  } catch {
    throw new Error('상세정보 응답이 JSON 형식이 아닙니다.');
  }

  if (Array.isArray(info)) info = info[0];

  if (info?.data) {
    info = Array.isArray(info.data) ? info.data[0] : info.data;
  }

  return info;
}

function makeInfoDiagnostic(info) {
  const keys = info && typeof info === 'object'
    ? Object.keys(info)
    : [];

  return {
    available: Boolean(info),
    fields: keys,
    cctvId: firstValue(info, ['CCTVID', 'cctvId', 'cctvid']) || null,
    name: firstValue(info, ['CCTVNAME', 'cctvName', 'cctvname', 'NAME', 'name']) || null,
    kind: firstValue(info, ['KIND', 'kind']) || null,
    movie: maskUserInfo(firstValue(info, ['MOVIE', 'movie'])) || null,
    streamId: firstValue(info, ['STRMID', 'strmid', 'streamId']) || null,
    cameraIp: firstValue(info, ['CCTVIP', 'cctvIp', 'cctvip']) || null,
    kindIStreamName:
      firstValue(info, ['KIND', 'kind']).toUpperCase() === 'I'
        ? (firstValue(info, ['ID', 'id']) || null)
        : undefined,
    hasServerId: Boolean(firstValue(info, ['ID', 'id'])),
    hasPassword: Boolean(firstValue(info, ['PASSWD', 'passwd', 'cctvpasswd'])),
    hasChannel: Boolean(firstValue(info, ['CH', 'cctvCh', 'cctvch'])),
    hasPort: Boolean(firstValue(info, ['PORT', 'cctvPort', 'cctvport'])),
  };
}

/* ───────────────────────── 재생 가능 여부 검증 ───────────────────────── */

async function probePlaylist(target, origin, env) {
  // Origin은 브라우저가 Worker에 보내는 CORS 정보이지,
  // Worker가 원본 CCTV 서버에 전달할 필요가 없다.
  const headers = {
    'Accept': 'application/vnd.apple.mpegurl, application/x-mpegURL, */*',
    'User-Agent': UA,
  };

  const { res, url } = await safeFetch(
    target,
    { headers },
    env,
    12000
  );

  const ctype = res.headers.get('content-type') || '';
  const acao = res.headers.get('access-control-allow-origin') || '';

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      ctype,
      contentType: ctype,
      acao,
      error: 'upstream_http_' + res.status,
      finalUrl: url,
      https: url.startsWith('https:'),
    };
  }

  const playlist = await readPlaylistPrefix(res, 8192);

  return {
    ok: playlist.ok,
    status: res.status,
    ctype,
    contentType: ctype,
    acao,
    error: playlist.error || null,
    bytesRead: playlist.bytes || 0,
    finalUrl: url,
    https: url.startsWith('https:'),
  };
}

/* ───────────────────────── Cloudflare KV Resolver ───────────────────────── */

/**
 * KV:
 *   Key   = CCTV ID
 *   Value = HLS URL
 *
 * .m3u8 확장자 여부로 거르지 않고 실제 본문을 확인한다.
 */

async function resolveFromKv(env, cctvId, probeOrigin) {
  if (!env.STREAMS) {
    return {
      ok: false,
      error: 'STREAMS KV binding is not configured',
    };
  }

  let target;

  try {
    target = await env.STREAMS.get(cctvId);
  } catch (e) {
    return {
      ok: false,
      error: 'KV lookup failed: ' + (e?.message || 'unknown'),
    };
  }

  if (!target) {
    return {
      ok: false,
      error: 'KV entry not found',
    };
  }

  target = String(target).trim();

  if (!isSafeUpstream(target)) {
    return {
      ok: false,
      error: 'KV URL is not a safe upstream URL',
    };
  }

  // KV에 저장된 URL을 그대로 사용한다.
  // 원본 서버에 대한 Worker 측 사전 접속(probe)을 하지 않는다.
  // 따라서 원본 서버가 Worker의 probe 요청을 거부하더라도
  // 브라우저가 원본 URL에 직접 접속할 수 있도록 URL을 반환한다.
  return {
    ok: true,
    id: cctvId,
    name: null,
    kind: null,
    resolver: 'CLOUDFLARE_KV_DIRECT',
    upstream: target,
    https: target.startsWith('https:'),
    acao: null,
    probeOrigin: null,
  };
}

/* ───────────────────────── 기존 Resolver 단계 ───────────────────────── */

function stepMovieField(info) {
  const movie = firstValue(info, ['MOVIE', 'movie']);

  if (/^https?:\/\/\S+\.m3u8(\?\S*)?$/i.test(movie)) {
    return [{ url: movie, resolver: 'MOVIE_FIELD' }];
  }

  return [];
}

async function stepOfficialPage(env, info, cctvId, attempts) {
  const resolvedId = firstValue(
    info,
    ['CCTVID', 'cctvId', 'cctvid'],
    cctvId
  );

  const cctvName = firstValue(
    info,
    ['CCTVNAME', 'cctvName', 'cctvname', 'NAME', 'name']
  );

  const kind = firstValue(info, ['KIND', 'kind']).toUpperCase();
  const serverId = firstValue(info, ['ID', 'id']);
  const password = firstValue(info, ['PASSWD', 'passwd', 'cctvpasswd']);

  const ip = firstValue(
    info,
    ['CCTVIP', 'cctvIp', 'cctvip'],
    'undefined'
  );

  const channel = firstValue(
    info,
    ['CH', 'cctvCh', 'cctvch'],
    'undefined'
  );

  const port = firstValue(
    info,
    ['PORT', 'cctvPort', 'cctvport'],
    'undefined'
  );

  const kindRaw = firstValue(info, ['KIND', 'kind']);
  const enc = v => encodeURIComponent(v || 'undefined');

  const query = [
    ['key', encodeURIComponent(env.UTIC_OPEN_DATA_KEY)],
    ['cctvid', encodeURIComponent(resolvedId)],
    ['cctvName', encodeURI(encodeURIComponent(cctvName))],
    ['kind', encodeURIComponent(kindRaw)],
    ['cctvip', enc(ip)],
    ['cctvch', enc(channel)],
    ['id', enc(serverId)],
    ['cctvpasswd', enc(password)],
    ['cctvport', enc(port)],
  ].map(([k, v]) => `${k}=${v}`).join('&');

  const att = { step: 'OFFICIAL_PAGE' };
  attempts.push(att);

  let res;
  let html;

  try {
    res = await fetchWithTimeout(
      `${UTIC_BASE}/jsp/map/openDataCctvStream.jsp?${query}`,
      {
        headers: {
          'User-Agent': UA,
          'Referer': `${UTIC_BASE}/guide/cctvOpenData.do`,
        },
      }
    );

    html = await res.text();
  } catch (e) {
    att.error = e?.message || 'fetch failed';
    return { cands: [], busy: false };
  }

  att.status = res.status;
  att.contentType = res.headers.get('content-type') || '';
  att.length = html.length;

  const secrets = [
    env.UTIC_OPEN_DATA_KEY,
    password,
    serverId,
  ];

  if (!res.ok) {
    att.busy = /접속량이 많아/.test(html);
    att.preview = sanitizeText(html, secrets).slice(0, 300);

    return {
      cands: [],
      busy: att.busy,
    };
  }

  const cands = extractPlaylists(html).map(url => ({
    url,
    resolver: 'UTIC_OPEN_DATA',
  }));

  // 서울 교통 CCTV(KIND MODE): 페이지 안의 주소는 공통 문구일 뿐이고, 실제 주소는 상세정보로 만들어진다.
  // CH = 서버 주소 끝자리, ID = 영상 번호. 예) 청계5가 CH 52, ID 155 → http://210.179.218.52:1935/live/155.stream/playlist.m3u8
  if (kind === 'MODE' && /^\d{1,3}$/.test(channel) && Number(channel) <= 254 && /^\d{1,5}$/.test(serverId)) {
    cands.unshift({
      url: `http://210.179.218.${Number(channel)}:1935/live/${serverId}.stream/playlist.m3u8`,
      resolver: 'SEOUL_MODE',
    });
  }

  // 청주시(E31…, KIND X): 상세정보의 ID가 청주시 영상 서버의 폴더 번호다. 예) 흥덕사거리 137, 상당사거리1 88
  if (kind === 'X' && /^E31/.test(cctvId) && /^\d{1,4}$/.test(serverId)) {
    att.streamNo = Number(serverId);
    cands.unshift({
      url: `http://211.236.64.77:1935/${serverId}/playlist.m3u8`,
      resolver: 'CHEONGJU_ITS',
    });
  }

  att.found = cands.length;

  // 낙동강홍수통제소(E61…, KIND AB): 공식 페이지에 주소가 없지만, 다른 홍수통제소와 같은 형식에
  // 상세정보의 관측소 번호(ID)를 넣은 주소를 쓴다. 예) 울산시(태화교) ID 14018 → /live/cctv14018/hls.m3u8
  // 2027-01 낙동강홍수통제소가 영상 번호를 바꿨다(삼호교 14016 → 11020105). 새 번호가 있으면 그것을 쓴다.
  const nkNew = NAKDONG_LIVE[String(cctvId).slice(3)];
  if (kind === 'AB' && /^E61/.test(cctvId) && (nkNew || /^\d{4,6}$/.test(serverId))) {
    cands.unshift({
      url: `https://cctvlo.nakdongriver.go.kr/live/cctv${nkNew || serverId}/hls.m3u8`,
      resolver: 'FLOOD_DIRECT',
    });
  }

  if (!cands.length) {
    att.preview = sanitizeText(
      normalizeHtml(html),
      secrets
    ).slice(0, 300);
  }

  if (!cands.length && kind === 'T' && serverId && password) {
    const fb =
      `https://${serverId}.streamlock.net/live/smartvideo${password}.stream/playlist.m3u8`;

    if (isSafeUpstream(fb)) {
      cands.push({
        url: fb,
        resolver: 'STREAMLOCK_FALLBACK',
      });
    }
  }

  return {
    cands,
    busy: false,
  };
}

function stepMovieWowza(info) {
  const movie = firstValue(info, ['MOVIE', 'movie']);

  const m = movie.match(
    /^(?:rtmps?|rtsp|https?):\/\/([^\/\s:@]+)(?::(\d+))?\/([^?\s]+)/i
  );

  if (!m) return [];

  const [, host, port, path] = m;

  if (!/\.stream\/?$/i.test(path)) return [];

  const base =
    `${host}${port ? ':' + port : ''}/${path.replace(/\/$/, '')}/playlist.m3u8`;

  return ['https', 'http']
    .map(s => ({
      url: `${s}://${base}`,
      resolver: 'MOVIE_WOWZA',
    }))
    .filter(c => isSafeUpstream(c.url));
}

function stepManualMap(env, cctvId) {
  let map = {};

  try {
    map = JSON.parse(env.STREAM_MAP || '{}');
  } catch {}

  const u = map && map[cctvId];

  return (
    typeof u === 'string' && isSafeUpstream(u)
  )
    ? [{ url: u, resolver: 'MANUAL_MAP' }]
    : [];
}

function stepBusan(env, info, cctvId) {
  const prefixes = String(env.BUSAN_ID_PREFIXES || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  if (!prefixes.some(p => cctvId.startsWith(p))) {
    return [];
  }

  const digits = firstValue(
    info,
    ['CCTVIP', 'cctvIp', 'cctvip']
  );

  if (!/^\d{1,6}$/.test(digits)) return [];

  const base =
    `https://${BUSAN_STREAM_HOST}/rtplive/cctv_${BUSAN_STREAM_PREFIX}${digits}.stream/`;

  return [
    `${base}playlist.m3u8`,
    `${base}index.m3u8`,
  ].map(url => ({
    url,
    resolver: 'BUSAN_ITS',
  }));
}

/* ───────────────────────── 기존 UTIC Resolver 전체 ───────────────────────── */

// 홍수통제소 영상 서버: 해외망(워커)에서는 접속이 막히는 일이 많아 워커가 미리 재생해 보지 않고
// UTIC 공식 페이지가 알려 준 주소를 그대로 브라우저에 넘긴다.
/* 낙동강 교량 카메라(E61 뒤 번호) → 새 영상 번호. n.flood.go.kr CCTV 목록(2027-01-01) 기준 112곳 */
const NAKDONG_LIVE = {'0001':1102080,'0002':1102081,'0003':1102079,'0004':1102084,'0005':1102082,'0006':1102085,'0007':1102098,'0008':1102091,'0009':1102095,'0010':1102094,'0011':1102093,'0012':11020138,'0013':11020137,'0014':11020141,'0015':11020142,'0016':11020133,'0017':1102096,'0018':1102099,'0019':1102087,'0020':11020108,'0021':1102086,'0022':1102090,'0023':11020114,'0024':11020146,'0025':11020151,'0026':11020115,'0027':11020121,'0028':11020132,'0029':11020119,'0030':11020140,'0031':11020147,'0032':11020116,'0033':11020123,'0034':11020149,'0035':11020126,'0036':11020117,'0037':11020128,'0038':11020148,'0039':11020144,'0040':11020129,'0041':11020118,'0042':11020150,'0043':11020130,'0044':11020134,'0045':11020145,'0046':11020124,'0047':11020125,'0048':11020131,'0049':11020135,'0050':11020136,'0051':11020120,'0052':11020143,'0053':11020127,'0054':11020122,'0055':11020139,'0056':11020100,'0057':1102088,'0058':1102083,'0059':1102097,'0060':11020101,'0061':11020110,'0062':11020103,'0063':1102092,'0064':11020105,'0065':11020106,'0066':11020107,'0067':11020102,'0068':11020104,'0069':1102089,'0070':11020109,'0071':11020111,'0072':11020112,'0073':11020113,'0074':11020223,'0075':11020152,'0076':11020154,'0077':11020155,'0078':11020157,'0079':11020158,'0080':11020159,'0081':11020160,'0082':11020163,'0083':11020180,'0084':11020183,'0085':11020184,'0086':11020185,'0087':11020188,'0088':11020190,'0089':11020191,'0090':11020166,'0091':11020167,'0092':11020168,'0093':11020169,'0094':11020172,'0095':11020176,'0096':11020164,'0097':11020186,'0098':11020187,'0099':11020156,'0100':11020161,'0101':11020171,'0102':11020162,'0103':11020170,'0104':11020175,'0105':11020178,'0106':11020179,'0107':11020174,'0108':11020153,'0109':11020177,'0110':11020189,'0111':11020181,'0112':11020182};
const FLOOD_HOST_RE = /(^|\.)(hrfco|geumriver|yeongsanriver|nakdongriver)\.go\.kr$/i;
function isFloodStream(u) {
  try { return FLOOD_HOST_RE.test(new URL(u).hostname); } catch { return false; }
}

async function resolveAll(env, cctvId, probeOrigin) {
  const attempts = [];
  let info;

  try {
    info = await fetchUticDetail(cctvId);
  } catch (e) {
    const msg = e?.message || 'UTIC 요청 실패';

    return {
      ok: false,
      stage: 'DETAIL_REQUEST',
      error: msg,
      busy: /HTTP 5\d\d/.test(msg),
      attempts,
    };
  }

  if (!info) {
    return {
      ok: false,
      stage: 'DETAIL_REQUEST',
      error: 'UTIC CCTV 상세정보가 비어 있습니다.',
      attempts,
    };
  }

  const meta = {
    id: firstValue(
      info,
      ['CCTVID', 'cctvId', 'cctvid'],
      cctvId
    ),
    name: firstValue(
      info,
      ['CCTVNAME', 'cctvName', 'cctvname', 'NAME', 'name']
    ),
    kind: firstValue(info, ['KIND', 'kind']).toUpperCase(),
  };

  const steps = [
    ['MANUAL_MAP', async () => stepManualMap(env, cctvId)],
    ['MOVIE_FIELD', async () => stepMovieField(info)],
    [
      'OFFICIAL_PAGE',
      async () => (
        await stepOfficialPage(env, info, cctvId, attempts)
      ).cands,
    ],
    ['MOVIE_WOWZA', async () => stepMovieWowza(info)],
    ['BUSAN_ITS', async () => stepBusan(env, info, cctvId)],
  ];

  let unverified = null;
  const keepUnverified = c => {
    if (!unverified && /^https:\/\//i.test(c.url) && !c.url.includes('211.236.72.94')) unverified = c;
  };

  for (const [name, run] of steps) {
    let cands = [];

    try {
      cands = await run();
    } catch (e) {
      attempts.push({
        step: name,
        error: e?.message || 'failed',
      });

      continue;
    }

    const flood = cands.find(c => isFloodStream(c.url));
    if (flood) {
      return {
        ok: true,
        ...meta,
        resolver: 'FLOOD_DIRECT',
        upstream: flood.url,
        https: flood.url.startsWith('https:'),
        acao: null,
        probeOrigin,
        attempts,
      };
    }

    for (const c of cands.slice(0, 3)) {
      try {
        const p = await probePlaylist(
          c.url,
          probeOrigin,
          env
        );

        attempts.push({
          step: name + ':probe',
          host: new URL(c.url).host,
          path: /^\/live\/\d+\.stream\//.test(new URL(c.url).pathname) ? new URL(c.url).pathname : undefined,
          status: p.status,
          playable: p.ok,
        });

        if (p.ok) {
          return {
            ok: true,
            ...meta,
            resolver: c.resolver,
            upstream: p.finalUrl,
            https: p.https,
            acao: p.acao,
            probeOrigin,
            attempts,
          };
        }
        if (p.status === 403 || p.status >= 520) keepUnverified(c);
      } catch (e) {
        keepUnverified(c);
        attempts.push({
          step: name + ':probe',
          host: safeHost(c.url),
          error: e?.message || 'failed',
        });
      }
    }
  }

  // 워커(해외)에서만 막힌 것일 수 있는 시청 자체 주소(인증서 체인 누락 526, 해외 접속 시간 초과 등)는
  // 브라우저가 직접 열어 보게 주소를 그대로 넘긴다.
  if (unverified) {
    return {
      ok: true,
      ...meta,
      resolver: 'UNVERIFIED_DIRECT',
      upstream: unverified.url,
      https: true,
      acao: null,
      probeOrigin,
      attempts,
    };
  }

  const busy = attempts.some(a => a.busy);

  return {
    ok: false,
    stage: 'NO_PLAYABLE_STREAM',
    error: '검증을 통과한 재생 주소가 없습니다.',
    busy,
    ...meta,
    attempts,
    info,
  };
}

function safeHost(u) {
  try {
    return new URL(u).host;
  } catch {
    return null;
  }
}

/* ───────────────────────── /stream ───────────────────────── */

async function handleStream(request, url, env, ctx, cors) {
  const cctvId = (
    url.searchParams.get('cctvId') || ''
  ).trim();

  if (!ID_RE.test(cctvId)) {
    return json({
      ok: false,
      error: 'Invalid CCTV ID',
    }, 400, cors);
  }

  if (!env.HLS_SECRET) {
    return json({
      ok: false,
      error: 'HLS_SECRET is not configured',
    }, 500, cors);
  }

  const forceProxy =
    url.searchParams.get('mode') === 'proxy';

  const reqOrigin =
    request.headers.get('Origin') || '';

  // v11: 이전 버전의 성공/실패 캐시와 분리
  const cacheKey = new Request(
    `https://utic-cache.internal/v11/${encodeURIComponent(cctvId)}`
  );

  const memKey = `stream:v11:${cctvId}`;
  // *.workers.dev에서는 caches.default가 동작하지 않으므로 메모리 캐시를 먼저 본다.
  let rec = memGet(memKey);

  if (!rec) {
    const hit = await caches.default.match(cacheKey);

    if (hit) {
      try {
        rec = await hit.json();
      } catch {}
    }
  }

  if (rec && rec.neg) {
    return json({
      ok: false,
      error: rec.error,
      stage: rec.stage,
      busy: !!rec.busy,
      cached: true,
    }, 503, cors);
  }

  if (!rec) {
    const firstAllowed =
      (env.ALLOW_ORIGIN || '')
        .split(',')
        .map(s => s.trim())
        .filter(s => s && s !== '*')[0] || '';

    const probeOrigin = reqOrigin || firstAllowed;

    // 1순위: KV
    const kvResult = await resolveFromKv(
      env,
      cctvId,
      probeOrigin
    );

    if (kvResult.ok) {
      rec = kvResult;

      console.log('[CCTV] KV HIT:', cctvId);
    } else {
      console.log(
        '[CCTV] KV MISS:',
        cctvId,
        kvResult.error
      );

      // 2순위: 기존 UTIC Resolver
      if (!env.UTIC_OPEN_DATA_KEY) {
        return json({
          ok: false,
          stage: 'KV_AND_RESOLVER_FAILED',
          error: 'KV 주소 사용 실패 및 UTIC API Key 미설정',
          kvError: kvResult.error,
        }, 502, cors);
      }

      const r = await resolveAll(
        env,
        cctvId,
        probeOrigin
      );

      if (!r.ok) {
        memSet(memKey, {
          neg: true,
          error: r.error,
          stage: r.stage,
          busy: r.busy,
        }, NEG_TTL_S);

        ctx.waitUntil(
          caches.default.put(
            cacheKey,
            new Response(
              JSON.stringify({
                neg: true,
                error: r.error,
                stage: r.stage,
                busy: r.busy,
              }),
              {
                headers: {
                  'Cache-Control': `public, max-age=${NEG_TTL_S}`,
                },
              }
            )
          )
        );

        return json({
          ok: false,
          stage: r.stage,
          error: r.error,
          busy: !!r.busy,
          kvError: kvResult.error,
          cctv: {
            id: r.id || cctvId,
            name: r.name || null,
            kind: r.kind || null,
          },
          attempts: (r.attempts || []).map(
            ({ preview, ...rest }) => rest
          ),
        }, r.busy ? 503 : 502, cors);
      }

      rec = r;
    }

    // 성공 결과 캐시
    const cacheRecord = { ...rec };
    delete cacheRecord.attempts;
    delete cacheRecord.info;
    memSet(memKey, cacheRecord, POS_TTL_S);

    ctx.waitUntil(
      caches.default.put(
        cacheKey,
        new Response(
          JSON.stringify(cacheRecord),
          {
            headers: {
              'Cache-Control': `public, max-age=${POS_TTL_S}`,
            },
          }
        )
      )
    );
  }

  // HTTPS + CORS가 허용되면 직접 재생, 아니면 Worker 프록시
  const corsOk =
    rec.acao === '*' ||
    (!!reqOrigin && rec.acao === reqOrigin);

  const direct =
    !forceProxy &&
    rec.https &&
    (
      rec.resolver === 'CLOUDFLARE_KV_DIRECT' ||
      rec.resolver === 'FLOOD_DIRECT' ||
      rec.resolver === 'UNVERIFIED_DIRECT' ||
      corsOk
    );

  const playUrl = direct
    ? rec.upstream
    : await proxied(url.origin, env, rec.upstream);

  return json({
    ok: true,
    cctvId: rec.id || cctvId,
    name: rec.name || null,
    url: playUrl,
    playUrl,
    // 직접 재생이 안 될 때(CORS 등) 한 번 쓸 워커 경유 주소
    fallbackUrl: direct ? await proxied(url.origin, env, rec.upstream) : null,
    mode: direct ? 'direct' : 'proxy',
    streamHost: safeHost(rec.upstream),
    resolver: rec.resolver,
    cctv: {
      id: rec.id || cctvId,
      name: rec.name || null,
      kind: rec.kind || null,
    },
    checks: {
      https: rec.https,
      cors: corsOk,
    },
  }, 200, cors);
}

/* ───────────────────────── /hls ───────────────────────── */

// 응답에 Server-Timing(워커가 원본에서 받아 오는 데 걸린 시간)을 붙인다. 영상 조각은 본문을 그대로 흘려보낸다.
function withTiming(t0, response, name) {
  try {
    const h = new Headers(response.headers);
    const prev = h.get('Server-Timing');
    h.set('Server-Timing', (prev ? prev + ', ' : '') + `${name};dur=${Date.now() - t0}`);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
  } catch (_) { return response; }
}

// 원주시 영상은 소리의 시각 값이 조각마다 튀어 화면이 멈춘다. 조각을 흘려보내면서 목차(PMT)의 소리 항목만 가린다.
// 크기가 바뀌지 않고 기다리지도 않으므로, 브라우저가 받는 대로 바로 재생할 수 있다.
const TS_HIDE_AUDIO = new Set(['211.34.248.240']);
function hideTsAudioStream() {
  let rest = new Uint8Array(0), pmt = -1;
  const fix = (d, i) => {
    if (!(d[i + 1] & 0x40)) return;
    const pid = ((d[i + 1] & 0x1f) << 8) | d[i + 2];
    if (pid !== 0 && pid !== pmt) return;
    let o = i + 4; if (d[i + 3] & 0x20) o += 1 + d[o];
    o += 1 + d[o];
    const end = Math.min(o + 3 + (((d[o + 1] & 0x0f) << 8) | d[o + 2]) - 4, i + 188);
    if (pid === 0) { for (let k = o + 8; k + 4 <= end; k += 4) if ((d[k] << 8) | d[k + 1]) { pmt = ((d[k + 2] & 0x1f) << 8) | d[k + 3]; break; } return; }
    for (let k = o + 12 + (((d[o + 10] & 0x0f) << 8) | d[o + 11]); k + 5 <= end; k += 5 + (((d[k + 3] & 0x0f) << 8) | d[k + 4])) if ([0x03, 0x04, 0x0f, 0x11].includes(d[k])) d[k] = 0x7f;
  };
  return new TransformStream({
    transform(chunk, controller) {
      const d = new Uint8Array(rest.length + chunk.length);
      d.set(rest); d.set(chunk, rest.length);
      let i = 0;
      for (; i + 188 <= d.length && d[i] === 0x47; i += 188) fix(d, i);
      if (i + 188 <= d.length) i = d.length;   // 줄이 어긋난 데이터는 손대지 않고 그대로 보낸다
      if (i) controller.enqueue(d.subarray(0, i));
      rest = d.slice(i);
    },
    flush(controller) { if (rest.length) controller.enqueue(rest); },
  });
}

async function handleHls(request, url, env, cors) {
  if (!env.HLS_SECRET) {
    return json({
      ok: false,
      error: 'HLS_SECRET is not configured',
    }, 500, cors);
  }

  const target = url.searchParams.get('u') || '';
  const sig = url.searchParams.get('s') || '';

  if (!isSafeUpstream(target)) {
    return json({
      ok: false,
      error: 'blocked_upstream',
    }, 403, cors);
  }

  if (
    !safeEqual(await hmacHex(env.HLS_SECRET, target), sig)
  ) {
    return json({
      ok: false,
      error: 'bad_signature',
    }, 403, cors);
  }

  const headers = { 'Accept-Encoding': 'identity' };
  const incomingCookie = request.headers.get('Cookie');
  if (incomingCookie) {
    headers.Cookie = incomingCookie;
  }
  // playlist(m3u8)는 부분 응답(Range)을 쓰지 않는다. 일부 원본이 gzip+206을 잘못 섞어 보낸다.
  const isPlaylistTarget = /\.m3u8$/i.test(new URL(target).pathname);
  const range = isPlaylistTarget ? null : request.headers.get('Range');

  if (range) {
    headers.Range = range;
  }

  const init = { headers };

  // HLS 요청 유형에 따라 Edge 캐시를 분리한다.
  // - 실시간 playlist: 2초만 캐시해 매번 원본까지 왕복하는 부담을 줄이면서 오래된 목록은 피한다.
  // - 번호가 고정된 TS/M4S 세그먼트: 90초 캐시. 세그먼트 URL에는 토큰/시퀀스가 포함되어
  //   서로 다른 영상 조각이 같은 캐시 키로 섞이지 않는다.
  // - Range 요청과 기타 자원은 캐시하지 않는다.
  const targetPath = new URL(target).pathname;
  const isPlaylistRequest = /\.m3u8$/i.test(targetPath);
  const isMediaSegmentRequest = /\.(?:ts|m4s|mp4|m4v|m4a|aac|mp3|key|vtt|webvtt)$/i.test(targetPath);
  if (!range && isPlaylistRequest) {
    init.cf = {
      cacheEverything: true,
      cacheTtl: 2,
      cacheTtlByStatus: { '200-299': 2, '300-599': 0 },
    };
  } else if (!range && isMediaSegmentRequest) {
    init.cf = {
      cacheEverything: true,
      cacheTtl: 90,
      cacheTtlByStatus: { '200-299': 90, '300-599': 0 },
    };
  } else {
    init.cf = {
      cacheTtl: 0,
      cacheEverything: false,
    };
  }

  let r;

  try {
    r = await safeFetch(target, init, env);
  } catch (e) {
    return json({
      ok: false,
      error: e?.message || 'fetch failed',
    }, 502, cors);
  }

  const { res, url: finalUrl } = r;

  if (!res.ok && res.status !== 206) {
    return new Response(
      'upstream ' + res.status,
      {
        status: res.status === 404 ? 404 : 502,
        headers: cors,
      }
    );
  }

  // HLS 미디어 조각(TS/M4S 등)은 검사 목적으로 본문을 읽거나
  // 취소한 뒤 재요청하지 않고, 최초 TCP 응답을 그대로 스트리밍한다.
  // 이전 구현은 조각마다 TCP 연결을 두 번 열어 초기 로딩과 버퍼링을 지연시켰다.
  const upstreamPath = new URL(finalUrl).pathname;
  const knownBinaryMedia = /\.(?:ts|m4s|mp4|m4v|m4a|aac|mp3|key|vtt|webvtt)$/i.test(upstreamPath);
  if (knownBinaryMedia) {
    // 부산 안전ON은 사라진 조각을 오류가 아니라 빈 파일(200)로 준다 → 플레이어가 알 수 있게 404로 바꾼다
    if (res.headers.get('content-length') === '0' && new URL(finalUrl).port === '30443') return new Response('segment expired', { status: 404, headers: cors });
    const mediaHeaders = new Headers(cors);
    for (const name of [
      'content-type', 'content-length', 'content-range',
      'accept-ranges', 'etag', 'last-modified'
    ]) {
      const value = res.headers.get(name);
      if (value) mediaHeaders.set(name, value);
    }
    mediaHeaders.set('Cache-Control', 'no-store');
    if (request.method === 'HEAD') {
      try { await res.body?.cancel(); } catch {}
      return new Response(null, { status: res.status, headers: mediaHeaders });
    }
    const quiet = !range && res.body && TS_HIDE_AUDIO.has(new URL(finalUrl).hostname) && /\.ts$/i.test(upstreamPath);
    return new Response(quiet ? res.body.pipeThrough(hideTsAudioStream()) : res.body, { status: res.status, headers: mediaHeaders });
  }

  const ctype =
    res.headers.get('content-type') || '';

  const isM3u8ByType = /mpegurl/i.test(ctype);
  const isM3u8ByPath = /\.m3u8(?:\?|$)/i.test(finalUrl);

  // 일반적인 HLS 응답
  if (isM3u8ByType || isM3u8ByPath) {
    const playlist = await readPlaylistResponse(res);

    if (!playlist.ok) {
      return json({
        ok: false,
        error: playlist.error || 'invalid_m3u8',
      }, 502, cors);
    }

    // 청주시: 카메라가 꺼지면 끝난 옛 녹화 목록이 그대로 남는다 → 실시간처럼 틀지 않는다
    if (new URL(finalUrl).hostname === '211.236.64.77' && playlist.text.includes('#EXT-X-ENDLIST')) {
      return json({ ok: false, error: 'stale_recording' }, 404, cors);
    }

    return new Response(
      await rewritePlaylist(
        playlist.text,
        finalUrl,
        url.origin,
        env
      ),
      {
        headers: {
          ...cors,
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-store',
        },
      }
    );
  }

  // 확장자 없는 하위 재생목록일 수 있으므로 앞부분만 읽어 판별한다.
  // 재생목록이 아니면 이미 읽은 앞부분과 나머지 본문을 이어서 그대로 내보낸다.
  // (이전 구현은 본문 전체를 읽은 뒤 같은 주소를 한 번 더 요청해 트래픽이 두 배였다.)
  const sniff = await sniffBody(res);

  if (sniff.isPlaylist) {
    const playlist = await readRestAsText(sniff);

    if (!playlist.ok) {
      return json({
        ok: false,
        error: playlist.error,
      }, playlist.error === 'playlist_too_large' ? 413 : 502, cors);
    }

    return new Response(
      await rewritePlaylist(
        playlist.text,
        finalUrl,
        url.origin,
        env
      ),
      {
        headers: {
          ...cors,
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-store',
        },
      }
    );
  }

  const h = new Headers(cors);

  for (const k of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
  ]) {
    const v = res.headers.get(k);

    if (v) h.set(k, v);
  }

  h.set('Cache-Control', 'public, max-age=20');

  if (request.method === 'HEAD') {
    try { await sniff.reader.cancel(); } catch {}
    return new Response(null, { status: res.status, headers: h });
  }

  return new Response(
    prependStream(sniff),
    {
      status: res.status,
      headers: h,
    }
  );
}

/* 응답 본문 앞부분만 읽어 HLS 재생목록인지 확인한다. */
async function sniffBody(res, minBytes = 64) {
  const empty = new Uint8Array(0);
  if (!res.body) {
    return { isPlaylist: false, head: empty, reader: null, done: true };
  }

  const reader = res.body.getReader();
  let head = empty;
  let done = false;

  while (head.length < minBytes) {
    const part = await reader.read();
    if (part.done) {
      done = true;
      break;
    }
    head = concatBytes(head, part.value);
  }

  const text = new TextDecoder()
    .decode(head.subarray(0, Math.min(head.length, 1024)))
    .replace(/^\uFEFF/, '')
    .trimStart();

  return { isPlaylist: text.startsWith('#EXTM3U'), head, reader, done };
}

/* sniffBody 이후 나머지를 제한된 크기까지 읽어 문자열로 만든다. */
async function readRestAsText(sniff, maxBytes = MAX_PLAYLIST_BYTES) {
  const chunks = [sniff.head];
  let total = sniff.head.length;

  if (!sniff.done && sniff.reader) {
    while (true) {
      const part = await sniff.reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        try { await sniff.reader.cancel(); } catch {}
        return { ok: false, error: 'playlist_too_large' };
      }
      chunks.push(part.value);
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(merged) };
}

/* 이미 읽은 앞부분 + 나머지 본문을 하나의 스트림으로 이어 붙인다. */
function prependStream(sniff) {
  let first = sniff.head;
  return new ReadableStream({
    async pull(controller) {
      if (first && first.length) {
        controller.enqueue(first);
        first = null;
        if (sniff.done || !sniff.reader) controller.close();
        return;
      }
      if (sniff.done || !sniff.reader) {
        controller.close();
        return;
      }
      try {
        const part = await sniff.reader.read();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      try { await sniff.reader?.cancel(); } catch {}
    },
  });
}

async function rewritePlaylist(text, base, origin, env) {
  const out = [];

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      out.push(line);
      continue;
    }

    if (line.startsWith('#')) {
      const m = line.match(/URI="([^"]+)"/);

      if (m) {
        const abs = new URL(m[1], base).toString();

        if (!isSafeUpstream(abs)) {
          out.push(line);
        } else {
          out.push(
            line.replace(
              m[0],
              `URI="${await proxied(origin, env, abs)}"`
            )
          );
        }
      } else {
        out.push(line);
      }

      continue;
    }

    const abs = new URL(line.trim(), base).toString();

    if (!isSafeUpstream(abs)) {
      out.push(line);
    } else {
      out.push(
        await proxied(origin, env, abs)
      );
    }
  }

  return out.join('\n');
}

// URL에는 카메라 번호만 받으며, 실제 원본 경로는 화이트리스트에서만 선택한다.
// 원본 HTTP :1935 주소와 HMAC 서명은 Worker 내부에서 생성한다.
async function handleSpecialCctv(request, url, env, cors, cctvId) {
  if (!env.HLS_SECRET) {
    return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ ok: false, error: 'GET only' }, 405, cors);
  }

  const playlist = SPECIAL_CCTV_STREAMS[String(cctvId)];
  if (!playlist) {
    return json({
      ok: false,
      error: 'Unknown special CCTV ID',
      allowedIds: Object.keys(SPECIAL_CCTV_STREAMS),
    }, 404, cors);
  }

  const upstream = new URL(
    `http://218.148.169.194:1935/live/${encodeURIComponent(cctvId)}.stream/${playlist}`
  );
  upstream.searchParams.set('_', String(Date.now()));
  const target = upstream.toString();
  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));
  const internalRequest = new Request(signedUrl.toString(), {
    method: 'GET',
    headers: request.headers,
  });
  const response = await handleHls(internalRequest, signedUrl, env, cors);
  if (request.method === 'HEAD') {
    try { await response.body?.cancel(); } catch {}
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  return response;
}

// KBS API에서 최신 토큰이 포함된 HLS URL을 받아 기존 HLS 프록시로 전달한다.
// 응답 본문 예: https://kbscctv-cache.loomex.net/lowStream/_definst_/9991_low.stream/playlist.m3u8?...token...
// KBS 팝업 HTML의 hidden input#url에서 해당 카메라의 최신 cctvRequest 주소를 가져온다.
// 예: /special/cctv/cctvPopup?type=LIVE&cctvId=9955
function decodeKbsHtmlAttribute(value) {
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (_, entity) => {
    const e = entity.toLowerCase();
    if (e === 'amp') return '&';
    if (e === 'quot') return '"';
    if (e === 'apos' || e === '#39') return "'";
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return _;
  });
}

function getHtmlAttribute(tag, attributeName) {
  const escaped = attributeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const doubleQuoted = tag.match(new RegExp("\\b" + escaped + "\\s*=\\s*\"([^\"]*)\"", "i"));
  if (doubleQuoted) return decodeKbsHtmlAttribute(doubleQuoted[1]);
  const singleQuoted = tag.match(new RegExp("\\b" + escaped + "\\s*=\\s*'([^']*)'", "i"));
  return singleQuoted ? decodeKbsHtmlAttribute(singleQuoted[1]) : '';
}

function extractKbsCctvRequestUrl(html, cctvId) {
  const inputs = String(html || '').match(/<input\b[^>]*>/gi) || [];
  for (const tag of inputs) {
    if (getHtmlAttribute(tag, 'id') !== 'url') continue;
    const value = getHtmlAttribute(tag, 'value').trim();
    if (value && validateKbsApiUrl(value, cctvId)) return value;
  }
  return '';
}

function getKbsPopupCookies(response) {
  let setCookies = [];
  try {
    if (typeof response.headers.getSetCookie === 'function') {
      setCookies = response.headers.getSetCookie();
    }
  } catch (_) {}

  if (!setCookies.length) {
    const combined = response.headers.get('set-cookie') || '';
    // AWSALB/AWSALBCORS 쿠키의 name=value 부분만 추출한다.
    const matches = combined.match(/\b(?:AWSALBCORS|AWSALB)=[^;,\s]+/gi) || [];
    setCookies = matches;
  }

  return setCookies
    .map(value => String(value).split(';', 1)[0].trim())
    .filter(value => /^(?:AWSALB|AWSALBCORS)=/i.test(value))
    .join('; ');
}

async function fetchKbsPopupState(cctvId, env, forceRefresh = false) {
  const stateKey = `KBS_API_STATE:${cctvId}`;

  if (forceRefresh) {
    memDelete(stateKey);
    // KV delete도 쓰기 한도에 포함되므로 지우지 않고 아래 put으로 덮어쓴다.
  }

  if (!forceRefresh) {
    const memState = memGet(stateKey);
    if (memState && validateKbsApiUrl(memState.apiUrl, cctvId)) return { ...memState, __src: 'mem' };
  }

  if (!forceRefresh && env.STREAMS) {
    try {
      const cached = await env.STREAMS.get(stateKey);
      if (cached) {
        const state = JSON.parse(cached);
        if (state && validateKbsApiUrl(state.apiUrl, cctvId)) {
          const age = Math.max(0, Date.now() - Number(state.issuedAt || 0)) / 1000;
          const left = Math.max(60, KBS_API_STATE_TTL_SECONDS - age);
          memSet(stateKey, state, left);
          return { ...state, __src: 'kv' };
        }
      }
    } catch (error) {
      console.warn('[KBS] API state KV read failed:', error?.message || error);
    }
  }

  const popupUrl = new URL('https://d.kbs.co.kr/special/cctv/cctvPopup');
  popupUrl.searchParams.set('type', 'LIVE');
  popupUrl.searchParams.set('cctvId', String(cctvId));

  let popupResponse;
  try {
    popupResponse = await fetchWithTimeout(popupUrl.toString(), {
      method: 'GET',
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'User-Agent': UA,
        'Referer': KBS_POPUP_REFERER,
      },
      redirect: 'follow',
      cf: { cacheTtl: 0, cacheEverything: false },
    }, 12000);
  } catch (error) {
    throw new Error(`KBS cctvPopup request failed: ${error?.message || error}`);
  }

  if (!popupResponse.ok) {
    throw new Error(`KBS cctvPopup returned HTTP ${popupResponse.status}`);
  }

  const popupHtml = await popupResponse.text();
  if (!popupHtml || popupHtml.length > 1024 * 1024) {
    throw new Error('KBS cctvPopup returned an empty or oversized HTML document');
  }

  const apiUrl = extractKbsCctvRequestUrl(popupHtml, cctvId);
  if (!apiUrl) {
    throw new Error(`KBS cctvPopup HTML did not contain a valid input#url for camera ${cctvId}`);
  }

  const state = {
    apiUrl,
    cookie: getKbsPopupCookies(popupResponse),
    issuedAt: Date.now(),
  };

  memSet(stateKey, state, KBS_API_STATE_TTL_SECONDS);

  if (env.STREAMS) {
    try {
      await env.STREAMS.put(stateKey, JSON.stringify(state), {
        expirationTtl: KBS_API_STATE_TTL_SECONDS,
      });
    } catch (error) {
      console.warn('[KBS] API state KV write failed:', error?.message || error);
    }
  }

  return { ...state, __src: 'fetch' };
}

async function requestKbsHlsUrl(apiState) {
  const headers = {
    'Accept': '*/*',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'User-Agent': UA,
    'Referer': KBS_POPUP_REFERER,
    'Origin': 'https://d.kbs.co.kr',
  };
  if (apiState.cookie) headers.Cookie = apiState.cookie;
  delete headers.__src;

  const response = await fetchWithTimeout(apiState.apiUrl, {
    method: 'GET',
    headers,
    redirect: 'follow',
    cf: { cacheTtl: 0, cacheEverything: false },
  }, 12000);

  const body = (await response.text()).trim();
  const timestampExpired = /Timestamp out of valid range/i.test(body);
  return { response, body, timestampExpired };
}

async function handleKbsCctv(request, url, env, cors, cctvId, asJson = false) {
  if (!env.HLS_SECRET) {
    return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ ok: false, error: 'GET only' }, 405, cors);
  }

  // 단계별 소요 시간(Server-Timing 헤더로 내보내 개발자 도구에서 확인)
  const tStart = Date.now();
  const timing = [];
  const mark = (name, t0, desc) => timing.push(`${name};dur=${Date.now() - t0}${desc ? `;desc="${desc}"` : ''}`);

  // 카메라 ID만 사용해 KBS 팝업에서 현재 cctvRequest 주소를 얻는다.
  // 구버전 HTML의 ?api= 값은 만료될 수 있으므로 인증 주소의 기준으로 사용하지 않는다.
  let apiState;
  const tPopup = Date.now();
  try {
    apiState = await fetchKbsPopupState(cctvId, env, false);
    mark('popup', tPopup, apiState.__src);
  } catch (error) {
    return json({
      ok: false,
      error: 'KBS cctvRequest auto-discovery failed',
      cameraId: String(cctvId),
      detail: String(error?.message || error),
    }, 502, cors);
  }

  // API URL별 캐시 키를 분리한다. 최신 cctvRequest가 바뀌면 HLS 토큰 캐시도 새로 분리된다.
  const apiCacheHash = await hmacHex(env.HLS_SECRET, apiState.apiUrl);
  let tokenCacheKey = `KBS_TOKEN_URL:${cctvId}:${apiCacheHash}`;
  let latestUrlText = '';
  let fetchedFromApi = false;

  // 4분짜리 HLS 토큰은 KV가 아닌 메모리에 둔다.
  // KV에 두면 카메라 1대만 계속 봐도 하루 360회 쓰기가 발생해 무료 한도(1,000회/일)를 금방 넘는다.
  latestUrlText = memGet(tokenCacheKey) || '';
  const tToken = Date.now();
  const tokenFromMem = !!latestUrlText;

  if (!latestUrlText) {
    let apiResult;
    try {
      apiResult = await requestKbsHlsUrl(apiState);

      // KBS가 인증 주소 만료를 명시하면 cctvPopup을 다시 호출해 새 키로 1회 재시도한다.
      if (apiResult.timestampExpired) {
        console.warn(`[KBS] cctvRequest timestamp expired for ${cctvId}; refreshing popup key`);
        apiState = await fetchKbsPopupState(cctvId, env, true);
        tokenCacheKey = `KBS_TOKEN_URL:${cctvId}:${await hmacHex(env.HLS_SECRET, apiState.apiUrl)}`;
        apiResult = await requestKbsHlsUrl(apiState);
      }
    } catch (error) {
      return json({
        ok: false,
        error: 'KBS API request failed',
        cameraId: String(cctvId),
        detail: String(error?.message || error),
      }, 502, cors);
    }

    if (!apiResult.response.ok || apiResult.timestampExpired) {
      return json({
        ok: false,
        error: apiResult.timestampExpired
          ? 'KBS cctvRequest timestamp rejected after automatic renewal'
          : 'KBS API returned non-200 status',
        status: apiResult.response.status,
        cameraId: String(cctvId),
        detail: apiResult.body.slice(0, 500),
      }, 502, cors);
    }

    latestUrlText = apiResult.body;
    fetchedFromApi = true;
  }
  mark('token', tToken, tokenFromMem ? 'mem' : 'api');

  // 일부 응답이 따옴표 또는 HTML entity로 감싸지는 경우만 정리한다.
  latestUrlText = latestUrlText
    .replace(/^['"`]|['"`]$/g, '')
    .replace(/&amp;/gi, '&');

  if (!latestUrlText || latestUrlText.length > 8192 || /^\s*\{/i.test(latestUrlText)) {
    return json({
      ok: false,
      error: 'KBS API returned an empty, oversized, or non-URL response',
      responsePreview: latestUrlText.slice(0, 300),
    }, 502, cors);
  }

  let latest;
  try {
    latest = new URL(latestUrlText);
  } catch {
    return json({
      ok: false,
      error: 'KBS API response is not a valid URL',
      responsePreview: latestUrlText.slice(0, 300),
    }, 502, cors);
  }

  if (!validateKbsPlaylistUrl(latestUrlText, cctvId)) {
    return json({
      ok: false,
      error: 'KBS API returned an unexpected HLS URL',
      host: latest.hostname,
      path: latest.pathname,
      cameraId: String(cctvId),
    }, 502, cors);
  }

  // 브라우저가 직접 재생할 주소(원래 호스트, KBS 영상 서버는 CORS * 허용)
  const directUrl = latest.toString();
  // KBS API가 kbscctv-cache 주소를 반환하면 검증된 동일 경로/토큰으로 호스트만 전환한다.
  if (latest.hostname.toLowerCase() === 'kbscctv-cache.loomex.net') {
    latest.hostname = 'kakaocctv-cache.loomex.net';
  }

  // HLS URL은 4분 캐시하고 이후 다시 cctvRequest를 호출해 최신 HLS 토큰을 받는다.
  const target = latest.toString();
  if (fetchedFromApi) {
    memSet(tokenCacheKey, target, 240);
  }

  // /kbs/{id}.json: 토큰이 붙은 주소만 돌려주고, 영상은 브라우저가 KBS 서버에서 바로 받는다.
  if (asJson) {
    mark('total', tStart);
    const h = new Headers(cors);
    h.set('Content-Type', 'application/json; charset=utf-8');
    h.set('Cache-Control', 'no-store');
    h.set('Server-Timing', timing.join(', '));
    return new Response(JSON.stringify({ ok: true, id: String(cctvId), url: directUrl, alt: target }), { headers: h });
  }

  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));
  const internalRequest = new Request(signedUrl.toString(), {
    method: 'GET',
    headers: request.headers,
  });
  const tHls = Date.now();
  const response = await handleHls(internalRequest, signedUrl, env, cors);
  mark('playlist', tHls);
  mark('total', tStart);

  const responseHeaders = new Headers(response.headers);
  responseHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  responseHeaders.set('Pragma', 'no-cache');
  responseHeaders.set('X-KBS-Credential-Refresh', 'cctvPopup-auto');
  responseHeaders.set('Server-Timing', timing.join(', '));
  responseHeaders.set('X-KBS-Steps', timing.map(t => t.replace(/;desc="([^"]*)"/, '($1)').replace(';dur=', ' ') + 'ms').join(' · '));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}

// 부산 안전도시 CCTV: 브라우저 CORS 제한을 Worker에서 우회한다.
// 허용 호스트와 playlist 경로 형식을 고정해 임의 URL 프록시로 쓰이지 않게 한다.
function validateBusanSafeCityUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' &&
      u.hostname.toLowerCase() === 'safecity.busan.go.kr' &&
      !u.port && !u.username && !u.password &&
      /^\/playlist\/[A-Za-z0-9_+=-]{20,512}\/index\.m3u8$/i.test(u.pathname);
  } catch (_) {
    return false;
  }
}

// 해무관측소(KHOA)는 HTML에서 원본 직접 재생을 먼저 시도하고,
// CORS/네트워크 오류가 날 때에만 이 Worker 경로로 재시도한다.
function validateKhoaSeaFogUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' &&
      u.hostname.toLowerCase() === 'www.khoa.go.kr' &&
      !u.port && !u.username && !u.password &&
      /^\/SEAFOG\/[A-Za-z0-9_-]{8,128}\/hls\/khoa\/SeaFog_[A-Za-z0-9_-]{2,64}\/s\.m3u8$/i.test(u.pathname);
  } catch (_) {
    return false;
  }
}

async function handleFixedOriginHlsProxy(request, url, env, cors, provider) {
  if (!env.HLS_SECRET) {
    return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ ok: false, error: 'GET only' }, 405, cors);
  }

  const raw = url.searchParams.get('u') || '';
  const valid = provider === 'busan'
    ? validateBusanSafeCityUrl(raw)
    : validateKhoaSeaFogUrl(raw);
  if (!valid) {
    return json({
      ok: false,
      error: 'invalid_upstream_url',
      provider,
    }, 400, cors);
  }

  const target = new URL(raw).toString();
  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));
  const internalRequest = new Request(signedUrl.toString(), {
    method: 'GET',
    headers: request.headers,
  });
  const response = await handleHls(internalRequest, signedUrl, env, cors);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  headers.set('Pragma', 'no-cache');
  headers.set('X-CCTV-Proxy-Provider', provider);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// KBS 기상 CCTV(:12903): 브라우저 직접 재생이 실패할 때만 쓰는 폴백 경로.
function validateKbsWeatherUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' &&
      u.hostname.toLowerCase() === 'kbscctv.loomex.net' &&
      u.port === '12903' && !u.username && !u.password &&
      /^\/meteorological\/_definst_\/\d+_\d+\.stream\/playlist\.m3u8$/i.test(u.pathname);
  } catch (_) {
    return false;
  }
}

async function handleKbsWeather(request, url, env, cors) {
  if (!env.HLS_SECRET) return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'GET only' }, 405, cors);
  const raw = url.searchParams.get('u') || '';
  if (!validateKbsWeatherUrl(raw)) return json({ ok: false, error: 'invalid_kbs_weather_url' }, 400, cors);

  const target = new URL(raw).toString();
  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));
  const response = await handleHls(
    new Request(signedUrl.toString(), { method: 'GET', headers: request.headers }),
    signedUrl, env, cors
  );
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  headers.set('Pragma', 'no-cache');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// KBS HLS URL을 한 번 등록해 두고 직접 프록시하는 경로.
// 이 방식은 현재 토큰으로 재생하지만, 토큰 만료 후 자동 갱신하려면 cctvRequest URL을 사용해야 한다.
async function handleKbsDirect(request, url, env, cors) {
  if (!env.HLS_SECRET) return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'GET only' }, 405, cors);
  const raw = url.searchParams.get('u') || '';
  if (!validateKbsPlaylistUrl(raw)) return json({ ok: false, error: 'invalid_kbs_playlist_url' }, 400, cors);
  const targetUrl = new URL(raw);
  if (targetUrl.hostname.toLowerCase() === 'kbscctv-cache.loomex.net') {
    targetUrl.hostname = 'kakaocctv-cache.loomex.net';
  }
  const target = targetUrl.toString();
  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));
  const response = await handleHls(new Request(signedUrl.toString(), { method: 'GET', headers: request.headers }), signedUrl, env, cors);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  headers.set('Pragma', 'no-cache');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// 지정된 CCTV 서버(IP:1935) 안에서 스트림 ID와 chunklist 파일명이 달라도 자동 처리한다.
// 호스트/포트/경로 패턴을 고정해 임의 주소 프록시로 악용되지 않게 제한한다.
async function handleGenericTcpHls(request, url, env, cors) {
  if (!env.HLS_SECRET) return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'GET only' }, 405, cors);
  const raw = url.searchParams.get('u') || '';
  if (!validateGenericTcpHlsUrl(raw)) {
    return json({ ok: false, error: 'invalid_tcp_hls_url', allowedHost: '218.148.169.193-194:1935, 210.179.218.52:1935, 211.236.72.94:1935, 114.53.252.3·211.34.248.240·59.27.229.206·61.85.173.230·211.236.64.77:1935', pathPattern: '/live/{id}.stream/playlist.m3u8 | chunklist_{name}.m3u8' }, 400, cors);
  }
  const target = new URL(raw).toString();
  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));
  const response = await handleHls(new Request(signedUrl.toString(), { method: 'GET', headers: request.headers }), signedUrl, env, cors);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  headers.set('Pragma', 'no-cache');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* 경기도교통정보센터 CCTV(사용자 허용): 카메라를 누를 때 공개 팝업 페이지를 한 번 열어
   페이지가 내주는 영상 주소(120분 유효)를 받아 브라우저를 그 주소로 보낸다. 미리 받아 두거나 모으지 않는다. */
const GG_BASE = 'https://gits.gg.go.kr';
const GG_TTL_MS = 100 * 60 * 1000;
// 팝업 페이지가 내주는 gitsview 주소: 그대로 열면 영상(mp4)이 바로 나온다(팝업의 아이폰용 방식).
async function ggStreamUrl(id) {
  const key = 'GG:' + id;
  const hit = memGet(key);
  if (hit) return { url: hit, cached: true };
  const page = await fetchWithTimeout(`${GG_BASE}/web/popup/webCctvPopup.do?cctvId=${id}`, {
    headers: { 'User-Agent': UA, 'Referer': `${GG_BASE}/web/trafficInfo/webMapInfo.do?opt=3` },
  }, 12000);
  const html = await page.text();
  const m = html.match(/\/\/gitsview\.gg\.go\.kr\/\d+\/[^"'\s<>]+/);
  if (!m) throw new Error('popup_without_stream');
  const url = 'https:' + m[0];
  memSet(key, url, GG_TTL_MS / 1000);
  return { url, cached: false };
}
async function handleGg(request, url, cors, id, asJson) {
  try {
    const r = await ggStreamUrl(id);
    if (asJson) return json({ ok: true, id, host: safeHost(r.url), url: r.url, cached: r.cached }, 200, cors);
    const h = new Headers(cors);
    h.set('Location', r.url); h.set('Cache-Control', 'no-store');
    return new Response(null, { status: 302, headers: h });
  } catch (e) {
    return json({ ok: false, id, error: String(e?.message || e) }, 502, cors);
  }
}
// 경기도 CCTV 목록(번호/이름/경도/위도/…@…) → [[번호, 이름, 위도, 경도], …]. 6시간 메모리에 둔다.
async function handleGgList(cors) {
  let list = memGet('GG_LIST');
  if (!list) {
    const res = await fetchWithTimeout(`${GG_BASE}/web/map/webLoadCCTVData.do`, {
      headers: { 'User-Agent': UA, 'Referer': `${GG_BASE}/web/map/webMap.do?opt=3` },
    }, 15000);
    const text = await res.text();
    list = [];
    for (const row of text.split('@')) {
      const f = row.trim().split('/');
      if (f.length < 6 || !/^\d{1,6}$/.test(f[0])) continue;
      const lng = Number(f[f.length - 5]), lat = Number(f[f.length - 4]);
      if (!(lat > 33 && lat < 39 && lng > 124 && lng < 132)) continue;
      list.push([Number(f[0]), f.slice(1, -5).join('/').trim(), lat, lng]);
    }
    if (list.length < 100) return json({ ok: false, error: 'gg_list_empty', n: list.length }, 502, cors);
    memSet('GG_LIST', list, 6 * 3600);
  }
  const h = new Headers(cors);
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'public, max-age=21600');
  return new Response(JSON.stringify(list), { headers: h });
}

// 고양시 교통정보센터 CCTV 목록 → [[번호, 이름, 위도, 경도, 'live1/video16'], …]. 6시간 메모리에 둔다.
// 영상은 고양시 서버(its.goyang.go.kr/liveN/videoM.mp4)가 CORS를 열어 두어 지도에서 바로 재생한다.
async function handleGoyangList(cors) {
  let list = memGet('GOYANG_LIST');
  if (!list) {
    const res = await fetchWithTimeout('https://its.goyang.go.kr/api/traffic/cctvs', {
      headers: { 'User-Agent': UA, 'Referer': 'https://its.goyang.go.kr/cctv-info', 'Accept': 'application/json' },
    }, 15000);
    const body = await res.json().catch(() => null);
    list = [];
    for (const c of body?.data?.result || []) {
      const m = String(c.httpAddr || '').trim().match(/^https:\/\/its\.goyang\.go\.kr\/(live\d{1,2}\/video\d{1,4})\.mp4/);
      const lat = Number(c.yCrdn), lng = Number(c.xCrdn);
      if (!m || !(lat > 37 && lat < 38.2 && lng > 126.4 && lng < 127.2)) continue;
      list.push([Number(c.cctvMngmNmbr), String(c.cctvNm || '').trim(), lat, lng, m[1]]);
    }
    if (list.length < 50) return json({ ok: false, error: 'goyang_list_empty', n: list.length }, 502, cors);
    memSet('GOYANG_LIST', list, 6 * 3600);
  }
  const h = new Headers(cors);
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'public, max-age=21600');
  return new Response(JSON.stringify(list), { headers: h });
}

// 부산 안전ON(safecity.busan.go.kr) 재난감시(800)·교통정보(810) CCTV.
// 목록: [[이름들[], 위도, 경도, 영상키[], 구분], …]  (원본은 lat/lon 칸이 서로 바뀌어 있다)
// 영상: 2026-12-31쯤부터 안전ON 사이트는 :30443/play/hls/{cctv_cd}/index.m3u8 로 튼다(지도는 브라우저에서 직접 연다).
// PC(hls.js)에서는 :30443이 우리 사이트를 막아(403·CORS) 예전 /playlist/{키}/index.m3u8 을 /busan/play.m3u8 로 중계한다.
const BUSAN_BASE = 'https://safecity.busan.go.kr';
const BUSAN_KEY_RE = /^[A-Za-z0-9+/]{16,512}={0,2}$/;
let BUSAN_DROPPED = [];   // 목록에서 빠진 카메라와 이유(점검용)
async function handleBusanList(cors, why) {
  let list = memGet('BUSAN_LIST2');
  if (!list) {
    const res = await fetchWithTimeout(`${BUSAN_BASE}/iots/vmap/sensor_cctv2.do`, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json' },
    }, 15000);
    const body = await res.json().catch(() => null);
    list = []; BUSAN_DROPPED = [];
    for (const c of Array.isArray(body) ? body : []) {
      let a = Number(c.lat), b = Number(c.lon);
      const lat = Math.min(a, b), lng = Math.max(a, b);
      if (!(lat > 34.8 && lat < 35.5 && lng > 128.7 && lng < 129.5)) { BUSAN_DROPPED.push([c.sensor_name, c.gbcd, '좌표', c.lat, c.lon]); continue; }
      // cctv(옛 키)와 cctv_cd(새 번호, 예: 00-810-0083)는 같은 순서로 들어 있다
      const raw = String(c.cctv || '').replace(/\s+/g, '').split(','), cds = String(c.cctv_cd || '').replace(/\s+/g, '').split(',');
      const pairs = raw.map((k, i) => [k, /^\d{2}-\d{3}-\d{4}$/.test(cds[i] || '') ? cds[i] : '']).filter(p => BUSAN_KEY_RE.test(p[0]));
      const keys = pairs.map(p => p[0]), codes = pairs.map(p => p[1]);
      if (!keys.length) { BUSAN_DROPPED.push([c.sensor_name, c.gbcd, c.cctv ? '영상 주소 형식' : '영상 주소 없음', lat, lng, String(c.cctv || '').length]); continue; }
      const names = String(c.sensor_name || '').split(',').map(x => x.trim());
      list.push([names.slice(0, keys.length), lat, lng, keys, String(c.gbcd || ''), codes]);
    }
    if (list.length < 50) return json({ ok: false, error: 'busan_list_empty', n: list.length }, 502, cors);
    memSet('BUSAN_LIST2', list, 6 * 3600);
  }
  if (why) return json({ ok: true, count: list.reduce((o, x) => { o[x[4]] = (o[x[4]] || 0) + 1; return o; }, {}), dropped: BUSAN_DROPPED }, 200, cors);
  const h = new Headers(cors);
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'public, max-age=600');
  return new Response(JSON.stringify(list), { headers: h });
}
/* 부산교통정보서비스센터 스마트교차로: 교차로 목록(6시간)과, 누를 때만 그 교차로의 방면별 카메라(1시간)를 받아 준다. */
const BSITS = 'https://its.busan.go.kr/api-n/v1/bsits/user/sints';
const BSITS_HDR = { 'User-Agent': UA, 'Accept': 'application/json', 'Referer': 'https://its.busan.go.kr/traffic/smart' };
const BSITS_HLS = /^https:\/\/its-stream\d{1,2}\.busan\.go\.kr:8443\/rtplive\/[A-Za-z0-9_.-]{1,60}\.stream\/playlist\.m3u8$/;
async function handleBusanSmartList(cors) {
  let list = memGet('BSMART');
  if (!list) {
    const res = await fetchWithTimeout(BSITS, { headers: BSITS_HDR }, 15000);
    const body = await res.json().catch(() => null);
    list = (Array.isArray(body) ? body : []).filter(x => String(x.useFlag) !== '0' && /^I\d{6}$/.test(x.ixrId || ''))
      .map(x => [x.ixrId, String(x.ixrNm || '').trim(), Number(x.xcrdn), Number(x.ycrdn), String(x.areaCodeNm || '')])
      .filter(x => x[2] > 34.8 && x[2] < 35.5 && x[3] > 128.7 && x[3] < 129.5);
    if (list.length < 20) return json({ ok: false, error: 'smart_list_empty', n: list.length, status: res.status }, 502, cors);
    memSet('BSMART', list, 6 * 3600);
  }
  const h = new Headers(cors);
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'public, max-age=21600');
  return new Response(JSON.stringify(list), { headers: h });
}
async function handleBusanSmartCams(url, env, cors, id) {
  let cams = memGet('BSC:' + id);
  if (!cams) {
    const res = await fetchWithTimeout(`${BSITS}/${id}/cameras`, { headers: BSITS_HDR }, 12000);
    const body = await res.json().catch(() => null);
    cams = [];
    for (const c of Array.isArray(body) ? body : []) {
      const u = String(c.hlsAddr || '').trim();
      if (!BSITS_HLS.test(u)) continue;
      const fb = new URL('/hls', url.origin);
      fb.searchParams.set('u', u);
      if (env.HLS_SECRET) fb.searchParams.set('s', await hmacHex(env.HLS_SECRET, u));
      cams.push({ n: String(c.hmpgIstlLctn || c.istlLctn || '').trim(), o: Number(c.drct) || 0, d: Number(c.arrowDrct ?? c.cmraDrct), lat: Number(c.cmraXCrdn), lng: Number(c.cmraYCrdn), u, fb: fb.toString() });
    }
    cams.sort((a, b) => a.o - b.o);
    memSet('BSC:' + id, cams, 3600);
  }
  const h = new Headers(cors);
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'public, max-age=900');
  return new Response(JSON.stringify(cams), { headers: h });
}
// 안전ON 새 주소 :30443/play/hls/{cctv_cd}/index.m3u8 중계. 번호 형식만 받는다(아무 주소나 중계하지 않음).
const BUSAN_SESSION_KEY = 'BUSAN_HLS_SESSION';
const BUSAN_SESSION_TTL = 480;

async function getBusanHlsCookie(env, force = false) {
  if (!force) {
    const hit = memGet(BUSAN_SESSION_KEY);
    if (hit) return hit;
    if (env.STREAMS) {
      try {
        const kv = await env.STREAMS.get(BUSAN_SESSION_KEY);
        if (kv) {
          memSet(BUSAN_SESSION_KEY, kv, BUSAN_SESSION_TTL);
          return kv;
        }
      } catch (_) {}
    }
  }

  const res = await fetchWithTimeout('https://safecity.busan.go.kr/api/hls/session.do', {
    method: 'POST',
    headers: {
      'Origin': 'https://safecity.busan.go.kr',
      'Referer': 'https://safecity.busan.go.kr/',
      'Accept': 'application/json',
      'User-Agent': UA
    }
  }, 8000);

  if (!res.ok) throw new Error('busan_session_' + res.status);

  let setCookies = [];
  try {
    if (typeof res.headers.getSetCookie === 'function') {
      setCookies = res.headers.getSetCookie();
    }
  } catch (_) {}
  if (!setCookies.length) {
    const raw = res.headers.get('set-cookie') || '';
    setCookies = raw ? [raw] : [];
  }

  const cookie = setCookies.map(c => c.split(';')[0].trim()).filter(Boolean).join('; ');
  if (!cookie) throw new Error('busan_session_no_cookie');

  memSet(BUSAN_SESSION_KEY, cookie, BUSAN_SESSION_TTL);
  if (env.STREAMS) {
    try {
      await env.STREAMS.put(BUSAN_SESSION_KEY, cookie, { expirationTtl: BUSAN_SESSION_TTL });
    } catch (_) {}
  }
  return cookie;
}

const busanPrefetched = new Map();   // 이미 미리 받은 조각(memCache와 따로 둬 카메라 목록 캐시를 밀어내지 않게)
// 영상 조각은 처음 받을 때 하나에 1~3초씩 걸린다. 목록을 줄 때 끝쪽 3개를 쿠키와 함께 미리 받아 엣지 캐시(90초)에 둔다.
function prefetchBusanSegments(text, env, ctx, cookie) {
  // 플레이어는 끝에서 TARGETDURATION만큼 앞에서 시작한다. 1초짜리 조각이면 끝 5개, 4초짜리면 끝 3개가 필요하다.
  const target = Number((/#EXT-X-TARGETDURATION:(\d+)/.exec(text) || [])[1]) || 4;
  const durs = [...text.matchAll(/#EXTINF:([\d.]+)/g)].map(m => Number(m[1]));
  let count = 0;
  for (let sum = 0; count < durs.length && count < 6 && sum <= target; count++) sum += durs[durs.length - 1 - count];
  for (const line of text.split('\n').filter(l => /^https?:/.test(l)).slice(-Math.max(3, count))) {
    let seg = '';
    try { seg = new URL(line).searchParams.get('u') || ''; } catch {}
    if (!/\.ts$/i.test(seg) || Date.now() - (busanPrefetched.get(seg) || 0) < 80000) continue;
    if (busanPrefetched.size >= 500) busanPrefetched.delete(busanPrefetched.keys().next().value);
    busanPrefetched.set(seg, Date.now());
    ctx.waitUntil(safeFetch(seg, {
      headers: cookie ? { 'Accept-Encoding': 'identity', Cookie: cookie } : { 'Accept-Encoding': 'identity' },
      cf: { cacheEverything: true, cacheTtl: 90, cacheTtlByStatus: { '200-299': 90, '300-599': 0 } },
    }, env).then(({ res }) => {
      if (!res.ok) { busanPrefetched.delete(seg); return res.body?.cancel(); }
      return res.body?.pipeTo(new WritableStream());   // 끝까지 읽어야 캐시에 남는다
    }).catch(() => busanPrefetched.delete(seg)));
  }
}
async function handleBusanLive(request, url, env, ctx, cors) {
  if (!env.HLS_SECRET) return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  const cd = url.searchParams.get('cd') || '';
  if (!/^\d{2}-\d{3}-\d{4}$/.test(cd)) return json({ ok: false, error: 'invalid_busan_cd' }, 400, cors);

  let cookie;
  try {
    cookie = await getBusanHlsCookie(env, false);
  } catch (e) {
    return json({ ok: false, error: 'busan_session_failed', detail: String(e?.message || e) }, 502, cors);
  }

  const target = `${BUSAN_BASE}:30443/play/hls/${cd}/index.m3u8`;
  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));

  const headers = new Headers(request.headers);
  headers.set('Cookie', cookie);

  let response = await handleHls(new Request(signedUrl.toString(), { method: 'GET', headers }), signedUrl, env, cors);

  if (response.status === 403 || response.status === 502) {
    try {
      cookie = await getBusanHlsCookie(env, true);
      headers.set('Cookie', cookie);
      response = await handleHls(new Request(signedUrl.toString(), { method: 'GET', headers }), signedUrl, env, cors);
    } catch (_) {}
  }

  const out = new Headers(response.headers);
  out.set('Cache-Control', 'no-store');
  if (response.ok && request.method === 'GET' && /mpegurl/i.test(response.headers.get('content-type') || '')) {
    const body = await response.text();
    prefetchBusanSegments(body, env, ctx, cookie);
    return new Response(body, { status: response.status, statusText: response.statusText, headers: out });
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: out
  });
}
async function handleBusanPlay(request, url, env, cors) {
  if (!env.HLS_SECRET) return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  const k = (url.searchParams.get('k') || '').replace(/ /g, '+');
  let raw = '';
  try { raw = BUSAN_KEY_RE.test(k) ? atob(k) : ''; } catch {}
  if (!/^rtsp:\/\//.test(raw)) return json({ ok: false, error: 'invalid_busan_key' }, 400, cors);
  const target = `${BUSAN_BASE}/playlist/${k}/index.m3u8`;
  const signedUrl = new URL('/hls', url.origin);
  signedUrl.searchParams.set('u', target);
  signedUrl.searchParams.set('s', await hmacHex(env.HLS_SECRET, target));
  const response = await handleHls(new Request(signedUrl.toString(), { method: 'GET', headers: request.headers }), signedUrl, env, cors);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* ───────────────────────── 길찾기 API 중계 ─────────────────────────
 * 네이버 Directions 같은 API는 브라우저에서 직접 부르면 CORS로 막힌다.
 * 출퇴근 페이지가 보낸 요청을 정해진 API 주소로만 그대로 전달하고, 응답에 CORS 헤더를 붙여 돌려준다.
 * 아무 주소나 중계하는 공개 프록시가 되지 않도록 호스트를 고정하고, 전달할 헤더도 정해 둔다.
 */
const RELAY_HOSTS = new Set([
  'maps.apigw.ntruss.com',          // 네이버 클라우드 Maps (Directions 5/15)
  'naveropenapi.apigw.ntruss.com',  // 네이버 구 주소
  'apis-navi.kakaomobility.com',
  'apis.openapi.sk.com',
  'dapi.kakao.com',
  'openapi.its.go.kr',               // 출퇴근 페이지의 CCTV 주소 갱신
]);
const RELAY_HEADERS = [
  'x-ncp-apigw-api-key-id', 'x-ncp-apigw-api-key', 'authorization', 'appkey', 'content-type', 'accept',
];
const RELAY_ALLOW_HEADERS = 'Content-Type, Range, Authorization, appKey, x-ncp-apigw-api-key-id, x-ncp-apigw-api-key';

async function handleRelay(request, url, cors) {
  const target = url.searchParams.get('url') || '';
  let t;
  try { t = new URL(target); } catch { return json({ ok: false, error: 'invalid_url' }, 400, cors); }
  // 포트는 막되, ITS 오픈API의 공식 포트(9443)만 예외로 허용
  const portOk = !t.port || (t.hostname.toLowerCase() === 'openapi.its.go.kr' && t.port === '9443');
  if (t.protocol !== 'https:' || !RELAY_HOSTS.has(t.hostname.toLowerCase()) || t.username || t.password || !portOk) {
    return json({ ok: false, error: 'relay_host_not_allowed', host: t.hostname }, 403, cors);
  }
  const headers = new Headers();
  for (const name of RELAY_HEADERS) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  headers.set('User-Agent', UA);
  // 네이버 클라우드는 앱에 등록한 "Web 서비스 URL"과 요청 출처를 비교하므로 브라우저의 출처를 그대로 전달한다.
  const from = request.headers.get('Origin') || (() => { try { return new URL(request.headers.get('Referer') || '').origin; } catch { return ''; } })();
  if (from && /ntruss\.com$/i.test(t.hostname)) {
    headers.set('Referer', from + '/');
    headers.set('Origin', from);
  }
  const init = { method: request.method, headers, redirect: 'follow' };
  if (request.method === 'POST') {
    const body = await request.arrayBuffer();
    if (body.byteLength > 256 * 1024) return json({ ok: false, error: 'body_too_large' }, 413, cors);
    init.body = body;
  }
  let res;
  try {
    res = await fetchWithTimeout(t.toString(), init, 12000);
  } catch (e) {
    return json({ ok: false, error: 'relay_fetch_failed', detail: String(e?.message || e) }, 502, cors);
  }
  const out = new Headers(cors);
  out.set('Content-Type', res.headers.get('content-type') || 'application/json; charset=utf-8');
  out.set('Cache-Control', 'no-store');
  out.set('X-Relay-Upstream-Status', String(res.status));
  out.set('Access-Control-Expose-Headers', 'X-Relay-Upstream-Status');
  if (res.ok) return new Response(res.body, { status: res.status, headers: out });
  // 실패하면 원인을 알 수 있게 원본 응답 내용과 관련 헤더를 함께 돌려준다(키 값은 포함하지 않음).
  const text = (await res.text()).slice(0, 1500);
  const hint = {};
  for (const k of ['www-authenticate', 'x-ncp-trace-id', 'x-ncp-error-code', 'x-error-code']) {
    const v = res.headers.get(k);
    if (v) hint[k] = v;
  }
  out.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify({ relay: true, upstreamStatus: res.status, upstreamHost: t.hostname, body: text, headers: hint, sentOrigin: from || null }), { status: res.status, headers: out });
}

/* ───────────────────────── /debug ───────────────────────── */

async function handleDebug(url, env, cors) {
  if (
    !env.DEBUG_TOKEN ||
    !safeEqual(url.searchParams.get('t'), env.DEBUG_TOKEN)
  ) {
    return json({
      ok: false,
      error: 'forbidden',
    }, 403, cors);
  }

  const cctvId = (
    url.searchParams.get('cctvId') || ''
  ).trim();

  if (!ID_RE.test(cctvId)) {
    return json({
      ok: false,
      error: 'Invalid CCTV ID',
    }, 400, cors);
  }

  const probeOrigin =
    url.searchParams.get('origin') || '';

  // KV 진단을 먼저 수행
  const kv = await resolveFromKv(
    env,
    cctvId,
    probeOrigin
  );

  // KV가 성공하면 UTIC API를 호출하지 않는다.
  if (kv.ok) {
    return json({
      version: VERSION,
      ok: true,
      resolver: 'CLOUDFLARE_KV',
      cctvId,
      host: safeHost(kv.upstream),
      https: kv.https,
      acao: kv.acao,
    }, 200, cors);
  }

  if (!env.UTIC_OPEN_DATA_KEY) {
    return json({
      version: VERSION,
      ok: false,
      kvError: kv.error,
      error: 'UTIC API key is not configured',
    }, 500, cors);
  }

  const r = await resolveAll(
    env,
    cctvId,
    probeOrigin
  );

  const { info, ...rest } = r;

  return json({
    version: VERSION,
    kvError: kv.error,
    ...rest,
    cctv: info
      ? makeInfoDiagnostic(info)
      : null,
  }, 200, cors);
}

/* ───────────────────────── 진입점 ───────────────────────── */


/* ───────────────────────── ITS 영상 주소 캐시 (/its/{번호}.m3u8) ─────────────────────────
 * ITS(cctvsec.ktict.co.kr) 영상 주소에는 시간이 지나면 만료되는 인증값이 들어 있어서, 페이지가 열 때마다
 * ITS 오픈API로 최신 주소를 받아야 했다(1~2초 대기). 워커가 최신 주소를 KV에 들고 있다가
 * 고정 주소 /its/{카메라번호}.m3u8 요청을 받으면 그 주소로 바로 넘겨준다(302).
 * - 저장본이 40분 넘었으면 그때 ITS에서 다시 받는다(지역 한 번에, all/its/ex 동시에).
 * - 크론(출퇴근 시간대 30분마다)으로 미리 받아 두어 첫 요청도 기다리지 않게 한다.
 * - KV 쓰기는 지역 묶음 하나(its:map:v1)만, 갱신할 때 1번 → 하루 수십 번 수준.
 */
const ITS_KEY_DEFAULT = 'f9565bfc1f2b4a68a26c48120f5c27b3';   // 사이트 코드에도 공개된 키(환경변수 ITS_KEY가 있으면 그걸 사용)
const ITS_DEFAULT_BBOX = [129.0, 129.6, 35.2, 35.8];          // 울산 일대(출퇴근 카메라)
const ITS_MAP_KEY = 'its:map:v1';
const ITS_FRESH_SEC = 40 * 60;
let itsRefreshing = null;

function itsIdOf(u) { const m = String(u || '').match(/^https?:\/\/cctvsec\.ktict\.co\.kr\/(\d+)\//i); return m ? m[1] : null; }

async function itsFetchBox(env, [minX, maxX, minY, maxY]) {
  const key = env.ITS_KEY || ITS_KEY_DEFAULT;
  const out = {};
  let ok = false, quota = false;
  await Promise.all(['all', 'its', 'ex'].map(async type => {
    try {
      const u = `https://openapi.its.go.kr:9443/cctvInfo?apiKey=${encodeURIComponent(key)}&type=${type}&cctvType=1&minX=${minX}&maxX=${maxX}&minY=${minY}&maxY=${maxY}&getType=json`;
      const r = await fetchWithTimeout(u, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } }, 9000);
      const text = await r.text();
      if (/초과|exceed|quota|limit/i.test(text) || r.status === 429) { quota = true; return; }
      let j = null; try { j = JSON.parse(text); } catch (_) { return; }
      let data = j && j.response && j.response.data;
      if (data == null && j && j.response && Number(j.response.datacount) === 0) data = [];
      if (data && !Array.isArray(data)) data = [data];
      if (!Array.isArray(data)) return;
      ok = true;
      for (const x of data) {
        const id = itsIdOf(x && x.cctvurl);
        if (id && !out[id]) out[id] = { u: String(x.cctvurl).replace(/^http:/i, 'https:'), n: x.cctvname || '', y: +x.coordy || 0, x: +x.coordx || 0 };
      }
    } catch (_) {}
  }));
  return { ok, quota, map: out };
}

async function itsLoadMap(env) {
  const mem = memGet(ITS_MAP_KEY);
  if (mem) return mem;
  if (!env.STREAMS) return null;
  try {
    const v = await env.STREAMS.get(ITS_MAP_KEY, 'json');
    if (v && v.at) { memSet(ITS_MAP_KEY, v, 60); return v; }
  } catch (_) {}
  return null;
}

async function itsRefreshMap(env, extraBoxes = []) {
  if (itsRefreshing) return itsRefreshing;
  if (memGet('ITS_FAIL')) throw new Error('ITS 접속이 방금 실패했어요');   // 실패 뒤 2분은 기다리지 않는다
  itsRefreshing = (async () => {
    const prev = (await itsLoadMap(env)) || { at: 0, map: {} };
    const boxes = [ITS_DEFAULT_BBOX, ...extraBoxes];
    const results = await Promise.all(boxes.map(b => itsFetchBox(env, b)));
    if (!results.some(r => r.ok)) {
      const e = new Error(results.some(r => r.quota) ? 'ITS API 할당량 초과' : 'ITS 목록을 받지 못했어요');
      e.quota = results.some(r => r.quota);
      memSet('ITS_FAIL', 1, 120);
      throw e;
    }
    const map = {};
    // 지난번 목록 중 이번 기본 지역에 없던 것(지역 밖 카메라)은 남겨 두고, 새로 받은 것으로 덮는다
    for (const [k, v] of Object.entries(prev.map || {})) if (v && v.extra) map[k] = v;
    results.forEach((r, i) => { for (const [k, v] of Object.entries(r.map)) map[k] = i ? { ...v, extra: 1 } : v; });
    const next = { at: Date.now(), map };
    memSet(ITS_MAP_KEY, next, 60);
    if (env.STREAMS) { try { await env.STREAMS.put(ITS_MAP_KEY, JSON.stringify(next), { expirationTtl: 24 * 3600 }); } catch (_) {} }
    return next;
  })().finally(() => { itsRefreshing = null; });
  return itsRefreshing;
}

async function handleItsCam(request, url, env, ctx, cors) {
  const m = url.pathname.match(/^\/its\/(\d{1,7})(?:\.(m3u8|json))?$/);
  if (!m) return json({ ok: false, error: 'invalid_its_id' }, 400, cors);
  const id = m[1];
  const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'));
  const force = url.searchParams.get('fresh') === '1';
  const t0 = Date.now();
  let src = 'cache';
  let data = await itsLoadMap(env);
  const age = data ? (Date.now() - data.at) / 1000 : Infinity;
  let hit = data && data.map && data.map[id];
  // 방금 찾아봤는데 없던 카메라는 10분 동안 다시 조회하지 않는다(ITS 호출 낭비 방지)
  if (!hit && !force && memGet('ITS_MISS:' + id)) return json({ ok: false, error: 'its_camera_not_found', id, cached: true }, 404, cors);
  try {
    if (force || !hit || age > ITS_FRESH_SEC) {
      // 지역 밖 카메라면 카메라 주변도 같이 조회
      const extra = (!hit && Number.isFinite(lat) && Number.isFinite(lng) && lat && lng) ? [[lng - 0.03, lng + 0.03, lat - 0.03, lat + 0.03]] : [];
      if (!force && hit && age <= ITS_FRESH_SEC * 3) {
        // 조금 지난 정도면 기다리지 않고 저장본으로 넘기고, 뒤에서 갱신
        ctx.waitUntil(itsRefreshMap(env, extra).catch(() => {}));
        src = 'stale';
      } else {
        data = await itsRefreshMap(env, extra);
        hit = data.map[id];
        src = 'its';
      }
    }
  } catch (e) {
    if (!hit) return json({ ok: false, error: e.quota ? 'its_quota' : 'its_fetch_failed', message: e.message }, 502, cors);
    src = 'stale-error';
  }
  if (!hit) { memSet('ITS_MISS:' + id, 1, 600); return json({ ok: false, error: 'its_camera_not_found', id }, 404, cors); }
  // .json: 주소만 돌려준다(hls.js는 다른 출처로 넘겨받으면 CORS 출처가 null 이 돼서, 주소를 받아 직접 연다)
  if (m[2] === 'json') {
    return json({ ok: true, id, url: hit.u, name: hit.n, source: src, age: Math.round((Date.now() - ((data && data.at) || Date.now())) / 1000) }, 200, cors);
  }
  const h = new Headers(cors);
  h.set('Location', hit.u);
  h.set('Cache-Control', 'no-store');
  h.set('X-ITS-Source', src);
  h.set('Server-Timing', `its;dur=${Date.now() - t0};desc="${src}"`);
  return new Response(null, { status: 302, headers: h });
}

/* 카카오맵 CCTV(사용 허락 받음): 카메라 번호로 최신 영상 주소를 받는다.
 * /kakao/{번호}.json → { ok, url, vod }  /  /kakao/{번호}.m3u8 → 302
 * 실시간(liveUrl)이 없는 카메라(대전 등)는 최근 녹화 클립(vodUrl, mp4)을 주고 vod: true 로 알린다.
 * 주소 인증값이 짧게 유효해서 60초만 다시 쓴다. ?fresh=1 이면 새로 받는다. */
async function handleKakaoCam(url, cors) {
  const m = url.pathname.match(/^\/kakao\/(\d{1,7})\.(m3u8|json)$/);
  if (!m) return json({ ok: false, error: 'invalid_kakao_id' }, 400, cors);
  const id = m[1], ck = 'KAKAO:' + id;
  let live = url.searchParams.get('fresh') === '1' ? null : memGet(ck), vod = false;
  if (live && live.startsWith('vod:')) { vod = true; live = live.slice(4); }
  if (!live) {
    const r = await fetch(`https://map.kakao.com/api/cctvs/url/${id}`, { headers: { Accept: 'application/json' } });
    const j = await r.json().catch(() => null);
    const u = j && (j.liveUrl || j.vodUrl);
    vod = !!(j && !j.liveUrl && j.vodUrl);
    let okHost = false; try { okHost = new URL(u).hostname === 'cctvsec.ktict.co.kr'; } catch (_) {}
    if (!r.ok || !okHost) return json({ ok: false, error: 'kakao_no_url', status: r.status, message: j && j.status && j.status.message }, 502, cors);
    live = String(u).replace(/^http:/i, 'https:');
    memSet(ck, (vod ? 'vod:' : '') + live, 60);
  }
  if (m[2] === 'json') return json({ ok: true, id, url: live, vod }, 200, cors);
  const h = new Headers(cors);
  h.set('Location', live);
  h.set('Cache-Control', 'no-store');
  return new Response(null, { status: 302, headers: h });
}

// 제주시 재난 CCTV(하천·월파·적설): 공식 페이지가 카메라를 누를 때 하는 요청을 그대로 해서 새 영상 주소를 받는다
// /jejusi/10020.json → { ok, url: https://stream-bangjae1.jejusi.go.kr/live/10020/playlist.m3u8?uid=… }
const JEJUSI_PAGE = 'https://www.jejusi.go.kr/bangjae/realcctvHls/riverHlsCctv.do';
async function handleJejusiCam(id, cors) {
  let ses = memGet('JEJUSI_SES');
  for (let i = 0; i < 2; i++) {
    if (!ses) {
      const r = await fetchWithTimeout(JEJUSI_PAGE, { headers: { 'User-Agent': UA, 'Accept': 'text/html' } }, 12000);
      const html = await r.text();
      const meta = n => (html.match(new RegExp(`<meta[^>]*name="${n}"[^>]*content="([^"]+)"`)) || [])[1];
      ses = { token: meta('_csrf'), header: meta('_csrf_header'), cookie: r.headers.getSetCookie().map(x => x.split(';')[0]).join('; ') };
      if (!r.ok || !ses.token || !ses.header) return json({ ok: false, error: 'jejusi_page', status: r.status, blocked: /firewall/i.test(html) }, 502, cors);
      memSet('JEJUSI_SES', ses, 600);
    }
    const r = await fetchWithTimeout('https://www.jejusi.go.kr/bangjae/realcctvHls/getHlsCctvUrlAjax.ajax', {
      method: 'POST', body: `point_id=${id}`,
      headers: { 'User-Agent': UA, 'Referer': JEJUSI_PAGE, 'Cookie': ses.cookie, [ses.header]: ses.token, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
    }, 12000);
    const j = await r.json().catch(() => null);
    if (j && /^https:\/\/stream-bangjae\d?\.jejusi\.go\.kr\//.test(j.hlsUrl || '')) return json({ ok: true, id, url: j.hlsUrl }, 200, cors);
    ses = null;   // 로그인 정보가 만료됐으면 한 번만 새로 받는다
    if (i) return json({ ok: false, error: 'jejusi_no_url', status: r.status }, 502, cors);
  }
}
/* 제주교통정보센터 CCTV
 * /jeju/{STRM_RTSP_ADDR}.m3u8 → 키를 새로 받아 재생목록 하나를 준다. 그 안의 주소는 서명된 /hls 중계라 재생 중에는 키를 다시 받지 않는다.
 * /jeju/{STRM_RTSP_ADDR}.json → 최신 원본 주소(디버그용) */
async function jejuStreamUrl(id) {
  const r = await fetchWithTimeout('https://www.jejuits.go.kr/jido/streamUrl.do', {
    method: 'POST', body: `DEVICE_ID=${id}`,
    headers: { 'User-Agent': UA, 'Origin': 'https://www.jejuits.go.kr', 'Referer': 'https://www.jejuits.go.kr/main/mainView.do', 'Accept': 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
  }, 12000);
  const t = await r.text(); let u = ''; try { u = JSON.parse(t); } catch (_) {}
  try { const x = new URL(u); if (x.protocol === 'https:' && /^media\d*\.jejuits\.go\.kr$/.test(x.hostname) && x.port === '7001' && x.pathname.toLowerCase() === `/hls/${id}.m3u8`) return { url: x.toString() }; } catch (_) {}
  return { status: r.status, blocked: /firewall/i.test(t), message: typeof u === 'string' ? u.slice(0, 40) : '' };
}
async function handleJejuCam(id, ext, url, env, cors, colo) {
  let s = await jejuStreamUrl(id).catch(e => ({ status: 599, message: String(e?.message || e).slice(0, 60) }));
  if (!s.url && s.status >= 500) s = await jejuStreamUrl(id).catch(e => ({ status: 599, message: String(e?.message || e).slice(0, 60) }));   // 첫 연결이 끊기는 일이 있어 한 번만 더
  if (!s.url) return json({ ok: false, error: 'jeju_no_url', ...s, colo }, 502, cors);
  if (ext === 'json') return json({ ok: true, id, url: s.url }, 200, { ...cors, 'Cache-Control': 'no-store' });
  if (!env.HLS_SECRET) return json({ ok: false, error: 'HLS_SECRET is not configured' }, 500, cors);
  return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000\n${await proxied(url.origin, env, s.url)}\n`,
    { headers: { ...cors, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' } });
}

// 크론: 출퇴근 시간대에 30분마다 미리 받아 둔다(wrangler.toml 의 [triggers])
async function handleScheduled(env) {
  try { await itsRefreshMap(env); } catch (_) {}
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = makeCors(request, env);

    const isRelay = url.pathname === '/' || url.pathname === '/relay';
    if (isRelay) cors['Access-Control-Allow-Headers'] = RELAY_ALLOW_HEADERS;
    if (isRelay && url.searchParams.has('url')) cors['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: cors,
      });
    }

    if (url.pathname !== '/health' && !isRequestOriginAllowed(request, env)) {
      return json({
        ok: false,
        error: 'origin_not_allowed',
      }, 403, cors);
    }

    if (isRelay && url.searchParams.has('url') && isRequestOriginAllowed(request, env)) {
      if (!['GET', 'POST'].includes(request.method)) return json({ ok: false, error: 'GET or POST only' }, 405, cors);
      return await handleRelay(request, url, cors);
    }

    if (
      request.method !== 'GET' &&
      request.method !== 'HEAD'
    ) {
      return json({
        ok: false,
        error: 'GET only',
      }, 405, cors);
    }

    try {
      if (url.pathname === '/health') {
        return json({
          ok: true,
          service: 'UTIC CCTV Proxy',
          version: VERSION,
          hlsPerformance: { playlistEdgeTtlSeconds: 2, segmentEdgeTtlSeconds: 90 },
          tcpHlsProxy: '218.148.169.193-194:1935, 210.179.218.52:1935, 211.236.72.94:1935, 114.53.252.3·211.34.248.240·59.27.229.206·61.85.173.230·211.236.64.77:1935',
          strictOrigin: String(env.STRICT_ORIGIN || '') === '1',
          memoryCacheEntries: memCache.size,
          specialEndpoint: '/special-cctv/64.m3u8',
          specialEndpoints: Object.keys(SPECIAL_CCTV_STREAMS).map(id => `/special-cctv/${id}.m3u8`),
          kbsAutoEndpoint: '/kbs/{id}.m3u8',
          jejuEndpoint: '/jeju/{STRM_RTSP_ADDR}.m3u8 · .json (제주교통정보센터)',
          itsCachedEndpoint: '/its/{ktict 카메라번호}.m3u8 (302 → 최신 ITS 주소)',
          kbsCredentialRenewal: 'KBS cctvPopup input#url auto-discovery',
          kbsCredentialCacheSeconds: KBS_API_STATE_TTL_SECONDS,
          kbsLegacyApiParameter: 'ignored; current popup-issued cctvRequest is discovered automatically',
          kbsDirectEndpoint: '/kbs/direct.m3u8?u=<encoded current HLS URL>',
          genericTcpHlsEndpoint: '/tcp-hls?u=<encoded original URL>',
          corsHlsEndpoints: [
            '/busan-safecity.m3u8?u=<encoded safecity.busan.go.kr playlist URL>',
            '/khoa-seafog.m3u8?u=<encoded www.khoa.go.kr SEAFOG playlist URL>',
          ],
          resolvers: [
            'CLOUDFLARE_KV',
            'MANUAL_MAP',
            'MOVIE_FIELD',
            'OFFICIAL_PAGE',
            'MOVIE_WOWZA',
            'BUSAN_ITS(opt-in)',
          ],
          kv: {
            binding: 'STREAMS',
            configured: Boolean(env.STREAMS),
          },
        }, 200, cors);
      }

      if (url.pathname.startsWith('/kakao/')) return await handleKakaoCam(url, cors);
      // /vurix/192871/100023.m3u8 → 확장자 없는 재생목록(59.8.86.94:8080)을 /tcp-hls와 같은 방식으로 중계
      const vurix = url.pathname.match(/^\/vurix\/(\d{1,8})\/(\d{1,8})\.m3u8$/);
      if (vurix) {
        const t = new URL('/tcp-hls', url.origin); t.searchParams.set('u', `http://59.8.86.94:8080/media/api/v1/hls/vurix/${vurix[1]}/${vurix[2]}/0/0`);
        return await handleGenericTcpHls(request, t, env, cors);
      }
      const jejusiMatch = url.pathname.match(/^\/jejusi\/([A-Za-z0-9_-]{1,30})\.json$/);
      if (jejusiMatch) return await handleJejusiCam(jejusiMatch[1], cors);
      const jejuMatch = url.pathname.match(/^\/jeju\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(m3u8|json)$/i);
      if (jejuMatch) return await handleJejuCam(jejuMatch[1].toLowerCase(), jejuMatch[2].toLowerCase(), url, env, cors, request.cf?.colo || '');
      if (url.pathname.startsWith('/its/')) {
        return await handleItsCam(request, url, env, ctx, cors);
      }

      if (url.pathname === '/stream') {
        return await handleStream(
          request,
          url,
          env,
          ctx,
          cors
        );
      }

      if (url.pathname === '/hls') {
        const t0 = Date.now();
        return withTiming(t0, await handleHls(
          request,
          url,
          env,
          cors
        ), 'proxy');
      }

      const specialCctvMatch = url.pathname.match(/^\/special-cctv\/(\d+)\.m3u8$/);
      if (specialCctvMatch) {
        return await handleSpecialCctv(
          request,
          url,
          env,
          cors,
          specialCctvMatch[1]
        );
      }

      const kbsCctvMatch = url.pathname.match(/^\/kbs\/(\d+)\.(m3u8|json)$/);
      if (kbsCctvMatch) {
        return await handleKbsCctv(
          request,
          url,
          env,
          cors,
          kbsCctvMatch[1],
          kbsCctvMatch[2] === 'json'
        );
      }

      if (url.pathname === '/kbs/direct.m3u8') {
        return await handleKbsDirect(request, url, env, cors);
      }

      const ggMatch = url.pathname.match(/^\/gg\/(\d{1,6})\.(mp4|json)$/);
      if (ggMatch) return await handleGg(request, url, cors, ggMatch[1], ggMatch[2] === 'json');
      if (url.pathname === '/gg/list.json') return await handleGgList(cors);
      if (url.pathname === '/goyang/list.json') return await handleGoyangList(cors);
      if (url.pathname === '/busan/list.json') return await handleBusanList(cors, url.searchParams.has('why'));
      if (url.pathname === '/busan/smart.json') return await handleBusanSmartList(cors);
      const smartMatch = url.pathname.match(/^\/busan\/smart\/(I\d{6})\.json$/);
      if (smartMatch) return await handleBusanSmartCams(url, env, cors, smartMatch[1]);
      if (url.pathname === '/busan/play.m3u8') return await handleBusanPlay(request, url, env, cors);
      if (url.pathname === '/busan/live.m3u8') return await handleBusanLive(request, url, env, ctx, cors);

      if (url.pathname === '/tcp-hls') {
        return await handleGenericTcpHls(request, url, env, cors);
      }

      if (url.pathname === '/busan-safecity.m3u8') {
        return await handleFixedOriginHlsProxy(request, url, env, cors, 'busan');
      }

      if (url.pathname === '/khoa-seafog.m3u8') {
        return await handleFixedOriginHlsProxy(request, url, env, cors, 'khoa');
      }
      
      if (url.pathname === '/kbs-weather.m3u8') {
        return await handleKbsWeather(request, url, env, cors);
      }

      if (url.pathname === '/debug') {
        return await handleDebug(
          url,
          env,
          cors
        );
      }

      return json({
        ok: false,
        error: 'Unknown endpoint',
      }, 404, cors);

    } catch (error) {
      console.error('[UTIC CCTV PROXY]', error);

      return json({
        ok: false,
        stage: 'INTERNAL',
        error: error?.message || 'internal error',
      }, 500, cors);
    }
  },
};
