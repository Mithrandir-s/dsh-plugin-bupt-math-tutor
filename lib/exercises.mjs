// 教材/讲义/复习资料独立习题库（data/exercises.json）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let cache = null;
function load() {
  if (cache) return cache;
  const file = path.join(HERE, "..", "data", "exercises.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const books = (raw.books || []).map((b) => ({ book: b.book, group: b.group, items: (b.items || []) }));
    cache = { count: raw.count || 0, kinds: raw.kinds || {}, books };
  } catch {
    cache = { count: 0, kinds: {}, books: [] };
  }
  return cache;
}
export function exercisesStats() {
  const lib = load();
  return {
    count: lib.count,
    kinds: lib.kinds,
    books_with_items: lib.books.filter((b) => b.items.length > 0).length,
    books: lib.books.map((b) => ({ book: b.book, count: b.items.length })),
  };
}
function toks(q) {
  return String(q || "").toLowerCase().split(/[\s,，;；、]+/).filter((s) => s.length > 0);
}
export function searchExercises({ q = "", book = "", kind = "", no = "", limit = 8 } = {}) {
  const lib = load();
  const lim = Math.max(1, Math.min(30, Number(limit) || 8));
  const T = toks(q);
  const nb = String(book || "").toLowerCase().trim();
  const nk = String(kind || "").toLowerCase().trim();
  const nn = String(no || "").toLowerCase().trim();
  const out = [];
  for (const b of lib.books) {
    if (nb && !b.book.toLowerCase().includes(nb)) continue;
    for (const it of b.items) {
      if (nk && String(it.kind).toLowerCase() !== nk) continue;
      if (nn && !String(it.no || "").toLowerCase().includes(nn)) continue;
      const hay = (it.stem + "\n" + it.section + "\n" + b.book).toLowerCase();
      let ok = true;
      let score = 0;
      for (const t of T) {
        if (!hay.includes(t)) { ok = false; break; }
        score += t.indexOf(" ") >= 0 ? 0 : 1;
      }
      if (!ok) continue;
      // 题号/书名命中加权
      if (nn && String(it.no || "").toLowerCase() === nn) score += 4;
      out.push({ book: b.book, no: it.no, kind: it.kind, section: it.section, stem: it.stem, solution: it.solution, score });
    }
  }
  out.sort((a, b) => b.score - a.score || a.stem.length - b.stem.length);
  return { total: out.length, returned: Math.min(out.length, lim), items: out.slice(0, lim) };
}
