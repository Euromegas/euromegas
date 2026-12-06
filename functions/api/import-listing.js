// Cloudflare Pages Function: GET /api/import-listing?url=<ссылка на объявление>
// Достаёт данные объявления (OLX.ua, DOM.RIA и добавленные вами домены) для карточки недвижимости.
//
// Защита:
//  • только http: / https:, без логина в адресе, только стандартные порты 80/443;
//  • SSRF: блокируются localhost, *.local/*.internal, одиночные имена, loopback и частные/служебные диапазоны IPv4/IPv6
//    (в том числе замаскированные: десятичные, шестнадцатеричные, IPv4-mapped IPv6);
//  • по умолчанию разрешены только olx.ua и dom.ria.com. Дополнительные домены: IMPORT_ALLOWED_HOSTS="a.com,b.com";
//    любой публичный домен: IMPORT_ALLOW_ANY=1 (проверки SSRF остаются);
//  • редиректы обрабатываются вручную, каждый переход проверяется заново (до 4);
//  • таймаут каждого запроса и общий лимит времени, лимит размера ответа;
//  • доступ только с ключом владельца (OWNER_SECRET_KEY, резерв OWNER_KEY) и защитой от перебора.
//
// Разбор в четыре уровня: 1) application/ld+json  2) встроенные JSON (__NEXT_DATA__, window.__…__ , application/json)
//                          3) meta / OpenGraph      4) текст страницы (только как запасной вариант).
// Коды: 200 · 400 неверная ссылка · 401 нет ключа · 403 неверный ключ/домен · 404 объявление не найдено · 415 не HTML
//       422 данные не найдены · 429 лимит источника/блокировка · 502 источник недоступен/блокирует · 504 таймаут.
// Вёрстка площадок меняется: структура встроенных данных проверена на примерах, а не на живых сайтах.

const MAX_HTML = 2000000;
const HOP_TIMEOUT_MS = 9000;
const TOTAL_BUDGET_MS = 20000;
const MAX_HOPS = 4;
const DEFAULT_HOSTS = ['olx.ua', 'dom.ria.com'];
const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const FAIL_DELAY_MS = 1500;
const memFails = new Map();

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- SSRF ----------------
function ipv4Parts(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n >= 0 && n <= 255) ? p : null;
}
function blockedIPv4(p) {
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}
export function isBlockedHost(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.includes(':')) return true; // любые IPv6-адреса: закрыты целиком (в т.ч. ::1, fc00::/7, fe80::/10, ::ffff:a.b.c.d)
  const v4 = ipv4Parts(h);
  if (v4) return blockedIPv4(v4);
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}$/i.test(h)) return true; // нестандартные формы IP (десятичные, 0x…, восьмеричные)
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa') || h.endsWith('.intranet')) return true;
  if (!h.includes('.')) return true;
  return false;
}
function allowedHosts(env) {
  return DEFAULT_HOSTS.concat(String((env && env.IMPORT_ALLOWED_HOSTS) || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}
export function validateTargetUrl(raw, env = {}) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { return { ok: false, error: 'bad_url' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'bad_protocol' };
  if (url.username || url.password) return { ok: false, error: 'credentials_not_allowed' };
  if (url.port && !((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80'))) return { ok: false, error: 'port_not_allowed' };
  if (isBlockedHost(url.hostname)) return { ok: false, error: 'host_blocked' };
  const h = url.hostname.toLowerCase();
  if (!(env && String(env.IMPORT_ALLOW_ANY) === '1') && !allowedHosts(env).some((d) => h === d || h.endsWith('.' + d))) return { ok: false, error: 'host_not_allowed' };
  return { ok: true, url };
}

// ---------------- защита ключа ----------------
async function digest(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))); }
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
async function getFails(ip) {
  let n = memFails.get(ip) || 0;
  try {
    const hit = await caches.default.match(new Request('https://lock.euromegas.invalid/' + encodeURIComponent(ip)));
    if (hit) n = Math.max(n, parseInt(await hit.text(), 10) || 0);
  } catch (e) { /* ignore */ }
  return n;
}
async function setFails(ip, n) {
  memFails.set(ip, n);
  try {
    await caches.default.put(new Request('https://lock.euromegas.invalid/' + encodeURIComponent(ip)),
      new Response(String(n), { headers: { 'Cache-Control': 'public, max-age=' + LOCK_SECONDS } }));
  } catch (e) { /* ignore */ }
}

// ---------------- сеть ----------------
class FetchError extends Error {
  constructor(code, status, extra) { super(code); this.code = code; this.status = status; this.extra = extra || {}; }
}
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'uk-UA,uk;q=0.9,ru;q=0.7,en;q=0.5',
};

async function readLimited(res) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < MAX_HTML) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  try { await reader.cancel(); } catch { /* ignore */ }
  const all = new Uint8Array(Math.min(total, MAX_HTML));
  let off = 0;
  for (const c of chunks) { const take = Math.min(c.length, all.length - off); all.set(c.subarray(0, take), off); off += take; if (off >= all.length) break; }
  return all;
}
function decodeBody(bytes, contentType) {
  let label = /charset=([\w-]+)/i.exec(contentType || '');
  let enc = label ? label[1] : '';
  if (!enc) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    const m = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head);
    enc = m ? m[1] : 'utf-8';
  }
  try { return new TextDecoder(enc).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

export async function fetchHtml(startUrl, env, fetchImpl = fetch) {
  let url = startUrl;
  const started = Date.now();
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (Date.now() - started > TOTAL_BUDGET_MS) throw new FetchError('timeout', 504);
    let res;
    try {
      res = await fetchImpl(url.toString(), { redirect: 'manual', headers: BROWSER_HEADERS, signal: AbortSignal.timeout(HOP_TIMEOUT_MS) });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new FetchError('timeout', 504);
      throw new FetchError('network_error', 502);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('Location');
      if (!loc || hop === MAX_HOPS) throw new FetchError(loc ? 'too_many_redirects' : 'bad_redirect', 502);
      const v = validateTargetUrl(new URL(loc, url).toString(), env);
      if (!v.ok) throw new FetchError('redirect_blocked', 502, { reason: v.error });
      url = v.url;
      continue;
    }
    if (res.status === 403 || res.status === 401) throw new FetchError('upstream_forbidden', 502);
    if (res.status === 429) throw new FetchError('rate_limited', 429, { retryAfter: res.headers.get('Retry-After') || '' });
    if (res.status === 404 || res.status === 410) throw new FetchError('listing_not_found', 404);
    if (res.status >= 500) throw new FetchError('upstream_error', 502);
    if (!res.ok) throw new FetchError('upstream_status_' + res.status, 502);
    const ct = res.headers.get('Content-Type') || '';
    if (ct && !/html|xml|text\/plain/i.test(ct)) throw new FetchError('not_html', 415);
    return { html: decodeBody(await readLimited(res), ct), finalUrl: url.toString() };
  }
  throw new FetchError('too_many_redirects', 502);
}

