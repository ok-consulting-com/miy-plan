// Сховище документів: PostgreSQL (якщо задано DATABASE_URL) або JSON-файл (локально / з томом).
// Документи: config, rates, snap, sync, tx-YYYY-MM. Окремо — зашифровані секрети.
import fs from 'node:fs/promises';
import path from 'node:path';

export async function createStore() {
  if (process.env.DATABASE_URL) return pgStore(process.env.DATABASE_URL);
  return fileStore(process.env.DATA_DIR || './data');
}

async function pgStore(url) {
  const { default: pg } = await import('pg');
  const ssl = /sslmode=disable|localhost|127\.0\.0\.1|\.railway\.internal/.test(url) ? false : { rejectUnauthorized: false };
  const pool = new pg.Pool({ connectionString: url, ssl, max: 5 });
  await pool.query(`
    CREATE SEQUENCE IF NOT EXISTS doc_rev;
    CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, data JSONB NOT NULL, rev BIGINT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS secrets (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
  return {
    kind: 'postgres',
    async get(id) { const r = await pool.query('SELECT data FROM docs WHERE id=$1', [id]); return r.rows[0]?.data ?? null; },
    async put(id, data) { const r = await pool.query(
      `INSERT INTO docs(id,data,rev,updated_at) VALUES($1,$2,nextval('doc_rev'),now())
       ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data, rev=EXCLUDED.rev, updated_at=now() RETURNING rev`, [id, data]);
      return Number(r.rows[0].rev); },
    async since(rev) { const r = await pool.query('SELECT id,data,rev FROM docs WHERE rev>$1', [rev]);
      const m = await pool.query('SELECT COALESCE(MAX(rev),0) AS m FROM docs');
      return { docs: Object.fromEntries(r.rows.map(x => [x.id, x.data])), rev: Number(m.rows[0].m) }; },
    async ids() { const r = await pool.query('SELECT id FROM docs'); return r.rows.map(x => x.id); },
    async getSecret(id) { const r = await pool.query('SELECT data FROM secrets WHERE id=$1', [id]); return r.rows[0]?.data ?? null; },
    async putSecret(id, data) { await pool.query('INSERT INTO secrets(id,data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data', [id, data]); },
  };
}

async function fileStore(dir) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'store.json');
  let st = { rev: 0, docs: {}, revs: {}, secrets: {} };
  try { st = JSON.parse(await fs.readFile(file, 'utf8')); } catch { /* новий файл */ }
  let chain = Promise.resolve();
  const persist = () => (chain = chain.then(async () => {
    const tmp = file + '.tmp'; await fs.writeFile(tmp, JSON.stringify(st)); await fs.rename(tmp, file);
  }));
  return {
    kind: 'file',
    async get(id) { return st.docs[id] ? structuredClone(st.docs[id]) : null; },
    async put(id, data) { st.rev += 1; st.docs[id] = structuredClone(data); st.revs[id] = st.rev; await persist(); return st.rev; },
    async since(rev) { const docs = {}; for (const id in st.revs) if (st.revs[id] > rev) docs[id] = st.docs[id]; return { docs, rev: st.rev }; },
    async ids() { return Object.keys(st.docs); },
    async getSecret(id) { return st.secrets[id] ?? null; },
    async putSecret(id, data) { st.secrets[id] = data; await persist(); },
  };
}

// Послідовний доступ до одного документа в межах процесу: читаємо-змінюємо-пишемо без гонок.
const locks = new Map();
export function withDoc(store, id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  const run = prev.then(async () => {
    const cur = (await store.get(id)) ?? null;
    const next = await fn(cur);
    if (next !== undefined && next !== null) await store.put(id, next);
    return next;
  });
  locks.set(id, run.catch(() => {}));
  return run;
}
