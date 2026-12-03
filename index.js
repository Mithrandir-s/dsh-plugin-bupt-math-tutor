/**
 * 北邮数学答疑 —— 宿主入口（Loader 根行 = 精确包名）。
 *
 * 为什么要有这个文件：DSH 的客户端模块注册表只认「Loader 根行名 == 包名」的条目，
 * 子路径行（如 <包名>/host）会被 resolveMeta 直接判成非 client row，client.js 永远
 * 进不了 __DSH_BOOT__，对话页/设置页/插件详情页里的面板因此不显示。
 * 所以这里只做一件事：把 web 面板（/__bupt-math/）挂到宿主 ctx.webServer 上，
 * 真正的工具/人格/记忆仍然由 cordis.patch.yml 里 preset 行引用的 ./preset.js 负责。
 */

export const name = 'bupt-math-tutor-host'

export { apply } from './host.js'
export { inject } from './host.js'
