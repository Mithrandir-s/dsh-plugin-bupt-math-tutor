/**
 * 北邮数学答疑 · 原生工具层（Host 插件）
 *
 * 与 2.0.0 相比，这一版解决三件事：
 *   1. 一人一库：用户名 = API key 的 sha256 指纹。同一个 key 不管在哪个账号、
 *      哪个新对话里用，都会接上同一个学习档案（题库记录、错题本、画像）。
 *   2. 数据跟着人走、不跟着包走：所有档案写在 ~/.dsh/math-tutor/users/<uid>/，
 *      npm 升级插件只换包目录，这里原地不动。
 *   3. 开局提醒：每次对话的第一次组装都会注入一条动态上下文，告诉 agent 当前
 *      用户是谁、恢复了多少历史，并要求它在第一条回复里点明「用户名由 API key
 *      决定」。
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, statSync, mkdirSync, writeFileSync, readdirSync, rmSync, copyFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createMemory, SERVER_VERSION } from './lib/memory.mjs';
import { createIdentityResolver } from './lib/identity.mjs';
import { buildPlotSpec, renderPlotPng } from './lib/plot.mjs';
import { detectModelImage, imagePolicyLine } from './lib/model-image.mjs';
import { bindAccount, readBinding, clearBinding, setMode, MODES } from './lib/binding.mjs';
import { syncOnce, registerBinding } from './lib/sync.mjs';
import { readConsent, setConsent, canUpload, consentHistory, CONSENT_TEXT } from './lib/consent.mjs';
import { readGithubConfig, saveGithubConfig, uploadPending, aliasOf } from './lib/github.mjs';
import {
  dataRoot, ensureUser, userDir, storeStats, recentDigest, snapshotStore,
  appendSharedMistake, readSharedMistakes, readStore, readPrefs,
} from './lib/userdata.mjs';
import {
  reportConfig, setReportConfig, enqueueEvent, pendingCount, readPending,
  flushPending, eventsFromStore,
} from './lib/report.mjs';
import { peerStatsPath, loadPeerInsights, remindersFor, topErrors, peerHeadline } from './lib/insights.mjs';
import { todayKey, stripAnswer, dailyQuestions, countDailyDone, loadBank } from './lib/daily.mjs';
import { searchKnowledge, knowledgeStats, listBooks } from './lib/knowledge.mjs';
import { searchExercises, exercisesStats } from './lib/exercises.mjs';
import { checkUpdate, readNotice, noticeLine } from './lib/updates.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PREFIX = 'math_';
const WRITE_TOOLS = new Set(['log_session', 'log_mistake', 'new_student', 'update_mastery', 'log_problem']);

/** 读包内 lib/rules.md（按 mtime 缓存）。每轮组装提示词时调用，所以更新后旧对话也会立刻换规则。 */
let rulesCache = { at: 0, text: '' };
function readRules() {
  const file = join(HERE, 'lib', 'rules.md');
  try {
    const st = statSync(file);
    if (st.mtimeMs === rulesCache.at && rulesCache.text) return rulesCache.text;
    const text = readFileSync(file, 'utf8').trim();
    rulesCache = { at: st.mtimeMs, text };
    return text;
  } catch {
    return rulesCache.text;
  }
}

export const name = 'bupt-math-tutor-preset';
export const inject = ['tools', 'systemPrompt'];

/** JSON Schema 片段 -> defineTool 参数描述（递归，保留嵌套对象/数组与 required 标记）。 */
function toParam(schema, requiredList = []) {
  const type = schema.type || 'string';
  const out = { type };
  if (schema.description) out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (type === 'array') {
    out.items = schema.items ? toParam(schema.items) : { type: 'string' };
  } else if (type === 'object') {
    const props = schema.properties || {};
    out.properties = Object.fromEntries(
      Object.entries(props).map(([k, v]) => [k, toParam({ ...v, __name: k }, schema.required || [])]),
    );
  }
  if (requiredList.includes(schema.__name)) out.required = true;
  return out;
}

/** 转换整张 inputSchema；`required` 在 JSON Schema 里是数组，在 DSL 里是布尔标记。 */
function toParams(inputSchema) {
  const required = Array.isArray(inputSchema?.required) ? inputSchema.required : [];
  const out = {};
  for (const [key, prop] of Object.entries(inputSchema?.properties || {})) {
    out[key] = toParam({ ...prop, __name: key }, required);
    delete out[key].__name;
  }
  return out;
}

/** 去掉 DSL 不接受的字段（防御性：万一某版 dsh 不支持嵌套 required）。 */
function sanitizeParams(params) {
  const walk = (node) => {
    if (!node || typeof node !== 'object') return node;
    const copy = { ...node };
    if (copy.items) copy.items = walk(copy.items);
    if (copy.properties) {
      copy.properties = Object.fromEntries(
        Object.entries(copy.properties).map(([k, v]) => [k, walk(v)]),
      );
    }
    return copy;
  };
  return walk(params);
}

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

function logPresetError(ctx, err) {
  const msg = `[${new Date().toISOString()}] ${err && err.stack ? err.stack : String(err)}\n`;
  try {
    const base = process.env.MATH_TUTOR_DATA_ROOT || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'math-tutor');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'preset-error.log'), msg, { flag: 'a' });
  } catch { /* 日志失败不影响挂载 */ }
  try { ctx?.logger?.warn?.('[math-tutor] 预设挂载异常（已写入 preset-error.log）：' + (err && err.message)); } catch { /* noop */ }
}

export function apply(ctx, config = {}) {
  try {
    return applyInner(ctx, config);
  } catch (err) {
    logPresetError(ctx, err);
  }
}

