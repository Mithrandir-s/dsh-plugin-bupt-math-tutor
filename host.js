/**
 * 宿主层入口（root Loader 条目）。
 *
 * 为什么需要它：DSH 的客户端模块系统（@deepseek-ai/dsh-client-modules）扫描的是
 * 「宿主 Loader 里、包清单声明了 dsh.client 的条目」。只把本包放进 agent preset
 * 的 plugins 里时，条目是 preset 内的子条目，页面启动图里没有它，于是
 * 学习档案面板（conversation.view / settings.section / plugins.bundle.config）
 * 永远不会出现。billion-context 的做法与本行相同：在 dsh.bundle.patch.yml 里
 * 插一个宿主行（bili-native），客户端模块才会被编进 __DSH_BOOT__ 并挂在
 * /plugins/<包名>/client.js。
 *
 * 本文件只负责「界面所需的宿主能力」：学习档案页、版本检查、登录卡的后端。
 * 答疑工具本身仍在 index.js 里，由 preset 作用域注册（那里才有 agent 上下文）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path';

import { createDashboard } from './lib/dashboard.mjs';
import { readBinding, bindAccount } from './lib/binding.mjs';
import { createIdentityResolver } from './lib/identity.mjs';
import { createMemory } from './lib/memory.mjs';
import { ensureUser, snapshotStore, dataRoot } from './lib/userdata.mjs';
import { peerStatsPath, loadPeerInsights } from './lib/insights.mjs';
import { reportConfig, enqueueEvent, flushPending } from './lib/report.mjs';
import { registerBinding } from './lib/sync.mjs';

export const name = 'bupt-math-tutor-host';
export const inject = ['webServer'];

/** 版本号与包清单保持一致（升级时只改这一处，测试会校验）。 */
export function readServerVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

export function apply(ctx, config = {}) {
  const root = dataRoot(config);
  const syncEndpoint = String(config.syncEndpoint || process.env.MATH_TUTOR_SYNC_ENDPOINT || '').trim();
  const identity = createIdentityResolver({ identity: config.identity, identityEnv: config.identityEnv });
  const peerPath = peerStatsPath(config, root);
  const peer = () => loadPeerInsights(peerPath);

  // 每个 uid 一份记忆库实例；面板第一次访问某个用户时才创建目录。
  const instances = new Map();
  const memoryFor = (uid) => {
    const key = String(uid);
    const hit = instances.get(key);
    if (hit) return hit;
    const res = identity();
    const dir = ensureUser(root, key, [join(root, 'store.json')]);
    const inst = { dir, mem: createMemory({ dir }), label: res.label };
    instances.set(key, inst);
    return inst;
  };

  const mount = (webServer) => {
    try {
      const dashboard = createDashboard({
        identity,
        memoryFor,
        dataRoot: () => root,
        root: () => root,
        version: config.version || readServerVersion(),
        peer,
        syncEndpoint,
        binding: () => readBinding(root),
        onBind: async ({ username, password, mode } = {}) => {
          const data = bindAccount(root, { username, password, mode });
          instances.clear();
          if (!syncEndpoint) return { ok: true, label: data.name, masked: data.name, mode: data.mode, sync: 'off' };
          const reg = await registerBinding({
            endpoint: syncEndpoint,
            uid: data.uid,
            verifier: data.verifier,
            name: data.name,
          }).catch((error) => ({ ok: false, status: 0, error: String(error?.message || error) }));
          return {
            ok: reg?.ok !== false,
            label: data.name,
            masked: data.name,
            mode: data.mode,
            sync: reg?.ok === false ? 'error' : 'on',
            error: reg?.ok === false ? reg.error || '登录服务暂不可用' : undefined,
          };
        },
        onQuiz: ({ uid, kp, ids, subject }) => {
          const inst = memoryFor(uid);
          snapshotStore(inst.dir);
          enqueueEvent(inst.dir, { kind: 'quiz', subject, kp: kp ? [kp] : [], ids });
          const cfg = reportConfig(inst.dir);
          if (cfg.consent && cfg.endpoint) flushPending(inst.dir, uid, { endpoint: cfg.endpoint }).catch(() => {});
        },
      });
      if (!dashboard || typeof dashboard.mount !== 'function') {
        ctx.logger?.warn?.('[math-tutor] 学习档案面板：dashboard 未就绪');
        return undefined;
      }
      const dispose = dashboard.mount(webServer);
      ctx.logger?.info?.(`[math-tutor] 学习档案面板已挂载：${webServer.getOrigin?.() || ''}/__bupt-math/`);
      return dispose;
    } catch (error) {
      ctx.logger?.warn?.(`[math-tutor] 学习档案面板挂载失败：${error?.message || error}`);
      return undefined;
    }
  };

  const webServer = ctx.webServer;
  if (webServer && typeof webServer.register === 'function') {
    const dispose = mount(webServer);
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => () => dispose(), 'bupt-math-tutor: dashboard routes');
    }
    return;
  }

  // 宿主服务稍后才就绪时再挂（CLI 等没有 webServer 的运行环境会安静地什么都不做）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (sub) => {
      if (!sub?.webServer) return;
      const dispose = mount(sub.webServer);
      if (typeof dispose === 'function' && typeof sub.effect === 'function') {
        sub.effect(() => () => dispose(), 'bupt-math-tutor: dashboard routes');
      }
    });
  }
}

/** 测试与诊断用：暴露数据根与面板所需的依赖装配。 */
export function hostInfo(config = {}) {
  const root = dataRoot(config);
  return {
    root,
    hasStore: existsSync(join(root, 'store.json')),
    peerPath: peerStatsPath(config, root),
    version: readServerVersion(),
  };
}
