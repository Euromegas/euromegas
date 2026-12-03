// Cloudflare Pages Function: GET /api/import-listing?url=<оголошення OLX / DOM.RIA>
// Витягує OpenGraph та JSON-LD (назва, ціна, площа, локація, опис, фото) для картки нерухомості.
//
// Захист:
//  • лише https та домени olx.ua / dom.ria.com (SSRF неможливий: будь-який інший хост відхиляється);
//  • перенаправлення обробляються вручну, кожен перехід перевіряється за тим самим списком;
//  • обмеження розміру відповіді та часу очікування;
//  • якщо задано OWNER_SECRET_KEY — потрібен заголовок X-Owner-Key (щоб ніхто сторонній не користувався функцією).
//
// Важливо: маркетплейси можуть блокувати запити із серверів (антибот / капча), тоді функція повертає
// { ok:false, error:"blocked" } — користуйтеся вставкою тексту або закладкою-букмарклетом на сайті.
// Фото в оголошеннях належать їхнім авторам; сервер їх НЕ завантажує, лише повертає посилання.

const MAX_HTML = 1500000;
const TIMEOUT_MS = 9000;
const HOSTS = ['olx.ua', 'dom.ria.com'];

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

function allowedUrl(u) {
  let url;
  try { url = new URL(u); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const h = url.hostname.toLowerCase();
  return HOSTS.some((d) => h === d || h.endsWith('.' + d)) ? url : null;
}

async function safeEqual(a, b) {
  const enc = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  const [x, y] = await Promise.all([enc(a), enc(b)]);
  const A = new Uint8Array(x), B = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < A.length; i++) d |= A[i] ^ B[i];
  return d === 0;
}

async function fetchHtml(startUrl) {
  let url = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    const r = await fetch(url.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; EuromegasListingImport/1.0)',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'uk,ru;q=0.8,en;q=0.5',
      },
    });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('Location');
      const next = loc ? allowedUrl(new URL(loc, url).toString()) : null;
      if (!next) throw new Error('redirect_blocked');
      url = next;
      continue;
    }
    if (!r.ok) throw new Error('http_' + r.status);
    const reader = r.body.getReader();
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
    return new TextDecoder('utf-8').decode(all);
  }
  throw new Error('too_many_redirects');
}

const decode = (s) => String(s || '')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)));

function meta(html, key) {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const a = new RegExp('<meta[^>]+(?:property|name)=["\']' + k + '["\'][^>]*?content=["\']([^"\']*)["\']', 'i').exec(html);
  if (a) return decode(a[1]);
  const b = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*?(?:property|name)=["\']' + k + '["\']', 'i').exec(html);
  return b ? decode(b[1]) : '';
}

function metaAll(html, key) {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = [];
  const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + k + '["\'][^>]*?content=["\']([^"\']*)["\']', 'gi');
  let m;
  while ((m = re.exec(html))) out.push(decode(m[1]));
  return out;
}

function jsonLd(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    try {
      const j = JSON.parse(m[1].trim());
      (Array.isArray(j) ? j : j['@graph'] ? j['@graph'] : [j]).forEach((x) => x && typeof x === 'object' && out.push(x));
    } catch { /* ignore */ }
  }
  return out;
}

function num(s) {
  let t = String(s || '').replace(/[\s\u00a0\u202f]/g, '');
  if (/,\d{3}(\D|$)/.test(t) && !/\.\d/.test(t)) t = t.replace(/,/g, '');
  else t = t.replace(',', '.');
  const n = parseFloat(t);
  return isFinite(n) ? n : 0;
}