// ---------------- нормализация ----------------
const SPACES = /[\u00a0\u202f\u2009\u2007\u2008\u200a\s]/g;
export function currencyOf(s) {
  const c = String(s || '').toLowerCase();
  if (/\$|usd|us\s?dollar|долар|дол\b|у\.?\s?о\.?(?![а-яa-z])/.test(c)) return 'USD';
  if (/€|eur|євро|евро/.test(c)) return 'EUR';
  if (/₴|грн|uah|гривн/.test(c)) return 'UAH';
  return '';
}
function parseAmount(chunk) {
  let t = String(chunk).replace(SPACES, '');
  const hasC = t.includes(','), hasD = t.includes('.');
  if (hasC && hasD) {
    const dec = t.lastIndexOf(',') > t.lastIndexOf('.') ? ',' : '.';
    const thou = dec === ',' ? '.' : ',';
    t = t.split(thou).join('').replace(dec, '.');
  } else if (hasC || hasD) {
    const sep = hasC ? ',' : '.';
    const parts = t.split(sep);
    if (parts.length > 2) t = parts.join('');
    else if (parts[1].length === 3 && parts[0].length >= 1 && parts[0].length <= 3 && parts[0] !== '0') t = parts.join('');
    else t = parts[0] + '.' + parts[1];
  }
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : NaN;
}
// Принимает число, строку ("55 000 $", "1.234,56 грн") или объект {value|amount, currency}
export function normalizePrice(input, hintCurrency = '') {
  if (input == null || input === '') return null;
  if (typeof input === 'object') {
    const v = input.value ?? input.amount ?? input.displayValue ?? input.price ?? input.label;
    const cur = currencyOf(input.currency || input.currencyCode || input.priceCurrency || '') || hintCurrency || currencyOf(input.label || input.displayValue || '');
    return normalizePrice(v, cur);
  }
  if (typeof input === 'number') {
    return Number.isFinite(input) && input > 0 && input < 1e12 ? { amount: input, currency: hintCurrency || '', raw: String(input) } : null;
  }
  const raw = String(input);
  const m = /\d[\d\s\u00a0\u202f\u2009.,]*\d|\d/.exec(raw);
  if (!m) return null;
  const amount = parseAmount(m[0]);
  if (!(amount > 0) || amount >= 1e12) return null;
  return { amount, currency: currencyOf(raw) || hintCurrency || '', raw: raw.trim().slice(0, 60) };
}

