/**
 * 北邮数学答疑 · 客户端插件（Web 端 UI）
 *
 * 两层：
 *   1) 原生绑定卡——不依赖宿主路由，打开页面即可填 API key（走 /__bupt-math/api/bind）；
 *   2) 仪表盘 iframe——宿主插件挂在 /__bupt-math/ 的学习档案页（统计卡、每日训练、错题本、更新日志）。
 *
 * 槽位：
 *   conversation.view  对话顶部「学习档案」页签
 *   settings.section   设置页「北邮数学答疑」区块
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
        bindTitle: "第一步：绑定你自己的 API key",
        bindHint:
          "插件用这串 key 生成你的用户名。同一串 key 在任何电脑、任何新对话里都会接上同一份学习档案（答疑记录、错题、掌握度）。换 key 就是换人。",
        placeholder: "粘贴你的 API key（不会明文保存，只存指纹）",
        bind: "绑定",
        bound: "已绑定：",
        rebind: "换一个 key",
        fail: "面板服务没有响应，请确认插件已启用后重启 Harness。",
        ok: "绑定成功，正在载入你的档案…",
      },
      en: {
        tab: "Study Profile",
        section: "BUPT Math Tutor",
        bindTitle: "Step 1: bind your own API key",
        bindHint:
          "Your username is derived from this key. The same key restores the same study profile (sessions, mistakes, mastery) on any computer and in any new conversation.",
        placeholder: "Paste your API key (only a fingerprint is stored)",
        bind: "Bind",
        bound: "Bound: ",
        rebind: "Use another key",
        fail: "Dashboard service is not responding. Enable the plugin and restart Harness.",
        ok: "Bound. Loading your profile…",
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
      var state = useState({ loading: true, bound: null, draft: "", busy: false, msg: "" });
      var s = state[0];
      var set = state[1];

      useEffect(function () {
        var alive = true;
        fetch(url("api/summary"), { credentials: "same-origin" })
          .then(function (r) {
            return r.ok ? r.json() : Promise.reject(new Error(String(r.status)));
          })
          .then(function (data) {
            if (alive) set({ loading: false, bound: (data && data.binding) || null, draft: "", busy: false, msg: "" });
          })
          .catch(function () {
            if (alive) set({ loading: false, bound: null, draft: "", busy: false, msg: t.fail });
          });
        return function () {
          alive = false;
        };
      }, []);

      function submit() {
        if (!s.draft.trim() || s.busy) return;
        set({ loading: false, bound: s.bound, draft: s.draft, busy: true, msg: "" });
        fetch(url("api/bind"), {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ api_key: s.draft.trim() }),
        })
          .then(function (r) {
            return r.json().then(function (d) {
              if (!r.ok || !d.ok) throw new Error((d && d.error) || String(r.status));
              return d;
            });
          })
          .then(function (d) {
            set({ loading: false, bound: d.binding || { masked: "" }, draft: "", busy: false, msg: t.ok });
            if (typeof onDone === "function") onDone(d);
          })
          .catch(function (e) {
            set({ loading: false, bound: s.bound, draft: s.draft, busy: false, msg: String(e.message || e) });
          });
      }

      var inputStyle = {
        flex: "1 1 260px",
        minWidth: "180px",
        padding: "9px 12px",
        borderRadius: "10px",
        border: "1px solid rgba(148,163,184,.35)",
        background: "rgba(15,23,42,.55)",
        color: "inherit",
        fontSize: "13px",
        outline: "none",
      };
      var btnStyle = {
        padding: "9px 18px",
        borderRadius: "10px",
        border: "1px solid rgba(96,165,250,.5)",
        background: "linear-gradient(180deg,#3b82f6,#2563eb)",
        color: "#fff",
        fontSize: "13px",
        fontWeight: 600,
        cursor: "pointer",
      };

      var body;
      if (s.bound) {
        body = h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
          h("span", { style: { fontSize: "13px", opacity: 0.85 } }, t.bound + (s.bound.masked || s.bound.label || "")),
          h(
            "button",
            {
              style: Object.assign({}, btnStyle, { background: "transparent", color: "inherit", fontWeight: 500 }),
              onClick: function () {
                set({ loading: false, bound: null, draft: "", busy: false, msg: "" });
              },
            },
            t.rebind
          )
        );
      } else {
        body = h(
          "div",
          { style: { display: "flex", gap: "10px", flexWrap: "wrap" } },
          h("input", {
            style: inputStyle,
            type: "password",
            value: s.draft,
            placeholder: t.placeholder,
            onChange: function (e) {
              set({ loading: s.loading, bound: s.bound, draft: e.target.value, busy: s.busy, msg: s.msg });
            },
            onKeyDown: function (e) {
              if (e.key === "Enter") submit();
            },
          }),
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
        h("div", { style: { fontSize: "12px", lineHeight: 1.6, opacity: 0.72 } }, t.bindHint),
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
          function () {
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
          }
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
          function () {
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
                frame("settings", { minHeight: "520px" })
              )
            );
          }
        );
      });

      // 插件详情页（插件 → 已安装 → 点击本插件）里直接嵌我们的面板，
      // 和 billion-context 一样是「点进插件就能用」的常驻入口。
      ctx.slots.inject("plugins.bundle.config", function () {
        return ctx.slots.register(
          { name: "plugins.bundle.config", key: "dsh-plugin-bupt-math-tutor", locale: NS },
          function () {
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
                frame("settings", { minHeight: "560px" })
              )
            );
          }
        );
      });
    }

    exports.apply = apply;
    exports.inject = ["slots", "locale"];
    return module.exports;
  },
});
