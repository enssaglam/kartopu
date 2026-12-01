import reminders from '../lib/etf-reminders.mjs';
export default async () => {
  const result = await reminders.daily();
  console.log('ETF reminder delivery', JSON.stringify(result));
  return new Response(null, { status: 204 });
};
// UTC 07:00 = Europe/Istanbul 10:00; later runs retry failed deliveries only.
export const config = { schedule: '0,15,30,45 7 * * *' };
