// Синхронізація банків, курсів, крипти й IBKR. Працює на сервері за розкладом і на вимогу.
import { withDoc } from './store.js';
import { loadSecrets } from './secrets.js';
import { mk, dk, withMonthSnapshot } from './calc.js';

const CUR = { 980: 'UAH', 840: 'USD', 978: 'EUR', 985: 'PLN', 826: 'GBP' };
const COINS = { BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', USDT: 'tether', USDC: 'usd-coin', BNB: 'binancecoin', TON: 'the-open-network', XRP: 'ripple', ADA: 'cardano', DOGE: 'dogecoin' };
const TYPE = { black: 'Чорна', white: 'Біла', platinum: 'Platinum', iron: 'Залізна', fop: 'ФОП', yellow: 'Жовта', eAid: 'єПідтримка', madeInUkraine: 'Made in Ukraine' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mAdd = (m, n) => { const [y, mo] = m.split('-').map(Number); return mk(new Date(y, mo - 1 + n, 1)); };

export const state = { running: false, log: [], startedAt: null };
function log(msg) {
  const t = new Date().toLocaleTimeString('uk-UA', { timeZone: process.env.TZ_DISPLAY || 'Europe/Kyiv' });
  state.log.unshift(`${t}  ${msg}`); state.log = state.log.slice(0, 300); console.log('[sync]', msg);
}

async function http(url, headers = {}) {
  let r;
  try { r = await fetch(url, { headers: { 'User-Agent': 'MiyPlan/1.0', ...headers }, signal: AbortSignal.timeout(90000) }); }
  catch (e) { throw new Error(`${new URL(url).host}: немає з'єднання (${e.cause?.code || e.name || e.message})`); }
  const body = await r.text(); let j = null; try { j = JSON.parse(body); } catch { /* не JSON */ }
  return { status: r.status, body, j };
}
function pDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{2,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) { const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return new Date(y, +m[2] - 1, +m[1], +(m[4] || 12), +(m[5] || 0)); }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 12), +(m[5] || 0)) : null;
}
const pNum = v => typeof v === 'number' ? v : parseFloat(String(v || '').replace(/\s| /g, '').replace(',', '.'));
const hash = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

// Додає/оновлює операції місяця, зберігаючи ручні правки (тип, категорію).
export async function mergeTx(store, m, list) {
  if (!list.length) return 0; let added = 0;
  await withDoc(store, 'tx-' + m, cur => {
    const D = cur || { items: [] }; const map = new Map(D.items.map(x => [x.i, x]));
    for (const t of list) { const old = map.get(t.i);
      if (old) { for (const k of ['x', 'k', 'note']) if (old[k] != null) t[k] = old[k]; Object.assign(old, t); }
      else { D.items.push(t); map.set(t.i, t); added++; } }
    return D;
  });
  return added;
}

async function syncRates(store, months) {
  const from = months[0] + '-01', to = dk(new Date());
  await withDoc(store, 'rates', async cur => {
    const R = cur || { d: {}, last: null }; R.d = R.d || {};
    if (R.last && R.last[2] === to && Object.keys(R.d).some(k => k <= from)) return undefined;
    for (const c of ['usd', 'eur']) {
      let ok = false;
      try { const r = await http(`https://bank.gov.ua/NBU_Exchange/exchange_site?start=${from.replace(/-/g, '')}&end=${to.replace(/-/g, '')}&valcode=${c}&sort=exchangedate&order=asc&json`);
        if (Array.isArray(r.j) && r.j.length) { ok = true; for (const x of r.j) { const p = String(x.exchangedate).split('.'); const k = `${p[2]}-${p[1]}-${p[0]}`; (R.d[k] = R.d[k] || [0, 0])[c === 'usd' ? 0 : 1] = +x.rate; } } } catch { /* резервний шлях нижче */ }
      if (!ok) { const r = await http(`https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=${c.toUpperCase()}&date=${to.replace(/-/g, '')}&json`);
        if (Array.isArray(r.j) && r.j[0]) (R.d[to] = R.d[to] || [0, 0])[c === 'usd' ? 0 : 1] = +r.j[0].rate;
        else throw new Error('НБУ не відповідає (' + r.status + ')'); }
    }
    const keys = Object.keys(R.d).sort();
    for (const k of keys) { const v = R.d[k]; if (!v[0] || !v[1]) { const prev = keys.filter(x => x < k && R.d[x][0] && R.d[x][1]).at(-1); if (prev) { v[0] = v[0] || R.d[prev][0]; v[1] = v[1] || R.d[prev][1]; } } }
    const lk = keys.at(-1); if (lk) R.last = [R.d[lk][0], R.d[lk][1], lk];
    log('Курси НБУ оновлено'); return R;
  });
}

