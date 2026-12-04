/* ============================================================
   KARTOPU — Temettü Takip
   Vanilla JS PWA with market data and notification services.
   All data lives in localStorage on the device.
   ============================================================ */

const STORAGE_KEY = 'kartopu_v1';

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

const DEFAULT_STATE = {
  holdings: [],
  buyTargets: [],
  transactions: [],
  dividends: [],
  settings: {
    usdTryRate: 48.10,
    fxUpdated: null,
    bistWithholding: 0.15,
    globalWithholding: 0.15,
    theme: 'light',
    autoPriceRefresh: true,
    priceRefreshMinutes: 15,
    pricesUpdated: null,
    dividendGoalAnnual: 0,
    dividendGoalUSD: 500,
    dividendGoalCurrency: 'USD',
    dividendGoalsByYear: {},
    displayCurrency: 'TRY',
    dividendView: 'expected',
    snowball: { years: 10, growthRate: 0.08, reinvest: true, monthlyAdd: 0 },
  },
  activeTab: 'dashboard',
  holdingsSort: 'value',
};

let state = loadState();

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return normalizeState(deepClone(DEFAULT_STATE));
    const parsed = JSON.parse(raw);
    return normalizeState(parsed);
  } catch (e) {
    console.error('State load failed, resetting.', e);
    return deepClone(DEFAULT_STATE);
  }
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function qsaEach(root, selector, fn) {
  const list = root.querySelectorAll(selector);
  for (let i = 0; i < list.length; i++) fn(list[i], i);
}

/* ---------------- Money / formatting helpers ---------------- */

function fmtMoney(amount, currency, opts) {
  currency = currency || 'TRY';
  opts = opts || {};
  const symbol = currency === 'USD' ? '$' : '₺';
  const n = Number(amount) || 0;
  const decimals = opts.decimals !== undefined ? opts.decimals : (Math.abs(n) >= 1000 ? 0 : 2);
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(n * factor) / factor;
  const formatted = rounded.toLocaleString('tr-TR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return symbol + formatted;
}

function fmtPct(x, decimals) {
  decimals = decimals === undefined ? 1 : decimals;
  return (x * 100).toFixed(decimals) + '%';
}

function fmtDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('tr-TR', { day: '2-digit', month: 'short', year: 'numeric' });
}

function toTRY(amount, currency) {
  if (currency === 'USD') return amount * state.settings.usdTryRate;
  return amount;
}

function withholdingRateFor(market) {
  return market === 'BIST' ? state.settings.bistWithholding : state.settings.globalWithholding;
}

/* ---------------- Derived data ---------------- */

function holdingCurrentValueNative(h) {
  const price = (h.currentPrice !== null && h.currentPrice !== undefined && h.currentPrice !== '') ? Number(h.currentPrice) : Number(h.avgCost);
  return price * Number(h.shares);
}
function holdingCostNative(h) {
  return Number(h.avgCost) * Number(h.shares);
}
function holdingValueTRY(h) {
  return toTRY(holdingCurrentValueNative(h), h.currency);
}
function holdingCostTRY(h) {
  return toTRY(holdingCostNative(h), h.currency);
}

function totalPortfolioValueTRY() {
  return state.holdings.reduce(function(sum, h) { return sum + holdingValueTRY(h); }, 0);
}
function totalPortfolioCostTRY() {
  return state.holdings.reduce(function(sum, h) { return sum + holdingCostTRY(h); }, 0);
}

function dividendGrossTRY(d) {
  return toTRY(Number(d.perShare) * Number(d.shares), d.currency);
}
function dividendNetTRY(d) {
  return toTRY(dividendNetNative(d), d.currency);
}

function thisYearNetDividendTRY() {
  const y = new Date().getFullYear();
  return state.dividends
    .filter(function(d) { return new Date(d.date + 'T00:00:00').getFullYear() === y; })
    .reduce(function(sum, d) { return sum + dividendNetTRY(d); }, 0);
}

function last12MonthsNetDividendTRY() {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 12);
  return state.dividends
    .filter(function(d) { return new Date(d.date + 'T00:00:00') >= cutoff; })
    .reduce(function(sum, d) { return sum + dividendNetTRY(d); }, 0);
}

function marketAllocation() {
  const byMarket = { BIST: 0, GLOBAL: 0 };
  state.holdings.forEach(function(h) { byMarket[h.market] += holdingValueTRY(h); });
  return byMarket;
}

function upcomingReminders() {
  const bySymbol = {};
  state.dividends.forEach(function(d) {
    if (!bySymbol[d.symbol] || d.date > bySymbol[d.symbol].date) bySymbol[d.symbol] = d;
  });
  return Object.keys(bySymbol).map(function(k) { return bySymbol[k]; })
    .sort(function(a, b) { return a.date < b.date ? 1 : -1; })
    .slice(0, 5);
}

/* ---------------- Snowball projection ---------------- */

function computeSnowball(opts) {
  const startValue = opts.startValue, startAnnualDividend = opts.startAnnualDividend,
        years = opts.years, growthRate = opts.growthRate, reinvest = opts.reinvest, annualAdd = opts.annualAdd;
  const rows = [];
  let value = startValue;
  let yieldPct = startValue > 0 ? startAnnualDividend / startValue : 0;
  let dividend = startAnnualDividend;

  for (let y = 1; y <= years; y++) {
    dividend = reinvest ? value * yieldPct : dividend * (1 + growthRate);
    if (reinvest) {
      value = value + dividend + annualAdd;
      yieldPct = yieldPct * (1 + growthRate);
    } else {
      value = value + annualAdd;
    }
    rows.push({ year: y, dividend: dividend, value: value });
  }
  return rows;
}

/* ---------------- Dividend frequency detection & projection ---------------- */

function symbolDividendHistory(symbol) {
  return state.dividends
    .filter(function(d) { return d.symbol === symbol; })
    .sort(function(a, b) { return a.date < b.date ? -1 : 1; });
}

function detectFrequencyDays(symbol) {
  const entries = symbolDividendHistory(symbol);
  if (entries.length < 2) return null;
  const gaps = [];
  for (let i = 1; i < entries.length; i++) {
    const d1 = new Date(entries[i-1].date + 'T00:00:00');
    const d2 = new Date(entries[i].date + 'T00:00:00');
    gaps.push((d2 - d1) / 86400000);
  }
  return gaps.reduce(function(a,b) { return a+b; }, 0) / gaps.length;
}

function defaultFrequencyDays(market) {
  return market === 'BIST' ? 365 : 91;
}

function annualNetDividendForHolding(h) {
  const entries = symbolDividendHistory(h.symbol);
  if (entries.length === 0) return 0;
  const last = entries[entries.length - 1];
  const freqDays = entries.length >= 2 ? detectFrequencyDays(h.symbol) : defaultFrequencyDays(h.market);
  const paymentsPerYear = 365 / freqDays;
  const netPerPayment = dividendNetTRY(last) * (Number(h.shares) / Number(last.shares || h.shares));
  return netPerPayment * paymentsPerYear;
}

function projectHoldingPayments(h, monthsAhead) {
  const entries = symbolDividendHistory(h.symbol);
  const results = [];
  const horizon = new Date();
  horizon.setMonth(horizon.getMonth() + monthsAhead);

  if (entries.length === 0) return results;
  const last = entries[entries.length - 1];
  const freqDays = entries.length >= 2 ? detectFrequencyDays(h.symbol) : defaultFrequencyDays(h.market);
  let cursor = new Date(last.date + 'T00:00:00');
  const basedOnYear = cursor.getFullYear();
  let guard = 0;
  while (guard < 40) {
    cursor = new Date(cursor.getTime() + Math.round(freqDays) * 86400000);
    if (cursor > horizon) break;
    if (cursor > new Date()) {
      results.push({
        symbol: h.symbol, market: h.market, date: cursor.toISOString().slice(0,10),
        perShare: last.perShare, shares: h.shares, currency: h.currency,
        estimate: true, basedOnYear: basedOnYear,
      });
    }
    guard++;
  }
  return results;
}

function allProjectedPayments(monthsAhead) {
  let out = [];
  state.holdings.forEach(function(h) {
    out = out.concat(projectHoldingPayments(h, monthsAhead));
  });
  return out.sort(function(a,b) { return a.date < b.date ? -1 : 1; });
}

function avatarColor(symbol) {
  const palette = ['#1D4536', '#C9A24B', '#2C6349', '#A0483F', '#7A6A2E', '#3C7A5A'];
  let hash = 0;
  for (let i = 0; i < symbol.length; i++) hash = (hash * 31 + symbol.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}

/* ---------------- Logos (falls back to colored initial when no logo exists) ---------------- */

const LOGOS = {
  'ISMEN': 'data:image/png;base64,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',
  'JEPQ': 'data:image/webp;base64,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',
  'DOAS': 'logos/doas.png',
  'TUPRS': 'logos/tuprs.png',
  'AKSA': 'logos/aksa.png',
  'DGRO': 'logos/dgro.webp',
  'SCHD': 'logos/schd.png',
};

const ASSET_NAMES={DGRO:'iShares Core Dividend Growth ETF',SCHD:'Schwab U.S. Dividend Equity ETF',JEPQ:'J.P. Morgan Nasdaq Equity Premium Income ETF',ISMEN:'İş Yatırım',TUPRS:'Tüpraş',DOAS:'Doğuş Otomotiv',AKSA:'Aksa Akrilik',NETGL:'Net Global Lojistik'};
function assetName(symbol,market){return ASSET_NAMES[symbol] || (market==='BIST'?'BIST hissesi':'ABD hissesi / ETF');}
function avatarHtml(symbol) {
  const logo = LOGOS[symbol];
  if (logo) {
    return `<div class="avatar avatar-logo"><img src="${logo}" alt="${symbol}" loading="lazy"></div>`;
  }
  return `<div class="avatar" style="background:${avatarColor(symbol)}">${symbol.charAt(0)}</div>`;
}

function fetchJsonWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(function() { controller.abort(); }, timeoutMs || 25000);
  return fetch(url, Object.assign({}, options || {}, { signal: controller.signal }))
    .then(function(res) {
      if (res.status === 401 || res.status === 403) {
        throw new Error('Fiyat servisine erişilemiyor (' + res.status + '). Yayın erişim ayarlarını kontrol edin.');
      }
      if (res.status === 404) {
        const err = new Error('Fiyat servisi bulunamadı (404). Uygulamanın sunucu fonksiyonlarıyla birlikte yayınlanması gerekiyor.');
        err.status = 404;
        throw err;
      }
      if (!res.ok) throw new Error('Servis HTTP ' + res.status + ' hatası verdi. Bir süre sonra yeniden deneyin.');
      return res.json().catch(function() {
        throw new Error('Fiyat servisi geçerli veri göndermedi. Yayın ayarlarını kontrol edin.');
      });
    }).catch(function(err) {
      if (err.name === 'AbortError') throw new Error('İstek zaman aşımına uğradı. Bağlantınızı kontrol edip yeniden deneyin.');
      throw err;
    }).finally(function() { clearTimeout(timer); });
}

function fetchLiveFX() {
  // TRY=X quotes are TRY per one USD; use our working same-origin price service.
  return fetchMarketQuotes([{ symbol: 'TRY=X', market: 'GLOBAL' }]).then(function(payload) {
    const quote = payload.quotes.find(function(q) {
      return q.symbol === 'TRY=X' && q.market === 'GLOBAL' && q.currency === 'TRY';
    });
    const rate = quote && Number(quote.price);
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error('USD/TRY kuru alınamadı. Önceki kur korunuyor.');
    }
    state.settings.usdTryRate = rate;
    state.settings.fxUpdated = new Date().toISOString();
    state.settings.fxQuoteTime = quote.updatedAt || null;
    state.settings.fxSource = quote.source || 'Piyasa verisi';
    saveState();
    return rate;
  });
}

/* ---------------- Market prices ---------------- */

let priceRefreshInFlight = false;

function marketDataAgeMinutes() {
  if (!state.settings.pricesUpdated) return Infinity;
  const t = new Date(state.settings.pricesUpdated).getTime();
  if (!isFinite(t)) return Infinity;
  return (Date.now() - t) / 60000;
}

function priceStatusText() {
  if (!state.settings.pricesUpdated) return 'Henüz otomatik fiyat güncellemesi yapılmadı.';
  const d = new Date(state.settings.pricesUpdated);
  const age = marketDataAgeMinutes();
  const when = d.toLocaleString('tr-TR', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' });
  if (age < 2) return 'Fiyatlar az önce güncellendi · ' + when;
  if (age < 60) return 'Son fiyat güncellemesi ' + Math.round(age) + ' dk önce · ' + when;
  return 'Son fiyat güncellemesi · ' + when;
}

function fetchPortfolioQuotes() {
  if (!state.holdings.length) return Promise.resolve({ quotes: [], errors: [] });
  return fetchMarketQuotes(state.holdings.map(function(h) {
    return { symbol: h.symbol, market: h.market };
  }));
}

function fetchMarketQuotes(positions) {
  const request = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ positions: positions }),
    cache: 'no-store',
  };
  return fetchJsonWithTimeout(new URL('api/quotes', document.baseURI).href, request).catch(function(err) {
    if (err.status !== 404) throw err;
    return fetchJsonWithTimeout('/.netlify/functions/quotes', request);
  }).then(function(payload) {
    if (!payload || !Array.isArray(payload.quotes) || !Array.isArray(payload.errors)) {
      throw new Error('Fiyat servisinin yanıtı beklenen biçimde değil.');
    }
    return payload;
  });
}

function marketRefreshSummary(result) {
  let message = result.updated + ' pozisyon güncellendi.';
  if (result.errors.length) {
    message += ' Alınamayan fiyatlar: ' + result.errors.slice(0, 3).map(function(e) {
      return e.symbol + ': ' + (e.error || 'Fiyat alınamadı');
    }).join(' / ');
    if (result.errors.length > 3) message += ' (ve ' + (result.errors.length - 3) + ' diğer sembol)';
  }
  if (result.fx !== null && result.fx !== undefined) message += ' Güncel kur: 1 USD = ' + Number(result.fx).toFixed(4) + ' TL.';
  if (result.fxError) message += ' Döviz kuru güncellenemedi; hesaplamalarda önceki kur kullanılıyor.';
  return message;
}

function applyQuotes(payload) {
  const quotes = (payload && payload.quotes) || [];
  let updated = 0;
  quotes.forEach(function(q) {
    const matches = state.holdings.filter(function(x) {
      return x.symbol.toUpperCase() === q.symbol.toUpperCase() && x.market === q.market;
    });
    if (!matches.length || q.price === null || q.price === undefined || !isFinite(Number(q.price)) || Number(q.price) <= 0) return;
    matches.forEach(function(h) {
    h.currentPrice = Number(q.price);
    h.previousClose = (q.previousClose !== null && q.previousClose !== undefined && isFinite(Number(q.previousClose))) ? Number(q.previousClose) : null;
    h.priceUpdatedAt = q.updatedAt || new Date().toISOString();
    h.priceSource = q.source || 'Piyasa verisi';
    h.priceAuto = true;
    if (q.currency && (q.currency === 'TRY' || q.currency === 'USD')) h.currency = q.currency;
    updated++;
    });
  });
  if (updated > 0) state.settings.pricesUpdated = new Date().toISOString();
  saveState();
  return updated;
}

function refreshAllMarketData(options) {
  options = options || {};
  if (priceRefreshInFlight) return Promise.reject(new Error('Fiyat güncellemesi zaten devam ediyor.'));
  priceRefreshInFlight = true;
  const quotePromise = fetchPortfolioQuotes();
  let fxError = null;
  const fxPromise = fetchLiveFX().catch(function(err){ fxError = err.message; return null; });
  return Promise.all([quotePromise, fxPromise]).then(function(results) {
    const payload = results[0] || {};
    const updated = applyQuotes(payload);
    return { updated: updated, errors: payload.errors || [], fx: results[1], fxError: fxError };
  }).finally(function() {
    priceRefreshInFlight = false;
  });
}

function maybeAutoRefreshPrices() {
  if (!state.settings.autoPriceRefresh || !state.holdings.length || !navigator.onLine || priceRefreshInFlight) return;
  const minutes = Number(state.settings.priceRefreshMinutes) || 15;
  const hasMissingPrice = state.holdings.some(function(h) { return h.currentPrice === null || h.currentPrice === undefined || h.currentPrice === ''; });
  if (!hasMissingPrice && marketDataAgeMinutes() < minutes) return;
  refreshAllMarketData().then(function(result) {
    if (result.updated > 0 || result.fx !== null) render();
  }).catch(function(err) {
    console.warn('Automatic market refresh failed:', err);
  });
}

/* ---------------- Declared ETF payments and device notifications ---------------- */

