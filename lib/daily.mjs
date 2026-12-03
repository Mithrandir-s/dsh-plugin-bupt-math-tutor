/**
 * 每日三题：同一天、同一个人，抽到的题固定（由 uid + 日期做种子），
 * 这样学生上午在对话里做、晚上在面板里做，看到的是同一组题。
 */

import { readFileSync, statSync } from 'node:fs';

/** 本地日期（服务器在哪个时区就按哪个时区算，学生一般在自己电脑上跑）。 */
export function todayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 题干去掉答案/解析，避免做题时被剧透。 */
export function stripAnswer(stem) {
  const s = String(stem || '');
  const i = s.search(/【(答案|解析|详解|分析)】/);
  return (i < 0 ? s : s.slice(0, i)).trim();
}

/** 题库里的「可做题」：有题干、不是答案-only 记录。 */
export function usableQuestion(q) {
  const stem = String((q && q.stem) || '').trim();
  return !!q && q.kind !== 'answer' && !/^【(解析|答案|详解|分析)】/.test(stem) && stripAnswer(stem).length >= 12;
}

/** 32 位 FNV-1a，用来把 uid+日期 变成稳定种子。 */
export function seedOf(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 线性同余发生器：同一个种子给出同一串伪随机数。 */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * 抽题：先按薄弱考点（weak，越靠前越弱）取，再补其它考点，保证 n 道不重复。
 * @param {{all: any[], weak?: string[], uid: string, date: string, n?: number}} opts
 */
export function dailyQuestions(opts) {
  const n = Math.max(1, Math.min(10, opts.n || 3));
  const all = Array.isArray(opts.all) ? opts.all : [];
  if (!all.length) return [];
  const weak = (opts.weak || []).filter(Boolean);
  const rand = rng(seedOf(`${opts.uid}|${opts.date}`));

  const buckets = new Map();
  for (const q of all) {
    const key = String(q.point || '综合');
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(q);
  }
  const order = [...buckets.keys()].sort((a, b) => {
    const ia = weak.indexOf(a);
    const ib = weak.indexOf(b);
    const ra = ia < 0 ? 999 : ia;
    const rb = ib < 0 ? 999 : ib;
    return ra - rb || a.localeCompare(b);
  });

  const out = [];
  const seen = new Set();
  let guard = 0;
  while (out.length < n && guard < order.length * 40) {
    guard += 1;
    const key = order[Math.floor(rand() * order.length)];
    const bucket = buckets.get(key) || [];
    if (!bucket.length) continue;
    const q = bucket[Math.floor(rand() * bucket.length)];
    if (!q || seen.has(q.id)) continue;
    seen.add(q.id);
    out.push(q);
  }
  // 兜底：随机不够就顺序补齐（题库很小或薄弱点重叠时）
  if (out.length < n) {
    for (const q of all) {
      if (out.length >= n) break;
      if (!seen.has(q.id)) { seen.add(q.id); out.push(q); }
    }
  }
  return out;
}

/** 今天已完成的每日三题数量（practice.jsonl 里 mode=daily 的记录）。 */
export function countDailyDone(dir, date) {
  try {
    const text = readFileSync(`${dir}/practice.jsonl`, 'utf8');
    let n = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        const sameDay = ev.day ? ev.day === date : String(ev.at || '').startsWith(date);
        if ((ev.mode || 'quiz') === 'daily' && sameDay) n += 1;
      } catch {
        /* 坏行跳过 */
      }
    }
    return n;
  } catch {
    return 0;
  }
}

let bankCache = null;
let bankMtime = 0;

/** 题库只读；按文件修改时间缓存，换题库不用重启。 */
export function loadBank(file) {
  try {
    const mt = statSync(file).mtimeMs;
    if (bankCache && mt === bankMtime) return bankCache;
    bankCache = JSON.parse(readFileSync(file, 'utf8'));
    bankMtime = mt;
    return bankCache;
  } catch {
    return [];
  }
}

export function resetBankCache() {
  bankCache = null;
  bankMtime = 0;
}