export function parseListing(html, sourceUrl) {
  const out = { title: '', price: 0, currency: 'USD', areaSotki: 0, areaM2: 0, rooms: '', floor: '', location: '', purpose: '', description: '', photos: [], sourceUrl: sourceUrl || '' };
  const ld = jsonLd(html);
  const offer = ld.map((x) => x.offers || (x.price ? x : null)).filter(Boolean).map((o) => (Array.isArray(o) ? o[0] : o))[0];
  out.title = meta(html, 'og:title') || (ld.find((x) => x.name) || {}).name || decode((/<title[^>]*>([^<]*)<\/title>/i.exec(html) || [])[1]);
  out.description = meta(html, 'og:description') || (ld.find((x) => x.description) || {}).description || meta(html, 'description');
  if (offer && offer.price) {
    out.price = num(offer.price);
    const c = String(offer.priceCurrency || '').toUpperCase();
    out.currency = ['USD', 'EUR', 'UAH'].includes(c) ? c : 'USD';
  }
  const text = (out.title + '\n' + out.description).slice(0, 6000);
  if (!out.price) {
    const m = /(\d[\d\s\u00a0.,]*)\s*(\$|usd|у\.?\s?о\.?|дол\.?|€|eur|грн|uah|₴)/i.exec(text);
    if (m) {
      out.price = num(m[1]);
      const c = m[2].toLowerCase();
      out.currency = /\$|usd|у\.?\s?о|дол/.test(c) ? 'USD' : /€|eur/.test(c) ? 'EUR' : 'UAH';
    }
  }
  let a = /(\d+(?:[.,]\d+)?)\s*(?:соток|сотки|сотка|сот\.?)(?![а-яі])/i.exec(text);
  if (a) out.areaSotki = num(a[1]);
  if (!out.areaSotki) { a = /(\d+(?:[.,]\d+)?)\s*га\b/i.exec(text); if (a) out.areaSotki = num(a[1]) * 100; }
  if (!out.areaSotki) { a = /(\d[\d\s\u00a0]*(?:[.,]\d+)?)\s*(?:м²|м2|кв\.?\s?м)/i.exec(text); if (a) out.areaSotki = num(a[1]) / 100; }
  let r = /(\d{1,2})\s*[- ]?\s*(?:кімн|комн|room)/i.exec(text) || /(?:кімнат|комнат)[^\d]{0,12}(\d{1,2})/i.exec(text);
  if (r) out.rooms = r[1];
  r = /(\d{1,3})\s*(?:\/|з|из)\s*(\d{1,3})\s*(?:поверх|этаж)/i.exec(text);
  if (r) out.floor = r[1] + ' / ' + r[2];
  else { r = /(?:поверх|этаж)[^\d]{0,12}(\d{1,3})/i.exec(text); if (r) out.floor = r[1]; }
  const am2 = /(\d+(?:[.,]\d+)?)\s*(?:м²|м2|кв\.?\s?м)/i.exec(text);
  if (am2) out.areaM2 = num(am2[1]);
  const addr = ld.map((x) => x.address || (x.availableAtOrFrom && x.availableAtOrFrom.address)).find(Boolean);
  if (addr) out.location = typeof addr === 'string' ? addr : [addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ');
  if (!out.location) {
    const loc = /(?:м\.|місто|с\.|село|смт|селище)\s*[А-ЯІЇЄҐA-Z][А-Яа-яІіЇїЄєҐґ’'\- A-Za-z]{2,30}/.exec(text);
    if (loc) out.location = loc[0].trim();
  }
  const low = text.toLowerCase();
  if (/комерційн/.test(low) && /житлов/.test(low)) out.purpose = 'Житлова / комерційна';
  else if (/комерційн/.test(low)) out.purpose = 'Комерційна';
  else if (/сільськогосп/.test(low)) out.purpose = 'Сільськогосподарська';
  else if (/іжс|житлов|під забудову/.test(low)) out.purpose = 'Житлова забудова';

  const imgs = [];
  [...metaAll(html, 'og:image')].forEach((u) => imgs.push(u));
  ld.forEach((x) => { const i = x.image; (Array.isArray(i) ? i : i ? [i] : []).forEach((u) => imgs.push(typeof u === 'string' ? u : (u && u.url) || '')); });
  out.photos = [...new Set(imgs)].filter((u) => /^https:\/\//i.test(u)).slice(0, 12);
  out.title = String(out.title).slice(0, 140);
  out.description = String(out.description).slice(0, 1500);
  out.location = String(out.location).slice(0, 120);
  return out;
}

export async function onRequestGet({ request, env }) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && !['same-origin', 'none'].includes(site)) return json({ ok: false, error: 'forbidden' }, 403);

  if (env.OWNER_SECRET_KEY) {
    const key = request.headers.get('X-Owner-Key') || '';
    if (!(await safeEqual(key, env.OWNER_SECRET_KEY))) return json({ ok: false, error: 'forbidden' }, 403);
  }

  const target = allowedUrl(new URL(request.url).searchParams.get('url') || '');
  if (!target) return json({ ok: false, error: 'bad_url' }, 400);

  try {
    const html = await fetchHtml(target);
    const data = parseListing(html, target.toString());
    if (!data.title && !data.price && !data.areaSotki) return json({ ok: false, error: 'blocked' }, 502);
    return json({ ok: true, data });
  } catch (e) {
    console.error('import failed', String(e));
    return json({ ok: false, error: 'blocked' }, 502);
  }
}

export function onRequest() {
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}