const IMG_EXT = /\.(jpe?g|png|webp|avif)(\?|$|;)/i;
const IMG_HOST = /(olxcdn|riastatic|apollo|cdn|img|photo|image|static|media)/i;
const IMG_BAD = /(logo|sprite|icon|avatar|favicon|pixel|placeholder|blank|1x1|\.svg|\.gif|banner|badge)/i;
export function collectPhotos(list, baseUrl) {
  const seen = new Set();
  const out = [];
  for (let u of list) {
    if (!u || typeof u !== 'string') continue;
    u = u.trim().replace(/\{width\}/gi, '1000').replace(/\{height\}/gi, '700').replace(/\{w\}/gi, '1000').replace(/\{h\}/gi, '700');
    let url;
    try { url = new URL(u.startsWith('//') ? 'https:' + u : u, baseUrl); } catch { continue; }
    if (url.protocol !== 'https:' || isBlockedHost(url.hostname)) continue;
    const s = url.toString();
    if (IMG_BAD.test(s)) continue;
    if (!(IMG_EXT.test(s) || IMG_HOST.test(url.hostname) || /image|photo|files/i.test(url.pathname))) continue;
    const key = url.hostname + url.pathname.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

// ---------------- разбор ----------------
const decodeEntities = (s) => String(s == null ? '' : s)
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)));

function metaTags(html) {
  const out = {};
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const key = (/(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i.exec(tag) || [])[1];
    const val = (/content\s*=\s*["']([^"']*)["']/i.exec(tag) || [])[1];
    if (key && val != null) (out[key.toLowerCase()] = out[key.toLowerCase()] || []).push(decodeEntities(val));
  }
  return out;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { /* пробуем почистить */ }
  try { return JSON.parse(String(text).replace(/,\s*([}\]])/g, '$1').replace(/^\uFEFF/, '')); } catch { return null; }
}

function scriptBlocks(html) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) out.push({ attrs: m[1] || '', body: m[2] || '' });
  return out;
}

function readBalanced(text, start) {
  const open = text[start];
  if (open !== '{' && open !== '[') return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length && i - start < 1500000; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}

