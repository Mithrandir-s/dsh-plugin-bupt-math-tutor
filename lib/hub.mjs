/**
 * 发布端中枢：收学情事件 + 全量汇总到「用户」文件夹。
 *
 * 两种用法：
 *   1) 插件内自动：发布者把 `hubUsers` 配成「用户」文件夹，Harness 一启动就自动监听；
 *   2) 命令行手动：`node _tools/hub.mjs --users "用户" --port 8787`。
 *
 * 输出（全在 usersDir 下）：
 *   U-XXXXXX\profile.json / 画像.md   每人一个文件夹
 *   _汇总\insights.json               全局聚合（答疑提醒用）
 *   _汇总\用户总览.md                 一张表看所有人
 *   _汇总\易错点报告.md               人读版报告
 *   _匿名\U-XXXXXX.md                 对外匿名卡
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';

const MAX_BODY = 1 << 20;

const today = () => new Date().toISOString().slice(0, 10);
const uidLabel = (uid) => `U-${String(uid).slice(0, 6).toUpperCase()}`;
const bump = (map, key, n = 1) => { if (key) map.set(key, (map.get(key) || 0) + n); };
const rank = (map, top = 20) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, n]) => ({ k, n }));

function normalize(uid, e, receivedAt) {
  if (!e || typeof e !== 'object') return null;
  return {
    uid,
    kind: String(e.kind || '').slice(0, 20),
    subject: String(e.subject || '').slice(0, 40),
    kp: (Array.isArray(e.kp) ? e.kp : []).slice(0, 8).map((x) => String(x).slice(0, 60)),
    stuck: (Array.isArray(e.stuck) ? e.stuck : []).slice(0, 8).map((x) => String(x).slice(0, 60)),
    errors: (Array.isArray(e.errors) ? e.errors : []).slice(0, 8).map((x) => String(x).slice(0, 40)),
    ids: (Array.isArray(e.ids) ? e.ids : []).map((x) => String(x)).filter((x) => /^(BUPT|CMP)-\d{3,4}$/.test(x)).slice(0, 8),
    topic: String(e.topic || '').slice(0, 120),
    at: String(e.at || '').slice(0, 40),
    received_at: receivedAt,
  };
}

/** 一个「用户」文件夹 → 全部汇总产物。幂等，随时可重跑。 */
export function rebuild(usersDir) {
  const summary = join(usersDir, '_汇总');
  const data = join(summary, 'data');
  const anon = join(usersDir, '_匿名');
  const events = join(data, 'events.jsonl');
  const insightsFile = join(summary, 'insights.json');
  mkdirSync(data, { recursive: true });
  mkdirSync(anon, { recursive: true });

  const rows = [];
  if (existsSync(events)) {
    for (const line of readFileSync(events, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* skip broken line */ }
    }
  }

  const users = new Set();
  const stuck = new Map();
  const kp = new Map();
  const errors = new Map();
  const subjects = new Map();
  const pair = new Map();
  const problems = new Map();
  const perUser = new Map();
  const days = new Set();
  let sessions = 0;

  for (const r of rows) {
    users.add(r.uid);
    const day = String(r.at || r.received_at || '').slice(0, 10);
    if (day) days.add(day);
    if (r.kind === 'session') sessions += 1;
    bump(subjects, r.subject);
    for (const s of r.stuck || []) { bump(stuck, s); if (r.subject) bump(pair, `${r.subject}｜${s}`); }
    for (const k of r.kp || []) bump(kp, k);
    for (const e of r.errors || []) bump(errors, e);
    for (const id of r.ids || []) bump(problems, id);

    if (!perUser.has(r.uid)) {
      perUser.set(r.uid, { uid: r.uid, count: 0, sessions: 0, mistakes: 0, stuck: new Map(), kp: new Map(), subjects: new Map(), errors: new Map(), first: '', last: '' });
    }
    const u = perUser.get(r.uid);
    const at = String(r.at || r.received_at || '').slice(0, 19).replace('T', ' ');
    u.count += 1;
    if (r.kind === 'session') u.sessions += 1;
    if (r.kind === 'mistake') u.mistakes += 1;
    if (at) {
      u.last = at > u.last ? at : u.last;
      u.first = !u.first || at < u.first ? at : u.first;
    }
    bump(u.subjects, r.subject);
    for (const s of r.stuck || []) bump(u.stuck, s);
    for (const k of r.kp || []) bump(u.kp, k);
    for (const e of r.errors || []) bump(u.errors, e);
  }

  const insights = {
    schema: 1,
    generated_at: new Date().toISOString(),
    source: events,
    users: users.size,
    events: rows.length,
    sessions,
    days: days.size,
    topStuck: rank(stuck, 20),
    topKp: rank(kp, 20),
    topErrors: rank(errors, 12),
    subjects: rank(subjects, 12),
    subjectKp: rank(pair, 20),
    // 哪些题被抽得最多：只统计题目编号，不含题干，用来指导补题与选题。
    topProblems: rank(problems, 20),
  };
  writeFileSync(insightsFile, `${JSON.stringify(insights, null, 2)}\n`, 'utf8');

  const overview = [];
  for (const u of perUser.values()) {
    const label = uidLabel(u.uid);
    const profile = {
      label,
      events: u.count,
      sessions: u.sessions,
      mistakes: u.mistakes,
      first: u.first,
      last: u.last,
      subjects: rank(u.subjects, 8),
      topStuck: rank(u.stuck, 10),
      topKp: rank(u.kp, 10),
      topErrors: rank(u.errors, 8),
      generated_at: new Date().toISOString(),
    };

    const dir = join(usersDir, label);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'profile.json'), `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
    writeFileSync(join(dir, '画像.md'), `# ${label} 的学情画像

- 答疑 ${u.sessions} 次、错题 ${u.mistakes} 条、事件 ${u.count} 条
- 时间跨度：${u.first || '—'} → ${u.last || '—'}
- 用户名由这个学生的 用户名生成；本文件夹不含 key、姓名、学号、题目原文
- 课程分布：${profile.subjects.map((x) => `${x.k}(${x.n})`).join('、') || '暂无'}
- 常卡在：${profile.topStuck.slice(0, 5).map((x) => `${x.k}(${x.n})`).join('、') || '暂无'}
- 常问考点：${profile.topKp.slice(0, 5).map((x) => `${x.k}(${x.n})`).join('、') || '暂无'}
- 常见错型：${profile.topErrors.map((x) => `${x.k}(${x.n})`).join('、') || '暂无'}

> 由 hub 自动维护，更新时间 ${profile.generated_at.slice(0, 19).replace('T', ' ')}。
`, 'utf8');

    const card = [
      `# ${label} 的匿名学情卡`,
      '',
      '- 用户名由 用户名生成，卡里不含任何真实身份信息。',
      `- 事件 ${u.count} 条，最近一次 ${u.last || '—'}`,
      '',
      '## 常卡在',
      '',
      rank(u.stuck, 5).map((x) => `- ${x.k}（${x.n} 次）`).join('\n') || '- （暂无）',
      '',
      '## 常问考点',
      '',
      rank(u.kp, 5).map((x) => `- ${x.k}（${x.n} 次）`).join('\n') || '- （暂无）',
      '',
      `> 生成于 ${today()}，由 hub 自动维护。`,
    ].join('\n');
    writeFileSync(join(anon, `${label}.md`), `${card}\n`, 'utf8');

    overview.push({
      label,
      sessions: u.sessions,
      mistakes: u.mistakes,
      events: u.count,
      last: u.last || '—',
      stuck: profile.topStuck.slice(0, 3).map((x) => `${x.k}(${x.n})`).join('、') || '—',
    });
  }

  overview.sort((a, b) => b.events - a.events);
  writeFileSync(join(summary, '用户总览.md'), `# 用户总览（${today()}）

共 ${overview.length} 位同学，事件 ${rows.length} 条。每人一个文件夹，点进去是画像。

| 用户 | 答疑 | 错题 | 事件 | 最近 | 最常卡在 |
| --- | --- | --- | --- | --- | --- |
${overview.map((o) => `| [${o.label}](${o.label}/画像.md) | ${o.sessions} | ${o.mistakes} | ${o.events} | ${o.last} | ${o.stuck} |`).join('\n')}

> 只含知识点/卡点/错型与时间，不含 用户名和密码、姓名、学号、题目原文。
`, 'utf8');

  writeFileSync(join(summary, '易错点报告.md'), `# 易错点报告 ${today()}

- 事件 ${rows.length} 条（答疑 ${sessions} 次），用户 ${users.size} 人，覆盖 ${days.size} 天
- 数据来源：${events}

## 最常卡住的知识点

| 知识点 | 次数 |
| --- | --- |
${rank(stuck, 20).map((x) => `| ${x.k} | ${x.n} |`).join('\n')}

## 最常见错误类型

| 错型 | 次数 |
| --- | --- |
${rank(errors, 12).map((x) => `| ${x.k} | ${x.n} |`).join('\n')}

## 下一步怎么用

1. 前三名卡点 → 优先补「讲解模版 + 3 道同类变式题」；
2. 前三名错型 → 写进错因库 fix 字段，让新学生直接看到改法；
3. 课程 × 卡点组合 → 决定下一版题库补哪门课的哪个章节。
`, 'utf8');

  return { ...insights, overview, usersDir };
}

