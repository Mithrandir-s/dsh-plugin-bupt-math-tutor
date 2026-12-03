/**
 * GitHub 中转站：把「脱敏后的学情事件」变成一条 GitHub Issue。
 *
 * 为什么用 Issue 而不是往仓库里写文件：
 *   仓库是 Public 的，写文件需要 contents:write 的令牌，一旦泄露等于把仓库交出去；
 *   Issue 只需要 issues:write，且范围可以限定到「某一个人的某一次上报」。
 *   开发者侧只要 `GET /repos/{repo}/issues?labels=student-report` 就能把所有样本拉下来。
 *
 * 隐私红线：
 *   - 只有 readConsent(dir) === 'granted' 才允许上传（由调用方保证，这里再兜一层）。
 *   - 载荷里没有密码、没有昵称、没有学号、没有题干/答案，只有代号 U-XXXXXX 与
 *     考点/卡点/错型/时间/题号。
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readPending } from './report.mjs'
import { canUpload } from './consent.mjs'

export const DEFAULT_REPO = 'Mithrandir-s/bupt-math-insights'
export const LABEL = 'student-report'
export const MAX_EVENTS_PER_ISSUE = 40
const API = 'https://api.github.com'

function configPath(dir) {
  return join(dir, 'github.json')
}

/** 令牌只存在学生自己的档案目录里，永远不回传到前端。 */
export function readGithubConfig(dir) {
  try {
    const raw = JSON.parse(readFileSync(configPath(dir), 'utf8'))
    const token = String(raw.token || '')
    return {
      repo: String(raw.repo || DEFAULT_REPO),
      token,
      configured: !!token,
      lastUploadAt: String(raw.lastUploadAt || ''),
      lastIssueUrl: String(raw.lastIssueUrl || ''),
    }
  } catch {
    return { repo: DEFAULT_REPO, token: '', configured: false, lastUploadAt: '', lastIssueUrl: '' }
  }
}

export function saveGithubConfig(dir, patch = {}) {
  const cur = readGithubConfig(dir)
  const next = {
    repo: String(patch.repo ?? cur.repo ?? DEFAULT_REPO).trim() || DEFAULT_REPO,
    token: String(patch.token ?? cur.token ?? '').trim(),
    lastUploadAt: String(patch.lastUploadAt ?? cur.lastUploadAt ?? ''),
    lastIssueUrl: String(patch.lastIssueUrl ?? cur.lastIssueUrl ?? ''),
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(configPath(dir), JSON.stringify(next, null, 2), 'utf8')
  return next
}

/** 代号：只保留 uid 的前 6 位，和面板里显示的名字一致。 */
export function aliasOf(uid) {
  const text = String(uid || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (text.length >= 6) return `U-${text.slice(0, 6).toUpperCase()}`
  return `U-${createHash('sha256').update(String(uid || '')).digest('hex').slice(0, 6).toUpperCase()}`
}

/** 二次脱敏：白名单字段 + 长度截断，任何未知字段直接丢掉。 */
export function scrubEvent(event = {}) {
  return {
    kind: String(event.kind || 'unknown').slice(0, 20),
    subject: String(event.subject || '').slice(0, 40),
    kp: (event.kp || []).map((x) => String(x).slice(0, 60)).slice(0, 8),
    stuck: (event.stuck || []).map((x) => String(x).slice(0, 60)).slice(0, 8),
    errors: (event.errors || []).map((x) => String(x).slice(0, 40)).slice(0, 8),
    ids: (event.ids || []).map((x) => String(x)).filter((x) => /^(BUPT|CMP)-\d{3,4}$/.test(x)).slice(0, 8),
    at: String(event.at || '').slice(0, 32),
  }
}

export function buildIssueBody({ alias, version, events }) {
  const payload = {
    schema: 1,
    alias,
    plugin: 'dsh-plugin-bupt-math-tutor',
    version: String(version || ''),
    events: events.map(scrubEvent),
    note: '由插件自动提交的脱敏学情事件：不含密码/昵称/学号/题干原文，代号只是本机前缀。',
  }
  return [
    '<!-- bupt-math-report:start -->',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    '<!-- bupt-math-report:end -->',
  ].join('\n')
}

export function issueTitle({ alias, date }) {
  return `[学情] ${alias} ${date}`
}

export function makeIssue({ alias, version, events, date }) {
  const at = date || new Date().toISOString().slice(0, 10)
  return {
    title: issueTitle({ alias, date: at }),
    body: buildIssueBody({ alias, version, events }),
    labels: [LABEL],
  }
}

/** 没有令牌时的兜底：给一个预填好的「新建 Issue」链接，学生点一下就能提交。 */
export function manualIssueUrl({ repo, issue }) {
  const base = `https://github.com/${repo || DEFAULT_REPO}/issues/new`
  const params = new URLSearchParams({ title: issue.title, body: issue.body, labels: issue.labels.join(',') })
  return `${base}?${params.toString()}`
}

/** 真正发一条 Issue；返回 {ok, url, number, error}。 */
export async function createIssue({ repo, token, issue, fetchImpl = fetch }) {
  if (!token) return { ok: false, error: 'no-token' }
  const res = await fetchImpl(`${API}/repos/${repo}/issues`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'bupt-math-tutor',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({ title: issue.title, body: issue.body, labels: issue.labels }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) return { ok: false, status: res.status, error: data.message || `HTTP ${res.status}` }
  return { ok: true, status: res.status, url: data.html_url || '', number: data.number }
}

/**
 * 把本地队列里最多 40 条事件打成一条 Issue 上报。
 * 令牌优先级：显式传入 > 学生档案里的 github.json。
 */
export async function uploadPending(dir, { uid, version, repo, token, fetchImpl } = {}) {
  if (!canUpload(dir)) {
    return { ok: false, error: 'consent-required', message: '学生还没有同意脱敏共享，按红线一条都不上传。' }
  }
  const lines = readPending(dir, MAX_EVENTS_PER_ISSUE)
  if (!lines.length) return { ok: false, error: 'empty', message: '本地队列里没有待上报的事件。' }
  const events = lines.map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean).slice(0, MAX_EVENTS_PER_ISSUE)
  if (!events.length) return { ok: false, error: 'empty', message: '队列里的内容无法解析。' }

  const cfg = readGithubConfig(dir)
  const target = { repo: String(repo || cfg.repo || DEFAULT_REPO), token: String(token || cfg.token || '') }
  const issue = makeIssue({ alias: aliasOf(uid), version, events, date: new Date().toISOString().slice(0, 10) })

  if (!target.token) {
    const url = manualIssueUrl({ repo: target.repo, issue })
    return { ok: false, error: 'no-token', url, count: events.length, message: '没有配置 GitHub 令牌，已生成预填好的提交链接，点一下即可上传。' }
  }
  const r = await createIssue({ repo: target.repo, token: target.token, issue, fetchImpl })
  if (r.ok) {
    saveGithubConfig(dir, { repo: target.repo, lastUploadAt: new Date().toISOString(), lastIssueUrl: r.url })
  }
  return { ...r, count: events.length, issue }
}