let monoLast = 0;
async function monoGet(token, p) {
  const wait = monoLast + 61000 - Date.now(); if (wait > 0) await sleep(wait);
  monoLast = Date.now(); let r = await http('https://api.monobank.ua' + p, { 'X-Token': token });
  if (r.status === 429) { log('Monobank: ліміт запитів, повтор через хвилину'); await sleep(61000); monoLast = Date.now(); r = await http('https://api.monobank.ua' + p, { 'X-Token': token }); }
  if (r.status !== 200) throw new Error('Monobank ' + r.status + ': ' + (r.j?.errorDescription || r.body.slice(0, 120)));
  return r.j;
}
async function syncMono(store, sec, months) {
  if (!sec.mono) return; log('Monobank: отримую рахунки…');
  const info = await monoGet(sec.mono, '/personal/client-info'); const accs = [];
  const cfg = (await store.get('config')) || {};
  await withDoc(store, 'snap', cur => {
    const SN = cur || { acc: {}, months: {}, jars: [] }; SN.acc = SN.acc || {}; SN.jars = [];
    for (const a of info.accounts || []) {
      const c = CUR[a.currencyCode] || String(a.currencyCode); const pan = (a.maskedPan?.[0] || '').slice(-4);
      const lim = (a.creditLimit || 0) / 100; const key = 'mono:' + a.id;
      SN.acc[key] = { n: `Моно ${TYPE[a.type] || a.type} ${c}${pan ? ' •' + pan : ''}${lim ? ' (кредитна)' : ''}`, bal: a.balance / 100 - lim, lim, avail: a.balance / 100, cur: c, src: 'mono', fop: a.type === 'fop' };
      accs.push([key, a.id, c]);
    }
    for (const j of info.jars || []) { SN.acc['jar:' + j.id] = { n: 'Банка «' + j.title + '»', bal: j.balance / 100, cur: CUR[j.currencyCode] || 'UAH', src: 'jar' }; SN.jars.push(j.title); }
    return SN;
  });
  log(`Monobank: ${accs.length} рахунків`);
  for (const [key, id, c] of accs) {
    if (cfg.acc?.[key]?.hide) continue;
    for (const m of months) {
      const [y, mo] = m.split('-').map(Number);
      const from = Math.floor(new Date(y, mo - 1, 1).getTime() / 1000);
      let to = Math.min(Math.floor(new Date(y, mo, 1).getTime() / 1000) - 1, Math.floor(Date.now() / 1000));
      let total = 0;
      for (let guard = 0; guard < 10; guard++) {
        const list = await monoGet(sec.mono, `/personal/statement/${id}/${from}/${to}`);
        total += await mergeTx(store, m, list.map(t => ({ i: 'mo' + t.id, s: 'mono', a: key, t: t.time, d: t.description + (t.comment ? ' — ' + t.comment : ''), m: t.mcc, v: t.amount / 100, c })));
        if (list.length < 500) break; to = Math.min(...list.map(t => t.time)) - 1;
      }
      log(`Monobank ${key.slice(5, 11)}…, ${m}: нових ${total}`);
    }
  }
}
async function syncPrivat(store, sec, months) {
  if (!sec.pbid || !sec.pbtok) return;
  const H = { id: sec.pbid, token: sec.pbtok, 'Content-Type': 'application/json;charset=utf-8' }; const base = 'https://acp.privatbank.ua/api/statements/';
  log('Приват: отримую баланси…');
  let r = await http(base + 'balance/interim', H); if (r.j?.status !== 'SUCCESS') r = await http(base + 'balance/final', H);
  if (r.j?.status !== 'SUCCESS') throw new Error('Приват: ' + (r.j?.message || r.j?.error || r.body.slice(0, 160)));
  await withDoc(store, 'snap', cur => { const SN = cur || { acc: {}, months: {} }; SN.acc = SN.acc || {};
    for (const b of r.j.balances || []) SN.acc['pb:' + b.acc] = { n: 'Приват ' + String(b.nameACC || '').slice(0, 24) + ' •' + String(b.acc).slice(-4), bal: +(b.balanceOut ?? b.balanceOutEq ?? 0), cur: b.currency || 'UAH', src: 'privat', fop: true };
    return SN; });
  const fmt = d => String(d.getDate()).padStart(2, '0') + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + d.getFullYear();
  const [y, mo] = months[0].split('-').map(Number); const byM = {};
  for (const ep of [`transactions?startDate=${fmt(new Date(y, mo - 1, 1))}&endDate=${fmt(new Date())}&limit=100`, 'transactions/interim?limit=100']) {
    let follow = '';
    for (let guard = 0; guard < 200; guard++) {
      const q = await http(base + ep + (follow ? '&followId=' + encodeURIComponent(follow) : ''), H); if (q.j?.status !== 'SUCCESS') break;
      for (const t of q.j.transactions || []) {
        if (t.PR_PR && t.PR_PR !== 'r') continue; const d = pDate(t.DATE_TIME_DAT_OD_TIM_P || t.DAT_OD); if (!d) continue;
        const m = mk(d); if (m < months[0]) continue;
        (byM[m] = byM[m] || []).push({ i: 'pb' + (t.ID || hash((t.REF || '') + (t.REFN || '') + t.SUM + t.DATE_TIME_DAT_OD_TIM_P)), s: 'privat', a: 'pb:' + t.AUT_MY_ACC, t: Math.floor(d.getTime() / 1000), d: (t.AUT_CNTR_NAM ? t.AUT_CNTR_NAM + ': ' : '') + (t.OSND || ''), v: (t.TRANTYPE === 'D' ? -1 : 1) * Math.abs(pNum(t.SUM)), c: t.CCY || 'UAH' });
      }
      if (!q.j.exist_next_page) break; follow = q.j.next_page_id;
    }
  }
  let n = 0; for (const m in byM) n += await mergeTx(store, m, byM[m]); log(`Приват: нових операцій ${n}`);
}
async function syncCrypto(store) {
  const cfg = (await store.get('config')) || {};
  const ids = [...new Set((cfg.crypto || []).map(x => COINS[x.s]).filter(Boolean))]; if (!ids.length) return;
  const r = await http('https://api.coingecko.com/api/v3/simple/price?ids=' + ids.join(',') + '&vs_currencies=usd'); if (!r.j) throw new Error('CoinGecko: ' + r.status);
  await withDoc(store, 'snap', cur => { const SN = cur || { acc: {}, months: {} }; SN.px = SN.px || {};
    for (const s in COINS) if (r.j[COINS[s]]) SN.px[s] = r.j[COINS[s]].usd; return SN; });
  log('Ціни крипти оновлено');
}
async function syncIBKR(store, sec) {
  if (!sec.ibt || !sec.ibq) return; const b = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/';
  log('IBKR: запитую звіт…');
  const r = await http(`${b}SendRequest?t=${encodeURIComponent(sec.ibt)}&q=${encodeURIComponent(sec.ibq)}&v=3`);
  const ref = (r.body.match(/<ReferenceCode>(\w+)<\/ReferenceCode>/) || [])[1];
  if (!ref) throw new Error('IBKR: ' + ((r.body.match(/<ErrorMessage>([^<]+)/) || [])[1] || 'немає ReferenceCode'));
  for (let i = 0; i < 8; i++) {
    await sleep(i ? 10000 : 5000);
    const s = await http(`${b}GetStatement?t=${encodeURIComponent(sec.ibt)}&q=${ref}&v=3`);
    if (/<ErrorCode>1019</.test(s.body) || /generation in progress/i.test(s.body)) continue;
    let v = null; const eq = [...s.body.matchAll(/<EquitySummaryByReportDateInBase\b[^>]*\btotal="(-?[\d.]+)"/g)]; if (eq.length) v = +eq.at(-1)[1];
    if (v == null) { const c = s.body.match(/<ChangeInNAV\b[^>]*\bendingValue="(-?[\d.]+)"/); if (c) v = +c[1]; }
    if (v == null) throw new Error('IBKR: у звіті немає розділу NAV — додайте «Net Asset Value» або «Change in NAV» у Flex Query');
    await withDoc(store, 'snap', cur => { const SN = cur || { acc: {}, months: {} }; SN.ibkr = { val: Math.round(v), at: new Date().toISOString() }; return SN; });
    log('IBKR: вартість портфеля $' + Math.round(v).toLocaleString('uk-UA')); return;
  }
  throw new Error('IBKR: звіт не встиг сформуватися, спробую наступного разу');
}

