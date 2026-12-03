/**
 * 学伴学情（发布者汇总的那份 insights.json）只读适配层。
 *
 * 插件默认不含这份数据；发布者把 hub.mjs 汇总出来的
 * `用户\_汇总\insights.json` 路径配到 `peerStats` 里（或环境变量
 * MATH_TUTOR_PEER_STATS），插件就能在答疑时提醒「同学们常在哪儿卡住」。
 * 读不到就当没有，绝不影响正常答疑。
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

let cache = { file: '', mtime: 0, data: null };

export function peerStatsPath(config = {}, dataRoot = '') {
  const p = config.peerStats || process.env.MATH_TUTOR_PEER_STATS || '';
  if (p) return p;
  return dataRoot ? join(dataRoot, 'peer-insights.json') : '';
}

export function loadPeerInsights(path) {
  if (!path) return null;
  try {
    const mtime = statSync(path).mtimeMs;
    if (cache.file === path && cache.mtime === mtime) return cache.data;
    const data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    cache = { file: path, mtime, data };
    return data;
  } catch {
    return null;
  }
}

export function topStuck(insights, n = 5) {
  return (insights?.topStuck || []).slice(0, n);
}

export function topErrors(insights, n = 4) {
  return (insights?.topErrors || []).slice(0, n);
}

/** 针对某个知识点，找同学们踩过的坑；找不到就给全局前三。 */
export function remindersFor(insights, kp, limit = 3) {
  if (!insights) return [];
  const all = insights.topStuck || [];
  const hit = kp ? all.filter((x) => String(x.k).includes(kp) || String(kp).includes(String(x.k))) : [];
  return (hit.length ? hit : all).slice(0, limit);
}

/** 一句话摘要，供面板与系统提示复用。 */
export function peerHeadline(insights) {
  if (!insights || !insights.events) return '';
  const top = remindersFor(insights, '', 3).map((x) => `${x.k}(${x.n})`).join('、');
  return `${insights.users} 位同学、${insights.events} 条学情事件；最常卡住：${top || '暂无'}`;
}
