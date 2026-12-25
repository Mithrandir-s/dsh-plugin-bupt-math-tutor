// 教材知识库检索：data/knowledge.json 由 _tools/build-knowledge.mjs 从
// 02_试题库与知识库\03_知识库 的 6 本教材/辅导书生成（只读、随包发布）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(HERE, "..", "data", "knowledge.json");
const EXTRA = path.join(HERE, "..", "data", "knowledge-extra.json");

let cache = null;

/** 中文取 2 字 n-gram，ascii 取词，另保留「1-1」「4.2」这类题号/节号 */
function tokens(text) {
  const out = [];
  const seen = new Set();
  const lower = text.toLowerCase();
  const add = (w) => { if (w && !seen.has(w)) { seen.add(w); out.push(w); } };
  for (const w of lower.match(/[a-z][a-z0-9_]{1,}/g) || []) add(w);
  for (const w of lower.match(/\d+(?:[-–—.]\d+)+/g) || []) add(w);
  const han = text.match(/[\u4e00-\u9fff]/g) || [];
  for (let i = 0; i + 1 < han.length; i++) add(han[i] + han[i + 1]);
  return out.slice(0, 48);
}
const EXERCISE_RE = /习题|练习|总习题|复习题|课后|题号|第\s*\d+\s*题/;
const FRONT_RE = /前言|目录|版权|序言|内容简介|图书在版编目|作者简介|封面/;

function countOf(hay, needle, cap = 3) {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0 && n < cap) { n++; i = hay.indexOf(needle, i + needle.length); }
  return n;
}

function load() {
  if (cache) return cache;
  const read = (f) => {
    try { return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null; } catch { return null; }
  };
  const base = read(FILE);
  const extra = read(EXTRA);
  const books = [...(base?.books || []), ...(extra?.books || [])];
  cache = {
    schema: 1,
    books,
    built_at: [base?.built_at, extra?.built_at].filter(Boolean).sort().pop() || "",
    base_books: base?.books?.length || 0,
    extra_books: extra?.books?.length || 0,
  };
  return cache;
}

export function knowledgeStats() {
  const db = load();
  const chunks = db.books.reduce((s, b) => s + b.chunks.length, 0);
  return { books: db.books.length, chunks, built_at: db.built_at || "", extra_books: db.extra_books || 0 };
}

export function listBooks() {
  return load().books.map((b) => ({ book: b.book, chunks: b.chunks.length }));
}

/**
 * 检索教材片段。返回按相关度排序的结果（含书名、章节、片段）。
 * @param {{q?:string, book?:string, limit?:number}} args
 */
export function searchKnowledge(args = {}) {
  const q = String(args.q || "").trim();
  const limit = Math.max(1, Math.min(8, Number(args.limit) || 3));
  const bookFilter = String(args.book || "").trim().toLowerCase();
  if (!q) return { error: "请给出要检索的关键词或考点（q）" };
  const toks = tokens(q);
  if (!toks.length) return { error: "关键词太短，请用具体术语（如「一致收敛」「特征向量」）" };

  const hits = [];
  for (const b of load().books) {
    if (bookFilter && !b.book.toLowerCase().includes(bookFilter)) continue;
    for (const c of b.chunks) {
      let score = 0;
      let firstAt = -1;
      const needsCompact = toks.some((t) => /\d/.test(t));
      const cText = needsCompact ? c.text.replace(/\s+/g, "") : "";
      const cSec = needsCompact ? (c.section || "").replace(/\s+/g, "") : "";
      for (const t of toks) {
        let n = countOf(c.text, t);
        let h = countOf(c.section || "", t, 1);
        if ((!n || !h) && /\d/.test(t)) {
          if (!n) n = countOf(cText, t);
          if (!h) h = countOf(cSec, t, 1);
        }
        if (!n && !h) continue;
        if (n) {
          score += n;
          if (firstAt < 0) firstAt = c.text.indexOf(t);
        }
        if (h) score += 3;
      }
      if (FRONT_RE.test(c.section || '')) score *= 0.12;
      else if (EXERCISE_RE.test(q) && EXERCISE_RE.test(c.section || '')) score *= 3;
      else if (EXERCISE_RE.test(q)) score *= 0.5;
      if (score > 0) hits.push({ book: b.book, section: c.section, text: c.text, score, firstAt });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, limit);
  return {
    query: q,
    matched: hits.length,
    results: top.map((h) => {
      const at = h.firstAt < 0 ? 0 : h.firstAt;
      const start = Math.max(0, at - 160);
      const snippet = (start > 0 ? "…" : "") + h.text.slice(start, start + 420).trim();
      return { book: h.book, section: h.section, snippet, score: h.score };
    }),
  };
}
