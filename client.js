/**
 * 北邮数学答疑 · 客户端插件（Web 端 UI）
 *
 * 两层：
 *   1) 原生「建立档案」卡——分三部分：昵称、密码、是否脱敏共享（走 /__bupt-math/api/*）；
 *   2) 仪表盘 iframe——宿主插件挂在 /__bupt-math/ 的学习档案页（统计卡、训练、错题本、足迹、设置、版本）。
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
    var PREFIX = "/__bupt-math/";
    var NS = "bupt-math";

    var COPY = {
      zh: {
        tab: "学习档案",
        section: "北邮数学答疑",
        bindTitle: "第一步：建立你的学习档案",
        bindIntro:
          "填三样东西就能开始：昵称、密码、是否脱敏共享。没有登录我不会回答数学问题。",
        s1: "① 昵称（档案名）",
        s1hint: "1–24 字，建议用化名：它会写进你的档案和共享数据里，别用真实姓名或学号。",
        s2: "② 密码",
        s2hint:
          "8–20 位，字母 + 数字或标点。只保存校验值、不存明文；换电脑用「同一昵称 + 同一密码」就能找回全部记录。",
        s3: "③ 是否愿意脱敏共享（可选，默认不传）",
        s3hint:
          "不会传：昵称、密码、姓名、学号、题目原文、对话原文——这些在本地就被剔除。会传：课程、知识点、卡点、错型、题号、时间 + 一个代号，进发布者的公开 GitHub 仓库，脱敏后任何人可见。选「不愿意」就一条都不传，随时可改。注意：目前只有 GitHub Issues 这一条通路，没有 GitHub 账号的同学请直接选「不愿意」；有账号的同学可以权衡后自己决定。",
        yes: "愿意（脱敏后共享）",
        no: "不愿意（推荐：没有 GitHub 账号）",
        namePlaceholder: "① 昵称：1–24 字，用化名",
        passPlaceholder: "② 密码：8–20 位，字母 + 数字或标点",
        bind: "登录并恢复历史",
        bound: "已登录：",
        rebind: "换一个账号",
        fail: "面板服务没有响应，请确认插件已启用后重启 Harness。",
        ok: "登录成功，正在载入你的档案…",
        consentOk: "已记录你的脱敏共享选择，之后可在面板「学情共享」里改。",
        needName: "请先填昵称。",
        needPass: "请先填密码（8–20 位，字母 + 数字或标点）。",
      },
      en: {
        tab: "Study Profile",
        section: "BUPT Math Tutor",
        bindTitle: "Step 1: create your study profile",
        bindIntro: "Three things: a nickname, a password, and whether to share anonymized data.",
        s1: "1) Nickname (your profile name)",
        s1hint: "1-24 chars. Use a pseudonym, not your real name or student ID.",
        s2: "2) Password",
        s2hint: "8-20 chars, letters plus digits or punctuation. Only a verifier is stored locally.",
        s3: "3) Share anonymized data? (optional, off by default)",
        s3hint:
          "Never sent: nickname, password, real name, student ID, problem text, conversation text. Sent: course, knowledge point, stuck points, error types, problem ids, timestamps and an alias, into the maintainer's public GitHub repo. Only GitHub Issues is supported today, so students without a GitHub account should choose No.",
        yes: "Yes (anonymized)",
        no: "No (recommended without GitHub)",
        namePlaceholder: "Your nickname (1-24 chars)",
        passPlaceholder: "8-20 chars, letters + digits/punctuation",
        bind: "Sign in and restore",
        bound: "Signed in: ",
        rebind: "Switch account",
        fail: "Dashboard service is not responding. Enable the plugin and restart Harness.",
        ok: "Signed in. Loading your profile...",
        consentOk: "Sharing choice saved. You can change it in the panel later.",
        needName: "Enter a nickname first.",
        needPass: "Enter a password (8-20 chars, letters + digits/punctuation).",
      },
    };

    function baseOrigin() {
      try {
        return window.location.origin;
      } catch {
        return "";
      }
    }

    function url(path) {
      return baseOrigin() + PREFIX + path;
    }

    function frame(view, opts) {
      return h("iframe", {
        src: url("?embed=1&view=" + view),
        style: {
          display: "block",
          width: "100%",
          height: "100%",
          minHeight: (opts && opts.minHeight) || "420px",
          border: "none",
          background: "transparent",
        },
        title: "BUPT Math Tutor",
      });
    }

    function shell(children, pad) {
      return h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: "12px",
            height: "100%",
            minHeight: 0,
            padding: pad || "12px",
            boxSizing: "border-box",
          },
        },
        children
      );
    }

    function bindCard(t, onDone) {
      var state = useState({
        loading: true,
        bound: null,
        name: "",
        pass: "",
        consent: "declined",
        busy: false,
        msg: "",
      });
      var s = state[0];
      var set = state[1];

      function patch(p) {
        set({
          loading: s.loading,
          bound: s.bound,
          name: s.name,
          pass: s.pass,
          consent: s.consent,
          busy: s.busy,
          msg: s.msg,
          ...p,
        });
      }

      useEffect(function () {
        var alive = true;
        fetch(url("api/summary"), { credentials: "same-origin" })
          .then(function (r) {
            return r.ok ? r.json() : Promise.reject(new Error(String(r.status)));
          })
          .then(function (data) {
            if (alive) {
              set({
                loading: false,
                bound: (data && data.binding) || null,
                name: "",
                pass: "",
                consent: "declined",
                busy: false,
                msg: "",
              });
            }
          })
          .catch(function () {
            if (alive) {
              set({
                loading: false,
                bound: null,
                name: "",
                pass: "",
                consent: "declined",
                busy: false,
                msg: t.fail,
              });
            }
          });
        return function () {
          alive = false;
        };
      }, []);

      function submit() {
        var name = s.name.trim();
        var pass = s.pass;
        if (!name) return patch({ msg: t.needName });
        if (!pass) return patch({ msg: t.needPass });
        if (s.busy) return;
        patch({ busy: true, msg: "" });
        fetch(url("api/bind"), {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: name, password: pass }),
        })
          .then(function (r) {
            return r.json().then(function (d) {
              if (!r.ok || !d.ok) throw new Error((d && d.error) || String(r.status));
              return d;
            });
          })
          .then(function (d) {
            var consent = s.consent === "granted" ? "granted" : "declined";
            return fetch(url("api/consent"), {
              method: "POST",
              credentials: "same-origin",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ state: consent }),
            })
              .then(function () {
                return d;
              })
              .catch(function () {
                return d;
              });
          })
          .then(function (d) {
            set({
              loading: false,
              bound: d.binding || (d.label ? { name: d.label } : {}),
              name: "",
              pass: "",
              consent: "declined",
              busy: false,
              msg: t.ok + (s.consent === "granted" ? " " + t.consentOk : ""),
            });
            if (typeof onDone === "function") onDone(d);
          })
          .catch(function (e) {
            patch({ busy: false, msg: String(e.message || e) });
          });
      }

      var inputStyle = {
        width: "100%",
        boxSizing: "border-box",
        padding: "9px 12px",
        borderRadius: "10px",
        border: "1px solid rgba(148,163,184,.35)",
        background: "rgba(15,23,42,.55)",
        color: "#f1f5f9",
        fontSize: "13px",
        outline: "none",
      };
      var labelStyle = { fontSize: "13px", fontWeight: 700, marginBottom: "4px", color: "#e2e8f0" };
      var hintStyle = { fontSize: "11.5px", lineHeight: 1.65, marginBottom: "6px", color: "rgba(226,232,240,.62)" };
      var fieldStyle = { display: "flex", flexDirection: "column", gap: "2px" };
      var rowStyle = { display: "flex", gap: "10px", flexWrap: "wrap", marginTop: "2px" };
      var chipStyle = {
        padding: "7px 12px",
        borderRadius: "10px",
        border: "1px solid rgba(148,163,184,.45)",
        background: "rgba(15,23,42,.55)",
        color: "#e2e8f0",
        fontSize: "12.5px",
        cursor: "pointer",
      };
      var chipOnStyle = Object.assign({}, chipStyle, {
        border: "1px solid rgba(96,165,250,.85)",
        background: "rgba(37,99,235,.35)",
        fontWeight: 700,
      });
      var btnStyle = {
        padding: "9px 18px",
        borderRadius: "10px",
        border: "1px solid rgba(96,165,250,.5)",
        background: "linear-gradient(180deg,#3b82f6,#2563eb)",
        color: "#fff",
        fontSize: "13px",
        fontWeight: 600,
        cursor: "pointer",
        alignSelf: "flex-start",
      };

      function choice(value, label) {
        return h(
          "button",
          {
            type: "button",
            style: s.consent === value ? chipOnStyle : chipStyle,
            onClick: function () {
              patch({ consent: value });
            },
          },
          label
        );
      }

      var body;
      if (s.bound && s.bound.uid) {
        body = h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
          h("span", { style: { fontSize: "13px", opacity: 0.85 } }, t.bound + (s.bound.name || s.bound.label || "")),
          h(
            "button",
            {
              style: Object.assign({}, btnStyle, { background: "transparent", color: "inherit", fontWeight: 500 }),
              onClick: function () {
                set({ loading: false, bound: null, name: "", pass: "", consent: "declined", busy: false, msg: "" });
              },
            },
            t.rebind
          )
        );
      } else {
        body = h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "12px" } },
          h(
            "div",
            { style: fieldStyle },
            h("div", { style: labelStyle }, t.s1),
            h("div", { style: hintStyle }, t.s1hint),
            h("input", {
              style: inputStyle,
              type: "text",
              maxLength: 24,
              value: s.name,
              placeholder: t.namePlaceholder,
              onChange: function (e) {
                patch({ name: e.target.value });
              },
            })
          ),
          h(
            "div",
            { style: fieldStyle },
            h("div", { style: labelStyle }, t.s2),
            h("div", { style: hintStyle }, t.s2hint),
            h("input", {
              style: inputStyle,
              type: "password",
              maxLength: 20,
              value: s.pass,
              placeholder: t.passPlaceholder,
              onChange: function (e) {
                patch({ pass: e.target.value });
              },
              onKeyDown: function (e) {
                if (e.key === "Enter") submit();
              },
            })
          ),
          h(
            "div",
            { style: fieldStyle },
            h("div", { style: labelStyle }, t.s3),
            h("div", { style: hintStyle }, t.s3hint),
            h("div", { style: rowStyle }, choice("granted", t.yes), choice("declined", t.no)),
            h(
              "div",
              { style: Object.assign({}, hintStyle, { marginTop: "6px", marginBottom: 0 }) },
              "当前只有 GitHub Issues 一条通路：没有 GitHub 账号的同学直接选「不愿意」，档案照常保存、照样跨设备，只是不参与共享。"
            )
          ),
          h("button", { style: btnStyle, disabled: s.busy, onClick: submit }, s.busy ? "…" : t.bind)
        );
      }

      return h(
        "div",
        {
          style: {
            border: "1px solid rgba(96,165,250,.35)",
            background: "linear-gradient(180deg, rgba(37,99,235,.14), rgba(15,23,42,.25))",
            borderRadius: "14px",
            padding: "14px 16px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
            flex: "0 0 auto",
          },
        },
        h("div", { style: { fontSize: "14px", fontWeight: 700 } }, t.bindTitle),
        h("div", { style: { fontSize: "12px", lineHeight: 1.6, opacity: 0.72 } }, t.bindIntro),
        body,
        s.msg ? h("div", { style: { fontSize: "12px", color: "#fbbf24" } }, s.msg) : null
      );
    }

    function apply(ctx) {
      var NS_COPY = COPY;
      try {
        ctx.locale.register(NS, NS_COPY);
      } catch {
        /* 旧版本没有 locale.register 时忽略 */
      }
      var t =
        typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS) : function (key) { return COPY.zh[key]; };

      function bumps() {
        return function () {
          var state = useState(0);
          var tick = state[1];
          return shell(
            bindCard(t, function () {
              tick(function (n) {
                return n + 1;
              });
            }),
            h(
              "div",
              { style: { flex: "1 1 auto", minHeight: 0, display: "flex" } },
              frame("profile")
            )
          );
        };
      }

      ctx.slots.inject("conversation.view", function () {
        return ctx.slots.register(
          {
            name: "conversation.view",
            id: "bupt-math-profile",
            order: 40,
            label: function () {
              return t("tab");
            },
            locale: NS,
          },
          bumps()
        );
      });

      ctx.slots.inject("settings.section", function () {
        return ctx.slots.register(
          {
            name: "settings.section",
            id: "bupt-math-tutor",
            order: 120,
            label: function () {
              return t("section");
            },
            locale: NS,
          },
          bumps()
        );
      });

      // 插件详情页（插件 → 已安装 → 点击本插件）里直接嵌我们的面板，
      // 和 billion-context 一样是「点进插件就能用」的常驻入口。
      ctx.slots.inject("plugins.bundle.config", function () {
        return ctx.slots.register(
          { name: "plugins.bundle.config", key: "dsh-plugin-bupt-math-tutor", locale: NS },
          bumps()
        );
      });
    }

    exports.apply = apply;
    exports.inject = ["slots", "locale"];
    return module.exports;
  },
});
