/**
 * 更新日志.md 是「更新说明」的唯一来源：
 * - GitHub Releases 由 .github/workflows/release.yml 从它抽取
 * - 插件面板的「更新日志」ToC 也直接读它（见 lib/dashboard.mjs）
 * 两边因此永远一致。
 */

import { readFileSync } from 'node:fs';

/**
 * @typedef {{ title: string, items: string[] }} Section
 * @typedef {{ version: string, date: string, sections: Section[] }} Entry
 */

/**
 * @param {string} markdown
 * @returns {Entry[]}  最新版本在前
 */
export function parseChangelog(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  /** @type {Entry[]} */
  const out = [];
  /** @type {Entry|null} */
  let cur = null;
  /** @type {Section|null} */
  let sec = null;

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const ver = /^##\s+\[([0-9]+\.[0-9]+\.[0-9]+[^\]]*)\]\s*(?:-\s*(.+))?$/.exec(line);
    if (ver) {
      cur = { version: ver[1].trim(), date: (ver[2] || '').trim(), sections: [] };
      sec = null;
      out.push(cur);
      continue;
    }
    if (/^##\s+\[\s*unreleased\s*\]/i.test(line)) {
      cur = null;
      sec = null;
      continue;
    }
    if (!cur) continue;
    const head = /^###\s+(.+)$/.exec(line);
    if (head) {
      sec = { title: head[1].trim(), items: [] };
      cur.sections.push(sec);
      continue;
    }
    const item = /^\s*[-*]\s+(.+)$/.exec(line);
    if (item) {
      if (!sec) {
        sec = { title: '更新', items: [] };
        cur.sections.push(sec);
      }
      sec.items.push(item[1].trim());
      continue;
    }
    // 续行：接在上一条 bullet 后面
    if (sec && sec.items.length && /^\s{2,}\S/.test(raw)) {
      sec.items[sec.items.length - 1] += ' ' + line.trim();
    }
  }
  return out.filter((e) => e.sections.some((s) => s.items.length));
}

/**
 * @param {string} file  更新日志.md 绝对路径
 * @returns {Entry[]}
 */
export function loadChangelog(file) {
  try {
    return parseChangelog(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

/** 纯文本摘要（用于一句提示 / 日志） */
export function summarize(entry, max = 3) {
  if (!entry) return '';
  const items = entry.sections.flatMap((s) => s.items).slice(0, max);
  return items.length ? `${entry.version}：${items.join('；')}` : entry.version;
}
