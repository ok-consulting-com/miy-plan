// Розрахунок капіталу й місячного знімка на сервері (та сама логіка, що й в інтерфейсі).
export const mk = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
export const dk = d => mk(d) + '-' + String(d.getDate()).padStart(2, '0');

export function rateOn(rates, date) {
  const R = rates || { d: {}, last: null };
  if (date && R.d?.[date]) return R.d[date];
  if (date && R.d) { const ks = Object.keys(R.d).filter(k => k <= date).sort(); if (ks.length) return R.d[ks.at(-1)]; }
  return R.last ? [R.last[0], R.last[1]] : [41.5, 48];
}
export function toUSD(rates, a, c, date) {
  if (!a) return 0; if (c === 'USD') return a;
  const [u, e] = rateOn(rates, date);
  if (c === 'EUR') return a * e / u;
  return a / u;
}
export function capital(cfg, snap, rates) {
  const C = cfg || {}, SN = snap || {}, A = C.acc || {};
  const out = { acc: 0, cash: 0, debt: 0, asset: 0, inv: 0, crypto: 0, ibkr: 0 };
  for (const k in SN.acc || {}) {
    if (A[k]?.hide) continue; const a = SN.acc[k];
    const v = toUSD(rates, a.bal, a.cur, null); if (v < 0) out.debt += -v; else out.acc += v;
  }
  for (const m of C.manual || []) { const v = toUSD(rates, +m.a || 0, m.c, null); if (m.g === 'debt') out.debt += v; else if (m.g in out) out[m.g] += v; }
  for (const c of C.crypto || []) out.crypto += (+c.q || 0) * (+(SN.px?.[c.s] ?? c.px) || 0);
  out.ibkr = +(SN.ibkr?.val ?? C.ibkr?.val) || 0;
  out.invTotal = out.inv + out.crypto + out.ibkr;
  out.nw = out.acc + out.cash + out.asset + out.invTotal - out.debt;
  return out;
}
// Повертає новий snap, якщо знімок поточного місяця змінився, інакше null.
export function withMonthSnapshot(cfg, snap, rates) {
  const c = capital(cfg, snap, rates), m = mk(new Date());
  const rec = { nw: Math.round(c.nw), liq: Math.round(c.acc + c.cash), inv: Math.round(c.invTotal), asset: Math.round(c.asset), debt: Math.round(c.debt) };
  const S = snap ? structuredClone(snap) : { acc: {}, months: {}, jars: [] };
  S.months = S.months || {};
  if (JSON.stringify(S.months[m]) === JSON.stringify(rec)) return null;
  S.months[m] = rec; return S;
}
