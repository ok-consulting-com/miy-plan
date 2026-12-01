// Мій PLAN — сервер: вхід за паролем, API документів, операцій і синхронізації, роздача інтерфейсу.
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, withDoc } from './store.js';
import { loadSecrets, saveSecrets, maskSecrets } from './secrets.js';
import { runSync, scheduleSync, state as syncState, mergeTx, refreshSnapshot } from './sync.js';

const PORT = +process.env.PORT || 3000;
const PASSWORD = process.env.APP_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.ENCRYPTION_KEY;
if (!PASSWORD || PASSWORD.length < 8) { console.error('Задайте APP_PASSWORD (щонайменше 8 символів)'); process.exit(1); }
if (!SESSION_SECRET || !process.env.ENCRYPTION_KEY) { console.error('Задайте ENCRYPTION_KEY (і бажано SESSION_SECRET)'); process.exit(1); }

const store = await createStore();
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'" });
  next();
});

// ---- Сесії: підписане cookie на 30 днів ----
const sign = s => crypto.createHmac('sha256', SESSION_SECRET).update(s).digest('base64url');
const makeToken = () => { const p = Buffer.from(JSON.stringify({ exp: Date.now() + 30 * 864e5 })).toString('base64url'); return p + '.' + sign(p); };
function validToken(t) {
  if (!t || !t.includes('.')) return false; const [p, s] = t.split('.'); const exp = sign(p);
  if (s.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(exp))) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(x => x.trim().split('=')).filter(x => x[0]))['mp_session'];
const secure = req => req.secure || req.headers['x-forwarded-proto'] === 'https';
function setSession(req, res, token, maxAge) {
  res.append('Set-Cookie', `mp_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure(req) ? '; Secure' : ''}`);
}
const attempts = new Map();
app.post('/api/login', (req, res) => {
  const ip = req.ip, now = Date.now(); const a = (attempts.get(ip) || []).filter(t => now - t < 15 * 60e3);
  if (a.length >= 10) return res.status(429).json({ error: 'Забагато спроб. Спробуйте через 15 хвилин.' });
  const given = crypto.createHash('sha256').update(String(req.body?.password || '')).digest();
  const want = crypto.createHash('sha256').update(PASSWORD).digest();
  if (!crypto.timingSafeEqual(given, want)) { a.push(now); attempts.set(ip, a); return res.status(401).json({ error: 'Невірний пароль' }); }
  attempts.delete(ip); setSession(req, res, makeToken(), 30 * 86400); res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { setSession(req, res, '', 0); res.json({ ok: true }); });
const auth = (req, res, next) => validToken(cookie(req)) ? next() : res.status(401).json({ error: 'Потрібен вхід' });
app.get('/api/me', auth, (req, res) => res.json({ ok: true, store: store.kind }));

// ---- Документи ----
const DOC_ID = /^(config|rates|snap|sync|tx-\d{4}-\d{2})$/;
const MONTH = /^\d{4}-\d{2}$/;
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: e.message }); });

app.get('/api/docs', auth, wrap(async (req, res) => { res.json(await store.since(+req.query.since || 0)); }));
// Клієнт напряму пише лише config; решту документів веде сервер.
app.put('/api/docs/config', auth, wrap(async (req, res) => {
  const data = req.body?.data; if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'Некоректні дані' });
  const rev = await store.put('config', data); refreshSnapshot(store).catch(() => {}); res.json({ rev });
}));

