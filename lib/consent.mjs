/**
 * 脱敏学情共享的授权状态（红线：默认「未询问」，未明确同意前一条都不上传）。
 *
 * 唯一开关复用 report.json 的 consent 字段（面板「学情共享」开关就是它），
 * consent.json 只额外记录「明确拒绝」这件事，避免把「还没问」当成「不愿意」。
 *
 * 状态：unasked（还没问）/ granted（愿意）/ declined（明确不愿意，永不外传）
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { reportConfig, setReportConfig } from './report.mjs'

export const CONSENT_STATES = ['unasked', 'granted', 'declined']

export const CONSENT_TEXT = {
  unasked: '还没问过你',
  granted: '已同意：只把脱敏后的知识点/卡点/错型交给开发者',
  declined: '不同意：任何数据都不离开这台电脑',
}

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

export function setConsent(dir, state) {
  if (!CONSENT_STATES.includes(state)) throw new Error(`未知的授权状态：${state}`)
  mkdirSync(dir, { recursive: true })
  if (state === 'granted') {
    setReportConfig(dir, { consent: true })
  } else if (state === 'declined') {
    setReportConfig(dir, { consent: false })
  }
  const record = { state, at: new Date().toISOString() }
  writeFileSync(flagPath(dir), JSON.stringify(record, null, 2), 'utf8')
  return record
}

/** 未明确同意时，调用方必须据此拒绝上传。 */
export function canUpload(dir) {
  return readConsent(dir).state === 'granted'
}