const REMINDER_STORAGE_KEY = 'kartopu_push_v1';
function loadReminderPrefs() {
  try { return Object.assign({ enabled: false, symbols: ['JEPQ', 'SCHD'], token: null, subscription: null }, JSON.parse(localStorage.getItem(REMINDER_STORAGE_KEY) || '{}')); }
  catch (_) { return { enabled: false, symbols: ['JEPQ', 'SCHD'], token: null, subscription: null }; }
}
let reminderPrefs = loadReminderPrefs();
let reminderDraftSymbols = reminderPrefs.symbols.slice();
let etfCalendar = { funds: [], today: null, loadedAt: 0, attemptedAt: 0, loading: false, error: false };
function saveReminderPrefs() { localStorage.setItem(REMINDER_STORAGE_KEY, JSON.stringify(reminderPrefs)); }
function escapeReminderText(value) {
  return String(value || '').replace(/[&<>"']/g, function(ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]; });
}
function pushUnavailableReason() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && !(navigator.standalone || window.matchMedia('(display-mode: standalone)').matches)) return 'Bildirim için Kartopu’yu Safari’den Ana Ekrana Ekle ve simgesinden aç.';
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'Bu tarayıcıda bildirim desteği yok. iPhone’da iOS 16.4 veya daha yeni bir sürüm ve ana ekran uygulaması gerekir.';
  if (Notification.permission === 'denied') return 'Bildirim izni kapalı. iPhone Ayarlar > Bildirimler > Kartopu bölümünden izin verip yeniden aç.';
  return '';
}
async function reminderRequest(name, options) {
  const controller = new AbortController();
  const timer = setTimeout(function() { controller.abort(); }, 20000);
  try {
    const response = await fetch('/.netlify/functions/' + name, Object.assign({ cache: 'no-store' }, options || {}, { signal: controller.signal }));
    let data;
    try { data = await response.json(); } catch (_) { throw new Error('Bildirim servisi geçerli yanıt vermedi.'); }
    if (!response.ok) throw new Error(data.error || 'Bildirim servisi hatası (' + response.status + ').');
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('Bildirim isteği zaman aşımına uğradı. Yeniden dene.');
    throw err;
  } finally { clearTimeout(timer); }
}
async function refreshEtfCalendar(force) {
  if (etfCalendar.loading || (!force && Date.now() - etfCalendar.attemptedAt < 60000)) return;
  if (!force && etfCalendar.loadedAt && Date.now() - etfCalendar.loadedAt < 3600000) return;
  etfCalendar.loading = true;
  etfCalendar.attemptedAt = Date.now();
  try {
    const data = await reminderRequest('dividend-calendar');
    if (!Array.isArray(data.funds) || !/^\d{4}-\d{2}-\d{2}$/.test(data.today || '')) throw new Error('Takvim yanıtı geçersiz.');
    etfCalendar = { funds: data.funds, today: data.today, loadedAt: Date.now(), attemptedAt: Date.now(), loading: false, error: false };
  } catch (_) { etfCalendar.loading = false; etfCalendar.error = true; }
  if (['calendar','reminders','settings','dashboard','dividends'].includes(state.activeTab)) render();
}
function renderEtfReminderCard() {
  const reason = pushUnavailableReason();
  const enabled = reminderPrefs.enabled && !reason;
  const rows = ['JEPQ', 'SCHD'].map(function(symbol) {
    const fund = etfCalendar.funds.find(function(f) { return f.symbol === symbol; });
    const events = fund && Array.isArray(fund.events) ? fund.events : [];
    const next = events.filter(function(event) { return event.paymentDate >= etfCalendar.today; }).sort(function(a,b) { return a.paymentDate.localeCompare(b.paymentDate); })[0];
    const status = next ? (next.paymentDate === etfCalendar.today ? 'Bugün ödeme günü' : 'Sonraki ödeme: ' + fmtDate(next.paymentDate)) : (fund ? 'Kaynakta yaklaşan ödeme tarihi bulunmuyor.' : 'Ödeme takvimi bekleniyor.');
    return `<div class="switch-row" style="gap:12px; align-items:center;">
      ${avatarHtml(symbol)}
      <div style="flex:1; min-width:0;">
        <strong>${symbol}</strong>
        <div class="helper-text" style="margin:4px 0;">${escapeReminderText(status)}</div>
        ${next ? '<div class="helper-text" style="margin:3px 0;">Temettü ayrılma tarihi: ' + escapeReminderText(fmtDate(next.exDate)) + '</div><div class="helper-text" style="margin:3px 0;">' + escapeReminderText(next.source) + (next.scheduled ? ' · İlan edilen takvim; değişebilir.' : ' · Açıklanan ödeme.') + '</div>' : ''}
        ${fund && fund.checkedAt ? '<div class="helper-text" style="margin:3px 0;">Son kontrol · ' + (fund.stale ? 'Son alınan kayıt · ' : 'Kontrol: ') + escapeReminderText(new Date(fund.checkedAt).toLocaleString('tr-TR')) + '</div>' : ''}
      </div>
      <label style="display:flex;gap:6px;align-items:center;font-size:14px;">
        <input type="checkbox" data-reminder-etf="${symbol}" ${reminderDraftSymbols.includes(symbol) ? 'checked' : ''} style="width:20px;height:20px;"> Hatırlat
      </label>
    </div>`;
  }).join('');
  return `<div class="card" id="etf-reminders">
    <div class="card-title">ETF Temettü Hatırlatmaları</div>
    <p class="helper-text">JEPQ ve SCHD’nin açıklanan ödeme günlerinde Türkiye saatiyle 10.00’da hatırlatma. Hesabına geçiş zamanı aracı kurumuna göre değişebilir.</p>
    ${rows}
    <p class="helper-text">${enabled ? 'Bu cihaz için bildirimler açık. Değiştirdiğin ETF seçimlerini aşağıdan kaydet.' : escapeReminderText(reason || 'Bildirimler bu cihaz için kapalı.')}</p>
    <button class="btn btn-gold" id="enable-etf-push" style="width:100%;margin-bottom:8px;" ${reason ? 'disabled' : ''}>${enabled ? 'Tercihleri Kaydet' : 'Bildirimleri Etkinleştir'}</button>
    ${enabled ? '<button class="btn btn-ghost" id="test-etf-push" style="width:100%;margin-bottom:8px;">Test Bildirimi Gönder</button>' : ''}
    ${reminderPrefs.enabled ? '<button class="btn btn-ghost" id="disable-etf-push" style="width:100%;margin-bottom:8px;">Bu Cihazda Bildirimleri Kapat</button>' : ''}
    <button class="btn btn-ghost" id="refresh-etf-calendar" style="width:100%;">Ödeme Takvimini Yenile</button>
    <p class="helper-text" id="etf-push-status" role="status" aria-live="polite">${etfCalendar.error ? 'Takvim alınamadı. Son kontrolü görmeden yeni tarihin kesinleştiğini varsayma; internet bağlantısını ve yayını kontrol et.' : ''}</p>
    <p class="helper-text">Bildirim açıldığında yalnızca cihazın bildirim aboneliği ve ETF seçimlerin kaydedilir. Portföy adedin, maliyetin ve bakiyen gönderilmez. Bildirimler bu cihaz içindir.</p>
  </div>`;
}
function reminderStatus(message) {
  const el = document.getElementById('etf-push-status');
  if (el) el.textContent = message;
}
function publicKeyBytes(value) {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(raw, function(c) { return c.charCodeAt(0); });
}
function attachEtfReminderHandlers() {
  const enable = document.getElementById('enable-etf-push');
  if (!enable) return;
  document.querySelectorAll('[data-reminder-etf]').forEach(function(input) {
    input.addEventListener('change', function() {
      reminderDraftSymbols = Array.from(document.querySelectorAll('[data-reminder-etf]:checked')).map(function(el) { return el.dataset.reminderEtf; });
    });
  });
  enable.addEventListener('click', async function() {
    const symbols = Array.from(document.querySelectorAll('[data-reminder-etf]:checked')).map(function(el) { return el.dataset.reminderEtf; });
    if (!symbols.length) { reminderStatus('En az bir ETF seç.'); return; }
    if (!navigator.onLine) { reminderStatus('Bildirimleri açmak için internete bağlan.'); return; }
    enable.disabled = true;
    reminderStatus('Bildirim izni ve cihaz kaydı kontrol ediliyor…');
    let created = false;
    let subscription;
    try {
      // iOS requires the permission prompt directly within this user gesture.
      const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Bildirim izni verilmedi. İstediğinde yeniden deneyebilirsin.');
      const registration = await navigator.serviceWorker.ready;
      const config = await reminderRequest('push-subscription');
      subscription = await registration.pushManager.getSubscription();
      if (!subscription) { subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKeyBytes(config.publicKey) }); created = true; }
      const saved = await reminderRequest('push-subscription', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: subscription.toJSON(), symbols: symbols, token: reminderPrefs.token }),
      });
      if (!saved.ok || !saved.token) throw new Error('Cihaz kaydı tamamlanamadı. Yeniden dene.');
      reminderPrefs = { enabled: true, symbols: saved.symbols, token: saved.token, subscription: subscription.toJSON() };
      reminderDraftSymbols = saved.symbols.slice();
      saveReminderPrefs();
      render();
      reminderStatus('Bildirimler açıldı. Şimdi test bildirimi gönderebilirsin.');
    } catch (err) {
      if (created && subscription) await subscription.unsubscribe().catch(function() {});
      enable.disabled = false;
      reminderStatus('Bildirim açılmadı: ' + err.message);
    }
  });
  const disable = document.getElementById('disable-etf-push');
  if (disable) disable.addEventListener('click', async function() {
    disable.disabled = true;
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = registration ? await registration.pushManager.getSubscription() : null;
      const value = subscription ? subscription.toJSON() : reminderPrefs.subscription;
      let serverRemoved = true;
      if (value) {
        try { await reminderRequest('push-subscription', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: value, token: reminderPrefs.token }) }); }
        catch (_) { serverRemoved = false; }
      }
      if (subscription) await subscription.unsubscribe();
      reminderPrefs = { enabled: false, symbols: reminderPrefs.symbols, token: null, subscription: null };
      saveReminderPrefs(); render();
      reminderStatus(serverRemoved ? 'Bu cihaz için bildirimler kapatıldı.' : 'Cihazın bildirim aboneliği kapatıldı. Sunucudaki eski kayıt erişilemez olduğunda temizlenecek.');
    } catch (err) { disable.disabled = false; reminderStatus('Bildirimler kapatılamadı: ' + err.message); }
  });
  const test = document.getElementById('test-etf-push');
  if (test) test.addEventListener('click', async function() {
    test.disabled = true;
    try {
      const result = await reminderRequest('push-subscription', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'test', subscription: reminderPrefs.subscription, token: reminderPrefs.token }) });
      if (!result.ok) throw new Error('Test gönderilemedi.');
      reminderStatus('Test bildirimi gönderildi. Bildirim Merkezi’ni kontrol et.');
    } catch (err) { reminderStatus('Test gönderilemedi: ' + err.message); }
    finally { test.disabled = false; }
  });
  document.getElementById('refresh-etf-calendar').addEventListener('click', function() {
    this.disabled = true; reminderStatus('Ödeme takvimi kontrol ediliyor…'); refreshEtfCalendar(true);
  });
  refreshEtfCalendar(false);
}


/* ---------------- Portfolio presentation ---------------- */

function normalizeState(data) {
  const settings = Object.assign({}, deepClone(DEFAULT_STATE.settings), data.settings || {});
  settings.snowball = Object.assign({}, DEFAULT_STATE.settings.snowball, (data.settings || {}).snowball || {});
  if (!data.settings || !data.settings.dividendGoalCurrency) {
    settings.dividendGoalCurrency = Number((data.settings || {}).dividendGoalAnnual) > 0 ? 'TRY' : 'USD';
  }
  if (!['TRY', 'USD'].includes(settings.displayCurrency)) settings.displayCurrency = 'TRY';
  if (!['TRY', 'USD'].includes(settings.dividendGoalCurrency)) settings.dividendGoalCurrency = 'USD';
  const rawGoals = (data.settings || {}).dividendGoalsByYear;
  settings.dividendGoalsByYear = {};
  if (rawGoals && typeof rawGoals === 'object' && !Array.isArray(rawGoals)) {
    Object.entries(rawGoals).forEach(([year, record]) => {
      if (/^20\d{2}$/.test(year) && record && ['TRY','USD'].includes(record.currency) && Number.isFinite(record.amount) && record.amount >= 0) settings.dividendGoalsByYear[year] = {currency:record.currency,amount:record.amount};
    });
  }
  // Legacy target belongs to 2026, the year of this release; do not copy it to other years.
  if (!rawGoals || !Object.keys(settings.dividendGoalsByYear).length) {
    const currency = settings.dividendGoalCurrency;
    const amount = Number(currency==='USD'?settings.dividendGoalUSD:settings.dividendGoalAnnual);
    settings.dividendGoalsByYear['2026'] = {currency, amount:Number.isFinite(amount)&&amount>=0?amount:0};
  }
  return Object.assign({}, deepClone(DEFAULT_STATE), data, { settings: settings, buyTargets: Array.isArray(data.buyTargets)?data.buyTargets:[] });
}
function displayCurrency() { return state.settings.displayCurrency === 'USD' ? 'USD' : 'TRY'; }
function fromTRY(value, currency) { return currency === 'USD' ? value / state.settings.usdTryRate : value; }
function displayMoney(value) { return fmtMoney(fromTRY(value, displayCurrency()), displayCurrency()); }
function signedPercent(value) { return (value >= 0 ? '+' : '−') + '%' + Math.abs(value * 100).toLocaleString('tr-TR', { maximumFractionDigits: 1 }); }
function dividendNetNative(d) {
  if (d.netAmount !== null && d.netAmount !== undefined && d.netAmount !== '' && Number.isFinite(Number(d.netAmount)) && Number(d.netAmount) >= 0) return Number(d.netAmount);
  return Number(d.perShare) * Number(d.shares) * (1 - withholdingRateFor(d.market));
}
function receiptYear() { return Number(state.settings.dividendYear) || new Date().getFullYear(); }
function receivedForYear(year) { return state.dividends.filter(function(d) { return validReportDate(d.date) && d.date<=localToday() && Number(String(d.date).slice(0, 4)) === Number(year); }); }
function netDividendsInCurrency(year, currency) {
  return incomeReport(year,null,currency).total;
}
function currentGoalYear() { return Number(localToday().slice(0,4)); }
function goalRecord(year) {
  const record=(state.settings.dividendGoalsByYear||{})[String(year)];
  return record || {currency:state.settings.dividendGoalCurrency==='TRY'?'TRY':'USD',amount:0};
}
function setAnnualGoal(year,currency,amount) {
  if (!Number.isInteger(year)||year<2000||year>2099||!['TRY','USD'].includes(currency)||!Number.isFinite(amount)||amount<=0) return false;
  if (!state.settings.dividendGoalsByYear) state.settings.dividendGoalsByYear={};
  state.settings.dividendGoalsByYear[String(year)]={currency,amount};
  if (year===currentGoalYear()) {
    state.settings.dividendGoalCurrency=currency;
    state.settings[currency==='USD'?'dividendGoalUSD':'dividendGoalAnnual']=amount;
  }
  return true;
}
function goalSummary(year) {
  const {currency,amount:goal}=goalRecord(year);
  const received = netDividendsInCurrency(year, currency);
  return { currency, goal, received, ratio: goal > 0 ? received / goal : 0, remaining: Math.max(0, goal - received) };
}
function goalYears(selected) {
  const now=currentGoalYear(), years=new Set([now-1,now,now+1,now+2,Number(selected)]);
  Object.keys(state.settings.dividendGoalsByYear||{}).forEach(y=>years.add(Number(y)));
  state.dividends.forEach(d=>{if(validReportDate(d.date))years.add(Number(d.date.slice(0,4)));});
  return [...years].filter(y=>Number.isInteger(y)&&y>=2000&&y<=2099).sort((a,b)=>a-b);
}
function dashboardGoalYear() { const y=Number(state.settings.goalViewYear);return Number.isInteger(y)&&y>=2000&&y<=2099?y:currentGoalYear(); }
function openAnnualGoalEditor(initialYear) {
  const overlay=document.createElement('div'); overlay.className='overlay';
  overlay.innerHTML=`<div class="sheet annual-goal-sheet" role="dialog" aria-modal="true" aria-label="Yıllık temettü hedefini düzenle"><div class="sheet-head"><h2>Yıllık Temettü Hedefi</h2><button class="close-x" aria-label="Kapat">✕</button></div><div class="field"><label for="annual-goal-year">Hedef yılı</label><input id="annual-goal-year" type="number" min="2000" max="2099" step="1" value="${Number(initialYear)||currentGoalYear()}"></div><div class="goal-currency-row annual-goal-editor-row"><label>Hedef tutarı</label><div class="currency-toggle goal-currency-toggle" role="group" aria-label="Hedef para birimi"><button type="button" data-edit-goal-currency="TRY">TL</button><button type="button" data-edit-goal-currency="USD">USD</button></div></div><div class="field"><input id="annual-goal-amount" type="number" min="0.01" step="any" inputmode="decimal" aria-label="Hedef tutarı"></div><div class="annual-goal-preview" id="annual-goal-preview"></div><p class="helper-text">Hedef, seçilen yıl ve para biriminde sabit kalır. Diğer yıllar ve ödeme kayıtları değişmez.</p><button class="btn btn-primary" id="annual-goal-save">✓ Kaydet</button><button class="btn btn-ghost" id="annual-goal-cancel">İptal</button></div>`;
  document.body.appendChild(overlay);
  const el=id=>overlay.querySelector('#'+id), year=()=>Number(el('annual-goal-year').value); let currency;
  const refresh=()=>{const amount=Number(el('annual-goal-amount').value),y=year();const valid=Number.isInteger(y)&&y>=2000&&y<=2099;const received=valid?netDividendsInCurrency(y,currency):0;overlay.querySelectorAll('[data-edit-goal-currency]').forEach(b=>{const active=b.dataset.editGoalCurrency===currency;b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));});el('annual-goal-preview').textContent='Mevcut durum: '+fmtMoney(received,currency)+' · '+(amount>0?'Hedefe kalan: '+fmtMoney(Math.max(0,amount-received),currency)+' (%'+Math.round(received/amount*100)+')':'Hedef tutarını gir');el('annual-goal-save').disabled=!(valid&&Number.isFinite(amount)&&amount>0);};
  const load=()=>{const record=goalRecord(year());currency=record.currency;el('annual-goal-amount').value=record.amount||'';refresh();};
  el('annual-goal-year').addEventListener('change',load);el('annual-goal-amount').addEventListener('input',refresh);
  overlay.querySelectorAll('[data-edit-goal-currency]').forEach(b=>b.onclick=()=>{if(currency!==b.dataset.editGoalCurrency){currency=b.dataset.editGoalCurrency;const record=goalRecord(year());el('annual-goal-amount').value=record.currency===currency&&record.amount>0?record.amount:'';refresh();}});
  const close=()=>overlay.remove();overlay.querySelector('.close-x').onclick=close;el('annual-goal-cancel').onclick=close;overlay.onclick=e=>{if(e.target===overlay)close();};
  el('annual-goal-save').onclick=()=>{const y=year();if(!setAnnualGoal(y,currency,Number(el('annual-goal-amount').value)))return;state.settings.goalViewYear=y;saveState();close();render();};load();
}
function shortDate(value) {
  return new Date(value + 'T12:00:00').toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' });
}
function localToday() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  return ['year','month','day'].map(function(type) { return parts.find(function(p) { return p.type === type; }).value; }).join('-');
}
function hasCurrentPrice(h) { return h.currentPrice !== null && h.currentPrice !== undefined && h.currentPrice !== '' && Number(h.currentPrice) > 0; }
function paymentKey(event) { return event.symbol + ':' + event.paymentDate; }
function preservedPaymentKey(record, symbol, market) {
  return market==='GLOBAL' && typeof record.scheduledPaymentKey==='string' && record.scheduledPaymentKey.startsWith(symbol+':') ? record.scheduledPaymentKey : null;
}
function hasPaymentRecord(event) {
  return state.dividends.some(function(d) { return d.scheduledPaymentKey === paymentKey(event) || (String(d.symbol).toUpperCase() === event.symbol && d.market === 'GLOBAL' && d.date === event.paymentDate); });
}
function declaredPaymentEvents(year) {
  const today = localToday();
  const cutoff = new Date(today + 'T12:00:00'); cutoff.setDate(cutoff.getDate() - 14);
  const cutoffISO = cutoff.toISOString().slice(0, 10);
  const found = new Map();
  etfCalendar.funds.forEach(function(fund) {
    (fund.events || []).forEach(function(event) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(event.paymentDate) || event.paymentDate < cutoffISO) return;
      if (year && Number(event.paymentDate.slice(0,4)) !== Number(year)) return;
      if (!hasPaymentRecord(event)) found.set(paymentKey(event), Object.assign({}, event, { stale: !!fund.stale }));
    });
  });
  return Array.from(found.values()).sort(function(a,b) { return a.paymentDate.localeCompare(b.paymentDate); });
}
function renderCurrencyToggle() {
  return `<div class="currency-toggle" role="group" aria-label="Toplamların para birimi"><button data-display-currency="TRY" aria-pressed="${displayCurrency()==='TRY'}" class="${displayCurrency()==='TRY'?'active':''}">TL</button><button data-display-currency="USD" aria-pressed="${displayCurrency()==='USD'}" class="${displayCurrency()==='USD'?'active':''}">USD</button></div>`;
}
function renderGoalCard(year) {
  const summary = goalSummary(year);
  const currency = ['TRY','USD'].includes(state.settings.goalDisplayCurrency) ? state.settings.goalDisplayCurrency : summary.currency;
  const rate = Number(state.settings.usdTryRate);
  const converted = currency !== summary.currency;
  const validRate = Number.isFinite(rate) && rate > 0;
  const money = value => converted && !validRate ? '—' : fmtMoney(converted ? (currency==='USD' ? value/rate : value*rate) : value, currency, {decimals:currency==='USD'?2:0});
  const percent = Math.round(summary.ratio * 100);
  const historical = Number(year) !== Number(localToday().slice(0,4));
  return `<section class="card goal-card" aria-label="Yıllık temettü hedefi">
    <div class="section-heading"><h2>Yıllık Temettü Hedefi</h2>${state.activeTab==='dashboard'?`<select class="goal-year-select" aria-label="Hedef yılı" data-goal-view-year>${goalYears(year).map(y=>`<option value="${y}" ${y===Number(year)?'selected':''}>${y}</option>`).join('')}</select>`:`<span>${year}</span>`}</div>
    <div class="goal-currency-row"><button class="text-button goal-edit-button" data-edit-annual-goal="${year}">✎ Hedefi düzenle</button><div class="currency-toggle goal-currency-toggle" role="group" aria-label="Temettü hedefi gösterim para birimi"><button data-goal-display-currency="TRY" aria-pressed="${currency==='TRY'}" class="${currency==='TRY'?'active':''}">TL</button><button data-goal-display-currency="USD" aria-pressed="${currency==='USD'}" class="${currency==='USD'?'active':''}">USD</button></div></div>
    <div class="goal-value"><strong>${money(summary.received)}</strong><span>${summary.goal>0?'/ '+money(summary.goal):'/ Hedef yok'}</span></div>
    <div class="goal-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(100,percent)}" aria-label="Temettü hedefi gerçekleşmesi"><span style="width:${Math.min(100,Math.max(0,percent))}%">${percent>8?'%'+percent:''}</span></div>
    <div class="goal-remaining"><span>${summary.goal<=0?'Hedef belirle':summary.remaining>0?'Hedefe kalan':'Hedef tamamlandı'}</span><strong>${summary.goal>0?money(summary.remaining):'—'}</strong></div>
    <div class="goal-received"><span>${historical?year+' yılı net temettüsü':'Bu yıl alınan net temettü'}</span><strong>${money(summary.received)}</strong></div>
    ${summary.currency==='USD' && receivedForYear(year).some(function(d){return d.currency==='TRY';}) ? '<p class="helper-text">Farklı para birimindeki ödemeler kayıtlı kurla, kur yoksa güncel kurla çevrilir.</p>' : ''}
    ${converted ? `<p class="helper-text goal-fx-note">${validRate?'Son kayıtlı kur: 1 USD = '+fmtMoney(rate,'TRY',{decimals:4})+' · Gösterim amaçlı dönüşüm.':'Kur bilgisi geçersiz; dönüşüm yapılamadı.'}</p>` : ''}
  </section>`;
}
function renderAllocationCard() {
  const allocation = marketAllocation();
  const total = allocation.BIST + allocation.GLOBAL;
  const bist = total > 0 ? allocation.BIST / total * 100 : 0;
  const global = total > 0 ? allocation.GLOBAL / total * 100 : 0;
  return `<section class="card allocation-card"><h2>Portföy Dağılımı</h2>${total>0?`<div class="allocation-track" aria-label="BIST yüzde ${Math.round(bist)}, ABD yüzde ${Math.round(global)}"><span class="allocation-bist" style="width:${bist}%"></span><span class="allocation-global" style="width:${global}%"></span><div class="allocation-labels"><span>BIST %${Math.round(bist)}</span><span>ABD %${Math.round(global)}</span></div></div>`:'<p class="helper-text">Varlık eklediğinde dağılımın burada görünecek.</p>'}</section>`;
}
function renderDataFreshness() {
  const format = function(value) { return value ? new Date(value).toLocaleString('tr-TR', { day:'numeric', month:'short',hour:'2-digit',minute:'2-digit' }) : 'bekleniyor'; };
  return `<p class="data-freshness">Fiyat kontrolü: ${format(state.settings.pricesUpdated)}<br>Kur: ${format(state.settings.fxUpdated)} · 1 USD = ${fmtMoney(state.settings.usdTryRate,'TRY',{decimals:2})}</p>`;
}
function renderLatestReceipts(limit, year) {
  const items = (year ? receivedForYear(year) : state.dividends).slice().sort(function(a,b) { return b.date.localeCompare(a.date); }).slice(0,limit);
  return `<section class="card receipts-card"><div class="section-heading"><h2>Son Alınan Ödemeler</h2>${items.length?'<button class="text-button" data-nav="dividends" data-show-receipts>Tümü</button>':''}</div>${items.length ? items.map(function(d){return `<button class="receipt-row" data-dividend-id="${escapeReminderText(d.id)}"><span class="asset-identity">${avatarHtml(d.symbol)}<span><strong>${escapeReminderText(d.symbol)}</strong><small>${fmtDate(d.date)}</small></span></span><strong class="receipt-amount">${fmtMoney(dividendNetNative(d),d.currency)}</strong></button>`;}).join('') : '<p class="helper-text">Kaydettiğin gerçek ödemeler burada görünecek.</p>'}</section>`;
}
function renderUpcomingCard() {
  const event = declaredPaymentEvents().find(function(item) { return item.paymentDate >= localToday(); });
  return `<section class="card upcoming-card"><div class="section-heading"><h2>Yaklaşan Ödeme</h2><button class="text-button" data-nav="calendar">Takvim</button></div>${event?`<button class="upcoming-payment" data-nav="dividends" data-show-expected><span class="asset-identity">${avatarHtml(event.symbol)}<span><strong>${escapeReminderText(event.symbol)}</strong><small>${shortDate(event.paymentDate)} · Ödeme günü</small></span></span><span class="calendar-mini">${TAB_ICONS.calendar}</span></button><p class="helper-text">${escapeReminderText(event.source)}${event.stale?' · Son alınan kayıt':event.scheduled?' · İlan edilen takvim':''}</p>`:`<p class="helper-text">${etfCalendar.error?'Ödeme takvimi alınamadı. Takvim sekmesinden tekrar deneyebilirsin.':etfCalendar.loadedAt?'Kaynaklarda yaklaşan yeni bir ödeme tarihi yok.':'Açıklanan ödeme tarihleri kontrol ediliyor…'}</p>`}</section>`;
}
function openExpectedPayment(event) {
  if (event.paymentDate > localToday()) return;
  if (hasPaymentRecord(event)) { alert('Bu ödeme için zaten bir kayıt var. Temettü > Alınan bölümünden düzenleyebilirsin.'); return; }
  const owned = state.holdings.filter(function(h) { return h.market === 'GLOBAL' && String(h.symbol).toUpperCase() === event.symbol; });
  openDividendForm(null, { market:'GLOBAL', symbol:event.symbol, date:event.paymentDate, perShare:event.amount || '', shares:owned.reduce(function(sum,h){return sum+Number(h.shares);},0) || '', currency:'USD', scheduledPaymentKey:paymentKey(event) });
}
function renderExpectedPayments(year) {
  const candidates = declaredPaymentEvents(year);
  return ['JEPQ','SCHD'].map(function(symbol) {
    const events = candidates.filter(function(event) { return event.symbol===symbol; }).slice(0,3);
    if (!events.length) return `<section class="card payment-card"><span class="asset-identity">${avatarHtml(symbol)}<span><strong>${symbol}</strong><small>${etfCalendar.error?'Takvim alınamadı. Takvim sekmesinden yenileyebilirsin.':etfCalendar.loadedAt?'Yeni ödeme tarihi bekleniyor.':'Ödeme takvimi kontrol ediliyor…'}</small></span></span></section>`;
    return events.map(function(event) {
      const future = event.paymentDate > localToday();
      const hasPosition = state.holdings.some(function(h) { return h.market==='GLOBAL' && String(h.symbol).toUpperCase()===symbol; });
      return `<section class="card payment-card"><span class="asset-identity">${avatarHtml(symbol)}<span><strong>${symbol}</strong><small>${shortDate(event.paymentDate)} · ${future?'Ödeme bekleniyor':event.paymentDate===localToday()?'Bugün ödeme günü':'Alındı kaydı bekleniyor'}</small></span></span><p class="payment-note">${event.amount!==null && event.amount!==undefined ? 'Açıklanan brüt: '+fmtMoney(event.amount,'USD',{decimals:4})+'/adet' : 'Tutar henüz doğrulanmadı.'}</p><button class="btn btn-primary" data-confirm-payment="${escapeReminderText(paymentKey(event))}" ${future?'disabled':''}>Hesabıma Geçti</button><p class="helper-text">${future?'Ödeme günü kayıt açılır.':!hasPosition?'Ödemeye hak kazanan adedi ve tutarı kontrol ederek gir.':'Adedi ve hesabına geçen tutarı kontrol ederek kaydet.'}${event.stale?' Kaynak güncellenemedi; tarih son alınan kayıttır.':''}</p></section>`;
    }).join('');
  }).join('');
}

