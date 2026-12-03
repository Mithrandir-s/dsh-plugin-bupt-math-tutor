/**
 * 学生绑定自己的 API key：只存指纹和校验值，明文 key 不落盘。
 *
 * binding.json = {
 *   uid, label, verifier, masked, boundAt
 * }
 * - uid      = sha256('math-tutor-key:' + key) 的前 16 位，决定使用哪个档案目录
 * - verifier = sha256('math-tutor-sync:' + uid + ':' + key)，跨设备同步时用来向中枢证明「我是这个 uid」
 * - masked   = 只保留首 4 位末 4 位，界面上给人看
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint, displayName } from './identity.mjs';

export const BINDING_FILE = 'binding.json';

export function bindingPath(root) {
  return join(root, BINDING_FILE);
}

export function verifierOf(uid, key) {
  return createHash('sha256').update(`math-tutor-sync:${uid}:${key}`).digest('hex').slice(0, 32);
}

export function maskKey(key) {
  const s = String(key || '');
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

export function readBinding(root) {
  try {
    const data = JSON.parse(readFileSync(bindingPath(root), 'utf8').replace(/^\uFEFF/, ''));
    if (!data || typeof data.uid !== 'string' || !/^[0-9a-f]{16}$/.test(data.uid)) return null;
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

/** 绑定：接受任意长度的 key，返回可持久化的绑定信息（不含明文）。 */
export function bindKey(root, apiKey) {
  const key = String(apiKey || '').trim();
  if (key.length < 16) throw new Error('API key 太短，看起来不是有效的 key');
  const uid = fingerprint(key);
  const data = {
    uid,
    label: displayName(uid),
    verifier: verifierOf(uid, key),
    masked: maskKey(key),
    boundAt: new Date().toISOString(),
  };
  writeBinding(root, data);
  return data;
}

export function clearBinding(root) {
  try { writeBinding(root, null); return true; } catch { return false; }
}
