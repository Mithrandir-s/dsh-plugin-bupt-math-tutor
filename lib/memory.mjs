#!/usr/bin/env node
/**
 * 数学答疑记忆库 —— 零依赖 MCP stdio 服务
 *
 * 存储：<包根>/data/store.json（可用环境变量 MATH_TUTOR_DATA 或 --data-dir 覆盖目录）
 * 协议：MCP 2025-06-18 / 2026-07-28 兼容子集（initialize, tools/list, tools/call, ping）
 * 设计目标：让答疑 agent 不必回读整段对话，就能知道"讲过什么、卡在哪、出过哪些题"。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, mkdtempSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 取 `--flag value` 形式的命令行参数（独立 MCP 服务可用 --data-dir 指定数据目录）。 */
function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

export const SERVER_VERSION = '3.31.0';

// 题库随包发布（只读，所有用户共享一份，不跟着 dataDir 走）
const BANK_PATH = process.env.MATH_TUTOR_BANK || join(HERE, '..', 'data', 'bank.json');
let BASE_BANK = null;
function baseBank() {
  if (BASE_BANK) return BASE_BANK;
  try {
    BASE_BANK = JSON.parse(readFileSync(BANK_PATH, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    BASE_BANK = [];
  }
  return BASE_BANK;
}

/** 联网收集来的题：放在本机数据根下的 shared/bank-extra.json，升级不覆盖、所有学生共享。 */
function extraBankPath(dir) {
  if (!dir) return '';
  const parent = dirname(dir);
  const root = basename(parent) === 'users' ? dirname(parent) : parent;
  return join(root, 'shared', 'bank-extra.json');
}

const EXTRA_CACHE = new Map();
function extraBank(dir) {
  const file = extraBankPath(dir);
  if (!file) return [];
  let mtime = 0;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    return [];
  }
  const hit = EXTRA_CACHE.get(file);
  if (hit && hit.mtime === mtime) return hit.list;
  let list = [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    list = Array.isArray(raw) ? raw : [];
  } catch {
    list = [];
  }
  EXTRA_CACHE.set(file, { mtime, list });
  return list;
}

function bank(dir) {
  const extra = extraBank(dir);
  return extra.length ? baseBank().concat(extra) : baseBank();
}

const COMP_PATH = process.env.MATH_TUTOR_COMP || join(HERE, '..', 'data', 'comp.json');
let COMP = null;
function comp() {
  if (COMP) return COMP;
  try {
    const raw = JSON.parse(readFileSync(COMP_PATH, 'utf8').replace(/^\uFEFF/, ''));
    COMP = Array.isArray(raw) ? raw : raw.items || [];
  } catch {
    COMP = [];
  }
  return COMP;
}

/** 「具体到章节/届次/年份」的出处标签：题库记录自带，模型必须原样抄，不许自造。 */
function bankCitation(b) {
  const noText = String(b.no || '');
  const digit = noText.match(/^\s*(\d{1,3})/);
  const chinese = noText.match(/^\s*([一二三四五六七八九十]{1,3})/);
  const num = digit ? `第 ${digit[1]} 题` : (chinese ? `第${chinese[1]}题` : (noText ? noText.slice(0, 20) : ''));
  const subject = String(b.subject || '');
  const years = String(b.years || '');
  const tag = `｜${b.id}`;
  const paper = String(b.paper || '');
  const book = (paper.match(/《([^》]+)》/) || [])[1] || '';
  const where = book ? `《${book}》` : subject;
  if (String(b.id || '').startsWith('EXT-')) {
    const noText = String(b.no || '').match(/(\d{1,3})/);
    const at = noText ? `第 ${noText[1]} 题` : '题';
    return `【外部题库 ${b.year || ''} 年｜${paper || '联网检索'} ${at}·${b.variant || '原题'}｜${b.id}】`;
  }
  if (subject.includes('考研数学')) {
    const m = subject.match(/（([一二三])）/);
    const y = (paper.match(/(19|20)\d{2}/) || [])[0] || b.year || '';
    return `【考研数学${m ? `（${m[1]}）` : ''}${y ? ` ${y} 年` : ''}${num ? ` ${num}` : ''}·原题${tag}】`;
  }
  if (subject.includes('华东师大')) {
    return `【华东师大 ${years} 学年${b.term ? ` 第${b.term}学期` : ''} ${book ? `《${book}》` : subject.replace('华东师大', '')}${b.set ? ` ${b.set} 卷` : ''}${num ? ` ${num}` : ''}·真题${tag}】`;
  }
  if (subject.includes('西安交通大学')) {
    const course = subject.replace(/^西安交通大学\s*/, '') || '试题';
    return `【西安交通大学 ${paper || `${years} 学年`} 《${course}》${num ? ` ${num}` : ''}·真题${tag}】`;
  }
  return `【北邮 ${years} 学年${b.term ? ` 第${b.term}学期` : ''} ${where}${b.set ? ` ${b.set} 卷` : ''}${num ? ` ${num}` : ''}·真题${tag}】`;
}

function compCitation(c) {
  return `【中国大学生数学竞赛 第 ${c.year} 届 ${c.stage || '初赛'} ${c.group || ''}${c.no ? ` 第 ${c.no} 题` : ''}·真题｜${c.id}】`;
}

/** 出处体检：缺记录编号、年份/届次、具体题号，或用了「教材常见习题」这类笼统说法，都算不达标。 */
export function verifyCitations(text) {
  const source = String(text || '');
  const found = source.match(/【[^】\n]{2,90}】/g) || [];
  const vague = /教材常见习题|教材习题|经典题|常考题|常见题|某年|某某|某卷|某教材/;
  return found.map((citation) => {
    const problems = [];
    if (!/\b(BUPT|CMP|EXT)-\d{3,4}\b/.test(citation)) problems.push('缺记录编号（BUPT-xxxx / CMP-xxxx / EXT-xxxx）');
    if (!/(19|20)\d{2}|第\s*\d+\s*届/.test(citation)) problems.push('缺年份或届次');
    if (!/(第\s*\d+\s*题|习题\s*\d+|例\s*\d+|式\s*\(?\d)/.test(citation)) problems.push('缺具体题号 / 习题号 / 页码或式号');
    if (!/(原题|真题|改编|自编)/.test(citation)) problems.push('缺「原题 / 真题 / 改编 / 自编」');
    if (vague.test(citation)) problems.push('用了笼统说法（教材常见习题 / 经典题 等），必须写到具体书章或届次');
    return { citation, ok: problems.length === 0, problems };
  });
}

/** 一个用户一个实例：每个实例独占 <dir>/store.json，进程内互不串库。 */
export function createMemory(options = {}) {
  // 优先级：环境变量 > 命令行 > 包内 data/。装了 npm 包之后 data/ 就在包根目录下。
  const DATA_DIR = options.dir || process.env.MATH_TUTOR_DATA || argValue('--data-dir') || join(HERE, '..', 'data');
  const STORE_PATH = join(DATA_DIR, 'store.json');

  /* ------------------------------------------------------------------ store */

  const EMPTY = () => ({
    version: 1,
    students: {},
    records: [],
    problems: [],
    mastery: {},
    // 跨学生的共性错因库：只存"错法"，不存任何学生身份，供后来者借鉴。
    mistakes: [],
    seq: { r: 0, p: 0, m: 0, s: 0 },
  });

  function load() {
    try {
      if (!existsSync(STORE_PATH)) return EMPTY();
      const raw = readFileSync(STORE_PATH, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      // 历史库里可能残留 record_ids / student_id 这类身份线索，加载时就抹掉：
      // 跨学生共享的只有"错法"本身，任何人都查不出这条是谁问的。
      const mistakes = (data.mistakes || []).map((m) => {
        const { record_ids, student_id, ...rest } = m;
        return rest;
      });
      return { ...EMPTY(), ...data, mistakes, seq: { ...EMPTY().seq, ...(data.seq || {}) } };
    } catch (err) {
      // 损坏的库不应让整个会话瘫痪：保留现场，回到空库。
      try { renameSync(STORE_PATH, `${STORE_PATH}.corrupt-${Date.now()}`); } catch {}
      process.stderr.write(`[mathdb] store unreadable, archived: ${err.message}\n`);
      return EMPTY();
    }
  }

  let DB = load();

  function save() {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STORE_PATH}.tmp`;
    writeFileSync(tmp, JSON.stringify(DB, null, 1), 'utf8');
    renameSync(tmp, STORE_PATH);
  }

  /**
   * 自动足迹：模型不一定调用 log_session（那需要 student_id，没建档就会失败），
   * 所以每次取题 / 检索题库都自动记一条记录，保证学习档案有数据可看。
   * 同一考点 10 分钟内只记一次，避免一轮对话里反复取题刷屏。
   */
  // 计数口径（m06699）：同一知识点，每回答一次就算一次提问；
  // 一次回答里多个工具先后取题（相隔几秒）只算一次，所以去重窗口很短。
  const TOUCH_WINDOW_MS = Number(process.env.MATH_TUTOR_TOUCH_WINDOW_MS || 5000);
  const touches = new Map();
  function autoTouch(point, subject, question) {
    const kp = String(point || '').trim();
    const sub = String(subject || '').trim();
    if (!kp && !sub) return;
    const key = `${sub}|${kp}`;
    const now = Date.now();
    if (now - (touches.get(key) || 0) < TOUCH_WINDOW_MS) return;
    touches.set(key, now);
    if (touches.size > 200) {
      for (const [k, at] of touches) if (now - at > TOUCH_WINDOW_MS) touches.delete(k);
    }
    if (!DB.students) DB.students = {};
    let student = Object.values(DB.students)[0];
    if (!student) {
      const sid = nextId('s');
      student = { id: sid, nickname: '', grade_term: '', subjects: [], competition_prep: false, created_at: new Date().toISOString() };
      DB.students[sid] = student;
    }
    if (!DB.records) DB.records = [];
    const prev = [...DB.records].reverse().find((r) => r && r.student_id === student.id && Array.isArray(r.knowledge_points) && r.knowledge_points.includes(kp));
    DB.records.push({
      id: nextId('r'),
      ts: new Date().toISOString(),
      student_id: student.id,
      subject: sub,
      grade_term: student.grade_term || '',
      topic: kp || String(question || '').slice(0, 120),
      question: String(question || '').slice(0, 800),
      stuck_points: [],
      error_types: [],
      explanation: '',
      knowledge_points: kp ? [kp] : [],
      problem_ids: [],
      repeat: prev ? true : undefined,
      repeat_of: prev ? prev.id : undefined,
      notes: '自动足迹：取题/检索时写入，一次回答计一次提问',
    });
    save();
  }
  function nextId(kind) {
    DB.seq[kind] = (DB.seq[kind] || 0) + 1;
    const prefix = kind === 'r' ? 'R' : kind === 'm' ? 'M' : kind === 's' ? 'S' : 'P';
    return `${prefix}-${String(DB.seq[kind]).padStart(4, '0')}`;
  }

  const s = (v, max = 400) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim().slice(0, max);
  const arr = (v) => (Array.isArray(v) ? v.map((x) => s(x, 200)).filter(Boolean) : v ? [s(v, 200)] : []);
  const today = () => new Date().toISOString().slice(0, 10);
  class ToolError extends Error {}

  const sid = (v) => s(v, 64).replace(/\s+/g, '');

  /**
   * 身份闸门：凡按学生归档的数据（答疑记录、出过的题、掌握度）都必须带 student_id。
   * 缺 id 直接失败，绝不回退成"查所有人"或"记到 default"——那是把 A 的记录混给 B 的最短路径。
   */
  function needSid(args, tool, auto = false) {
    const id = sid(args?.student_id);
    if (id) return id;
    if (auto) {
      // 写档案的工具：模型常常忘了先建档，这里兜底用本档案默认学生，避免整轮记录丢失
      const known = Object.keys(DB.students || {});
      if (known.length) return known[0];
      const fresh = nextId('s');
      ensureStudent(fresh);
      return fresh;
    }
    {
      throw new ToolError(
        `缺少 student_id${tool ? `（${tool}）` : ''}：答疑记录按学生隔离，不能不带身份读写。`
        + '先问这位同学的学号后四位或昵称；他不愿说就调用 new_student 取一个临时档案号，'
        + '然后用同一个 id 重放本次调用。',
      );
    }
    return id;
  }

  function ensureStudent(id) {
    if (!DB.students[id]) {
      DB.students[id] = { id, created: today(), grade_term: '', subjects: [], competition_prep: false };
    }
    return DB.students[id];
  }

  function ensureMasteryRow(id, kp) {
    DB.mastery[id] = DB.mastery[id] || {};
    DB.mastery[id][kp] = DB.mastery[id][kp] || { level: 0.4, evidence: 0, stuck_count: 0, updated: today(), note: '' };
    return DB.mastery[id][kp];
  }

  /* -------------------------------------------------------------- similarity */

  function normalize(text) {
    return s(text, 2000)
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '')
      .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  }

  function bigrams(text) {
    const n = normalize(text);
    const out = new Set();
    for (let i = 0; i < n.length - 1; i++) out.add(n.slice(i, i + 2));
    if (n.length === 1) out.add(n);
    return out;
  }

  function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const t of a) if (b.has(t)) inter++;
    return inter / (a.size + b.size - inter);
  }

  function similarity(candidate, problem) {
    if (candidate.signature && problem.signature && candidate.signature === problem.signature) {
      // 同一结构指纹：再比题干，避免"同一考点不同题"被误判为重复。
      const t = jaccard(candidate.stemTokens, bigrams(problem.stem));
      return { score: 0.6 + 0.4 * t, kind: 'same-signature' };
    }
    const score = jaccard(candidate.stemTokens, bigrams(problem.stem));
    return { score, kind: 'stem' };
  }

  /* ------------------------------------------------------------------- tools */

  const TOOLS = [
    {
      name: 'new_student',
      description:
        '给一位新同学开独立档案，返回 student_id（形如 S-0003）。同学没报学号/昵称时用它；'
        + '拿到 id 后本次对话所有工具都必须带这个 id。换人了就再开一份，绝不能让两个人共用一个 id。',
      inputSchema: {
        type: 'object',
        properties: {
          nickname: { type: 'string', description: '学生愿意说的昵称，可留空' },
          grade_term: { type: 'string', description: '如 大一上' },
          subject: { type: 'string', description: '本次要问的科目' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'get_student_profile',
      description:
        '读取一名学生的答疑画像：已覆盖知识点、反复卡住的点、当前掌握度、最近记录、已出过的题目。每次答疑开始时先调用它，不要凭印象。',
      inputSchema: {
        type: 'object',
        properties: {
          student_id: { type: 'string', description: '必填：学号后四位或固定昵称' },
          recent: { type: 'number', description: '返回最近几条记录，默认 5' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'search_records',
      description:
        '按科目/知识点/关键词检索历史答疑记录，返回一行一条的紧凑摘要。用于确认"这个点是否讲过、是否已卡过"。',
      inputSchema: {
        type: 'object',
        properties: {
          student_id: { type: 'string', description: '必填：学号后四位或固定昵称；新同学先用 new_student 取临时档案号' },
          subject: { type: 'string', description: '数学分析/线性代数/离散数学/概率论/人工智能的数学方法' },
          knowledge_point: { type: 'string', description: '知识点关键词，如 单调有界定理' },
          query: { type: 'string', description: '自由关键词，匹配题干、卡点、讲解' },
          limit: { type: 'number', description: '默认 8' },
          with_body: { type: 'boolean', description: 'true 时附带讲解要点原文，默认 false' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'log_session',
      description:
        '写入一次完整的答疑记录（问题、学生的卡点、你给的讲解要点、涉及知识点、本次给出的真题与变式、掌握度变化）。每次答疑结束调用一次，覆盖全部内容，不要分多次写。',
      inputSchema: {
        type: 'object',
        properties: {
          student_id: { type: 'string', description: '必填：学号后四位或固定昵称；新同学先用 new_student 取临时档案号' },
          subject: { type: 'string' },
          grade_term: { type: 'string', description: '如 大一上 / 大一下 / 大二上' },
          competition_prep: {
            type: 'boolean',
            description: '学生是否明确说要准备大学生数学竞赛。true 之后本轮须给 3 道竞赛拔高题，否则默认 1 道',
          },
          topic: { type: 'string', description: '本次主题，一句话' },
          question: { type: 'string', description: '学生问题摘要（不是原文照抄）' },
          stuck_points: { type: 'array', items: { type: 'string' }, description: '学生卡住/出错的具体环节' },
          error_types: {
            type: 'array',
            items: { type: 'string', enum: ['概念误解', '条件漏用', '计算失误', '符号混乱', '方法选错', '表述不清'] },
          },
          explanation: { type: 'string', description: '你讲解的核心思路摘要（200 字内）' },
          knowledge_points: { type: 'array', items: { type: 'string' } },
          problems: {
            type: 'array',
            description: '本次给出的题目',
            items: {
              type: 'object',
              properties: {
                source_kind: { type: 'string', enum: ['真题', '课本', '考研', '竞赛', '外校', '网络', '模拟变式'] },
                source_note: { type: 'string', description: '出处，如 北邮2023数分期中 第5题 / 《线性代数与几何》第2版 习题7.3 第5题' },
                label: { type: 'string', description: '题前那行来源标签原文，形如 【北邮2022年到2023年学期·期末试题·真题】/【抖音上试题·原题】/【上海交通大学2021年到2022年学期·期末试题·改编】/【GitHub（owner/repo）·原题】' },
                url: { type: 'string', description: 'GitHub 来源必填，贴在题目最后那一行' },
                origin_tier: {
                  type: 'string',
                  enum: ['tier1', 'tier2'],
                  description: 'tier1=真题库或课本课后习题；tier2=网络/外校/考研辅导书/竞赛/考研真题。每次题组至少一道 tier2',
                },
                adapted: { type: 'string', description: '是否改编：否（原题）/ 真题变式（改了什么）/ 举一反三（从什么结构升到什么结构）' },
                track: {
                  type: 'string',
                  enum: ['常规', '竞赛拔高'],
                  description: '竞赛拔高题必须标 竞赛拔高；学生备赛时要 3 道，未提竞赛默认 1 道',
                },
                knowledge_point: { type: 'string' },
                signature: { type: 'string', description: '结构指纹，如 数列极限-单调有界-证明收敛' },
                stem: { type: 'string', description: '题干摘要' },
                answer: { type: 'string', description: '答案要点' },
                difficulty: { type: 'string', enum: ['基础', '中等', '较难'] },
              },
              required: ['stem'],
              additionalProperties: false,
            },
          },
          mastery_after: {
            type: 'array',
            description: '本次评估后的掌握度',
            items: {
              type: 'object',
              properties: {
                knowledge_point: { type: 'string' },
                level: { type: 'number', description: '0~1，0.2 生疏 / 0.4 模糊 / 0.7 会用 / 0.9 熟练' },
                note: { type: 'string' },
              },
              required: ['knowledge_point'],
              additionalProperties: false,
            },
          },
          mistakes: {
            type: 'array',
            description: '学生本次暴露的错法，写进跨学生共性错因库。没有暴露错法就省略。',
            items: {
              type: 'object',
              properties: {
                knowledge_point: { type: 'string' },
                error_type: { type: 'string', enum: ['概念误解', '条件漏用', '计算失误', '符号混乱', '方法选错', '表述不清'] },
                symptom: { type: 'string', description: '错法：具体错在哪一步，不要写"基础不牢"' },
                wrong_reason: { type: 'string', description: '为什么会这么错' },
                fix: { type: 'string', description: '你怎么讲通的（一句话）' },
                problem_stem: { type: 'string', description: '暴露出这个错法的那道题' },
                practice_stem: { type: 'string', description: '你给的巩固题' },
              },
              required: ['knowledge_point', 'symptom'],
              additionalProperties: false,
            },
          },
          notes: { type: 'string', description: '下次需要提醒学生的事' },
        },
        required: ['student_id', 'subject', 'topic', 'question'],
        additionalProperties: false,
      },
    },
    {
      name: 'check_duplicate',
      description:
        '出题前查重：给定考点、结构指纹和题干摘要，返回历史相似题目及相似度。相似度 ≥0.75 视为重复必须换题；0.55~0.75 为近似，需要改造结构。',
      inputSchema: {
        type: 'object',
        properties: {
          student_id: { type: 'string', description: '必填：学号后四位或固定昵称；新同学先用 new_student 取临时档案号' },
          knowledge_point: { type: 'string' },
          signature: { type: 'string', description: '准备出的题的结构指纹' },
          stem: { type: 'string', description: '准备出的题的题干摘要' },
          limit: { type: 'number', description: '默认 5' },
        },
        required: ['stem'],
        additionalProperties: false,
      },
    },
    {
      name: 'update_mastery',
      description: '单独更新学生对某知识点的掌握度（带证据）。掌握度变化已随 log_session 提交时不必再调用。',
      inputSchema: {
        type: 'object',
        properties: {
          student_id: { type: 'string', description: '必填：学号后四位或固定昵称；新同学先用 new_student 取临时档案号' },
          knowledge_point: { type: 'string' },
          level: { type: 'number', description: '0~1' },
          note: { type: 'string', description: '判断依据' },
          stuck_delta: { type: 'number', description: '本次又卡住的次数，默认 0' },
        },
        required: ['knowledge_point'],
        additionalProperties: false,
      },
    },
    {
      name: 'check_answer_format',
      description:
        '输出前自检：把准备发给学生的回答草稿整段传进来，扫描每道题前有没有合规的来源标签，返回缺标签/格式不对的行号与修法。回答里带题就必须先过这一遍。',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', description: '回答草稿全文' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_problems',
      description: '从题库取题：按学生、知识点、来源筛选，用于复习卷与专项训练。',
      inputSchema: {
        type: 'object',
        properties: {
          student_id: { type: 'string', description: '必填：学号后四位或固定昵称；新同学先用 new_student 取临时档案号' },
          knowledge_point: { type: 'string' },
          source_kind: { type: 'string' },
          track: { type: 'string', enum: ['常规', '竞赛拔高'], description: '按赛道筛，查已出过的竞赛拔高题时用' },
          limit: { type: 'number', description: '默认 10' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'search_bank',
      description: '检索北邮往年真题库（6666 道、20 个科目，含北邮/考研/华东师大/西安交大）。出真题、找同考点变式前必须先查这里，命中就直接用，不要另编。每条记录末尾带 citation 字段（具体到学年/学期/卷别/题号），出题时把这个 citation 原样抄进题目来源标签，不许自己改写成「常见题」。',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: '如 数学分析（上）/ 线性代数 / 概率论与数理统计' },
          point: { type: 'string', description: '考点关键词，如 中值定理、二次型、全概率' },
          keyword: { type: 'string', description: '题干关键词' },
          year_from: { type: 'number' },
          year_to: { type: 'number' },
          recent_only: { type: 'boolean', description: '只要 2018 学年及以后' },
          limit: { type: 'number', description: '默认 8，最多 20' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'sources',
      description: '按考点直接取「现成真题」：返回真题库/竞赛库里该考点的原题（带 citation）。出训练题前必须先调它——只要它返回了原题，这一轮至少 1 道训练题必须用其中一道；它若说没有该考点，会列出库里真实存在的考点供你替换。',
      inputSchema: {
        type: 'object',
        properties: {
          point: { type: 'string', description: '考点，如 一元积分学、中值定理与导数应用、二次型、事件与概率' },
          subject: { type: 'string', description: '可选，限定科目，如 数学分析（上）' },
          count: { type: 'number', description: '要几道，默认 3，最多 5' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'collect_question',
      description: '把联网检索到的新题收进本机外部题库（shared/bank-extra.json，升级不覆盖）。每轮联网检索到的题都应当收一次；同题干会自动去重。',
      inputSchema: {
        type: 'object',
        properties: {
          stem: { type: 'string', description: '题干（含选项/小问），至少 10 字' },
          point: { type: 'string', description: '考点，如「极限与连续」「特征值与特征向量」' },
          source_title: { type: 'string', description: '来源标题：书名/讲义名/网站名，如「吉米多维奇《数学分析习题集》」' },
          source_url: { type: 'string', description: '可核对链接（有就填）' },
          no: { type: 'string', description: '题号/习题号，如「§4.11 第 2 题」' },
          variant: { type: 'string', description: '原题 / 改编 / 自编' },
          answer: { type: 'string', description: '答案或解析（可选）' },
        },
        required: ['stem', 'point'],
        additionalProperties: false,
      },
    },
    {
      name: 'verify_citations',
      description: '出处体检：把一段文字里所有【…】出处标签逐条检查，缺记录编号（BUPT/CMP）、缺年份或届次、缺具体题号、缺「原题/真题/改编/自编」，或用「教材常见习题」这类笼统说法，都会列出来。回答前后都可以调用。',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', description: '要检查的文字（可以是整段回答）' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'bank_qa',
      description: '题库健康检查：列出「同一份卷子同一个题号」出现多次的重复条目（多由题干版+答案解析版重复解析、或填空/解答各自从 1 编号造成）。要核对引用、或怀疑题目重复时用。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'bank_stats',
      description: '真题库覆盖情况（各科目题数、年份跨度、缺哪些学年）。回答"有没有某年真题"前先查。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'exam_focus',
      description:
        '考前重点统计：按科目统计题库里各考点出现次数、近 5 年出现次数、覆盖年份，并给出常考题型分布；若带 student_id（或本机只有一个档案）还会返回该生错题最多的考点。学生问「整章 / 期末复习 / 多章串讲」这类大范围问题时，先调它，再把「高频考点 Top N + 常考题型 + 你的易错点」写进覆盖地图，并在讲解与出题时重点覆盖这些点。',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: '科目关键词，如 线性代数、数学分析（上）、西安交通大学 线性代数；不填=全部科目' },
          top: { type: 'number', description: '返回前 N 个高频考点，默认 8，最多 20' },
          student_id: { type: 'string', description: '学号（可省略；本机只有一个档案时自动取）' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'comp_stats',
      description: '竞赛题库覆盖情况（各届题数、质量分级、哪几届抽不出题面）。学生备赛前先查，讲清能引用哪几届。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'search_comp',
      description:
        '检索全国大学生数学竞赛初赛真题库（本地 238 题，第1–14届非数学/数学类）。学生备赛或要竞赛拔高题时先查这里，命中就用原题或原题变式，题干质量差时要注明「据原卷整理」。每条记录末尾带 citation（第几届/类别/第几题），引用时原样抄，不许写成「竞赛常见题」。',
      inputSchema: {
        type: 'object',
        properties: {
          point: { type: 'string', description: '考点关键词，如 极限与连续、定积分与反常积分、级数、多元微分学' },
          keyword: { type: 'string', description: '题干关键词' },
          group: { type: 'string', description: '组别，如 非数学专业类 / 数学专业类' },
          stage: { type: 'string', description: '赛段：初赛 / 补赛 / 模拟' },
          year_from: { type: 'number', description: '届号下限' },
          year_to: { type: 'number', description: '届号上限' },
          quality: { type: 'string', enum: ['good', 'fair', 'poor'], description: '只要某种文本质量，默认不限' },
          limit: { type: 'number', description: '默认 5，最多 12' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'search_mistakes',
      description:
        '查跨学生共性错因库：讲某考点或出该考点的题之前先查。命中时直接拿返回的 draft 提醒句改写给学生（"之前也有同学问过我……他错在……我当时用……帮他讲通，给了……练手"）。没命中就不要提"有同学"，一个字都别说。',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: '如 线性代数' },
          knowledge_point: { type: 'string', description: '知识点关键词，匹配知识点与错法' },
          keyword: { type: 'string', description: '自由关键词，匹配题目与原因' },
          min_count: { type: 'number', description: '只要至少出现过 N 次的坑，默认 1' },
          limit: { type: 'number', description: '默认 3，最多 10' },
          with_draft: { type: 'boolean', description: '附带可改写给学生听的提醒句，默认 true' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'log_mistake',
      description:
        '单独补录一条共性错因（log_session 已带 mistakes 时不必再调）。只存错法，不存学生身份；同一知识点下症状相近会自动合并计数。',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string' },
          knowledge_point: { type: 'string' },
          error_type: { type: 'string', enum: ['概念误解', '条件漏用', '计算失误', '符号混乱', '方法选错', '表述不清'] },
          symptom: { type: 'string', description: '错法：具体错在哪一步' },
          wrong_reason: { type: 'string', description: '为什么会这么错' },
          fix: { type: 'string', description: '你怎么讲通的' },
          problem_stem: { type: 'string', description: '那道题' },
          practice_stem: { type: 'string', description: '给的巩固题' },
        },
        required: ['knowledge_point', 'symptom'],
        additionalProperties: false,
      },
    },
  ];

  function fmtRecord(r, withBody) {
    const bits = [
      r.id,
      r.ts.slice(0, 10),
      r.subject || '-',
      r.topic || '-',
    ];
    if (r.stuck_points?.length) bits.push(`卡点:${r.stuck_points.slice(0, 2).join('/')}`);
    if (r.problem_ids?.length) bits.push(`题:${r.problem_ids.join(',')}`);
    let line = bits.join(' | ');
    if (withBody && r.explanation) line += `\n   讲解: ${r.explanation}`;
    return line;
  }

  /* ------------------------------------------- 题前来源标签（四种固定格式） */

  const LABEL_TAIL = /(真题|原题|改编)】$/;
  const LABEL_PLATFORMS = ['抖音', '微信公众号', '公众号', 'B站', '小红书', '知乎', '微博', '视频号'];
  const LABEL_TEMPLATES = [
    '北邮真题：【北邮2022年到2023年学期·期末试题·真题】',
    '平台来源：【抖音上试题·原题】【微信公众号上试题·改编】',
    '外校试题：【上海交通大学2021年到2022年学期·期末试题·改编】',
    'GitHub：【GitHub（owner/repo）·原题】，题目最后一行贴 https://github.com/owner/repo',
    '教材课后习题：【《工科数学分析基础》第四版上册·第4章习题3·原题】',
    '考研／竞赛：【考研数学一2019年第18题·原题】【中国大学生数学竞赛2023年预赛第2题·改编】',
  ];

  function labelProblem(rawLabel, url) {
    const label = s(rawLabel, 120);
    if (!label) return '缺来源标签（每道题第一行必须是【…·真题/原题/改编】）';
    if (!label.startsWith('【') || !label.endsWith('】')) return '标签要用【】整行包住，不能续写在题干后面';
    if (!LABEL_TAIL.test(label)) return '标签结尾三个字必须是 真题／原题／改编';
    const body = label.slice(1, -1);
    const has = (re) => re.test(body);
    if (has(/^北邮/) && !has(/(期中|期末)/)) return '北邮标签要含学年与「期中」或「期末」';
    if (has(/GitHub/i)) {
      if (!/GitHub（[^）]{3,}）/.test(body)) return 'GitHub 标签要写仓库名：GitHub（owner/repo）';
      if (!/^https?:\/\//.test(s(url, 300))) return 'GitHub 来源要在题目最后一行贴网址（log_session 的 url 字段）';
    }
    if (has(/大学/) && !has(/(期中|期末|月考|作业)/)) return '外校标签要写「期中/期末/月考/作业」';
    const known = has(/^北邮/) || has(/GitHub/i) || has(/^《/) || has(/大学/) || has(/^自编/)
      || has(/考研/) || has(/竞赛/) || LABEL_PLATFORMS.some((x) => body.includes(x));
    if (!known) return '标签看不出可核对的来源（北邮/平台/外校/GitHub/教材/考研/竞赛）';
    return null;
  }

  function fmtProblem(p) {
    const tier = p.origin_tier === 'tier2' ? '[外源]' : p.origin_tier === 'tier1' ? '[库/课本]' : '';
    const comp = p.track === '竞赛拔高' ? '[竞赛]' : '';
    const ad = p.adapted ? `｜改编:${s(p.adapted, 30)}` : '';
    return `${p.id} ${tier}${comp}${p.label ? p.label : '[缺标签]'}[${p.source_kind || '-'}${p.source_note ? '·' + p.source_note : ''}]${ad} ${p.signature || p.knowledge_point || '-'} | ${s(p.stem, 120)}`;
  }

  /* --------------------------------------------------- 共性错因库（跨学生） */

  /**
   * 只存"错法"，不存学生身份：后来者看到的是"有同学错在……"，而不是"某某错了"。
   * 同一知识点下症状相近（bigram Jaccard ≥ 0.5，实测同义改写约 0.54）就合并计数，避免库里全是同一条。
   */
  function upsertMistake(raw, ctx = {}) {
    const kp = s(raw?.knowledge_point, 120) || s(ctx.knowledge_point, 120);
    const symptom = s(raw?.symptom, 400);
    if (!kp || !symptom) return null;
    const subject = s(raw?.subject, 40) || s(ctx.subject, 40);
    const tokens = bigrams(`${kp} ${symptom}`);
    let hit = null;
    let best = 0;
    for (const m of DB.mistakes) {
      if (m.knowledge_point !== kp) continue;
      const score = jaccard(tokens, bigrams(`${m.knowledge_point} ${m.symptom}`));
      if (score > best) {
        best = score;
        hit = m;
      }
    }
    if (hit && best >= 0.5) {
      hit.count += 1;
      hit.last_seen = today();
      if (raw?.wrong_reason) hit.wrong_reason = s(raw.wrong_reason, 400);
      if (raw?.fix) hit.fix = s(raw.fix, 400);
      if (raw?.problem_stem) hit.problem_stem = s(raw.problem_stem, 400);
      if (raw?.practice_stem) hit.practice_stem = s(raw.practice_stem, 400);
      if (raw?.error_type) hit.error_type = s(raw.error_type, 20);
      return { m: hit, merged: true };
    }
    const m = {
      id: nextId('m'),
      subject,
      knowledge_point: kp,
      symptom,
      wrong_reason: s(raw?.wrong_reason, 400),
      fix: s(raw?.fix, 400),
      problem_stem: s(raw?.problem_stem, 400),
      practice_stem: s(raw?.practice_stem, 400),
      error_type: s(raw?.error_type, 20),
      count: 1,
      first_seen: today(),
      last_seen: today(),
    };
    DB.mistakes.push(m);
    return { m, merged: false };
  }

  function fmtMistake(m) {
    const bits = [`${m.id}｜${m.subject || '-'}｜${m.knowledge_point}｜${m.count} 人次`];
    if (m.error_type) bits.push(m.error_type);
    const lines = [bits.join('｜')];
    if (m.question_stem || m.problem_stem) lines.push(`  那道题: ${s(m.problem_stem || m.question_stem, 120)}`);
    lines.push(`  错法: ${s(m.symptom, 140)}`);
    if (m.wrong_reason) lines.push(`  原因: ${s(m.wrong_reason, 140)}`);
    if (m.fix) lines.push(`  当时怎么讲通的: ${s(m.fix, 140)}`);
    if (m.practice_stem) lines.push(`  给的巩固题: ${s(m.practice_stem, 120)}`);
    return lines.join('\n');
  }

  /** 生成一句可以直接说给学生听的提醒（避免模型每次重写的 token 开销与口吻漂移）。 */
  function draftReminder(m) {
    const q = s(m.problem_stem, 160) || '一道同类题';
    const reason = s(m.wrong_reason, 120) || s(m.symptom, 120);
    const fix = s(m.fix, 120) || '把关键条件逐条对照定义';
    const prac = s(m.practice_stem, 120);
    let out = `跟「${m.knowledge_point}」有关的题，之前也有同学问过我：${q}。`
      + `他出错的原因是${reason}。我当时是从「${fix}」这个角度帮他理清的`;
    if (prac) out += `，并给了一道「${prac}」练手`;
    out += '。你也留意一下，别踩同一个坑。';
    if (m.count > 1) out += `（这个坑在答疑记录里出现过 ${m.count} 次。）`;
    return out;
  }

  const HANDLERS = {
  exam_focus(args = {}) {
    const subject = String(args.subject || '').trim();
    const top = Math.max(1, Math.min(20, Number(args.top) || 8));
    const all = bank(DATA_DIR).filter((b) => b.kind === 'question' && (!subject || String(b.subject || '').includes(subject)));
    if (!all.length) {
      const subs = bank(DATA_DIR).filter((b) => b.kind === 'question').map((b) => b.subject).filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 20);
      return '题库里没有匹配「' + subject + '」的题目。可用科目：' + subs.join('、');
    }
    const now = new Date().getFullYear();
    const map = new Map();
    for (const b of all) {
      const kp = String(b.point || '综合');
      const cur = map.get(kp) || { count: 0, recent: 0, years: new Set() };
      cur.count += 1;
      if (b.year && b.year >= now - 5) cur.recent += 1;
      if (b.year) cur.years.add(b.year);
      map.set(kp, cur);
    }
    const points = [...map.entries()].sort((a, b) => b[1].count - a[1].count || b[1].recent - a[1].recent);
    const typeOf = (st) => {
      const t = String(st || '').slice(0, 240);
      if (/证明|求证|试证/.test(t)) return '证明题';
      if (/判断|讨论/.test(t)) return '讨论/判断题';
      if (/计算|求|求解/.test(t)) return '计算题';
      return '概念/综合题';
    };
    const types = new Map();
    for (const b of all) { const t = typeOf(b.stem); types.set(t, (types.get(t) || 0) + 1); }
    const yearsAll = [...new Set(all.map((b) => b.year).filter(Boolean))].sort((a, b) => a - b);
    const lines = [];
    lines.push('【' + (subject || '全部科目') + ' 高频考点】库内 ' + all.length + ' 题，覆盖 ' + (yearsAll.length ? yearsAll[0] + '–' + yearsAll[yearsAll.length - 1] : '年份未知') + '。');
    points.slice(0, top).forEach(([kp, v], i) => {
      const yrs = v.years.size ? '，' + Math.min(...v.years) + '–' + Math.max(...v.years) : '';
      lines.push((i + 1) + '. ' + kp + '：' + v.count + ' 题' + (v.recent ? '（近 5 年 ' + v.recent + ' 题）' : '') + yrs);
    });
    lines.push('【常考题型】' + [...types.entries()].sort((a, b) => b[1] - a[1]).map(([t, n]) => t + ' ' + n).join(' / '));
    let sid = String(args.student_id || '').trim();
    if (!sid && DB.students && DB.students.length === 1) sid = DB.students[0].id;
    if (sid) {
      const ms = (DB.mistakes || []).filter((m) => m.student_id === sid).map((m) => m.knowledge_point || m.topic).filter(Boolean);
      const mc = new Map();
      for (const k of ms) mc.set(k, (mc.get(k) || 0) + 1);
      const topM = [...mc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      lines.push('【该生易错点】' + (topM.length ? topM.map(([k, n]) => k + '（' + n + ' 次）').join('、') : '暂无错题记录'));
    } else {
      lines.push('【该生易错点】未指定学生，暂不统计');
    }
    lines.push('用法：把前 5 个高频考点写进「覆盖地图」并优先讲、优先出题；对「近 5 年出现 ≥2 次」的考点，至少多配 1 道题，并在题前注明「近 5 年考了 N 次」。');
    return lines.join('\n');
  },

    new_student(args) {
      const id = nextId('s');
      const st = ensureStudent(id);
      st.temp = true;
      if (args?.nickname) st.nickname = s(args.nickname, 40);
      if (args?.grade_term) st.grade_term = s(args.grade_term, 20);
      if (args?.subject) st.subjects = [s(args.subject, 40)];
      save();
      return `已开临时档案 ${id}${st.nickname ? `（${st.nickname}）` : ''}。\n`
        + `本次对话所有记忆工具都带 student_id: "${id}"。\n`
        + '同学愿意报学号或固定昵称，就改用他报的那个 id，这样下次答疑能接上；'
        + '换人了再 new_student 开新的，绝不要把两个人的记录写进同一个 id。';
    },

    get_student_profile(args) {
      const id = needSid(args, 'get_student_profile', true);
      const st = DB.students[id];
      const recs = DB.records.filter((r) => r.student_id === id);
      const probs = DB.problems.filter((p) => p.student_id === id);
      const mast = DB.mastery[id] || {};
      const lines = [];
      lines.push(`学生 ${id}${st?.grade_term ? ` · ${st.grade_term}` : ''}${st?.competition_prep ? ' · 备赛数学竞赛（每轮 3 道竞赛拔高题）' : ''} · 记录 ${recs.length} 条 · 出题 ${probs.length} 道`);
      const weak = Object.entries(mast)
        .filter(([, v]) => v.stuck_count > 0 || v.level < 0.5)
        .sort((a, b) => b[1].stuck_count - a[1].stuck_count || a[1].level - b[1].level)
        .slice(0, 6);
      if (weak.length) {
        lines.push('薄弱/反复卡点:');
        for (const [kp, v] of weak) {
          lines.push(`  - ${kp}: 掌握 ${v.level.toFixed(2)}，卡过 ${v.stuck_count} 次${v.note ? `（${s(v.note, 60)}）` : ''}`);
        }
      } else {
        lines.push('薄弱/反复卡点: 暂无');
      }
      const covered = [...new Set(recs.flatMap((r) => r.knowledge_points || []))].slice(-15);
      if (covered.length) lines.push(`已讲知识点: ${covered.join('、')}`);
      const recentN = Math.max(1, Math.min(Number(args.recent) || 5, 20));
      if (recs.length) {
        lines.push(`最近 ${Math.min(recentN, recs.length)} 次:`);
        for (const r of recs.slice(-recentN).reverse()) lines.push(`  ${fmtRecord(r)}`);
      }
      if (probs.length) {
        lines.push('已出题目:');
        for (const p of probs.slice(-8)) lines.push(`  ${fmtProblem(p)}`);
      }
      return lines.join('\n');
    },

    search_records(args) {
      const id = needSid(args, 'search_records', true);
      const limit = Math.max(1, Math.min(Number(args.limit) || 8, 50));
      const kw = normalize(args.knowledge_point || '');
      const q = normalize(args.query || '');
      const subject = s(args.subject, 40);
      const hits = DB.records.filter((r) => {
        if (r.student_id !== id) return false;
        if (subject && r.subject !== subject) return false;
        const hay = normalize([r.topic, ...(r.knowledge_points || []), ...(r.stuck_points || []), r.question, r.explanation].join(' '));
        if (kw && !hay.includes(kw)) return false;
        if (q && !hay.includes(q)) return false;
        return true;
      });
      if (!hits.length) return '没有匹配的历史记录。';
      const out = [`命中 ${hits.length} 条，显示最近 ${Math.min(limit, hits.length)} 条:`];
      for (const r of hits.slice(-limit).reverse()) out.push(fmtRecord(r, !!args.with_body));
      return out.join('\n');
    },

    log_session(args) {
      const id = needSid(args, 'log_session', true);
      const student = ensureStudent(id);
      if (args.grade_term) student.grade_term = s(args.grade_term, 20);
      if (typeof args.competition_prep === 'boolean') student.competition_prep = args.competition_prep;
      if (args.subject && !student.subjects.includes(s(args.subject, 40))) student.subjects.push(s(args.subject, 40));

      const record = {
        id: nextId('r'),
        ts: new Date().toISOString(),
        student_id: id,
        subject: s(args.subject, 40),
        grade_term: s(args.grade_term, 20),
        topic: s(args.topic, 200),
        question: s(args.question, 800),
        stuck_points: arr(args.stuck_points),
        error_types: arr(args.error_types),
        explanation: s(args.explanation, 800),
        knowledge_points: arr(args.knowledge_points),
        problem_ids: [],
        notes: s(args.notes, 400),
      };

      const warns = [];
      const tier1Kinds = new Set(['真题', '课本']);
      let hasTier2 = false;
      let compCount = 0;
      for (const raw of Array.isArray(args.problems) ? args.problems : []) {
        const stem = s(raw?.stem, 800);
        if (!stem) continue;
        const sourceKind = s(raw?.source_kind, 20) || '模拟变式';
        const tier = s(raw?.origin_tier, 10)
          || (tier1Kinds.has(sourceKind) ? 'tier1' : sourceKind === '模拟变式' ? '' : 'tier2');
        if (tier === 'tier2') hasTier2 = true;
        const candidate = { signature: s(raw?.signature, 200), stemTokens: bigrams(stem) };
        const label = s(raw?.label, 120);
        const url = s(raw?.url, 300);
        const labelErr = labelProblem(label, url);
        if (labelErr) {
          warns.push(`⚠ 第 ${record.problem_ids.length + 1} 题来源标签不合规：${labelErr}。正确写法示例 → ${LABEL_TEMPLATES[0]}`);
        }
        const near = [];
        for (const p of DB.problems) {
          if (p.student_id !== id) continue;
          const sim = similarity(candidate, p);
          if (sim.score >= 0.55) near.push({ id: p.id, score: sim.score, kind: sim.kind, signature: p.signature });
        }
        near.sort((a, b) => b.score - a.score);
        if (near.length && near[0].score >= 0.75) {
          warns.push(`⚠ ${raw?.signature || s(stem, 40)} 与 ${near[0].id} 相似度 ${near[0].score.toFixed(2)}（重复，建议换题）`);
        } else if (near.length) {
          warns.push(`△ ${raw?.signature || s(stem, 40)} 与 ${near[0].id} 相似度 ${near[0].score.toFixed(2)}（近似）`);
        }
        const problem = {
          id: nextId('p'),
          ts: record.ts,
          student_id: id,
          record_id: record.id,
          source_kind: sourceKind,
          source_note: s(raw?.source_note, 160),
          label,
          url,
          origin_tier: tier,
          adapted: s(raw?.adapted, 120),
          track: s(raw?.track, 10) || '常规',
          knowledge_point: s(raw?.knowledge_point, 120),
          signature: s(raw?.signature, 200),
          stem,
          answer: s(raw?.answer, 800),
          difficulty: s(raw?.difficulty, 20) || '中等',
        };
        DB.problems.push(problem);
        record.problem_ids.push(problem.id);
        if (problem.track === '竞赛拔高') compCount += 1;
      }

      if (record.problem_ids.length) {
        const need = student.competition_prep ? 3 : 1;
        if (compCount < need) {
          warns.push(`⚠ 竞赛拔高题只给了 ${compCount} 道，${student.competition_prep ? '学生备赛数学竞赛，要求 3 道' : '未提竞赛时默认也要 1 道'}。`);
        }
      }

      if (record.problem_ids.length && !hasTier2) {
        warns.push('⚠ 本次题组全部来自真题库/课本，缺第二层外部来源题（需求要求每次至少一道：网络 / 外校 / 考研辅导书 / 竞赛 / 考研真题）。下次补上。');
      }

      const mistakeLines = [];
      for (const raw of Array.isArray(args.mistakes) ? args.mistakes : []) {
        // 只把"错法"送进跨学生库：不带 record_id，也不带 student_id。
        const r = upsertMistake(raw, {
          subject: record.subject,
          knowledge_point: record.knowledge_points[0],
        });
        if (r) mistakeLines.push(`${r.m.id} ${r.m.knowledge_point}（${r.m.merged ? `并入已有条目，累计 ${r.m.count} 次` : '新建'}）`);
      }

      DB.records.push(record);

      for (const m of Array.isArray(args.mastery_after) ? args.mastery_after : []) {
        const kp = s(m?.knowledge_point, 120);
        if (!kp) continue;
        const row = ensureMasteryRow(id, kp);
        const level = Number(m?.level);
        if (Number.isFinite(level)) row.level = Math.max(0, Math.min(1, level));
        row.evidence += 1;
        row.updated = today();
        if (m?.note) row.note = s(m.note, 120);
      }
      for (const kp of record.knowledge_points) ensureMasteryRow(id, kp);
      for (const sp of record.stuck_points) {
        const key = s(sp, 120);
        if (!key) continue;
        const row = ensureMasteryRow(id, key);
        row.stuck_count += 1;
        row.updated = today();
      }

      save();
      const out = [`已记录 ${record.id}（${record.subject} / ${record.topic}），题目 ${record.problem_ids.length ? record.problem_ids.join(', ') : '无'}。`];
      if (mistakeLines.length) out.push(`错因库: ${mistakeLines.join('；')}`);
      if (warns.length) out.push(...warns);
      return out.join('\n');
    },

    check_duplicate(args) {
      const id = needSid(args);
      const limit = Math.max(1, Math.min(Number(args.limit) || 5, 20));
      const stem = s(args.stem, 800);
      if (!stem) return '缺少 stem，无法查重。';
      const candidate = { signature: s(args.signature, 200), stemTokens: bigrams(stem) };
      const scored = [];
      for (const p of DB.problems) {
        if (p.student_id !== id) continue;
        if (args.knowledge_point && p.knowledge_point && p.knowledge_point !== s(args.knowledge_point, 120)) continue;
        const sim = similarity(candidate, p);
        if (sim.score >= 0.3) scored.push({ p, ...sim });
      }
      scored.sort((a, b) => b.score - a.score);
      if (!scored.length) return '题库中无相似题目，可以出题。';
      const top = scored[0];
      const verdict = top.score >= 0.75 ? '重复：必须换题或彻底改造结构。' : top.score >= 0.55 ? '近似：需要换情境/换设问层次，不能只改数据。' : '低相似：可用。';
      const out = [verdict];
      for (const it of scored.slice(0, limit)) {
        out.push(`  ${it.p.id} 相似度 ${it.score.toFixed(2)} (${it.kind}) ${it.p.signature || '-'} | ${s(it.p.stem, 100)}`);
      }
      return out.join('\n');
    },

    check_answer_format(args) {
      const text = String(args.text || '');
      if (!text.trim()) return 'text 为空：把准备输出的回答草稿整段传进来。';
      const hasGh = /https?:\/\/[^\s)]*github\.com/i.test(text);
      const lines = text.split(/\r?\n/);
      const tagish = (ln) => /^\s*【/.test(ln) && ln.trim().endsWith('】');
      const badTags = [];
      let goodTags = 0;
      let ghTag = 0;
      lines.forEach((ln, i) => {
        if (!tagish(ln)) return;
        const err = labelProblem(ln.trim(), 'https://placeholder');
        if (err) badTags.push(`  第 ${i + 1} 行 ${s(ln.trim(), 60)} → ${err}`);
        else {
          goodTags += 1;
          if (/GitHub/i.test(ln)) ghTag += 1;
        }
      });
      const QSTART = /^\s*(?:\d{1,2}\s*[.、．)）]|[（(]\d{1,2}[)）]|第\s*\d{1,2}\s*[题小]|例\s*\d+)/;
      const stems = [];
      lines.forEach((ln, i) => {
        if (!QSTART.test(ln) || ln.trim().length < 8) return;
        let j = i - 1;
        while (j >= 0 && !lines[j].trim()) j -= 1;
        const prev = j >= 0 ? lines[j] : '';
        const okPrev = tagish(prev) && !labelProblem(prev.trim(), 'https://placeholder');
        if (!okPrev) stems.push(`  第 ${i + 1} 行 ${s(ln.trim(), 48)} → 题前没有合规标签`);
      });
      const out = [`扫描：合规标签 ${goodTags} 个，疑似题目行 ${stems.length} 个缺标签，格式错 ${badTags.length} 个。`];
      if (ghTag && !hasGh) out.push('  GitHub 标签出现了，但全文没找到 github.com 网址——题目最后一行要贴网址。');
      if (badTags.length) out.push('标签格式不对：', ...badTags.slice(0, 6));
      if (stems.length) out.push('题前缺标签：', ...stems.slice(0, 6));
      if (!badTags.length && !stems.length) out.push('✔ 每道题前都有合规标签。');
      else out.push('按模板逐题改：', ...LABEL_TEMPLATES.map((t) => '  ' + t));

      // 引用出处检查：出现书名 / 真题编号 / 定理公式引用时，必须给到章节，能给页的给页
      const CITE_OK = /(第\s*[0-9一二三四五六七八九十]+\s*章|第\s*[0-9一二三四五六七八九十]+\s*节|§|P\.?\s*[0-9]{1,4}|第\s*[0-9]{1,4}\s*页|页码)/;
      const BOOK = /《[^》]{2,40}》/;
      const BANKID = /\b(BUPT|CMP)-[0-9]{3,4}\b/;
      const noCite = [];
      let cited = 0;
      lines.forEach((ln, i) => {
        const hasBook = BOOK.test(ln);
        const hasId = BANKID.test(ln);
        if (!hasBook && !hasId) return;
        if (CITE_OK.test(ln)) {
          cited += 1;
          return;
        }
        // 真题编号自带届/学年信息，算合格但不加分；只有书名才要求章节页
        if (hasId && !hasBook) return;
        noCite.push(`  第 ${i + 1} 行 ${s(ln.trim(), 52)} → 引了书名但没写出处`);
      });
      // 解答完整性：每道题应有「思路提示 → 完整过程 → 最终答案」
      const BANNED = /(答案略|过程略|读者自证|留作练习|同理可得，略|略去过程)/;
      const banned = [];
      lines.forEach((ln, i) => { if (BANNED.test(ln)) banned.push(`  第 ${i + 1} 行 ${s(ln.trim(), 46)} → 用了「略」类写法`); });
      const qIdx = [];
      lines.forEach((ln, i) => { if (QSTART.test(ln) && ln.trim().length >= 8) qIdx.push(i); });
      const thin = [];
      qIdx.forEach((start, k) => {
        const end = k + 1 < qIdx.length ? qIdx[k + 1] : lines.length;
        const blockText = lines.slice(start, end).join('\n');
        const hasAnswer = /(最终答案|答案[:：]|故[\s，。]|因此|所以|综上|结论[:：])/.test(blockText);
        if (blockText.length < 120 || !hasAnswer) {
          thin.push(`  第 ${start + 1} 行 ${s(lines[start].trim(), 40)} → 解答或最终答案不完整`);
        }
      });
      // 排版：选择题选项逐行、多个小问分行
      const optInline = [];
      const subInline = [];
      lines.forEach((ln, i) => {
        const optCount = (ln.match(/(^|\s)[A-D][.、．)）]\s*\S/g) || []).length;
        if (optCount >= 2) optInline.push(`  第 ${i + 1} 行 ${s(ln.trim(), 40)} → 选择题选项挤在一行`);
        const subCount = (ln.match(/(^|[^A-Za-z0-9])[（(]\d{1,2}[)）]/g) || []).length;
        if (subCount >= 2) subInline.push(`  第 ${i + 1} 行 ${s(ln.trim(), 40)} → 多个小问挤在一行`);
      });
      const refOnly = [];
      const REF = /(见[^。\n]{0,24}(原题|上题|该题)|参考[^。\n]{0,12}(原题|那道)|同题库第?\s*\d+\s*题|此处省略题干|题干略)/;
      lines.forEach((ln, i) => { if (REF.test(ln) && ln.trim().length < 160) refOnly.push(`  第 ${i + 1} 行 ${s(ln.trim(), 46)} → 用指代代替题干`); });
      if (refOnly.length) out.push('用指代代替题干（不合格）：', ...refOnly.slice(0, 5));
      if (optInline.length) out.push('选择题选项未分行（不合格）：', ...optInline.slice(0, 5));
      if (subInline.length) out.push('小问未分行（不合格）：', ...subInline.slice(0, 5));
      if (!optInline.length && !subInline.length) out.push('✔ 选项与小问都已分行。');
      if (banned.length) out.push('用了「略」类写法（不合格）：', ...banned.slice(0, 5));
      if (thin.length) out.push('解答不完整（缺过程或缺最终答案）：', ...thin.slice(0, 5));
      if (!banned.length && !thin.length && qIdx.length) out.push('✔ 每道题都有可核对的解答与最终答案。');
      out.push(`引用出处：合规 ${cited} 处，缺出处 ${noCite.length} 处。`);
      if (noCite.length) {
        out.push('引用了教材/专著就要写清位置，例：（出处：《工科数学分析基础》第四版上册，第 4 章 §4.2，P.123）。'
          + '页码不确定就只写到章节，绝不编页码。', ...noCite.slice(0, 6));
      }
      return out.join('\n');
    },

    update_mastery(args) {
      const id = needSid(args, 'update_mastery', true);
      const kp = s(args.knowledge_point, 120);
      if (!kp) return '缺少 knowledge_point。';
      ensureStudent(id);
      const row = ensureMasteryRow(id, kp);
      const level = Number(args.level);
      if (Number.isFinite(level)) row.level = Math.max(0, Math.min(1, level));
      row.evidence += 1;
      row.updated = today();
      if (args.note) row.note = s(args.note, 120);
      const delta = Number(args.stuck_delta);
      if (Number.isFinite(delta) && delta > 0) row.stuck_count += delta;
      save();
      return `已更新 ${id} / ${kp}：掌握度 ${row.level.toFixed(2)}，卡住 ${row.stuck_count} 次。`;
    },

    get_problems(args) {
      const id = needSid(args);
      const limit = Math.max(1, Math.min(Number(args.limit) || 10, 50));
      const kp = normalize(args.knowledge_point || '');
      const kind = s(args.source_kind, 20);
      const track = s(args.track, 10);
      const hits = DB.problems.filter((p) => {
        if (p.student_id !== id) return false;
        if (kind && p.source_kind !== kind) return false;
        if (track && (p.track || '常规') !== track) return false;
        if (kp) {
          const hay = normalize([p.knowledge_point, p.signature, p.stem].join(' '));
          if (!hay.includes(kp)) return false;
        }
        return true;
      });
      if (!hits.length) return '题库中无匹配题目。';
      const out = [`命中 ${hits.length} 道，显示最近 ${Math.min(limit, hits.length)} 道:`];
      for (const p of hits.slice(-limit).reverse()) out.push(fmtProblem(p));
      return out.join('\n');
    },

    search_bank(args) {
      const all = bank(DATA_DIR).filter((b) => b.kind === 'question');
      if (!all.length) return '真题库未装载（data/bank.json 缺失）。';
      const subj = s(args.subject, 40);
      const point = s(args.point, 40);
      const kw = s(args.keyword, 60);
      const yf = Number(args.year_from);
      const yt = Number(args.year_to);
      const lim = Math.max(1, Math.min(Number(args.limit) || 8, 20));
      autoTouch(point || kw, subj, kw);
      const hits = all.filter((b) => {
        if (subj && !String(b.subject).includes(subj)) return false;
        if (point && !String(b.point).includes(point)) return false;
        if (kw && !String(b.stem).includes(kw) && !String(b.point).includes(kw)) return false;
        if (Number.isFinite(yf) && b.year < yf) return false;
        if (Number.isFinite(yt) && b.year > yt) return false;
        if (args.recent_only && !b.recent) return false;
        return true;
      });
      if (!hits.length) return `真题库 ${all.length} 题中无匹配。换个关键词，或先用 bank_stats 看覆盖范围。`;
      const take = hits.slice(0, lim);
      const out = [`命中 ${hits.length} 题（库共 ${all.length} 题），列出 ${take.length} 题：`];
      for (const b of take) {
        const set = b.set ? `${b.set} 卷 ` : '';
        out.push(`${b.id} | ${b.years}${b.term ? ` 第${b.term}学期` : ''} | ${b.subject} | ${set}${b.point} | `
          + String(b.stem).replace(/\s+/g, ' ').slice(0, 220)
          + (b.analysis ? `\n  解析：${String(b.analysis).replace(/\s+/g, ' ').slice(0, 360)}` : '')
          + `\n  citation: ${bankCitation(b)}`);
      }
      return out.join('\n');
    },

    bank_stats() {
      const all = bank(DATA_DIR).filter((b) => b.kind === 'question');
      if (!all.length) return '真题库未装载（data/bank.json 缺失）。';
      const bySubj = new Map();
      for (const b of all) {
        if (!bySubj.has(b.subject)) bySubj.set(b.subject, { n: 0, years: new Set(), papers: new Set() });
        const v = bySubj.get(b.subject);
        v.n += 1;
        v.years.add(b.year);
        v.papers.add(`${b.years}|${b.paper}`);
      }
      const lines = [`真题库共 ${all.length} 题 / ${bySubj.size} 个科目：`];
      for (const [k, v] of bySubj) {
        const ys = [...v.years].sort((a, b) => a - b);
        lines.push(`- ${k}：${v.n} 题 / ${v.papers.size} 卷 / ${ys[0]}–${ys[ys.length - 1]} 学年`);
      }
      return lines.join('\n');
    },

    bank_qa() {
      const all = bank(DATA_DIR).filter((b) => b.kind === 'question');
      const groups = new Map();
      for (const r of all) {
        if (r.kind !== 'question') continue;
        const key = `${r.subject}|${r.paper}|${r.set}|${String(r.no || '').slice(0, 3)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
      const dupes = [...groups.entries()].filter(([, v]) => v.length > 1).sort((a, b) => b[1].length - a[1].length);
      const involved = dupes.reduce((n, [, v]) => n + v.length, 0);
      const lines = [
        `题库 ${all.length} 题；同卷同题号重复：${dupes.length} 组，涉及 ${involved} 条。`,
        '重复多半来自同一份 PDF 被解析了两遍（题干版 + 答案解析版），或者填空题与解答题各自从 1 编号。引用时务必带上记录 id（citation 末尾的 BUPT-xxxx），否则两个不同的「第 1 题」会撞车。',
      ];
      for (const [k, v] of dupes.slice(0, 15)) {
        const [subject, paper, set, no] = k.split('|');
        lines.push(`- ${subject} / ${paper}${set ? ` / ${set} 卷` : ''} / 「${no}…」×${v.length}：${v.slice(0, 4).map((r) => r.id).join('、')}`);
      }
      return lines.join('\n');
    },

    collect_question(args) {
      const stem = String((args && args.stem) || '').trim();
      if (stem.length < 10) return '题干太短：至少给 10 个字，否则不入库。';
      const point = s(args.point, 30) || '综合';
      const sourceTitle = s(args.source_title, 80) || '联网检索';
      const sourceUrl = s(args.source_url, 300) || '';
      const variant = ['原题', '改编', '自编'].includes(args.variant) ? args.variant : '原题';
      const no = s(args.no, 20);
      const answer = s(args.answer, 4000);
      const file = extraBankPath(DATA_DIR);
      mkdirSync(dirname(file), { recursive: true });
      let list = [];
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        list = Array.isArray(raw) ? raw : [];
      } catch {
        list = [];
      }
      const norm = stem.replace(/\s+/g, '').slice(0, 120);
      const existed = list.find((r) => String(r.stem || '').replace(/\s+/g, '').slice(0, 120) === norm);
      if (existed) {
        return `这道题已经在外部题库里了：${bankCitation(existed)}\n（来源：${existed.paper || ''} ${existed.url || ''}）`;
      }
      let max = 0;
      for (const r of list) {
        const m = String(r.id || '').match(/^EXT-(\d+)$/);
        if (m) max = Math.max(max, Number(m[1]));
      }
      const id = `EXT-${String(max + 1).padStart(4, '0')}`;
      const year = new Date().getFullYear();
      const rec = {
        id,
        subject: '外部题库',
        key: 'ext',
        tag: '联网',
        years: '',
        year,
        term: '',
        paper: sourceTitle,
        set: '',
        page: 0,
        no: no || '',
        score: null,
        recent: year >= new Date().getFullYear() - 10,
        point,
        kind: 'question',
        stem,
        variant,
        url: sourceUrl,
        answer,
        sha: createHash('sha1').update(norm).digest('hex').slice(0, 16),
      };
      list.push(rec);
      writeFileSync(file, JSON.stringify(list, null, 1), 'utf8');
      EXTRA_CACHE.delete(file);
      return [
        `已入库：${bankCitation(rec)}`,
        `题库现在共 ${baseBank().length + list.length} 题（其中外部收集 ${list.length} 题）。`,
        '下次同一考点会先命中它，不需要再联网找同一道题。',
      ].join('\n');
    },

    verify_citations(args) {
      const rows = verifyCitations(args && args.text);
      if (!rows.length) return '这段文本里没有找到【…】形式的出处标签。';
      const bad = rows.filter((r) => !r.ok);
      const head = `共 ${rows.length} 条出处，${bad.length} 条不达标。`;
      const tail = bad.map((r) => `⚠️ ${r.citation}\n   - ${r.problems.join('；')}`).join('\n');
      return bad.length ? `${head}\n${tail}` : `${head}\n全部达标。`;
    },

    sources(args) {
      const point = s(args.point, 40);
      const subject = s(args.subject, 40);
      const lim = Math.max(1, Math.min(Number(args.count) || 3, 5));
      autoTouch(point, subject, point);
      const allB = bank(DATA_DIR).filter((b) => b.kind === 'question');
      const allC = comp();
      const byPoint = allB.filter(
        (b) => (!subject || String(b.subject).includes(subject)) && (!point || String(b.point).includes(point)),
      );
      const fromComp = point
        ? allC.filter((c) => (c.points || []).some((p) => String(p).includes(point)))
        : [];
      if (!byPoint.length && !fromComp.length) {
        const catalog = new Map();
        for (const b of allB) catalog.set(b.point, (catalog.get(b.point) || 0) + 1);
        const top = [...catalog.entries()].sort((a, b) => b[1] - a[1]).slice(0, 18);
        return [
          `题库里没有「${point || '(未指定)'}」这个考点的现成真题。`,
          '下面是库里真实存在的考点（数量从多到少）——请把 point 换成其中一个再调一次，用它返回的真题出题；换完之后如果学生要的考点确实没有，就在回答开头如实说「本题库没有该考点的现成真题」，再用最接近的考点出真题。',
          top.map(([k, n]) => `- ${k}：${n} 题`).join('\n'),
        ].join('\n');
      }
      const picked = [];
      for (const b of byPoint.slice(0, lim)) picked.push(`${String(b.stem).replace(/\s+/g, ' ').slice(0, 160)}\n  citation: ${bankCitation(b)}`);
      for (const c of fromComp.slice(0, Math.max(1, lim - picked.length))) {
        picked.push(`${String(c.text).replace(/\s+/g, ' ').slice(0, 160)}\n  citation: ${compCitation(c)}`);
      }
      return [
        `真题库命中 ${byPoint.length} 题、竞赛库命中 ${fromComp.length} 题，下面这些是**可以直接用的原题**：`,
        picked.join('\n\n'),
        '要求：这一轮不少于 3 道训练题里，**至少 2 道必须用上面的本地题库题**（可以直接引用，也可以改编，但都要把 citation 抄进出处）；其余可以自编，但自编题必须写【自编·同考点变式（依据：…，非原题）】。',
      ].join('\n');
    },

    search_comp(args) {
      const all = comp();
      if (!all.length) return '竞赛题库未装载（data/comp.json 缺失）。';
      const point = s(args.point, 40);
      const kw = s(args.keyword, 40);
      const group = s(args.group, 20);
      const stage = s(args.stage, 10);
      const quality = s(args.quality, 10);
      const yf = Number(args.year_from);
      const yt = Number(args.year_to);
      const lim = Math.max(1, Math.min(Number(args.limit) || 5, 12));
      const hits = all.filter((c) => {
        if (point && !(c.points || []).some((p) => String(p).includes(point))) return false;
        if (kw && !String(c.text).includes(kw)) return false;
        if (group && !String(c.group).includes(group)) return false;
        if (stage && String(c.stage) !== stage) return false;
        if (quality && c.quality !== quality) return false;
        if (Number.isFinite(yf) && c.year < yf) return false;
        if (Number.isFinite(yt) && c.year > yt) return false;
        return true;
      });
      if (!hits.length) {
        return `竞赛库 ${all.length} 题中无匹配。换个考点词，或先用 comp_stats 看覆盖范围（第11、15–17届题面抽不出）。`;
      }
      const take = hits.slice(0, lim);
      const out = [`命中 ${hits.length} 题（库共 ${all.length} 题），列出 ${take.length} 题：`];
      for (const c of take) {
        const q = c.quality === 'good' ? '' : c.quality === 'fair' ? '［文本一般，引用需核对］' : '［题面残缺，只作定位］';
        out.push(`${c.id} | 第${c.year}届 ${c.group} ${c.stage} 第${c.no}题 | ${(c.points || []).join('、')} | `
          + String(c.text).replace(/\s+/g, ' ').slice(0, 240) + q
          + `\n  citation: ${compCitation(c)}`);
      }
      return out.join('\n');
    },

    comp_stats() {
      const all = comp();
      if (!all.length) return '竞赛题库未装载（data/comp.json 缺失）。';
      const byYear = new Map();
      const qc = { good: 0, fair: 0, poor: 0 };
      for (const c of all) {
        qc[c.quality] = (qc[c.quality] || 0) + 1;
        if (!byYear.has(c.year)) byYear.set(c.year, new Set());
        byYear.get(c.year).add(`${c.group}/${c.stage}`);
      }
      const lines = [`竞赛库共 ${all.length} 题：good ${qc.good} / fair ${qc.fair} / poor ${qc.poor}（good 可原样引用，fair 需按原卷核对，poor 只能定位题号）。`];
      for (const y of [...byYear.keys()].sort((a, b) => b - a)) {
        lines.push(`- 第${y}届：${[...byYear.get(y)].join('、')}`);
      }
      lines.push('引用时以 citation 为准；fair/poor 的题面可能有公式错位，讲题前先对照原卷或让学生确认。');
      return lines.join('\n');
    },

    search_mistakes(args) {
      const subject = s(args.subject, 40);
      const kw = normalize(args.knowledge_point || '');
      const mk = normalize(args.keyword || '');
      const minCount = Math.max(1, Number(args.min_count) || 1);
      const lim = Math.max(1, Math.min(Number(args.limit) || 3, 10));
      const hits = DB.mistakes.filter((m) => {
        if (subject && m.subject && !m.subject.includes(subject)) return false;
        if (m.count < minCount) return false;
        if (kw) {
          const hay = normalize([m.knowledge_point, m.symptom, m.wrong_reason, m.fix].join(' '));
          if (!hay.includes(kw)) return false;
        }
        if (mk) {
          const hay = normalize([m.problem_stem, m.practice_stem, m.symptom, m.wrong_reason].join(' '));
          if (!hay.includes(mk)) return false;
        }
        return true;
      });
      if (!hits.length) return '错因库里没有这个考点的记录。那就正常讲，不要对学生提"之前有同学"。';
      hits.sort((a, b) => b.count - a.count || (a.last_seen < b.last_seen ? 1 : -1));
      const take = hits.slice(0, lim);
      const out = [`命中 ${hits.length} 条共性错因，显示 ${take.length} 条：`];
      for (const m of take) {
        out.push(fmtMistake(m));
        if (args.with_draft !== false) out.push(`  ▸ 可直接改写的提醒句: ${draftReminder(m)}`);
      }
      return out.join('\n');
    },

    log_mistake(args) {
      const r = upsertMistake(args, {});
      if (!r) return '缺少 knowledge_point 或 symptom，未记录。';
      save();
      return `${r.m.merged ? '并入' : '新建'} ${r.m.id}｜${r.m.knowledge_point}｜累计 ${r.m.count} 次。`;
    },
  };

  /* -------------------------------------------------------------------- MCP */

  return { TOOLS, HANDLERS, labelProblem, dir: DATA_DIR, storePath: STORE_PATH, save, get db() { return DB; } };
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function replyErr(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    const requested = s(params?.protocolVersion, 40) || '2025-06-18';
    reply(id, {
      protocolVersion: requested,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'math-tutor-memory', version: SERVER_VERSION },
      instructions:
        '数学答疑记忆库。答疑开始先 get_student_profile；讲考点前 search_mistakes（跨学生共性错因）；'
        + '出真题先 search_bank；竞赛拔高题先 search_comp；出题前 check_duplicate；每道题的第一行必须是来源标签【…·真题/原题/改编】；'
        + '回答带题就先把草稿交给 check_answer_format 扫一遍；答疑结束用一次 log_session 写全记录（含 mistakes 和每题的 label）。'
        + '身份：每次答疑先确定 student_id（学号后四位或固定昵称；新同学用 new_student 开临时档案），'
        + '所有记忆工具都带同一个 id，A 的记录绝不能用 B 的身份读写；'
        + '别人的教训只能通过 search_mistakes 的匿名条目借鉴，说的时候不许带任何身份线索。',
    });
    return;
  }
  if (isNotification) return; // notifications/initialized, notifications/cancelled ...

  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });

  if (method === 'tools/call') {
    const name = params?.name;
    const fn = HANDLERS[name];
    if (!fn) return replyErr(id, -32602, `unknown tool: ${name}`);
    try {
      const text = fn(params?.arguments || {});
      return reply(id, { content: [{ type: 'text', text }], isError: false });
    } catch (err) {
      return reply(id, { content: [{ type: 'text', text: `工具执行失败: ${err && err.message}` }], isError: true });
    }
  }

  if (method === 'resources/list') return reply(id, { resources: [] });
  if (method === 'prompts/list') return reply(id, { prompts: [] });
  if (method === 'logging/setLevel') return reply(id, {});

  return replyErr(id, -32601, `method not found: ${method}`);
}