/* ---------------- Monthly activity and received-dividend analytics ---------------- */

function validReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T12:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value;
}
function validReportMonth(value) { return typeof value==='string' && /^\d{4}-\d{2}$/.test(value) && validReportDate(value+'-01'); }
function parseOptionalFxRate(value) {
  if(value===null||value===undefined||String(value).trim()==='')return null;
  const number=Number(value);
  return Number.isFinite(number)&&number>0?number:NaN;
}
function analyticsCurrency() { return goalRecord(currentGoalYear()).currency; }
function convertReportAmount(amount, record, target) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0 || !['TRY','USD'].includes(record.currency) || !['TRY','USD'].includes(target)) return { amount: null, rateKind: null };
  if (record.currency===target) return { amount:value, rateKind:null };
  const storedRate = record.fxRate !== null && record.fxRate !== undefined && record.fxRate !== '' ? Number(record.fxRate) : NaN;
  const rate = Number.isFinite(storedRate) && storedRate > 0 ? storedRate : Number(state.settings.usdTryRate);
  if (!Number.isFinite(rate) || rate <= 0) return { amount:null, rateKind:'missing' };
  const converted=target==='TRY'?value*rate:value/rate;
  return { amount:Number.isFinite(converted)?converted:null, rateKind:Number.isFinite(storedRate)&&storedRate>0?'stored':'current' };
}
function reportReceipts() {
  const today=localToday();
  return state.dividends.filter(function(d){return validReportDate(d.date)&&d.date<=today&&['TRY','USD'].includes(d.currency)&&Number.isFinite(dividendNetNative(d))&&dividendNetNative(d)>=0;});
}
function reportBuys() {
  const today=localToday();
  return (state.transactions||[]).filter(function(t){return t.type==='BUY'&&validReportDate(t.date)&&t.date<=today&&['TRY','USD'].includes(t.currency)&&Number.isFinite(Number(t.shares))&&Number(t.shares)>0&&Number.isFinite(Number(t.price))&&Number(t.price)>0&&Number.isFinite(Number(t.shares)*Number(t.price));});
}
function summarizeReport(records, target, amountFor) {
  const summary={ total:0, stored:0, current:0, missing:0, rows:[] };
  records.forEach(function(record){
    const conversion=convertReportAmount(amountFor(record),record,target);
    if(conversion.amount===null){summary.missing++;return;}
    summary.total+=conversion.amount;
    if(conversion.rateKind)summary[conversion.rateKind]++;
    summary.rows.push(record);
  });
  return summary;
}
function incomeReport(year, month, currency) {
  const prefix=String(year)+(month?'-'+String(month).padStart(2,'0'):'');
  return summarizeReport(reportReceipts().filter(function(d){return month?d.date.slice(0,7)===prefix:d.date.slice(0,4)===prefix;}),currency||analyticsCurrency(),dividendNetNative);
}
function buyReport(month) {
  return summarizeReport(reportBuys().filter(function(t){return t.date.slice(0,7)===month;}),'TRY',function(t){return Number(t.shares)*Number(t.price);});
}
function reportRateNote(summary) {
  const notes=[];
  if(summary.stored)notes.push('Kayıtlara girilen işlem kurları kullanıldı.');
  if(summary.current)notes.push('Kur kaydı olmayan dövizli tutarlar güncel 1 USD = '+fmtMoney(state.settings.usdTryRate,'TRY',{decimals:4})+' kuruyla çevrildi.');
  if(summary.missing)notes.push('Geçerli kur bulunamadığı için '+summary.missing+' kayıt toplama alınamadı.');
  return notes.join(' ');
}
function shiftReportMonth(value, offset) {
  const date=new Date(value+'-01T12:00:00Z');
  date.setUTCMonth(date.getUTCMonth()+offset);
  return date.toISOString().slice(0,7);
}
function formatReportMonth(value) { return new Date(value+'-01T12:00:00Z').toLocaleDateString('tr-TR',{month:'long',year:'numeric',timeZone:'UTC'}); }
function selectedReportMonth() {
  const current=localToday().slice(0,7), selected=state.settings.summaryMonth;
  return validReportMonth(selected)&&selected<=current?selected:current;
}
function availableReportMonths() {
  const current=localToday().slice(0,7), months=new Set();
  for(let index=0;index<12;index++)months.add(shiftReportMonth(current,-index));
  reportBuys().concat(reportReceipts()).forEach(function(record){months.add(record.date.slice(0,7));});
  months.add(selectedReportMonth());
  return [...months].sort().reverse();
}
function selectedGrowthYear() {
  const current=Number(localToday().slice(0,4)), selected=Number(state.settings.growthYear);
  return Number.isInteger(selected)&&selected>=1900&&selected<=current?selected:current;
}
function availableGrowthYears() {
  return [...new Set([Number(localToday().slice(0,4)),selectedGrowthYear()].concat(reportReceipts().map(function(d){return Number(d.date.slice(0,4));})))].sort(function(a,b){return b-a;});
}
function dividendSeries(year) {
  return Array.from({length:12},function(_,index){const report=incomeReport(year,index+1);return { month:index+1,total:report.total,count:report.rows.length,current:report.current,stored:report.stored,missing:report.missing };});
}
function selectedGrowthMonth(year, series) {
  const today=localToday();
  const maxMonth=Number(today.slice(0,4))===year?Number(today.slice(5,7)):12;
  const selected=Number(state.settings.growthMonth);
  if(Number.isInteger(selected)&&selected>=1&&selected<=maxMonth)return selected;
  const recorded=series.filter(function(item){return item.count>0&&item.month<=maxMonth;});
  return recorded.length?recorded[recorded.length-1].month:maxMonth;
}
function compareIncomeMonths(year,month) {
  const value=String(year)+'-'+String(month).padStart(2,'0'), previous=shiftReportMonth(value,-1);
  const now=incomeReport(year,month), before=incomeReport(Number(previous.slice(0,4)),Number(previous.slice(5,7)));
  const change=before.rows.length&&now.rows.length&&before.total>0?(now.total-before.total)/before.total:null;
  return { current:now,previous:before,change:change,previousMonth:previous };
}
function renderAnalyticsLinks() {
  return `<div class="analytics-shortcuts"><button data-nav="monthly"><span class="shortcut-icon">${TAB_ICONS.calendar}</span><span><strong>Aylık Özet</strong><small>Alımlar ve ödemeler</small></span></button><button data-nav="growth"><span class="shortcut-icon">${TAB_ICONS.dashboard}</span><span><strong>Temettü Büyümesi</strong><small>Aydan aya ilerlemen</small></span></button></div>`;
}
function renderReportRows(records, kind) {
  const sorted=records.slice().sort(function(a,b){return b.date.localeCompare(a.date);});
  if(!sorted.length)return '<p class="helper-text report-empty">Bu ay için '+(kind==='buy'?'kayıtlı alım işlemi':'alınan temettü kaydı')+' yok.</p>';
  return sorted.map(function(record){
    const isBuy=kind==='buy';
    const symbol=record.symbol||((state.holdings.find(function(h){return h.id===record.holdingId;})||{}).symbol)||'Varlık';
    const amount=isBuy?Number(record.shares)*Number(record.price):dividendNetNative(record);
    const detail=isBuy?Number(record.shares).toLocaleString('tr-TR')+' adet · '+fmtMoney(record.price,record.currency,{decimals:2}):'Alınan net temettü';
    return `<${isBuy?'div':'button'} class="report-row" ${!isBuy?'data-dividend-id="'+escapeReminderText(record.id)+'"':''}><span class="asset-identity">${avatarHtml(symbol)}<span><strong>${escapeReminderText(symbol)}</strong><small>${detail}</small><small>${fmtDate(record.date)}</small></span></span><strong class="report-row-amount">${fmtMoney(amount,record.currency)}</strong></${isBuy?'div':'button'}>`;
  }).join('');
}
function renderMonthlySummary() {
  const month=selectedReportMonth(), year=Number(month.slice(0,4)), index=Number(month.slice(5,7));
  const buys=buyReport(month), income=incomeReport(year,index), currency=analyticsCurrency();
  const hasInvalidBuys=(state.transactions||[]).some(function(t){return t.type==='BUY'&&(!validReportDate(t.date)||!['TRY','USD'].includes(t.currency)||!Number.isFinite(Number(t.shares)*Number(t.price))||Number(t.shares)<=0||Number(t.price)<=0);});
  return `<div class="analytics-toolbar"><h1>Aylık Özet</h1><label class="period-picker"><span class="sr-only">Özet ayı</span><select id="summary-month">${availableReportMonths().map(function(value){return `<option value="${value}" ${value===month?'selected':''}>${formatReportMonth(value)}</option>`;}).join('')}</select></label></div>
    <section class="card portfolio-hero analytics-hero"><h2>Bu ayki alım tutarı</h2><strong class="hero-value">${fmtMoney(buys.total,'TRY')}</strong><p>Kaydedilen alış işlemlerine göre</p>${reportRateNote(buys)?'<p class="report-rate-note">'+escapeReminderText(reportRateNote(buys))+'</p>':''}</section>
    <div class="report-kpis"><section class="card"><h2>Net temettü · ${currency==='USD'?'USD':'TL'}</h2><strong>${fmtMoney(income.total,currency)}</strong></section><section class="card"><h2>Alım işlemi</h2><strong>${buys.rows.length} <span>işlem</span></strong></section></div>
    <section class="card report-list"><h2>Bu Ayki Alımlar</h2>${renderReportRows(buys.rows,'buy')}<p class="helper-text">Kayıtlı işlem tarihleri esas alınır.</p></section>
    <section class="card report-list"><h2>Alınan Temettüler</h2>${renderReportRows(income.rows,'income')}<p class="helper-text">Gerçekleşen ödeme kayıtları esas alınır.${reportRateNote(income)?' '+escapeReminderText(reportRateNote(income)):''}</p></section>
    <button class="btn btn-ghost report-navigation" data-nav="growth">Temettü Büyümesini Gör</button>
    ${hasInvalidBuys?'<p class="helper-text report-validation">Tarihi veya tutarı eksik işlem kayıtları rapora alınmadı.</p>':''}`;
}
function renderDividendChart(series, selected, year) {
  const max=Math.max(...series.map(function(item){return item.total;}),1);
  const today=localToday();
  const lastMonth=Number(today.slice(0,4))===year?Number(today.slice(5,7)):12;
  const names=['Oca','Şub','Mar','Nis','May','Haz','Tem','Ağu','Eyl','Eki','Kas','Ara'];
  return `<div class="dividend-chart-scroll" id="income-chart-scroll"><div class="dividend-bars" role="group" aria-label="${year} aylık alınan net temettüler">${series.map(function(item){const future=item.month>lastMonth;const height=item.total>0?Math.max(4,item.total/max*100):0;return `<button class="dividend-bar ${item.month===selected?'selected':''} ${future?'future':''}" data-growth-month="${item.month}" aria-pressed="${item.month===selected}" aria-label="${names[item.month-1]}: ${future?'Henüz gelmedi':fmtMoney(item.total,analyticsCurrency())+' · '+item.count+' ödeme kaydı'}" ${future?'disabled':''}><span class="bar-slot"><span class="bar-fill" style="height:${height}%"></span>${!height?'<span class="zero-line"></span>':''}</span><span class="bar-month">${names[item.month-1]}</span></button>`;}).join('')}</div></div>`;
}
function renderDividendGrowth() {
  const year=selectedGrowthYear(), currency=analyticsCurrency(), series=dividendSeries(year), month=selectedGrowthMonth(year,series);
  const annual=incomeReport(year), comparison=compareIncomeMonths(year,month), target=goalSummary(year), selected=series[month-1];
  const fullNames=['Ocak','Şubat','Mart','Nisan','Mayıs','Haziran','Temmuz','Ağustos','Eylül','Ekim','Kasım','Aralık'];
  const badge=comparison.change!==null?signedPercent(comparison.change):comparison.current.rows.length===0?'Kayıt yok':comparison.previous.rows.length===0?'İlk kayıt':'Önceki tutar 0';
  return `<div class="analytics-toolbar"><h1>Temettü Büyümesi</h1><label class="period-picker"><span class="sr-only">Büyüme yılı</span><select id="growth-year">${availableGrowthYears().map(function(value){return `<option value="${value}" ${value===year?'selected':''}>${value}</option>`;}).join('')}</select></label></div>
    <section class="card portfolio-hero analytics-hero"><h2>${year===Number(localToday().slice(0,4))?'Bu yıl':year+' yılında'} alınan net temettü</h2><strong class="hero-value">${fmtMoney(annual.total,currency)}</strong><p>${year===Number(localToday().slice(0,4))?'Yıllık hedef':'Yıllık hedef'}: ${fmtMoney(target.goal,target.currency,{decimals:0})}${target.goal>0?' · %'+Math.round(target.ratio*100):''}</p></section>
    <section class="card dividend-chart-card"><div class="section-heading"><div><h2>Aylık Net Temettü</h2><p class="helper-text">Alınan ödemeler · ${currency==='USD'?'USD':'TL'}</p></div><span class="chart-selection">${fullNames[month-1]}<strong>${fmtMoney(selected.total,currency)}</strong></span></div>${renderDividendChart(series,month,year)}<p class="helper-text chart-instruction">Ay sütununa dokun veya diğer aylar için kaydır.</p>${!annual.rows.length?'<p class="helper-text report-empty">Bu yıl için gerçekleşmiş ödeme kaydı yok.</p>':''}</section>
    <section class="card income-comparison"><h2>Ay Karşılaştırması</h2><div class="comparison-values"><div><span>${formatReportMonth(comparison.previousMonth)}</span><strong>${fmtMoney(comparison.previous.total,currency)}</strong></div><div><span>${fullNames[month-1]} ${year}</span><strong>${fmtMoney(comparison.current.total,currency)}</strong></div><span class="comparison-badge ${comparison.change!==null&&comparison.change<0?'negative':''}">${badge}</span></div><p class="helper-text">${comparison.change!==null?'Net temettü tutarındaki değişim.':comparison.current.rows.length===0?'Seçilen ayda ödeme kaydı bulunmuyor. Yüzde değişim hesaplanmadı.':comparison.previous.rows.length===0?'Önceki ay için ödeme kaydı yok.':'Önceki ayın net tutarı sıfır olduğu için yüzde hesaplanmadı.'}</p></section>
    ${renderGoalCard(year)}<p class="helper-text valuation-note">Yalnızca kaydedilen, tarihi gelmiş ödemeler gösterilir.${reportRateNote(annual)?' '+escapeReminderText(reportRateNote(annual)):''}</p><button class="btn btn-ghost report-navigation" data-nav="monthly">Aylık Özete Git</button>`;
}
function attachAnalyticsHandlers() {
  const month=document.getElementById('summary-month');
  if(month)month.addEventListener('change',function(){state.settings.summaryMonth=this.value;saveState();render();});
  const year=document.getElementById('growth-year');
  if(year)year.addEventListener('change',function(){state.settings.growthYear=Number(this.value);state.settings.growthMonth=null;saveState();render();});
  qsaEach(document,'[data-growth-month]',function(button){button.addEventListener('click',function(){state.settings.growthMonth=Number(button.dataset.growthMonth);saveState();render();});});
  const scroll=document.getElementById('income-chart-scroll');
  if(scroll){const selected=scroll.querySelector('[aria-pressed="true"]');if(selected)scroll.scrollLeft=Math.max(0,selected.offsetLeft+selected.offsetWidth-scroll.clientWidth);}
}

