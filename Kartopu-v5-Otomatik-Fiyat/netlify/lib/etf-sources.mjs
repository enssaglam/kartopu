import pdf from 'pdf-parse/lib/pdf-parse.js';
const SCHWAB_URL = 'https://www.schwabassetmanagement.com/products/schd';
function stripHtml(value) { return value.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim(); }
function schwabEvents(html, parseDate) {
  const table = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)].map(match => match[0]).find(table => table.includes('Payable Date') && table.includes('Ex-Date'));
  if (!table) throw new Error('Schwab ödeme tablosu bulunamadı.');
  const head = table.match(/<thead[^>]*>([\s\S]*?)<\/thead>/i)?.[1] || '';
  const headers = [...head.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(cell => stripHtml(cell[1]));
  const exIndex = headers.indexOf('Ex-Date'), payIndex = headers.indexOf('Payable Date'), recordIndex = headers.indexOf('Record Date');
  if (exIndex < 0 || payIndex < 0) throw new Error('Schwab tarih sütunları doğrulanamadı.');
  const events = [];
  for (const row of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(cell => stripHtml(cell[1]));
    if (cells.length < 8) continue;
    const exDate = parseDate(cells[exIndex]), paymentDate = parseDate(cells[payIndex]);
    const total = cells[headers.indexOf('Total Distribution') >= 0 ? headers.indexOf('Total Distribution') : cells.length - 1];
    if (!exDate || !paymentDate || paymentDate < exDate) continue;
    events.push({ symbol: 'SCHD', exDate, paymentDate, recordDate: parseDate(cells[recordIndex]), amount: Number.isFinite(Number(total)) ? Number(total) : null, source: 'Schwab Asset Management', sourceUrl: SCHWAB_URL });
  }
  if (!events.length) throw new Error('Schwab ödeme tarihleri okunamadı.');
  return events.sort((a,b) => a.paymentDate.localeCompare(b.paymentDate));
}
function jpmCalendarEvents(text, year, parseDate) {
  const section = text.split(/Monthly Distributing ETFs\s*-\s*Group 1/i)[1]?.split(/Monthly Distributing ETFs\s*-\s*Group 2/i)[0];
  if (!section || !section.includes('(JEPQ)') || !text.includes(`Calendar for ${year}`)) throw new Error('JEPQ takvim grubu doğrulanamadı.');
  const ex = section.match(/Ex-Date\/Record Date([^\n]+)/)?.[1]?.match(/\d{1,2}\/\d{1,2}\/20\d{2}/g) || [];
  const pay = section.match(/Pay Date([^\n]+)/)?.[1]?.match(/\d{1,2}\/\d{1,2}\/20\d{2}/g) || [];
  const header = section.slice(0, section.indexOf('Ex-Date/Record Date'));
  const regularCount = (header.match(/Income/g) || []).length;
  if (ex.length !== pay.length || regularCount < 1 || regularCount > 12 || regularCount > ex.length) throw new Error('JEPQ düzenli ödeme sütunları doğrulanamadı.');
  const sourceUrl = `https://am.jpmorgan.com/content/dam/jpm-am-aem/americas/us/en/supplemental/income-distribution-rates/jpmorgan-etfs-${year}-distribution-notice.pdf`;
  return ex.slice(0, regularCount).map((value, i) => {
    const exDate = parseDate(value), paymentDate = parseDate(pay[i]);
    if (!exDate || !paymentDate || paymentDate < exDate) throw new Error('JEPQ takvim tarihi geçersiz.');
    return { symbol: 'JEPQ', exDate, paymentDate, recordDate: exDate, amount: null, scheduled: true, source: 'J.P. Morgan ABD ödeme takvimi', sourceUrl };
  });
}
async function response(url, fetchImpl) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(6500), headers: { Accept: '*/*' } });
  if (!res.ok) throw new Error('ETF kaynağına ulaşılamadı.');
  return res;
}
async function officialEvents(symbol, parseDate, fetchImpl = fetch, now = new Date()) {
  if (symbol === 'SCHD') {
    const res = await response(SCHWAB_URL, fetchImpl);
    return schwabEvents(await res.text(), parseDate);
  }
  const year = now.getUTCFullYear();
  const url = `https://am.jpmorgan.com/content/dam/jpm-am-aem/americas/us/en/supplemental/income-distribution-rates/jpmorgan-etfs-${year}-distribution-notice.pdf`;
  const res = await response(url, fetchImpl);
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > 5 * 1024 * 1024 || Buffer.from(bytes).subarray(0,4).toString() !== '%PDF') throw new Error('ETF takvim belgesi geçersiz.');
  const result = await pdf(Buffer.from(bytes), { max: 1 });
  return jpmCalendarEvents(result.text, year, parseDate);
}
export default { schwabEvents, jpmCalendarEvents, officialEvents };
