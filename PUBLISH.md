# 把「北邮数学答疑」发布到插件市场：手把手

这台机器上还没装 Node.js / npm（`node -v` 报找不到），所以下面第 0 步得先装。装完所有命令都在这一个文件夹里跑：

```powershell
cd "C:\Users\古城箫笙~\Downloads\DEEPSEEK\北邮数学答疑---应用版\01_插件源码\04_发布包"
```

目录里现在有两样东西：

- `dsh-plugin-bupt-math-tutor\` —— 真正要发布的 npm 包（`npm publish` 必须在**这个子目录**里执行）
- `market\` —— 插件索引（`index.json` / `index.git.json` + 图标），要托管到公网，Harness 通过它发现插件

---

## 第 0 步：装 Node.js（只做一次）

1. 打开 <https://nodejs.org/>，下载 LTS（20 或 22 都行），一路下一步。
2. 重开一个 PowerShell 窗口，确认：

```powershell
node -v
npm -v
```

两个都能打印版本号就继续。后面 `npm login` 会弹出浏览器授权。

---

## 第 1 步：确认包名没被别人占

```powershell
npm view dsh-plugin-bupt-math-tutor version
```

- 报 `E404` → 名字空着，直接能用。
- 打印了版本号 → 名字被占了。打开 `dsh-plugin-bupt-math-tutor\package.json`，把 `"name"` 改成 `dsh-plugin-bupt-math-tutor-<你的昵称>`，同时改 `market\index.json` 里两处 `"name"`（插件名和 `versions` 无关，只有顶层 `name` 一处），保持一致。

---

## 第 2 步：本地先验一遍包内容

```powershell
cd dsh-plugin-bupt-math-tutor
npm pack --dry-run
```

应看到：`index.js`、`lib\memory.mjs`、`server\math-memory.mjs`、`data\bank.json`、`data\comp.json`、`locale\*.json`、`docs\DETAIL.md`、`icon.svg`、`cordis.patch.yml`、`README.md`、`LICENSE`。
**不该出现** `data\store.json`、`data\.last-connect`、`node_modules`。出现了就说明 `.gitignore` 或 `files` 字段被改坏了。

顺手跑一遍冒烟测试（不需要 dsh）：

```powershell
node ..\_test\smoke.mjs
```

最后一行退出码 0、屏幕上全是 `PASS` 才算过。

---

## 第 3 步：发布到 npm

```powershell
npm login          # 浏览器里授权一次
npm publish --access public
```

首次发布会要求邮箱验证，按提示点邮件里的链接即可。

发布成功后验证：

```powershell
npm view dsh-plugin-bupt-math-tutor version
# 应输出 2.3.0
```

> 如果你不想用 npm，可以只走第 4 步的 Git 源，跳过这一步。

---

## 第 4 步：推到 GitHub（做 Git 源更新 + 放索引都用它）

包目录里已经有 `.gitignore`。可以把**整个 `04_发布包` 目录**做成一个仓库（推荐，索引和包一起版本化）：

```powershell
cd "C:\Users\古城箫笙~\Downloads\DEEPSEEK\北邮数学答疑---应用版\01_插件源码\04_发布包"
git init
git add .
git commit -m "feat: 北邮数学答疑 2.0.0"
```

在 GitHub 上新建一个空仓库（不要勾 README），然后：

```powershell
git remote add origin https://github.com/<你的用户名>/dsh-plugin-bupt-math-tutor.git
git branch -M main
git push -u origin main
```

记下 commit（Git 源要用）：

```powershell
git rev-parse HEAD
```

---

## 第 5 步：填索引里的占位符

打开 `market\index.json`，把这两处换成你自己的：

1. `"homepage"` 和 `"repository.url"` → 你的 GitHub 地址（没有仓库就填 npm 包页面 `https://www.npmjs.com/package/dsh-plugin-bupt-math-tutor`）。
2. 如果你改过包名，把 `"name"` 一起改掉。

