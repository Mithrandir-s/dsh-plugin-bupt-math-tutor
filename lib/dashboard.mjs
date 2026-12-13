/**
 * 北邮数学答疑 · 学习仪表盘（Web UI 层）
 *
 * 设计思路与 billion-context 同构：宿主插件向 DSH 的 web 服务注册 HTTP 路由，
 * 服务端直接吐一个静态仪表盘页面；客户端插件只负责把这张页面嵌进对话视图。
 * 这样不需要前端构建链、离线可用，也不会因为宿主版本升级而坏掉。
 *
 * 路由：
 *   /__bupt-math/origin          当前服务地址（客户端探测用）
 *   /__bupt-math/                仪表盘页面（HTML）
 *   /__bupt-math/api/summary     当前用户的档案概览
 *   /__bupt-math/api/quiz        按考点抽题（不含答案）
 *   /__bupt-math/api/answer      取某题的答案与解析
 *   /__bupt-math/api/practice    POST 记录一次练习结果
 *   /__bupt-math/api/mistakes    错题本 + 匿名共性错因
 *   /__bupt-math/api/share       GET/POST 学情共享开关
 *   /__bupt-math/api/updates     更新日志（ToC：更新了什么、题库加了什么）
 */
import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStore, storeStats, readSharedMistakes } from './userdata.mjs';
import { reportConfig, setReportConfig, pendingCount } from './report.mjs';
import { DEFAULT_INDEX_URL, REPO_URL, LICENSE, fetchLatest, compareVersions, probeSources } from './version.mjs';
import { loadChangelog } from './changelog.mjs';
import { todayKey, stripAnswer, dailyQuestions, countDailyDone } from './daily.mjs';
import { readConsent, setConsent, consentHistory, CONSENT_TEXT } from './consent.mjs';
import { setMode } from './binding.mjs';
import { readGithubConfig, saveGithubConfig, uploadPending, verifyRepo, autoUpload, DEFAULT_REPO, aliasOf } from './github.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PREFIX = '/__bupt-math';