// ---- Операції ----
app.post('/api/tx/:month', auth, wrap(async (req, res) => {
  const m = req.params.month; const t = req.body; if (!MONTH.test(m) || !t || typeof t.v !== 'number' || !t.c) return res.status(400).json({ error: 'Некоректна операція' });
  const item = { i: 'man' + Date.now() + crypto.randomBytes(3).toString('hex'), s: 'manual', a: 'cash', t: Math.floor(+t.t || Date.now() / 1000), d: String(t.d || '').slice(0, 200), v: t.v, c: String(t.c).slice(0, 3), x: t.x === 'inc' ? 'inc' : 'exp', k: t.k ? String(t.k).slice(0, 20) : undefined };
  await withDoc(store, 'tx-' + m, cur => { const D = cur || { items: [] }; D.items.push(item); return D; }); res.json({ ok: true, id: item.i });
}));
app.patch('/api/tx/:month/:id', auth, wrap(async (req, res) => {
  const { month: m, id } = req.params; if (!MONTH.test(m)) return res.status(400).json({ error: 'Некоректний місяць' });
  const { x, k } = req.body || {}; let found = false;
  await withDoc(store, 'tx-' + m, cur => { if (!cur) return undefined; const it = cur.items.find(t => t.i === id); if (!it) return undefined; found = true;
    if (x === null) delete it.x; else if (['exp', 'inc', 'tr', 'ign'].includes(x)) it.x = x;
    if (k === null || k === '') delete it.k; else if (typeof k === 'string') it.k = k.slice(0, 20);
    return cur; });
  res.status(found ? 200 : 404).json({ ok: found });
}));
app.delete('/api/tx/:month/:id', auth, wrap(async (req, res) => {
  const { month: m, id } = req.params; if (!MONTH.test(m)) return res.status(400).json({ error: 'Некоректний місяць' });
  await withDoc(store, 'tx-' + m, cur => { if (!cur) return undefined; cur.items = cur.items.filter(t => !(t.i === id && t.s === 'manual')); return cur; });
  res.json({ ok: true });
}));
// Імпорт виписки: клієнт уже розібрав файл, сервер додає рахунок і операції без повторів.
app.post('/api/import', auth, wrap(async (req, res) => {
  const { account, cur, items } = req.body || {}; if (!account || !Array.isArray(items)) return res.status(400).json({ error: 'Некоректні дані' });
  const key = 'imp:' + String(account).toLowerCase().replace(/[^a-zа-яіїєґ0-9]+/gi, '-').slice(0, 60);
  await withDoc(store, 'snap', c => { const SN = c || { acc: {}, months: {} }; SN.acc = SN.acc || {}; if (SN.acc[key]) return undefined;
    SN.acc[key] = { n: String(account).slice(0, 60), bal: 0, cur: ['UAH', 'USD', 'EUR'].includes(cur) ? cur : 'UAH', src: 'import' }; return SN; });
  const byM = {}; let skipped = 0;
  for (const t of items.slice(0, 20000)) { if (typeof t.v !== 'number' || !t.t) { skipped++; continue; }
    const d = new Date(t.t * 1000); const m = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    (byM[m] = byM[m] || []).push({ i: 'imp' + String(t.h).slice(0, 20), s: 'import', a: key, t: Math.floor(t.t), d: String(t.d || '').slice(0, 200), v: t.v, c: cur || 'UAH', m: t.m || undefined, pc: t.pc ? String(t.pc).slice(0, 60) : undefined }); }
  let added = 0; for (const m in byM) {
    const before = ((await store.get('tx-' + m))?.items || []).length; await mergeTx(store, m, byM[m]);
    added += ((await store.get('tx-' + m))?.items || []).length - before; }
  res.json({ added, skipped: items.length - added });
}));

// ---- Ключі банків ----
app.get('/api/secrets', auth, wrap(async (req, res) => res.json(maskSecrets(await loadSecrets(store)))));
app.put('/api/secrets', auth, wrap(async (req, res) => res.json(maskSecrets(await saveSecrets(store, req.body || {})))));

// ---- Синхронізація ----
app.post('/api/sync', auth, (req, res) => {
  if (syncState.running) return res.json({ started: false, running: true });
  runSync(store, { from: req.body?.from }).catch(e => console.error(e)); res.json({ started: true });
});
app.get('/api/sync/status', auth, (req, res) => res.json({ running: syncState.running, startedAt: syncState.startedAt, log: syncState.log.slice(0, 80) }));

// ---- Резервна копія ----
app.get('/api/backup', auth, wrap(async (req, res) => {
  const ids = await store.ids(); const docs = {}; for (const id of ids) docs[id] = await store.get(id);
  res.set('Content-Disposition', `attachment; filename="miy-plan-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json({ app: 'miy-plan', v: 1, at: new Date().toISOString(), docs });
}));
app.post('/api/restore', auth, wrap(async (req, res) => {
  const docs = req.body?.docs; if (!docs || typeof docs !== 'object') return res.status(400).json({ error: 'Файл не схожий на резервну копію Мій PLAN' });
  let n = 0; for (const [id, data] of Object.entries(docs)) { if (!DOC_ID.test(id) || id === 'sync' || !data || typeof data !== 'object') continue; await store.put(id, data); n++; }
  await refreshSnapshot(store); res.json({ restored: n });
}));

// ---- Інтерфейс ----
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
app.use(express.static(pub, { index: 'index.html', setHeaders: (res, p) => { if (/\.(html|js|webmanifest)$/.test(p)) res.set('Cache-Control', 'no-cache'); } }));
app.get('/healthz', (req, res) => res.send('ok'));

app.listen(PORT, () => { console.log(`Мій PLAN працює на порту ${PORT} (сховище: ${store.kind})`); scheduleSync(store); });