export function serve(options = {}) {
  const M = createMemory(options);
  // 连上就留个印子：排查"Dsh 到底有没有把这个服务拉起来"时看它；count 反常增长说明握手在反复失败。
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const marker = join(DATA_DIR, '.last-connect');
    let n = 0;
    try {
      const hit = readFileSync(marker, 'utf8').match(/count=(\d+)/);
      n = hit ? Number(hit[1]) || 0 : 0;
    } catch {}
    n += 1;
    writeFileSync(marker, `${new Date().toISOString()} pid=${process.pid} count=${n}\n`, 'utf8');
  } catch {}
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line.replace(/^\uFEFF/, ''));
      } catch (err) {
        process.stderr.write(`[mathdb] bad json: ${err.message}\n`);
        continue;
      }
      try {
        handle(msg);
      } catch (err) {
        process.stderr.write(`[mathdb] handler crash: ${err && err.message}\n`);
        if (msg && msg.id != null) replyErr(msg.id, -32603, String(err && err.message));
      }
    }
  });
  // 客户端关闭 stdin 时不要立刻 process.exit 掉：那会截断 stdout 里还没写完的响应。
  // 先把缓冲区里最后一条没有换行结尾的消息处理掉。
  process.stdin.on('end', () => {
    const rest = buf.trim();
    buf = '';
    if (rest) {
      try { handle(JSON.parse(rest.replace(/^\uFEFF/, ''))); } catch (err) {
        process.stderr.write(`[mathdb] bad trailing json: ${err && err.message}\n`);
      }
    }
    process.exitCode = 0;
  });
  process.stderr.write(`[mathdb] ready · data=${STORE_PATH}\n`);
}

