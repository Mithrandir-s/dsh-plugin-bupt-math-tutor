/**
 * 北邮数学答疑 · 客户端插件（Web 端 UI）
 *
 * 与 billion-context 同一套思路：宿主插件已经通过 /__bupt-math/ 提供了仪表盘页面，
 * 这里只负责把它放进 DSH 的界面槽位——
 *   conversation.view  对话内「学习档案」页签
 *   settings.section   设置页「北邮数学答疑」区块
 *
 * 全部走同一个源的相对路径，不需要知道端口，也不需要跨域配置。
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-bupt-math-tutor",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var React = require("react");
    var h = React.createElement;
    var PREFIX = "/__bupt-math/";

    /** 页面可能在 DSH Web、桌面壳或远程访问下打开，统一用当前页面源拼绝对地址。 */
    function baseOrigin() {
      try {
        return window.location.origin;
      } catch {
        return "";
      }
    }

    function frame(view, opts) {
      var style = Object.assign(
        {
          display: "block",
          width: "100%",
          height: "100%",
          minHeight: "420px",
          border: "none",
          background: "transparent",
          colorScheme: "normal",
        },
        opts || {}
      );
      return h("iframe", {
        src: baseOrigin() + PREFIX + "?embed=1&view=" + encodeURIComponent(view),
        title: "北邮数学答疑",
        style: style,
        allow: "clipboard-write",
      });
    }

    function shell(child, pad) {
      return h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            height: "100%",
            minHeight: 0,
            padding: pad || 0,
          },
        },
        child
      );
    }

    function apply(ctx) {
      ctx.slots.inject("conversation.view", () =>
        ctx.slots.register(
          {
            name: "conversation.view",
            id: "bupt-math-profile",
            order: 40,
            label: () => "学习档案",
          },
          () =>
            shell(
              h(
                "div",
                { style: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" } },
                frame("profile")
              )
            )
        )
      );

      ctx.slots.inject("settings.section", () =>
        ctx.slots.register(
          {
            name: "settings.section",
            id: "bupt-math-tutor",
            order: 120,
            label: () => "北邮数学答疑",
          },
          () =>
            shell(
              h(
                "div",
                { style: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" } },
                frame("settings", { minHeight: "520px" })
              ),
              0
            )
        )
      );
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    return module.exports;
  },
});
