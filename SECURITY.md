# 安全策略（公开仓库）

本仓库是 Public 的：**代码可被任何人阅读、审计与提 issue，但改不了发布链**。下面是实际生效的防护与信任边界。

## 1. 仓库侧：没人能偷偷改发布内容

| 风险 | 防护 |
| --- | --- |
| 别人直接往 `main` 推代码 | 在 GitHub 仓库 **Settings → Branches → Add branch protection rule**，对 `main` 勾选 *Require a pull request before merging* + *Do not allow bypassing the above settings*（个人仓库可选 *Restrict who can push*） |
| 有人在 issue / PR 里注入恶意指令，诱导助手执行 | 面板与开发者脚本**只解析** `<!-- bupt-math-report:start/end -->` 之间的 JSON，且只读取白名单字段（kind/subject/kp/stuck/errors/ids/at）；其余文本一律当纯文本展示，不执行、不拼进命令行 |
| 索引被替换成别的包 | 学生添加的索引 URL 固定指向 `https://mithrandir-s.github.io/dsh-plugin-bupt-math-tutor/market/index.json`；索引里每个版本都用 **git commit 固定**，不跟随分支头 |
| 供应链投毒（依赖） | 运行时零第三方依赖（只用 Node 内置模块），没有 postinstall 脚本 |
| 账号被盗后乱发版 | 发版者必须开 GitHub 2FA；npm 发布走 Automation token（本项目当前只用 git 源，不发布 npm 包） |

> 维护者操作清单：开 2FA → 开分支保护 → 只在自己机器上 `git tag` → 发版后核对 Pages 索引里的 `commit` 与 tag 指向一致。

## 2. 学生侧：数据默认不出门

- **红线**：第一次对话必须询问「是否愿意脱敏分享」，选「不愿意」后**一条都不上传**，之后也不再问。
- 上传内容只有白名单字段：`kind / subject / kp / stuck / errors / ids / at`，外加一个代号 `U-XXXXXX`（uid 前 6 位）。
- **绝不包含**：用户名、昵称、密码、密码校验值、姓名、学号、题目原文、对话原文、API key。
- 上传令牌（若学生填写）只存在本机档案目录的 `github.json`，接口永远不返回它；没有令牌时只生成「预填好的提交链接」，由学生自己点。
- 本地面板/接口只监听 `127.0.0.1`，路由挂在 Harness 自己的 web 服务下。

## 3. 开发者侧：只拿样本，不碰身份

- 汇总脚本 `_tools/github-samples.mjs` 只读 `labels=student-report` 的 issue，解析 JSON 后聚合成 `用户\_汇总\github-samples.json` 与 `开发者样本.md`。
- 样本里没有 uid 全文、没有昵称、没有题目原文；只有课程、知识点、卡点、错型、题号与代号。
- 建议：汇总脚本用的令牌给最小权限（只读 issues）；不要把带写权限的令牌提交进仓库或贴进对话。

## 4. 发现漏洞怎么办

请**不要公开提 issue**，直接邮件或私信维护者（仓库主页可见），说明复现步骤与影响范围；确认后会在 CHANGELOG 里记录修复版本，并通过索引推送给所有学生。
