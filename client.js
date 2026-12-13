/**
 * 北邮数学答疑 · 客户端插件（Web 端 UI）
 *
 * 设计要点（都是踩过坑换来的）：
 *   1) 不用 <button>、不用 <label>、不靠 placeholder 传达信息——宿主主题会把这些元素的
 *      文字吃掉（深色底上看不见）。所有文案一律放在带显式 color 的 <div> 里。
 *   2) 不用 iframe 承载主面板：宿主对 /__bupt-math/* 的鉴权在 iframe 里不可靠，
 *      白屏时用户会以为“面板没做”。主面板全部用原生 React 渲染，
 *      详细版页面改为「在浏览器里打开」。
 *
 * 槽位：
 *   conversation.view        对话顶部「学习档案」页签
 *   settings.section         设置页「北邮数学答疑」区块
 *   plugins.bundle.config    插件详情页面板（插件 → 发现 → 点本插件卡片）
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-bupt-math-tutor",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var React = require("react");
    var h = React.createElement;
    var useEffect = React.useEffect;
    var useState = React.useState;
    var useRef = React.useRef;

    /* ── 主题跟随 ────────────────────────────────────────────────
       宿主有深色/浅色两套主题。这里的做法是读「实际渲染出来的背景色亮度」，
       不依赖宿主内部字段，任何主题实现都能跟上；再用 MutationObserver 监听
       html/body 的 class/style/data-theme 变化，主题一换就重渲染。
       深色模式 → 浅字；浅色模式 → 深字。 */
    function palette(light) {
      return light
        ? { text: "#0f172a", dim: "rgba(15,23,42,.72)", soft: "rgba(15,23,42,.55)",
            green: "#047857", amber: "#b45309", red: "#b91c1c", blue: "#1d4ed8",
            accent: "#1d4ed8", bg: "rgba(255,255,255,.78)", border: "rgba(15,23,42,.16)",
            btnText: "#ffffff", codeBg: "rgba(15,23,42,.06)" }
        : { text: "#e8eef7", dim: "rgba(226,232,240,.66)", soft: "rgba(226,232,240,.45)",
            green: "#86efac", amber: "#fbbf24", red: "#fca5a5", blue: "#93c5fd",
            accent: "#93c5fd", bg: "rgba(15,23,42,.6)", border: "rgba(148,163,184,.25)",
            btnText: "#ffffff", codeBg: "rgba(255,255,255,.06)" };
    }
    function cssColorToRGB(value) {
      var m = String(value || "").match(/rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s\/]+([\d.]+))?\)/i);
      if (!m) return null;
      var a = m[4] === undefined ? 1 : parseFloat(m[4]);
      return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a: a };
    }
    function detectLightMode() {
      try {
        var node = document.body || document.documentElement;
        while (node) {
          var rgb = cssColorToRGB(getComputedStyle(node).backgroundColor);
          if (rgb && rgb.a >= 0.5) {
            var lum = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
            return lum > 0.55;
          }
          node = node.parentElement;
        }
        var attr = ((document.documentElement.getAttribute("data-theme") || "") + " " +
          (document.body ? document.body.getAttribute("data-theme") || "" : "")).toLowerCase();
        if (attr.indexOf("light") >= 0) return true;
        if (attr.indexOf("dark") >= 0) return false;
        var mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)");
        if (mq) return !!mq.matches;
      } catch (e) { /* 忽略 */ }
      return false;
    }
    var lightMode = detectLightMode();
    var C = palette(lightMode);
    buildStyles();
    var themeSubs = [];
    var themeObserver = null;
    function applyTheme() {
      var next = detectLightMode();
      if (next === lightMode) return;
      lightMode = next;
      C = palette(next);
      buildStyles();
      themeSubs.slice().forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
    }
    function ensureThemeWatcher() {
      if (themeObserver || typeof MutationObserver === "undefined") return;
      try {
        themeObserver = new MutationObserver(applyTheme);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
        if (document.body) themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
        var mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)");
        if (mq && mq.addEventListener) mq.addEventListener("change", applyTheme);
      } catch (e) { /* ignore */ }
    }
    function useTheme() {
      var st = useState(0);
      useEffect(function () {
        ensureThemeWatcher();
        setTimeout(applyTheme, 400);
        var fn = function () { st[1](function (n) { return n + 1; }); };
        themeSubs.push(fn);
        return function () {
          var i = themeSubs.indexOf(fn);
          if (i >= 0) themeSubs.splice(i, 1);
        };
      }, []);
      return lightMode;
    }

    var PREFIX = "/__bupt-math/";
    var NS = "bupt-math";


    var COPY = {
      zh: {
        tab: "学习档案",
        section: "北邮数学答疑",
        bindTitle: "第 1 步 · 建立你的学习档案",
        bindIntro: "三样东西：昵称、密码、是否脱敏共享。没登录我不会回答数学问题。",
        name: "① 昵称（档案名）",
        nameHint: "1–24 字，建议化名：它会写进档案和共享数据里，别用真实姓名或学号。",
        pass: "② 密码",
        passHint: "8–20 位，字母 + 数字或标点。只存校验值；换电脑用「同昵称 + 同密码」就能找回全部记录。",
        path: "③ 学习路径",
        pathHint: "常规：按本班课程与考试讲，课后习题/期末真题为主；竞赛：以竞赛真题与变形为主。建好后随时可换。",
        modeRegular: "常规大学教学",
        modeContest: "大学生数学竞赛",
        share: "④ 是否愿意脱敏共享（可选；脱敏上传暂未上线，短期内不会开放）",
        shareHint:
          "目前无论选「愿意」还是「不愿意」，都不会上传、也不会产生任何共享记录，选「不愿意」即可；等功能上线会再单独提示你。答疑、学习档案、跨设备找回都不受影响。只有 GitHub Issues 一条通路，没有账号就选「不愿意」。",
        yes: "愿意（脱敏后共享）",
        no: "不愿意（推荐：没有 GitHub 账号）",
        submit: "登录并恢复历史",
        bound: "已登录：",
        rebind: "换一个账号",
        fail: "面板服务没有响应：请确认插件已启用，并重启 Harness 后再看。",
        ok: "登录成功，档案已接入。",
        needName: "请先填昵称。",
        needPass: "请先填密码（8–20 位，字母 + 数字或标点）。",
        study: "学习情况 · 我的档案",
        sRecords: "答疑次数",
        sPoints: "记录考点",
        sMastery: "平均掌握度",
        sMistakes: "错题本",
        weak: "薄弱考点（先补这些）",
        recent: "最近答疑",
        none: "还没有记录。聊一次数学问题后，这里就会出现。",
        ghOn: "GitHub 自动上报：已开启（每次答疑后自动发脱敏数据）",
        ghOff: "GitHub 自动上报：未配置令牌（只在本机保存）",
        shareOn: "脱敏共享：已同意",
        shareOff: "脱敏共享：未同意（一条都不传）",
        openPanel: "导出学习档案快照",
        reload: "重新读取",
        loading: "正在读取档案…",
        figs: "解题配图",
        figsHint: "点图放大",
        close: "关闭",
      },
      en: {
        tab: "Study Profile",
        section: "BUPT Math Tutor",
        bindTitle: "Step 1 · create your study profile",
        bindIntro: "A nickname, a password, and whether to share anonymized data.",
        name: "1) Nickname",
        nameHint: "1-24 chars; use a pseudonym, not your real name or student ID.",
        pass: "2) Password",
        passHint: "8-20 chars. Only a verifier is stored locally; same nickname + password restores your profile on any device.",
        path: "3) Learning path",
        pathHint: "Regular: follow your course and exams (homework / finals). Contest: competition problems and variants. Switch anytime.",
        modeRegular: "Regular coursework",
        modeContest: "Math competition",
        share: "4) Share anonymized data? (optional, off by default)",
        shareHint:
          "Never sent: nickname, password, real name, student ID, problem text, chat text. Sent: course, knowledge point, stuck points, error types, ids, timestamps + an alias, into a public repo. Only GitHub Issues is supported; without an account choose No.",
        yes: "Yes (anonymized)",
        no: "No (recommended without GitHub)",
        submit: "Sign in and restore",
        bound: "Signed in: ",
        rebind: "Switch account",
        fail: "Dashboard service is not responding. Enable the plugin and restart Harness.",
        ok: "Signed in.",
        needName: "Enter a nickname first.",
        needPass: "Enter a password (8-20 chars).",
        study: "Study profile",
        sRecords: "Sessions",
        sPoints: "Points",
        sMastery: "Mastery",
        sMistakes: "Mistakes",
        weak: "Weak points",
        recent: "Recent sessions",
        none: "No records yet. Ask one math question and this fills in.",
        ghOn: "GitHub auto-upload: on",
        ghOff: "GitHub auto-upload: no token",
        shareOn: "Anonymized sharing: on",
        shareOff: "Anonymized sharing: off",
        openPanel: "Export a snapshot",
        reload: "Refresh",
        loading: "Loading…",
        figs: "Figures",
        figsHint: "Click to enlarge",
        close: "Close",
      },
    };

    var serverOrigin = "";
    function origin() {
      if (serverOrigin) return serverOrigin;
      try {
        var o = window.location.origin;
        if (o && o !== "null" && !/^(file|app|chrome|about):/i.test(o)) return o;
      } catch { /* 忽略 */ }
      return "";
    }
    function url(path) { return origin() + PREFIX + path; }

    function learnOrigin() {
      // 相对地址永远能打到宿主；拿到它自己报告的 origin 再拼绝对链接。
      try {
        return fetch(PREFIX + "/origin", { credentials: "same-origin" })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            if (d && d.origin) serverOrigin = String(d.origin);
            return serverOrigin;
          })
          .catch(function () { return serverOrigin; });
      } catch (e) {
        return Promise.resolve(serverOrigin);
      }
    }
    learnOrigin();

    function getJson(path) {
      return fetch(url(path), { credentials: "same-origin" }).then(function (r) {
        return r.ok ? r.json() : Promise.reject(new Error(String(r.status)));
      });
    }

    function postJson(path, body) {
      return fetch(url(path), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      }).then(function (r) {
        return r.json().then(function (d) {
          if (!r.ok || !d || d.ok === false) throw new Error((d && (d.message || d.error)) || String(r.status));
          return d;
        });
      });
    }

    var card, title, hint, label, input, chip, chipOn, primary, ghostLink;
    function buildStyles() {
      var light = lightMode;
      card = {
        border: light ? "1px solid rgba(15,23,42,.12)" : "1px solid rgba(96,165,250,.32)",
        background: light ? "#ffffff" : "linear-gradient(180deg, rgba(37,99,235,.14), rgba(15,23,42,.55))",
        borderRadius: "14px",
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        color: C.text,
        fontSize: "13px",
        fontFamily: "inherit",
        boxShadow: light ? "0 1px 3px rgba(15,23,42,.08)" : "none",
      };
      title = { fontSize: "14px", fontWeight: 700, color: C.text };
      hint = { fontSize: "11.5px", lineHeight: 1.7, color: C.dim };
      label = { fontSize: "12.5px", fontWeight: 700, color: C.text, marginTop: "2px" };
      input = {
        width: "100%",
        boxSizing: "border-box",
        padding: "9px 12px",
        borderRadius: "10px",
        border: light ? "1px solid rgba(15,23,42,.22)" : "1px solid rgba(148,163,184,.35)",
        background: light ? "#ffffff" : "rgba(15,23,42,.6)",
        color: C.text,
        fontSize: "13px",
        outline: "none",
        WebkitTextFillColor: C.text,
      };
      chip = {
        display: "inline-block",
        padding: "7px 12px",
        borderRadius: "10px",
        border: light ? "1px solid rgba(15,23,42,.22)" : "1px solid rgba(148,163,184,.45)",
        background: light ? "rgba(15,23,42,.05)" : "rgba(15,23,42,.55)",
        color: C.text,
        fontSize: "12.5px",
        cursor: "pointer",
        userSelect: "none",
      };
      chipOn = Object.assign({}, chip, {
        border: "1px solid " + C.blue,
        background: light ? "#1d4ed8" : "rgba(37,99,235,.38)",
        fontWeight: 700,
        color: "#ffffff",
      });
      primary = {
        display: "inline-block",
        padding: "9px 18px",
        borderRadius: "10px",
        background: "linear-gradient(180deg,#3b82f6,#2563eb)",
        color: "#ffffff",
        fontSize: "13px",
        fontWeight: 600,
        cursor: "pointer",
        userSelect: "none",
        alignSelf: "flex-start",
      };
      ghostLink = {
        display: "inline-block",
        color: C.blue,
        fontSize: "12.5px",
        cursor: "pointer",
        textDecoration: "underline",
        userSelect: "none",
      };
    }

    function text(style, content) {
      return h("div", { style: style }, content);
    }

    function bindCard(t, onChanged) {
      var st = useState({ loading: true, bound: null, name: "", pass: "", consent: "declined", mode: "regular", busy: false, msg: "", bad: false });
      var s = st[0];
      var set = st[1];
      function patch(p) { set(Object.assign({}, s, p)); }

      function load() {
        getJson("api/summary")
          .then(function (d) { set({ loading: false, bound: (d && d.binding) || null, name: "", pass: "", consent: "declined", mode: (d && d.binding && d.binding.mode) || "regular", busy: false, msg: "", bad: false }); })
          .catch(function () { set({ loading: false, bound: null, name: "", pass: "", consent: "declined", mode: "regular", busy: false, msg: t("fail"), bad: true }); });
      }
      useEffect(load, []);

      function submit() {
        var name = s.name.trim();
        var pass = s.pass;
        if (!name) return patch({ msg: t("needName"), bad: true });
        if (!pass) return patch({ msg: t("needPass"), bad: true });
        if (s.busy) return;
        patch({ busy: true, msg: "", bad: false });
        postJson("api/bind", { username: name, password: pass, mode: s.mode })
          .then(function (d) {
            return postJson("api/consent", { state: s.consent === "granted" ? "granted" : "declined" })
              .catch(function () { return d; })
              .then(function () { return d; });
          })
          .then(function (d) {
            set({ loading: false, bound: d.binding || (d.label ? { name: d.label } : {}), name: "", pass: "", consent: "declined", busy: false, msg: t("ok"), bad: false });
            if (typeof onChanged === "function") onChanged();
          })
          .catch(function (e) { patch({ busy: false, msg: String(e.message || e), bad: true }); });
      }

      function choice(value, labelText) {
        return h("div", {
          role: "button",
          tabIndex: 0,
          style: s.consent === value ? chipOn : chip,
          onClick: function () { patch({ consent: value }); },
          onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") patch({ consent: value }); },
        }, labelText);
      }

      function modeChoice(value, labelText) {
        return h("div", {
          role: "button",
          tabIndex: 0,
          style: s.mode === value ? chipOn : chip,
          onClick: function () { patch({ mode: value }); },
          onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") patch({ mode: value }); },
        }, labelText);
      }

      var body;
      if (s.bound && s.bound.uid) {
        body = h("div", { style: { display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" } },
          text({ fontSize: "13px", color: C.green }, t("bound") + (s.bound.name || s.bound.label || "") + (s.bound.mode === "contest" ? "（竞赛路径）" : "（常规路径）")),
          h("div", { role: "button", style: ghostLink, onClick: function () { set({ loading: false, bound: null, name: "", pass: "", consent: "declined", mode: s.bound && s.bound.mode || "regular", busy: false, msg: "", bad: false }); } }, t("rebind"))
        );
      } else {
        body = h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
          text(label, t("name")),
          text(hint, t("nameHint")),
          h("input", {
            style: input, type: "text", maxLength: 24, value: s.name,
            onChange: function (e) { patch({ name: e.target.value }); },
          }),
          text(label, t("pass")),
          text(hint, t("passHint")),
          h("input", {
            style: input, type: "password", maxLength: 20, value: s.pass,
            onChange: function (e) { patch({ pass: e.target.value }); },
            onKeyDown: function (e) { if (e.key === "Enter") submit(); },
          }),
          text(label, t("path")),
          text(hint, t("pathHint")),
          h("div", { style: { display: "flex", gap: "10px", flexWrap: "wrap" } }, modeChoice("regular", t("modeRegular")), modeChoice("contest", t("modeContest"))),
          text(label, t("share")),
          text(hint, t("shareHint")),
          h("div", { style: { display: "flex", gap: "10px", flexWrap: "wrap" } }, choice("granted", t("yes")), choice("declined", t("no"))),
          h("div", { role: "button", style: Object.assign({}, primary, { opacity: s.busy ? 0.7 : 1 }), onClick: submit }, s.busy ? "…" : t("submit"))
        );
      }

      return h("div", { style: card },
        text(title, t("bindTitle")),
        text({ fontSize: "12px", lineHeight: 1.65, color: C.dim }, t("bindIntro")),
        body,
        s.msg ? text({ fontSize: "12px", lineHeight: 1.6, color: s.bad ? C.amber : C.green }, s.msg) : null
      );
    }

    function studyCard(t, reloadToken) {
      var st = useState({ loading: true, data: null, error: "" });
      var s = st[0];
      var set = st[1];
      var nt = useState("");
      var notice = nt[0];
      var setNotice = nt[1];
      var sh = useState("");
      var shown = sh[0];
      var setShown = sh[1];
      var panelUrl = url("?embed=0"); // 仅作留档，桌面端用不到
      useEffect(function () { learnOrigin(); }, []);

      function load() {
        set({ loading: true, data: s.data, error: "" });
        var started = Date.now();
        Promise.all([
          getJson("api/summary").catch(function (e) { return { __err: String((e && e.message) || e) }; }),
          getJson("api/history").catch(function () { return null; }),
        ]).then(function (res) {
          var head = res[0];
          var hist = res[1];
          if (!head || head.__err) {
            set({ loading: false, data: null, error: (head && head.__err) || "读取失败" });
            setNotice("");
            return;
          }
          if (hist && hist.totals) head.history = hist;
          set({ loading: false, data: head, error: "" });
          setNotice("已更新 " + new Date().toLocaleTimeString("zh-CN", { hour12: false }) + "（" + (Date.now() - started) + " ms）");
        });
      }
      useEffect(load, [reloadToken]);

      function exportSnapshot() {
        // 桌面端的页面地址是自定义协议（dsh-app://），系统浏览器打不开，
        // 所以这里改成「在档案目录里写一个独立 HTML」，任何浏览器都能离线打开。
        setNotice("正在导出快照…");
        setShown("");
        postJson("api/snapshot", {})
          .then(function (d) {
            setShown(String(d.path || ""));
            setNotice("快照已写好，用浏览器打开下面这个文件即可（离线、不需要登录）");
          })
          .catch(function (e) {
            setNotice("导出失败：" + String((e && e.message) || e));
          });
      }

      function action(label, onClick) {
        return h("div", {
          role: "button", tabIndex: 0, onClick: onClick,
          onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") onClick(); },
          style: { padding: "4px 9px", borderRadius: "8px", fontSize: "11.5px", color: C.soft, border: "1px solid rgba(148,163,184,.3)", cursor: "pointer", userSelect: "none" },
        }, label);
      }

      function cell(value, label, tone) {
        return h("div", {
          style: { flex: "1 1 92px", minWidth: "92px", padding: "10px 12px", borderRadius: "12px", border: "1px solid rgba(148,163,184,.22)", background: "rgba(15,23,42,.45)" },
        },
          text({ fontSize: "19px", fontWeight: 700, color: tone || C.text }, String(value)),
          text({ fontSize: "11px", color: C.soft, marginTop: "2px" }, label)
        );
      }

      function row(name, value, key) {
        return h("div", { key: key, style: { display: "flex", justifyContent: "space-between", gap: "10px", fontSize: "12.5px", padding: "3px 0", color: C.dim } },
          text({ flex: "1 1 auto" }, name),
          text({ color: C.soft, flex: "0 0 auto" }, value)
        );
      }

      var d = s.data;
      var bound = !!(d && d.binding && d.binding.uid);
      var stats = (d && d.stats) || { records: 0, mistakes: 0 };
      var mastery = (d && d.mastery) || { avg: 0, count: 0, weak: [] };
      var weak = ((mastery.weak || []).slice(0, 4));
      var recent = ((d && d.recent) || []).slice(0, 4);
      var hist = (d && d.history) || {};
      var totals = hist.totals || { asks: stats.records || 0, points: mastery.count || 0, mistakes: stats.mistakes || 0 };
      var topPoints = (hist.points || []).slice(0, 5);
      var gh = (d && d.github) || {};
      var consent = (d && d.consent) || {};

      return h("div", { style: card },
        h("div", { style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "10px", marginBottom: "6px" } },
          text(title, t("study")),
          h("div", { style: { display: "flex", gap: "6px" } },
            action(s.loading ? "读取中…" : t("reload"), load),
            action(t("openPanel"), exportSnapshot)
          )
        ),
        notice ? text({ fontSize: "11.5px", color: C.soft, marginBottom: "8px", lineHeight: 1.5 }, notice) : null,
        shown ? text({ fontSize: "11px", color: C.accent, background: "rgba(15,23,42,.6)", border: "1px solid rgba(148,163,184,.25)", borderRadius: "8px", padding: "6px 8px", marginBottom: "10px", wordBreak: "break-all", userSelect: "text" }, shown) : null,
        s.error ? text({ color: C.red, fontSize: "12px", marginBottom: "8px", lineHeight: 1.5 }, "读取失败：" + s.error) : null,
        bound ? null : text({ fontSize: "12.5px", color: C.amber, marginBottom: "8px" }, "先在上面的卡片里建立档案，这里才会有数据。"),
        bound && !totals.asks
          ? text({ fontSize: "12.5px", color: C.amber, marginTop: "8px", marginBottom: "4px", lineHeight: 1.55 }, "这个档案还是新的：先问一道数学题，答疑结束会自动记一条，次数、考点和错题就会出现在这里。")
          : null,
        h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
          cell(totals.asks || 0, t("sRecords"), C.accent),
          cell(totals.points || 0, t("sPoints"), C.green),
          cell(totals.mistakes || 0, t("sMistakes"), C.red)
        ),
        ((d && d.figures) || []).length
          ? h("div", { style: { marginTop: "10px" } },
              text({ fontSize: "12px", fontWeight: 700, color: C.text }, t("figs")),
              h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "6px" } },
                d.figures.slice(0, 6).map(function (f, i) {
                  return h("img", {
                    key: f.name || i,
                    src: url("api/figure?name=" + encodeURIComponent(f.name)),
                    alt: f.name,
                    title: f.name,
                    style: { width: "88px", height: "72px", objectFit: "cover", borderRadius: "8px", border: "1px solid " + C.border, background: "#fff", cursor: "zoom-in" },
                    onClick: function () { window.open(url("api/figure?name=" + encodeURIComponent(f.name)), "_blank", "noopener"); },
                  });
                })
              )
            )
          : null,
        weak.length ? h("div", { style: { marginTop: "10px" } },
          text({ fontSize: "12px", fontWeight: 700, color: C.text }, t("weak")),
          weak.map(function (w) { return row(w.kp || w.name || String(w), Math.round((w.level || 0) * 100) + "%", w.kp || String(w)); })
        ) : null,
        topPoints.length ? h("div", { style: { marginTop: "10px" } },
          text({ fontSize: "12px", fontWeight: 700, color: C.text }, "问过的考点"),
          topPoints.map(function (p) { return row(p.kp || p.name || p.point || '未命名考点', p.asks + " 次 · 错 " + (p.mistakes || 0), p.kp || p.name); })
        ) : null,
        h("div", { style: { marginTop: "10px" } },
          text({ fontSize: "12px", fontWeight: 700, color: C.text }, t("asked")),
          recent.length
            ? h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } }, recent.map(function (r, i) {
                var q = String(r.question || r.topic || "").replace(/\s+/g, " ").slice(0, 60);
                var at = r.ts ? String(r.ts).slice(5, 10) : "";
                return row((at ? at + " · " : "") + (q || "提问记录"), "", i);
              }))
            : text(hint, t("none"))
        ),
        text({ fontSize: "11.5px", color: gh.configured ? C.green : C.soft, marginTop: "8px" }, gh.configured ? t("ghOn") : t("ghOff")),
        text({ fontSize: "11.5px", color: consent.state === "granted" ? C.green : C.soft }, consent.state === "granted" ? t("shareOn") : t("shareOff")),
        h("div", { style: { fontSize: "11.5px", marginTop: "6px", color: C.soft, lineHeight: "1.7", wordBreak: "break-all" } },
          "在线题库速查（部分题缺答案，详解仍需在对话里问）：",
          h("a", { href: "https://bupt-nb-mathagent.us.ci", target: "_blank", rel: "noreferrer", style: { color: C.accent } }, "打开题库页面"))
      );
    }

    /* 右侧「解题配图」栏：对话过程中生成的图（math_visualize 落盘的 PNG）
       直接贴在页面右缘，点图放大；不占对话正文，也不依赖面板。 */
    function figureRail(t) {
      useTheme();
      var st = useState([]); var figs = st[0]; var setFigs = st[1];
      var op = useState(-1); var open = op[0]; var setOpen = op[1];

      useEffect(function () {
        var alive = true;
        function tick() {
          getJson("api/summary")
            .then(function (d) { if (alive) setFigs(((d && d.figures) || []).slice(0, 4)); })
            .catch(function () { /* 未登录/面板未就绪时静默 */ });
        }
        tick();
        var iv = setInterval(tick, 20000);
        function onFocus() { tick(); }
        window.addEventListener("focus", onFocus);
        document.addEventListener("visibilitychange", onFocus);
        return function () {
          alive = false;
          clearInterval(iv);
          window.removeEventListener("focus", onFocus);
          document.removeEventListener("visibilitychange", onFocus);
        };
      }, []);

      if (!figs.length) return null;

      var opn = useState(false); var expanded = opn[0]; var setExpanded = opn[1];

      // 收起时只留一个小圆钮（不挡官方右缘按钮）；展开后只放图，不放任何对话文字。
      var dock = {
        position: "fixed", right: "12px", bottom: "96px", zIndex: 60,
        display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "8px",
      };
      var fab = {
        width: "40px", height: "40px", borderRadius: "12px", border: "1px solid " + C.border,
        background: C.bg, color: C.text, cursor: "pointer", boxShadow: "0 6px 18px rgba(0,0,0,.2)",
        display: "flex", alignItems: "center", justifyContent: "center", fontSize: "15px", position: "relative",
      };
      var panel = {
        width: "164px", maxHeight: "56vh", overflowY: "auto", padding: "8px",
        borderRadius: "12px", background: C.bg, border: "1px solid " + C.border,
        boxShadow: "0 10px 28px rgba(0,0,0,.24)", display: "flex", flexDirection: "column", gap: "6px",
      };
      var thumb = {
        width: "70px", height: "58px", borderRadius: "8px", overflow: "hidden", cursor: "zoom-in",
        border: "1px solid " + C.border, background: "#ffffff",
      };
      var lightbox = {
        position: "fixed", inset: 0, zIndex: 90, background: "rgba(2,6,23,.82)",
        display: "flex", alignItems: "center", justifyContent: "center", cursor: "zoom-out",
      };

      return h("div", { style: dock },
        expanded
          ? h("div", { style: panel },
              h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
                text({ fontSize: "11px", fontWeight: 700, color: C.text }, t("figs")),
                h("div", { onClick: function () { setExpanded(false); }, style: { cursor: "pointer", color: C.soft, fontSize: "14px", padding: "0 2px" }, title: t("close") }, "×")
              ),
              h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
                figs.map(function (f, i) {
                  return h("div", { key: f.name || i, style: thumb, title: f.name, onClick: function () { setOpen(i); } },
                    h("img", {
                      src: url("api/figure?name=" + encodeURIComponent(f.name)),
                      alt: f.name,
                      style: { width: "100%", height: "100%", objectFit: "cover", display: "block" },
                    })
                  );
                })
              )
            )
          : null,
        h("div", {
          style: fab, title: t("figs"), onClick: function () { setExpanded(!expanded); },
        }, "图", figs.length > 1 ? h("span", { style: { position: "absolute", top: "-4px", right: "-4px", minWidth: "16px", height: "16px", borderRadius: "8px", background: C.accent, color: "#fff", fontSize: "10px", lineHeight: "16px", textAlign: "center", padding: "0 3px" } }, String(figs.length)) : null),
        open >= 0 && figs[open]
          ? h("div", { style: lightbox, onClick: function () { setOpen(-1); } },
              h("div", { style: { display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-end" }, onClick: function (e) { e.stopPropagation(); } },
                h("img", {
                  src: url("api/figure?name=" + encodeURIComponent(figs[open].name)),
                  alt: figs[open].name,
                  style: { maxWidth: "90vw", maxHeight: "84vh", borderRadius: "10px", background: "#fff", display: "block" },
                }),
                h("div", {
                  style: { padding: "6px 12px", borderRadius: "8px", background: "rgba(255,255,255,.14)", color: "#fff", cursor: "pointer", fontSize: "13px" },
                  onClick: function () { setOpen(-1); },
                }, t("close"))
              )
            )
          : null
      );
    }

    function apply(ctx) {
      try { ctx.locale.register(NS, COPY); } catch { /* 旧版本忽略 */ }
      var t = typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS) : function (key) { return COPY.zh[key]; };

      function panel() {
        useTheme();
        var st = useState(0);
        var tick = st[1];
        return h("div", { style: { display: "flex", flexDirection: "column", gap: "12px", padding: "12px", boxSizing: "border-box" } },
          bindCard(t, function () { tick(function (n) { return n + 1; }); }),
          // 登录/换账号后 tick 会变，studyCard 依赖它，所以会重新拉一次档案。
          studyCard(t, st[0])
        );
      }

      function mount(name, spec, make) {
        ctx.slots.inject(name, function () { return ctx.slots.register(spec, make); });
      }

      mount("conversation.view", { name: "conversation.view", id: "bupt-math-profile", order: 40, label: function () { return t("tab"); }, locale: NS }, panel);
      mount("settings.section", { name: "settings.section", id: "bupt-math-tutor", order: 120, label: function () { return t("section"); }, locale: NS }, panel);
      mount("plugins.bundle.config", { name: "plugins.bundle.config", key: "dsh-plugin-bupt-math-tutor", locale: NS }, panel);
      mount("shell.overlay", { name: "shell.overlay", id: "bupt-math-figures" }, function () { return figureRail(t); });
    }

    exports.apply = apply;
    exports.inject = ["slots", "locale"];
    return module.exports;
  },
});