// Уровень 1: JSON-LD
export function fromJsonLd(html) {
  const nodes = [];
  for (const b of scriptBlocks(html)) {
    if (!/application\/ld\+json/i.test(b.attrs)) continue;
    const j = safeJson(b.body.trim());
    if (!j) continue;
    const push = (x) => { if (x && typeof x === 'object') { nodes.push(x); if (Array.isArray(x['@graph'])) x['@graph'].forEach(push); } };
    (Array.isArray(j) ? j : [j]).forEach(push);
  }
  const out = { photos: [] };
  for (const n of nodes) {
    if (!out.title && typeof n.name === 'string') out.title = n.name;
    if (!out.description && typeof n.description === 'string') out.description = n.description;
    const offer = Array.isArray(n.offers) ? n.offers[0] : n.offers;
    const cand = offer || (n.price != null ? n : null);
    if (!out.priceInfo && cand) {
      const p = normalizePrice(cand.price ?? cand.lowPrice ?? (cand.priceSpecification && cand.priceSpecification.price) ?? '', currencyOf(cand.priceCurrency || (cand.priceSpecification && cand.priceSpecification.priceCurrency) || ''));
      if (p) out.priceInfo = p;
    }
    const img = n.image;
    (Array.isArray(img) ? img : img ? [img] : []).forEach((x) => out.photos.push(typeof x === 'string' ? x : x && (x.url || x.contentUrl)));
    if (n.floorSize && n.floorSize.value) {
      const v = parseAmount(String(n.floorSize.value));
      if (v > 0) out.areaM2 = out.areaM2 || v;
    }
    if (n.lotSize && n.lotSize.value) {
      const v = parseAmount(String(n.lotSize.value));
      const unit = String(n.lotSize.unitText || n.lotSize.unitCode || '').toLowerCase();
      if (v > 0) out.areaSotki = out.areaSotki || (/ha|га|hec/.test(unit) ? v * 100 : /mtk|м|m2|m²/.test(unit) ? v / 100 : v);
    }
    if (n.numberOfRooms != null && !out.rooms) out.rooms = String(n.numberOfRooms).slice(0, 20);
    const addr = n.address || (n.availableAtOrFrom && n.availableAtOrFrom.address);
    if (addr && !out.location) out.location = typeof addr === 'string' ? addr : [addr.streetAddress, addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ');
  }
  return out;
}

// Уровень 2: встроенные JSON
function embeddedObjects(html) {
  const objs = [];
  for (const b of scriptBlocks(html)) {
    if (/application\/ld\+json/i.test(b.attrs)) continue;
    if (/application\/json/i.test(b.attrs) || /__NEXT_DATA__/.test(b.attrs)) {
      const j = safeJson(b.body.trim());
      if (j) objs.push(j);
      continue;
    }
    const re = /(?:window\.)?(__[A-Z0-9_]{3,40}__|__NUXT__)\s*=\s*/g;
    let m;
    while ((m = re.exec(b.body))) {
      const at = m.index + m[0].length;
      const first = b.body[at];
      if (first === '"') {
        let end = at + 1, esc = false;
        for (; end < b.body.length; end++) { const c = b.body[end]; if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') break; }
        const lit = safeJson(b.body.slice(at, end + 1));
        const j = typeof lit === 'string' ? safeJson(lit) : null;
        if (j) objs.push(j);
      } else {
        const txt = readBalanced(b.body, at);
        const j = txt ? safeJson(txt) : null;
        if (j) objs.push(j);
      }
    }
  }
  return objs;
}
const AREA_KEYS = /(total_?area|площа|area|total_square|square_total|living_?area)/i;
const LAND_KEYS = /(land_?area|площа_?діл|lot_?size|plot|sotok|сотк)/i;
const ROOM_KEYS = /(rooms?|кімнат|комнат)/i;
const FLOOR_KEYS = /(^floor$|поверх(?!ов)|этаж(?!ей))/i;
export function mineObject(root) {
  const out = { photos: [] };
  let budget = 40000;
  const photoKeys = /^(photos?|images?|pictures?|gallery|media|slides?)$/i;
  const pushPhoto = (x) => {
    if (!x) return;
    if (typeof x === 'string') { out.photos.push(x); return; }
    if (typeof x === 'object') { const u = x.url || x.link || x.src || x.large || x.big || x.original || x.full; if (typeof u === 'string') out.photos.push(u); }
  };
  const visit = (node, depth, key) => {
    if (!node || typeof node !== 'object' || depth > 14 || budget-- < 0) return;
    if (Array.isArray(node)) {
      if (photoKeys.test(key || '')) node.forEach(pushPhoto);
      if (node.length && node.every((p) => p && typeof p === 'object' && ('key' in p || 'name' in p || 'label' in p) && ('value' in p || 'normalizedValue' in p || 'displayValue' in p))) {
        for (const p of node) {
          const k = String(p.key || p.name || p.label || '');
          const val = String(p.normalizedValue ?? p.displayValue ?? (typeof p.value === 'object' ? (p.value && (p.value.label || p.value.value)) : p.value) ?? '');
          if (LAND_KEYS.test(k) && !out.areaSotki) { const v = parseAmount((/[\d.,\s\u00a0]+/.exec(val) || [''])[0]); if (v > 0) out.areaSotki = /га|ha/i.test(val) ? v * 100 : /м/i.test(val) && !/сот/i.test(val) ? v / 100 : v; }
          else if (AREA_KEYS.test(k) && !out.areaM2) { const v = parseAmount((/[\d.,\s\u00a0]+/.exec(val) || [''])[0]); if (v > 0) out.areaM2 = v; }
          else if (ROOM_KEYS.test(k) && !out.rooms) { const d = /\d{1,2}/.exec(val); if (d) out.rooms = d[0]; }
          else if (FLOOR_KEYS.test(k) && !out.floor) { const d = /\d{1,3}(?:\s*(?:\/|з|из)\s*\d{1,3})?/.exec(val); if (d) out.floor = d[0].replace(/\s+/g, ' '); }
          else if (/price|ціна|цена/i.test(k) && !out.priceInfo) { const pr = normalizePrice(val); if (pr) out.priceInfo = pr; }
        }
      }
      node.forEach((x) => visit(x, depth + 1, key));
      return;
    }
    if (photoKeys.test(key || '') && !Array.isArray(node)) pushPhoto(node);
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (typeof v === 'string') {
        if (!out.title && /^(title|name|headline)$/i.test(k) && v.length >= 5 && v.length <= 220) out.title = v;
        else if (!out.description && /^(description|text|body)$/i.test(k) && v.length >= 30) out.description = v;
        else if (!out.priceInfo && /^(price|regularprice|pricevalue|amount)$/i.test(k)) { const p = normalizePrice(v, currencyOf(node.currency || node.currencyCode || node.priceCurrency || '')); if (p) out.priceInfo = p; }
      } else if (typeof v === 'number') {
        if (!out.priceInfo && /^(price|regularprice|pricevalue)$/i.test(k)) { const p = normalizePrice(v, currencyOf(node.currency || node.currencyCode || node.priceCurrency || '')); if (p) out.priceInfo = p; }
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (!out.priceInfo && /^(price|regularprice|pricevalue)$/i.test(k)) { const p = normalizePrice(v); if (p) out.priceInfo = p; }
        if (/^location$|^address$/i.test(k) && !out.location) {
          const parts = [v.street || v.streetAddress, v.district && (v.district.name || v.district), v.city && (v.city.name || v.city), v.region && (v.region.name || v.region)].filter((x) => typeof x === 'string' && x);
          if (parts.length) out.location = parts.join(', ');
        }
      }
      visit(v, depth + 1, k);
    }
  };
  visit(root, 0, '');
  return out;
}
export function fromEmbedded(html) {
  const merged = { photos: [] };
  for (const o of embeddedObjects(html)) {
    const r = mineObject(o);
    for (const k of Object.keys(r)) {
      if (k === 'photos') merged.photos.push(...r.photos);
      else if (merged[k] == null || merged[k] === '') merged[k] = r[k];
    }
  }
  return merged;
}

// Уровень 3: meta / OpenGraph
export function fromMeta(html) {
  const m = metaTags(html);
  const first = (...keys) => { for (const k of keys) if (m[k] && m[k][0]) return m[k][0]; return ''; };
  const out = { photos: [] };
  out.title = first('og:title', 'twitter:title') || decodeEntities((/<title[^>]*>([^<]*)<\/title>/i.exec(html) || [])[1] || '').trim();
  out.description = first('og:description', 'twitter:description', 'description');
  const amount = first('product:price:amount', 'og:price:amount', 'price');
  if (amount) { const p = normalizePrice(amount, currencyOf(first('product:price:currency', 'og:price:currency', 'pricecurrency'))); if (p) out.priceInfo = p; }
  ['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'image'].forEach((k) => (m[k] || []).forEach((u) => out.photos.push(u)));
  return out;
}

// Уровень 4: текст страницы (запасной)
export function stripToText(html) {
  return decodeEntities(String(html).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
export function fromText(text) {
  const out = { photos: [] };
  const t = String(text).slice(0, 12000);
  const pm = /(\d[\d\s\u00a0\u202f.,]*)\s*(\$|usd|у\.?\s?о\.?|дол\.?|€|eur|грн|uah|₴)/i.exec(t) || (() => { const x = /(\$|€|₴)\s*(\d[\d\s\u00a0\u202f.,]*)/.exec(t); return x ? [x[0], x[2], x[1]] : null; })();
  if (pm) { const p = normalizePrice(pm[1], currencyOf(pm[2])); if (p) out.priceInfo = p; }
  let a = /(\d+(?:[.,]\d+)?)\s*(?:соток|сотки|сотка|сот\.?)(?![а-яі])/i.exec(t);
  if (a) out.areaSotki = parseAmount(a[1]);
  if (!out.areaSotki) { a = /(\d+(?:[.,]\d+)?)\s*га\b/i.exec(t); if (a) out.areaSotki = parseAmount(a[1]) * 100; }
  const am2 = /(\d+(?:[.,]\d+)?)\s*(?:м²|м2|кв\.?\s?м)/i.exec(t);
  if (am2) out.areaM2 = parseAmount(am2[1]);
  let r = /(\d{1,2})\s*[- ]?\s*(?:кімн|комн|room)/i.exec(t) || /(?:кімнат|комнат)[^\d]{0,12}(\d{1,2})/i.exec(t);
  if (r) out.rooms = r[1];
  r = /(\d{1,3})\s*(?:\/|з|из)\s*(\d{1,3})\s*(?:поверх|этаж)/i.exec(t);
  if (r) out.floor = r[1] + ' / ' + r[2]; else { r = /(?:поверх|этаж)[^\d]{0,12}(\d{1,3})/i.exec(t); if (r) out.floor = r[1]; }
  const loc = /(?:м\.|місто|с\.|село|смт|селище)\s*[А-ЯІЇЄҐA-Z][А-Яа-яІіЇїЄєҐґ’'\- A-Za-z]{2,30}/.exec(t);
  if (loc) out.location = cleanLocation(loc[0]);
  return out;
}

// ---- Розбір цін: загальна ціна, ціна землі (за сотку / всього) і ціна нерухомості розділяються за контекстом ----
function extractPrices(src) {
  var text = String(src || '').slice(0, 20000);
  var out = { price: 0, currency: '', landUnit: 0, landTotal: 0, building: 0 };
  function pn(s) {
    var t = String(s).replace(/[   \s]/g, '');
    if (/^\d{1,3}([.,]\d{3})+$/.test(t)) t = t.replace(/[.,]/g, '');
    else t = t.replace(',', '.');
    var n = parseFloat(t);
    return isFinite(n) ? n : 0;
  }
  function cur(c) {
    c = String(c).toLowerCase();
    if (/\$|usd|дол|у\.?\s?о/.test(c)) return 'USD';
    if (/€|eur/.test(c)) return 'EUR';
    return 'UAH';
  }
  var items = [];
  var re = /(\d[\d\s  .,]*\d|\d)\s*(\$|usd|у\.?\s?о\.?|дол\.?|€|eur|грн|uah|₴)/gi, m;
  while ((m = re.exec(text))) items.push({ amount: pn(m[1]), cur: cur(m[2]), at: m.index, end: m.index + m[0].length });
  var re2 = /(\$|€|₴)\s*(\d[\d\s  .,]*\d|\d)/g;
  while ((m = re2.exec(text))) {
    var dup = items.some(function (x) { return m.index < x.end && m.index + m[0].length > x.at; });
    if (!dup) items.push({ amount: pn(m[2]), cur: cur(m[1]), at: m.index, end: m.index + m[0].length });
  }
  items.sort(function (a, b) { return a.at - b.at; });
  var SOT = '(?:1\\s*)?сот';
  var mainItem = null;
  items.forEach(function (it) {
    if (!(it.amount > 0)) return;
    var before = text.slice(Math.max(0, it.at - 45), it.at).toLowerCase();
    var after = text.slice(it.end, it.end + 32).toLowerCase();
    var kind = 'main';
    if (new RegExp('^\\s*(?:\\/|за|per|/)\\s*' + SOT).test(after) || new RegExp('(?:ціна|цена|вартість|стоимость|price)\\s*(?:за\\s*)?' + SOT + '[а-яі]*[^\\d$€₴]{0,12}$').test(before)) kind = 'unit';
    else if (/^\s*(?:за\s*)?(?:ділянк|земл|участ|земельн)/.test(after) || /(?:ділянк|земл|участ|земельн)[а-яіїє]*[^\d$€₴]{0,40}$/.test(before)) kind = 'land';
    else if (/^\s*(?:за\s*)?(?:будинок|будинк|будівл|нерухом|недвиж|котедж|таунхаус|споруд)/.test(after) || /(?:будинок|будинку|будинк|будівл|нерухом|недвиж|котедж|таунхаус|споруд)[а-яіїє]*[^\d$€₴]{0,40}$/.test(before)) kind = 'building';
    it.kind = kind;
    if (kind === 'main' && !mainItem) mainItem = it;
  });
  if (mainItem) { out.price = mainItem.amount; out.currency = mainItem.cur; }
  items.forEach(function (it) {
    if (it === mainItem || !(it.amount > 0)) return;
    if (out.currency && it.cur !== out.currency) return;
    if (!out.currency) out.currency = it.cur;
    if (it.kind === 'unit' && !out.landUnit) out.landUnit = it.amount;
    else if (it.kind === 'land' && !out.landTotal) out.landTotal = it.amount;
    else if (it.kind === 'building' && !out.building) out.building = it.amount;
  });
  if (!out.price) {
    // немає «чистої» загальної ціни: беремо суму частин або перше згадування
    if (out.landTotal && out.building) out.price = out.landTotal + out.building;
    else if (out.building) out.price = out.building + (out.landTotal || 0);
    else if (items.length && !out.landUnit) { out.price = items[0].amount; out.currency = items[0].cur; }
  }
  return out;
}
function cleanLocation(s) {
  var t = String(s == null ? '' : s);
  t = t.replace(/(?:[Мм]ісцезнаходження|[Мм]естоположение|[Рр]озташування|[Рр]озміщення|[Лл]окація|[Аа]дреса|[Аа]дрес)(?![а-яіїєґ])\s*:?\s*/g, ' ');
  t = t.replace(/\s*(?:Показати на карті|Показать на карте|Сьогодні|Вчора|Сегодня|Вчера)(?![а-яіїєґ]).*$/i, '');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[A-ZА-ЯІЇЄҐ](?=\s+[A-ZА-ЯІЇЄҐ][а-яіїєґa-z])\s+/, '');
  t = t.replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, '');
  return t.slice(0, 80);
}

function classifyPrice(text) {
  const low = String(text || '').toLowerCase();
  if (/за\s*(?:1\s*)?сот|\/\s*сот|per\s*sotka/.test(low)) return 'land-unit';
  const land = /ділянк|земельн|сотк|участок|земля/.test(low);
  const building = /будинок|дом\b|квартир|котедж|приміщен|помещен|будівл|здание|офіс|офис/.test(low);
  if (land && !building) return 'land-total';
  if (building && !land) return 'property';
  return '';
}

export function parseListing(html, sourceUrl = '') {
  const layers = [['jsonld', fromJsonLd(html)], ['embedded', fromEmbedded(html)], ['meta', fromMeta(html)]];
  const text = stripToText(html);
  const out = { title: '', price: 0, currency: '', priceInfo: null, priceKind: '', areaSotki: 0, areaM2: 0, rooms: '', floor: '', location: '', purpose: '', description: '', photos: [], sourceUrl, source: '', sources: {} };
  const take = (layerName, layer, key) => {
    if (layer[key] == null || layer[key] === '' || layer[key] === 0) return false;
    if (out[key] !== '' && out[key] !== 0 && out[key] !== null) return false;
    out[key] = layer[key];
    out.sources[key] = layerName;
    return true;
  };
  const photosRaw = [];
  for (const [name, layer] of layers) {
    for (const k of ['title', 'description', 'areaSotki', 'areaM2', 'rooms', 'floor', 'location']) take(name, layer, k);
    if (!out.priceInfo && layer.priceInfo) { out.priceInfo = layer.priceInfo; out.sources.price = name; }
    photosRaw.push(...(layer.photos || []));
  }
  // Уровень 4 используется только для недостающих полей
  const tx = fromText(text);
  for (const k of ['areaSotki', 'areaM2', 'rooms', 'floor', 'location']) take('text', tx, k);
  if (!out.priceInfo && tx.priceInfo) { out.priceInfo = tx.priceInfo; out.sources.price = 'text'; }
  if (!out.title) { const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html); if (h1) { out.title = stripToText(h1[1]); out.sources.title = 'text'; } }
  if (out.priceInfo) {
    out.price = out.priceInfo.amount;
    out.currency = out.priceInfo.currency || 'USD';
    if (!out.priceInfo.currency) out.priceInfo.currency = '';
  }
  const ctx = out.title + ' ' + out.description;
  let near = '';
  if (out.priceInfo && out.priceInfo.raw) {
    const at = text.indexOf(out.priceInfo.raw);
    if (at >= 0) near = text.slice(Math.max(0, at - 30), at + out.priceInfo.raw.length + 40);
  }
  out.priceKind = /за\s*(?:1\s*)?сот|\/\s*сот|per\s*sotka/i.test(near) ? 'land-unit' : classifyPrice(ctx);
  const low = ctx.toLowerCase();
  if (/комерційн/.test(low) && /житлов/.test(low)) out.purpose = 'Житлова / комерційна';
  else if (/комерційн/.test(low)) out.purpose = 'Комерційна';
  else if (/сільськогосп/.test(low)) out.purpose = 'Сільськогосподарська';
  else if (/іжс|житлов|під забудову/.test(low)) out.purpose = 'Житлова забудова';
  // Ціна землі та ціна нерухомості: шукаємо лише в заголовку й описі (не в блоці «схожі оголошення»)
  out.landUnit = 0; out.landTotal = 0; out.building = 0;
  const px = extractPrices(out.title + '\n' + out.description);
  const sameCur = !px.currency || !out.currency || px.currency === out.currency;
  const area = out.areaSotki || 0;
  if (sameCur) {
    if (px.landUnit > 0 && (!out.price || !area || px.landUnit * area <= out.price * 1.001)) out.landUnit = px.landUnit;
    if (px.landTotal > 0 && (!out.price || px.landTotal <= out.price * 1.001)) out.landTotal = px.landTotal;
    if (px.building > 0 && (!out.price || px.building <= out.price * 1.001)) out.building = px.building;
  }
  if (!out.landUnit && out.landTotal && area) out.landUnit = out.landTotal / area;
  // Якщо джерело віддало саме ціну за сотку, перераховуємо загальну ціну окремо
  if (out.priceKind === 'land-unit' && out.price && area && !out.landUnit) { out.landUnit = out.price; out.price = Math.round(out.price * area); out.priceKind = 'land-total'; if (out.priceInfo) out.priceInfo.amount = out.price; }
  out.photos = collectPhotos(photosRaw, sourceUrl || 'https://example.invalid/');
  out.title = String(out.title).replace(/\s+/g, ' ').trim().slice(0, 140);
  out.description = String(out.description).trim().slice(0, 1500);
  out.location = cleanLocation(out.location);
  if (out.areaM2 && !out.areaSotki && /ділянк|участок|земельн/.test(low) === false) { /* квартира/дом: площадь остаётся в м² */ }
  try { const h = new URL(sourceUrl).hostname; out.source = /olx\./.test(h) ? 'olx' : /ria\.com/.test(h) ? 'domria' : h; } catch { out.source = ''; }
  return out;
}

const STATUS_BY_ERROR = {
  upstream_forbidden: [502, 'Источник заблокировал запрос (антибот). Используйте вставку текста или закладку.'],
  rate_limited: [429, 'Источник ограничил частоту запросов. Подождите и повторите.'],
  listing_not_found: [404, 'Объявление не найдено или удалено.'],
  upstream_error: [502, 'Источник временно недоступен.'],
  network_error: [502, 'Не удалось связаться с источником.'],
  timeout: [504, 'Источник не ответил вовремя.'],
  not_html: [415, 'По ссылке не веб-страница.'],
  redirect_blocked: [502, 'Источник перенаправил на запрещённый адрес.'],
  too_many_redirects: [502, 'Слишком много перенаправлений.'],
  bad_redirect: [502, 'Некорректное перенаправление.'],
};

export async function onRequestGet(context) {
  const { request, env } = context;
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && !['same-origin', 'none'].includes(site)) return json({ ok: false, error: 'forbidden' }, 403);

  const secret = (env.OWNER_SECRET_KEY || env.OWNER_KEY || '');
  if (String(secret).length < 12) return json({ ok: false, error: 'forbidden' }, 403);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const fails = await getFails(ip);
  if (fails >= MAX_FAILS) { await sleep(FAIL_DELAY_MS); return json({ ok: false, error: 'locked' }, 429); }
  const key = request.headers.get('X-Owner-Key');
  if (!key) return json({ ok: false, error: 'missing_key' }, 401);
  if (!(await safeEqual(key, secret))) { await setFails(ip, fails + 1); await sleep(FAIL_DELAY_MS); return json({ ok: false, error: 'forbidden' }, 403); }
  if (fails) await setFails(ip, 0);

  const v = validateTargetUrl(new URL(request.url).searchParams.get('url') || '', env);
  if (!v.ok) return json({ ok: false, error: v.error }, v.error === 'host_not_allowed' || v.error === 'host_blocked' ? 403 : 400);

  try {
    const { html, finalUrl } = await fetchHtml(v.url, env, context.fetchImpl || fetch);
    if (/captcha|just a moment|attention required|cf-browser-verification|access denied/i.test(html.slice(0, 6000)) && html.length < 60000 && !/application\/ld\+json/i.test(html)) {
      return json({ ok: false, error: 'blocked', message: 'Страница защищена антиботом.' }, 502);
    }
    const data = parseListing(html, finalUrl);
    if (!data.title && !data.price && !data.areaSotki && !data.areaM2) return json({ ok: false, error: 'no_data', message: 'Данные объявления не найдены.' }, 422);
    return json({ ok: true, data });
  } catch (e) {
    if (e instanceof FetchError) {
      const [status, message] = STATUS_BY_ERROR[e.code] || [e.status || 502, 'Ошибка источника'];
      return json({ ok: false, error: e.code === 'upstream_forbidden' ? 'blocked' : e.code, message, ...(e.extra || {}) }, status, e.extra && e.extra.retryAfter ? { 'Retry-After': e.extra.retryAfter } : {});
    }
    console.error('import failed', String(e && e.message || e));
    return json({ ok: false, error: 'internal' }, 502);
  }
}

export function onRequest() {
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}