/* ---------------- Dividend-funded purchase ledger ---------------- */
function reinvestCurrency() { return state.settings.reinvestCurrency==='TRY'?'TRY':'USD'; }
function dividendFundingAmount(transaction) {
  if(transaction.dividendAmount===null||transaction.dividendAmount===undefined||transaction.dividendAmount==='')return 0;
  return Number(transaction.dividendAmount);
}
function parseDividendFunding(value) {
  if(value===null||value===undefined||String(value).trim()==='')return 0;
  const amount=Number(value);
  return Number.isFinite(amount)&&amount>=0?amount:NaN;
}
function reinvestmentLedger(currency, excludeId) {
  const groups=new Map(), records=reportReceipts().filter(function(d){return d.currency===currency;});
  let received=0,used=0,issues=0;
  function group(date){if(!groups.has(date))groups.set(date,{date:date,credit:0,debit:0});return groups.get(date);}
  records.forEach(function(d){const amount=dividendNetNative(d);received+=amount;group(d.date).credit+=amount;});
  const buys=(state.transactions||[]).filter(function(t){return t.type==='BUY'&&t.currency===currency&&(excludeId===undefined||t.id!==excludeId)&&t.dividendAmount!==undefined&&t.dividendAmount!==null&&t.dividendAmount!=='';});
  buys.forEach(function(t){
    const amount=dividendFundingAmount(t);if(amount===0)return;
    if(!t.id)issues++;
    if(!Number.isFinite(amount)||amount<0||!validReportDate(t.date)||t.date>localToday()){issues++;return;}
    const total=Number(t.shares)*Number(t.price);
    if(!Number.isFinite(total)||Number(t.shares)<=0||Number(t.price)<=0||amount>total+1e-8)issues++;
    used+=amount;group(t.date).debit+=amount;
  });
  let balance=0,minimum=0;
  const timeline=[...groups.values()].sort(function(a,b){return a.date.localeCompare(b.date);}).map(function(day){balance+=day.credit-day.debit;minimum=Math.min(minimum,balance);return Object.assign({},day,{balance:balance});});
  return {currency:currency,received:received,used:used,balance:Math.abs(received-used)<1e-8?0:received-used,minimum:minimum,issues:issues,timeline:timeline,records:records,buys:buys.filter(function(t){return dividendFundingAmount(t)!==0;})};
}
function availableDividendFunding(currency,date,excludeId) {
  if(!['TRY','USD'].includes(currency)||!validReportDate(date)||date>localToday())return 0;
  const ledger=reinvestmentLedger(currency,excludeId);
  if(ledger.issues||ledger.minimum < -1e-8)return 0;
  let balance=0,available=null;
  ledger.timeline.forEach(function(day){
    if(day.date<date){balance=day.balance;return;}
    // At the purchase date same-day receipts are available. Later receipts may
    // not fund an earlier purchase, and later commitments remain reserved.
    if(available===null)available=day.date===date?day.balance:balance;
    available=Math.min(available,day.balance);
  });
  return Math.max(0,available===null?balance:available);
}
function validateDividendFunding(currency,date,total,amount,excludeId) {
  if(!['TRY','USD'].includes(currency)||!validReportDate(date)||date>localToday()||!Number.isFinite(total)||total<=0)return 'Alış tarihini, tutarını ve para birimini kontrol et.';
  if(!Number.isFinite(amount)||amount<0)return 'Temettüden karşılanan tutar sıfır veya pozitif olmalı.';
  if(amount>total+1e-8)return 'Temettüden karşılanan tutar alım toplamını aşamaz.';
  if(amount>availableDividendFunding(currency,date,excludeId)+1e-8)return 'Bu tarihte kullanılabilir temettü bakiyesi yetersiz. Ödeme tarihlerini ve diğer alımlarını kontrol et.';
  return '';
}
function setExistingBuyFunding(id,amount) {
  const transaction=(state.transactions||[]).find(function(t){return t.id===id&&t.type==='BUY';});
  if(!transaction)return 'Alım kaydı bulunamadı.';
  if(amount===0){delete transaction.dividendAmount;return '';}
  const error=validateDividendFunding(transaction.currency,transaction.date,Number(transaction.shares)*Number(transaction.price),amount,id);
  if(error)return error;
  if(amount>0)transaction.dividendAmount=amount;else delete transaction.dividendAmount;
  return '';
}
function recordFundedBuy(h,shares,price,date,fxRate,amount) {
  const total=shares*price, error=validateDividendFunding(h.currency,date,total,amount);
  if(error)return {error:error};
  if(!Number.isFinite(shares)||shares<=0||!Number.isFinite(price)||price<=0||!Number.isFinite(Number(h.shares))||Number(h.shares)<0||!Number.isFinite(Number(h.avgCost))||Number(h.avgCost)<0||!(fxRate===null||Number.isFinite(fxRate)&&fxRate>0))return {error:'Adet, maliyet ve varsa işlem kurunu kontrol et.'};
  const newShares=Number(h.shares)+shares,newCost=(Number(h.shares)*Number(h.avgCost)+total)/newShares;
  if(!Number.isFinite(newShares)||!Number.isFinite(newCost))return {error:'Alım tutarı geçersiz.'};
  const transaction={id:uid(),holdingId:h.id,type:'BUY',market:h.market,symbol:h.symbol,shares:shares,price:price,currency:h.currency,date:date,...(fxRate!==null?{fxRate:fxRate}:{}),...(amount>0?{dividendAmount:amount}:{})};
  h.shares=newShares;h.avgCost=newCost;state.transactions.push(transaction);
  return {transaction:transaction};
}
function renderBuyFundingFields(prefix) {
  return `<section class="buy-funding card"><h3>Alımın Kaynağı</h3><p class="helper-text">Bu alımın temettüden karşılanan kısmını gir. Kalan tutar yeni katkın olarak ayrılır.</p><div class="funding-available"><span>Bu tarihte kullanılabilir temettü</span><strong id="${prefix}-available"></strong></div><div class="field"><label for="${prefix}-dividend">Temettüden karşılanan tutar · <span id="${prefix}-currency"></span></label><input type="number" inputmode="decimal" min="0" step="any" id="${prefix}-dividend" value="0"><button class="text-button" id="${prefix}-use-balance" type="button">Uygun Bakiyeyi Kullan</button></div><div class="funding-split"><span>Alım toplamı<strong id="${prefix}-total"></strong></span><span>Yeni katkından<strong id="${prefix}-contribution"></strong></span></div><p class="helper-text" id="${prefix}-funding-note" role="status"></p></section>`;
}
function attachBuyFundingFields(overlay,options) {
  const prefix=options.prefix, input=overlay.querySelector('#'+prefix+'-dividend');
  function refresh(){
    const currency=options.currency(),date=options.date(),total=Number(options.shares())*Number(options.price()),amount=parseDividendFunding(input.value);
    const safeTotal=Number.isFinite(total)&&total>0?total:0,available=availableDividendFunding(currency,date,options.transactionId);
    overlay.querySelector('#'+prefix+'-available').textContent=fmtMoney(available,currency);
    overlay.querySelector('#'+prefix+'-currency').textContent=currency==='TRY'?'TL':'USD';
    overlay.querySelector('#'+prefix+'-total').textContent=fmtMoney(safeTotal,currency);
    overlay.querySelector('#'+prefix+'-contribution').textContent=fmtMoney(safeTotal-(Number.isFinite(amount)?amount:0),currency);
    const note=overlay.querySelector('#'+prefix+'-funding-note');
    note.textContent=safeTotal?validateDividendFunding(currency,date,safeTotal,amount,options.transactionId):'Adet ve fiyat girince alımın kaynak dağılımı hesaplanır.';
    note.classList.toggle('funding-error',!!safeTotal&&!!note.textContent);
  }
  input.addEventListener('input',refresh);
  (options.watch||[]).forEach(function(selector){const element=overlay.querySelector(selector);if(element)element.addEventListener('input',refresh);});
  overlay.querySelector('#'+prefix+'-use-balance').addEventListener('click',function(){const total=Number(options.shares())*Number(options.price());const available=availableDividendFunding(options.currency(),options.date(),options.transactionId);input.value=String(Math.max(0,Math.floor(Math.min(Number.isFinite(total)?total:0,available)*100+1e-7)/100));refresh();});
  refresh();return {refresh:refresh,amount:function(){return parseDividendFunding(input.value);}};
}
function renderReinvestment() {
  const currency=reinvestCurrency(),ledger=reinvestmentLedger(currency), buys=ledger.buys.slice().sort(function(a,b){return b.date.localeCompare(a.date);});
  const inconsistent=ledger.issues||ledger.minimum < -1e-8;
  return `<div class="analytics-toolbar"><h1>Yeniden Yatırım</h1><div class="reinvest-currency" role="group" aria-label="Temettü bakiyesi para birimi"><button data-reinvest-currency="USD" class="${currency==='USD'?'active':''}" aria-pressed="${currency==='USD'}">USD</button><button data-reinvest-currency="TRY" class="${currency==='TRY'?'active':''}" aria-pressed="${currency==='TRY'}">TL</button></div></div><section class="card portfolio-hero analytics-hero"><h2>Yatırıma ayrılan temettü</h2><strong class="hero-value">${fmtMoney(ledger.used,currency)}</strong><p>Kaydettiğin temettü kaynaklı alımlar · Tüm yıllar</p></section><section class="card reinvest-balances"><div><span>Alınan net temettü</span><strong>${fmtMoney(ledger.received,currency)}</strong></div><div><span>Yeniden yatırılan</span><strong>${fmtMoney(ledger.used,currency)}</strong></div><div><span>Kalan temettü bakiyesi</span><strong class="${ledger.balance < -1e-8?'funding-error':'gold-value'}">${fmtMoney(ledger.balance,currency)}</strong></div></section><p class="helper-text reinvest-ledger-note">Yalnızca uygulamaya kaydettiğin hareketler. TL ve USD bakiyeleri ayrı tutulur; aracı kurum bakiyesi değildir.</p>${inconsistent?'<section class="card funding-warning" role="status"><strong>Kaynak kayıtlarını kontrol et</strong><p>Eksik veya değiştirilmiş temettü kayıtları nedeniyle bazı alımların bakiyesi karşılanmıyor. İlgili alımın temettü payını düzenle veya eksik ödeme kaydını tamamla.</p></section>':''}<div class="section-heading"><h2>Temettüden Alınanlar</h2><span class="helper-text">${buys.length} alım</span></div><div class="reinvest-purchases">${buys.map(function(t){return `<button class="card reinvest-purchase" data-edit-funding="${escapeReminderText(t.id)}"><span class="asset-identity">${avatarHtml(t.symbol)}<span><strong>${escapeReminderText(t.symbol)}</strong><small>${Number(t.shares).toLocaleString('tr-TR')} adet · Toplam ${fmtMoney(Number(t.shares)*Number(t.price),currency)}</small></span></span><span class="reinvest-funded-value"><strong>${Number.isFinite(dividendFundingAmount(t))?fmtMoney(dividendFundingAmount(t),currency):'Geçersiz'}</strong><small>Temettüden</small></span><span class="reinvest-purchase-meta">${validReportDate(t.date)?fmtDate(t.date):'Tarih eksik'} · ${currency==='TRY'?'TL':'USD'} temettü bakiyesinden · Düzenle</span></button>`;}).join('')||'<section class="card income-empty"><h2>İlk yeniden yatırımını kaydet</h2><p class="helper-text">Temettüyle yaptığın alımı ekle veya daha önce kaydettiğin alımın temettüden karşılanan kısmını işaretle.</p></section>'}</div><button class="btn btn-primary reinvest-action" data-new-reinvest>＋ Temettüyle Alım Kaydet</button><button class="btn btn-ghost reinvest-action" data-mark-reinvest>Kayıtlı Alımı İşaretle</button><section class="card reinvest-tip"><strong>Küçük ödemeler, yeni paylar.</strong><p class="helper-text">Kayıtlı bir alımı işaretlemek adedi veya maliyeti değiştirmez. Yeni alım kaydı portföyüne bir kez eklenir.</p></section>${ledger.records.some(function(d){return d.netAmount===null||d.netAmount===undefined||d.netAmount==='';})?'<p class="helper-text reinvest-ledger-note">Net tutarı girilmemiş ödemelerde mevcut stopaj ayarları kullanılır. Gerçek net tutarı girmen bakiyeyi daha doğru gösterir.</p>':''}`;
}
function reinvestmentOverlay(title,body) {
  const overlay=document.createElement('div');overlay.className='overlay';overlay.innerHTML='<div class="sheet"><div class="sheet-head"><h2>'+title+'</h2><button class="close-x" aria-label="Kapat">✕</button></div>'+body+'</div>';document.body.appendChild(overlay);overlay.querySelector('.close-x').addEventListener('click',function(){overlay.remove();});overlay.addEventListener('click',function(e){if(e.target===overlay)overlay.remove();});return overlay;
}
function openReinvestmentPicker(existingBuy) {
  const currency=reinvestCurrency();
  const items=existingBuy?reportBuys().filter(function(t){return t.currency===currency;}):(state.holdings||[]).filter(function(h){return h.currency===currency;});
  const overlay=reinvestmentOverlay(existingBuy?'Kayıtlı Alımı İşaretle':'Temettüyle Alım',`<p class="helper-text">${existingBuy?'Bu işlem yalnızca alımın kaynak bilgisini değiştirir. Adet ve maliyet yeniden eklenmez.':'Daha önce kaydetmediğin bir alımı ekle. Kayıtlı bir alım için “Kayıtlı Alımı İşaretle”yi kullan.'}</p><p class="helper-text">${currency==='USD'?'USD':'TL'} temettü bakiyesi · ${fmtMoney(reinvestmentLedger(currency).balance,currency)}</p><div class="field"><label for="reinvest-selection">${existingBuy?'Alım kaydı':'Alınan varlık'}</label><select id="reinvest-selection">${items.map(function(item,index){return '<option value="'+index+'">'+escapeReminderText(item.symbol)+(existingBuy?' · '+fmtDate(item.date)+' · '+fmtMoney(Number(item.shares)*Number(item.price),currency):'')+'</option>';}).join('')}</select></div>${items.length?'<button class="btn btn-primary reinvest-action" id="continue-reinvest">Devam Et</button>':'<p class="helper-text">Bu para biriminde '+(existingBuy?'kayıtlı alım':'varlık')+' bulunmuyor.</p>'}${!existingBuy?'<button class="btn btn-ghost reinvest-action" id="new-reinvest-holding">Yeni Varlıkla Alım Kaydet</button>':''}<p class="helper-text">Aracı kurumunda işlem yapmaz; yaptığın alımı kaydeder.</p>`);
  const next=overlay.querySelector('#continue-reinvest');if(next)next.addEventListener('click',function(){const item=items[Number(overlay.querySelector('#reinvest-selection').value)];if(!item)return;overlay.remove();if(existingBuy)openExistingFundingForm(item);else openBuyForm(item,{reinvest:true});});
  const add=overlay.querySelector('#new-reinvest-holding');if(add)add.addEventListener('click',function(){overlay.remove();openHoldingForm(null,{reinvest:true,currency:currency});});
}
function openExistingFundingForm(transaction) {
  const overlay=reinvestmentOverlay(escapeReminderText(transaction.symbol)+' · Alım Kaynağı',`<p class="helper-text">${fmtDate(transaction.date)} · ${Number(transaction.shares).toLocaleString('tr-TR')} adet · ${fmtMoney(Number(transaction.shares)*Number(transaction.price),transaction.currency)}. Yalnızca kaynak bilgisi düzenlenir.</p>${renderBuyFundingFields('existing-funding')}<button class="btn btn-primary reinvest-action" id="save-existing-funding">Kaynak Bilgisini Kaydet</button><p class="helper-text">Temettü payını kaldırmak için 0 gir. Alım kaydı ve portföy adedin korunur.</p>`);
  overlay.querySelector('#existing-funding-dividend').value=String(dividendFundingAmount(transaction)||0);
  const fields=attachBuyFundingFields(overlay,{prefix:'existing-funding',currency:()=>transaction.currency,date:()=>transaction.date,shares:()=>transaction.shares,price:()=>transaction.price,transactionId:transaction.id});
  overlay.querySelector('#save-existing-funding').addEventListener('click',function(){const error=setExistingBuyFunding(transaction.id,fields.amount());if(error){alert(error);return;}saveState();overlay.remove();render();});
}
function attachReinvestmentHandlers() {
  qsaEach(document,'[data-reinvest-currency]',function(button){button.addEventListener('click',function(){state.settings.reinvestCurrency=button.dataset.reinvestCurrency;saveState();render();});});
  qsaEach(document,'[data-new-reinvest]',function(button){button.addEventListener('click',function(){openReinvestmentPicker(false);});});
  qsaEach(document,'[data-mark-reinvest]',function(button){button.addEventListener('click',function(){openReinvestmentPicker(true);});});
  qsaEach(document,'[data-edit-funding]',function(button){button.addEventListener('click',function(){const transaction=(state.transactions||[]).find(function(t){return t.id===button.dataset.editFunding;});if(transaction)openExistingFundingForm(transaction);});});
}

/* ============================================================
   RENDERING
   ============================================================ */

const appRoot = document.getElementById('app');

function applyTheme() {
  const dark = state.settings.theme === 'dark';
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', dark ? '#0A140F' : '#12281F');
}

function render() {
  applyTheme();
  appRoot.innerHTML = `
    ${renderTopbar()}
    <div class="screen" id="screen"></div>
    ${renderTabbar()}
    ${renderFab()}
  `;
  const screen = document.getElementById('screen');
  if (state.activeTab === 'dashboard') screen.innerHTML = renderDashboard();
  else if (state.activeTab === 'holdings') screen.innerHTML = renderHoldings();
  else if (state.activeTab === 'dividends') screen.innerHTML = renderDividends();
  else if (state.activeTab === 'calendar') screen.innerHTML = renderCalendar();
  else if (state.activeTab === 'reminders') screen.innerHTML = renderEtfReminderCard();
  else if (state.activeTab === 'snowball') screen.innerHTML = renderSnowball();
  else if (state.activeTab === 'settings') screen.innerHTML = renderSettings();
  else if (state.activeTab === 'monthly') screen.innerHTML = renderMonthlySummary();
  else if (state.activeTab === 'growth') screen.innerHTML = renderDividendGrowth();
  else if (state.activeTab === 'reinvest') screen.innerHTML = renderReinvestment();
  else if (state.activeTab === 'targets') screen.innerHTML = renderTargets();
  else screen.innerHTML = renderMore();

  attachGlobalHandlers();
  if (state.activeTab === 'snowball') attachSnowballHandlers();
  if (state.activeTab === 'settings') attachSettingsHandlers();
  if (state.activeTab === 'reminders' || state.activeTab === 'settings') attachEtfReminderHandlers();
  if (state.activeTab === 'calendar') attachIncomeCalendarHandlers();
  if (state.activeTab === 'dashboard' || state.activeTab === 'dividends') refreshEtfCalendar(false);
  if (state.activeTab === 'monthly' || state.activeTab === 'growth') attachAnalyticsHandlers();
  if (state.activeTab === 'reinvest') attachReinvestmentHandlers();
  if (state.activeTab === 'targets') attachTargetHandlers();
}

function renderTopbar() {
  const tab = state.activeTab;
  const titles = { targets:'Hedef Alımlar', holdings:'Portföy', dividends:'Temettü', calendar:'Takvim', reminders:'ETF Hatırlatmaları', more:'Diğer', settings:'Ayarlar', snowball:'Kartopu Etkisi' };
  const years = Array.from(new Set([new Date().getFullYear()-1, new Date().getFullYear(), new Date().getFullYear()+1, receiptYear()].concat(state.dividends.map(function(d){return Number(String(d.date).slice(0,4));})))).filter(Number.isFinite).sort(function(a,b){return b-a;});
  const title = ['dashboard','monthly','growth','calendar','reinvest'].includes(tab) ? '<div class="brand"><span class="ring" aria-hidden="true"></span><h1>Kartopu</h1></div>' : '<div class="page-title">'+(tab==='reminders'?'<button class="back-button" data-nav="calendar" aria-label="Takvime dön">‹</button>':['settings','snowball','targets'].includes(tab)?'<button class="back-button" data-nav="more" aria-label="Diğer menüsüne dön">‹</button>':'')+'<h1>'+escapeReminderText(titles[tab] || 'Diğer')+'</h1></div>';
  const controls = tab==='dividends' ? `<label class="year-picker"><span class="sr-only">Temettü yılı</span><select id="dividend-year">${years.map(function(y){return `<option value="${y}" ${y===receiptYear()?'selected':''}>${y}</option>`;}).join('')}</select></label><button class="add-button" data-add-dividend aria-label="Temettü ekle">+</button>` : tab==='holdings' ? '<button class="add-button" data-add-holding aria-label="Varlık ekle">+</button>' : '<button class="profile-button" data-nav="settings" aria-label="Ayarları aç">E</button>';
  return `<header class="topbar">${title}<div class="topbar-controls">${controls}</div></header>`;
}