export async function refreshSnapshot(store) {
  const [cfg, rates] = await Promise.all([store.get('config'), store.get('rates')]);
  await withDoc(store, 'snap', cur => withMonthSnapshot(cfg, cur, rates) ?? undefined);
}

export async function runSync(store, { from } = {}) {
  if (state.running) return false;
  state.running = true; state.startedAt = new Date().toISOString(); state.log = [];
  const errs = [];
  try {
    const sec = await loadSecrets(store).catch(e => { log('⚠ Не вдалося розшифрувати ключі: ' + e.message); return {}; });
    const now = new Date(); let months = [mk(now)]; if (now.getDate() <= 5) months.unshift(mAdd(mk(now), -1));
    if (from && /^\d{4}-\d{2}$/.test(from)) { months = []; let m = from; while (m <= mk(now)) { months.push(m); m = mAdd(m, 1); } }
    log(from ? `Завантаження історії з ${from}` : 'Синхронізацію розпочато');
    for (const [name, fn] of [['Курси', () => syncRates(store, months)], ['Крипта', () => syncCrypto(store)], ['IBKR', () => syncIBKR(store, sec)], ['Приват', () => syncPrivat(store, sec, months)], ['Monobank', () => syncMono(store, sec, months)]]) {
      try { await fn(); } catch (e) { errs.push(name); log('⚠ ' + e.message); }
    }
    await refreshSnapshot(store);
  } finally {
    await store.put('sync', { at: new Date().toISOString(), err: errs, log: state.log.slice(0, 80) });
    log(errs.length ? 'Готово, з помилками: ' + errs.join(', ') : 'Синхронізацію завершено');
    state.running = false;
  }
  return true;
}

export function scheduleSync(store) {
  const hours = Math.max(1, +process.env.SYNC_EVERY_HOURS || 3);
  const tick = async () => {
    const s = await store.get('sync').catch(() => null);
    const last = s?.at ? Date.parse(s.at) : 0;
    if (Date.now() - last >= hours * 3600e3 - 60e3) runSync(store).catch(e => log('⚠ ' + e.message));
  };
  setTimeout(tick, 60e3); setInterval(tick, 15 * 60e3);
}
