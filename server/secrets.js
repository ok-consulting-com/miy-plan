// Токени банків зберігаються в базі зашифрованими (AES-256-GCM). Ключ — змінна ENCRYPTION_KEY.
import crypto from 'node:crypto';

function key() {
  const k = process.env.ENCRYPTION_KEY;
  if (!k || k.length < 16) throw new Error('ENCRYPTION_KEY не задано або закороткий (потрібно щонайменше 16 символів)');
  return crypto.createHash('sha256').update(k).digest();
}
export function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
export function decrypt(s) {
  if (!s) return {};
  const [iv, tag, enc] = s.split('.').map(x => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(enc), d.final()]).toString('utf8'));
}

const FIELDS = ['mono', 'pbid', 'pbtok', 'ibt', 'ibq'];
export async function loadSecrets(store) { return decrypt(await store.getSecret('banks')); }
export async function saveSecrets(store, patch) {
  const cur = await loadSecrets(store);
  for (const f of FIELDS) {
    if (!(f in patch)) continue;
    const v = patch[f];
    if (v === null || v === '') delete cur[f];
    else if (typeof v === 'string') cur[f] = v.trim();
  }
  await store.putSecret('banks', encrypt(cur));
  return cur;
}
// Клієнту віддаємо лише факт наявності та останні 4 символи — самі токени ніколи не повертаються.
export function maskSecrets(s) {
  return Object.fromEntries(FIELDS.map(f => [f, s[f] ? '•••' + String(s[f]).slice(-4) : null]));
}