const TAB_ICONS = {
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  dashboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10 9-7 9 7v10H15v-7H9v7H3z"/></svg>',
  holdings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5"/></svg>',
  dividends: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9.5" cy="9.5" r="6"/><circle cx="15.2" cy="15.2" r="6" opacity="0.55"/></svg>',
  calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15.5" rx="2.2"/><path d="M3.5 9.8h17"/><path d="M8 3v3.2"/><path d="M16 3v3.2"/><circle cx="8.2" cy="13.6" r="1"/><circle cx="12" cy="13.6" r="1"/><circle cx="15.8" cy="13.6" r="1"/><circle cx="8.2" cy="17" r="1"/><circle cx="12" cy="17" r="1"/></svg>',
  snowball: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8.3"/><circle cx="12" cy="12" r="5.4"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.1"/><path d="M12 3.6v2.1M12 18.3v2.1M20.4 12h-2.1M5.7 12H3.6M17.6 6.4l-1.5 1.5M7.9 16.1l-1.5 1.5M17.6 17.6l-1.5-1.5M7.9 7.9L6.4 6.4"/></svg>',
};

function renderTabbar() {
  const tabs = [
    { id: 'dashboard', label: 'Özet' },
    { id: 'holdings', label: 'Portföy' },
    { id: 'dividends', label: 'Temettü' },
    { id: 'calendar', label: 'Takvim' },
    { id: 'more', label: 'Diğer' },
  ];
  return `
    <div class="tabbar">
      ${tabs.map(function(t) {
        return `
        <button data-tab="${t.id}" aria-label="${t.label}" aria-current="${state.activeTab === t.id || (t.id==='dashboard' && state.activeTab==='monthly') || (t.id==='dividends' && ['growth','reinvest'].includes(state.activeTab)) || (t.id==='calendar' && state.activeTab==='reminders') || (t.id==='more' && ['settings','snowball','targets'].includes(state.activeTab)) ? 'page' : 'false'}" class="${state.activeTab === t.id || (t.id==='dashboard' && state.activeTab==='monthly') || (t.id==='dividends' && ['growth','reinvest'].includes(state.activeTab)) || (t.id==='calendar' && state.activeTab==='reminders') || (t.id==='more' && ['settings','snowball','targets'].includes(state.activeTab)) ? 'active' : ''}">
          <span class="ic">${TAB_ICONS[t.id]}</span>
          <span>${t.label}</span>
        </button>`;
      }).join('')}
    </div>
  `;
}

function renderFab() { return ''; }

function attachGlobalHandlers() {
  qsaEach(document, '.tabbar button', function(btn) {
    btn.addEventListener('click', function() {
      state.activeTab = btn.dataset.tab;
      saveState();
      render();
      window.scrollTo(0,0);
    });
  });
  qsaEach(document, '[data-nav]', function(button) {
    button.addEventListener('click', function() { state.activeTab = button.dataset.nav; if(button.hasAttribute('data-show-receipts'))state.settings.dividendView='received';if(button.hasAttribute('data-show-expected'))state.settings.dividendView='expected';saveState();render();window.scrollTo(0,0); });
  });
  qsaEach(document, '[data-add-holding]', function(button) { button.addEventListener('click', function(){openHoldingForm();}); });
  qsaEach(document, '[data-add-dividend]', function(button) { button.addEventListener('click', function(){openDividendForm();}); });
  qsaEach(document, '[data-display-currency]', function(button) {
    button.addEventListener('click', function(){state.settings.displayCurrency=button.dataset.displayCurrency;saveState();render();});
  });
  qsaEach(document, '[data-edit-annual-goal]', b=>b.addEventListener('click',()=>openAnnualGoalEditor(Number(b.dataset.editAnnualGoal))));
  qsaEach(document, '[data-goal-view-year]', b=>b.addEventListener('change',()=>{state.settings.goalViewYear=Number(b.value);saveState();render();}));
  qsaEach(document, '[data-goal-display-currency]', function(button) {
    button.addEventListener('click', function(){state.settings.goalDisplayCurrency=button.dataset.goalDisplayCurrency;saveState();render();});
  });
  qsaEach(document, '[data-market-filter]', function(button) {
    button.addEventListener('click', function(){state.holdingsFilter=button.dataset.marketFilter;saveState();render();});
  });
  qsaEach(document, '[data-dividend-view]', function(button) {
    button.addEventListener('click', function(){state.settings.dividendView=button.dataset.dividendView;saveState();render();});
  });
  qsaEach(document, '[data-confirm-payment]', function(button) {
    button.addEventListener('click', function(){
      const event=declaredPaymentEvents(receiptYear()).find(function(item){return paymentKey(item)===button.dataset.confirmPayment;});
      if(event)openExpectedPayment(event);
    });
  });
  const sort=document.getElementById('holding-sort');
  if(sort)sort.addEventListener('change',function(){state.holdingsSort=this.value;saveState();render();});
  const year=document.getElementById('dividend-year');
  if(year)year.addEventListener('change',function(){state.settings.dividendYear=Number(this.value);saveState();render();});
  const refreshBtn = document.getElementById('refresh-prices');
  if (refreshBtn) refreshBtn.addEventListener('click', function() {
    const status = document.getElementById('price-refresh-status');
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Güncelleniyor…';
    if (status) status.textContent = 'Hisse fiyatları ve dolar kuru alınıyor…';
    refreshAllMarketData({ force: true }).then(function(result) {
      render();
      setTimeout(function() {
        const el = document.getElementById('price-refresh-status');
        if (!el) return;
        el.textContent = marketRefreshSummary(result);
      }, 0);
    }).catch(function(err) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = 'Fiyatları ve Kuru Güncelle';
      if (status) status.textContent = 'Güncellenemedi: ' + err.message + ' Manuel fiyat girişi kullanılabilir.';
    });
  });

  qsaEach(document, '[data-holding-id]', function(row) {
    row.addEventListener('click', function() {
      const h = state.holdings.find(function(x) { return x.id === row.dataset.holdingId; });
     if (h) openHoldingDetail(h);
    });
  });
  qsaEach(document, '[data-dividend-id]', function(row) {
    row.addEventListener('click', function() {
      const d = state.dividends.find(function(x) { return x.id === row.dataset.dividendId; });
      if (d) openDividendForm(d);
    });
  });
  qsaEach(document, '.sort-tabs button', function(btn) {
    btn.addEventListener('click', function() {
      state.holdingsSort = btn.dataset.sort;
      render();
    });
  });
}

/* ---------------- Dashboard ---------------- */

function renderDashboard() {
  const value = totalPortfolioValueTRY(), cost = totalPortfolioCostTRY();
  const pnl = value - cost, ratio = cost > 0 ? pnl / cost : 0;
  const year = new Date().getFullYear();
  const totalDividends = state.dividends.reduce(function(sum,d){return sum+dividendNetTRY(d);},0);
  return `<section class="card portfolio-hero"><div class="hero-heading"><h2>Toplam Portföy</h2>${renderCurrencyToggle()}</div><div class="hero-value-row"><strong class="hero-value">${displayMoney(value)}</strong><span class="hero-return ${pnl<0?'negative':''}">${signedPercent(ratio)}</span></div><div class="hero-metrics"><div><span>Yatırılan</span><strong>${displayMoney(cost)}</strong></div><div><span>Fiyat Kazancı</span><strong>${displayMoney(pnl)}</strong></div><div><span>Temettü</span><strong>${displayMoney(totalDividends)}</strong></div></div></section>
    ${!state.holdings.length ? '<section class="card welcome-card"><h2>İlk adımla başla</h2><p class="helper-text">Varlıklarını eklediğinde portföyün ve dağılımın burada görünecek.</p><button class="btn btn-primary" data-add-holding>Varlık Ekle</button></section>' : ''}
    ${renderAnalyticsLinks()}${renderGoalCard(dashboardGoalYear())}${renderUpcomingCard()}${renderLatestReceipts(3)}
    <button class="btn btn-primary refresh-market" id="refresh-prices">Fiyatları ve Kuru Güncelle</button><p class="helper-text refresh-status" id="price-refresh-status" role="status"></p>${renderDataFreshness()}
    <p class="helper-text valuation-note">Yatırılan tutar, mevcut pozisyonların maliyetidir. Dövizli tutarlar güncel kurla çevrilir; temettü geliri ayrıca gösterilir.</p>`;
}

function renderHoldings() {
  const filter = ['BIST','GLOBAL'].includes(state.holdingsFilter) ? state.holdingsFilter : 'all';
  const sortMode = state.holdingsSort || 'value';
  let holdings = state.holdings.filter(function(h) { return filter==='all' || h.market===filter; }).slice();
  holdings.sort(function(a,b) { return sortMode==='name' ? a.symbol.localeCompare(b.symbol) : sortMode==='return' ? (holdingCostNative(b)>0?(holdingCurrentValueNative(b)-holdingCostNative(b))/holdingCostNative(b):0)-(holdingCostNative(a)>0?(holdingCurrentValueNative(a)-holdingCostNative(a))/holdingCostNative(a):0) : holdingValueTRY(b)-holdingValueTRY(a); });
  return `<div class="market-filter" role="group" aria-label="Portföy piyasası">${[{id:'all',label:'Tümü'},{id:'BIST',label:'BIST'},{id:'GLOBAL',label:'ABD'}].map(function(item){return `<button data-market-filter="${item.id}" class="${filter===item.id?'active':''}" aria-pressed="${filter===item.id}">${item.label}</button>`;}).join('')}</div>
    <div class="portfolio-list-heading"><span>${holdings.length} varlık</span><label class="sort-label">Sırala <select id="holding-sort" aria-label="Portföy sıralaması"><option value="value" ${sortMode==='value'?'selected':''}>Değer</option><option value="name" ${sortMode==='name'?'selected':''}>İsim</option><option value="return" ${sortMode==='return'?'selected':''}>Getiri</option></select></label></div>
    <div class="asset-list">${holdings.map(function(h){const cost=holdingCostNative(h),gain=holdingCurrentValueNative(h)-cost,percent=cost>0?gain/cost:0;return `<button class="card asset-card" data-holding-id="${escapeReminderText(h.id)}"><span class="asset-identity">${avatarHtml(h.symbol)}<span><strong>${escapeReminderText(h.symbol)}</strong><small>${escapeReminderText(({ISMEN:'İş Yatırım',TUPRS:'Tüpraş',DOAS:'Doğuş Otomotiv',AKSA:'Aksa Akrilik',SCHD:'Schwab U.S. Dividend Equity',JEPQ:'J.P. Morgan Nasdaq Equity Premium Income',DGRO:ASSET_NAMES.DGRO})[h.symbol] || (h.market==='BIST'?'BIST hissesi':'ABD hissesi / ETF'))}</small><small>${Number(h.shares).toLocaleString('tr-TR')} adet${!hasCurrentPrice(h)?' · Maliyet üzerinden':''}</small></span></span><span class="asset-value"><strong>${fmtMoney(holdingCurrentValueNative(h),h.currency)}</strong><span class="return-pill ${gain<0?'negative':'positive'}">${signedPercent(percent)}</span></span></button>`;}).join('') || `<div class="empty"><h2>${state.holdings.length?'Bu piyasada varlık yok':'Portföyün boş'}</h2><p>Üstteki + düğmesiyle hisse veya ETF ekleyebilirsin.</p><button class="btn btn-primary" data-add-holding>Varlık Ekle</button></div>`}</div>
    ${renderAllocationCard()}<button class="btn btn-primary refresh-market" id="refresh-prices">Fiyatları ve Kuru Güncelle</button><p class="helper-text refresh-status" id="price-refresh-status" role="status"></p>${renderDataFreshness()}<p class="helper-text valuation-note">Kartlara dokunarak alım ekleyebilir, maliyet ve temettü detaylarını görebilirsin.</p>`;
}

function openHoldingDetail(h) {
  if (!h) return;
const holdingTransactions = (state.transactions || [])
  .filter(function(t) {
    return t.holdingId === h.id;
  })
  .sort(function(a, b) {
    return String(b.date || '').localeCompare(String(a.date || ''));
  });
  const value = holdingValueTRY(h);
  const cost = holdingCostTRY(h);
  const pnl = value - cost;
  const pnlPct = cost > 0 ? pnl / cost : 0;

  const currentPrice =
    (h.currentPrice !== null && h.currentPrice !== undefined && h.currentPrice !== '')
      ? Number(h.currentPrice)
      : Number(h.avgCost);

  const previousClose =
    (h.previousClose !== null && h.previousClose !== undefined && h.previousClose !== '')
      ? Number(h.previousClose)
      : null;

  const dayPct =
    previousClose !== null && previousClose > 0
      ? (currentPrice - previousClose) / previousClose
      : null;

  const dayChange =
    previousClose !== null && previousClose > 0
      ? (currentPrice - previousClose) * Number(h.shares)
      : null;

  const annualNet = annualNetDividendForHolding(h);
  const dividendHistory = state.dividends
  .filter(function(d) {
    return d.symbol.toUpperCase() === h.symbol.toUpperCase();
  })
  .sort(function(a, b) {
    return new Date(b.date) - new Date(a.date);
  });
   
  const overlay = document.createElement('div');
  overlay.className = 'overlay';

  overlay.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>${h.symbol} Detay</h2>
        <button class="close-x">✕</button>
      </div>

      <div class="card">
        <div class="card-title">Pozisyon Özeti</div>

        <p><strong>${h.shares} adet</strong></p>

        <p>
          Ortalama Maliyet:
          <strong>${fmtMoney(h.avgCost, h.currency)}</strong>
        </p>

        <p>
          Güncel Fiyat:
          <strong>${fmtMoney(currentPrice, h.currency)}</strong>
        </p>

        <p>
          Pozisyon Değeri:
          <strong>${fmtMoney(value, 'TRY')}</strong>
        </p>

        <p>
          Toplam Getiri:
          <strong style="color:${pnl >= 0 ? 'var(--green)' : 'var(--red)'};">
            ${pnl >= 0 ? '▲' : '▼'} ${fmtMoney(Math.abs(pnl), 'TRY')}
            (${fmtPct(Math.abs(pnlPct))})
          </strong>
        </p>

        ${dayPct !== null ? `
          <p>
            Bugün:
            <strong style="color:${dayPct >= 0 ? 'var(--green)' : 'var(--red)'};">
              ${dayPct >= 0 ? '▲' : '▼'}
              ${fmtMoney(Math.abs(dayChange), h.currency)}
              (${fmtPct(Math.abs(dayPct))})
            </strong>
          </p>
        ` : ''}

        <p>
          Yıllık Net Temettü:
          <strong style="color:#9C7A2E;">
            ${fmtMoney(annualNet, 'TRY')}
          </strong>
                </p>
<div style="margin-top:20px; padding-top:16px; border-top:1px solid var(--paper-line);">
  <div class="card-title" style="margin-bottom:10px;">İşlem Geçmişi</div>

  ${holdingTransactions.length === 0 ? `
    <p class="helper-text" style="margin:0;">
      Henüz alış işlemi yok.
    </p>
  ` : holdingTransactions.map(function(t) {
    return `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--paper-line);">
        <div>
          <strong>${fmtDate(t.date)}</strong>
          <div class="meta">
            ${t.shares} adet × ${fmtMoney(t.price, t.currency)}
          </div>
        </div>

        <strong>
          ${fmtMoney(t.shares * t.price, t.currency)}
        </strong>
      </div>
    `;
  }).join('')}
</div>
        <div style="margin-top:20px; padding-top:16px; border-top:1px solid var(--paper-line);">
          <div class="card-title" style="margin-bottom:10px;">Temettü Geçmişi</div>

          ${dividendHistory.length === 0 ? `
            <p class="helper-text" style="margin:0;">
              Henüz temettü kaydı yok.
            </p>
          ` : dividendHistory.map(function(d) {
            return `
              <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--paper-line);">
                <div>
                  <strong>${fmtDate(d.date)}</strong>
                  <div class="meta">
                    ${fmtMoney(d.perShare, d.currency)} / adet · ${d.shares} adet
                  </div>
                </div>

                <strong style="color:#9C7A2E;">
                  ${fmtMoney(dividendNetTRY(d), 'TRY')}
                </strong>
              </div>
            `;
          }).join('')}
        </div>

        <div style="display:flex; gap:10px; margin-top:18px;">
  <button class="btn btn-primary" id="add-buy-detail" style="flex:1;">
    Alış Ekle
  </button>

  <button class="btn" id="edit-holding-detail" style="flex:1;">
    Düzenle
  </button>
</div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
   overlay.querySelector('#add-buy-detail').addEventListener('click', function() {
  overlay.remove();
  openBuyForm(h);
});
     overlay.querySelector('#edit-holding-detail').addEventListener('click', function() {
     overlay.remove();
     openHoldingForm(h);
  });

  overlay.querySelector('.close-x').addEventListener('click', function() {
    overlay.remove();
  });
}

