/**
 * 用户身份解析：同一个 API key 就是同一个用户。
 *
 * 学生的 key 由他自己在 Harness 的模型设置里填。插件不去问学生要 key，
 * 而是从三个来源按顺序找「当前正在用的那一把」：
 *   1. 显式配置（identity / identityEnv）——给老师统一部署或自测用；
 *   2. profile 的 cordis.patch.yml 里各 provider 的 apiKey / apiKeyEnv 指向的值；
 *   3. 一组常见环境变量（BUPT_API_KEY、DEEPSEEK_API_KEY …）。
 * 找到后只保留 sha256 指纹做用户名，明文 key 不落盘、不进日志、不进模型上下文；
 * 一个都找不到时退化成设备级匿名身份，并在提示里明确告诉学生「身份未绑定」。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

const ENV_FALLBACKS = [
  'MATH_TUTOR_API_KEY', 'BUPT_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY', 'MOONSHOT_API_KEY', 'DASHSCOPE_API_KEY', 'ZHIPU_API_KEY',
  'SILICONFLOW_API_KEY', 'MODELSCOPE_API_KEY',
];

const KEY_LITERAL = /^\s*apiKey:\s*['"]?([^\s'"#,]+)/;
const KEY_ENV = /^\s*apiKeyEnv:\s*['"]?([A-Za-z0-9_]+)/;
const ROW_ID = /^-\s+id:\s*(\S+)/;

export function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/** 只暴露前 16 位十六进制的指纹：够区分用户，又不可能反推 key。 */
export function fingerprint(key) {
  return sha256(`math-tutor-key:${key}`).slice(0, 16);
}

/** 给用户看的用户名，不暴露 key。 */
export function displayName(uid) {
  return `U-${uid.slice(0, 6).toUpperCase()}`;
}

function profilePatchPaths() {
  const dirs = [process.env.MATH_TUTOR_PROFILE_DIR, process.env.DSH_PROFILE_DIR].filter(Boolean);
  const out = [];
  for (const dir of dirs) {
    for (const name of ['cordis.patch.yml', 'cordis.yml']) {
      const p = join(dir, name);
      if (existsSync(p)) out.push(p);
    }
  }
  return out;
}

/** 从 profile 的 yaml 里扒出 provider 配置的 key（只认 apiKey / apiKeyEnv 两种写法）。 */
export function readProfileKeys() {
  const found = [];
  for (const file of profilePatchPaths()) {
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const rows = [];
    let current = { id: '', lines: [] };
    for (const line of text.split(/\r?\n/)) {
      const m = ROW_ID.exec(line);
      if (m) {
        if (current.id || current.lines.length) rows.push(current);
        current = { id: m[1], lines: [] };
      } else {
        current.lines.push(line);
      }
    }
    rows.push(current);
    for (const row of rows) {
      if (!/^llm[-_]/i.test(row.id)) continue;
      for (const line of row.lines) {
        const env = KEY_ENV.exec(line);
        if (env) {
          const value = (process.env[env[1]] || '').trim();
          if (value) found.push({ key: value, source: `profile:${row.id}:env:${env[1]}`, provider: row.id });
          continue;
        }
        const lit = KEY_LITERAL.exec(line);
        if (lit && !/^\$\{/.test(lit[1]) && lit[1].length >= 8) {
          found.push({ key: lit[1], source: `profile:${row.id}:literal`, provider: row.id });
        }
      }
    }
  }
  return found;
}

function envKeys() {
  const out = [];
  for (const name of ENV_FALLBACKS) {
    const value = (process.env[name] || '').trim();
    if (value) out.push({ key: value, source: `env:${name}`, provider: '' });
  }
  return out;
}

function anonymousUid() {
  const seed = `${process.env.MATH_TUTOR_DEVICE || process.env.USERNAME || process.env.USER || 'student'}@${hostname()}`;
  const uid = sha256(`math-tutor-anon:${seed}`).slice(0, 16);
  return { uid, label: displayName(uid), source: 'anonymous', provider: '', bound: false };
}

/**
 * 解析当前用户。
 * @param {object} [options]
 * @param {string} [options.identity] 显式指定的身份（测试或统一部署用）。
 * @param {string} [options.identityEnv] 额外的优先环境变量名。
 * @returns {{uid:string,label:string,source:string,provider:string,bound:boolean}}
 */
export function resolveIdentity(options = {}) {
  const explicit = (options.identity || '').trim();
  if (explicit) {
    const uid = fingerprint(`identity:${explicit}`);
    return { uid, label: displayName(uid), source: 'config:identity', provider: '', bound: true };
  }
  const extraName = (options.identityEnv || '').trim();
  const candidates = [];
  if (extraName) {
    const value = (process.env[extraName] || '').trim();
    if (value) candidates.push({ key: value, source: `env:${extraName}`, provider: '' });
  }
  candidates.push(...envKeys(), ...readProfileKeys());
  const first = candidates[0];
  if (!first) return anonymousUid();
  const uid = fingerprint(first.key);
  return { uid, label: displayName(uid), source: first.source, provider: first.provider, bound: true, candidates: candidates.length };
}

/** 身份解析的缓存：profile 里的 key 可能被改，30 秒后重新读一次。 */
export function createIdentityResolver(options = {}) {
  let cached = null;
  let at = 0;
  return function identity(force = false) {
    const now = Date.now();
    if (!force && cached && now - at < 30_000) return cached;
    cached = resolveIdentity(options);
    at = now;
    return cached;
  };
}

/** 供自测/排障：判断 profile 文件最近是否改过（key 换了要立刻换身份）。 */
export function profileMtime() {
  let latest = 0;
  for (const file of profilePatchPaths()) {
    try { latest = Math.max(latest, statSync(file).mtimeMs); } catch {}
  }
  return latest;
}
