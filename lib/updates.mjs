/**
 * 版本检查：云端索引里最新的插件版本 vs 本机安装版本。
 * 用途：对话开场一句话提示「有新版本」，不依赖面板是否打开。
 * 失败静默（离线/被墙都不影响答疑）。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
export const PAGES_INDEX = 'https://mithrandir-s.github.io/dsh-plugin-bupt-math-tutor/market/index.json';
export const JSDELIVR_INDEX = 'https://cdn.jsdelivr.net/gh/Mithrandir-s/dsh-plugin-bupt-math-tutor@main/market/index.json';
const FRESH_MS = 12 * 60 * 60 * 1000;   // 12 小时内不重复联网
const NOTICE_FILE = 'update-notice.json';

export function currentVersion() {
  try { return JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).version || ''; } catch { return ''; }
}

export function cmpVersion(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

export async function fetchLatest({ timeoutMs = 6000, fetchImpl = globalThis.fetch } = {}) {
  const urls = [PAGES_INDEX, JSDELIVR_INDEX];
  let lastErr = '';
  for (const url of urls) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetchImpl(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) { lastErr = `${url} HTTP ${res.status}`; continue; }
      const data = await res.json();
      const latest = data?.plugins?.[0]?.versions?.[0]?.version || '';
      if (latest) return { ok: true, latest, url };
      lastErr = `${url} 索引里没有版本号`;
    } catch (e) {
      lastErr = `${url} ${e?.message || e}`;
    }
  }
  return { ok: false, latest: '', error: lastErr };
}

export function noticePath(root) { return join(root, NOTICE_FILE); }

export function readNotice(root) {
  try { return JSON.parse(readFileSync(noticePath(root), 'utf8')); } catch { return null; }
}

export function writeNotice(root, notice) {
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(noticePath(root), JSON.stringify(notice, null, 2));
  } catch { /* 忽略：只影响提示，不影响答疑 */ }
}

/** 联网查一次；12 小时内不重复查。返回 {hasUpdate, latest, current, checkedAt, ok, error?} */
export async function checkUpdate(root, { timeoutMs = 6000, fetchImpl, force = false } = {}) {
  const current = currentVersion();
  const prev = readNotice(root);
  if (!force && prev && prev.checkedAt && Date.now() - Date.parse(prev.checkedAt) < FRESH_MS) return prev;
  const r = await fetchLatest({ timeoutMs, fetchImpl });
  const notice = {
    ok: !!r.ok,
    current,
    latest: r.latest || '',
    hasUpdate: r.ok && !!r.latest && cmpVersion(r.latest, current) > 0,
    checkedAt: new Date().toISOString(),
    error: r.error || '',
  };
  writeNotice(root, notice);
  return notice;
}

/** 给系统提示拼接的一句话；没有新版返回空串。 */
export function noticeLine(notice) {
  if (!notice || !notice.hasUpdate) return '';
  return `【更新提示】云端已有新版本 v${notice.latest}（本机 v${notice.current}）。如果学生提起更新或卡在旧行为上，`
    + '可以一句话告诉他：「插件 → 发现 → 北邮数学答疑 → 查看更新」即可升级，不用改索引源。不要反复提。';
}