function openBuyForm(h, options) {
  options=options||{};
  const overlay = document.createElement('div');
  overlay.className = 'overlay';

  const today = localToday();

  overlay.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>${options.reinvest?'Temettüyle Alım · ':''}${escapeReminderText(h.symbol)}${options.reinvest?'':' Alış Ekle'}</h2>
        <button class="close-x">✕</button>
      </div>

      <div class="field">
        <label>Alış Tarihi</label>
        <input type="date" id="buy-date" value="${today}">
      </div>

      <div class="field-row">
        <div class="field">
          <label>Adet</label>
          <input type="number" step="any" id="buy-shares" class="mono" placeholder="Örn. 50" value="${options.targetId?escapeReminderText(options.targetShares):''}">
        </div>

        <div class="field">
          <label>Alış Fiyatı</label>
          <input type="number" step="any" id="buy-price" class="mono" placeholder="Örn. 200">
        </div>
      </div>

      ${renderBuyFundingFields('buy-funding')}
      <div class="field"><label for="buy-fx-rate">Alış günü USD/TRY kuru (opsiyonel)</label><input type="number" step="any" min="0.0001" id="buy-fx-rate" placeholder="Örn. 50,00"><p class="helper-text">İşlem kurunu biliyorsan gir. Boş bırakılırsa dövizli tutar aylık raporda güncel kurla çevrilir.</p></div>
      <button class="btn btn-primary" id="save-buy" style="width:100%; margin-top:16px;">
        Alışı Kaydet
      </button>
    </div>
  `;

  document.body.appendChild(overlay);

  overlay.querySelector('.close-x').addEventListener('click', function() {
    overlay.remove();
  });

  const fundingFields=attachBuyFundingFields(overlay,{prefix:'buy-funding',currency:()=>h.currency,date:()=>overlay.querySelector('#buy-date').value,shares:()=>overlay.querySelector('#buy-shares').value,price:()=>overlay.querySelector('#buy-price').value,watch:['#buy-date','#buy-shares','#buy-price']});

  overlay.querySelector('#save-buy').addEventListener('click', function() {
    const shares = parseFloat(overlay.querySelector('#buy-shares').value);
    const price = parseFloat(overlay.querySelector('#buy-price').value);
    const date = overlay.querySelector('#buy-date').value;

    const fxRate=parseOptionalFxRate(overlay.querySelector('#buy-fx-rate').value);
    if (!Number.isFinite(shares) || shares <= 0 || !Number.isFinite(price) || price <= 0 || !validReportDate(date) || date>localToday() || Number.isNaN(fxRate)) {
      alert('Gerçekleşen alış tarihini, pozitif adet/fiyatı ve varsa kuru kontrol et.');
      return;
    }

    const result=recordFundedBuy(h,shares,price,date,fxRate,fundingFields.amount());
    if(result.error){alert(result.error);return;}
    if(options.targetId) applyTargetFill(options.targetId,result.transaction);

    saveState();
    overlay.remove();
    render();
  });
}

function openHoldingForm(existing, options) {
  options=options||{};
  const isEdit = !!existing;
  const h = existing || { market: options.market || (options.currency==='USD'?'GLOBAL':'BIST'), symbol: options.symbol||'', shares: options.targetShares||'', avgCost: '', currentPrice: '', currency: options.currency==='USD'?'USD':'TRY' };
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>${isEdit ? 'Pozisyonu Düzenle' : options.reinvest?'Temettüyle Yeni Varlık':'Yeni Pozisyon'}</h2>
        <button class="close-x">✕</button>
      </div>
      <div class="field">
        <label>Piyasa</label>
        <div class="seg" id="seg-market">
          <button type="button" data-val="BIST" class="${h.market==='BIST'?'active':''}">BIST</button>
          <button type="button" data-val="GLOBAL" class="${h.market==='GLOBAL'?'active':''}">Global</button>
        </div>
      </div>
      <div class="field">
        <label>Sembol</label>
        <input type="text" id="f-symbol" placeholder="Örn. THYAO, SCHD, JEPQ, DGRO" value="${escapeReminderText(h.symbol)}" style="text-transform:uppercase;">
        <div id="holding-asset-preview" class="target-preview"></div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>Adet</label>
          <input type="number" step="any" id="f-shares" class="mono" value="${h.shares}">
        </div>
        <div class="field">
          <label>Ort. Maliyet (birim)</label>
          <input type="number" step="any" id="f-avgcost" class="mono" value="${h.avgCost}">
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>Para Birimi</label>
          <div class="seg" id="seg-currency">
            <button type="button" data-val="TRY" class="${h.currency==='TRY'?'active':''}">₺ TRY</button>
            <button type="button" data-val="USD" class="${h.currency==='USD'?'active':''}">$ USD</button>
          </div>
        </div>
        <div class="field">
          <label>Güncel Fiyat (manuel / opsiyonel)</label>
          <input type="number" step="any" id="f-price" class="mono" placeholder="otomatik alınır; gerekirse elle gir" value="${(h.currentPrice !== null && h.currentPrice !== undefined) ? h.currentPrice : ''}">
        </div>
      </div>
      ${!isEdit?'<div class="field"><label for="f-buy-date">Alış tarihi</label><input type="date" id="f-buy-date" value="'+localToday()+'"></div><div class="field"><label for="f-buy-fx">Alış günü USD/TRY kuru (opsiyonel)</label><input type="number" min="0.0001" step="any" id="f-buy-fx" placeholder="Biliyorsan işlem kurunu gir"><p class="helper-text">Alım aylık özette bu tarihe yazılır. Kur boşsa raporda güncel kur kullanılır.</p></div>':''}
      ${!isEdit?renderBuyFundingFields('holding-funding'):''}
      <button class="btn btn-primary" id="save-holding">${isEdit ? 'Kaydet' : 'Ekle'}</button>
      ${isEdit ? '<button class="btn btn-danger" id="delete-holding" style="width:100%; margin-top:8px;">Sil</button>' : ''}
    </div>
  `;
  document.body.appendChild(overlay);

  let market = h.market, currency = h.currency;
  const fundingFields=!isEdit?attachBuyFundingFields(overlay,{prefix:'holding-funding',currency:()=>currency,date:()=>overlay.querySelector('#f-buy-date').value,shares:()=>overlay.querySelector('#f-shares').value,price:()=>overlay.querySelector('#f-avgcost').value,watch:['#f-buy-date','#f-shares','#f-avgcost']}):null;
  const symbolInput=overlay.querySelector('#f-symbol');
  function updateHoldingPreview(auto){
    const sym=symbolInput.value.trim().toUpperCase();
    overlay.querySelector('#holding-asset-preview').innerHTML=ASSET_NAMES[sym]?assetPreview(sym):'';
    if(auto && !isEdit && ['DGRO','SCHD','JEPQ'].includes(sym)){
      market='GLOBAL'; currency='USD';
      qsaEach(overlay,'#seg-market button',b=>b.classList.toggle('active',b.dataset.val===market));
      qsaEach(overlay,'#seg-currency button',b=>b.classList.toggle('active',b.dataset.val===currency));
      if(fundingFields){overlay.querySelector('#holding-funding-dividend').value='0';fundingFields.refresh();}
    }
  }
  symbolInput.addEventListener('input',()=>updateHoldingPreview(true)); updateHoldingPreview(false);
  overlay.querySelector('#seg-market').addEventListener('click', function(e) {
    if (e.target.tagName !== 'BUTTON') return;
    market = e.target.dataset.val;
    qsaEach(overlay, '#seg-market button', function(b) { b.classList.toggle('active', b.dataset.val === market); });
  });
  overlay.querySelector('#seg-currency').addEventListener('click', function(e) {
    if (e.target.tagName !== 'BUTTON') return;
    currency = e.target.dataset.val;
    if(fundingFields){overlay.querySelector('#holding-funding-dividend').value='0';fundingFields.refresh();}
    qsaEach(overlay, '#seg-currency button', function(b) { b.classList.toggle('active', b.dataset.val === currency); });
  });
  overlay.querySelector('.close-x').addEventListener('click', function() { overlay.remove(); });
  overlay.addEventListener('click', function(e) { if (e.target === overlay) overlay.remove(); });

  overlay.querySelector('#save-holding').addEventListener('click', function() {
    const symbol = overlay.querySelector('#f-symbol').value.trim().toUpperCase();
    const shares = parseFloat(overlay.querySelector('#f-shares').value);
    const avgCost = parseFloat(overlay.querySelector('#f-avgcost').value);
    const priceRaw = overlay.querySelector('#f-price').value;
    const purchaseDate=isEdit?null:overlay.querySelector('#f-buy-date').value;
    const fxRate=isEdit?null:parseOptionalFxRate(overlay.querySelector('#f-buy-fx').value);
    if (!symbol || !Number.isFinite(shares) || shares<=0 || !Number.isFinite(avgCost) || avgCost<=0 || (!isEdit && (!validReportDate(purchaseDate) || purchaseDate>localToday())) || Number.isNaN(fxRate)) { alert('Sembol, pozitif adet/maliyet, gerçekleşen alış tarihi ve varsa kuru kontrol et.'); return; }
    const dividendAmount=isEdit?0:fundingFields.amount();
    const fundingError=isEdit?'':validateDividendFunding(currency,purchaseDate,shares*avgCost,dividendAmount);
    if(fundingError){alert(fundingError);return;}
    if(!isEdit && symbol==='DGRO' && (market!=='GLOBAL'||currency!=='USD')){alert('DGRO için Global ve USD seç.');return;}
    if(options.targetId && (symbol!==options.symbol || market!==options.market || currency!==options.currency)){alert('Hedef varlığı ve para birimini değiştirmeden kaydet.');return;}
    const record = Object.assign({}, isEdit ? h : {}, {
      id: isEdit ? h.id : uid(),
      market: market, symbol: symbol, shares: shares, avgCost: avgCost, currency: currency,
      currentPrice: priceRaw ? parseFloat(priceRaw) : (isEdit ? h.currentPrice : null),
    });
    if (priceRaw && (!isEdit || Number(priceRaw) !== Number(h.currentPrice))) {
      record.priceAuto = false;
      record.priceSource = 'Manuel';
      record.priceUpdatedAt = new Date().toISOString();
    }
 if (isEdit) {
   const idx = state.holdings.findIndex(function(x) { return x.id === h.id; });
   state.holdings[idx] = record;
   } else {
   state.holdings.push(record);
state.transactions.push({
   id: uid(),
   holdingId: record.id,
   type: 'BUY',
   market: record.market,
   symbol: record.symbol,
   shares: record.shares,
   price: record.avgCost,
   currency: record.currency,
   date: purchaseDate,
   ...(fxRate!==null?{fxRate:fxRate}:{}),
   ...(dividendAmount>0?{dividendAmount:dividendAmount}:{})
});
    if(options.targetId) applyTargetFill(options.targetId,state.transactions[state.transactions.length-1]);
    }
    saveState();
    overlay.remove();
    render();
  });

  if (isEdit) {
    overlay.querySelector('#delete-holding').addEventListener('click', function() {
      if (!confirm(h.symbol + ' pozisyonunu silmek istediğine emin misin?')) return;
      state.holdings = state.holdings.filter(function(x) { return x.id !== h.id; });
      saveState();
      overlay.remove();
      render();
    });
  }
}

/* ---------------- Dividends ---------------- */

function renderDividends() {
  const year = receiptYear();
  const goal = goalSummary(year);
  const view = state.settings.dividendView === 'received' ? 'received' : 'expected';
  const received = receivedForYear(year).slice().sort(function(a,b){return b.date.localeCompare(a.date);});
  return `<section class="card portfolio-hero dividend-hero"><h2>${year===new Date().getFullYear()?'Bu yıl':year+' yılında'} alınan net temettü</h2><strong class="hero-value">${fmtMoney(goal.received,goal.currency)}</strong><p>${goal.goal>0?'Hedef gerçekleşmesi: %'+Math.round(goal.ratio*100):'Hedefini Diğer > Ayarlar bölümünden belirleyebilirsin.'}</p></section>
    <button class="btn btn-ghost growth-entry" data-nav="growth">Temettü Büyümesini Gör</button><button class="btn btn-ghost reinvest-entry" data-nav="reinvest">Temettüyle Yeniden Yatırım</button>
    <div class="market-filter dividend-filter" role="group" aria-label="Temettü görünümü"><button data-dividend-view="expected" aria-pressed="${view==='expected'}" class="${view==='expected'?'active':''}">Beklenen</button><button data-dividend-view="received" aria-pressed="${view==='received'}" class="${view==='received'?'active':''}">Alınan</button></div>
    ${view==='expected' ? renderExpectedPayments(year) + renderLatestReceipts(3,year) : `<div class="received-history">${received.map(function(d){return `<button class="card asset-card" data-dividend-id="${escapeReminderText(d.id)}"><span class="asset-identity">${avatarHtml(d.symbol)}<span><strong>${escapeReminderText(d.symbol)}</strong><small>${fmtDate(d.date)}</small><small>${Number(d.shares).toLocaleString('tr-TR')} adet · Brüt ${fmtMoney(d.perShare,d.currency,{decimals:4})}/adet</small></span></span><span class="asset-value"><strong class="receipt-amount">${fmtMoney(dividendNetNative(d),d.currency)}</strong><small>${d.netAmount!==null&&d.netAmount!==undefined?'Kaydedilen net':'Stopaj sonrası'}</small></span></button>`;}).join('') || '<section class="card empty"><h2>Henüz ödeme kaydı yok</h2><p>Bu yıl aldığın temettüyü üstteki + düğmesiyle kaydedebilirsin.</p></section>'}</div>`}
    <p class="helper-text valuation-note">Beklenen ödemeler alınan gelire eklenmez. Hesaba geçiş zamanı aracı kurumuna göre değişebilir.</p>`;
}

function renderMore() {
  return `<section class="card more-intro"><div class="brand"><span class="ring"></span><h2>Kartopu</h2></div><p class="helper-text">Birikimin büyürken her adımı takip et.</p></section><section class="card more-links"><button data-nav="targets"><span class="more-icon">${TAB_ICONS.snowball}</span><span><strong>Hedef Alımlar</strong><small>Planlanan hisse ve ETF alımları</small></span></button><button data-nav="monthly"><span class="more-icon">${TAB_ICONS.calendar}</span><span><strong>Aylık Özet</strong><small>Ay ay alımların ve alınan temettüler</small></span></button><button data-nav="growth"><span class="more-icon">${TAB_ICONS.dashboard}</span><span><strong>Temettü Büyümesi</strong><small>Gerçek ödemelerle aylık karşılaştırma</small></span></button><button data-nav="reinvest"><span class="more-icon">${TAB_ICONS.snowball}</span><span><strong>Temettüyle Yeniden Yatırım</strong><small>Temettü ve yeni katkı kaynaklarını ayrı takip et</small></span></button><button data-nav="snowball"><span class="more-icon">${TAB_ICONS.snowball}</span><span><strong>Kartopu Etkisi</strong><small>Yeniden yatırım ve büyüme simülasyonu</small></span></button><button data-nav="settings"><span class="more-icon">${TAB_ICONS.settings}</span><span><strong>Ayarlar ve Yedekleme</strong><small>Hedef, görünüm, kur ve veri yedekleri</small></span></button><button data-nav="reminders"><span class="more-icon">${TAB_ICONS.calendar}</span><span><strong>ETF Hatırlatmaları</strong><small>JEPQ ve SCHD bildirim tercihleri</small></span></button></section><p class="data-freshness">Kartopu · Sürüm 2026.12.04.1</p>`;
}

