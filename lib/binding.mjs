/**
 * 学生账号：用户名（账户昵称）+ 自设密码。密码明文不落盘，只存校验值。
 *
 * binding.json = { uid, name, verifier, boundAt }
 * - uid      = sha256('math-tutor-key:' + 规范化用户名) 的前 16 位，决定用哪个档案目录
 *              （同一用户名在任何电脑上都映射到同一个 uid —— 这就是跨设备）
 * - verifier = sha256('math-tutor-pass:' + uid + ':' + 密码)，登录与云端同步时证明「我是这个账号」
 * - name     = 用户填的原始昵称，界面显示用
 *
 * 密码规则：8–20 位，可含字母、数字和常见标点；至少要同时出现字母与（数字或标点）。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint } from './identity.mjs';

export const BINDING_FILE = 'binding.json';
export const MODES = { regular: '常规大学教学', contest: '大学生数学竞赛' };
export const PASSWORD_RULE = '密码需 8–20 位，字母、数字、标点组合（至少含字母和数字/标点各一）';

export function normalizeMode(value) {
  return String(value || '').trim() === 'contest' ? 'contest' : 'regular';
}

export function bindingPath(root) {
  return join(root, BINDING_FILE);
}

export function normalizeUsername(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** 校验用户名：1–24 个字符，不能只有空白。 */
export function checkUsername(name) {
  const raw = String(name || '').trim();
  if (!raw) return '请填写用户名（账户昵称）';
  if (raw.length > 24) return '用户名最多 24 个字符';
  if (!/[A-Za-z0-9\u4e00-\u9fa5]/.test(raw)) return '用户名至少要有一个字母、数字或汉字';
  return '';
}

/** 校验密码：长度、字符集、复杂度。返回错误文案，空串表示通过。 */
export function checkPassword(password) {
  const pw = String(password == null ? '' : password);
  if (!pw) return '请填写密码';
  if (pw.length < 8 || pw.length > 20) return '密码长度需 8–20 位';
  if (!/^[A-Za-z0-9!@#$%^&*()\-_=+[\]{};:'",.<>/?\\|`~]+$/.test(pw)) {
    return '密码只能包含字母、数字和常见标点';
  }
  const hasLetter = /[A-Za-z]/.test(pw);
  const hasDigit = /[0-9]/.test(pw);
  const hasSymbol = /[^A-Za-z0-9]/.test(pw);
  if (!hasLetter || !(hasDigit || hasSymbol)) return PASSWORD_RULE;
  return '';
}

export function verifierOf(uid, password) {
  return createHash('sha256').update(`math-tutor-pass:${uid}:${password}`).digest('hex').slice(0, 32);
}

export function maskName(name) {
  const s = String(name || '');
  if (!s) return '未登录';
  return s.length <= 2 ? `${s[0]}*` : `${s[0]}**${s.slice(-1)}`;
}

export function readBinding(root) {
  try {
    const data = JSON.parse(readFileSync(bindingPath(root), 'utf8').replace(/^\uFEFF/, ''));
    if (!data || typeof data.uid !== 'string' || !/^[0-9a-f]{16}$/.test(data.uid)) return null;
    // 2.8.0 之前按 API key 绑定的旧记录没有 name，视为已失效，让用户重新设置账号。
    if (typeof data.name !== 'string' || !data.name) return null;
    return data;
  } catch {
    return null;
  }
}

export function writeBinding(root, data) {
  mkdirSync(root, { recursive: true });
  const target = bindingPath(root);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return data;
}

/**
 * 登录 / 注册：用户名决定 uid，密码决定 verifier。
 * 已存在同 uid 的本地绑定但密码对不上 → 报错（不覆盖，避免把别人的档案顶掉）。
 */
export function bindAccount(root, { username, password, mode } = {}) {
  const name = String(username || '').trim();
  const pw = String(password == null ? '' : password);
  const nameErr = checkUsername(name);
  if (nameErr) throw new Error(nameErr);
  const pwErr = checkPassword(pw);
  if (pwErr) throw new Error(pwErr);

  const uid = fingerprint(normalizeUsername(name));
  const verifier = verifierOf(uid, pw);
  const prev = readBinding(root);
  if (prev && prev.uid === uid && prev.verifier && prev.verifier !== verifier) {
    throw new Error('这个用户名在本机已登录过，但密码不对');
  }
  const data = {
    uid,
    name,
    verifier,
    mode: normalizeMode(mode),
    boundAt: (prev && prev.uid === uid && prev.boundAt) || new Date().toISOString(),
  };
  data.inheritedFrom = inheritLegacyStore(root, uid) || undefined;
  writeBinding(root, data);
  return data;
}

/** 2.7.x 的旧绑定（按 API key 派生 uid、没有 name）。升级后用它把旧档案接过来。 */
function readLegacyBinding(root) {
  try {
    const data = JSON.parse(readFileSync(bindingPath(root), 'utf8').replace(/^\uFEFF/, ''));
    if (data && typeof data.uid === 'string' && /^[0-9a-f]{16}$/.test(data.uid) && !data.name) return data;
  } catch {}
  return null;
}

function inheritLegacyStore(root, uid) {
  const legacy = readLegacyBinding(root);
  if (!legacy || legacy.uid === uid) return '';
  const from = join(root, 'users', legacy.uid, 'store.json');
  const to = join(root, 'users', uid, 'store.json');
  try {
    if (existsSync(from) && !existsSync(to)) {
      mkdirSync(join(root, 'users', uid), { recursive: true });
      copyFileSync(from, to);
      return legacy.uid;
    }
  } catch {}
  return '';
}

/** 切换学习路径：常规大学教学 / 大学生数学竞赛。 */
export function setMode(root, mode) {
  const prev = readBinding(root);
  if (!prev) throw new Error('还没有登录，先设置用户名和密码');
  const next = { ...prev, mode: normalizeMode(mode) };
  writeBinding(root, next);
  return next;
}

export function clearBinding(root) {
  try { rmSync(bindingPath(root), { force: true }); return true; } catch { return false; }
}
