'use strict';
const DEFAULT_SITE = 'https://euromegas.pages.dev';
const $ = (id) => document.getElementById(id);
let listing = null;

function say(msg, bad) { const s = $('status'); s.textContent = msg; s.className = bad ? 'err' : 'ok'; }

function normSite(v) {
  try {
    const u = new URL(String(v || '').trim() || DEFAULT_SITE);
    if (u.protocol !== 'https:') return '';
    return u.origin;
  } catch (e) { return ''; }
}

function b64url(obj) {
  const json = JSON.stringify(obj);
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function render(l) {
  const rows = [];
  rows.push('<b>' + esc(l.title || '—') + '</b>');
  rows.push('Ціна: ' + (l.price ? esc(l.price + ' ' + l.currency) : '—'));
  const area = [];
  if (l.areaSotki) area.push(l.areaSotki + ' соток');
  if (l.areaM2) area.push(l.areaM2 + ' м²');
  rows.push('Площа: ' + (area.join(' · ') || '—'));
  rows.push('Кімнат: ' + esc(l.rooms || '—') + ' · Поверх: ' + esc(l.floor || '—'));
  rows.push('Адреса: ' + esc(l.location || '—'));
  rows.push('Фото: ' + l.photos.length);
  $('preview').innerHTML = rows.join('<br>');
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

async function readPage() {
  say('');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https:\/\/([\w-]+\.)*(olx\.ua|dom\.ria\.com)\//i.test(tab.url || '')) {
    say('Відкрийте сторінку оголошення на olx.ua або dom.ria.com.', true);
    return;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => window.__euromegasParse(document, location.href) });
    listing = res && res[0] && res[0].result;
    if (!listing || (!listing.title && !listing.price)) { say('Не вдалося прочитати оголошення на цій сторінці.', true); listing = null; return; }
    render(listing);
    $('btn-send').disabled = false;
    say('Дані прочитано. Перевірте їх і передайте на сайт.');
  } catch (e) {
    say('Помилка читання сторінки: ' + (e && e.message ? e.message : e), true);
  }
}

async function sendToSite() {
  if (!listing) return;
  const site = normSite($('site').value);
  if (!site) { say('Вкажіть адресу сайту у форматі https://…', true); return; }
  await chrome.storage.sync.set({ siteUrl: site });
  const payload = {
    title: listing.title, price: listing.price, currency: listing.currency,
    landUnit: listing.landUnit, landTotal: listing.landTotal, building: listing.building,
    areaSotki: listing.areaSotki || undefined, areaM2: listing.areaM2 || undefined,
    rooms: listing.rooms, floor: listing.floor, location: listing.location, purpose: listing.purpose,
    description: listing.description, photos: listing.photos, sourceUrl: listing.sourceUrl
  };
  try {
    // Якщо сайт уже відкрито — передаємо через postMessage (сайт перевіряє origin), інакше відкриваємо з #import=
    const tabs = await chrome.tabs.query({ url: site + '/*' });
    if (tabs.length) {
      await chrome.scripting.executeScript({
        target: { tabId: tabs[0].id },
        func: (p) => window.postMessage({ type: 'EUROMEGAS_IMPORT_LISTING', payload: p }, location.origin),
        args: [payload]
      });
      await chrome.tabs.update(tabs[0].id, { active: true });
      await chrome.windows.update(tabs[0].windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: site + '/#import=' + b64url(payload) });
    }
    say('Передано. Далі: режим редактора → перевірити → «Застосувати до картки».');
  } catch (e) {
    say('Не вдалося передати: ' + (e && e.message ? e.message : e), true);
  }
}

(async function init() {
  const { siteUrl } = await chrome.storage.sync.get('siteUrl');
  $('site').value = siteUrl || DEFAULT_SITE;
  $('btn-read').addEventListener('click', readPage);
  $('btn-send').addEventListener('click', sendToSite);
})();
