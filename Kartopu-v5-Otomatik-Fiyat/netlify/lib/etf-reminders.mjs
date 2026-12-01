import crypto from 'node:crypto';
import { getStore } from '@netlify/blobs';
import webpush from 'web-push';
import sources from './etf-sources.mjs';
const { officialEvents } = sources;

const SYMBOLS = ['JEPQ', 'SCHD'];
const STORE_NAME = 'kartopu-etf-reminders';
const SUBJECT = 'https://kartopu360.netlify.app/';
const MAX_CACHE_AGE = 14 * 86400000;
function store() { return getStore({ name: STORE_NAME, consistency: 'strong' }); }
function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
function istanbulDate(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = type => p.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function parseDate(value) {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(value || '').trim());
  if (!match) return null;
  const [month, day, year] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 2020 || year > 2100 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
function normalizeDividends(symbol, payload) {
  const rows = payload?.data?.dividends?.rows;
  if (!Array.isArray(rows)) throw new Error('Temettü kaynağının yanıtı geçersiz.');
  const unique = new Map();
  for (const row of rows) {
    const paymentDate = parseDate(row.paymentDate);
    const exDate = parseDate(row.exOrEffDate);
    // Payment day and ex-dividend day must never be substituted for each other.
    if (!paymentDate || !exDate || paymentDate < exDate) continue;
    const amount = /^\$?\d+(\.\d+)?$/.test(String(row.amount || '').trim()) ? Number(String(row.amount).replace('$', '')) : null;
    unique.set(`${symbol}:${exDate}:${paymentDate}`, {
      symbol, paymentDate, exDate, recordDate: parseDate(row.recordDate), amount,
      source: 'Nasdaq', sourceUrl: `https://www.nasdaq.com/market-activity/etf/${symbol.toLowerCase()}/dividend-history`,
    });
  }
  return [...unique.values()].sort((a, b) => a.paymentDate.localeCompare(b.paymentDate));
}
async function fetchDividends(symbol, fetchImpl = fetch) {
  const response = await fetchImpl(`https://api.nasdaq.com/api/quote/${symbol}/dividends?assetclass=etf`, {
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6500),
  });
  if (!response.ok) throw new Error('Temettü kaynağına ulaşılamadı.');
  return normalizeDividends(symbol, await response.json());
}
async function calendar(db = store(), { force = false, now = new Date(), fetchImpl = fetch, officialImpl = officialEvents } = {}) {
  const results = await Promise.all(SYMBOLS.map(async symbol => {
    const cached = await db.get(`calendar/${symbol}`, { type: 'json' });
    if (!force && cached && now.getTime() - Date.parse(cached.checkedAt) < 3600000) return { ...cached, stale: false };
    try {
      const [official, exchange] = await Promise.allSettled([
        officialImpl(symbol, parseDate, fetchImpl, now),
        symbol === 'JEPQ' ? fetchDividends(symbol, fetchImpl) : Promise.resolve([]),
      ]);
      if (official.status !== 'fulfilled' && cached) return { ...cached, stale: true };
      if (official.status !== 'fulfilled' && exchange.status !== 'fulfilled') throw new Error('Kaynaklar alınamadı.');
      const merged = new Map();
      if (official.status === 'fulfilled') official.value.forEach(event => merged.set(event.exDate, event));
      // A declared exchange record overrides a previously published planned date.
      if (exchange.status === 'fulfilled') exchange.value.forEach(event => merged.set(event.exDate, event));
      const events = [...merged.values()].sort((a,b) => a.paymentDate.localeCompare(b.paymentDate));
      if (symbol === 'SCHD' && !events.length) throw new Error('Schwab kaynağı alınamadı.');
      const result = { symbol, events, checkedAt: now.toISOString() };
      await db.setJSON(`calendar/${symbol}`, result);
      return { ...result, stale: false };
    } catch (_) {
      return cached ? { ...cached, stale: true } : { symbol, events: [], checkedAt: null, stale: true };
    }
  }));
  return { funds: results, today: istanbulDate(now), timeZone: 'Europe/Istanbul', notificationTime: '10:00' };
}
async function vapidKeys(db = store()) {
  let keys = await db.get('private/vapid', { type: 'json' });
  if (!keys) {
    await db.setJSON('private/vapid', webpush.generateVAPIDKeys(), { onlyIfNew: true });
    keys = await db.get('private/vapid', { type: 'json' });
  }
  if (!keys?.publicKey || !keys?.privateKey) throw new Error('Bildirim anahtarları hazırlanamadı.');
  return keys;
}
function validSubscription(value) {
  try {
    const url = new URL(value.endpoint);
    const host = url.hostname;
    const allowed = host === 'web.push.apple.com' || host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com' || host.endsWith('.notify.windows.com');
    if (!allowed || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || value.endpoint.length > 2048) return false;
    const key = value.keys?.p256dh;
    const auth = value.keys?.auth;
    if (!/^[A-Za-z0-9_-]+$/.test(key || '') || !/^[A-Za-z0-9_-]+$/.test(auth || '')) return false;
    return Buffer.from(key, 'base64url').length === 65 && Buffer.from(auth, 'base64url').length === 16;
  } catch (_) { return false; }
}
function selectedSymbols(symbols) {
  return SYMBOLS.filter(symbol => Array.isArray(symbols) && symbols.includes(symbol));
}
function authorized(record, token) {
  return typeof token === 'string' && token.length <= 128 && record?.tokenHash === digest(token);
}
function payloadFor(event) {
  return {
    title: `${event.symbol} temettü ödeme günü`,
    body: `Bugün ${event.symbol} için açıklanan ödeme günü. Aracı kurum hesabını kontrol edebilirsin; hesaba yansıma zamanı farklı olabilir.`,
    tag: `${event.symbol}-${event.paymentDate}`, url: './?tab=calendar',
  };
}
async function send(subscription, payload, keys) {
  return webpush.sendNotification(subscription, JSON.stringify(payload), {
    vapidDetails: { subject: SUBJECT, ...keys }, TTL: 43200, timeout: 4000,
  });
}
async function daily(db = store(), { now = new Date(), fetchImpl = fetch, sendImpl = send, officialImpl = officialEvents } = {}) {
  const date = istanbulDate(now);
  const data = await calendar(db, { force: true, now, fetchImpl, officialImpl });
  const due = data.funds.flatMap(fund => {
    if (!fund.checkedAt || now.getTime() - Date.parse(fund.checkedAt) > MAX_CACHE_AGE) return [];
    // A single reminder covers multiple declared distributions of one ETF that day.
    const event = fund.events.find(event => event.paymentDate === date);
    return event ? [event] : [];
  });
  const counts = { due: due.length, sent: 0, failed: 0, removed: 0, skipped: 0 };
  if (!due.length) return counts;
  const keys = await vapidKeys(db);
  const listed = await db.list({ prefix: 'devices/' });
  const records = await Promise.all(listed.blobs.map(async item => ({ key: item.key, value: await db.get(item.key, { type: 'json' }) })));
  for (let offset = 0; offset < records.length; offset += 10) {
    await Promise.all(records.slice(offset, offset + 10).map(async ({ key, value }) => {
      if (!value || !validSubscription(value.subscription)) return;
      for (const event of due.filter(event => value.symbols.includes(event.symbol))) {
        const claimKey = `sent/${date}/${digest(value.subscription.endpoint)}/${event.symbol}`;
        const claim = await db.setJSON(claimKey, { state: 'sending', at: now.toISOString() }, { onlyIfNew: true });
        if (!claim.modified) { counts.skipped++; continue; }
        try {
          await sendImpl(value.subscription, payloadFor(event), keys);
        } catch (error) {
          // Failed attempts can be retried at the next scheduled run.
          await db.delete(claimKey);
          if (error.statusCode === 404 || error.statusCode === 410) { await db.delete(key); counts.removed++; break; }
          counts.failed++;
          continue;
        }
        // Do not delete the claim after delivery if a metadata write fails: avoid duplicates.
        await db.setJSON(claimKey, { state: 'sent', at: now.toISOString() });
        counts.sent++;
      }
    }));
  }
  return counts;
}
export default { SYMBOLS, store, json, digest, istanbulDate, parseDate, normalizeDividends, fetchDividends, calendar, vapidKeys, validSubscription, selectedSymbols, authorized, payloadFor, send, daily };
