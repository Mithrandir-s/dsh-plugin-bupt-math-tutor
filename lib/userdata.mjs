/**
 * 用户数据的落盘规则。
 *
 * 核心约束（用户明确要求）：
 *   - 一个 API key 一个用户：数据按 uid 分目录，互不可见；
 *   - 升级插件不能丢数据：数据根目录放在 ~/.dsh/math-tutor，不在 npm 包里。
 *     npm 升级只会替换包目录，这个目录原地不动；
 *   - 任何一次写库前留快照，写坏了能退回去。
 */
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, renameSync,
  readdirSync, statSync, unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_BACKUPS = 20;
const BACKUP_INTERVAL_MS = 5 * 60 * 1000;

/** 数据根目录：config.dataRoot > MATH_TUTOR_DATA_ROOT > ~/.dsh/math-tutor */
export function dataRoot(config = {}) {
  const explicit = String(config.dataRoot || '').trim();
  if (explicit) return explicit;
  const env = String(process.env.MATH_TUTOR_DATA_ROOT || '').trim();
  if (env) return env;
  return join(homedir(), '.dsh', 'math-tutor');
}

export function userDir(root, uid) {
  return join(root, 'users', uid);
}

function readJson(path) {
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

/** 原子写：先写 .tmp 再 rename，断电/并发都不会留下半个 JSON。 */
export function writeJsonAtomic(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 1), 'utf8');
  renameSync(tmp, path);
}

/**
 * 准备某个用户的数据目录，并把旧版本遗留的单库迁进来。
 * 迁移只复制、不移动、不删除：原文件保持原样，另存一份 .migrated-<时间> 作证据。
 */
export function ensureUser(root, uid, legacyFiles = []) {
  const dir = userDir(root, uid);
  mkdirSync(join(dir, 'backups'), { recursive: true });
  const store = join(dir, 'store.json');

  if (!existsSync(store)) {
    for (const legacy of legacyFiles) {
      if (!legacy || !existsSync(legacy)) continue;
      try {
        copyFileSync(legacy, store);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        copyFileSync(legacy, `${legacy}.migrated-${stamp}`);
        writeFileSync(join(dir, 'MIGRATED.txt'),
          `从旧版本记忆库迁移：\n${legacy}\n迁移时间：${new Date().toISOString()}\n原文件已原样保留，并另存 *.migrated-* 备份。\n`, 'utf8');
        break;
      } catch {
        // 单个候选失败不影响启动，继续试下一个
      }
    }
  }

  const meta = join(dir, 'identity.json');
  if (!existsSync(meta)) {
    writeFileSync(meta, JSON.stringify({
      uid, createdAt: new Date().toISOString(), note: '用户名由 API key 的 sha256 指纹决定，明文 key 不落盘',
    }, null, 1), 'utf8');
  }
  return dir;
}

/** 写库前的快照，按时间节流，最多保留 20 份。 */
export function snapshotStore(dir) {
  const store = join(dir, 'store.json');
  if (!existsSync(store)) return null;
  const backups = join(dir, 'backups');
  mkdirSync(backups, { recursive: true });
  let latest = 0;
  try {
    const files = readdirSync(backups).filter((f) => f.startsWith('store-')).sort();
    if (files.length) latest = statSync(join(backups, files[files.length - 1])).mtimeMs;
  } catch {}
  if (Date.now() - latest < BACKUP_INTERVAL_MS) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = join(backups, `store-${stamp}.json`);
  try { copyFileSync(store, target); } catch { return null; }
  try {
    const files = readdirSync(backups).filter((f) => f.startsWith('store-')).sort();
    for (const old of files.slice(0, Math.max(0, files.length - MAX_BACKUPS))) {
      try { unlinkSync(join(backups, old)); } catch {}
    }
  } catch {}
  return target;
}

/** 读 store.json；损坏时按快照→空库的顺序退让，绝不抛错打断答疑。 */
export function readStore(dir) {
  const store = join(dir, 'store.json');
  const empty = () => ({ version: 1, students: {}, records: [], problems: [], mastery: {}, mistakes: [], seq: {} });
  try {
    if (!existsSync(store)) return empty();
    return { ...empty(), ...readJson(store) };
  } catch {
    const backups = join(dir, 'backups');
    try {
      const files = readdirSync(backups).filter((f) => f.startsWith('store-')).sort().reverse();
      for (const f of files) {
        try { return { ...empty(), ...readJson(join(backups, f)) }; } catch {}
      }
    } catch {}
    return empty();
  }
}

export function storeStats(dir) {
  const db = readStore(dir);
  return {
    students: Object.keys(db.students || {}).length,
    records: (db.records || []).length,
    problems: (db.problems || []).length,
    mistakes: (db.mistakes || []).length,
    lastAt: (db.records || []).reduce((max, r) => ((r.ts || r.created_at || '') > max ? (r.ts || r.created_at) : max), ''),
  };
}

/** 最近几次答疑的摘要，供对话开头自动接续上下文。 */
export function recentDigest(dir, limit = 3) {
  const db = readStore(dir);
  const records = (db.records || []).slice(-limit).reverse();
  return records.map((r) => ({
    at: r.ts || r.created_at || '',
    topic: r.topic || '',
    question: r.question || '',
    knowledge: (r.knowledge_points || []).slice(0, 3),
    stuck: (r.stuck_points || []).slice(0, 3),
    errors: (r.error_types || []).slice(0, 2),
  }));
}

/* ---------------------------------------------------------- 跨用户共性错因 */

function sharedPath(root) {
  return join(root, 'shared', 'mistakes.jsonl');
}

function normal(text) {
  return String(text || '').replace(/\s+/g, '').toLowerCase();
}

/** 只记「错法」本身：不带学号、不带对话 id，别人只能学到教训，查不出是谁。 */
export function appendSharedMistake(root, entry = {}) {
  const path = sharedPath(root);
  const keys = ['knowledge_point', 'error_type', 'symptom', 'wrong_reason', 'fix'];
  const record = { at: new Date().toISOString() };
  for (const k of keys) record[k] = String(entry[k] || '').slice(0, 500);
  if (!record.symptom && !record.wrong_reason) return false;
  record.hash = createHash('sha256')
    .update(normal(record.knowledge_point + record.error_type + record.symptom + record.wrong_reason))
    .digest('hex').slice(0, 16);
  mkdirSync(join(root, 'shared'), { recursive: true });
  let exists = false;
  try {
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    exists = lines.some((line) => { try { return JSON.parse(line).hash === record.hash; } catch { return false; } });
  } catch {}
  if (exists) return false;
  try { writeFileSync(path, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'a' }); } catch { return false; }
  return true;
}

/** 个人前缀/后缀：学生在面板里自己写的「每次回答前/后必须做到的事」。 */
export function readPrefs(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'prefs.json'), 'utf8'));
    return { prefix: String(raw.prefix || ''), suffix: String(raw.suffix || '') };
  } catch {
    return { prefix: '', suffix: '' };
  }
}

/** 检索共性错因：空查询返回最近的若干条，否则按知识点/错型/现象做包含匹配。 */
export function readSharedMistakes(root, { knowledge_point = '', error_type = '', limit = 5 } = {}) {
  const path = sharedPath(root);
  let lines = [];
  try { lines = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const kp = normal(knowledge_point);
  const et = normal(error_type);
  const all = [];
  for (const line of lines) {
    try { all.push(JSON.parse(line)); } catch {}
  }
  const hit = all.filter((m) => (!kp || normal(m.knowledge_point).includes(kp))
    && (!et || normal(m.error_type).includes(et)));
  return (kp || et ? hit : all).slice(-limit).reverse();
}
