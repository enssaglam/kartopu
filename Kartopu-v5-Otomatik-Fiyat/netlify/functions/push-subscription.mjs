import crypto from 'node:crypto';
import reminders from '../lib/etf-reminders.mjs';

export default async request => {
  try {
    const db = reminders.store();
    if (request.method === 'GET') {
      const keys = await reminders.vapidKeys(db);
      return reminders.json({ publicKey: keys.publicKey, symbols: reminders.SYMBOLS, timeZone: 'Europe/Istanbul', notificationTime: '10:00' });
    }
    if (!['POST', 'DELETE'].includes(request.method)) return reminders.json({ error: 'Desteklenmeyen istek.' }, 405);
    const origin = request.headers.get('origin');
    if (origin && origin !== new URL(request.url).origin) return reminders.json({ error: 'İstek kaynağı geçersiz.' }, 403);
    if (!request.headers.get('content-type')?.includes('application/json')) return reminders.json({ error: 'JSON gerekli.' }, 415);
    const raw = await request.text();
    if (raw.length > 8192) return reminders.json({ error: 'İstek çok büyük.' }, 413);
    let body;
    try { body = JSON.parse(raw); } catch (_) { return reminders.json({ error: 'Geçersiz istek.' }, 400); }
    if (!body || !reminders.validSubscription(body.subscription)) return reminders.json({ error: 'Geçerli cihaz aboneliği gerekli.' }, 400);
    const key = `devices/${reminders.digest(body.subscription.endpoint)}`;
    const existing = await db.get(key, { type: 'json' });
    if (existing && !reminders.authorized(existing, body.token)) return reminders.json({ error: 'Bu cihazın yönetim izni doğrulanamadı. Bildirim aboneliğini tarayıcıdan sıfırlayıp yeniden dene.' }, 401);
    if (request.method === 'DELETE') {
      if (existing) await db.delete(key);
      return reminders.json({ ok: true });
    }
    if (body.action === 'test') {
      if (!existing) return reminders.json({ error: 'Önce bildirimleri etkinleştir.' }, 404);
      if (Date.now() - Date.parse(existing.lastTestAt || 0) < 60000) return reminders.json({ error: 'Yeni test için bir dakika bekle.' }, 429);
      await db.setJSON(key, { ...existing, lastTestAt: new Date().toISOString() });
      try {
        await reminders.send(existing.subscription, { title: 'Kartopu bildirimleri hazır', body: 'Seçtiğin ETF’lerin açıklanan ödeme günlerinde seni hatırlatacağız.', tag: 'kartopu-test', url: './?tab=calendar' }, await reminders.vapidKeys(db));
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) { await db.delete(key); return reminders.json({ error: 'Cihaz aboneliği sona ermiş. Bildirimleri yeniden etkinleştir.' }, 410); }
        throw error;
      }
      return reminders.json({ ok: true });
    }
    const symbols = reminders.selectedSymbols(body.symbols);
    if (!symbols.length) return reminders.json({ error: 'En az bir ETF seç.' }, 400);
    const token = existing ? body.token : crypto.randomBytes(32).toString('base64url');
    const record = { subscription: { endpoint: body.subscription.endpoint, keys: body.subscription.keys }, symbols, tokenHash: reminders.digest(token), createdAt: existing?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(), lastTestAt: existing?.lastTestAt || null };
    if (existing) await db.setJSON(key, record);
    else {
      const saved = await db.setJSON(key, record, { onlyIfNew: true });
      if (!saved.modified) return reminders.json({ error: 'Cihaz zaten kaydedildi. Tekrar dene.' }, 409);
    }
    return reminders.json({ ok: true, token, symbols });
  } catch (_) { return reminders.json({ error: 'Bildirim servisi şu anda kullanılamıyor. Netlify yayınını ve fonksiyon kayıtlarını kontrol et.' }, 503); }
};
