/**
 * 模型图像能力判定：决定「让模型原生出图」还是「用插件自带的 math_visualize 兜底」。
 *
 * 判定顺序（先命中先用）：
 *   1. 显式覆盖：环境变量 MATH_TUTOR_IMAGE_CAPABILITY=on|off，或 <dataRoot>/config.json 的 modelImageCapability；
 *   2. 显式模型名：<dataRoot>/config.json 的 model 字段；
 *   3. 运行环境里的模型名（DSH_MODEL_ID / DSH_MODEL / ANTHROPIC_MODEL / OPENAI_MODEL / MODEL 等）；
 *   4. 都拿不到 → 视为「不自带」，走插件兜底（保守策略：宁可自己画，也不要承诺模型画）。
 *
 * 注意：这只是「能不能原生出图」的启发式判断——图像生成模型（gpt-image / dall-e / imagen /
 * gemini-*-image / seedream / qwen-image / flux / SD 等）视为自带；普通对话模型视为不自带。
 * 学生或老师可以用 MATH_TUTOR_IMAGE_CAPABILITY 强制指定，覆盖一切自动判断。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const NATIVE_PATTERNS = [
  /gpt-image/i, /dall[-_ ]?e/i, /imagen/i, /gemini[^ ]*image/i, /nano[-_ ]?banana/i,
  /seedream/i, /seededit/i, /qwen[-_ ]?image/i, /wanx/i, /flux/i, /stable[-_ ]?diffusion/i,
  /sdxl/i, /sd3/i, /grok[^ ]*image/i, /glm[^ ]*image/i, /cogview/i, /kolors/i,
  /recraft/i, /ideogram/i, /midjourney/i, /hunyuan[^ ]*image/i, /doubao[^ ]*image/i,
];

const MODEL_ENV_KEYS = [
  'MATH_TUTOR_CURRENT_MODEL',
  'DSH_MODEL_ID',
  'DSH_MODEL',
  'DEEPSEEK_MODEL',
  'ANTHROPIC_MODEL',
  'OPENAI_MODEL',
  'MODEL',
];

function readConfig(dir) {
  try {
    const f = join(dir, 'config.json');
    if (!existsSync(f)) return {};
    const j = JSON.parse(readFileSync(f, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

export function currentModelName(dir) {
  for (const k of MODEL_ENV_KEYS) {
    const v = String(process.env[k] || '').trim();
    if (v) return v;
  }
  const cfg = readConfig(dir || '');
  const m = String(cfg.model || '').trim();
  return m || '';
}

/**
 * @param {{dir?:string, model?:string, override?:string}} [opts]
 * @returns {{native:boolean, model:string, source:string, reason:string}}
 */
export function detectModelImage(opts = {}) {
  const dir = opts.dir || '';
  const cfg = readConfig(dir);
  const override = String(opts.override || process.env.MATH_TUTOR_IMAGE_CAPABILITY || cfg.modelImageCapability || '').trim().toLowerCase();
  const model = String(opts.model || cfg.model || currentModelName(dir) || '').trim();

  if (override === 'on' || override === 'yes' || override === 'true' || override === 'native') {
    return { native: true, model, source: 'override', reason: '显式指定：模型自带图像生成' };
  }
  if (override === 'off' || override === 'no' || override === 'false' || override === 'fallback') {
    return { native: false, model, source: 'override', reason: '显式指定：使用插件自带 math_visualize' };
  }
  if (!model) {
    return { native: false, model: '', source: 'unknown', reason: '拿不到当前模型名，按「不自带」处理，使用插件兜底' };
  }
  for (const re of NATIVE_PATTERNS) {
    if (re.test(model)) {
      return { native: true, model, source: 'pattern', reason: '模型名命中图像生成模型：' + model };
    }
  }
  return { native: false, model, source: 'pattern', reason: '模型名未命中图像生成模型，使用插件兜底：' + model };
}

/** 注入上下文/提示词的一行策略说明 */
export function imagePolicyLine(dir) {
  const cap = detectModelImage({ dir });
  const head = cap.native ? '【出图策略】当前模型自带图像生成' : '【出图策略】当前模型不自带图像生成';
  const body = cap.native
    ? '：直接在回答里生成并输出图片，不要调用 math_visualize 重复画；若生成失败，再调用 math_visualize（force=true）兜底。'
    : '：必须调用 math_visualize 出图（函数图像用 plot，流程/结构用 text），不要用 ```text 字符画代替；图会出现在右侧「解题配图」栏。';
  return head + '（' + (cap.model || '未知模型') + '）' + body;
}