function openDividendForm(existing, prefill) {
  const isEdit = !!existing;
  const d = existing || Object.assign({ market: 'BIST', symbol: '', date: localToday(), perShare: '', shares: '', currency: 'TRY' }, prefill || {});
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>${isEdit ? 'Temettüyü Düzenle' : prefill ? 'Ödemeyi Kaydet' : 'Yeni Temettü'}</h2>
        <button class="close-x">✕</button>
      </div>
      <div class="field">
        <label>Piyasa</label>
        <div class="seg" id="seg-market">
          <button type="button" data-val="BIST" class="${d.market==='BIST'?'active':''}">BIST</button>
          <button type="button" data-val="GLOBAL" class="${d.market==='GLOBAL'?'active':''}">Global</button>
        </div>
      </div>
      <div class="field">
        <label>Sembol</label>
        <input type="text" id="f-symbol" placeholder="Örn. THYAO, SCHD, JEPQ" value="${d.symbol}" style="text-transform:uppercase;">
      </div>
      ${prefill ? '<p class="helper-text">Aracı kurumunda ödemenin geldiğini doğrula; ödemeye hak kazanan adedi ve tutarları kontrol et. Kayıt, yalnızca aşağıdaki düğmeyle onayladığında oluşur.</p>' : ''}
      <div class="field">
        <label>Ödeme Tarihi</label>
        <input type="date" id="f-date" value="${d.date}">
      </div>
      <div class="field-row">
        <div class="field">
          <label>Hisse Başı Brüt Temettü</label>
          <input type="number" step="any" id="f-pershare" class="mono" value="${d.perShare}">
        </div>
        <div class="field">
          <label>Adet</label>
          <input type="number" step="any" id="f-shares" class="mono" value="${d.shares}">
        </div>
      </div>
      <div class="field">
        <label>Para Birimi</label>
        <div class="seg" id="seg-currency">
          <button type="button" data-val="TRY" class="${d.currency==='TRY'?'active':''}">₺ TRY</button>
          <button type="button" data-val="USD" class="${d.currency==='USD'?'active':''}">$ USD</button>
        </div>
      </div>
      <div class="field"><label for="f-netamount">Hesabına geçen net toplam (opsiyonel)</label><input type="number" min="0" step="any" id="f-netamount" class="mono" value="${d.netAmount!==null && d.netAmount!==undefined ? d.netAmount : ''}" placeholder="Boş bırakırsan stopajla hesaplanır"><p class="helper-text">Yukarıda seçtiğin para biriminde toplam net tutarı gir. Gerçekleşen gelirde bu tutar kullanılır.</p></div>
      <div class="field"><label for="f-fx-rate">Ödeme günü USD/TRY kuru (opsiyonel)</label><input type="number" min="0.0001" step="any" id="f-fx-rate" value="${d.fxRate!==null&&d.fxRate!==undefined?d.fxRate:''}" placeholder="Biliyorsan ödeme gününün kurunu gir"><p class="helper-text">Grafikte para birimi çevrimi gerekirse bu kur kullanılır. Boşsa güncel kurla çevrilir.</p></div>
      <button class="btn btn-primary" id="save-dividend">${isEdit ? 'Kaydet' : 'Ekle'}</button>
      ${isEdit ? '<button class="btn btn-danger" id="delete-dividend" style="width:100%; margin-top:8px;">Sil</button>' : ''}
    </div>
  `;
  document.body.appendChild(overlay);

  let market = d.market, currency = d.currency;
  overlay.querySelector('#seg-market').addEventListener('click', function(e) {
    if (e.target.tagName !== 'BUTTON') return;
    market = e.target.dataset.val;
    qsaEach(overlay, '#seg-market button', function(b) { b.classList.toggle('active', b.dataset.val === market); });
  });
  overlay.querySelector('#seg-currency').addEventListener('click', function(e) {
    if (e.target.tagName !== 'BUTTON') return;
    currency = e.target.dataset.val;
    qsaEach(overlay, '#seg-currency button', function(b) { b.classList.toggle('active', b.dataset.val === currency); });
  });
  overlay.querySelector('.close-x').addEventListener('click', function() { overlay.remove(); });
  overlay.addEventListener('click', function(e) { if (e.target === overlay) overlay.remove(); });

  overlay.querySelector('#save-dividend').addEventListener('click', function() {
    const symbol = overlay.querySelector('#f-symbol').value.trim().toUpperCase();
    const date = overlay.querySelector('#f-date').value;
    const perShare = parseFloat(overlay.querySelector('#f-pershare').value);
    const shares = parseFloat(overlay.querySelector('#f-shares').value);
    const netRaw = overlay.querySelector('#f-netamount').value;
    const netAmount = netRaw === '' ? null : Number(netRaw);
    const fxRate=parseOptionalFxRate(overlay.querySelector('#f-fx-rate').value);
    if (!symbol || !validReportDate(date) || date>localToday() || Number.isNaN(fxRate) || !Number.isFinite(perShare) || perShare <= 0 || !Number.isFinite(shares) || shares <= 0 || (netAmount !== null && (!Number.isFinite(netAmount) || netAmount < 0))) { alert('Gerçekleşen ödeme tarihini, pozitif brüt tutarı/adedi ve varsa kuru kontrol et.'); return; }
    const scheduledKey = preservedPaymentKey(d, symbol, market);
    if (!isEdit && scheduledKey && hasPaymentRecord({symbol:symbol,paymentDate:scheduledKey.split(':').pop()})) { alert('Bu ödeme zaten kayıtlı. Alınan ödemelerden düzenleyebilirsin.'); return; }
    const record = Object.assign({}, isEdit ? d : {}, { id: isEdit ? d.id : uid(), market: market, symbol: symbol, date: date, perShare: perShare, shares: shares, currency: currency, netAmount: netAmount });
    if(fxRate!==null)record.fxRate=fxRate;
    else delete record.fxRate;
    if (scheduledKey) record.scheduledPaymentKey=scheduledKey;
    else delete record.scheduledPaymentKey;
    if (isEdit) {
      const idx = state.dividends.findIndex(function(x) { return x.id === d.id; });
      state.dividends[idx] = record;
    } else {
      state.dividends.push(record);
    }
    saveState();
    overlay.remove();
    render();
  });

  if (isEdit) {
    overlay.querySelector('#delete-dividend').addEventListener('click', function() {
      if (!confirm(d.symbol + ' — ' + fmtDate(d.date) + ' kaydını silmek istediğine emin misin?')) return;
      state.dividends = state.dividends.filter(function(x) { return x.id !== d.id; });
      saveState();
      overlay.remove();
      render();
    });
  }
}

/* ---------------- Calendar (Takvim) ---------------- */

const AY_ISIMLERI = ['Ocak','Şubat','Mart','Nisan','Mayıs','Haziran','Temmuz','Ağustos','Eylül','Ekim','Kasım','Aralık'];
const AY_KISA = ['O','Ş','M','N','M','H','T','A','E','E','K','A'];

/* ---------------- Annual income calendar ---------------- */
const INCOME_MONTHS = ['Oca','Şub','Mar','Nis','May','Haz','Tem','Ağu','Eyl','Eki','Kas','Ara'];
// Periods only, never exact future dates or amounts. Official product references:
// https://am.jpmorgan.com/us/en/asset-management/adv/products/jpmorgan-nasdaq-equity-premium-income-etf-46654q203/
// https://www.schwabassetmanagement.com/products/schd
const ETF_INCOME_PERIODS = { JEPQ:[1,2,3,4,5,6,7,8,9,10,11,12], SCHD:[3,6,9,12] };
function incomeCalendarYear() {
  const current=Number(localToday().slice(0,4)), value=Number(state.settings.incomeCalendarYear);
  return Number.isInteger(value)&&value>=1900&&value<=current+1?value:current;
}
function incomeCalendarMonth() {
  const value=Number(state.settings.incomeCalendarMonth);
  return Number.isInteger(value)&&value>=1&&value<=12?value:0;
}
function incomeCalendarFilter() {
  return ['all','announced','estimated','received'].includes(state.settings.incomeCalendarFilter)?state.settings.incomeCalendarFilter:'all';
}
function incomeDeclaredEvents() {
  const found=new Map();
  etfCalendar.funds.forEach(function(fund){
    if(!['JEPQ','SCHD'].includes(fund.symbol))return;
    (Array.isArray(fund.events)?fund.events:[]).forEach(function(event){
      if(event.symbol!==fund.symbol||!validReportDate(event.paymentDate))return;
      const key=paymentKey(event);
      const amount=event.amount!==null&&event.amount!==undefined&&event.amount!==''&&Number.isFinite(Number(event.amount))&&Number(event.amount)>=0?Number(event.amount):null;
      const normalized={id:key,symbol:fund.symbol,market:'GLOBAL',currency:'USD',status:'announced',date:event.paymentDate,month:event.paymentDate.slice(0,7),amount:amount,source:String(event.source||'ETF ödeme takvimi'),sourceUrl:event.sourceUrl,scheduled:!!event.scheduled,stale:!!fund.stale||etfCalendar.error,event:event};
      if(!found.has(key)||(!normalized.scheduled&&found.get(key).scheduled))found.set(key,normalized);
    });
  });
  return [...found.values()].sort(function(a,b){return a.date.localeCompare(b.date);});
}
function incomeCalendarYears() {
  const current=Number(localToday().slice(0,4));
  const years=[current-1,current,current+1,incomeCalendarYear()].concat(reportReceipts().map(function(d){return Number(d.date.slice(0,4));}),incomeDeclaredEvents().map(function(e){return Number(e.date.slice(0,4));}));
  return [...new Set(years.filter(function(y){return y>=1900&&y<=current+1;}))].sort(function(a,b){return b-a;});
}
function incomeCalendarEvents(year) {
  const events=[], declared=incomeDeclaredEvents(), receipts=reportReceipts(), occupied=new Set();
  function occupy(market,symbol,month){occupied.add(market+':'+symbol+':'+month);}
  receipts.forEach(function(d){
    const symbol=String(d.symbol||'').toUpperCase();
    occupy(d.market,symbol,d.date.slice(0,7));
    const key=preservedPaymentKey(d,symbol,d.market);
    if(key&&validReportDate(key.slice(symbol.length+1)))occupy(d.market,symbol,key.slice(symbol.length+1,symbol.length+8));
    if(Number(d.date.slice(0,4))===year)events.push({id:'receipt:'+d.id,symbol:symbol,market:d.market,currency:d.currency,status:'received',date:d.date,month:d.date.slice(0,7),record:d});
  });
  declared.forEach(function(item){
    occupy(item.market,item.symbol,item.month);
    const received=receipts.some(function(d){return d.market==='GLOBAL'&&String(d.symbol).toUpperCase()===item.symbol&&(d.scheduledPaymentKey===item.id||d.date===item.date);});
    if(Number(item.date.slice(0,4))===year&&!received)events.push(item);
  });
  // Estimates cover only forthcoming periods for assets still held. A recorded or
  // declared payment replaces its period estimate; estimates never become receipts.
  const todayMonth=localToday().slice(0,7), currentYear=Number(todayMonth.slice(0,4)), positions=new Set();
  if(year>=currentYear&&year<=currentYear+1)state.holdings.forEach(function(h){
    const symbol=String(h.symbol||'').toUpperCase(), position=h.market+':'+symbol;
    if(!['BIST','GLOBAL'].includes(h.market)||!Number.isFinite(Number(h.shares))||Number(h.shares)<=0||positions.has(position))return;
    positions.add(position);
    const history=receipts.filter(function(d){return d.market===h.market&&String(d.symbol).toUpperCase()===symbol;});
    const last=history.slice().sort(function(a,b){return b.date.localeCompare(a.date);})[0];
    const basisYear=last?Number(last.date.slice(0,4)):null;
    const standard=h.market==='GLOBAL'&&ETF_INCOME_PERIODS[symbol];
    const months=standard||[...new Set(history.filter(function(d){return Number(d.date.slice(0,4))===basisYear;}).map(function(d){return Number(d.date.slice(5,7));}))];
    months.forEach(function(month){
      const period=year+'-'+String(month).padStart(2,'0');
      if(period<todayMonth||occupied.has(position+':'+period))return;
      occupy(h.market,symbol,period);
      events.push({id:'estimate:'+position+':'+period,symbol:symbol,market:h.market,currency:h.currency,status:'estimated',date:null,month:period,basis:standard?'Fonun olağan ödeme dönemine göre':basisYear+' yılı kayıtlarındaki ödeme ayına göre'});
    });
  });
  return events.sort(function(a,b){return a.month.localeCompare(b.month)||(a.date||a.month+'-32').localeCompare(b.date||b.month+'-32')||a.symbol.localeCompare(b.symbol);});
}
function incomeStatusLabel(status) { return {announced:'Açıklandı',estimated:'Tahmini',received:'Alındı'}[status]; }
function incomeSourceLink(url) {
  try { const parsed=new URL(url);return parsed.protocol==='https:'&&['am.jpmorgan.com','www.schwabassetmanagement.com','api.nasdaq.com','www.nasdaq.com'].includes(parsed.hostname)?parsed.href:null; } catch(_){return null;}
}
function renderIncomeEvent(item) {
  const status=item.status, symbol=escapeReminderText(item.symbol), isReceipt=status==='received', isEstimate=status==='estimated';
  const subtitle=item.symbol==='JEPQ'?'JPMorgan':item.symbol==='SCHD'?'Schwab':item.market==='BIST'?'BIST':'ABD';
  const value=isReceipt?fmtMoney(dividendNetNative(item.record),item.currency):!isEstimate&&item.amount!==null?fmtMoney(item.amount,'USD',{decimals:4}):'—';
  const valueLabel=isReceipt?'Kaydedilen net tutar':!isEstimate&&item.amount!==null?'Brüt / adet':'Tutar henüz açıklanmadı';
  const dateLabel=isEstimate?AY_ISIMLERI[Number(item.month.slice(5,7))-1]+' içinde':shortDate(item.date);
  const sourceUrl=!isEstimate&&!isReceipt?incomeSourceLink(item.sourceUrl):null;
  const canConfirm=status==='announced'&&item.date<=localToday();
  return `<article class="card income-event" data-income-status="${status}"><div class="income-event-head"><span class="asset-identity">${avatarHtml(item.symbol)}<span><strong>${symbol}</strong><small>${subtitle}</small></span></span><span class="income-status ${status}">${incomeStatusLabel(status)}</span></div><div class="income-event-value"><span class="income-payment-date">${TAB_ICONS.calendar}${dateLabel}</span><span><strong>${value}</strong><small>${valueLabel}</small></span></div><p class="helper-text">${isReceipt?'Hesabına geçti olarak kaydettiğin ödeme.':isEstimate?escapeReminderText(item.basis)+'. Kesin gün henüz açıklanmadı.':escapeReminderText(item.source)+(item.scheduled?' · İlan edilen takvim; tarih değişebilir.':' · Açıklanan ödeme tarihi.')}${item.stale?' Son alınan kayıt; kaynak güncellenemedi.':''}</p>${sourceUrl?'<a class="income-source" href="'+escapeReminderText(sourceUrl)+'" target="_blank" rel="noopener noreferrer">Kaynağı Gör</a>':''}${isReceipt?'<button class="text-button" data-calendar-receipt="'+escapeReminderText(item.record.id)+'">Kaydı Düzenle</button>':canConfirm?'<button class="btn btn-primary income-confirm" data-calendar-confirm="'+escapeReminderText(item.id)+'">Hesabıma Geçti</button>':''}</article>`;
}
function renderIncomeReminderLink() {
  const reason=pushUnavailableReason(), enabled=reminderPrefs.enabled&&!reason;
  return `<button class="card income-reminder-link" data-nav="reminders"><span class="income-bell" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9Z"/><path d="M10 21h4"/></svg></span><span><strong>Ödeme günü hatırlat</strong><small>JEPQ ve SCHD bildirim tercihlerini yönet</small></span><span class="income-reminder-state">${enabled?'Açık':'Ayarla'}</span></button>`;
}
function renderIncomeCalendarStatus() {
  const stale=etfCalendar.error||etfCalendar.funds.some(function(f){return f.stale;});
  const message=stale?'Bazı ödeme kaynakları güncellenemedi. Son alınan tarihler işaretlendi; tahminler kesin tarih değildir.':!etfCalendar.loadedAt?'Açıklanan ödeme tarihleri kontrol ediliyor…':'Açıklanan tarihler ETF kaynaklarından, alınan ödemeler kayıtlarından gösterilir.';
  const checked=etfCalendar.loadedAt?'<span>Son kontrol: '+new Date(etfCalendar.loadedAt).toLocaleString('tr-TR',{timeZone:'Europe/Istanbul',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})+'</span>':'';
  return `<div class="income-calendar-status" role="status"><p class="helper-text">${message}</p>${checked}<button class="text-button" id="refresh-income-calendar" ${etfCalendar.loading?'disabled':''}>${etfCalendar.loading?'Kontrol ediliyor…':'Takvimi Yenile'}</button></div>`;
}
function renderCalendar() {
  const year=incomeCalendarYear(), month=incomeCalendarMonth(), events=incomeCalendarEvents(year), filter=incomeCalendarFilter();
  if(month){
    const period=year+'-'+String(month).padStart(2,'0'), items=events.filter(function(item){return item.month===period&&(filter==='all'||item.status===filter);});
    return `<div class="analytics-toolbar income-detail-toolbar"><button class="back-button" data-calendar-overview aria-label="Yıllık takvime dön">‹</button><h1>${AY_ISIMLERI[month-1]} ${year}</h1></div><div class="income-filters" role="group" aria-label="Ödeme durumuna göre filtrele">${['all','announced','estimated','received'].map(function(value){return '<button data-income-filter="'+value+'" aria-pressed="'+(filter===value)+'" class="'+(filter===value?'active':'')+'">'+(value==='all'?'Tümü':incomeStatusLabel(value))+'</button>';}).join('')}</div><div class="income-list-heading"><h2>Bu Ayın Ödemeleri</h2><span>${items.length} kayıt</span></div>${items.length?items.map(renderIncomeEvent).join(''):'<section class="card income-empty"><h2>Gösterilecek ödeme yok</h2><p class="helper-text">'+(filter==='all'?'Bu ay için açıklanan ödeme, alınan ödeme kaydı veya tahmini dönem bulunmuyor.':'Bu filtreye uygun ödeme bulunmuyor. Diğer durumları görmek için Tümü’nü seç.')+'</p></section>'}${renderIncomeReminderLink()}${renderIncomeCalendarStatus()}`;
  }
  const counts={announced:0,estimated:0,received:0};events.forEach(function(item){counts[item.status]++;});
  return `<div class="analytics-toolbar"><h1>Gelir Takvimi</h1><label class="period-picker"><span class="sr-only">Takvim yılı</span><select id="income-calendar-year">${incomeCalendarYears().map(function(value){return '<option value="'+value+'" '+(value===year?'selected':'')+'>'+value+'</option>';}).join('')}</select></label></div><section class="card portfolio-hero analytics-hero income-calendar-hero"><h2>12 Aylık Görünüm</h2><p>Ödemelerini tek yerde takip et</p><div class="income-year-counts"><span><strong>${counts.announced}</strong> Açıklandı</span><span><strong>${counts.estimated}</strong> Tahmini</span><span><strong>${counts.received}</strong> Alındı</span></div></section><div class="income-legend" aria-label="Ödeme durumları">${['announced','estimated','received'].map(function(status){return '<span><i class="income-dot '+status+'" aria-hidden="true"></i>'+incomeStatusLabel(status)+'</span>';}).join('')}</div><div class="income-month-grid">${Array.from({length:12},function(_,index){const number=index+1, period=year+'-'+String(number).padStart(2,'0'), items=events.filter(function(item){return item.month===period;}), current=period===localToday().slice(0,7);const statuses=['announced','estimated','received'].filter(function(status){return items.some(function(item){return item.status===status;});});return '<button class="income-month '+(current?'current':'')+'" data-income-month="'+number+'" aria-label="'+AY_ISIMLERI[index]+' '+year+', '+items.length+' ödeme'+(statuses.length?', '+statuses.map(incomeStatusLabel).join(', '):'')+'" '+(current?'aria-current="date"':'')+'><strong>'+INCOME_MONTHS[index]+'</strong><span class="income-month-dots" aria-hidden="true">'+(statuses.length?statuses.map(function(status){return '<i class="income-dot '+status+'"></i>';}).join(''):'<i class="income-dot empty"></i>')+'</span><small>'+items.length+' ödeme</small></button>';}).join('')}</div><section class="card income-calendar-note"><strong>Tahmini tarihler değişebilir.</strong><p class="helper-text">Tahmini dönemler ödeme sözü değildir. Bildirimler yalnızca JEPQ ve SCHD’nin açıklanan ödeme günlerinde gönderilir. BIST dönemleri geçmiş ödeme kayıtlarından tahmin edilir.</p></section>${!state.holdings.length?'<p class="helper-text income-no-holdings">JEPQ ve SCHD’nin açıklanan takvimini görebilirsin. Portföyüne varlık eklediğinde gelecek dönem tahminleri de görünür.</p>':''}${renderIncomeReminderLink()}${renderIncomeCalendarStatus()}`;
}
function attachIncomeCalendarHandlers() {
  const year=document.getElementById('income-calendar-year');
  if(year)year.addEventListener('change',function(){state.settings.incomeCalendarYear=Number(this.value);state.settings.incomeCalendarMonth=0;saveState();render();});
  qsaEach(document,'[data-income-month]',function(button){button.addEventListener('click',function(){state.settings.incomeCalendarMonth=Number(button.dataset.incomeMonth);state.settings.incomeCalendarFilter='all';saveState();render();window.scrollTo(0,0);});});
  qsaEach(document,'[data-calendar-overview]',function(button){button.addEventListener('click',function(){state.settings.incomeCalendarMonth=0;saveState();render();window.scrollTo(0,0);});});
  qsaEach(document,'[data-income-filter]',function(button){button.addEventListener('click',function(){state.settings.incomeCalendarFilter=button.dataset.incomeFilter;saveState();render();});});
  qsaEach(document,'[data-calendar-receipt]',function(button){button.addEventListener('click',function(){const record=state.dividends.find(function(d){return String(d.id)===button.dataset.calendarReceipt;});if(record)openDividendForm(record);});});
  qsaEach(document,'[data-calendar-confirm]',function(button){button.addEventListener('click',function(){const event=incomeDeclaredEvents().find(function(item){return item.id===button.dataset.calendarConfirm;});if(event&&event.date<=localToday()&&!hasPaymentRecord(event.event))openExpectedPayment(event.event);});});
  const refresh=document.getElementById('refresh-income-calendar');
  if(refresh)refresh.addEventListener('click',function(){this.disabled=true;this.textContent='Kontrol ediliyor…';refreshEtfCalendar(true);});
  refreshEtfCalendar(false);
}

