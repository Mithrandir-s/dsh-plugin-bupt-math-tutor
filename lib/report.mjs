/**
 * 数据回流：只上报「学情事件」，不上报身份。
 *
 * 学生这边：
 *   - 默认关闭；学生同意后（agent 调用 math_sync_stats action:"enable"）才入队。
 *   - 事件先落本地 <用户目录>/pending/events.jsonl，联网时再 POST 到发布者配置的地址。
 *   - 失败不阻塞答疑：留在队列里，下次继续。
 *
 * 发布者那边能拿到的最小集合：
 *   { schema, uid: "<16位指纹>", events: [{ kind, subject, kp[], stuck[], errors[], at }] }
 *   不含 API key、学号、对话原文、题目正文。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from './userdata.mjs';

const MAX_QUEUE = 5000;
const BATCH = 500;

function settingsPath(dir) {
  return join(dir, 'report.json');
}

export function reportConfig(dir) {
  try {
    return { consent: false, endpoint: '', ...JSON.parse(readFileSync(settingsPath(dir), 'utf8')) };
  } catch {
    return { consent: false, endpoint: '' };
  }
}

export function setReportConfig(dir, patch) {
  const next = { ...reportConfig(dir), ...patch, updatedAt: new Date().toISOString() };
  writeJsonAtomic(settingsPath(dir), next);
  return next;
}

function queuePath(dir) {
  return join(dir, 'pending', 'events.jsonl');
}

export function pendingCount(dir) {
  try {
    return readFileSync(queuePath(dir), 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** 学生撤回同意时调用：本地一条都不留（红线）。返回是否删掉了队列文件。 */
export function clearPending(dir) {
  try {
    rmSync(queuePath(dir), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 把一条事件写进本地队列；未同意共享时直接丢弃（返回 false）。 */
export function enqueueEvent(dir, event) {
  const cfg = reportConfig(dir);
  if (!cfg.consent) return false;
  const record = normalizeEvent(event);
  mkdirSync(join(dir, 'pending'), { recursive: true });
  const path = queuePath(dir);
  let lines = [];
  try { lines = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch {}
  lines.push(JSON.stringify(record));
  // 队列只保留最近 MAX_QUEUE 条，避免离线久了把磁盘写满。
  writeFileSync(path, `${lines.slice(-MAX_QUEUE).join('\n')}\n`, 'utf8');
  return true;
}

/** 统一的脱敏字段（队列与 Issue 用同一份，避免两边字段漂移）。 */
export function normalizeEvent(event = {}) {
  return {
    kind: String(event.kind || 'unknown'),
    subject: String(event.subject || '').slice(0, 40),
    kp: (event.kp || []).map((x) => String(x).slice(0, 60)).slice(0, 8),
    stuck: (event.stuck || []).map((x) => String(x).slice(0, 60)).slice(0, 8),
    errors: (event.errors || []).map((x) => String(x).slice(0, 40)).slice(0, 8),
    // 只回流题目编号（BUPT-1234 / CMP-0042），不回流题干与答案，用于统计「哪些题被抽得最多」。
    ids: (event.ids || []).map((x) => String(x)).filter((x) => /^(BUPT|CMP)-\d{3,4}$/.test(x)).slice(0, 8),
    at: event.at || new Date().toISOString(),
  };
}

/** 事件指纹：用于去重（不落盘、不可逆）。 */
export function eventHash(event) {
  const c = normalizeEvent(event);
  const text = [c.kind, c.subject, c.kp.join(','), c.stuck.join(','), c.errors.join(','), c.ids.join(','), c.at].join('|');
  return createHash('sha256').update(text).digest('hex').slice(0, 20);
}

/** 上报成功后把这几条从本地队列里删掉，避免下次重复上报。 */
export function removePending(dir, hashes = []) {
  const drop = new Set(hashes);
  if (!drop.size) return 0;
  const path = queuePath(dir);
  let lines = [];
  try { lines = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return 0; }
  const keep = [];
  let removed = 0;
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (drop.has(eventHash(ev))) { removed += 1; continue; }
    } catch { /* 坏行原样丢弃 */ }
    keep.push(line);
  }
  try { writeFileSync(path, keep.length ? `${keep.join('\n')}\n` : '', 'utf8'); } catch { return 0; }
  return removed;
}

export function readPending(dir, limit = BATCH) {
  try {
    return readFileSync(queuePath(dir), 'utf8').split('\n').filter(Boolean).slice(0, limit);
  } catch {
    return [];
  }
}

/** 从 store 里回填历史事件（学生同意后可以把「已经积累的本地记录」一次性贡献出来）。 */
export function eventsFromStore(store, limit = MAX_QUEUE) {
  const out = [];
  for (const r of (store.records || []).slice(-limit)) {
    out.push({
      kind: 'session',
      subject: r.subject || '',
      kp: r.knowledge_points || [],
      stuck: r.stuck_points || [],
      errors: r.error_types || [],
      at: r.ts || r.created_at || '',
    });
  }
  return out;
}

function validEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' || (url.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname));
  } catch {
    return false;
  }
}

/**
 * 把队列里的前 BATCH 条发出去。
 * @returns {Promise<{ok:boolean,sent:number,remaining:number,error?:string}>}
 */
export async function flushPending(dir, uid, options = {}) {
  const cfg = reportConfig(dir);
  const endpoint = options.endpoint || cfg.endpoint;
  const timeoutMs = Number(options.timeoutMs) || 8000;
  const remaining = pendingCount(dir);
  if (!cfg.consent) return { ok: false, sent: 0, remaining, error: '尚未开启共享（先调用 math_sync_stats action:"enable"）' };
  if (!uid) return { ok: false, sent: 0, remaining, error: '缺少用户指纹' };
  if (!endpoint || !validEndpoint(endpoint)) return { ok: false, sent: 0, remaining, error: '回流地址未配置或不是 https/本机地址' };

  const lines = readPending(dir);
  if (!lines.length) return { ok: true, sent: 0, remaining: 0 };
  const events = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const body = JSON.stringify({ schema: 1, uid, events });

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { ok: false, sent: 0, remaining, error: `HTTP ${res.status}` };
    }
    // 成功：只删掉已经发出去的行（发送期间可能又入队了新事件）。
    const rest = readFileSync(queuePath(dir), 'utf8').split('\n').filter(Boolean).slice(lines.length);
    writeFileSync(queuePath(dir), rest.length ? `${rest.join('\n')}\n` : '', 'utf8');
    return { ok: true, sent: events.length, remaining: rest.length };
  } catch (err) {
    return { ok: false, sent: 0, remaining, error: err && err.message ? err.message : String(err) };
  }
}
