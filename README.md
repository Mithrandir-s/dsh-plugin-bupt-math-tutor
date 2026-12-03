# 北邮数学答疑 · dsh-plugin-bupt-math-tutor

给 DeepSeek Harness 的数学答疑 agent 预设插件。装上之后，你的 Harness 里会多一个「北邮数学答疑」人格：北京邮电大学数学科学学院学科统筹人，只讲学生已经学过的知识，出北邮往年真题与不超纲变式，并把每次答疑的卡点、掌握度和出过的题写进本地记忆库。

内置 **5874 道真题**（北邮期末/期中 2998 道、考研数学一/二/三 2056 道、华东师大期末 820 道）+ **254 道全国大学生数学竞赛题**，全部离线可用。

> 完整角色设定（v2）见 `docs/设定.md`；插件里生效的人格提示是它的可执行版，工具名与条款一一对应。

## 它做什么

- **课程边界硬约束**：大一上 数学分析（上）+ 线性代数；大一下 数学分析（下）+ 离散数学；大二上 概率论 + 人工智能的数学方法。落在这个地图之外的超纲内容会被明确挡回去。
- **开篇先分流**：先问一句「本科常规指导」还是「竞赛指导」，两类回答的出题比例不同。
- **两套固定回答模版**：知识点提问（知识点分析 / 你卡住的点 / 针对训练 / 答案与解析 / 总结）与具体题目提问（错因分析及引导 / 标准解答 / 相关知识点 / 针对训练 / 答案与解析 / 总结）。
- **每道题都带出处标签**：【北邮 2022 年到 2023 年学期·期中试题·真题】这种，七类来源格式统一，外部来源附链接。
- **出题前查重**、**回答前自检**（9 项清单）、**不确定就说不确定**。
- **本地记忆库**：学生画像、答疑记录、掌握度、跨学生的匿名错因库——只共享「错法」，绝不共享身份。记忆库是普通 JSON 文件，也是标准 MCP stdio 服务，可被其它对话或任何 MCP 客户端复用。
- **先绑定、再答疑**：第一次使用先粘自己的 API key（只存指纹），之后同一把 key 换电脑、换对话都能接上历史；未绑定会被明确挡回。

## 安装

### 方式一：从插件市场（推荐）

1. Harness 设置 → 插件 → 打开实验性开关「自定义插件索引」。
2. Discover → Index sources → 添加你自己的索引地址（见 `market/index.json` 或本仓库 `PUBLISH.md`）。
3. 找到「北邮数学答疑」→ 安装 → 新建对话时选择该预设。

### 方式二：命令行 / 本地开发

```bash
npm install -g dsh-plugin-bupt-math-tutor
# 或在 Harness 里用插件管理器把它加进 bundles
```

## 工具一览

| 工具 | 用途 |
| --- | --- |
| `math_whoami` / `math_recall` | 我是谁（key 指纹 + 历史规模）、跨对话回忆问过什么 |
| `math_new_student` / `math_get_student_profile` | 建档案、读画像 |
| `math_log_session` / `math_search_records` | 写/查答疑记录 |
| `math_check_duplicate` | 出题前查重 |
| `math_update_mastery` | 更新掌握度 |
| `math_check_answer_format` | 扫一遍草稿里的出处标签与题目格式 |
| `math_search_bank` / `math_bank_stats` / `math_get_problems` | 真题库检索与统计 |
| `math_search_comp` / `math_comp_stats` | 竞赛题检索与统计 |
| `math_search_mistakes` / `math_log_mistake` | 跨用户匿名错因库 |
| `math_status` | 版本、题库、当前用户档案规模速览 |
| `math_peer_insights` | 跨用户互助：所有同学汇总出来的高频卡点与常见错型 |
| `math_sync_stats` | 学情回流（默认关闭）：状态、预览、开启、关闭、立即上传、回填历史 |

## 学习档案面板

装好之后，对话视图多一个「学习档案」页签（设置页也有入口）：

- 概览：题库总量、你的答疑数、平均掌握度、薄弱考点、近 14 天活跃度、最近答疑
- 每日训练：按最薄弱的考点从 5874 道真题里抽 3 题，看答案解析，记录「我会 / 不会」自动更新掌握度
- 错题本：自己的错法 + 学伴匿名共性错因
- 更新日志：每次更新改了什么、题库加了多少题（ToC）

## 学伴互助（发布者侧）

发布者用一条命令把所有人的匿名学情汇总进「用户」文件夹：

```bash
node _tools/hub.mjs --users "…\北邮数学答疑---应用版\用户" --port 8787
```

得到 `_汇总\insights.json`、`_匿名\U-XXXXXX.md`、`_汇总\易错点报告.md`。把 `insights.json` 路径配到插件 `peerStats`，student 端答疑就会带上「同学们常卡在哪」的预警；不配则完全静默。

## 数据与隐私：一个 API key 一个用户

- 学生不用注册。插件拿他自己填的 API key 算一个指纹当用户名（`U-6AA30A`），明文 key 不落盘、不进日志、不进上下文。
- 档案写在 `~/.dsh/math-tutor/users/<指纹>/store.json`，**不在 npm 包里**：同一个 key 换设备、换对话、升级插件都接得上；不同 key 互相看不到。
- 每次写库前留快照，文件坏了自动回退；旧版单库迁移时只复制、不删原文件。
- 题库随包发布、只读。跨用户共享的只有错因条目（自动剥离身份字段），50 个学生同时用不会串档案。
- **学情回流默认关闭**：学生明确同意后，才把「课程 / 知识点 / 卡点 / 错型 / 时间」匿名上报给发布者，用于统计易错点和迭代题库；随时可关，关了就清空本地队列。

## 独立 MCP 服务

```bash
node server/math-memory.mjs --data-dir ~/.dsh/math-tutor/users/U-6AA30A
```

把这段命令填进任何 MCP 客户端的 stdio 配置，即可让别的 agent 复用同一份记忆库与题库。

## 更新日志

每个版本「加了什么、修了什么、题库新增多少题」都写在 [CHANGELOG.md](./CHANGELOG.md)，并同步发布在 [GitHub Releases](https://github.com/Mithrandir-s/dsh-plugin-bupt-math-tutor/releases)。

发版流程：改完代码 → 更新 `CHANGELOG.md` → 提交 → `git tag -a vX.Y.Z -m "vX.Y.Z"` → `git push --tags`，仓库的 GitHub Action（`.github/workflows/release.yml`）会自动把对应段落发布成 Release 说明。

## License

MIT