/** 建立中枢（不自动 listen）。 */
export function createHub({ usersDir, token = '', logger = null } = {}) {
  if (!usersDir) throw new Error('hub 需要 usersDir（「用户」文件夹路径）');
  const summaryDir = join(usersDir, '_汇总');
  const dataDir = join(summaryDir, 'data');
  const eventsFile = join(dataDir, 'events.jsonl');
  const insightsFile = join(summaryDir, 'insights.json');
  const keysFile = join(dataDir, 'keys.json');
  const profilesDir = join(dataDir, 'profiles');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profilesDir, { recursive: true });

  let latest = { users: 0, events: 0 };
  const log = (msg) => { try { logger?.info?.(`[math-hub] ${msg}`); } catch { /* ignore */ } };

  const ingest = (payload) => {
    if (payload?.schema !== 1 || !/^[0-9a-f]{16}$/.test(String(payload.uid)) || !Array.isArray(payload.events)) {
      return { ok: false, error: 'bad payload' };
    }
    const receivedAt = new Date().toISOString();
    let accepted = 0;
    for (const e of payload.events.slice(0, 500)) {
      const row = normalize(payload.uid, e, receivedAt);
      if (!row) continue;
      appendFileSync(eventsFile, `${JSON.stringify(row)}\n`, 'utf8');
      accepted += 1;
    }
    try { latest = rebuild(usersDir); } catch (err) { log(`重算失败：${err && err.message}`); }
    return { ok: true, accepted, users: latest.users, events: latest.events };
  };

  const readKeys = () => {
    try { return JSON.parse(readFileSync(keysFile, 'utf8')) || {}; } catch { return {}; }
  };
  const writeKeys = (keys) => writeFileSync(keysFile, `${JSON.stringify(keys, null, 2)}\n`, 'utf8');
  const profileFile = (uid) => join(profilesDir, `${uid}.json`);

  /** 账号表：uid → {verifier, name, created_at}；兼容早期的纯字符串形式。 */
  const entryVerifier = (entry) => (typeof entry === 'string' ? entry : String((entry && entry.verifier) || ''));

  /** 登录 / 注册：用户名（=uid）第一次出现即注册，之后必须密码一致。 */
  const bind = (payload) => {
    const uid = String(payload?.uid || '');
    const verifier = String(payload?.verifier || '');
    const name = String(payload?.name || '').slice(0, 24);
    if (!/^[0-9a-f]{16}$/.test(uid) || !/^[0-9a-f]{32}$/.test(verifier)) {
      return { status: 400, body: { ok: false, error: 'bad uid/verifier' } };
    }
    const keys = readKeys();
    const prev = keys[uid];
    if (prev) {
      if (entryVerifier(prev) !== verifier) {
        return { status: 401, body: { ok: false, error: '用户名或密码不正确' } };
      }
      if (typeof prev === 'object' && prev && name && prev.name !== name) {
        prev.name = name;
        writeKeys(keys);
      }
      return { status: 200, body: { ok: true, uid, action: 'login', name: (typeof prev === 'object' && prev.name) || name } };
    }
    keys[uid] = { verifier, name, created_at: new Date().toISOString() };
    writeKeys(keys);
    return { status: 200, body: { ok: true, uid, action: 'register', name } };
  };

  const auth = (uid, verifier) => {
    const keys = readKeys();
    return Boolean(keys[uid]) && entryVerifier(keys[uid]) === verifier;
  };

  /** 首次 push 时顺带登记：学生先离线过了几天，中枢这边还没有他的账号。 */
  const authOrRegister = (uid, verifier) => {
    if (!/^[0-9a-f]{16}$/.test(uid) || !/^[0-9a-f]{32}$/.test(verifier)) return false;
    const keys = readKeys();
    if (keys[uid]) return entryVerifier(keys[uid]) === verifier;
    keys[uid] = { verifier, name: '', created_at: new Date().toISOString() };
    writeKeys(keys);
    return true;
  };

  const syncPush = (payload) => {
    const uid = String(payload?.uid || '');
    const verifier = String(payload?.verifier || '');
    if (!authOrRegister(uid, verifier)) return { status: 401, body: { ok: false, error: 'unauthorized' } };
    const store = payload?.store;
    if (!store || typeof store !== 'object') return { status: 400, body: { ok: false, error: 'bad store' } };
    const size = (store.records?.length || 0) + (store.mistakes?.length || 0) + (store.problems?.length || 0) + (store.students?.length || 0);
    writeFileSync(profileFile(uid), `${JSON.stringify({ uid, size, updated_at: new Date().toISOString(), store }, null, 2)}\n`, 'utf8');
    return { status: 200, body: { ok: true, size } };
  };

  const syncPull = (uid, verifier) => {
    // 中枢还没见过这个 uid：返回 404，学生端就会改走「推送本机档案」。
    if (!auth(uid, verifier)) {
      const known = Boolean(readKeys()[uid]);
      return { status: known ? 401 : 404, body: { ok: false, error: known ? 'unauthorized' : 'unknown uid' } };
    }
    try {
      const data = JSON.parse(readFileSync(profileFile(uid), 'utf8'));
      return { status: 200, body: { ok: true, updated_at: data.updated_at, store: data.store } };
    } catch {
      return { status: 404, body: { ok: false, error: 'no profile' } };
    }
  };

  const handler = (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, insights: insightsFile, events: eventsFile, sync: true });
    if (req.method === 'GET' && url.pathname === '/insights') {
      try { return send(200, JSON.parse(readFileSync(insightsFile, 'utf8'))); } catch { return send(200, latest); }
    }
    if (req.method === 'GET' && url.pathname === '/sync/pull') {
      const r = syncPull(url.searchParams.get('uid') || '', url.searchParams.get('verifier') || '');
      return send(r.status, r.body);
    }
    if (req.method !== 'POST') return send(404, { ok: false, error: 'not found' });

    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY * 8) { send(413, { ok: false, error: 'body too large' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      let payload;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { ok: false, error: 'bad json' }); }

      if (url.pathname === '/bind') {
        const r = bind(payload);
        return send(r.status, r.body);
      }
      if (url.pathname === '/sync/push') {
        const r = syncPush(payload);
        return send(r.status, r.body);
      }
      if (url.pathname === '/events' || url.pathname.startsWith('/events/')) {
        if (token && req.headers['x-collect-token'] !== token) return send(401, { ok: false, error: 'bad token' });
        const r = ingest(payload);
        return send(r.ok ? 200 : 400, r);
      }
      return send(404, { ok: false, error: 'not found' });
    });
  };

  let server = null;
  const start = (port = 8787, host = '127.0.0.1') => new Promise((resolve, reject) => {
    try { latest = rebuild(usersDir); } catch { /* first run may be empty */ }
    server = createServer(handler);
    server.on('error', reject);
    server.listen(port, host, () => {
      log(`自动汇聚已启动：http://${host}:${port}/events -> ${usersDir}`);
      resolve({ port, usersDir });
    });
  });

  const close = () => new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    server = null;
  });

  const importLocal = (dir) => {
    let n = 0;
    const walk = (d) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (name === 'mistakes.jsonl') {
          for (const line of readFileSync(p, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try {
              const m = JSON.parse(line);
              const uid = createHash('sha256').update(String(m.student_id || m.uid || p)).digest('hex').slice(0, 16);
              const row = normalize(uid, { kind: 'mistake', subject: m.subject, kp: [m.knowledge_point], errors: [m.error_type], stuck: [m.symptom], topic: m.symptom, at: m.ts }, new Date().toISOString());
              if (row) { appendFileSync(eventsFile, `${JSON.stringify(row)}\n`, 'utf8'); n += 1; }
            } catch { /* skip */ }
          }
        }
      }
    };
    if (existsSync(dir)) walk(dir);
    return n;
  };

  return { start, close, rebuild: () => (latest = rebuild(usersDir)), ingest, bind, syncPush, syncPull, importLocal, get latest() { return latest; }, usersDir, eventsFile, insightsFile, keysFile, profilesDir };
}
