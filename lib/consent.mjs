/**
 * 脱敏学情共享的授权状态（红线：默认「未询问」，未明确同意前一条都不上传）。
 *
 * 唯一开关复用 report.json 的 consent 字段（面板「学情共享」开关就是它），
 * consent.json 额外记录「明确拒绝」与变更历史，避免把「还没问」当成「不愿意」。
 *
 * 状态：unasked（还没问）/ granted（愿意）/ declined（明确不愿意，永不外传）
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { reportConfig, setReportConfig, clearPending } from './report.mjs'

export const CONSENT_STATES = ['unasked', 'granted', 'declined']

export const CONSENT_TEXT = {
  unasked: '还没问过你（默认：所有记录只留在本机）',
  granted: '已同意（但该功能暂未上线：目前不会真的上传任何记录）',
  declined: '不同意：任何数据都不离开这台电脑，待上传队列已清空',
}

/** 面向学生的完整说明：功能未上线时，选什么都不会产生记录。 */
export const CONSENT_NOTICE = [
  '脱敏共享目前还没有上线推广：无论你选「愿意」还是「不愿意」，现在都不会上传、也不会产生任何共享记录。',
  '选「不愿意」即可；等这个功能真正上线时，会再单独提示你一次，届时再由你决定。',
  '答疑、学习档案、跨设备找回这三件事不受影响。',
].join('')

const MAX_HISTORY = 20

function flagPath(dir) {
  return join(dir, 'consent.json')
}

function readFlag(dir) {
  try {
    return JSON.parse(readFileSync(flagPath(dir), 'utf8'))
  } catch {
    return null
  }
}

export function readConsent(dir) {
  if (reportConfig(dir).consent) return { state: 'granted', at: String(readFlag(dir)?.at || '') }
  const flag = readFlag(dir)
  if (flag && flag.state === 'declined') return { state: 'declined', at: String(flag.at || '') }
  return { state: 'unasked', at: '' }
}

/** 最近 20 次授权/撤回的时间线，供学生自己核对「我说过什么」。 */
export function consentHistory(dir) {
  const flag = readFlag(dir)
  if (Array.isArray(flag?.history)) return flag.history.slice(-MAX_HISTORY)
  if (flag?.state) return [{ state: flag.state, at: String(flag.at || '') }]
  return []
}

export function setConsent(dir, state) {
  if (!CONSENT_STATES.includes(state)) throw new Error(`未知的授权状态：${state}`)
  mkdirSync(dir, { recursive: true })
  const at = new Date().toISOString()
  if (state === 'granted') {
    setReportConfig(dir, { consent: true })
  } else if (state === 'declined') {
    setReportConfig(dir, { consent: false })
    // 红线：撤回同意时把本地待上传队列一并清空，别留着将来「不小心」传出去。
    clearPending(dir)
  }
  const history = consentHistory(dir).concat([{ state, at }]).slice(-MAX_HISTORY)
  const record = { state, at, history }
  writeFileSync(flagPath(dir), JSON.stringify(record, null, 2), 'utf8')
  return record
}

/** 未明确同意时，调用方必须据此拒绝上传。 */
export function canUpload(dir) {
  return readConsent(dir).state === 'granted'
}
