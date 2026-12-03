/**
 * 跨设备同步：同一个 API key 在 A 电脑问过的问题，在 B 电脑也能接上。
 *
 * 同步走发布者的 hub（同一个地址也收学情事件）：
 *   POST {base}/bind        {uid, verifier}         注册「我是这个 uid」的校验值（首次绑定）
 *   POST {base}/sync/push   {uid, verifier, store}  本机档案推到云端
 *   GET  {base}/sync/pull   ?uid=&verifier=         云端档案拉回本机
 *
 * 校验值 verifier = sha256('math-tutor-sync:uid:key')，中枢只存它，
 * 既拿不到明文 key，也没法冒充学生。冲突时按「记录多的赢」合并，不会丢数据。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function hubBase(endpoint) {
  let base = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  // 学生可能直接填了 /events 采集地址，这里自动换算成中枢根地址。
  base = base.replace(/\/(events|sync\/push|sync\/pull|bind)$/, '');
  return base;
}

export function storeSize(store) {
  if (!store) return 0;
  const n = (v) => (Array.isArray(v) ? v.length : 0);
  return n(store.records) + n(store.mistakes) + n(store.problems) + n(store.students);
}

function baseOf(dir) {
  const file = join(dir, 'store.json');
  if (!existsSync(file)) return null;
  try {
    return { file, store: JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) };
  } catch {
    return null;
  }
}

function writeAtomic(file, data) {
  const tmp = `${file}.sync-tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

async function request(url, init, timeoutMs = 6000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { ok: res.ok, status: res.status, json, text };
}

/** 首次绑定后向中枢登录/注册（幂等）：同用户名同密码 → login，否则 401。 */
export async function registerBinding({ endpoint, uid, verifier, name = '', timeoutMs = 5000 }) {
  const base = hubBase(endpoint);
  if (!base) return { ok: false, reason: 'no-endpoint' };
  try {
    const r = await request(`${base}/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uid, verifier, name }),
    }, timeoutMs);
    return { ok: r.ok && r.json?.ok !== false, status: r.status, error: r.json?.error || '' };
  } catch (err) {
    return { ok: false, reason: 'network', error: err?.message };
  }
}

/** 比较本地与云端，返回 {action, local, remote}；action = pull | push | none。 */
export async function compare({ endpoint, uid, verifier, dir, timeoutMs = 6000 }) {
  const base = hubBase(endpoint);
  if (!base) return { action: 'none', local: 0, remote: 0, reason: 'no-endpoint' };
  const localFile = baseOf(dir);
  const local = storeSize(localFile?.store);
  let remote = 0;
  try {
    const r = await request(`${base}/sync/pull?uid=${encodeURIComponent(uid)}&verifier=${encodeURIComponent(verifier)}`, {}, timeoutMs);
    if (r.status === 404) return { action: local > 0 ? 'push' : 'none', local, remote: 0 };
    if (!r.ok || !r.json?.store) return { action: 'none', local, remote: 0, reason: `http-${r.status}` };
    remote = storeSize(r.json.store);
    if (remote > local) return { action: 'pull', local, remote, store: r.json.store };
    if (local > remote) return { action: 'push', local, remote };
    return { action: 'none', local, remote };
  } catch (err) {
    return { action: 'none', local, remote, reason: 'network', error: err?.message };
  }
}

export async function pull({ endpoint, uid, verifier, dir, store }) {
  const file = join(dir, 'store.json');
  if (!store) return { ok: false };
  mkdirSync(dir, { recursive: true });
  if (existsSync(file)) {
    try { renameSync(file, `${file}.remote-backup-${Date.now()}`); } catch { /* 备份失败也继续写 */ }
  }
  writeAtomic(file, store);
  return { ok: true, size: storeSize(store) };
}

export async function push({ endpoint, uid, verifier, dir, timeoutMs = 6000 }) {
  const base = hubBase(endpoint);
  if (!base) return { ok: false, reason: 'no-endpoint' };
  const localFile = baseOf(dir);
  if (!localFile) return { ok: false, reason: 'no-local-store' };
  try {
    const r = await request(`${base}/sync/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uid, verifier, store: localFile.store }),
    }, timeoutMs);
    return { ok: r.ok && r.json?.ok !== false, status: r.status, size: storeSize(localFile.store) };
  } catch (err) {
    return { ok: false, reason: 'network', error: err?.message };
  }
}

/** 一次性对账：远端多就拉，本机多就推。 */
export async function syncOnce({ endpoint, uid, verifier, dir }) {
  if (!endpoint || !uid || !verifier) return { action: 'none', reason: 'not-configured' };
  const cmp = await compare({ endpoint, uid, verifier, dir });
  if (cmp.action === 'pull') {
    const r = await pull({ endpoint, uid, verifier, dir, store: cmp.store });
    return { action: 'pull', ok: r.ok, local: cmp.local, remote: cmp.remote };
  }
  if (cmp.action === 'push') {
    const r = await push({ endpoint, uid, verifier, dir });
    return { action: 'push', ok: r.ok, local: cmp.local, remote: cmp.remote };
  }
  return { action: 'none', local: cmp.local, remote: cmp.remote, reason: cmp.reason };
}