function renderYearBars(monthTotals) {
  const max = Math.max.apply(null, monthTotals.concat([1]));
  const W = 340, H = 130, gap = 6;
  const barW = (W / 12) - gap;
  const bars = monthTotals.map(function(v, i) {
    const h = max > 0 ? (v / max) * (H - 20) : 0;
    const x = i * (barW + gap);
    const y = H - 20 - h;
    return `<rect x="${x}" y="${y}" width="${barW}" height="${Math.max(h,2)}" rx="3" fill="${v>0 ? '#3C7A5A' : '#E3DDC8'}"></rect>
            <text x="${x + barW/2}" y="${H-6}" font-size="9" fill="#4A5D53" text-anchor="middle" font-family="Inter">${AY_KISA[i]}</text>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}">${bars}</svg>`;
}

function renderSnowball() {
  const s = state.settings.snowball;
  const cost = totalPortfolioCostTRY();
  const startValue = cost > 0 ? cost : 100000;
  const startDividend = last12MonthsNetDividendTRY() > 0 ? last12MonthsNetDividendTRY() : startValue * 0.04;

  const rows = computeSnowball({
    startValue: startValue, startAnnualDividend: startDividend,
    years: s.years, growthRate: s.growthRate, reinvest: s.reinvest, annualAdd: s.monthlyAdd * 12,
  });
  const finalRow = rows[rows.length - 1];
  const totalDividendsCollected = rows.reduce(function(sum, r) { return sum + r.dividend; }, 0);

  return `
    <div class="card">
      <div class="card-title">Varsayımlar</div>
      <div class="field">
        <label>Başlangıç Portföy Değeri</label>
        <input type="number" id="sb-start" class="mono" value="${Math.round(startValue)}">
        <p class="helper-text">${cost > 0 ? 'Portföy sayfandaki toplam maliyetten alındı, istersen değiştir.' : 'Henüz pozisyon eklemedin — istediğin bir başlangıç değeri gir.'}</p>
      </div>
      <div class="field">
        <label>Yıllık Net Temettü (başlangıç)</label>
        <input type="number" id="sb-div" class="mono" value="${Math.round(startDividend)}">
      </div>
      <div class="field-row">
        <div class="field">
          <label>Yıl Sayısı</label>
          <input type="number" id="sb-years" class="mono" value="${s.years}" min="1" max="40">
        </div>
        <div class="field">
          <label>Yıllık Temettü Büyümesi %</label>
          <input type="number" id="sb-growth" class="mono" value="${(s.growthRate*100).toFixed(1)}" step="0.5">
        </div>
      </div>
      <div class="field">
        <label>Yıllık Ek Katkı (₺)</label>
        <input type="number" id="sb-add" class="mono" value="${s.monthlyAdd*12}">
      </div>
      <div class="switch-row">
        <span style="font-size:13.5px; font-weight:600;">Temettüleri yeniden yatır</span>
        <button class="switch ${s.reinvest ? 'on' : ''}" id="sb-reinvest"></button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">${s.years} Yıl Sonra</div>
      <div class="kpi-grid" style="margin-bottom:12px;">
        <div class="kpi">
          <div class="lbl">Tahmini Değer</div>
          <div class="val">${fmtMoney(finalRow.value,'TRY')}</div>
        </div>
        <div class="kpi">
          <div class="lbl">Yıllık Temettü</div>
          <div class="val gold">${fmtMoney(finalRow.dividend,'TRY')}</div>
        </div>
      </div>
      <div class="rings-wrap">${renderSnowballChart(rows)}</div>
      <div class="snowball-legend">
        <span><span class="dot" style="background:var(--pine-light);"></span>Portföy Değeri</span>
        <span><span class="dot" style="background:var(--gold);"></span>Yıllık Temettü</span>
      </div>
      <p class="helper-text">Toplam ${s.years} yılda tahmini birikmiş net temettü: <strong>${fmtMoney(totalDividendsCollected,'TRY')}</strong>. Bu bir projeksiyondur, gerçek getiriler piyasa koşullarına göre değişir.</p>
    </div>
  `;
}

function renderSnowballChart(rows) {
  const W = 480, H = 220, padL = 44, padB = 24, padT = 10;
  const plotW = W - padL - 10, plotH = H - padB - padT;
  const maxVal = Math.max.apply(null, rows.map(function(r) { return r.value; }));
  const barW = plotW / rows.length;
  const labelStep = Math.ceil(rows.length / 8) || 1;

  const bars = rows.map(function(r, i) {
    const barH = (r.value / maxVal) * plotH;
    const divH = (r.dividend / maxVal) * plotH;
    const x = padL + i * barW + barW * 0.15;
    const w = barW * 0.7;
    const yTop = padT + (plotH - barH);
    const yDivTop = padT + (plotH - divH);
    const showLabel = (i % labelStep === 0) || (i === rows.length - 1);
    return `
      <rect x="${x}" y="${yTop}" width="${w}" height="${barH}" rx="3" fill="url(#pineGrad)"></rect>
      <rect x="${x}" y="${yDivTop}" width="${w}" height="${Math.max(divH,2)}" rx="2" fill="#C9A24B" opacity="0.92"></rect>
      ${showLabel ? '<text x="' + (x+w/2) + '" y="' + (H-6) + '" font-size="9" fill="#4A5D53" text-anchor="middle" font-family="IBM Plex Mono, monospace">' + r.year + '</text>' : ''}
    `;
  }).join('');

  const gridLines = [0,0.25,0.5,0.75,1].map(function(f) {
    const y = padT + plotH*(1-f);
    return '<line x1="' + padL + '" x2="' + (W-10) + '" y1="' + y + '" y2="' + y + '" stroke="#E3DDC8" stroke-width="1"/>';
  }).join('');

  return `
    <svg class="rings-chart" viewBox="0 0 ${W} ${H}" width="100%" height="${H}">
      <defs>
        <linearGradient id="pineGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#2C6349"/>
          <stop offset="100%" stop-color="#1D4536"/>
        </linearGradient>
      </defs>
      ${gridLines}
      <text x="4" y="${padT+6}" font-size="9" fill="#4A5D53" font-family="IBM Plex Mono, monospace">${Math.round(maxVal/1000)}b</text>
      ${bars}
    </svg>
  `;
}

function attachSnowballHandlers() {
  const ids = ['sb-start','sb-div','sb-years','sb-growth','sb-add'];
  const recompute = function() {
    state.settings.snowball.years = Math.max(1, Math.min(40, parseInt(document.getElementById('sb-years').value, 10) || 10));
    state.settings.snowball.growthRate = (parseFloat(document.getElementById('sb-growth').value) || 0) / 100;
    state.settings.snowball.monthlyAdd = (parseFloat(document.getElementById('sb-add').value) || 0) / 12;
    saveState();
    render();
  };
  ids.forEach(function(id) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', recompute);
  });
  const reBtn = document.getElementById('sb-reinvest');
  if (reBtn) reBtn.addEventListener('click', function() {
    state.settings.snowball.reinvest = !state.settings.snowball.reinvest;
    saveState();
    render();
  });
}

/* ---------------- Settings ---------------- */

function phoneInstallHelp() {
  if (navigator.standalone || window.matchMedia('(display-mode: standalone)').matches) {
    return 'Kartopu ana ekran uygulaması olarak çalışıyor.';
  }
  if (/iPhone|iPad|iPod/.test(navigator.userAgent)) {
    return 'Safari’de bu adresi aç. Paylaş menüsünden “Ana Ekrana Ekle”yi seç; görünüyorsa “Web Uygulaması Olarak Aç”ı etkinleştir. Sonra Kartopu simgesinden aç.';
  }
  return 'Tarayıcı menüsünden “Uygulamayı yükle” veya “Ana ekrana ekle”yi seç.';
}


function renderSettings() {
  const s = state.settings;
  const fxDate = s.fxUpdated ? new Date(s.fxUpdated).toLocaleString('tr-TR') : 'hiç güncellenmedi';
  return `
    ${renderEtfReminderCard()}
    <div class="card">
      <div class="card-title">Telefon Uygulaması</div>
      <p class="helper-text">${phoneInstallHelp()}</p>
      <p class="helper-text">Sürüm: 2026.12.04.2 · Fiyat ve kur yenilemek için internet bağlantısı gerekir.</p>
      <button class="btn btn-ghost" id="check-app-update" style="width:100%;">Uygulamayı Güncelle</button>
      <p class="helper-text" id="app-update-status" role="status"></p>
    </div>
    <div class="card">
      <div class="card-title">Görünüm</div>
      <div class="switch-row">
        <span style="font-size:13.5px; font-weight:600;">Koyu Tema</span>
        <button class="switch ${s.theme === 'dark' ? 'on' : ''}" id="theme-toggle"></button>
      </div>
    </div>

    <div class="card">
    <div class="card-title">Piyasa Verileri</div>
      <div class="switch-row">
        <div>
          <div style="font-size:13.5px; font-weight:600;">Otomatik fiyat güncelleme</div>
          <div class="helper-text" style="margin:3px 0 0;">Uygulama açıldığında fiyatları yeniler.</div>
        </div>
        <button class="switch ${s.autoPriceRefresh ? 'on' : ''}" id="auto-price-toggle"></button>
      </div>
      <div class="field" style="margin-top:8px;">
        <label>Yenileme aralığı</label>
        <select id="set-price-refresh">
          <option value="15" ${Number(s.priceRefreshMinutes)===15?'selected':''}>15 dakika</option>
          <option value="30" ${Number(s.priceRefreshMinutes)===30?'selected':''}>30 dakika</option>
          <option value="60" ${Number(s.priceRefreshMinutes)===60?'selected':''}>60 dakika</option>
        </select>
      </div>
      <p class="helper-text">BIST ve ABD fiyatları ücretsiz piyasa verisinden alınır ve gecikmeli olabilir. Otomatik veri alınamazsa manuel fiyat girişi her zaman kullanılabilir.</p>
      <button class="btn btn-gold" id="settings-refresh-prices" style="width:100%;">Şimdi Fiyatları Güncelle</button>
      <p class="helper-text" id="settings-price-status">${priceStatusText()}</p>
    </div>

    <div class="card">
      <div class="card-title">Kur (USD/TRY)</div>
      <div class="field">
        <label>Güncel Kur</label>
        <input type="number" step="any" id="set-fx" class="mono" value="${s.usdTryRate}">
        <p class="helper-text">Son kur çekimi: ${fxDate}</p>
        <p class="helper-text">“Fiyatları Güncelle” dolar kurunu da yeniler. Hesaplamalar bu kurla yapılır. Piyasa verileri gecikmeli olabilir.</p>
      </div>
      <button class="btn btn-gold" id="fx-fetch" style="width:100%;">Canlı Kuru Çek</button>
      <p class="helper-text" id="fx-status"></p>
    </div>

    <div class="card">
  <div class="card-title">Temettü Hedefi</div>
  <p class="helper-text">Her yıl için ayrı hedef belirleyebilirsin. Geçmiş ödeme kayıtları korunur.</p>
  <button class="btn btn-ghost" style="width:100%" data-edit-annual-goal="${currentGoalYear()}">Yıllık hedefleri düzenle</button>
</div>
   <div class="card">
      <div class="card-title">Stopaj Oranları</div>
      <div class="field-row">
        <div class="field">
          <label>BIST</label>
          <input type="number" step="0.5" id="set-bist-tax" class="mono" value="${(s.bistWithholding*100).toFixed(1)}">
        </div>
        <div class="field">
          <label>Global</label>
          <input type="number" step="0.5" id="set-global-tax" class="mono" value="${(s.globalWithholding*100).toFixed(1)}">
        </div>
      </div>
      <p class="helper-text">Yüzde olarak girilir. Net temettü hesaplamaları bu oranları kullanır.</p>
    </div>

    <div class="card">
      <div class="card-title">Yedekleme</div>
      <p class="helper-text" style="margin-top:0;">Tüm verilerin sadece bu cihazda saklanır. Telefon değiştirirsen veya yedek almak istersen bu dosyayı indir.</p>
      <button class="btn btn-ghost" id="export-data" style="width:100%; margin-bottom:8px;">Verileri Dışa Aktar (.json)</button>
      <label class="btn btn-ghost" style="width:100%; display:flex; cursor:pointer;">
        Verileri İçe Aktar
        <input type="file" id="import-data" accept="application/json" style="display:none;">
      </label>
    </div>

    <div class="card">
      <div class="card-title">Sıfırla</div>
      <button class="btn btn-danger" id="reset-data" style="width:100%;">Tüm Verileri Sil</button>
    </div>

    <p class="helper-text" style="text-align:center;">Portföy kayıtların bu cihazda tutulur. Bildirim aboneliği ve ETF tercihlerin bildirim sunucusunda saklanır.</p>
  `;
}

function attachSettingsHandlers() {
  document.getElementById('check-app-update').addEventListener('click', async function() {
    const button = this;
    const status = document.getElementById('app-update-status');
    if (!navigator.onLine) { status.textContent = 'Güncellemek için internete bağlan.'; return; }
    button.disabled = true;
    status.textContent = 'Yeni sürüm kontrol ediliyor…';
    try {
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          await registration.update();
          const worker = registration.installing || registration.waiting;
          if (worker && worker.state !== 'activated') {
            await new Promise(function(resolve, reject) {
              const timer = setTimeout(function() { reject(new Error('Güncelleme tamamlanamadı. Yeniden dene.')); }, 15000);
              worker.addEventListener('statechange', function() {
                if (worker.state === 'activated') { clearTimeout(timer); resolve(); }
                if (worker.state === 'redundant') { clearTimeout(timer); reject(new Error('Güncelleme indirilemedi. Yeniden dene.')); }
              });
              worker.postMessage({ type: 'SKIP_WAITING' });
            });
          }
        }
      }
      window.location.reload();
    } catch (err) { status.textContent = err.message; button.disabled = false; }
  });
  document.getElementById('theme-toggle').addEventListener('click', function() {
    state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
    saveState();
    render();
  });
  document.getElementById('auto-price-toggle').addEventListener('click', function() {
    state.settings.autoPriceRefresh = !state.settings.autoPriceRefresh;
    saveState();
    render();
  });
  document.getElementById('set-price-refresh').addEventListener('change', function(e) {
    state.settings.priceRefreshMinutes = parseInt(e.target.value, 10) || 15;
    saveState();
  });
  document.getElementById('settings-refresh-prices').addEventListener('click', function() {
    const btn = this;
    const status = document.getElementById('settings-price-status');
    btn.disabled = true;
    btn.textContent = 'Güncelleniyor…';
    status.textContent = 'Fiyatlar ve kur alınıyor…';
    refreshAllMarketData({ force: true }).then(function(result) {
      render();
      setTimeout(function() {
        const el = document.getElementById('settings-price-status');
        if (el) el.textContent = marketRefreshSummary(result);
      }, 0);
    }).catch(function(err) {
      btn.disabled = false;
      btn.textContent = 'Şimdi Fiyatları Güncelle';
      status.textContent = 'Güncellenemedi: ' + err.message;
    });
  });
  document.getElementById('set-fx').addEventListener('change', function(e) {
    state.settings.usdTryRate = parseFloat(e.target.value) || state.settings.usdTryRate;
    saveState();
  });
  document.getElementById('set-bist-tax').addEventListener('change', function(e) {
    state.settings.bistWithholding = (parseFloat(e.target.value) || 0) / 100;
    saveState();
  });
  document.getElementById('set-global-tax').addEventListener('change', function(e) {
    state.settings.globalWithholding = (parseFloat(e.target.value) || 0) / 100;
    saveState();
  });

  document.getElementById('fx-fetch').addEventListener('click', function() {
    const status = document.getElementById('fx-status');
    status.textContent = 'Çekiliyor...';
    fetchLiveFX().then(function(rate) {
      render();
      document.getElementById('fx-status').textContent = 'Güncellendi: 1 USD = ' + rate.toFixed(4) + ' TL.';
    }).catch(function(err) {
      status.textContent = 'Kur güncellenemedi; önceki kur kullanılıyor. ' + err.message;
    });
  });

  document.getElementById('export-data').addEventListener('click', function() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kartopu-yedek-' + new Date().toISOString().slice(0,10) + '.json';
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('import-data').addEventListener('change', function(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function() {
      try {
        const imported = JSON.parse(reader.result);
        if (!imported.holdings || !imported.dividends) throw new Error('invalid');
        if (!confirm('Mevcut veriler bu yedekle değiştirilecek. Emin misin?')) return;
        state = normalizeState(imported);
        saveState();
        render();
        alert('Veriler içe aktarıldı.');
      } catch (err) {
        alert('Dosya okunamadı. Geçerli bir Kartopu yedek dosyası seç.');
      }
    };
    reader.readAsText(file);
  });

  document.getElementById('reset-data').addEventListener('click', function() {
    if (!confirm('TÜM veriler kalıcı olarak silinecek. Emin misin?')) return;
    if (!confirm('Bu işlem geri alınamaz. Yine de devam et?')) return;
    state = deepClone(DEFAULT_STATE);
    saveState();
    render();
  });
}

/* Hedef alımlar: planlar portföy hesaplamalarından ayrı tutulur. */
function assetPreview(sym){return `<span class="asset-identity">${avatarHtml(escapeReminderText(sym))}<span><strong>${escapeReminderText(sym)}</strong><small>${escapeReminderText(assetName(sym,''))}</small></span></span>`;}
let targetMonthFilter='all';
function targetFilled(t){return (Array.isArray(t.fills)?t.fills:[]).reduce((sum,f)=>sum+(Number(f.shares)||0),0);}
function targetRemaining(t){return Math.max(0,Number(t.shares)-targetFilled(t));}
function targetStatus(t){return targetRemaining(t)<=1e-8?'Tamamlandı':targetFilled(t)>0?'Kısmen gerçekleşti':'Planlandı';}
function applyTargetFill(id,transaction){const t=state.buyTargets.find(x=>x.id===id);if(!t||!transaction)return;if(!Array.isArray(t.fills))t.fills=[];if(!t.fills.some(f=>f.id===transaction.id))t.fills.push({id:transaction.id,shares:transaction.shares,price:transaction.price,date:transaction.date});}
function renderTargets(){
 const targets=state.buyTargets.slice().sort((a,b)=>a.date.localeCompare(b.date));
 const months=Array.from(new Set([localToday().slice(0,7),...targets.map(t=>t.date.slice(0,7))])).sort();
 const visible=targets.filter(t=>targetMonthFilter==='all'||t.date.slice(0,7)===targetMonthFilter);
 const total=c=>visible.filter(t=>t.currency===c).reduce((sum,t)=>sum+targetRemaining(t)*Number(t.price||0),0);
 const missing=visible.filter(t=>targetRemaining(t)>0&&!t.price).length;
 return `<section class="card target-summary"><div class="target-head"><h2>Hedef Alım Listesi</h2><button class="btn btn-primary" data-target-add>+ Hedef</button></div><p class="helper-text">Planlanan alımlar portföy değerine veya temettü gelirine dahil değildir.</p><div class="field"><label>Planlanan dönem</label><select id="target-month"><option value="all">Tüm aylar</option>${months.map(m=>`<option value="${m}" ${m===targetMonthFilter?'selected':''}>${m}</option>`).join('')}</select></div><div class="target-metrics"><div><small>Kalan USD planı</small><strong>${fmtMoney(total('USD'),'USD')}</strong></div><div><small>Kalan TL planı</small><strong>${fmtMoney(total('TRY'),'TRY')}</strong></div></div>${missing?`<p class="helper-text">${missing} hedefin fiyatı girilmedi; toplam tutara dahil değil.</p>`:''}</section><div class="asset-list">${visible.map(t=>`<section class="card target-card"><div class="target-head">${assetPreview(t.symbol)}<span class="target-status">${targetStatus(t)}</span></div><div class="target-metrics"><div><small>Hedef adet</small><strong>${Number(t.shares).toLocaleString('tr-TR')}</strong></div><div><small>Hedef fiyat</small><strong>${t.price?fmtMoney(t.price,t.currency):'—'}</strong></div><div><small>Toplam hedef</small><strong>${t.price?fmtMoney(t.price*t.shares,t.currency):'—'}</strong></div></div><p class="helper-text">${fmtDate(t.date)} · Gerçekleşen ${targetFilled(t).toLocaleString('tr-TR')} / ${Number(t.shares).toLocaleString('tr-TR')} adet</p>${t.note?`<p class="helper-text">${escapeReminderText(t.note)}</p>`:''}<div class="target-actions"><button class="btn btn-ghost" data-target-edit="${escapeReminderText(t.id)}">Düzenle</button>${targetRemaining(t)>1e-8?`<button class="btn btn-primary" data-target-buy="${escapeReminderText(t.id)}">Gerçekleşen alımı kaydet</button>`:''}</div></section>`).join('')||'<section class="card empty"><h2>Henüz hedef yok</h2><p>Almayı planladığın varlıkları ekle.</p></section>'}</div>`;
}
function attachTargetHandlers(){document.getElementById('target-month').addEventListener('change',e=>{targetMonthFilter=e.target.value;render();});qsaEach(document,'[data-target-add]',b=>b.onclick=()=>openTargetForm());qsaEach(document,'[data-target-edit]',b=>b.onclick=()=>openTargetForm(state.buyTargets.find(t=>t.id===b.dataset.targetEdit)));qsaEach(document,'[data-target-buy]',b=>b.onclick=()=>{const t=state.buyTargets.find(x=>x.id===b.dataset.targetBuy);if(!t||targetRemaining(t)<=1e-8)return;const h=state.holdings.find(x=>x.symbol===t.symbol&&x.market===t.market&&x.currency===t.currency);const options={targetId:t.id,targetShares:targetRemaining(t),symbol:t.symbol,market:t.market,currency:t.currency};if(h)openBuyForm(h,options);else openHoldingForm(null,options);});}
function openTargetForm(existing){
 const t=existing||{symbol:'',market:'GLOBAL',shares:'',price:'',date:localToday(),note:''};const overlay=document.createElement('div');overlay.className='overlay';
 const known=Array.from(new Set([...Object.keys(ASSET_NAMES),...state.holdings.map(h=>h.symbol)]));
 overlay.innerHTML=`<div class="sheet"><div class="sheet-head"><h2>${existing?'Hedefi düzenle':'Yeni hedef alım'}</h2><button class="close-x">✕</button></div><div class="field"><label>Hisse / ETF kodu</label><input id="target-symbol" list="target-symbols" value="${escapeReminderText(t.symbol)}" placeholder="DGRO, SCHD, TUPRS" style="text-transform:uppercase" ${existing&&targetFilled(t)>0?'readonly':''}><datalist id="target-symbols">${known.map(sym=>`<option value="${escapeReminderText(sym)}">${escapeReminderText(assetName(sym,''))}</option>`).join('')}</datalist><div class="target-preview" id="target-preview"></div></div><div class="field"><label>Piyasa / Para birimi</label><select id="target-market" ${existing&&targetFilled(t)>0?'disabled':''}><option value="GLOBAL" ${t.market==='GLOBAL'?'selected':''}>ABD / USD</option><option value="BIST" ${t.market==='BIST'?'selected':''}>BIST / TRY</option></select></div><div class="field-row"><div class="field"><label>Hedef adet</label><input type="number" step="any" min="0" id="target-shares" value="${escapeReminderText(t.shares)}"></div><div class="field"><label>Hedef fiyat (isteğe bağlı)</label><input type="number" step="any" min="0" id="target-price" value="${escapeReminderText(t.price||'')}"></div></div><div class="field"><label>Planlanan alım tarihi</label><input type="date" id="target-date" value="${escapeReminderText(t.date)}"></div><div class="field"><label>Not</label><input id="target-note" value="${escapeReminderText(t.note)}"></div><p class="target-estimate" id="target-estimate"></p><button class="btn btn-primary" id="target-save">Hedefi kaydet</button>${existing?'<button class="btn btn-danger" id="target-delete" style="width:100%;margin-top:8px">Hedefi sil</button>':''}</div>`;
 document.body.appendChild(overlay);const el=id=>overlay.querySelector('#'+id);const symbol=()=>el('target-symbol').value.trim().toUpperCase();const refresh=()=>{const sym=symbol();el('target-preview').innerHTML=/^[A-Z0-9.\-^=]+$/.test(sym)?assetPreview(sym):'';el('target-estimate').textContent='Planlanan toplam: '+(Number(el('target-price').value)>0?fmtMoney(Number(el('target-shares').value)*Number(el('target-price').value),el('target-market').value==='BIST'?'TRY':'USD'):'Fiyat belirtilmedi');};
 el('target-symbol').addEventListener('input',()=>{if(['DGRO','SCHD','JEPQ'].includes(symbol()))el('target-market').value='GLOBAL';else if(['ISMEN','TUPRS','DOAS','AKSA','NETGL'].includes(symbol()))el('target-market').value='BIST';refresh();});['target-market','target-shares','target-price'].forEach(id=>el(id).addEventListener('input',refresh));refresh();
 overlay.querySelector('.close-x').onclick=()=>overlay.remove();overlay.onclick=e=>{if(e.target===overlay)overlay.remove();};
 el('target-save').onclick=()=>{const sym=symbol(),shares=Number(el('target-shares').value),raw=el('target-price').value,price=raw===''?null:Number(raw),date=el('target-date').value,market=el('target-market').value;if((['DGRO','SCHD','JEPQ'].includes(sym)&&market!=='GLOBAL')||! /^(?:[A-Z0-9.\-^=]{1,24})$/.test(sym)||!Number.isFinite(shares)||shares<=0||shares<targetFilled(t)||(price!==null&&(!Number.isFinite(price)||price<=0||!Number.isFinite(shares*price)))||!validReportDate(date)){alert('Sembol, adet, fiyat ve tarihi kontrol et. Hedef adet gerçekleşen adetten az olamaz.');return;}const record={...t,id:t.id||uid(),symbol:sym,market,currency:market==='BIST'?'TRY':'USD',shares,price,date,note:el('target-note').value.trim(),fills:t.fills||[]};if(existing)state.buyTargets=state.buyTargets.map(x=>x.id===t.id?record:x);else state.buyTargets.push(record);saveState();targetMonthFilter='all';overlay.remove();render();};
 if(existing)el('target-delete').onclick=()=>{if(confirm('Yalnızca hedef silinecek. Gerçek alımlar korunacak. Devam edilsin mi?')){state.buyTargets=state.buyTargets.filter(x=>x.id!==t.id);saveState();overlay.remove();render();}};
}

/* ---------------- Boot ---------------- */

if (new URL(window.location.href).searchParams.get('tab') === 'calendar') {
  state.activeTab = 'calendar';
  state.settings.incomeCalendarYear = Number(localToday().slice(0,4));
  state.settings.incomeCalendarMonth = Number(localToday().slice(5,7));
  state.settings.incomeCalendarFilter = 'all';
}
render();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', function() {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(function(registration) {
      return registration.update();
    }).catch(function(e) { console.warn('SW update failed', e); });
    setTimeout(maybeAutoRefreshPrices, 350);
  });
} else {
  window.addEventListener('load', function() { setTimeout(maybeAutoRefreshPrices, 350); });
}

window.addEventListener('online', function() { setTimeout(maybeAutoRefreshPrices, 200); });
document.addEventListener('visibilitychange', function() {
  if (document.visibilityState === 'visible') setTimeout(maybeAutoRefreshPrices, 200);
});

// Refresh while the app stays open, as well as when it resumes.
setInterval(function() {
  if (document.visibilityState === 'visible') maybeAutoRefreshPrices();
}, 60000);