如果要用 **Git 源**（每推一个 commit 就能更新、不必发 npm）：改用 `market\index.git.json`，把 `<40 位 commit SHA>` 换成第 4 步 `git rev-parse HEAD` 的输出，`"path"` 保持空字符串（包就在仓库根目录下）。

> 两个文件别同时用。只想发 npm 就只托管 `index.json`。

---

## 第 6 步：把索引托管到公网

Harness 要求索引是一个 **HTTP(S) 直链**，UTF-8、2xx、不重定向。三个办法，任选：

### 办法 A：GitHub Pages（最稳，推荐）

1. 仓库 Settings → Pages → Source 选 `Deploy from a branch`，分支 `main`，目录 `/ (root)` → Save。
2. 等 1 分钟，索引地址就是：

```
https://<你的用户名>.github.io/dsh-plugin-bupt-math-tutor/market/index.json
```

注意要带上 `market/`，因为文件在子目录里。

### 办法 B：jsDelivr（不用开 Pages，但要等 CDN 缓存）

```
https://cdn.jsdelivr.net/gh/<你的用户名>/dsh-plugin-bupt-math-tutor@main/market/index.json
```

> **学生只需要添加一次，以后不要再改。** 用 `@main`（浮动分支）而不是固定 commit：你推新版后索引内容跟着变，市场刷新一次就能发现新版本，学生点「更新」即可。
>
> `@main` 有 CDN 缓存（通常几分钟）。想立刻生效，访问一次刷新接口：
> `https://purge.jsdelivr.net/gh/<你的用户名>/dsh-plugin-bupt-math-tutor@main/market/index.json`
> 学生端更新路线：插件 → 发现 → 北邮数学答疑 →「查看更新」 → 更新（不用动索引源）。插件面板「更新日志 → 版本」的「一键更新」调用同一市场接口，是快捷入口。

### 办法 C：任意静态托管

Cloudflare Pages、Vercel、Netlify 都行，把 `market\` 目录整个传上去，拿到 `.../index.json` 的直链。**不要用 Gitee/GitHub 的 raw 链接**：`raw.githubusercontent.com` 返回的是 `text/plain`，部分环境会被拒。

验证索引可达：

```powershell
curl.exe -sI "https://<你的用户名>.github.io/dsh-plugin-bupt-math-tutor/market/index.json"
```

状态码 200 且 `content-type` 是 `application/json` 才能过。

---

## 第 7 步：在 Harness 里装上它

1. 设置 → 插件 → 找到并开启实验性开关「**自定义插件索引**」（英文界面叫 Custom plugin index）。不开的话 Discover 里没有索引来源入口。
2. 插件 → **Discover** → **Index sources**（索引来源）→ 粘贴第 6 步的 URL → 保存。
3. 回 Discover 刷新，应看到一张「北邮数学答疑」卡片：蓝色 Σπ 图标、描述、作者。点安装。
4. 新建对话时在预设列表里选「北邮数学答疑」。

### 装完自检

1. 新开一个会话，问：「题库里一共有多少题？」
   - 正常回答应调到 `math_status` / `math_bank_stats`，说 5874 题（北邮 2998、考研数学一 865 / 二 314 / 三 877、华东师大 820）、竞赛 254。
2. 问一句会超纲的话，例如「用实变函数讲讲勒贝格积分」，应被明确挡回去并给出本学期范围内的等价题。
3. 文件位置（Windows）：
   - 包：`%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-plugin-bupt-math-tutor\`
   - 用户记忆库：`%USERPROFILE%\.dsh\math-tutor\users\U-XXXXXX\store.json`（每个 key 一个目录，插件升级不会动这里）
4. 换一把 用户名和密码 再开新对话，应被认成另一个用户名（`math_whoami` 里能看到 `U-` 不同），旧对话记录不串。

---

## 第 7.5 步：想把学情数据汇总起来（可选）

**方式 A：全自动（推荐，2.4.0 起）**

1. 在发布者自己的机器上运行一次：

```powershell
pwsh -File "01_插件源码\04_发布包\_tools\启用自动汇聚.ps1"
```

   它会把 `math-tools` 的 `hubUsers`（指向 `北邮数学答疑---应用版\用户`）和 `peerStats`（指向 `_汇总\insights.json`）写进 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`，并自动备份原文件。