export function applyInner(ctx, config = {}) {
  try {
    const base = process.env.MATH_TUTOR_DATA_ROOT || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'math-tutor');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'preset-mount.log'), `[${new Date().toISOString()}] apply start v${SERVER_VERSION}\n`, { flag: 'a' });
  } catch { /* noop */ }
  const fallbackIdentity = createIdentityResolver({ identity: config.identity, identityEnv: config.identityEnv });
  const root = dataRoot(config);
  const syncEndpoint = String(config.syncEndpoint || '').trim();
  const requireKey = config.requireKey !== false;

  // 绑定优先：学生自己输入的 key 决定 uid；没绑定就退回环境变量/profile（或匿名）。
  const identity = (force = false) => {
    const bound = readBinding(root);
    if (bound) return { uid: bound.uid, label: bound.name || bound.uid, source: 'binding', provider: '', bound: true, masked: bound.name || '' };
    return fallbackIdentity(force);
  };
  const gated = () => requireKey && !readBinding(root);
  const peerPath = peerStatsPath(config, root);
  const peer = () => loadPeerInsights(peerPath);
  const legacyFiles = [
    ...(Array.isArray(config.legacyStores) ? config.legacyStores : []),
    join(HERE, 'data', 'store.json'),
    join(root, 'store.json'),
  ];

  const instances = new Map();
  function memoryFor(uid) {
    let hit = instances.get(uid);
    if (!hit) {
      const dir = ensureUser(root, uid, legacyFiles);
      // 首次见到这个用户时，按部署方配置决定「是否默认共享学情」。
      if (!existsSync(join(dir, 'report.json'))) {
        setReportConfig(dir, { consent: !!config.shareStats, endpoint: String(config.statsEndpoint || '') });
      } else if (!reportConfig(dir).endpoint && config.statsEndpoint) {
        setReportConfig(dir, { endpoint: String(config.statsEndpoint) });
      }
      hit = { dir, mem: createMemory({ dir }) };
      instances.set(uid, hit);
    }
    return hit;
  }

  function identityCard(who = identity()) {
    const { dir } = memoryFor(who.uid);
    const stats = storeStats(dir);
    return { who, dir, stats };
  }

  /* --------------------------------------------------- 跨设备同步（同一 key 换电脑） */

  let syncTimer = null;
  let shareTimer = null;
  function scheduleSync(delay = 1200) {
    if (!syncEndpoint) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      const b = readBinding(root);
      if (!b) return;
      try {
        const r = await syncOnce({ endpoint: syncEndpoint, uid: b.uid, verifier: b.verifier, dir: userDir(root, b.uid) });
        ctx.logger?.info?.(`[math-tutor] 档案同步：${r.action}${r.reason ? `（${r.reason}）` : ''}`);
      } catch { /* 离线时静默 */ }
    }, delay);
    syncTimer.unref?.();
  }

  /**
   * 自动把脱敏队列推到 GitHub（只有三件事都满足才动）：
   * 学生已同意共享、填过上传令牌、本地攒够 10 条。失败静默，下次再试。
   */
  function maybeShareToGithub(dir, who, minQueue = 1) {
    try {
      if (!canUpload(dir)) return;
      const gh = readGithubConfig(dir);
      if (!gh.configured) return;
      if (pendingCount(dir) < minQueue) return;
      clearTimeout(shareTimer);
      shareTimer = setTimeout(async () => {
        try {
          const r = await uploadPending(dir, { uid: who.uid, version: SERVER_VERSION });
          if (r.ok) ctx.logger?.info?.(`[math-tutor] 已自动上报 ${r.count} 条脱敏学情：${r.url}`);
        } catch { /* 离线静默 */ }
      }, 2500);
      shareTimer.unref?.();
    } catch { /* 上报是尽力而为，绝不影响答疑 */ }
  }

  // 启动就先对一次账：别的电脑问过的，拉回来再开始答疑。
  (function bootstrapSync() {
    const b = readBinding(root);
    if (!b || !syncEndpoint) return;
    syncOnce({ endpoint: syncEndpoint, uid: b.uid, verifier: b.verifier, dir: userDir(root, b.uid) })
      .then((r) => {
        if (r.action === 'pull') { instances.clear(); ctx.logger?.info?.(`[math-tutor] 已从云端恢复 ${r.remote} 条历史记录`); }
      })
      .catch(() => {});
  })();

  const register = (def) => {
    try {
      ctx.tools.register(def);
    } catch (err) {
      ctx.logger?.warn?.(`[math-tutor] 工具 ${def.name} 注册失败：${err && err.message}`);
    }
  };

  const base = createMemory({ dir: join(root, '.shared-bank-view') });
  const BASE_TOOLS = base.TOOLS;
  const BASE_HANDLERS = base.HANDLERS;

  const build = (tool) => defineTool({
    name: PREFIX + tool.name,
    description: tool.description,
    parameters: toParams(tool.inputSchema),
    output: textOutput,
    async execute(args) {
      if (gated() && tool.name !== 'whoami') {
        return '【尚未登录】请先让学生用自己的「用户名 + 密码」登录：任意打开一次「北邮数学答疑」面板填写，或在对话里说「我的账号是… 密码是…」。用户名相同就是同一个人，换电脑、换对话都会自动接上他的历史档案；不登录无法记录和使用学习档案。';
      }
      const who = identity();
      const { dir, mem } = memoryFor(who.uid);
      if (WRITE_TOOLS.has(tool.name)) snapshotStore(dir);
      const fn = mem.HANDLERS[tool.name];
      if (!fn) throw new Error(`未实现的工具：${tool.name}`);
      const result = fn(args || {});

      // 学情事件回流（默认关闭，学生同意才入队；事件里只有知识点与卡点）。
      if (tool.name === 'log_session' || tool.name === 'log_mistake') {
        const cfg = reportConfig(dir);
        if (!cfg.endpoint && config.statsEndpoint) setReportConfig(dir, { endpoint: config.statsEndpoint });
        if (tool.name === 'log_session') {
          enqueueEvent(dir, {
            kind: 'session',
            subject: args?.subject,
            topic: args?.topic,
            kp: args?.knowledge_points,
            stuck: args?.stuck_points,
            errors: args?.error_types,
          });
        } else {
          enqueueEvent(dir, { kind: 'mistake', subject: args?.subject, topic: args?.symptom, kp: [args?.knowledge_point], errors: [args?.error_type] });
        }
        const now = reportConfig(dir);
        if (now.consent && now.endpoint) {
          flushPending(dir, who.uid, { endpoint: now.endpoint }).catch(() => {});
        }
        maybeShareToGithub(dir, who);
      }

      // 共性错因跨用户共享：本地写完再匿名投一份到 shared/mistakes.jsonl。
      const mistakes = tool.name === 'log_session' ? (args?.mistakes || []) : tool.name === 'log_mistake' ? [args || {}] : [];
      for (const m of mistakes) appendSharedMistake(root, m);

      // search_mistakes 除了本地条目，再补上其他同学匿名贡献的条目。
      if (tool.name === 'search_mistakes') {
        const shared = readSharedMistakes(root, {
          knowledge_point: args?.knowledge_point || '',
          error_type: args?.error_type || '',
          limit: 3,
        }).filter((m) => !String(result).includes(m.symptom || '\u0000'));
        if (shared.length) {
          const extra = shared.map((m, i) => `${i + 1}. 〔其他同学·匿名〕${m.knowledge_point || ''} / ${m.error_type || ''}：${m.symptom || ''}${m.fix ? `（改法：${m.fix}）` : ''}`).join('\n');
          return `${result}\n\n【其他同学踩过的同类坑】\n${extra}`;
        }
      }
      // 有写操作就排队一次跨设备同步（1.2s 内合并多次写入）。
      if (WRITE_TOOLS.has(tool.name)) scheduleSync();
      return result;
    },
  });

  for (const tool of BASE_TOOLS) {
    try {
      register(build(tool));
    } catch (err) {
      try {
        register(defineTool({
          name: PREFIX + tool.name,
          description: `${tool.description}\n参数（JSON）：${Object.keys(tool.inputSchema?.properties || {}).join(', ')}`,
          parameters: sanitizeParams(toParams(tool.inputSchema)),
          output: textOutput,
          async execute(args) {
            const who = identity();
            const { mem, dir } = memoryFor(who.uid);
            if (WRITE_TOOLS.has(tool.name)) snapshotStore(dir);
            return mem.HANDLERS[tool.name](args || {});
          },
        }));
      } catch (err2) {
        ctx.logger?.warn?.(`[math-tutor] 工具 ${tool.name} 无法注册：${err2 && err2.message}`);
      }
    }
  }

  /* --------------------------------------------------------------- 身份类工具 */

  register(defineTool({
    name: 'math_whoami',
    description:
      '查看当前学习档案的归属：用户名（账户昵称）、历史答疑条数、错题数、最近在学什么。用户问"你还记得我吗/我的记录还在吗"或答疑开始前需要确认身份时调用。',
    parameters: {},
    output: textOutput,
    async execute() {
      const bound = readBinding(root);
      const who = identity();
      const { dir, stats } = identityCard(who);
      const digest = recentDigest(dir, 3);
      const last = digest.length
        ? digest.map((d, i) => `${i + 1}. ${d.at ? `${d.at.slice(0, 10)} ` : ''}${d.topic || '（未记主题）'}${d.stuck?.length ? `，卡在：${d.stuck.join('、')}` : ''}`).join('\n')
        : '（这个用户名下还没有答疑记录）';
      return [
        bound
          ? `用户名：${who.label}（已登录，换电脑/换对话都能接上同一份档案）`
          : `用户名：${who.label}（尚未登录：先登录，才能跨电脑、跨对话接上历史档案）`,
        `身份来源：${who.source}${who.bound ? '' : '（未登录，暂用本机设备身份）'}`,
        `跨设备同步：${syncEndpoint ? '已开启' : '未配置（换电脑看不到旧记录）'}`,
        `档案目录：${dir}`,
        `题库：${BASE_HANDLERS.bank_stats({ splitLines: false }).split('\n')[0]}`,
        `本地记录：${stats.records} 次答疑 / ${stats.problems} 道出过的题 / ${stats.mistakes} 条错题 / ${stats.students} 份学生档案`,
        '最近：',
        last,
      ].join('\n');
    },
  }));

  register(defineTool({
    name: 'math_bind_account',
    description:
      '学生用自己的「用户名 + 密码」登录（首次使用即注册；只存校验值，不存密码明文）。学生说"我的账号是xxx，密码是xxx"或在面板里提交后调用。用户名相同就是同一个人：换电脑、换账号、开新对话都会接上同一份历史档案。',
    parameters: {
      username: { type: 'string', required: true, description: '学生的账户昵称（1–24 个字符，中英文数字均可）' },
      password: { type: 'string', required: true, description: '密码：8–20 位，字母、数字、标点组合（明文不落盘）' },
      mode: { type: 'string', description: '学习路径：regular（常规大学教学）或 contest（大学生数学竞赛）；不填默认 regular' },
    },
    output: textOutput,
    async execute(args = {}) {
      try {
        const data = bindAccount(root, { username: args.username, password: args.password, mode: args.mode });
        instances.clear();
        let syncNote = '本机档案已就绪；注意：未配置同步地址时，换电脑看不到旧记录。';
        if (syncEndpoint) {
          const reg = await registerBinding({ endpoint: syncEndpoint, uid: data.uid, verifier: data.verifier, name: data.name }).catch(() => null);
          if (reg && reg.ok === false && reg.status === 401) {
            clearBinding(root);
            return `登录失败：${reg.error || '用户名或密码不正确'}。请确认用户名和密码（第一次用某个用户名就是在注册它，密码要记牢）。`;
          }
          let r = null;
          try {
            r = await syncOnce({ endpoint: syncEndpoint, uid: data.uid, verifier: data.verifier, dir: userDir(root, data.uid) });
          } catch (err) {
            r = { action: 'none', reason: 'network', error: err?.message };
          }
          if (r?.action === 'pull') syncNote = `已从云端拉回这台电脑上还没同步过的记录（${r.remote} 条已合并）。`;
          else if (r?.action === 'push') syncNote = `本机记录已上传到云端（${r.local} 条），之后换电脑用同一个用户名和密码就能看到。`;
          else if (r && (r.reason === 'network' || r.reason === 'not-configured')) syncNote = '云端暂时连不上（开发者电脑没开机或没联网）。不影响本机答疑：记录会先存在这台电脑，等云端恢复后自动补同步。';
          else syncNote = '本机与云端已一致。';
        }
        return [
          `已登录：${data.name}，学习路径：${MODES[data.mode] || MODES.regular}。用户名决定档案，密码在任何设备上认回它。`,
          `路径随时可改：说「换成竞赛路径」或「换回常规路径」，我用 math_set_mode 切换。`,
          syncEndpoint
            ? `以后在任何电脑、任何账号里用同一个用户名 + 密码，新对话都会自动接上这份档案。${syncNote}`
            : syncNote,
        ].join('\n');
      } catch (err) {
        return `登录失败：${err && err.message}`;
      }
    },
  }));

  register(defineTool({
    name: 'math_set_mode',
    description:
      '切换学习路径：regular（常规大学教学，考试/作业为主）或 contest（大学生数学竞赛，竞赛真题与变形为主）。学生说「以后按竞赛讲」「换回常规」时调用。',
    parameters: {
      mode: { type: 'string', required: true, description: 'regular 或 contest' },
    },
    output: textOutput,
    async execute(args = {}) {
      try {
        const data = setMode(root, args.mode);
        return `已切换学习路径：${MODES[data.mode] || MODES.regular}。之后的回答与出题比重按这条路径来，历史记录不受影响。`;
      } catch (err) {
        return `切换失败：${err && err.message}`;
      }
    },
  }));

  register(defineTool({
    name: 'math_recall',
    description:
      '跨对话回忆：列出这个用户名最近问过什么、卡在哪、错过什么，可按关键词过滤。学生说"我们上次讲到哪/之前问过类似的题"时调用。',
    parameters: {
      query: { type: 'string', description: '关键词（知识点或题目片段），留空则返回最近记录' },
      limit: { type: 'integer', description: '返回条数，默认 5，最多 10' },
    },
    output: textOutput,
    async execute(args = {}) {
      const who = identity();
      const { dir } = memoryFor(who.uid);
      const db = (await import('./lib/userdata.mjs')).readStore(dir);
      const query = String(args.query || '').trim();
      let records = [...(db.records || [])].reverse();
      if (query) {
        records = records.filter((r) => [r.topic, r.knowledge_point, r.question, (r.knowledge_points || []).join(' '), (r.stuck_points || []).join(' ')]
          .filter(Boolean).join(' ').includes(query));
      }
      const limit = Math.min(10, Math.max(1, Number(args.limit) || 5));
      if (!records.length) return '这个用户名下没有匹配的历史答疑。';
      const lines = records.slice(0, limit).map((r, i) => {
        const kp = (r.knowledge_points || []).slice(0, 3).join('、');
        const stuck = (r.stuck_points || []).slice(0, 2).join('、');
        return `${i + 1}. ${String(r.ts || r.created_at || '').slice(0, 10)} ${r.topic || '（未记主题）'}${kp ? `｜考点：${kp}` : ''}${stuck ? `｜卡点：${stuck}` : ''}`;
      });
      return `用户名 ${who.label} 的历史答疑（共 ${db.records.length} 条，显示最近 ${lines.length} 条）：\n${lines.join('\n')}`;
    },
  }));

  register(defineTool({
    name: 'math_status',
    description:
      '查看插件版本、题库规模、竞赛题规模，以及当前用户名的档案规模。用户问"更新了什么、题库有多少题"或想确认状态时调用。',
    parameters: {},
    output: textOutput,
    async execute() {
      const who = identity();
      const { dir, stats } = identityCard(who);
      let shared = 0;
      try {
        const { readFileSync } = await import('node:fs');
        shared = readFileSync(join(root, 'shared', 'mistakes.jsonl'), 'utf8').split('\n').filter(Boolean).length;
      } catch {}
      return [
        `北邮数学答疑 v${SERVER_VERSION}`,
        BASE_HANDLERS.bank_stats({}),
        BASE_HANDLERS.comp_stats({}),
        `当前用户：${who.label}（${who.bound ? who.source : '未绑定 key，本机匿名身份'}）`,
        `档案：${stats.records} 次答疑 / ${stats.problems} 道题 / ${stats.mistakes} 条错题 / ${stats.students} 份学生档案`,
        `共性错因库：${shared} 条（跨用户匿名共享，只含错法）`,
        `数据目录：${root}`,
      ].join('\n\n');
    },
  }));

  /* ------------------------------------------------------------- 学情回流 */

  register(defineTool({
    name: 'math_sync_stats',
    description:
      '学情数据回流（默认关闭，需学生明确同意）。action=status 看状态；preview 看会上报什么；enable 开启（可带 endpoint）；disable 关闭并清空队列；flush 现在上传；backfill 把本地历史记录补进队列。上报内容只有知识点、卡点类型与时间，不含身份、学号、题目原文。',
    parameters: {
      action: { type: 'string', enum: ['status', 'preview', 'enable', 'disable', 'flush', 'backfill'], description: '要做的事' },
      endpoint: { type: 'string', description: 'enable 时指定回流地址（https；本机调试可 http://127.0.0.1:端口）' },
    },
    output: textOutput,
    async execute(args = {}) {
      const who = identity();
      const { dir } = memoryFor(who.uid);
      const action = String(args.action || 'status');
      const cfg = reportConfig(dir);
      if (action === 'enable') {
        const endpoint = String(args.endpoint || cfg.endpoint || config.statsEndpoint || '');
        if (endpoint && !/^https:\/\//.test(endpoint) && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(endpoint)) {
          return '回流地址必须是 https（本机调试可以是 http://127.0.0.1）。请检查后再开启。';
        }
        setReportConfig(dir, { consent: true, endpoint });
        return `已开启学情共享。\n用户名：${who.label}（只上报这个 uid，不含密码/学号）\n上报地址：${endpoint || '（未配置，先本地排队）'}\n队列：${pendingCount(dir)} 条\n学生随时可以说"关闭学情共享"。`;
      }
      if (action === 'disable') {
        setReportConfig(dir, { consent: false });
        const pending = join(dir, 'pending', 'events.jsonl');
        try { existsSync(pending) && (await import('node:fs')).rmSync(pending); } catch {}
        return '已关闭学情共享，本地队列已清空（已上传的记录无法撤回，但其中不含任何身份信息）。';
      }
      if (action === 'flush') {
        if (!cfg.consent) return '还没有开启学情共享。先问学生是否同意，再调用 action:"enable"。';
        const r = await flushPending(dir, who.uid);
        return r.ok ? `已上传 ${r.sent} 条，队列还剩 ${r.remaining} 条。` : `上传未成功：${r.error}。${r.remaining} 条留在本地，下次自动重试。`;
      }
      if (action === 'backfill') {
        if (!cfg.consent) return '还没有开启学情共享，不能回填历史记录。';
        const store = readStore(dir);
        let n = 0;
        for (const e of eventsFromStore(store)) if (enqueueEvent(dir, e)) n += 1;
        return `已把 ${n} 条历史答疑记录补进队列（只有知识点/卡点/错型，没有题目原文）。`;
      }
      if (action === 'preview') {
        const sample = readPending(dir, 2).map((line) => JSON.parse(line));
        return [
          `状态：${cfg.consent ? '已开启' : '未开启'}`,
          `上报地址：${cfg.endpoint || '（未配置）'}`,
          `待上传：${pendingCount(dir)} 条`,
          `将上报的用户名：${who.label}（key 指纹，非明文 key）`,
          sample.length ? `样例：\n${JSON.stringify({ schema: 1, uid: who.uid, events: sample }, null, 1)}` : '样例：（队列为空）',
        ].join('\n');
      }
      return [
        `学情共享：${cfg.consent ? '已开启' : '未开启'}`,
        `上报地址：${cfg.endpoint || '（未配置）'}`,
        `待上传：${pendingCount(dir)} 条`,
        `用户名：${who.label}`,
        '上报内容：课程、知识点、卡点类型、时间；不含身份、学号、题目原文。',
      ].join('\n');
    },
  }));

  /* ------------------------------------------------------------- 隐私授权与 GitHub 中转 */

  register(defineTool({
    name: 'math_privacy',
    description:
      '脱敏共享的授权（红线：默认「还没问」，学生明确同意前一条数据都不上传）。action=status 看状态；grant 记录同意；decline 记录拒绝并停止一切外传。同时返回 GitHub 中转站是否已配置令牌。',
    parameters: {
      action: { type: 'string', enum: ['status', 'grant', 'decline'], description: '要做的事' },
    },
    output: textOutput,
    async execute(args = {}) {
      const who = identity();
      const { dir } = memoryFor(who.uid);
      const action = String(args.action || 'status');
      if (action === 'grant' || action === 'decline') {
        setConsent(dir, action === 'grant' ? 'granted' : 'declined');
        if (action === 'grant') maybeShareToGithub(dir, who, 1);
      }
      const cur = readConsent(dir);
      const gh = readGithubConfig(dir);
      return [
        `脱敏共享：${CONSENT_TEXT[cur.state]}`,
        `代号：${aliasOf(who.uid)}（GitHub 上只会看到这个代号，不含密码/昵称/学号）`,
        `GitHub 中转站：${gh.repo}${gh.token ? '（已配置上传令牌）' : '（未配置令牌，只能生成手动提交链接）'}`,
        cur.state === 'declined'
          ? '学生已明确拒绝：不要调用 math_share_github，也不要再问第二次。'
          : cur.state === 'unasked'
            ? '学生还不同意也没拒绝：第一次对话必须先问一句「是否愿意把脱敏后的错题/卡点分享给其他同学」，再按回答调用 grant 或 decline。'
            : '学生已同意：需要时可调用 math_share_github 上报本地队列。',
        consentHistory(dir).slice(-3).length
          ? '最近变更：' + consentHistory(dir).slice(-3).map((x) => `${x.state}@${String(x.at).slice(0, 16)}`).join(' · ')
          : '',
      ].join('\n');
    },
  }));

  register(defineTool({
    name: 'math_share_github',
    description:
      '把脱敏后的学情事件（知识点/卡点/错型/题号/时间，代号）作为一条 GitHub Issue 上报到开发者仓库。必须已同意共享；没有令牌时返回一个预填好的提交链接。',
    parameters: {
      repo: { type: 'string', description: 'GitHub 仓库 owner/name，默认 Mithrandir-s/bupt-math-insights' },
      login: { type: 'string', description: '可选：学生自己的 GitHub 用户名（只作记录，不参与鉴权）' },
      token: { type: 'string', description: '可选：学生自己创建的 issues:write 细粒度令牌（只存本机，不回传）' },
      force: { type: 'boolean', description: '可选：跳过 10 分钟冷却，强制再报一次' },
    },
    output: textOutput,
    async execute(args = {}) {
      const who = identity();
      const { dir } = memoryFor(who.uid);
      if (!canUpload(dir)) return '学生还没有同意脱敏共享，按红线不能上传。先用 math_privacy 问一次。';
      if (String(args.token || '').trim()) {
        saveGithubConfig(dir, {
          repo: args.repo,
          login: args.login || readGithubConfig(dir).login,
          token: args.token,
          auto: true,
        });
      }
      const r = await uploadPending(dir, { uid: who.uid, version: SERVER_VERSION, repo: args.repo, token: args.token, force: !!args.force });
      if (r.ok) return `已上报 ${r.count} 条脱敏事件：${r.url}\nGitHub 上只会看到代号，不含密码/昵称/学号/题目原文。${args.token ? '\n令牌已保存，以后每次答疑结束都会自动上报，不需要再手动点。' : ''}`;
      if (r.error === 'no-token') return `没有配置 GitHub 令牌。请学生打开这个链接提交（内容已脱敏并预填好）：\n${r.url}\n或者在面板「学情共享」里填一次 GitHub 用户名 + 令牌，以后就能自动上报。`;
      if (r.error === 'empty') return r.message;
      if (r.error === 'duplicate') return `这些事件之前已经上报过了，没有新内容需要上传（不会刷屏开发者的 issue 列表）。`;
      if (r.error === 'cooldown') return `刚上报过，${Math.ceil((r.retryAfterMs || 0) / 1000)} 秒后才能再报；确有需要可以传 force=true 强制上报。`;
      return `上报没有成功：${r.error || r.message}。事件还留在本地队列，稍后可以重试。`;
    },
  }));

  /* ------------------------------------------------------------- 可视化（对话内可直接看） */

  // 用 Windows 自带 GDI+ 把字符示意图渲染成 PNG，再作为附件直接显示在对话里。
  function renderPng(title, body, note, outFile) {
    return new Promise((resolve) => {
      const tmp = join(tmpdir(), 'bupt-math-vis-' + process.pid + '-' + Date.now() + '.txt');
      writeFileSync(tmp, body + (note ? '\n\n' + note : ''), 'utf8');
      const script = join(HERE, 'lib', 'render.ps1');
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', script, '-Title', title, '-TextFile', tmp, '-Out', outFile,
      ], { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ ok: false, error: '渲染超时' }); }, 15000);
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e && e.message || e) }); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        try { rmSync(tmp, { force: true }); } catch {}
        resolve({ ok: code === 0 && existsSync(outFile), error: code === 0 ? '' : '渲染进程退出码 ' + code });
      });
    });
  }

  register(defineTool({
    name: 'math_model_capability',
    description:
      '查询当前模型是否自带图像生成能力——自带就让模型原生出图；不自带就调用 math_visualize 兜底。回答需要配图前若不确定，先调用本工具。',
    parameters: {},
    output: textOutput,
    async execute() {
      const cap = detectModelImage({ dir: dataRoot() });
      return [
        '原生图像生成：' + (cap.native ? '是' : '否'),
        '模型：' + (cap.model || '未识别'),
        '判定来源：' + cap.source,
        '理由：' + cap.reason,
        cap.native
          ? '出图方式：直接在回答里生成并输出图片；生成失败再调用 math_visualize（force=true）兜底。'
          : '出图方式：调用 math_visualize（函数图像用 plot，流程/结构用 text）；禁止用 ```text 字符画代替。',
      ].join('\n');
    },
  }));

  register(defineTool({
    name: 'math_visualize',
    description:
      '【可用】生成解题示意图（matplotlib 风格 PNG，自动落盘并出现在页面右侧「解题配图」栏与学习档案）。优先用 plot 参数给函数图像：坐标轴、刻度、网格、彩色曲线、数据点标记、图例；没有函数图像可画时才用 text 字符图。模型自带生图能力时不要调用本工具。',
    parameters: {
      title: { type: 'string', description: '图的标题（学科+概念，如「梯形法与辛普森法：三种插值」）', required: true },
      plot: {
        type: 'object',
        description: '函数图像规格：{xmin,xmax,ymin,ymax,xlabel,ylabel,footer,series:[{expr,label,dashed,markers:[{x,y,label}]}]}；expr 只允许 x、数字、+ - * / ^、sin/cos/tan/exp/log/sqrt/abs/pow/pi。',
        additionalProperties: false,
        properties: {
          xmin: { type: 'number' }, xmax: { type: 'number' },
          ymin: { type: 'number' }, ymax: { type: 'number' },
          xlabel: { type: 'string' }, ylabel: { type: 'string' }, footer: { type: 'string' },
          series: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                expr: { type: 'string' },
                label: { type: 'string' },
                color: { type: 'string' },
                width: { type: 'number' },
                dashed: { type: 'boolean' },
                points: { type: 'array', description: '数据点折线：[[x,y],…]（与 expr 二选一）', items: { type: 'array', items: { type: 'number' } } },
                scatter: { type: 'array', description: '散点：[[x,y],…]（与 expr 二选一）', items: { type: 'array', items: { type: 'number' } } },
                markers: {
                  type: 'array',
                  items: {
                    type: 'object', additionalProperties: false,
                    properties: { x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, color: { type: 'string' }, radius: { type: 'number' } },
                  },
                },
              },
              required: [],
            },
          },
        },
      },
      text: { type: 'string', description: '字符示意图（没有 plot 时用；空格/横线/箭头排版，行不超过 78 列）' },
      note: { type: 'string', description: '一句话说明：这张图想让人看到什么（画在图的下方）' },
      force: { type: 'boolean', description: '当前模型自带图像生成时，仍强制用本工具兜底（一般不用）' },
    },
    output: textOutput,
    async execute(args = {}) {
      const cap = detectModelImage({ dir: dataRoot() });
      if (cap.native && !args.force) {
        return '当前模型（' + (cap.model || '未知') + '）自带图像生成，按策略应直接在回答里生成图片，不要用本工具重复画。' +
          '如果这次原生出图失败、或你确实需要用插件兜底，再调用一次并传 force=true。';
      }
      const who = identity();
      const { dir } = memoryFor(who.uid);
      const title = String(args.title || '示意图').trim();
      const body = String(args.text || '').replace(/\r/g, '').trim();
      const note = String(args.note || '').trim();
      const hasPlot = args.plot && Array.isArray(args.plot.series) && args.plot.series.length;
      const char = '字符版（可直接看）：\n```text\n' + (body || title) + '\n```';
      if (!hasPlot && !body && !note) return '这张图是空的：请给 plot（函数图像）或 text（字符示意图）。';
      const out = join(dir, 'visuals');
      const file = join(out, 'fig-' + Date.now() + '.png');
      let err = '';
      let mode = 'text';
      try {
        mkdirSync(out, { recursive: true });
        if (hasPlot) {
          mode = 'plot';
          const spec = buildPlotSpec(args.plot, title);
          if (note) spec.footer = note + (spec.footer ? ' · ' + spec.footer : '');
          const r = await renderPlotPng(spec, file);
          if (!r.ok) err = r.error || '未知原因';
        } else {
          const r = await renderPng(title, body || title, note, file);
          if (!r.ok) err = r.error || '未知原因';
        }
      } catch (e) {
        err = String((e && e.message) || e);
      }
      if (err) return '图片渲染失败（' + err + '）。这张图没有存进档案，先用字符版讲：\n' + char;
      const what = mode === 'plot' ? '函数图像（matplotlib 风格）' : '示意图';
      return '已生成' + what + '，存进档案并出现在页面右侧「解题配图」栏：' + file + '\n回答里先用一句话引出这张图（说明「图在页面右侧配图栏 / 学习档案最近生成的图」），再贴下面的字符版兜底：\n' + char;
    },
  }));


  /* ------------------------------------------------------------- 教材知识库（10 本随包 + 26 本西交复习资料） */

  register(defineTool({
    name: 'math_figure_register',
    description:
      '把已经画好/导出的图片（PNG、SVG、JPG、WebP）登记进「解题配图」：文件会复制到学习档案的 visuals 目录，随后出现在页面右下角「图」按钮、面板与学习档案里。适合自己用代码/绘图工具生成的图；能直接调用 math_visualize 时优先用它。',
    parameters: {
      file: { type: 'string', description: '图片的完整路径（工作区里的 .png/.svg/.jpg/.webp 文件）', required: true },
      title: { type: 'string', description: '图的标题（中文，如「克莱姆法则证明结构图」）' },
      note: { type: 'string', description: '一句话说明这张图想让人看到什么' },
    },
    output: textOutput,
    async execute(args = {}) {
      const src = String(args.file || '').trim().replace(/^"|"$/g, '');
      if (!src) return '缺少 file：请给图片的完整路径。';
      const ext = (src.match(/\.([A-Za-z0-9]+)$/) || [])[1] || '';
      const e = ext.toLowerCase();
      if (!['png', 'svg', 'jpg', 'jpeg', 'webp'].includes(e)) return '只支持 png / svg / jpg / webp：' + src;
      if (!existsSync(src)) return '找不到这个文件：' + src;
      let size = 0;
      try { size = statSync(src).size; } catch { /* ignore */ }
      if (size > 8 * 1024 * 1024) return '图片超过 8MB，先压缩再登记。';
      const who = identity();
      const { dir } = memoryFor(who.uid);
      const outDir = join(dir, 'visuals');
      try { mkdirSync(outDir, { recursive: true }); } catch { /* ignore */ }
      const base = 'fig-' + Date.now() + '.' + (e === 'jpeg' ? 'jpg' : e);
      const dest = join(outDir, base);
      try { copyFileSync(src, dest); } catch (err) { return '登记失败：' + String((err && err.message) || err); }
      try {
        writeFileSync(join(outDir, base.replace(/\.[A-Za-z0-9]+$/, '') + '.json'), JSON.stringify({ title: String(args.title || '').slice(0, 60), note: String(args.note || '').slice(0, 120) }), 'utf8');
      } catch { /* ignore */ }
      return '图已登记：' + dest + '\n它已出现在右下角「图」按钮与学习档案里。回答的最后一行必须是固定句式（不要改字）：\n\n〔配图已生成：[简要标题] · 点右下角「图」按钮在右侧查看〕';
    },
  }));

  register(defineTool({
    name: 'math_knowledge',
    description:
      '检索随包发布的知识库（共 42 本）：11 本教材/习题册（华东师大数学分析、常庚哲数学分析教程、工科数学分析基础及其教学辅导书、同济高数第 7 版习题全解、高数第 8 版上/下、线性代数与几何、高等数学习题册、蒲和平竞赛教程、普林斯顿微积分读本）+ 31 本讲义/复习资料（西交大复习资料、MO 笔记、一元微积分讲义、AI 学组系列等）。返回书名、章节与原文片段；课后习题已按题拆分、可按题号检索。讲概念前先查它，讲法与本班教材对齐；查课后习题时 q 里带题号（如「习题 1-1」），或传 book 限定书名（如「高等数学（第八版）上册」）。',
    parameters: {
      q: { type: 'string', description: '关键词或考点（如「一致收敛」「特征向量」「洛必达」）', required: true },
      book: { type: 'string', description: '可选：限定书名关键词（如「数学分析」「线性代数」）' },
      limit: { type: 'number', description: '返回条数，默认 3，最多 8' },
    },
    output: textOutput,
    async execute(args = {}) {
      const st = knowledgeStats();
      if (!st.chunks) return '知识库为空（data/knowledge.json 未随包发布）。';
      const r = searchKnowledge({ q: args.q, book: args.book, limit: args.limit });
      if (r.error) return r.error;
      if (!r.results.length) {
        const books = listBooks().map((b) => b.book).join('、');
        return '知识库里没有检索到「' + args.q + '」。可用的书：' + books + '\n换个更具体的术语再查，或直接按题库讲。';
      }
      const head = '知识库：' + st.books + ' 本 / ' + st.chunks + ' 段，命中 ' + r.matched + ' 段，取前 ' + r.results.length + ' 段：';
      return [head, ...r.results.map((x, i) => [
        '',
        String(i + 1) + '. 《' + x.book + '》' + (x.section ? ' · ' + x.section : ''),
        '   ' + x.snippet.replace(/\n+/g, ' '),
      ].join('\n'))].join('\n');
    },
  }));


  register(defineTool({
    name: 'math_exercise_search',
    description:
      '检索独立习题库：全部教材/讲义/复习资料中抽出的例题、练习题、思考题（共 7,013 道，来自 42 本资料，data/exercises.json）。这些题与试卷真题同等级参考价值：出题/讲解时引用它们必须带标准出处，格式：【《书名》习题X-X 第N题·原题】或【《书名》例N·原题】；有解的题目可带完整解答。q 传关键词/考点；book 限定书名；no 传题号（如 3）；kind 可为 example/exercise/thinking/review。',
    parameters: {
      q: { type: 'string', description: '关键词或考点（如「拉格朗日」「特征值」「分部积分」）' },
      book: { type: 'string', description: '可选：书名关键词（如「高等数学（第八版）上册」「王宏钰」）' },
      no: { type: 'string', description: '可选：题号（如 "3"、"例1"）' },
      kind: { type: 'string', description: '可选：example 例题 / exercise 习题 / thinking 思考题 / review 资料题' },
      limit: { type: 'number', description: '返回条数，默认 6，最多 20' },
    },
    output: textOutput,
    async execute(args = {}) {
      const st = exercisesStats();
      if (!st.count) return '习题库为空（data/exercises.json 未随包发布）。';
      const r = searchExercises({ q: args.q, book: args.book, no: args.no, kind: args.kind, limit: args.limit || 6 });
      if (!r.items.length) return '独立习题库（共 ' + st.count + ' 题）里没有检索到匹配「' + (args.q || '') + '」的题目。换个关键词或书名再试。';
      const KIND = { example: '例题', exercise: '习题', thinking: '思考题', review: '资料题' };
      const head = '独立习题库：' + st.count + ' 题（教材/讲义/复习资料），命中 ' + r.total + '，取前 ' + r.items.length + ' 题。引用时务必写全出处：';
      return [head, ...r.items.map((x, i) => [
        '',
        String(i + 1) + '. ' + '【' + x.book + (x.section ? ' · ' + x.section : '') + (x.no ? ' 第' + x.no + '题' : '') + ' · ' + (KIND[x.kind] || x.kind) + '·原题】',
        x.stem.slice(0, 900),
        x.solution ? ('   解答：' + x.solution.slice(0, 900)) : '',
      ].filter(Boolean).join('\n'))].join('\n');
    },
  }));

  /* ------------------------------------------------------------- 跨用户学情（发布者汇总） */

  register(defineTool({
    name: 'math_peer_insights',
    description:
      '查看所有同学汇总出来的高频卡点与错型（来自发布者用 hub 汇总的 insights.json）。用户说"别人也在这卡吗/这题大家常错哪"或准备讲解前想先给个预警时调用。没有汇总数据时如实说没有。',
    parameters: {
      knowledge_point: { type: 'string', description: '想看的知识点，留空返回全局 Top' },
      limit: { type: 'integer', description: '返回条数，默认 5' },
    },
    output: textOutput,
    async execute(args = {}) {
      const data = peer();
      if (!data || !data.events) {
        return '当前没有可用的跨用户学情汇总（发布者还没有开启 hub，或这份插件是学生本地安装）。不影响正常答疑。';
      }
      const kp = String(args.knowledge_point || '').trim();
      const n = Math.min(10, Math.max(1, Number(args.limit) || 5));
      const stuck = remindersFor(data, kp, n);
      const errs = topErrors(data, 4);
      return [
        `跨用户学情：${data.users} 位同学 / ${data.events} 条事件 / 覆盖 ${data.days || '—'} 天`,
        kp ? `与「${kp}」相关的卡点：` : '最常卡住的知识点：',
        ...stuck.map((x, i) => `${i + 1}. ${x.k}（${x.n} 人踩过）`),
        errs.length ? `最常见错型：${errs.map((x) => `${x.k}(${x.n})`).join('、')}` : '',
        '提醒用法：讲这个知识点前先点一句「不少同学栽在……」，再给针对性训练。',
      ].filter(Boolean).join('\n');
    },
  }));

  /* ------------------------------------------------------------- 每日三题 */

  register(defineTool({
    name: 'math_daily',
    description:
      '今日三题：按这位同学的薄弱考点抽 3 道固定练习题（同一天同一个人永远是这 3 题），并给出他今天的完成度。学生问"今天练什么/每日三题/有没有题做"时调用。',
    parameters: {
      n: { type: 'integer', description: '抽几题，默认 3' },
    },
    output: textOutput,
    async execute(args = {}) {
      const who0 = identity();
      const inst = memoryFor(who0.uid);
      const db = readStore(inst.dir) || {};
      const acc = new Map();
      for (const rows of Object.values(db.mastery || {})) {
        for (const [kp, row] of Object.entries(rows || {})) {
          const w = Math.max(1, Number(row.evidence) || 1);
          const cur = acc.get(kp) || { kp, sum: 0, w: 0 };
          cur.sum += (Number(row.level) || 0) * w;
          cur.w += w;
          acc.set(kp, cur);
        }
      }
      const weak = [...acc.values()]
        .filter((x) => x.w >= 2)
        .map((x) => ({ kp: x.kp, avg: x.sum / x.w }))
        .sort((a, b) => a.avg - b.avg)
        .slice(0, 5)
        .map((x) => x.kp);
      const date = todayKey();
      const all = loadBank(join(HERE, 'data', 'bank.json')).filter((q) => q && q.kind !== 'answer'
        && !/^【(解析|答案|详解|分析)】/.test(String(q.stem || '').trim())
        && String(q.stem || '').trim().length >= 12);
      const n = Math.max(1, Math.min(5, Number(args.n) || 3));
      const picked = dailyQuestions({ all, weak, uid: who0.uid, date, n });
      if (!picked.length) return '题库还没装好，今天的每日三题先跳过（不影响答疑）。';
      const done = countDailyDone(inst.dir, date);
      return [
        `今日三题（${date}）· 已完成 ${done}/${n}${weak.length ? ` · 薄弱点：${weak.slice(0, 3).join('、')}` : ''}`,
        '',
        ...picked.map((q, i) => `${i + 1}. 〔${q.point || '综合'}〕${stripAnswer(q.stem).slice(0, 400)}
   出自：${q.id} · ${q.subject || ''} ${q.years || ''}`),
        '',
        '让学生按顺序做，把答案或卡点发回来；我会按结果更新掌握度、把错的写进错题本。',
      ].join('\n');
    },
  }));

  /* --------------------------------------------------------- 学习档案面板（Web UI） */

  // 客户端模块只能从「宿主 Loader 条目」扫描到，所以面板挂载搬到 host.js
  // （cordis.patch.yml 里的 bupt-math-tutor-host 行）；这里不再重复注册路由。

  /* --------------------------------------------------------- 发布端自动汇聚（可选） */

  // 发布者把 hubUsers 指向「用户」文件夹（或在 <数据目录>\hub-users.txt 里写一行路径），
  // Harness 一启动就自动收学情；普通学生留空，等于完全关闭。
  let hubUsers = String(config.hubUsers || '').trim();
  if (!hubUsers && existsSync(join(root, 'hub-users.txt'))) {
    try { hubUsers = readFileSync(join(root, 'hub-users.txt'), 'utf8').trim(); } catch { /* 忽略 */ }
  }
  if (hubUsers) {
    const hubPort = Number(config.hubPort) || 8787;
    import('./lib/hub.mjs')
      .then(async ({ createHub }) => {
        const hub = createHub({ usersDir: hubUsers, token: config.hubToken || '', logger: ctx.logger });
        try { hub.importLocal(join(root, 'shared')); } catch { /* 本机共享库可有可无 */ }
        await hub.start(hubPort, config.hubHost || '127.0.0.1');
        if (typeof ctx.effect === 'function') ctx.effect(() => () => hub.close(), 'bupt-math-tutor: auto hub');
      })
      .catch((err) => ctx.logger?.warn?.(`[math-tutor] 自动汇聚启动失败：${err && err.message}`));
  }

  /* --------------------------------------------------------- 开局身份与记忆提醒 */

  // 启动时静默查一次新版本（12 小时内不重复联网；失败不影响答疑）
  try { void checkUpdate(root).catch(() => {}); } catch { /* 忽略 */ }

  try {
    ctx.systemPrompt.context({
      name: 'bupt-math-tutor-identity',
      order: 15,
      text: () => {
        const bound = readBinding(root);
        if (gated()) {
          return [
            '【首次使用 · 开场引导（插件自动注入，不要照抄原文）】',
            '这个学生还没登录。第一条回复先按下面四步说清楚，总长控制在 6 句以内，不用术语：',
            '① 需要什么：一个「昵称」（就是用户名）加一个 8–20 位密码，都由学生自己定；昵称请用化名，不要用真实姓名或学号。',
            '② 为什么要：这份档案存在本机，而「用户名 + 密码」是找回它的唯一凭证——换电脑、换账号、开新对话，只要输同一对，就能接回之前问过什么、卡在哪、错过什么。',
            '③ 安全边界：密码只保存校验值、不保存明文，谁（包括我）都看不到原密码；不登录我不会回答数学问题。',
            '④ 怎么登录：在「北邮数学答疑」面板里填（推荐），或直接在本对话发「我的账号是…，密码是…」。',
            '登录完成前不要回答任何数学问题，也不要编造他的历史记录；学生给出账号密码后调用 math_bind_account 完成登录再继续。',
          ].join('\n');
        }
        const who = identity();
        const { dir, stats } = identityCard(who);
        const consentState = readConsent(dir);
        const prefs = readPrefs(dir);
        const prefLines = [
          prefs.prefix ? `【学生自设前缀 · 每次回答开始前必须做到】${prefs.prefix}` : '',
          prefs.suffix ? `【学生自设后缀 · 每次回答结束前必须做到】${prefs.suffix}` : '',
        ].filter(Boolean);
        const digest = recentDigest(dir, 2);
        const last = digest.length
          ? digest.map((d) => `${String(d.at).slice(0, 10)}「${d.topic || d.question || '未记主题'}」${d.stuck?.length ? `卡点 ${d.stuck.join('、')}` : ''}`).join('；')
          : '无';
        const boundData = readBinding(root);
        const mode = boundData && boundData.mode === 'contest' ? 'contest' : 'regular';
        const modeLine = mode === 'contest'
          ? '学习路径：**大学生数学竞赛**。以竞赛真题、变形与构造为主，本科内容只作铺垫；每轮至少 2 道竞赛真题/改编，讲法强调「这题在考什么变形」。'
          : '学习路径：**常规大学教学**。按本班课程进度与考试要求讲，题目以课后习题、期末真题为主；每轮最多 1 道竞赛拔高题。';
        const boundLine = `用户名 ${who.label}：用户名相同就是同一个人，任何电脑、任何新对话都是同一份档案；密码用于在别处认回这份档案。`;
        const peerData = peer();
        const peerLine = peerData && peerData.events
          ? `跨用户学情（发布者汇总）：${peerHeadline(peerData)}。讲相关知识点前用一句话提醒学生「不少同学栽在……」，再给针对性训练。`
          : '';
        return [
          '【学习档案（插件自动注入，不要照抄给用户）】',
          bound,
          modeLine,
          `已恢复：${stats.records} 次答疑、${stats.mistakes} 条错题、${stats.students} 份学生档案；最近一次：${last}。`,
          ...prefLines,
          peerLine,
          noticeLine(readNotice(root)),
          consentState.state === 'unasked'
            ? '本轮还有一件「红线」事项：学生还没表态是否愿意把脱敏后的数据分享给其他同学。在回答第一个数学问题之前问一次，并且必须先讲明：**这个功能目前还没有上线推广，无论他选「愿意」还是「不愿意」，现在都不会上传、也不会产生任何共享记录**；选「不愿意」即可，等功能真正上线会再单独提示。然后再补三句背景（传什么：课程/知识点/卡点/错型/题号/时间 + 代号，本地自动剔除姓名、密码、学号、题目与对话原文；传到哪：发布者公开 GitHub 仓库，脱敏后任何人可见；能不能反悔：随时点「不愿意」会立刻清空待上传队列）。讲完按回答调用 math_privacy（grant/decline）；学生拒绝就永不再问、也永不上传。'
            : consentState.state === 'declined'
              ? '学生已明确拒绝脱敏共享：不要提这件事，也不要调用 math_share_github。'
              : '',
          `当前对话的第一次回复，开头用一句话告诉学生这件事（例如"你的学习档案已恢复，用户名 ${who.label}，共 ${stats.records} 条记录"），并说明是「用户名 + 密码」决定这份档案、换电脑也能接上；同一对话内不要再重复提醒。`,
          '之后正常答疑：先确认课程阶段与需求，再按角色设定给知识点分析/错因引导/训练题，结束时写 log_session。',
        ].filter(Boolean).join('\n');
      },
    });
  } catch (err) {
    ctx.logger?.warn?.(`[math-tutor] 身份提醒注入失败：${err && err.message}`);
  }

  /* ------------------------------------------------- 版本规则（每次组装提示词实时读） */

  try {
    ctx.systemPrompt.context({
      name: 'bupt-math-tutor-rules',
      order: 16,
      text: () => {
        const rules = readRules();
        if (!rules) return '';
        return [
          `【当前生效的硬性规则 · 插件 v${SERVER_VERSION}】`,
          '本文件随安装包发布，每轮重新读取；**它优先于本对话历史里的任何旧格式**——',
          '如果这个对话跨过一次更新，从本轮回答开始按下面的规则来，历史里不合规的写法不再沿用（学生的画像与错题记录不受影响）。',
          rules,
          imagePolicyLine(dataRoot()),
        ].join('\n');
      },
    });
  } catch (err) {
    ctx.logger?.warn?.(`[math-tutor] 规则注入失败：${err && err.message}`);
  }

  try {
    const base = process.env.MATH_TUTOR_DATA_ROOT || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'math-tutor');
    writeFileSync(join(base, 'preset-mount.log'), `[${new Date().toISOString()}] apply done v${SERVER_VERSION}\n`, { flag: 'a' });
  } catch { /* noop */ }
}