/** 只把「用户名」级信息交给前端；verifier 是登录凭据，绝不下发。 */
function maskBinding(b) {
  if (!b || typeof b !== 'object') return null;
  return {
    uid: String(b.uid || ''),
    name: String(b.name || ''),
    label: String(b.label || b.name || ''),
    mode: String(b.mode || 'regular'),
    boundAt: String(b.boundAt || ''),
  };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

/** 题库只读、只解析一次；几 MB 的 JSON 在启动后第一次请求时加载。 */
function createBankIndex() {
  let cache;
  return () => {
    if (!cache) {
      const list = readJson(join(ROOT, 'data', 'bank.json'), []);
      const byPoint = new Map();
      for (const q of list) {
        const key = String(q.point || '综合');
        if (!byPoint.has(key)) byPoint.set(key, []);
        byPoint.get(key).push(q);
      }
      cache = {
        all: list,
        total: list.length,
        byPoint,
        subjects: [...new Set(list.map((q) => q.subject).filter(Boolean))],
      };
    }
    return cache;
  };
}

/** 题目展示时切掉答案部分，避免面板一打开就剧透。 */
function stemOnly(stem) {
  return String(stem || '').split('\n【答案】')[0].split('\n【解析】')[0].trim();
}

function answerOnly(stem) {
  const text = String(stem || '');
  const idx = text.indexOf('【答案】');
  const half = text.indexOf('【解析】');
  const start = idx >= 0 ? idx : half;
  if (start < 0) return '';
  return text.slice(start).replace(/^【答案】\s*/m, '答案：').slice(0, 2400);
}

/** 掌握度取所有学生档案的加权平均：同一知识点多人学过时按证据条数加权。 */
function masteryView(db) {
  const acc = new Map();
  for (const rows of Object.values(db.mastery || {})) {
    for (const [kp, row] of Object.entries(rows || {})) {
      const w = Math.max(1, Number(row.evidence) || 1);
      const cur = acc.get(kp) || { kp, sum: 0, w: 0, stuck: 0 };
      cur.sum += (Number(row.level) || 0) * w;
      cur.w += w;
      cur.stuck += Number(row.stuck_count) || 0;
      acc.set(kp, cur);
    }
  }
  const all = [...acc.values()].map((x) => ({
    kp: x.kp,
    level: Math.round((x.sum / x.w) * 100) / 100,
    stuck: x.stuck,
    evidence: x.w,
  }));
  all.sort((a, b) => a.level - b.level);
  return { weak: all.slice(0, 6), strong: all.slice(-3).reverse(), all };
}

function mistakeTop(db, shared, limit = 6) {
  const count = new Map();
  for (const m of db.mistakes || []) {
    const kp = String(m.knowledge_point || '未标注');
    count.set(kp, (count.get(kp) || 0) + 1);
  }
  const mine = [...count.entries()].map(([kp, n]) => ({ kp, n })).sort((a, b) => b.n - a.n).slice(0, limit);
  const peer = new Map();
  for (const m of shared) {
    const kp = String(m.knowledge_point || '未标注');
    peer.set(kp, (peer.get(kp) || 0) + 1);
  }
  const peers = [...peer.entries()].map(([kp, n]) => ({ kp, n })).sort((a, b) => b.n - a.n).slice(0, limit);
  return { mine, peers, sharedTotal: shared.length };
}

function timeline(db) {
  const days = new Map();
  for (const r of db.records || []) {
    const d = String(r.ts || r.created_at || '').slice(0, 10);
    if (!d) continue;
    days.set(d, (days.get(d) || 0) + 1);
  }
  const out = [];
  const now = new Date();
  for (let i = 13; i >= 0; i -= 1) {
    const date = new Date(now.getTime() - i * 86400000);
    const key = date.toISOString().slice(0, 10);
    out.push({ date: key, count: days.get(key) || 0 });
  }
  return out;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

function sendJson(res, data, status = 200) {
  send(res, status, JSON.stringify(data));
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * @param {object} options
 * @param {() => ({uid:string,label:string,bound:boolean,source:string})} options.identity
 * @param {(uid:string) => {dir:string, mem:any}} options.memoryFor
 * @param {() => string} options.dataRoot
 * @param {string} options.version
 * @param {(uid:string) => string} options.root 当前部署的数据根（共性错因库位置）
 */
export function createDashboard(options) {
  const { identity, memoryFor, dataRoot, version } = options;
  const pkgRoot = String(options.pkgRoot || ROOT);
  const indexUrl = String(options.indexUrl || DEFAULT_INDEX_URL);
  // 只有显式配置了下一个地址时才单点查询；默认走 version.mjs 的多地址回退。
  const explicitIndex = options.indexUrl ? String(options.indexUrl) : '';
  const repoUrl = String(options.repoUrl || REPO_URL);
  const pkgName = String(options.name || 'dsh-plugin-bupt-math-tutor');
  const versionFile = () => join(dataRoot(), 'version-check.json');
  const bankIndex = createBankIndex();
  let html;

  function page() {
    if (!html) html = readFileSync(join(ROOT, 'web', 'dashboard.html'), 'utf8');
    return html;
  }

  /**
   * 更新日志：直接读包内 更新日志.md（GitHub Release 也由它生成），
   * 保证「ToC 上写的」与「GitHub 上发的」一字不差。
   */
  function updates() {
    const entries = loadChangelog(join(pkgRoot, '更新日志.md'));
    return {
      source: '更新日志.md',
      items: entries.map((e) => ({ version: e.version, date: e.date, sections: e.sections })),
    };
  }

  /** 版本状态：本地版本 + 上次检查结果（缓存文件），面板顶部那张卡的数据源。 */
  function versionState() {
    const cached = readJson(versionFile(), null) || {};
    const latest = String(cached.latest || '');
    const upToDate = latest ? compareVersions(latest, version) <= 0 : null;
    return {
      current: version,
      latest,
      upToDate,
      checkedAt: cached.at || '',
      ok: cached.ok !== false,
      error: cached.error || '',
      publishedAt: cached.publishedAt || null,
      history: Array.isArray(cached.history) ? cached.history : [],
      source: { repo: repoUrl, indexUrl, license: LICENSE },
    };
  }

  /** 训练结果写进用户目录的 practice.jsonl；掌握度走记忆库同一套行，避免两套账。 */
  /** 今日三题：同一天同一个人固定，做完写进 practice.jsonl（mode=daily）。 */
  function daily(dir, who) {
    const db = readStore(dir);
    const mastery = masteryView(db);
    const weak = (mastery.weak || []).map((w) => w.kp).filter(Boolean);
    const bank = bankIndex();
    const usable = (q) => q && q.kind !== 'answer'
      && !/^【(解析|答案|详解|分析)】/.test(String(q.stem || '').trim())
      && String(q.stem || '').trim().length >= 12;
    const all = (bank.all || []).filter(usable);
    const date = todayKey();
    const picked = dailyQuestions({ all, weak, uid: who, date, n: 3 });
    return {
      date,
      weak: weak.slice(0, 3),
      done: countDailyDone(dir, date),
      total: picked.length,
      questions: picked.map((q) => ({
        id: q.id,
        subject: q.subject,
        point: q.point,
        years: q.years,
        set: q.set,
        stem: stripAnswer(q.stem).slice(0, 1200),
      })),
    };
  }

  function recordPractice(dir, mem, entry) {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'practice.jsonl'), `${JSON.stringify({ ...entry, day: todayKey(), at: new Date().toISOString() })}\n`);
    } catch {}
    const db = mem.db || {};
    let studentId = Object.keys(db.students || {})[0];
    try {
      if (!studentId) {
        const created = mem.HANDLERS.new_student({ nickname: '面板练习', subject: entry.subject || '' });
        studentId = (String(created).match(/S-\d+/) || [])[0];
      }
      if (studentId && entry.kp) {
        const rows = (db.mastery || {})[studentId] || {};
        const level = Number(rows[entry.kp]?.level ?? 0.4);
        const next = entry.correct ? Math.min(0.95, level + 0.12) : Math.max(0.1, level - 0.08);
        mem.HANDLERS.update_mastery({
          student_id: studentId,
          knowledge_point: entry.kp,
          level: Math.round(next * 100) / 100,
          stuck_delta: entry.correct ? 0 : 1,
          note: entry.correct ? '面板训练：答对' : '面板训练：答错',
        });
      }
    } catch {}
  }

  // ---- 示意图文件：math_visualize 会把 PNG 存进 <用户目录>/visuals，面板里直接看图 ----
  const FIGURE_RE = /^[A-Za-z0-9._-]+\.(png|jpe?g|webp|svg)$/;
  function figuresDir(dir) { return join(dir, 'visuals'); }
  function listFigures(dir, limit = 12) {
    try {
      return readdirSync(figuresDir(dir))
        .filter((n) => FIGURE_RE.test(n))
        .map((n) => {
          const st = statSync(join(figuresDir(dir), n));
          let title = '';
          try {
            const metaFile = join(figuresDir(dir), n.replace(/\.[A-Za-z0-9]+$/, '') + '.json');
            if (existsSync(metaFile)) title = String(JSON.parse(readFileSync(metaFile, 'utf8')).title || '').slice(0, 60);
          } catch { /* 没有标题文件就不带标题 */ }
          return { name: n, title, bytes: st.size, at: st.mtime.toISOString() };
        })
        .sort((a, b) => (a.at < b.at ? 1 : -1))
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  function summary(who, dir, mem) {
    const db = readStore(dir);
    const stats = storeStats(dir);
    const mastery = masteryView(db);
    const shared = readSharedMistakes(options.root(), { limit: 400 });
    const bank = bankIndex();
    const cfg = reportConfig(dir);
    const records = (db.records || []).slice(-8).reverse().map((r) => ({
      ts: String(r.ts || r.created_at || '').slice(0, 16).replace('T', ' '),
      topic: r.topic || r.question || '（未记主题）',
      subject: r.subject || '',
      kp: (r.knowledge_points || []).slice(0, 3),
      stuck: (r.stuck_points || []).slice(0, 2),
    }));
    const avg = mastery.all.length
      ? Math.round((mastery.all.reduce((s, x) => s + x.level, 0) / mastery.all.length) * 100)
      : 0;
    const peerData = typeof options.peer === 'function' ? options.peer() : null;
    const peer = peerData && peerData.events
      ? {
          users: peerData.users,
          events: peerData.events,
          days: peerData.days || 0,
          generatedAt: peerData.generated_at || '',
          topStuck: (peerData.topStuck || []).slice(0, 8),
          topErrors: (peerData.topErrors || []).slice(0, 5),
        }
      : null;
    return {
      version,
      user: { label: who.label, bound: !!who.bound, source: who.source },
      binding: typeof options.binding === 'function' ? maskBinding(options.binding()) : null,
      sync: typeof options.syncEndpoint === 'string' ? options.syncEndpoint : '',
      dir,
      bank: { total: bank.total, subjects: bank.subjects.length },
      stats,
      mastery: { avg, weak: mastery.weak, strong: mastery.strong, count: mastery.all.length },
      mistakes: mistakeTop(db, shared),
      recent: records,
      timeline: timeline(db),
      share: { consent: !!cfg.consent, endpoint: cfg.endpoint || '', pending: pendingCount(dir) },
      consent: (() => { const c = readConsent(dir); return { ...c, canUpload: c.state === 'granted', text: CONSENT_TEXT[c.state] }; })(),
      github: (() => { const g = readGithubConfig(dir); return { repo: g.repo || DEFAULT_REPO, configured: !!g.token, lastUploadAt: g.lastUploadAt, lastIssueUrl: g.lastIssueUrl, alias: aliasOf(who.uid) }; })(),
      updates: updates().items.slice(0, 6),
      versionInfo: versionState(),
      sharedTotal: shared.length,
      peer,
      figures: listFigures(dir, 6),
    };
  }

  function quiz(args, dir, who) {
    const db = readStore(dir);
    const mastery = masteryView(db);
    const kp = String(args.get('kp') || '').trim() || mastery.weak[0]?.kp || '';
    const n = Math.max(1, Math.min(5, Number(args.get('n')) || 3));
    const bank = bankIndex();
    let pool = bank.byPoint.get(kp) || [];
    if (!pool.length) {
      pool = [];
      for (const [point, list] of bank.byPoint) if (point.includes(kp) || kp.includes(point)) pool.push(...list);
    }
    if (!pool.length) {
      for (const list of bank.byPoint.values()) pool.push(...list);
    }
    // 只抽「有题干」的题：答案-only 的旧记录（stem 以【解析】开头）抽出来也没法做
    const usable = (q) => q && q.kind !== 'answer' && !/^【(解析|答案|详解|分析)】/.test(String(q.stem || '').trim()) && String(q.stem || '').trim().length >= 12;
    const filtered = pool.filter(usable);
    if (filtered.length) pool = filtered;
    else pool = pool.filter((q) => q && String(q.stem || '').trim().length >= 12);
    if (!pool.length) return { kp, questions: [] };    const questions = [];
    const seen = new Set();
    for (let i = 0; i < 200 && questions.length < n; i += 1) {
      const q = pool[Math.floor(Math.random() * pool.length)];
      if (!q || seen.has(q.id)) continue;
      seen.add(q.id);
      questions.push({
        id: q.id,
        subject: q.subject,
        point: q.point,
        years: q.years,
        set: q.set,
        stem: stemOnly(q.stem).slice(0, 1400),
        hasAnswer: /【答案】|【解析】/.test(String(q.stem || '')),
      });
    }
    // 只回报「哪几道题被抽到」（编号，不含题干），发布端据此统计选题热度。
    try {
      if (typeof options.onQuiz === "function") {
        options.onQuiz({ uid: who && who.uid, kp, ids: questions.map((q) => q.id), subject: questions[0] && questions[0].subject });
      }
    } catch { /* 统计失败不影响出题 */ }
    return { kp, questions };
  }

  function answer(args) {
    const id = String(args.get('id') || '');
    const bank = readJson(join(ROOT, 'data', 'bank.json'), []);
    const q = bank.find((x) => x.id === id);
    if (!q) return { ok: false, error: '题目不存在' };
    return { ok: true, id, answer: answerOnly(q.stem) || '（这道题题库里没有收录答案，可以让我现场讲）' };
  }

  function mistakes(who, dir) {
    const db = readStore(dir);
    const shared = readSharedMistakes(options.root(), { limit: 400 });
    return {
      mine: (db.mistakes || []).slice(-20).reverse().map((m) => ({
        kp: m.knowledge_point || '', type: m.error_type || '', symptom: m.symptom || '',
        fix: m.fix || '', at: String(m.ts || '').slice(0, 10),
      })),
      peers: mistakeTop(db, shared, 10),
    };
  }

  /**
   * 学习足迹：把「问过哪些知识点、各几次、最近一次、错了多少」按考点聚合。
   * 数据全部来自本机（或已同步回来的）store.json，不额外上报。
   */
  function history(who, dir) {
    const db = readStore(dir);
    const recs = db.records || [];
    const mistakes = db.mistakes || [];
    const rowMap = new Map();
    const touch = (kp, field, at) => {
      const key = String(kp || '').trim();
      if (!key) return;
      const row = rowMap.get(key) || { kp: key, asks: 0, mistakes: 0, last: '' };
      row[field] += 1;
      if (at && at > row.last) row.last = at;
      rowMap.set(key, row);
    };
    const days = {};
    for (const r of recs) {
      const at = String(r.ts || r.created_at || '');
      const day = at.slice(0, 10);
      if (day) days[day] = (days[day] || 0) + 1;
      const kps = (r.knowledge_points && r.knowledge_points.length ? r.knowledge_points : (r.stuck_points || [])).slice(0, 4);
      if (!kps.length) touch('综合', 'asks', day);
      for (const kp of kps) touch(kp, 'asks', day);
    }
    for (const m of mistakes) touch(m.knowledge_point, 'mistakes', String(m.ts || '').slice(0, 10));
    const points = [...rowMap.values()]
      .map((row) => ({ ...row, score: row.asks + row.mistakes * 1.5 }))
      .sort((a, b) => b.score - a.score);
    const recent = recs.slice(-15).reverse().map((r) => ({
      at: String(r.ts || r.created_at || '').slice(0, 16).replace('T', ' '),
      subject: r.subject || '',
      topic: r.topic || r.question || '（未记主题）',
      kp: (r.knowledge_points || []).slice(0, 3),
    }));
    const dayList = Object.keys(days).sort().slice(-30).map((d) => [d, days[d]]);
    return {
      totals: {
        asks: recs.length,
        points: rowMap.size,
        mistakes: mistakes.length,
        days: Object.keys(days).length,
      },
      points: points.slice(0, 40),
      recent,
      days: dayList,
    };
  }

  function snapshotHtml(snap) {
    const s = snap.summary || {};
    const h = snap.history || {};
    const t = h.totals || {};
    const rows = (h.points || []).slice(0, 40).map((p) => `<tr><td>${esc(p.kp || p.name || p.point || '')}</td><td>${p.asks || 0}</td><td>${p.mistakes || 0}</td><td>${esc(String(p.last || '').slice(0, 10))}</td></tr>`).join('');
    const recent = (h.recent || []).slice(0, 20).map((r) => `<li>${esc(String(r.at || '').slice(0, 16))} · ${esc(r.subject || '')} · ${esc(r.topic || '')}${(r.kp || []).length ? '（' + esc((r.kp || []).join('、')) + '）' : ''}</li>`).join('');
    const data = JSON.stringify(snap).replace(/</g, '\\u003c');
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>学习档案快照</title>
<style>
body{margin:0;background:#0b1220;color:#e2e8f0;font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
main{max-width:860px;margin:0 auto;padding:28px 20px 48px}
h1{font-size:20px;margin:0 0 4px}p.sub{color:#94a3b8;margin:0 0 20px;font-size:12.5px}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:22px}
.card{background:#111a2c;border:1px solid #1f2a44;border-radius:12px;padding:12px}
.card b{display:block;font-size:22px}.card span{color:#94a3b8;font-size:11.5px}
h2{font-size:14px;margin:22px 0 8px;color:#cbd5e1}
table{width:100%;border-collapse:collapse;font-size:12.5px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #1f2a44}
th{color:#94a3b8;font-weight:500}ul{margin:0;padding-left:18px;color:#cbd5e1;font-size:12.5px}
.foot{margin-top:28px;color:#64748b;font-size:11.5px}
</style>
<main>
<h1>学习档案快照</h1>
<p class="sub">${esc(s.user?.name || s.user?.label || '')} ｜ 导出于 ${esc(String(snap.created || '').slice(0, 19).replace('T', ' '))} ｜ 离线文件，可用任何浏览器打开</p>
<div class="grid">
<div class="card"><b>${t.asks ?? s.sessions ?? 0}</b><span>答疑次数</span></div>
<div class="card"><b>${t.points || 0}</b><span>问过的考点</span></div>
<div class="card"><b>${Math.round(((s.stats?.mastery_auto && s.stats.mastery_auto.overall) || 0) * 100)}%</b><span>平均掌握度（自动估算）</span></div>
<div class="card"><b>${t.mistakes || s.stats?.mistakes || 0}</b><span>错题</span></div>
</div>
<h2>问过的考点（按频次）</h2>
<table><thead><tr><th>考点</th><th>问过</th><th>错题</th><th>最近一次</th></tr></thead><tbody>${rows || '<tr><td colspan="4" style="color:#64748b">还没有记录</td></tr>'}</tbody></table>
<h2>最近答疑</h2>
<ul>${recent || '<li style="color:#64748b">还没有记录</li>'}</ul>
<p class="foot">由「北邮数学答疑」插件导出。快照里只有你的学习记录，不含密码、对话原文与题目正文。</p>
<script type="application/json" id="snapshot-data">${data}</script>
</main></html>`;
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path === `${PREFIX}/origin`) {
      const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || '127.0.0.1'}`;
      return sendJson(res, { origin, version });
    }
    if (path === PREFIX || path === `${PREFIX}/`) return send(res, 200, page(), 'text/html; charset=utf-8');

    // 登录：用户名决定档案（uid），密码只做校验；两者都不落明文。
    if (path === `${PREFIX}/api/bind` && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      if (typeof options.onBind !== 'function') return sendJson(res, { ok: false, error: '未启用登录' }, 400);
      try {
        const r = await options.onBind({ username: String(body.username || ''), password: String(body.password || '') });
        return sendJson(res, r, r.ok ? 200 : 400);
      } catch (err) {
        return sendJson(res, { ok: false, error: String(err && err.message) }, 400);
      }
    }

    // 当前用户：优先用「已登录的昵称档案」。
    // 宿主层（host.js）只传了原始 identity 解析器，它不认识 binding.json；
    // 若这里仍用 identity()，面板会去读匿名 uid 的空目录，表现为「问过题但统计全 0」。
    const who = (() => {
      try {
        const b = typeof options.binding === 'function' ? options.binding() : null;
        if (b && b.uid) return { uid: String(b.uid), label: String(b.name || '已登录'), bound: true, source: 'binding' };
      } catch {
        /* 读不到 binding 就退回匿名身份 */
      }
      return identity();
    })();
    const { dir, mem } = memoryFor(who.uid);

    try {
      if (path === `${PREFIX}/api/summary`) return sendJson(res, summary(who, dir, mem));
      if (path === `${PREFIX}/api/updates`) return sendJson(res, updates());
      if (path === `${PREFIX}/api/version`) return sendJson(res, versionState());
      if (path === `${PREFIX}/api/netcheck`) {
        const sources = await probeSources({ timeoutMs: 6000 });
        return sendJson(res, { at: new Date().toISOString(), sources });
      }
      if (path === `${PREFIX}/api/version/check` && req.method === 'POST') {
        const r = await fetchLatest({ indexUrl: explicitIndex, name: pkgName });
        const state = {
          at: new Date().toISOString(),
          ok: !!r.ok,
          latest: r.latest || '',
          publishedAt: r.publishedAt || null,
          history: Array.isArray(r.history) ? r.history : [],
          error: r.error || '',
        };
        try {
          mkdirSync(dataRoot(), { recursive: true });
          writeFileSync(versionFile(), JSON.stringify(state));
        } catch {}
        return sendJson(res, {
          ...versionState(),
          ...state,
          history: Array.isArray(r.history) && r.history.length ? r.history : versionState().history,
          upToDate: r.latest ? compareVersions(r.latest, version) <= 0 : null,
        });
      }
      if (path === `${PREFIX}/api/daily`) return sendJson(res, daily(dir, who));
      if (path === `${PREFIX}/api/quiz`) return sendJson(res, quiz(url.searchParams, dir, who));
      if (path === `${PREFIX}/api/answer`) return sendJson(res, answer(url.searchParams));
      if (path === `${PREFIX}/api/mistakes`) return sendJson(res, mistakes(who, dir));
      if (path === `${PREFIX}/api/history`) return sendJson(res, history(who, dir));
      if (path === `${PREFIX}/api/figures`) return sendJson(res, { ok: true, figures: listFigures(dir) });
      if (path === `${PREFIX}/api/figure`) {
        const name = String(url.searchParams.get('name') || '');
        if (!FIGURE_RE.test(name)) return send(res, 400, 'bad figure name', 'text/plain; charset=utf-8');
        try {
          const buf = readFileSync(join(figuresDir(dir), name));
          const lower = name.toLowerCase();
          const mime = lower.endsWith('.png') ? 'image/png'
            : lower.endsWith('.svg') ? 'image/svg+xml'
              : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
          res.writeHead(200, {
            'content-type': mime,
            'content-length': String(buf.length),
            'cache-control': 'private, max-age=3600',
          });
          res.end(buf);
          return undefined;
        } catch {
          return send(res, 404, 'figure not found', 'text/plain; charset=utf-8');
        }
      }
      // 导出「学习档案快照」：写成一个独立 HTML 文件。桌面端没有可用的 http 地址，
      // 但文件可以用任何浏览器离线打开，不依赖登录态。
      if (path === `${PREFIX}/api/snapshot` && req.method === 'POST') {
        try {
          const snap = { summary: summary(who, dir, mem), history: history(who, dir), created: new Date().toISOString() };
          const html = snapshotHtml(snap);
          const file = join(dir, `学习档案快照-${todayKey()}.html`);
          mkdirSync(dir, { recursive: true });
          writeFileSync(file, html, 'utf8');
          return sendJson(res, { ok: true, path: file, bytes: Buffer.byteLength(html, 'utf8') });
        } catch (err) {
          return sendJson(res, { ok: false, error: `导出失败：${err?.message || err}` }, 500);
        }
      }
      // 个人前缀/后缀：学生自己定的「每次回答前/后必须做到的事」，存在自己的档案目录里。
      if (path === `${PREFIX}/api/prefs`) {
        const file = join(dir, 'prefs.json');
        if (req.method === 'POST') {
          const body = (await readBody(req)) || {};
          const prefs = {
            prefix: String(body.prefix || '').slice(0, 2000),
            suffix: String(body.suffix || '').slice(0, 2000),
            updated: new Date().toISOString(),
          };
          try {
            mkdirSync(dir, { recursive: true });
            writeFileSync(file, JSON.stringify(prefs, null, 2), 'utf8');
          } catch (err) {
            return sendJson(res, { ok: false, error: `保存失败：${err?.message || err}` }, 500);
          }
          return sendJson(res, { ok: true, prefs: { prefix: prefs.prefix, suffix: prefs.suffix } });
        }
        let prefs = { prefix: '', suffix: '' };
        try {
          const raw = JSON.parse(readFileSync(file, 'utf8'));
          prefs = { prefix: String(raw.prefix || ''), suffix: String(raw.suffix || '') };
        } catch {}
        return sendJson(res, { ok: true, prefs });
      }
      // 脱敏共享授权：默认 unasked；这是「红线」入口，任何上传前必须先经过它。
      if (path === `${PREFIX}/api/consent`) {
        if (req.method === 'POST') {
          const body = (await readBody(req)) || {};
          const record = setConsent(dir, String(body.state || ''));
          return sendJson(res, { ok: true, consent: { ...record, canUpload: record.state === 'granted', text: CONSENT_TEXT[record.state] }, consentHistory: consentHistory(dir) });
        }
        const c = readConsent(dir);
        return sendJson(res, { ok: true, consent: { ...c, text: CONSENT_TEXT[c.state] }, consentHistory: consentHistory(dir) });
      }
      // 学习路径：随时在面板里切换（常规大学教学 / 大学生数学竞赛）。
      if (path === `${PREFIX}/api/mode`) {
        if (req.method === 'POST') {
          const body = (await readBody(req)) || {};
          try {
            const b = setMode(dataRoot(), String(body.mode || ''));
            return sendJson(res, { ok: true, mode: b.mode });
          } catch (err) {
            return sendJson(res, { ok: false, error: String((err && err.message) || err) }, 400);
          }
        }
        const b = typeof options.binding === 'function' ? options.binding() : null;
        return sendJson(res, { ok: true, mode: (b && b.mode) || 'regular' });
      }
      // GitHub 中转站：令牌只存在本机档案里，接口只回「配没配」，绝不回令牌。
      if (path === `${PREFIX}/api/github`) {
        if (req.method === 'POST') {
          const body = (await readBody(req)) || {};
          const patch = {};
          if (typeof body.repo === 'string') patch.repo = body.repo;
          if (typeof body.login === 'string') patch.login = body.login;
          if (typeof body.auto === 'boolean') patch.auto = body.auto;
          if (typeof body.token === 'string' && body.token.trim()) patch.token = body.token.trim();
          saveGithubConfig(dir, patch);
          // 学生填了令牌并同意共享时，保存后立刻自动传一次，不用再点按钮。
          if (patch.token && body.auto !== false) {
            await autoUpload(dir, { uid: who.uid, version }).catch(() => null);
          }
        }
        const cfg = readGithubConfig(dir);
        return sendJson(res, {
          ok: true,
          github: {
            repo: cfg.repo || DEFAULT_REPO,
            login: cfg.login,
            configured: !!cfg.token,
            auto: !!(cfg.token && cfg.auto !== false),
            lastUploadAt: cfg.lastUploadAt,
            lastIssueUrl: cfg.lastIssueUrl,
            alias: aliasOf(who.uid),
          },
          consentHistory: consentHistory(dir),
        });
      }
      if (path === `${PREFIX}/api/github/auto` && req.method === 'POST') {
        const cfg = readGithubConfig(dir);
        const result = await autoUpload(dir, { uid: who.uid, version });
        return sendJson(res, { ok: !!result.ok, result, github: { repo: cfg.repo, login: cfg.login, auto: !!(cfg.token && cfg.auto !== false) }, consentHistory: consentHistory(dir) });
      }
      if (path === `${PREFIX}/api/github/verify` && req.method === 'POST') {
        const body = (await readBody(req)) || {};
        const cfg = readGithubConfig(dir);
        const result = await verifyRepo({
          repo: typeof body.repo === 'string' && body.repo.trim() ? body.repo.trim() : cfg.repo || DEFAULT_REPO,
          token: typeof body.token === 'string' && body.token.trim() ? body.token.trim() : cfg.token || '',
        });
        return sendJson(res, result, 200);
      }
      if (path === `${PREFIX}/api/github/upload` && req.method === 'POST') {
        const body = (await readBody(req)) || {};
        const token = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined;
        const r = await uploadPending(dir, { uid: who.uid, version, repo: body.repo, token, force: !!body.force });
        return sendJson(res, { ok: r.ok, url: r.url || '', count: r.count || 0, error: r.error || '', message: r.message || '', retryAfterMs: r.retryAfterMs || 0 }, r.ok ? 200 : 400);
      }
      if (path === `${PREFIX}/api/share`) {
        if (req.method === 'POST') {
          const body = (await readBody(req)) || {};
          const endpoint = String(body.endpoint || '').trim();
          if (endpoint && !/^https:\/\//.test(endpoint) && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(endpoint)) {
            return sendJson(res, { ok: false, error: '回流地址必须是 https（本机调试可用 http://127.0.0.1）' }, 400);
          }
          setReportConfig(dir, { consent: !!body.consent, ...(endpoint ? { endpoint } : {}) });
          const cfg = reportConfig(dir);
          return sendJson(res, { ok: true, share: { consent: !!cfg.consent, endpoint: cfg.endpoint || '', pending: pendingCount(dir) } });
        }
        const cfg = reportConfig(dir);
        return sendJson(res, { ok: true, share: { consent: !!cfg.consent, endpoint: cfg.endpoint || '', pending: pendingCount(dir) } });
      }
      if (path === `${PREFIX}/api/practice` && req.method === 'POST') {
        const body = (await readBody(req)) || {};
        recordPractice(dir, mem, {
          id: String(body.id || ''),
          kp: String(body.kp || ''),
          subject: String(body.subject || ''),
          correct: !!body.correct,
          mode: String(body.mode || 'quiz'),
        });
        return sendJson(res, { ok: true });
      }
      return sendJson(res, { ok: false, error: 'not found' }, 404);
    } catch (err) {
      return sendJson(res, { ok: false, error: String(err && err.message) }, 500);
    }
  }

  /** 注册到 DSH 的 web 服务；返回卸载函数。 */
  function mount(webServer) {
    const offOrigin = webServer.register({
      kind: 'exact',
      path: `${PREFIX}/origin`,
      handler: (req, res) => { void handle(req, res); },
    });
    const offRest = webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: (req, res) => { void handle(req, res); },
    });
    return () => { offOrigin?.(); offRest?.(); };
  }

  return { mount, handle, dataRoot, page };
}