2. 重启 DeepSeek Harness。之后每次开机打开 Harness，插件会自动在 `127.0.0.1:8787` 收学情，学生一上报就重算：
   - `用户\U-XXXXXX\profile.json` + `画像.md`（每人一个文件夹）
   - `用户\_汇总\insights.json`、`用户\_汇总\用户总览.md`、`用户\_汇总\易错点报告.md`
3. 验证：浏览器打开 `http://127.0.0.1:8787/health`，应返回 `{"ok":true,...}`。

学生端只填「学情共享地址」：本机调试填 `http://127.0.0.1:8787/events`；给校外学生用，先用 Cloudflare Tunnel / 反向代理把它映射成 `https://math.example.com/events`，再让学生填这个 https 地址（插件只接受 https 或本机 http）。

**方式 B：手动开（临时用）**

```bash
node _tools\hub.mjs --users "D:\bupt\用户" --port 8787
```

两种方式共用同一套文件格式，随时可以互换。

**旧方式（collector + aggregate）仍保留**，适合只想出报告、不建每年画像的场景：

```bash
node collector.mjs --port 8787 --out "D:\bupt\用户\_汇总" --token 你自己定一个口令
node aggregate.mjs --in "D:\bupt\用户\_汇总" --top 20
```

注意：采集器只存 `uid` 指纹与知识性字段，不含 key、学号、题目原文；学生说「关闭学情共享」后队列即清空。

---

## 第 8 步：以后怎么发新版本

1. 改 `dsh-plugin-bupt-math-tutor\package.json` 的 `version`（例如 `2.0.1`）。
2. 在 `market\index.json` 的 `versions` 数组**最前面**加一条新记录：

```json
{ "version": "2.0.1", "publishTimestamp": 1796314781, "source": { "type": "npm" }, "engines": { "dsh": ">=0.2.2-rc.5" } }
```

`publishTimestamp` 用当前 Unix 秒，PowerShell 里这样取：

```powershell
[int][double]::Parse((Get-Date -Date (Get-Date).ToUniversalTime() -UFormat %s))
```

3. `npm publish`；用了 Git 源就把新 commit 写进 `index.git.json` 并推仓库。
4. 在 Harness 的 Discover 里点「刷新索引」，即可看到新版本。

---

## 常见报错对照

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| Discover 里看不到卡片 | 索引被整份拒绝（任一插件不合规都会拒） | 用 `node -e` 或在线 JSON 校验器确认 `format` 是数字 1、每个版本有 `publishTimestamp`、`version` 是合法 SemVer、`engines.dsh` 是 SemVer 范围 |
| 安装时报 engine 不兼容 | `engines.dsh` 与当前 Harness 版本不匹配 | 把 `engines.dsh` 放宽（例如 `>=0.2.0`） |
| 安装后预设列表里没有 | 索引已装但包没加载成功 | 看 Harness 日志里 `bupt-math-tutor-tools` 的报错；多数是 `data\bank.json` 没打进包 |
| 工具名搜不到 | 预设没选中 | 新建对话时必须选「北邮数学答疑」预设，工具只在这个预设作用域里注册 |
| `npm publish` 报 403 | 包名已被占 / 未登录 | `npm whoami` 确认登录；换包名重试 |
| 索引能打开但装不上（Git 源） | `commit` 不是 40 位完整 SHA，或 `url` 不是 `.git` 结尾的 https | `git rev-parse HEAD` 重新取；url 写成 `https://github.com/user/repo.git` |
