/**
 * 版本检查：从插件市场索引读出「最新版本」，和本地版本比一比。
 *
 * 只做三件事：
 *   1. 拉一次 market/index.json（HTTPS，8 秒超时）；
 *   2. 按包名找到 versions[]，取语义化版本最大的那个；
 *   3. 把结果缓存到 <数据目录>/version-check.json，供面板显示「上次检查于 …」。
 *
 * 网络失败不抛给面板，而是返回 { ok:false, error }，面板显示为「检查失败」。
 */

export const REPO_URL = 'https://github.com/Mithrandir-s/dsh-plugin-bupt-math-tutor';
/**
 * 索引地址：GitHub Pages 为主，jsDelivr 兜底。
 *
 * 为什么主用 Pages：jsDelivr 对 `@main` 这类分支别名缓存很顽固，
 * 实测 purge 之后仍可能返回几个小时前的旧索引，面板就会误报「已是最新」，
 * 一键更新按钮因此永不出现。Pages 是静态托管，缓存只有一两分钟。
 */
export const PAGES_INDEX_URL =
  'https://mithrandir-s.github.io/dsh-plugin-bupt-math-tutor/market/index.json';
export const JSDELIVR_INDEX_URL =
  'https://cdn.jsdelivr.net/gh/Mithrandir-s/dsh-plugin-bupt-math-tutor@main/market/index.json';
export const DEFAULT_INDEX_URL = PAGES_INDEX_URL;
/** 依次尝试的索引地址（去重后按顺序）。 */
export const INDEX_URLS = [PAGES_INDEX_URL, JSDELIVR_INDEX_URL];
export const LICENSE = 'MIT';

/** 解析 "2.6.3" / "2.6.3-rc.1" 这类版本号为可比较的数字段。 */
export function parseVersion(text) {
  const s = String(text || '').trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** a>b 返回 1，a<b 返回 -1，相等 0。无法解析时按 0 处理。 */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x && !y) return 0;
  if (!x) return -1;
  if (!y) return 1;
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] > y[k] ? 1 : -1;
  }
  if (!x.pre.length && !y.pre.length) return 0;
  if (!x.pre.length) return 1;
  if (!y.pre.length) return -1;
  const n = Math.min(x.pre.length, y.pre.length);
  for (let i = 0; i < n; i += 1) {
    const p = x.pre[i];
    const q = y.pre[i];
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) > Number(q) ? 1 : -1;
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p > q ? 1 : -1;
    }
  }
  return x.pre.length === y.pre.length ? 0 : x.pre.length > y.pre.length ? 1 : -1;
}

/** 从索引 JSON 里挑出本插件最新的一版。 */
export function pickLatest(manifest, name) {
  const list = Array.isArray(manifest?.plugins) ? manifest.plugins : [];
  const plugin = list.find((p) => p && p.name === name);
  if (!plugin) return null;
  const versions = Array.isArray(plugin.versions) ? plugin.versions.filter((v) => v && v.version) : [];
  if (!versions.length) return null;
  versions.sort((a, b) => compareVersions(a.version, b.version));
  const top = versions[versions.length - 1];
  const history = versions
    .slice()
    .reverse()
    .slice(0, 12)
    .map((v) => ({
      version: String(v.version),
      publishedAt: Number(v.publishTimestamp) || null,
    }));
  return {
    latest: String(top.version),
    publishedAt: Number(top.publishTimestamp) || null,
    source: top.source || null,
    title: plugin.title || '',
    description: plugin.description || '',
    history,
  };
}

/**
 * 真正去网上查一次。
 *
 * `indexUrl` 给定时只查那一个；否则按 INDEX_URLS 依次尝试——Pages 挂了或
 * 被墙时自动退到 jsDelivr。每个地址都带 `?t=<时间戳>` 破缓存，避免
 * CDN 把上一版的索引当成「最新」。
 *
 * @param {{indexUrl?:string, name?:string, timeoutMs?:number, fetchImpl?:Function}} opts
 */
export async function fetchLatest(opts = {}) {
  const name = String(opts.name || 'dsh-plugin-bupt-math-tutor');
  const timeoutMs = Number(opts.timeoutMs) || 8000;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: '当前运行环境没有 fetch' };

  const candidates = opts.indexUrl
    ? [String(opts.indexUrl)]
    : [...new Set(INDEX_URLS.filter(Boolean).map(String))];

  const errors = [];
  for (const url of candidates) {
    const result = await fetchOne(url, name, timeoutMs, fetchImpl);
    if (result.ok) return result;
    errors.push(`${hostOf(url)}: ${result.error}`);
  }
  return { ok: false, error: errors.join('；') || '索引不可用', indexUrl: candidates[0] || '' };
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

async function fetchOne(indexUrl, name, timeoutMs, fetchImpl) {
  const bust = `${indexUrl.includes('?') ? '&' : '?'}t=${Date.now()}`;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(bust, {
      signal: ctrl ? ctrl.signal : undefined,
      headers: { accept: 'application/json', 'cache-control': 'no-cache', pragma: 'no-cache' },
    });
    if (!res.ok) return { ok: false, error: `索引返回 HTTP ${res.status}`, indexUrl };
    const manifest = await res.json();
    const picked = pickLatest(manifest, name);
    if (!picked) return { ok: false, error: '索引里没有找到本插件', indexUrl };
    return { ok: true, indexUrl, ...picked };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? `检查超时（${timeoutMs}ms）` : String((err && err.message) || err);
    return { ok: false, error: msg, indexUrl };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 更新链路会碰到的外部地址（排障用）。 */
export const PROBE_TARGETS = [
  { name: 'GitHub Pages（索引）', url: PAGES_INDEX_URL, kind: 'index' },
  { name: 'jsDelivr（索引）', url: JSDELIVR_INDEX_URL, kind: 'index' },
  { name: 'GitHub 仓库页', url: REPO_URL, kind: 'page' },
  { name: 'GitHub API', url: 'https://api.github.com/repos/Mithrandir-s/dsh-plugin-bupt-math-tutor', kind: 'api' },
  { name: 'GitHub raw（package.json）', url: 'https://raw.githubusercontent.com/Mithrandir-s/dsh-plugin-bupt-math-tutor/main/package.json', kind: 'raw' },
];

/**
 * 逐个探测更新链路的外部地址，返回每个源的可达性与耗时。
 * 面板用它告诉学生/老师「到底卡在哪一跳」。
 *
 * @param {{timeoutMs?:number, fetchImpl?:Function}} opts
 */
export async function probeSources(opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 6000;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const out = [];
  for (const target of PROBE_TARGETS) {
    const started = Date.now();
    if (typeof fetchImpl !== 'function') {
      out.push({ ...target, ok: false, ms: 0, error: '当前环境没有 fetch' });
      continue;
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(target.url, {
        signal: ctrl ? ctrl.signal : undefined,
        headers: { accept: '*/*', 'cache-control': 'no-cache' },
      });
      let latest = null;
      if (target.kind === 'index' && res.ok) {
        try {
          const picked = pickLatest(await res.json(), 'dsh-plugin-bupt-math-tutor');
          if (picked) latest = picked.latest;
        } catch { /* ignore */ }
      }
      out.push({ ...target, ok: !!res.ok, ms: Date.now() - started, status: res.status, latest, error: res.ok ? '' : 'HTTP ' + res.status });
    } catch (err) {
      const msg = err && err.name === 'AbortError' ? '超时（' + timeoutMs + 'ms）' : String((err && err.message) || err);
      out.push({ ...target, ok: false, ms: Date.now() - started, error: msg });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return out;
}