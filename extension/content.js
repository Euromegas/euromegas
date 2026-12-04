// Розбір сторінки оголошення OLX.ua / DOM.RIA.com.
// Вставляється у вкладку кнопкою розширення (chrome.scripting) і виставляє window.__euromegasParse(doc, url).
// Розбір спирається на кілька джерел по черзі: типові селектори сайту → JSON-LD → OpenGraph → текст сторінки.
// Верстка площадок змінюється, тому поля, які не вдалося знайти, залишаються порожніми — їх можна дописати у вікні імпорту на сайті.
(function (root) {
  'use strict';

  function txt(el) { return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }
  function first(doc, selectors) {
    for (const s of selectors) {
      let el = null;
      try { el = doc.querySelector(s); } catch (e) { /* невалідний селектор */ }
      if (el && txt(el)) return el;
    }
    return null;
  }
  function meta(doc, key) {
    const el = doc.querySelector('meta[property="' + key + '"], meta[name="' + key + '"]');
    return el ? String(el.getAttribute('content') || '').trim() : '';
  }
  function num(s) {
    let t = String(s || '').replace(/[\s\u00a0\u202f]/g, '');
    if (/,\d{3}(\D|$)/.test(t) && !/\.\d/.test(t)) t = t.replace(/,/g, '');
    else t = t.replace(',', '.');
    const n = parseFloat(t);
    return isFinite(n) ? n : 0;
  }
  function jsonLd(doc) {
    const out = [];
    doc.querySelectorAll('script[type="application/ld+json"]').forEach(function (s) {
      try {
        const j = JSON.parse(s.textContent);
        (Array.isArray(j) ? j : j['@graph'] ? j['@graph'] : [j]).forEach(function (x) { if (x && typeof x === 'object') out.push(x); });
      } catch (e) { /* ignore */ }
    });
    return out;
  }
  function detect(url) {
    try {
      const h = new URL(url).hostname.toLowerCase();
      if (h === 'olx.ua' || h.endsWith('.olx.ua')) return 'olx';
      if (h === 'dom.ria.com' || h.endsWith('.dom.ria.com')) return 'domria';
    } catch (e) { /* ignore */ }
    return '';
  }
  function currencyOf(s) {
    const c = String(s || '').toLowerCase();
    if (/\$|usd|у\.?\s?о|дол/.test(c)) return 'USD';
    if (/€|eur/.test(c)) return 'EUR';
    if (/грн|uah|₴/.test(c)) return 'UAH';
    return '';
  }

  const SEL = {
    olx: {
      title: ['[data-cy="ad_title"]', '[data-testid="ad_title"]', 'h1', 'h4'],
      price: ['[data-testid="ad-price-container"]', '[data-cy="ad-price"]', 'h3'],
      desc: ['[data-cy="ad_description"]', '[data-testid="ad_description"]', '[class*="description"]'],
      loc: ['[data-testid="location-date"]', '[data-testid="map-aside-section"]', '[data-cy="ad-location"]'],
      params: ['[data-testid="main"] li', '[data-testid="ad-parameters-container"] p', 'ul li', 'p']
    },
    domria: {
      title: ['h1', '.titles h1', '[class*="title"] h1'],
      price: ['.price', '.price-value', '.size18', '[class*="price"]'],
      desc: ['#description', '.description', '[class*="description"]'],
      loc: ['.breadcrumbs', '.address', '[class*="address"]', '[class*="location"]'],
      params: ['.characteristic li', '.chars li', '.boxed li', '[class*="characteristic"] li', 'li', 'dd', 'p']
    }
  };

  function parse(doc, url) {
    const site = detect(url);
    const sel = SEL[site] || SEL.olx;
    const out = {
      title: '', price: 0, currency: 'USD', areaM2: 0, areaSotki: 0, rooms: '', floor: '',
      location: '', purpose: '', description: '', photos: [], sourceUrl: String(url || ''), source: site
    };
    const ld = jsonLd(doc);

    out.title = txt(first(doc, sel.title)) || meta(doc, 'og:title') || (ld.find(function (x) { return x.name; }) || {}).name || String(doc.title || '');
    out.description = txt(first(doc, sel.desc)) || meta(doc, 'og:description') || (ld.find(function (x) { return x.description; }) || {}).description || meta(doc, 'description');

    // ціна: селектор → JSON-LD → текст
    const pEl = first(doc, sel.price);
    const pTxt = pEl ? txt(pEl) : '';
    let m = /(\d[\d\s\u00a0.,]*)\s*(\$|usd|у\.?\s?о\.?|дол\.?|€|eur|грн|uah|₴)/i.exec(pTxt) || (function () { const x = /(\$|€|₴)\s*(\d[\d\s\u00a0.,]*)/.exec(pTxt); return x ? [x[0], x[2], x[1]] : null; })();
    if (m) { out.price = num(m[1]); out.currency = currencyOf(m[2]) || 'USD'; }
    if (!out.price) {
      const offer = ld.map(function (x) { return x.offers || (x.price ? x : null); }).filter(Boolean).map(function (o) { return Array.isArray(o) ? o[0] : o; })[0];
      if (offer && offer.price) { out.price = num(offer.price); out.currency = currencyOf(offer.priceCurrency) || String(offer.priceCurrency || 'USD').toUpperCase(); }
    }
    if (!out.price) {
      const body = String(doc.body ? doc.body.innerText || doc.body.textContent : '').slice(0, 8000);
      const mm = /(\d[\d\s\u00a0.,]*)\s*(\$|usd|у\.?\s?о\.?|€|eur|грн|uah|₴)/i.exec(body);
      if (mm) { out.price = num(mm[1]); out.currency = currencyOf(mm[2]) || 'USD'; }
    }
    if (!['USD', 'EUR', 'UAH'].includes(out.currency)) out.currency = 'USD';

    // параметри: площа, кімнати, поверх
    let blob = '';
    sel.params.forEach(function (s) {
      try { doc.querySelectorAll(s).forEach(function (el) { const t = txt(el); if (t && t.length < 160) blob += t + '\n'; }); } catch (e) { /* ignore */ }
    });
    blob += '\n' + out.title + '\n' + out.description;
    let a = /(\d+(?:[.,]\d+)?)\s*(?:соток|сотки|сотка|сот\.?)(?![а-яі])/i.exec(blob);
    if (a) out.areaSotki = num(a[1]);
    if (!out.areaSotki) { a = /(\d+(?:[.,]\d+)?)\s*га\b/i.exec(blob); if (a) out.areaSotki = num(a[1]) * 100; }
    a = /(?:загальна\s+площа|площа|общая\s+площадь)[^\d]{0,20}(\d+(?:[.,]\d+)?)\s*(?:м²|м2|кв\.?\s?м)/i.exec(blob) || /(\d+(?:[.,]\d+)?)\s*(?:м²|м2|кв\.?\s?м)/i.exec(blob);
    if (a) out.areaM2 = num(a[1]);
    a = /(?:кількість\s+кімнат|кімнат|комнат)[^\d]{0,12}(\d{1,2})/i.exec(blob) || /(\d{1,2})\s*[- ]?\s*(?:кімн|комн)/i.exec(blob);
    if (a) out.rooms = a[1];
    a = /(?:поверх|этаж)[^\d]{0,12}(\d{1,3})(?:\s*(?:з|из|\/)\s*(\d{1,3}))?/i.exec(blob) || /(\d{1,3})\s*(?:\/|з|из)\s*(\d{1,3})\s*(?:поверх|этаж)/i.exec(blob);
    if (a) out.floor = a[2] ? a[1] + ' / ' + a[2] : a[1];

    // адреса / район
    const locEl = first(doc, sel.loc);
    const addr = ld.map(function (x) { return x.address || (x.availableAtOrFrom && x.availableAtOrFrom.address); }).find(Boolean);
    if (addr) out.location = typeof addr === 'string' ? addr : [addr.streetAddress, addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ');
    if (!out.location && locEl) out.location = txt(locEl).replace(/\s*[-–]\s*(?:сьогодні|вчора|\d{1,2}\s+\S+\s+\d{4}).*$/i, '');
    if (!out.location) {
      const lm = /(?:м\.|місто|с\.|село|смт|селище)\s*[А-ЯІЇЄҐA-Z][А-Яа-яІіЇїЄєҐґ’'\- A-Za-z]{2,30}/.exec(blob);
      if (lm) out.location = lm[0].trim();
    }

    const low = blob.toLowerCase();
    if (/комерційн/.test(low) && /житлов/.test(low)) out.purpose = 'Житлова / комерційна';
    else if (/комерційн/.test(low)) out.purpose = 'Комерційна';
    else if (/сільськогосп/.test(low)) out.purpose = 'Сільськогосподарська';
    else if (/іжс|житлов|під забудову/.test(low)) out.purpose = 'Житлова забудова';

    // фото
    const imgs = [];
    const push = function (u) { if (u && /^https:\/\//i.test(u)) imgs.push(u); };
    push(meta(doc, 'og:image'));
    ld.forEach(function (x) { const i = x.image; (Array.isArray(i) ? i : i ? [i] : []).forEach(function (u) { push(typeof u === 'string' ? u : (u && u.url) || ''); }); });
    doc.querySelectorAll('img, source').forEach(function (el) {
      const src = el.currentSrc || el.getAttribute('src') || (el.getAttribute('srcset') || '').split(/[\s,]+/)[0] || el.getAttribute('data-src') || '';
      const w = el.naturalWidth || Number(el.getAttribute('width')) || 0;
      const okHost = /olxcdn|apollo|riastatic|dom\.ria|cdn/i.test(src);
      if (src && (okHost || w >= 400) && !/logo|avatar|icon|sprite|\.svg/i.test(src)) push(src);
    });
    out.photos = Array.from(new Set(imgs)).slice(0, 12);

    out.title = String(out.title).slice(0, 140);
    out.description = String(out.description).slice(0, 1500);
    out.location = String(out.location).slice(0, 120);
    return out;
  }

  root.__euromegasParse = function (doc, url) { return parse(doc || document, url || (root.location && root.location.href) || ''); };
})(typeof window !== 'undefined' ? window : globalThis);
