import reminders from '../lib/etf-reminders.mjs';
export default async request => {
  if (request.method !== 'GET') return reminders.json({ error: 'Yalnızca GET desteklenir.' }, 405);
  try { return reminders.json(await reminders.calendar()); }
  catch (_) { return reminders.json({ error: 'Temettü takvimi şu anda alınamıyor.' }, 503); }
};