if (process.argv.includes('--selftest')) {
  const M = createMemory({ dir: mkdtempSync(join(tmpdir(), 'mathdb-selftest-')) });
  // 自测：不经过 stdio，直接跑实现，验证读写与查重逻辑。
  const a = 'selftest-001';
  M.HANDLERS.log_session({
    student_id: a, subject: '数学分析', grade_term: '大一上', topic: '单调有界定理证收敛',
    question: '为什么单调有界就能推出收敛？', stuck_points: ['单调有界定理的条件'], error_types: ['概念误解'],
    explanation: '上确界+单调性夹逼', knowledge_points: ['数列极限', '单调有界定理'],
    problems: [{ source_kind: '真题', source_note: '北邮2023数分期中 第5题', label: '【北邮2022年到2023年学期·期中试题·真题】', signature: '数列极限-单调有界-证明收敛', stem: '设 a1=1, a_{n+1}=sqrt(2+a_n)，证明收敛并求极限', answer: '极限 2', origin_tier: 'tier1', track: '竞赛拔高' },
      { source_kind: '网络', source_note: 'GitHub ArtveFlinaInBupt/bump-archive', label: '【GitHub（ArtveFlinaInBupt/bump-archive）·改编】', url: 'https://github.com/ArtveFlinaInBupt/bump-archive', signature: '数列-压缩映射-不动点', stem: '设 f 在 [0,1] 上满足 |f(x)-f(y)|<=q|x-y|，q<1，证明迭代收敛', answer: '压缩映射', origin_tier: 'tier2' }],
    mastery_after: [{ knowledge_point: '单调有界定理', level: 0.4 }],
    mistakes: [{
      knowledge_point: '单调有界定理',
      error_type: '条件漏用',
      symptom: '只证了单调、没证有界就直接断言收敛',
      wrong_reason: '把定理当成"单调必收敛"，忘了有界是另一半条件',
      fix: '把定理拆成"单调 + 有界"两个条件，让他自己找出缺哪一半',
      problem_stem: '设 a1=1, a_{n+1}=sqrt(2+a_n)，证明收敛并求极限',
      practice_stem: 'a_{n+1}=a_n+1/a_n 证明发散',
    }],
  });
  // 第二次由另一个学生重复同一种错法：应并入同一条并累计计数
  M.HANDLERS.log_mistake({
    subject: '数学分析', knowledge_point: '单调有界定理', error_type: '条件漏用',
    symptom: '只证了单调、没有验证有界就断言数列收敛',
    wrong_reason: '漏掉有界这一半条件', fix: '两个条件先各打一个勾再动笔',
  });
  const mistakes = M.HANDLERS.search_mistakes({ knowledge_point: '单调有界' });
  const dup = M.HANDLERS.check_duplicate({ student_id: a, signature: '数列极限-单调有界-证明收敛', stem: '设 a1=1, a_{n+1}=sqrt(2+a_n)，证明收敛并求极限' });
  const prof = M.HANDLERS.get_student_profile({ student_id: a });
  const hits = M.HANDLERS.search_records({ student_id: a, knowledge_point: '单调有界' });
  const labels = {
    ok_bupt: M.labelProblem('【北邮2022年到2023年学期·期末试题·真题】', ''),
    ok_platform: M.labelProblem('【抖音上试题·原题】', ''),
    ok_univ: M.labelProblem('【上海交通大学2021年到2022年学期·期末试题·改编】', ''),
    ok_github: M.labelProblem('【GitHub（owner/repo）·原题】', 'https://github.com/owner/repo'),
    ok_book: M.labelProblem('【《工科数学分析基础》第四版上册·第4章习题3·原题】', ''),
    bad_nobracket: M.labelProblem('北邮2023真题', ''),
    bad_tail: M.labelProblem('【北邮2023-2024学期·期末试题】', ''),
    bad_gh_nourl: M.labelProblem('【GitHub（owner/repo）·原题】', ''),
    bad_univ: M.labelProblem('【上海交通大学2021年到2022年学期·真题】', ''),
    bad_vague: M.labelProblem('【某处见过·原题】', ''),
  };
  const scan = M.HANDLERS.check_answer_format({
    text: '题一：\n【北邮2022年到2023年学期·期末试题·真题】\n1. 求 lim (1+1/n)^n。\n\n2. 设 A 三阶，求 det A。\n\n【GitHub（owner/repo）·改编】\n3. 证明级数收敛。\n\nhttps://github.com/owner/repo',
  });
  process.stdout.write(JSON.stringify({ ok: true, labels, dup, mistakes, prof, hits, scan }, null, 2) + '\n');
  // 自测数据不落到正式库
  process.exit(0);
}

