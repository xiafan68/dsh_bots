window.__ModuleLoader__.load({
  id: "@dsh-external/dsh-bots",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var react = require("react");
    var { createPortal } = require("react-dom");
    var Fragment = react.Fragment;
    // 必须用 createElement：jsx(type, props, key) 会丢掉第三个及之后的孩子。
    var h = react.createElement;

    var API = "/dsh-bots/api";
    var pluginCtx = null;
    var botsById = {};
    var bindingsBySession = {};
    var bindingListeners = [];
    var directoryLoaded = false;

    function publishDirectory(data) {
      directory = data;
      directoryLoaded = true;
      var next = {};
      (data.bots || []).forEach(function (bot) { next[bot.id] = bot; });
      botsById = next;
      var map = {};
      (data.bindings || []).forEach(function (binding) {
        if (binding && binding.sessionId) map[binding.sessionId] = binding;
      });
      bindingsBySession = map;
      bindingListeners.slice().forEach(function (fn) {
        try { fn(); } catch (e) { /* ignore */ }
      });
    }

    function subscribeBindings(fn) {
      bindingListeners.push(fn);
      return function () {
        var index = bindingListeners.indexOf(fn);
        if (index >= 0) bindingListeners.splice(index, 1);
      };
    }
    var NS = "dsh-bots";
    var EMOJIS = ["🤖", "🧭", "✨", "🛠️", "📚", "🧪", "🧠", "🎨", "📊", "🔍", "💬", "🗂️"];

    var LANES = [
      { id: "you", title: "等你", statuses: ["in_review", "blocked"], hint: "待验收 / 受阻" },
      { id: "doing", title: "处理中", statuses: ["in_progress"], hint: "agent 正在干" },
      { id: "todo", title: "等待认领", statuses: ["todo"], hint: "可以派了" },
      { id: "done", title: "已完成", statuses: ["done", "canceled"], collapsed: true },
      { id: "backlog", title: "待立项", statuses: ["backlog"], collapsed: true },
    ];

    var STATUS_LABEL = {
      backlog: "待立项",
      todo: "待办",
      in_progress: "处理中",
      in_review: "待验收",
      done: "已完成",
      blocked: "受阻",
      canceled: "已取消",
    };

    var PRIORITY_LABEL = { low: "低", normal: "普通", high: "高", urgent: "紧急" };

    function api(path, options) {
      var opts = options || {};
      var headers = { accept: "application/json" };
      // GET 不带 body 时不要发 content-type：本地网关会把它当成写请求处理。
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      return fetch(path.startsWith("/skills?") ? "/dsh-bots" + path : API + path, {
        method: opts.method || "GET",
        headers: headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      }).then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            if (!res.ok) throw new Error(data && data.error ? data.error : "HTTP " + res.status);
            return data;
          });
      });
    }

    function ensureStyle() {
      if (document.getElementById("dsh-bots-style")) return;
      var style = document.createElement("style");
      style.id = "dsh-bots-style";
      style.textContent = [
        ".dxb{display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;color:var(--dsw-alias-text-primary,#111)}",
        ".dxb-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:9px 12px 8px;border-bottom:1px solid var(--dsw-alias-border-subtle,#e5e7eb)}",
        ".dxb-head .dxb-btn{padding:3px 9px;font-size:11.5px;white-space:nowrap}",
        ".dxb-title{font-weight:600;font-size:14px;margin-right:auto;display:flex;align-items:center;gap:6px}",
        ".dxb-tabs{display:flex;gap:2px;background:var(--dsw-alias-bg-subtle,#f3f4f6);border-radius:8px;padding:2px}",
        ".dxb-tab{border:0;background:transparent;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:12px;color:var(--dsw-alias-text-secondary,#4b5563)}",
        ".dxb-tab.on{background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-text-primary,#111);box-shadow:0 1px 2px rgba(0,0,0,.08)}",
        ".dxb-btn{border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);background:var(--dsw-alias-bg-elevated,#fff);border-radius:7px;padding:4px 10px;cursor:pointer;font-size:12px;color:inherit}",
        ".dxb-btn.danger{color:#c0392b;border-color:color-mix(in srgb,#c0392b 30%,transparent)}",
        ".dxb-btn.danger:hover{background:color-mix(in srgb,#c0392b 8%,transparent)}",
        ".dxb-btn:hover{background:var(--dsw-alias-bg-hover,#f3f4f6)}",
        ".dxb-btn.primary{background:var(--dsw-alias-accent,#2563eb);border-color:transparent;color:#fff}",
        ".dxb-btn.ghost{border-color:transparent;background:transparent}",
        ".dxb-btn:disabled{opacity:.5;cursor:default}",
        ".dxb-body{flex:1;min-height:0;overflow:auto;padding:10px 12px 16px}",
        ".dxb-card{background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;padding:8px;cursor:pointer;display:flex;flex-direction:column;gap:5px;min-width:0}",
        ".dxb-card.dim{opacity:.72}",
        ".dxb-card-meta{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-text-tertiary,#9ca3af)}",
        ".dxb-avatar{width:18px;height:18px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;background:var(--dsw-alias-bg-subtle,#f3f4f6)}",
        ".dxb-avatar.lg{width:34px;height:34px;font-size:18px;border-radius:10px}",
        ".dxb-prio{width:6px;height:6px;border-radius:50%;display:inline-block}",
        ".dxb-prio.high{background:#f59e0b}.dxb-prio.urgent{background:#ef4444}.dxb-prio.normal{background:#9ca3af}.dxb-prio.low{background:#cbd5e1}",
        ".dxb-chip{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-bg-subtle,#f3f4f6);color:var(--dsw-alias-text-secondary,#4b5563)}",
        ".dxb-chip.wait{background:color-mix(in srgb,var(--dsw-alias-warning,#f59e0b) 14%,transparent);color:var(--dsw-alias-warning,#b45309)}",
        ".dxb-chip.disabled{background:color-mix(in srgb,#64748b 14%,transparent);color:#64748b}",
        ".dxb-chip.id{font-family:ui-monospace,monospace}",
        ".dxb-empty{font-size:12px;color:var(--dsw-alias-text-tertiary,#9ca3af);padding:14px 4px;text-align:center}",
        ".dxb-bots{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}",
        ".dxb-bot{border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);background:var(--dsw-alias-bg-elevated,#fff);border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px}",
        ".dxb-bot-top{display:flex;gap:8px;align-items:center}",
        ".dxb-bot-name{font-weight:600;font-size:13px}",
        ".dxb-bot-name.disabled,.dxb-item.disabled{opacity:.68}",
        ".dxb-bot-sub{font-size:11px;color:var(--dsw-alias-text-tertiary,#9ca3af)}",
        ".dxb-bot-actions{display:flex;gap:6px;flex-wrap:wrap}",
        ".dxb-mask{position:fixed;inset:0;background:rgba(15,23,42,.35);display:flex;align-items:center;justify-content:center;z-index:80;padding:24px}",
        ".dxb-dialog{background:var(--dsw-alias-bg-elevated,#fff);border-radius:12px;width:min(620px,100%);max-height:86vh;display:flex;flex-direction:column;box-shadow:0 18px 50px rgba(0,0,0,.22)}",
        ".dxb-dialog-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-subtle,#e5e7eb);font-weight:600}",
        ".dxb-dialog-body{padding:12px 14px;overflow:auto;display:flex;flex-direction:column;gap:10px}",
        ".dxb-dialog-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-subtle,#e5e7eb)}",
        ".dxb-field{display:flex;flex-direction:column;gap:4px}",
        ".dxb-field label{font-size:11px;color:var(--dsw-alias-text-secondary,#4b5563)}",
        ".dxb-input,.dxb-textarea,.dxb-select{border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);background:var(--dsw-alias-bg-elevated,#fff);border-radius:7px;padding:6px 8px;font-size:12.5px;color:inherit;font-family:inherit;width:100%;box-sizing:border-box}",
        ".dxb-textarea{min-height:110px;resize:vertical;line-height:1.5}",
        ".dxb-row{display:flex;gap:10px}.dxb-row>*{flex:1}",
        ".dxb-icons{display:flex;gap:6px;flex-wrap:wrap}",
        ".dxb-icon{border:1px solid transparent;background:var(--dsw-alias-bg-subtle,#f3f4f6);border-radius:8px;width:32px;height:32px;font-size:16px;cursor:pointer}",
        ".dxb-icon.on{border-color:var(--dsw-alias-accent,#2563eb);background:var(--dsw-alias-bg-elevated,#fff)}",
        ".dxb-comments{display:flex;flex-direction:column;gap:6px;max-height:170px;overflow:auto;border-top:1px dashed var(--dsw-alias-border-subtle,#e5e7eb);padding-top:8px}",
        ".dxb-comment{font-size:12px;line-height:1.5;background:var(--dsw-alias-bg-subtle,#f7f7f8);border-radius:7px;padding:6px 8px;white-space:pre-wrap}",
        ".dxb-comment b{font-weight:600;margin-right:4px}",
        ".dxb-thread{display:flex;flex-direction:column;gap:10px;margin:24px 0 0}",
        ".dxb-thread-head{display:flex;align-items:center;gap:8px;margin-bottom:2px}",
        ".dxb-thread-title{font-size:14px;font-weight:650;letter-spacing:-.1px}",
        ".dxb-thread-count{font-size:11px;color:var(--wb-dim,#657182);background:var(--wb-soft,#f5f6f8);border-radius:999px;padding:2px 7px}",
        ".dxb-thread-list{display:flex;flex-direction:column;gap:9px;max-height:min(54vh,560px);overflow:auto;padding:2px 3px 2px 1px;scrollbar-gutter:stable}",
        ".dxb-thread-message{display:flex;align-items:flex-start;gap:9px;min-width:0}",
        ".dxb-thread-message.human{flex-direction:row-reverse}",
        ".dxb-thread-message.human .dxb-thread-bubble{background:color-mix(in srgb,var(--wb-blue,#3065c6) 8%,var(--dsw-alias-bg-elevated,#fff));border-color:color-mix(in srgb,var(--wb-blue,#3065c6) 20%,var(--wb-border,#e4e7eb))}",
        ".dxb-thread-avatar{flex:none;width:28px;height:28px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;background:var(--wb-soft,#f5f6f8);color:var(--wb-dim,#657182);font-size:12px;font-weight:650}",
        ".dxb-thread-message.human .dxb-thread-avatar{background:color-mix(in srgb,var(--wb-blue,#3065c6) 12%,transparent);color:var(--wb-blue,#3065c6)}",
        ".dxb-thread-main{min-width:0;max-width:min(88%,760px);display:flex;flex-direction:column;gap:3px}",
        ".dxb-thread-message.human .dxb-thread-main{align-items:flex-end}",
        ".dxb-thread-meta{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--wb-dim,#657182);padding:0 3px}",
        ".dxb-thread-meta strong{font-weight:650;color:var(--dsw-alias-text-primary,#1f2328)}",
        ".dxb-thread-bubble{width:100%;padding:10px 12px;border:1px solid var(--wb-border,#e4e7eb);border-radius:11px;background:var(--dsw-alias-bg-subtle,#f7f8f9);overflow-wrap:anywhere}",
        ".dxb-thread-composer{display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid var(--wb-border,#e4e7eb);border-radius:12px;background:var(--dsw-alias-bg-subtle,#f9fafb)}",
        ".dxb-thread-composer .dxb-textarea{min-height:82px;background:var(--dsw-alias-bg-elevated,#fff)}",
        ".dxb-thread-actions{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}",
        ".dxb-thread-continue{display:flex;align-items:flex-start;gap:7px;min-width:0;color:var(--dsw-alias-text-secondary,#526178);font-size:12px;line-height:1.45;cursor:pointer}",
        ".dxb-thread-continue input{margin-top:2px;accent-color:var(--wb-blue,#3065c6)}",
        ".dxb-thread-continue small{display:block;color:var(--wb-dim,#657182);font-size:11px}",
        ".dxb-thread-empty{padding:16px;border:1px dashed var(--wb-border,#e4e7eb);border-radius:10px;color:var(--wb-dim,#657182);font-size:12px;text-align:center}",
        ".dxb-err{color:#ef4444;font-size:12px;padding:4px 12px}",
        ".dxb-check{display:flex;align-items:center;gap:6px;font-size:12px}",
        // --- 覆盖：更紧凑的头部、自适应 5 列泳道、卡片与 Toast ---
        ".dxb{background:var(--dsw-alias-bg-root,transparent);-webkit-font-smoothing:antialiased}",
        ".dxb *{box-sizing:border-box}",
        ".dxb-head{min-height:46px;height:auto;padding:4px 12px;gap:8px;row-gap:6px;flex-wrap:wrap;background:var(--dsw-alias-bg-root,transparent)}",
        ".dxb-title{font-size:13px;font-weight:600;letter-spacing:.01em}",
        ".dxb-title .dxb-glyph{opacity:.75}",
        ".dxb-tabs{background:var(--dsw-alias-bg-subtle,#f3f4f6);border-radius:9px;padding:2px;gap:0}",
        ".dxb-tab{padding:4px 12px;border-radius:7px;font-size:12px;transition:background .12s}",
        ".dxb-tab:not(.on):hover{color:var(--dsw-alias-text-primary,#111)}",
        ".dxb-btn{height:26px;padding:0 10px;border-radius:7px;font-size:12px;line-height:1;transition:background .12s,border-color .12s,color .12s}",
        ".dxb-btn.primary{background:var(--dsw-alias-accent,#2563eb);box-shadow:0 1px 2px rgba(37,99,235,.25)}",
        ".dxb-btn.primary:hover{filter:brightness(1.05)}",
        ".dxb-btn.ghost:hover{background:var(--dsw-alias-bg-subtle,#f3f4f6)}",
        ".dxb-btn.danger{color:#dc2626}",
        ".dxb-body{padding:12px 12px 18px}",
        ".dxb-lanes{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;align-items:start}",
        // Fixed-track fallback for narrow viewports: mixing `1fr` with an
        // overflow container can oscillate (layout <-> scrollbar) and pin the
        // renderer at 100% CPU, so the two are kept mutually exclusive.
        "@media (max-width: 980px){.dxb-lanes{grid-template-columns:repeat(5,196px);overflow-x:auto;overflow-y:visible;padding-bottom:6px}}",
        "@media (max-width: 720px){.dxb-lanes{grid-template-columns:repeat(2,minmax(0,1fr));overflow-x:visible}}",
        ".dxb-lane{border:1px solid var(--dsw-alias-border-subtle,#e8eaed);border-radius:10px;padding:8px;gap:7px;min-height:96px;min-width:0;width:auto;display:flex;flex-direction:column;background:var(--dsw-alias-bg-subtle,#f7f7f8);transition:border-color .12s}",
        ".dxb-lane:hover{border-color:var(--dsw-alias-border,#d9dce1)}",
        ".dxb-lane.you{background:color-mix(in srgb,var(--dsw-alias-warning,#f59e0b) 7%,var(--dsw-alias-bg-subtle,#f7f7f8));border-color:color-mix(in srgb,var(--dsw-alias-warning,#f59e0b) 26%,transparent)}",
        ".dxb-lane.done,.dxb-lane.backlog{opacity:.92}",
        ".dxb-lane-head{font-size:12px;font-weight:600;height:20px;color:var(--dsw-alias-text-secondary,#4b5563)}",
        ".dxb-count{min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--dsw-alias-border-subtle,#e8eaed);font-size:11px;font-weight:500;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-text-tertiary,#6b7280)}",
        ".dxb-lane-hint{margin-top:-3px;font-size:11px}",
        ".dxb-card{padding:9px 10px;gap:6px;border-radius:9px;box-shadow:0 1px 1px rgba(16,24,40,.03);transition:transform .12s,box-shadow .12s,border-color .12s}",
        ".dxb-card:hover{transform:translateY(-1px);box-shadow:0 4px 12px rgba(16,24,40,.1);border-color:var(--dsw-alias-border,#c9cdd4)}",
        ".dxb-card:focus-visible{outline:2px solid var(--dsw-alias-accent,#2563eb);outline-offset:1px}",
        ".dxb-card-title{font-size:12.5px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}",
        ".dxb-card-meta{gap:5px;font-size:11px}",
        ".dxb-chip{padding:1px 6px;line-height:16px;font-weight:500}",
        ".dxb-chip.id{color:var(--dsw-alias-text-tertiary,#6b7280);background:transparent;border:1px solid var(--dsw-alias-border-subtle,#e8eaed)}",
        ".dxb-prio{width:6px;height:6px;margin-left:auto}",
        ".dxb-avatar{width:20px;height:20px;border-radius:6px;color:var(--dsw-alias-text-secondary,#4b5563);border:1px solid var(--dsw-alias-border-subtle,#e8eaed);background:var(--dsw-alias-bg-elevated,#fff)}",
        ".dxb-avatar.lg{width:36px;height:36px;border-radius:10px}",
        ".dxb-glyph{display:block}",
        ".dxb-glyph-emoji{line-height:1}",
        ".dxb-empty{font-size:12px;color:var(--dsw-alias-text-tertiary,#9ca3af);padding:18px 6px;text-align:center;border:1px dashed var(--dsw-alias-border-subtle,#e8eaed);border-radius:8px;background:transparent}",
        ".dxb-bots{grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px}",
        ".dxb-bot{padding:12px;gap:10px;border-radius:11px;min-height:124px;justify-content:space-between;transition:box-shadow .12s,border-color .12s,transform .12s}",
        ".dxb-bot:hover{box-shadow:0 4px 14px rgba(16,24,40,.08);border-color:var(--dsw-alias-border,#d9dce1);transform:translateY(-1px)}",
        ".dxb-bot-name{font-size:13px;display:flex;align-items:center;gap:6px}",
        ".dxb-bot-sub{font-size:11px;color:var(--dsw-alias-text-tertiary,#6b7280);line-height:1.5}",
        ".dxb-skill{font-size:10.5px;padding:1px 6px;border-radius:5px;background:var(--dsw-alias-bg-subtle,#f3f4f6);color:var(--dsw-alias-text-secondary,#4b5563)}",
        ".dxb-bot-actions{gap:6px}",
        ".dxb-mask{backdrop-filter:blur(1.5px);background:rgba(15,23,42,.32)}",
        ".dxb-dialog{border-radius:13px;width:min(640px,100%);box-shadow:0 24px 60px rgba(15,23,42,.28)}",
        ".dxb-dialog-head{padding:13px 16px;font-size:13px}",
        ".dxb-dialog-body{padding:14px 16px;gap:12px}",
        ".dxb-dialog-foot{padding:11px 16px;gap:8px}",
        ".dxb-field label{font-size:11px;font-weight:500;color:var(--dsw-alias-text-secondary,#4b5563)}",
        ".dxb-input,.dxb-textarea,.dxb-select{padding:7px 9px;border-radius:8px;font-size:12.5px;transition:border-color .12s,box-shadow .12s}",
        ".dxb-input:focus,.dxb-textarea:focus,.dxb-select:focus{outline:none;border-color:var(--dsw-alias-accent,#2563eb);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-accent,#2563eb) 16%,transparent)}",
        ".dxb-icons{gap:7px}",
        ".dxb-icon{width:34px;height:34px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-text-secondary,#4b5563)}",
        ".dxb-icon.on{color:var(--dsw-alias-accent,#2563eb);border-color:var(--dsw-alias-accent,#2563eb);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-accent,#2563eb) 14%,transparent)}",
        ".dxb-icon:hover{border-color:var(--dsw-alias-border,#c9cdd4)}",
        ".dxb-toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);background:#111827;color:#fff;font-size:12px;padding:8px 14px;border-radius:999px;box-shadow:0 10px 30px rgba(0,0,0,.25);z-index:120;max-width:70vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".dxb-toast.err{background:#b91c1c}",
        ".dxb-row-badge{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:6px;color:var(--dsw-alias-text-secondary,#6b7280);background:var(--dsw-alias-bg-subtle,#f2f3f5);flex:none}",
        ".dxb-row-badge.crown{color:var(--dsw-alias-accent,#2563eb);background:color-mix(in srgb,var(--dsw-alias-accent,#2563eb) 12%,transparent)}",
        ".dxb-row-badge svg{display:block}",
        ".dxb-chip.ws{max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,monospace;font-size:10px}",
        ".dxb-session{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--dsw-alias-border-subtle,#e8eaed);border-radius:10px;background:var(--dsw-alias-bg-subtle,#f7f8f9)}",
        ".dxb-session-main{flex:1;min-width:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
        ".dxb-session-label{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-text-tertiary,#8b9099)}",
        ".dxb-session-id{font-family:ui-monospace,monospace;font-size:11px;color:var(--dsw-alias-text-secondary,#5b6270);background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--dsw-alias-border-subtle,#e8eaed);border-radius:6px;padding:1px 6px;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".dxb-session-warn{font-size:11px;color:#b45309}",
        ".dxb-muted{font-size:11px;color:var(--dsw-alias-text-tertiary,#9aa0a8)}",
        ".dxb-side{display:flex;flex-direction:column;gap:10px;padding:12px 12px 16px;height:100%;min-height:0;overflow:auto}",
        ".dxb-side-head{display:flex;align-items:center;gap:8px;padding-bottom:2px}",
        ".dxb-side-title{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-text-tertiary,#8b9099)}",
        ".dxb-side-title .dxb-glyph{opacity:.7}",
        ".dxb-side-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;font-size:11px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--dsw-alias-text-secondary,#6b7280);background:var(--dsw-alias-bg-subtle,#f2f3f5)}",
        ".dxb-icon-btn{margin-left:auto;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-text-tertiary,#8b9099);cursor:pointer;font-size:13px;line-height:1}",
        ".dxb-icon-btn:hover{background:var(--dsw-alias-bg-subtle,#f2f3f5);color:var(--dsw-alias-text-primary,#1f2328)}",
        ".dxb-side-filter{width:100%;box-sizing:border-box;padding:6px 9px;border:1px solid var(--dsw-alias-border-subtle,#e8eaed);border-radius:8px;background:var(--dsw-alias-bg-subtle,#f7f8f9);font-size:12px;color:var(--dsw-alias-text-primary,#1f2328);outline:none}",
        ".dxb-side-filter:focus{border-color:var(--dsw-alias-accent,#2563eb);background:var(--dsw-alias-bg-elevated,#fff)}",
        ".dxb-side-list{display:flex;flex-direction:column;gap:4px;min-height:0}",
        ".dxb-side-row{display:flex;align-items:center;gap:10px;width:100%;box-sizing:border-box;padding:8px 8px;border:1px solid transparent;border-radius:10px;background:transparent;text-align:left;cursor:pointer;min-width:0;transition:background .12s ease,border-color .12s ease}",
        ".dxb-side-row:hover{background:var(--dsw-alias-bg-subtle,#f4f5f7);border-color:var(--dsw-alias-border-subtle,#e8eaed)}",
        ".dxb-side-row:active{background:var(--dsw-alias-bg-subtle,#eef0f3)}",
        ".dxb-side-row:focus-visible{outline:2px solid var(--dsw-alias-accent,#2563eb);outline-offset:1px}",
        ".dxb-side-row.busy{opacity:.6}",
        ".dxb-side-avatar{flex:none;width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:9px;color:var(--dsw-alias-text-secondary,#5b6270);background:var(--dsw-alias-bg-subtle,#eff1f4)}",
        ".dxb-side-row.crown .dxb-side-avatar{color:var(--dsw-alias-accent,#2563eb);background:color-mix(in srgb,var(--dsw-alias-accent,#2563eb) 11%,transparent)}",
        ".dxb-side-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}",
        ".dxb-side-name{font-size:13px;font-weight:600;color:var(--dsw-alias-text-primary,#1f2328);display:flex;align-items:center;gap:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".dxb-side-pill{flex:none;font-size:10px;font-weight:600;line-height:16px;padding:0 6px;border-radius:999px;color:var(--dsw-alias-accent,#2563eb);background:color-mix(in srgb,var(--dsw-alias-accent,#2563eb) 11%,transparent)}",
        ".dxb-side-sub{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-text-tertiary,#9aa0a8);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".dxb-dot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-border,#d5d9de);flex:none}",
        ".dxb-dot.on{background:#22c55e}",
        ".dxb-side-sep{opacity:.55}",
        ".dxb-side-go{flex:none;font-size:11px;font-weight:600;color:var(--dsw-alias-text-tertiary,#9aa0a8);opacity:0;transition:opacity .12s ease,color .12s ease}",
        ".dxb-side-row:hover .dxb-side-go{opacity:1;color:var(--dsw-alias-accent,#2563eb)}",
        ".dxb-side-row:hover .dxb-side-go{opacity:1;color:var(--dsw-alias-accent,#2563eb)}",
        ".dxb-side-foot{font-size:11px;color:var(--dsw-alias-text-tertiary,#b0b5bc);padding:2px 2px 0}",
        ".dxb-side-hint{font-size:11px;color:var(--dsw-alias-text-tertiary,#9aa0a8);margin-top:4px}",
        ".dxb-lane::-webkit-scrollbar,.dxb-body::-webkit-scrollbar{width:8px;height:8px}",
        ".dxb-lane::-webkit-scrollbar-thumb,.dxb-body::-webkit-scrollbar-thumb{background:rgba(120,120,130,.25);border-radius:4px}",
        // --- 外部 agent（ACP）相关 ---
        ".dxb-badge-acp{font-size:10px;font-weight:600;line-height:15px;padding:0 5px;border-radius:5px;background:color-mix(in srgb,#8b5cf6 15%,transparent);color:#7c3aed}",
        ".dxb-transcript{display:flex;flex-direction:column;gap:6px;max-height:46vh;overflow:auto;border:1px solid var(--dsw-alias-border-subtle,#e8eaed);border-radius:10px;padding:9px;background:var(--dsw-alias-bg-subtle,#f7f8f9);min-height:120px}",
        ".dxb-ev{font-size:12px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:7px;padding:5px 8px;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--dsw-alias-border-subtle,#eef0f3)}",
        ".dxb-ev.user{background:color-mix(in srgb,var(--dsw-alias-accent,#2563eb) 9%,var(--dsw-alias-bg-elevated,#fff))}",
        ".dxb-ev.thought{opacity:.62;font-style:italic}",
        ".dxb-ev.tool{font-family:ui-monospace,monospace;font-size:11px;border-left:3px solid color-mix(in srgb,#8b5cf6 55%,transparent)}",
        ".dxb-ev.tool .dxb-ev-title{font-weight:600;font-family:inherit}",
        ".dxb-ev.status{color:var(--dsw-alias-text-tertiary,#8b9099);font-size:11px;background:transparent;border-style:dashed}",
        ".dxb-ev.error{color:#b91c1c;background:color-mix(in srgb,#dc2626 8%,transparent)}",
        ".dxb-run-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-text-secondary,#5b6270)}",
        ".dxb-runtime{border:1px solid var(--dsw-alias-border-subtle,#e8eaed);border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:9px;background:var(--dsw-alias-bg-subtle,#f9fafb)}",
        ".dxb-note{font-size:11px;line-height:1.55;color:var(--dsw-alias-text-tertiary,#8b9099)}",
        ".dxb-live{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#16a34a}",
        ".dxb-transcript::-webkit-scrollbar{width:8px}",
        ".dxb-transcript::-webkit-scrollbar-thumb{background:rgba(120,120,130,.25);border-radius:4px}",
        `.dxb{--wb-border:var(--dsw-alias-border-subtle,#e4e7eb);--wb-soft:var(--dsw-alias-bg-subtle,#f5f6f8);--wb-dim:var(--dsw-alias-text-secondary,#657182);--wb-blue:var(--dsw-alias-text-accent,#3065c6);container-type:inline-size;min-width:0;width:100%;line-height:1.55}
.dxb-inline,.dxb-counter{display:inline-flex;align-items:center;gap:4px;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#526178);background:var(--dsw-alias-bg-subtle,#f4f6f8);border:1px solid var(--dsw-alias-border-subtle,#e2e6ed);border-radius:7px;padding:3px 8px;white-space:nowrap}
.dxb-inline{cursor:pointer}.dxb-inline:hover{color:var(--dsw-alias-text-primary,#182436)}.dxb-counter{color:var(--dsw-alias-text-accent,#2c60bf);font-size:11px;padding:1px 5px;border:0}
.dxb-inline.reused{color:var(--dsw-alias-warning,#b45309);background:color-mix(in srgb,var(--dsw-alias-warning,#f59e0b) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-warning,#f59e0b) 28%,transparent)}
.dxb-mention-chip{display:inline-flex;align-items:baseline;gap:3px;max-width:240px;padding:0 5px;border-radius:var(--dsw-radius-sm,5px);color:var(--dsw-alias-state-business-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 9%,transparent);font:inherit;line-height:inherit;vertical-align:baseline;border:0;text-decoration:none}
button.dxb-mention-chip{cursor:pointer}
button.dxb-mention-chip:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 16%,transparent)}
.dxb-mention-chip .dxb-glyph{flex:none;align-self:center}
.dxb-mention-chip-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dxb-body.dxb-space{padding:0;display:flex;flex-direction:column}.dxb-queue{display:flex;flex-direction:column;min-height:0;flex:1}
.dxb-filters,.dxb-between,.dxb-flex{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.dxb-between{justify-content:space-between}.dxb-filters{padding:12px 18px;border-bottom:1px solid var(--wb-border)}.dxb-filters .dxb-select,.dxb-filters .dxb-input{width:auto;min-width:0;max-width:200px;flex:1 1 110px}
.dxb-split{display:grid;grid-template-columns:clamp(245px,32%,360px) minmax(0,1fr);min-height:0;flex:1}.dxb-items,.dxb-details,.dxb-summary{min-width:0;overflow:auto}.dxb-items{padding:12px;border-right:1px solid var(--wb-border);background:var(--wb-soft)}
.dxb-item{display:flex;flex-direction:column;gap:5px;width:100%;text-align:left;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--wb-border);color:inherit;border-radius:10px;padding:12px 13px;margin-bottom:8px;cursor:pointer;font:inherit;overflow-wrap:anywhere}
.dxb-item:hover{border-color:var(--wb-dim)}.dxb-item.active{border-color:color-mix(in srgb,var(--wb-blue) 58%,transparent);background:color-mix(in srgb,var(--wb-blue) 7%,var(--dsw-alias-bg-elevated,#fff))}
.dxb-item>.dxb-between{width:100%;flex-wrap:nowrap;align-items:flex-start}.dxb-item strong{font-size:14px;font-weight:550;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dxb small,.dxb-summary p{color:var(--wb-dim);font-size:12px}.dxb small.dxb-status{border-radius:5px;padding:2px 7px;background:var(--wb-soft);white-space:nowrap;font-size:11px}.dxb small.blocked{background:#fff1d8;color:#8e4c09}.dxb small.in_review{background:#e8efff;color:#3157bc}.dxb small.in_progress{background:#dff5ed;color:#146453}
.dxb-summary{padding:24px clamp(16px,3cqw,42px);width:100%;max-width:880px;margin:0 auto;box-sizing:border-box;overflow-wrap:anywhere}
.dxb-summary h2{font-size:21px;letter-spacing:-.3px;margin:10px 0}.dxb-summary h4{font-size:14px;margin:21px 0 9px}.dxb-summary p{font-size:13px;white-space:pre-wrap;line-height:1.75;margin:8px 0 15px}.dxb-summary>.dxb-flex{margin:14px 0}.dxb-summary>.dxb-between{margin-bottom:8px}
.dxb-outcome,.dxb-decision,.dxb-history{border-radius:10px;margin:14px 0;padding:13px 15px;background:var(--wb-soft)}.dxb-outcome p,.dxb-history p{margin:6px 0 0}.dxb-decision{background:color-mix(in srgb,var(--wb-blue) 5%,transparent);border:1px solid color-mix(in srgb,var(--wb-blue) 15%,transparent)}.dxb-decision textarea.dxb-textarea{margin:10px 0;min-height:68px}.dxb-decision small{display:block;margin-top:9px}.dxb-summary summary{cursor:pointer}.dxb-summary details{border-top:1px solid var(--wb-border);padding:13px 0}.dxb-blank{text-align:center;color:var(--wb-dim);padding:55px 22px}.dxb .dxb-prev{display:none}.dxb .dxb-description{max-height:140px;overflow:auto}.dxb-dialog-foot{flex-wrap:wrap}.dxb .dxb-head{padding:9px 15px}.dxb .dxb-tabs{flex-shrink:0}
.dxb :focus-visible,.dxb-inline:focus-visible{outline:2px solid var(--dsw-alias-text-accent,#3165dc);outline-offset:2px}
@container (max-width:640px){.dxb-split{display:flex;flex-direction:column}.dxb-queue .dxb-split.focused .dxb-items,.dxb-queue .dxb-split:not(.focused) .dxb-details{display:none}.dxb .dxb-prev{display:block;margin:12px 14px 0}.dxb-items{border:none}.dxb-directory .dxb-items{display:flex;flex:none;gap:8px}.dxb-directory .dxb-item{min-width:144px;width:auto;flex:none;margin:0}.dxb-summary{padding:16px}.dxb-filters{padding:10px}.dxb-head .dxb-title{display:none}.dxb-summary h2{font-size:18px}.dxb .dxb-row{flex-wrap:wrap}.dxb-mask{padding:8px}}
.dxb .dxb-comment{white-space:normal;padding:10px 12px;margin:6px 0;min-width:0}.dxb-comments{max-height:46vh;flex:none}.dxb-md{font-size:13px;line-height:1.7;white-space:normal;overflow-wrap:anywhere;min-width:0;font-weight:400}.dxb-md :is(h3,h4,h5,h6){font-size:14px;font-weight:600;margin:12px 0 6px}.dxb-md .dxb-paragraph,.dxb-md :is(ul,ol,blockquote,pre){margin:6px 0}.dxb-md ul,.dxb-md ol{padding-left:1.6em;list-style:disc outside}.dxb-md ol{list-style:decimal outside}.dxb-md blockquote{border-left:3px solid var(--wb-border);color:var(--wb-dim);padding-left:10px}.dxb-md code{font:12px/1.65 ui-monospace,Consolas,monospace;background:color-mix(in srgb,currentColor 6%,transparent);padding:2px 4px;border-radius:4px}.dxb-md pre{padding:10px;overflow:auto;white-space:pre;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--wb-border);border-radius:6px}.dxb-md pre code{background:none;padding:0}.dxb-md a{color:var(--wb-blue);text-decoration:underline}.dxb-table{overflow:auto;margin:10px 0}.dxb-table table{border-collapse:collapse;font-size:13px;width:100%}.dxb-table :is(td,th){padding:6px 9px;border:1px solid var(--wb-border);min-width:50px}.dxb-table th{background:color-mix(in srgb,currentColor 4%,transparent)}
.dxb-picture>button{display:block;cursor:zoom-in;max-width:100%;border:0;padding:0;background:none;margin:8px 0}.dxb-picture img{display:block;max-width:100%;max-height:300px;object-fit:contain;border-radius:7px}.dxb-picture dialog{margin:auto;max-width:95vw;max-height:92vh;border:none;background:none;padding:0;cursor:zoom-out}.dxb-picture dialog::backdrop{background:#090e1ccc}.dxb-picture dialog img{max-width:94vw;max-height:90vh}.dxb-missing{color:var(--wb-dim);font-size:12px}.dxb-missing code{display:block;user-select:all}
dialog.dxb-task-modal{box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none;border:0;margin:0;color:var(--dsw-alias-text-primary,#111);font-size:13px;line-height:1.55}
dialog.dxb-task-modal:not([open]){display:none}
dialog.dxb-task-modal::backdrop{background:transparent}
.dxb-task-modal .dxb-dialog{max-height:min(86dvh,100%);min-width:0}
.dxb-task-modal .dxb-dialog-head,.dxb-task-modal .dxb-dialog-foot,.dxb-task-modal .dxb-dialog-body>*{flex-shrink:0}
.dxb-task-modal .dxb-dialog-body{min-height:0;overscroll-behavior:contain}
.dxb-task-modal .dxb-field,.dxb-task-modal .dxb-select{min-width:0;max-width:100%}
.dxb-task-modal .dxb-err{overflow-wrap:anywhere}
.dxb-workspace-bar{padding:10px 16px;border-bottom:1px solid var(--wb-border);display:grid;gap:6px;flex:none}.dxb-workspace-bar .dxb-select{flex:1;min-width:0}.dxb-workspace-bar small,.dxb-roots small{display:block;word-break:break-all;color:var(--wb-dim);font-size:12px}.dxb-workspace-bar .dxb-err{padding:0;overflow-wrap:anywhere}
.dxb-roots{border-radius:8px;background:var(--wb-soft);padding:9px 11px;font-size:12px;flex:none}.dxb-roots summary{cursor:pointer;overflow-wrap:anywhere}.dxb-roots[open] summary{margin-bottom:6px}.dxb-roots-list{max-height:155px;overflow:auto;margin-top:5px}.dxb-roots .dxb-check{padding:5px 0;cursor:pointer;overflow-wrap:anywhere}.dxb-roots .dxb-check input{accent-color:var(--wb-blue)}.dxb-task-modal{--wb-dim:var(--dsw-alias-text-secondary,#657182);--wb-soft:var(--dsw-alias-bg-subtle,#f5f6f8);--wb-blue:var(--dsw-alias-text-accent,#3065c6)}
.dxb-skills{display:grid;gap:8px;grid-template-columns:minmax(0,1fr);font-size:13px}.dxb-skills .dxb-note{color:var(--wb-dim);font-size:12px}
.dxb-skills .dxb-path{user-select:all;overflow-wrap:anywhere;font:12px/1.5 monospace}.dxb-advanced{flex:none;font-size:13px}.dxb-advanced>summary{cursor:pointer;color:var(--wb-dim);padding:5px 0}.dxb-advanced[open]>summary{margin-bottom:7px}.dxb-library{padding:11px;border-radius:10px;background:var(--wb-soft);border:1px solid var(--wb-border)}.dxb-library .dxb-skill-list{background:var(--dsw-alias-bg-elevated,#fff)}.dxb-library .dxb-flex{flex-wrap:wrap}
.dxb-skill-tools{display:flex;gap:6px}.dxb-skill-tools .dxb-input{flex:1;min-width:0}.dxb-skill-tools .dxb-select{width:34%;max-width:180px}.dxb-skill-list{border:1px solid var(--wb-border);border-radius:9px;max-height:clamp(145px,25vh,250px);overflow:auto}
.dxb-choice{display:flex;align-items:flex-start;gap:10px;padding:9px 11px}.dxb-choice+.dxb-choice{border-top:1px solid var(--wb-border)}.dxb-choice:has(input:enabled){cursor:pointer}.dxb-choice:hover,.dxb-choice:focus-within{background:var(--wb-soft)}.dxb-choice input{accent-color:var(--wb-blue);margin-top:4px}.dxb-choice-content{flex:1;min-width:0;overflow-wrap:anywhere}.dxb-choice-content strong{font-size:13px;font-weight:550}.dxb-choice small{font-size:11px;text-align:right}.dxb-skill-desc{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:var(--wb-dim);font-size:12px;margin-top:3px}.dxb-selected-skills{max-height:84px;overflow:auto}.dxb-selected-skills button{white-space:normal;overflow-wrap:anywhere}
@media(max-width:620px){.dxb-dialog .dxb-row{flex-direction:column;align-items:stretch}.dxb-dialog .dxb-row .dxb-field{width:100%}.dxb-mask{padding:8px}}`,
      ].join("\n");
      document.head.appendChild(style);
    }

    // 线性图标集：存 iconId，不依赖 DSH 内部图标表。老数据里的 emoji 仍可显示。
    var GLYPHS = {
      code: ["p:M8 6 2 12 8 18","p:M16 6 22 12 16 18","l:14,4,10,20"],
      robot: ["r:4,8,16,12,3", "l:12,8,12,4", "dot:9.2,13,1", "dot:14.8,13,1", "l:9,17,15,17"],
      compass: ["c:12,12,9", "p:M15.2 8.8 13.3 13.3 8.8 15.2 10.7 10.7Z"],
      wrench: ["p:M14.7 6.3a3.8 3.8 0 0 0 5 5L10 21a2.1 2.1 0 0 1-3-3l9.7-9.7Z", "l:3,3,5.5,5.5"],
      spark: ["p:M12 3.5 13.8 9.2 19.5 11 13.8 12.8 12 18.5 10.2 12.8 4.5 11 10.2 9.2Z", "l:18.5,17.5,20.5,19.5"],
      book: ["p:M5 4.5h9a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3Z", "l:17,7,20,7", "l:8,8,8,18"],
      flask: ["l:9.5,3,14.5,3", "p:M10.5 3v5.4L6.4 17a2.2 2.2 0 0 0 2 3.2h7.2a2.2 2.2 0 0 0 2-3.2l-4.1-8.6V3", "l:8,15,16,15"],
      brain: ["c:12,12,8.4", "p:M12 4v16", "l:4.6,8.4,8.2,10.4", "l:19.4,8.4,15.8,10.4"],
      palette: ["c:12,12,8.6", "dot:9,9.5,.9", "dot:15,9.5,.9", "dot:8.6,14,.9", "p:M12 20.6a2 2 0 0 1 0-4h2.2a2.4 2.4 0 0 0 2.4-2.4"],
      chart: ["l:4,20,20,20", "r:6.4,12.5,3,7.5,1", "r:11.2,9,3,11,1", "r:16,5.5,3,14.5,1"],
      search: ["c:11,11,6.6", "l:15.8,15.8,20.5,20.5"],
      chat: ["p:M4 6.5a2.5 2.5 0 0 1 2.5-2.5h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H10l-4.6 3.4V16H6.5A2.5 2.5 0 0 1 4 13.5Z"],
      folder: ["p:M3.5 7.5a2 2 0 0 1 2-2h4l2 2.4h7a2 2 0 0 1 2 2v7.6a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"],
    };
    var EMOJI_TO_GLYPH = { "🤖": "robot", "🧭": "compass", "🛠️": "wrench", "🛠": "wrench", "✨": "spark", "📚": "book", "🧪": "flask", "🧠": "brain", "🎨": "palette", "📊": "chart", "🔍": "search", "💬": "chat", "🗂️": "folder", "🗂": "folder" };
    var ICON_IDS = ["compass", "code", "wrench", "spark", "book", "flask", "brain", "palette", "chart", "search", "chat", "folder", "robot"];

    function glyphId(icon) {
      if (!icon) return "robot";
      if (Object.hasOwn(GLYPHS,icon)) return icon;
      if (/^[a-z0-9_-]+$/i.test(icon)) return "robot";
      return EMOJI_TO_GLYPH[icon] || "";
    }

    function glyphNode(spec, key) {
      var parts = spec.split(":");
      var nums = (parts[1] || "").split(",").map(Number);
      if (parts[0] === "c") return h("circle", { key: key, cx: nums[0], cy: nums[1], r: nums[2] });
      if (parts[0] === "dot") return h("circle", { key: key, cx: nums[0], cy: nums[1], r: nums[2], fill: "currentColor", stroke: "none" });
      if (parts[0] === "r") return h("rect", { key: key, x: nums[0], y: nums[1], width: nums[2], height: nums[3], rx: nums[4] || 0 });
      if (parts[0] === "l") return h("line", { key: key, x1: nums[0], y1: nums[1], x2: nums[2], y2: nums[3] });
      return h("path", { key: key, d: (parts[1] || "").trim() });
    }

    function BotGlyph(props) {
      var id = glyphId(props.icon);
      var size = props.size || 18;
      if (!id) return h("span", { className: "dxb-glyph-emoji", style: { fontSize: Math.round(size * 0.8) } }, props.icon);
      return h(
        "svg",
        { className: "dxb-glyph", width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        GLYPHS[id].map(glyphNode),
      );
    }

    function Avatar(props) {
      var size = props.size === "lg" ? " dxb-avatar lg" : " dxb-avatar";
      return h("span", { className: size, title: props.name || "" }, h(BotGlyph, { icon: props.icon, size: props.size === "lg" ? 20 : 13 }));
    }

    function TaskCard(props) {
      var task = props.task;
      var bot = props.bot;
      var onClick = props.onClick;
      var prio = task.priority && task.priority !== "normal" ? PRIORITY_LABEL[task.priority] : "";
      var ws = props.workspace || "";
      return h(
        "div",
        {
          className: "dxb-card" + (task.status === "canceled" || task.status === "done" ? " dim" : ""),
          onClick: onClick,
          role: "button",
          tabIndex: 0,
          onKeyDown: function (event) { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onClick(); } },
        },
        h(
          "div",
          { className: "dxb-card-meta" },
          h("span", { className: "dxb-chip id" }, task.id),
          prio ? h("span", { className: "dxb-chip" }, prio) : null,
          ws ? h("span", { className: "dxb-chip ws", title: props.workspaceTitle || ws }, ws) : null,
          h("span", { className: "dxb-prio " + (task.priority || "normal"), title: PRIORITY_LABEL[task.priority] || "" }),
        ),
        h("div", { className: "dxb-card-title" }, task.title),
        h(
          "div",
          { className: "dxb-card-meta" },
          bot ? h(Avatar, { icon: bot.icon, name: bot.name }) : h("span", { className: "dxb-avatar" }, "○"),
          h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, bot ? bot.name : task.assignee ? "我" : "未指派"),
          // Unassigned but agent-required: this one is waiting for a human or the
          // orchestrator to pick an owner, so say that instead of a bare "未指派".
          !task.assignee && task.agentRequired && task.status === "todo" ? h("span", { className: "dxb-chip wait" }, "等待分派") : null,
          task.status !== "todo" && task.status !== "backlog" ? h("span", { className: "dxb-chip", style: { marginLeft: "auto" } }, STATUS_LABEL[task.status] || task.status) : null,
        ),
      );
    }

    function Board(props) {
      var tasks = props.tasks;
      var bots = props.bots;
      var workspaces = props.workspaces || [];
      var onOpen = props.onOpen;
      var collapsed = props.collapsed;
      var toggle = props.toggle;
      var botOf = function (task) {
        if (!task.assignee || task.assignee.kind !== "bot") return null;
        for (var i = 0; i < bots.length; i += 1) if (bots[i].id === task.assignee.id) return bots[i];
        return null;
      };
      var lanes = LANES.map(function (lane) {
        var items = tasks.filter(function (task) {
          return lane.statuses.indexOf(task.status) >= 0;
        });
        var isCollapsed = Boolean(lane.collapsed && collapsed[lane.id]);
        return h(
          "div",
          { className: "dxb-lane " + lane.id, key: lane.id },
          h(
            "div",
            { className: "dxb-lane-head", onClick: lane.collapsed ? function () { toggle(lane.id); } : undefined, style: lane.collapsed ? { cursor: "pointer", userSelect: "none" } : undefined, title: lane.collapsed ? "点击展开 / 收起" : undefined },
            lane.collapsed ? h("span", { style: { width: 10, opacity: 0.7 } }, isCollapsed ? "▸" : "▾") : null,
            h("span", null, lane.title),
            h("span", { className: "dxb-count" }, items.length),
          ),
          isCollapsed ? null : lane.hint ? h("div", { className: "dxb-lane-hint" }, lane.hint) : null,
          isCollapsed
            ? null
            : items.length
              ? items.map(function (task) {
                  return h(TaskCard, {
                    key: task.id,
                    task: task,
                    bot: botOf(task),
                    workspace: workspaceShort(workspaces, task.workspaceId),
                    workspaceTitle: workspaceTitle(workspaces, task.workspaceId),
                    onClick: function () { onOpen(task); },
                  });
                })
              : h("div", { className: "dxb-empty" }, "空"),
        );
      });
      return h("div", { className: "dxb-lanes" }, lanes);
    }

    // Task links are references. Only explicit Bot bindings get a badge.
    let directory = { tasks: [], bots: [], bindings: [], workspaces: [], rounds: [] };
    let focus = null;
    const listeners = new Set();
    function host(name) {
      try { return pluginCtx.get(name, false); } catch { return null; }
    }
    function focusPanel(next) {
      focus = next;
      const layout = host("layout");
      if (layout) layout.selectPanel(next.bot ? "dsh-bots-directory" : "dsh-bots");
      listeners.forEach(fn => fn());
    }
    function watchDirectory() {
      const [, tick] = react.useReducer(n => n + 1, 0);
      react.useEffect(() => subscribeBindings(tick), []);
      return directory;
    }
    function WaitingBadge({ wide }) {
      const count = watchDirectory().tasks.filter(needsAction).length;
      return count ? h("span", { className:"dxb-counter", title:"等我处理 " + count }, (wide ? "待处理 " : "") + count) : null;
    }
    function needsAction(task) { return ["in_review", "blocked"].includes(task.status); }
    function parentTaskSession(rows,id) {
      const seen = new Set();
      while (rows[id]?.origin==="subagent" && rows[id].parentId && !seen.has(id)) {
        seen.add(id); id=rows[id].parentId;
      }
      return id;
    }
    function executionChildren(rows,sessionId) {
      return Object.values(rows).filter(row=>row.origin==="subagent" && row.id!==sessionId &&
        parentTaskSession(rows,row.id)===sessionId);
    }
    function Subagents({sessionId,open}) {
      const catalog=uiNow()?.sessions?.list;
      const [,tick]=react.useReducer(n=>n+1,0);
      react.useEffect(()=>catalog?.subscribe?.(()=>tick()),[catalog]);
      const children=executionChildren(catalog?.getSnapshot?.()?.byId||{},sessionId);
      if (!children.length) return null;
      return h("details",null,h("summary",null,"子 Agent · "+children.length),
        children.map(row=>h("div",{className:"dxb-between dxb-history",key:row.id},
          h("span",null,row.title||row.displayTitle||row.id),
          h(Action,{onClick:()=>open(row.id)},row.running?"执行中 ›":"查看 ›"))));
    }
    function linkedTasks(state, sessionId) {
      if (!sessionId) return [];
      const main=parentTaskSession(uiNow()?.sessions?.list?.getSnapshot?.()?.byId||{},sessionId);
      const older = new Set((state.rounds || []).filter(r => r.sessionId === main).map(r => r.taskId));
      return state.tasks.filter(t => t.sessionId === main || t.sourceSessionId === sessionId || older.has(t.id))
        .sort((a,b) => Number(b.sessionId === sessionId) - Number(a.sessionId === sessionId) || b.updatedAt-a.updatedAt);
    }
    function sessionTools({ workSessionId, composer }) {
      const data = watchDirectory();
      const links = linkedTasks(data, workSessionId);
      const binding = bindingsBySession[workSessionId];
      if (!workSessionId || (!links.length && !binding)) return null;
      function reveal() {
        const side = host("sidebarRight");
        if (side && side.openTab) {
          try { side.openTab(SIDE_TAB_KIND); return; } catch { /* use main panel */ }
        }
        focusPanel(links.length ? {task:links[0].id} : {bot:binding.botId});
      }
      const name=botsById[binding?.botId]?.name || "Bot";
      let label="Bot 详情";
      if (binding?.kind==="private") label=name+" · 私聊";
      else if (binding?.kind==="workspace") label=(composer?"协作台":name)+(links.length?" · "+links.length+" 项任务":"");
      else if (links.length) label=links.length===1 ? links[0].id+" · "+STATUS_LABEL[links[0].status] : links.length+" 项任务";
      const details=h("button", {type:"button", className:"dxb-inline", onClick:reveal, title:"打开协作台"},label);
      if (composer || binding?.kind!=="workspace") return details;
      return h(Fragment,null,details,h(WorkspaceBotPicker,{key:workSessionId,workSessionId,newChat:true}));
    }
    function createFromSession({ workSessionId }) {
      const data = watchDirectory();
      const [visible, show] = react.useState(false);
      const [error, fail] = react.useState("");
      const binding = bindingsBySession[workSessionId];
      react.useEffect(()=>{show(false);fail("");},[workSessionId]);
      if (!workSessionId) return null;
      if (binding?.kind === "task") return h(sessionTools,{workSessionId});
      return h(Fragment, null,
        h(sessionTools,{workSessionId,composer:true}),
        h("button", {type:"button", className:"dxb-inline", title:"只关联本次对话，不复制聊天记录", onClick:()=>{fail("");show(true);}}, "＋ 建任务"),
        visible && h(NewTaskDialog, {key:workSessionId, bots:data.bots,workspaces:data.workspaces,source:workSessionId,botId:binding?.botId,
          ws:binding?.kind==="workspace" ? binding.workspaceId : undefined,
          privateChat:binding?.kind === "private",error,onError:fail,onClose:()=>show(false),
          onSaved:({task})=>{show(false);focusPanel({task:task.id});}}));
    }
    function refreshDirectory() {
      return api("/state").then(data => {publishDirectory(data);return data;});
    }

    function workspaceBotLabel(bot) {
      const engine = bot.runtime?.label || bot.runtime?.agentId || "ACP";
      return bot.name+(bot.isOrchestrator?" · 主控":"")+(isAcpBot(bot)?" · "+engine:"");
    }
    function workspaceBots() {
      return directory.bots.filter(bot=>!bot.archived);
    }
    function workspaceIdForSession(sessionId) {
      if (!sessionId) return "";
      const binding = bindingsBySession[sessionId];
      if (binding?.workspaceId) return String(binding.workspaceId);
      try {
        const wsSvc = host("workspaces") || uiNow()?.workspaces;
        const items = wsSvc?.list?.getSnapshot?.()?.items;
        if (Array.isArray(items)) {
          const hit = items.find(w => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sessionId));
          if (hit?.workspaceId || hit?.id) return String(hit.workspaceId || hit.id);
        }
      } catch (e) { /* ignore */ }
      return "";
    }
    function sessionSummaryOf(sessionId) {
      if (!sessionId) return null;
      try {
        const snap = sessionCatalog()?.list?.getSnapshot?.();
        return snap?.byId?.[sessionId] || null;
      } catch (e) {
        return null;
      }
    }
    function notifySession(sessionId, level, text) {
      if (!sessionId || !text) return;
      try {
        const sessions = sessionCatalog();
        const actx = sessions?.scope?.(sessionId);
        const input = actx ? host("conversation")?.input?.for?.(actx) : null;
        if (input && typeof input.notify === "function") {
          input.notify(level, text);
          return;
        }
      } catch (e) { /* fallback */ }
      if (level === "error") console.warn("[dsh-bots]", text);
    }
    function openBotPanel(botId) {
      const side = host("sidebarRight");
      if (side && side.openTab) {
        try { side.openTab(SIDE_TAB_KIND); return true; } catch (e) { /* use main panel */ }
      }
      focusPanel(botId ? { bot: botId } : {});
      return true;
    }
    async function switchWorkspaceChat({ workSessionId, botId, workspaceId, fresh = false }) {
      const blocks = host("conversation")?.blocks;
      const store = blocks?.storeFor(workSessionId);
      const block = { reason: fresh ? "正在新建会话…" : "正在切换 Bot…" };
      try {
        if (store && !store.getSnapshot()) blocks.set(workSessionId, block);
        const result = fresh
          ? await api("/workspace-chats", { method: "POST", body: { workspaceId, botId: botId || null } })
          : await api("/workspace-chats/bot", { method: "PUT", body: { sessionId: workSessionId, botId: botId || null } });
        if (result.sessionId !== workSessionId) {
          await refreshDirectory();
          if (!await openAnnouncedSession(result.sessionId)) throw new Error("会话已创建，但未能打开。");
          return result;
        }
        const bindings = directory.bindings.filter(b => b.sessionId !== workSessionId);
        if (result.botId) bindings.push({ ...result, kind: "workspace", taskId: null });
        publishDirectory({ ...directory, bindings });
        return result;
      } finally {
        if (store?.getSnapshot() === block) blocks.set(workSessionId, undefined);
      }
    }
    function WorkspaceBotPicker({workSessionId,newChat=false}) {
      watchDirectory();
      const [busy,setBusy]=react.useState(false);
      const [error,fail]=react.useState("");
      const binding=bindingsBySession[workSessionId];
      if (!workSessionId) return null;
      const reusedLocked = !newChat && binding && binding.kind !== "workspace";
      if (newChat && (!binding || binding.kind !== "workspace")) return null;
      const bots=workspaceBots();
      if (!reusedLocked && !bots.length && !binding) return null;
      const targetWs = reusedLocked
        ? workspaceIdForSession(workSessionId)
        : (binding?.workspaceId || workspaceIdForSession(workSessionId));
      const useFresh = newChat || reusedLocked;
      if (reusedLocked && !targetWs) return null;
      async function choose(botId) {
        if (busy) return;
        fail("");setBusy(true);
        try {
          await switchWorkspaceChat({ workSessionId, botId, workspaceId: targetWs, fresh: useFresh });
        } catch (err) {
          fail(err.message);
          refreshDirectory().catch(()=>{});
        } finally {
          setBusy(false);
        }
      }
      function revealLocked() {
        const side = host("sidebarRight");
        if (side && side.openTab) {
          try { side.openTab(SIDE_TAB_KIND); return; } catch { /* use main panel */ }
        }
        focusPanel(binding?.taskId ? { task: binding.taskId } : { bot: binding?.botId });
      }
      const lockedLabel = binding?.kind === "task"
        ? (binding.taskId ? "任务 " + binding.taskId : "任务会话")
        : ((botsById[binding?.botId]?.name || "Bot") + " · 私聊");
      const lockedTitle = binding?.kind === "task"
        ? "当前新会话页复用了尚未发消息的任务会话，点击查看协作台；右侧可在本工作区另开独立对话，不影响原任务。"
        : "当前新会话页复用了尚未发消息的固定私聊，点击查看协作台；右侧可在本工作区另开独立对话，不影响原私聊。";
      return h(Fragment,null,
        reusedLocked && h("button",{type:"button",className:"dxb-inline reused",onClick:revealLocked,title:lockedTitle},lockedLabel),
        h("select",{className:"dxb-inline","aria-label":reusedLocked?"另开会话 / 选 Bot":newChat?"换 Bot 新聊":"选择 Bot",
          title:useFresh?"在本工作区另开独立会话，保留当前对话":"发送前可更换 Bot。切换外部引擎会另开会话，草稿留在原会话。",
          style:{maxWidth:"min(185px,32vw)"},value:useFresh?"__new__":binding?.botId||"",disabled:busy,onChange:e=>choose(e.target.value)},
          useFresh && h("option",{value:"__new__",disabled:true},reusedLocked?"另开会话 / 选 Bot":"换 Bot 新聊"),
          h("option",{value:""},useFresh?"普通 DSH 会话":binding?"不使用 Bot":"选择 Bot"),
          !useFresh && binding && !bots.some(bot=>bot.id===binding.botId) && h("option",{value:binding.botId,disabled:true},"Bot 不可用"),
          bots.map(bot=>h("option",{key:bot.id,value:bot.id},workspaceBotLabel(bot)))),
        error && h("span",{role:"alert",className:"dxb-err"},error));
    }

    // --- @Bot mention in DSH chat composer ---
    var BOT_REF_PREFIX = "dsh-bot:";
    var BOT_WIRE_RE = /@\[([^\]\n]+)\]\(dsh-bot:([^)\s|]+)(?:\|([^)\n]*))?\)/uy;
    var botMenuIcons = {};

    function botMenuIcon(iconId) {
      var key = String(iconId || "robot");
      if (!botMenuIcons[key]) {
        botMenuIcons[key] = function BotMenuGlyph(props) {
          return h(BotGlyph, { icon: key, size: props && props.size ? props.size : 14 });
        };
      }
      return botMenuIcons[key];
    }

    function sanitizeWirePart(text, pattern) {
      return String(text || "").replace(pattern, " ").replace(/\s+/g, " ").trim();
    }

    function botMetaTag(bot) {
      if (!bot) return "";
      var parts = [];
      if (bot.isOrchestrator) parts.push("主控");
      if (isAcpBot(bot)) parts.push(bot.runtime?.label || bot.runtime?.agentId || "ACP");
      else parts.push("DSH");
      return parts.join(" · ");
    }

    function botSummaryLine(bot) {
      var parts = [];
      if (bot.isOrchestrator) parts.push("主控");
      if (isAcpBot(bot)) parts.push(bot.runtime?.label || bot.runtime?.agentId || "ACP");
      else parts.push("DSH");
      var promptLine = String(bot.systemPrompt || "").split(/\r?\n/).map(function (s) { return s.trim(); }).find(Boolean) || "";
      if (promptLine) parts.push(promptLine.length > 42 ? promptLine.slice(0, 42) + "…" : promptLine);
      return parts.join(" · ");
    }

    function formatBotWire(bot, fallbackRef) {
      var id = bot?.id || String(fallbackRef || "").replace(/^dsh-bot:/, "");
      if (!id) return String(fallbackRef || "");
      var label = sanitizeWirePart(bot?.name || id, /[\]\r\n]/g) || id;
      var meta = sanitizeWirePart(bot ? botMetaTag(bot) : "", /[)\r\n]/g);
      return meta ? "@[" + label + "](" + BOT_REF_PREFIX + id + "|" + meta + ")" : "@[" + label + "](" + BOT_REF_PREFIX + id + ")";
    }

    function parseBotRefId(ref) {
      var s = String(ref || "");
      return s.indexOf(BOT_REF_PREFIX) === 0 ? s.slice(BOT_REF_PREFIX.length) : "";
    }

    function filterMentionBots(bots, query) {
      var list = (bots || []).filter(function (b) { return b && !b.archived; });
      var q = String(query || "").trim().toLowerCase();
      if (!q) return list;
      var scored = [];
      list.forEach(function (bot, idx) {
        var name = String(bot.name || "").toLowerCase();
        var id = String(bot.id || "").toLowerCase();
        var engine = isAcpBot(bot) ? String(bot.runtime?.label || bot.runtime?.agentId || "acp").toLowerCase() : "dsh";
        var role = bot.isOrchestrator ? "主控 orchestrator" : "";
        var rank = -1;
        if (name === q || id === q) rank = 0;
        else if (name.indexOf(q) === 0 || id.indexOf(q) === 0) rank = 1;
        else if (name.indexOf(q) >= 0 || id.indexOf(q) >= 0) rank = 2;
        else if (engine.indexOf(q) >= 0 || role.indexOf(q) >= 0) rank = 3;
        if (rank >= 0) scored.push({ bot: bot, rank: rank, idx: idx });
      });
      scored.sort(function (a, b) { return a.rank - b.rank || a.idx - b.idx; });
      return scored.map(function (s) { return s.bot; });
    }

    function botMentionMode(binding, summary, position) {
      var isBlank = Boolean(summary && summary.blank === true && !summary.running && !summary.parentId);
      var unlocked = !binding || binding.kind === "workspace";
      if (isBlank && unlocked && (!binding || position === "leading")) return "switch";
      return "reference";
    }

    var botReferenceRule = {
      id: "dsh-bot",
      order: 5,
      match: function (text, from) {
        for (var start = text.indexOf("@", from); start >= 0; start = text.indexOf("@", start + 1)) {
          BOT_WIRE_RE.lastIndex = start;
          var m = BOT_WIRE_RE.exec(text);
          if (m !== null) {
            return {
              id: "dsh-bot",
              start: start,
              end: start + m[0].length,
              data: { label: m[1], botId: m[2], meta: m[3] || "" },
            };
          }
        }
        return undefined;
      },
    };

    function BotReferenceNode({ node, raw, interactive }) {
      watchDirectory();
      var botId = node?.data?.botId || "";
      var bot = botsById[botId];
      var label = bot?.name || node?.data?.label || botId || "Bot";
      var meta = bot ? botMetaTag(bot) : (node?.data?.meta || "");
      var title = label + (botId ? " (" + botId + (meta ? " · " + meta : "") + ")" : "");
      var body = [
        h(BotGlyph, { key: "g", icon: bot?.icon || "robot", size: 12 }),
        h("span", { key: "l", className: "dxb-mention-chip-label" }, "@" + label),
      ];
      if (interactive === false) {
        return h("span", { className: "dxb-mention-chip", title: title || raw }, body);
      }
      return h("button", {
        type: "button",
        className: "dxb-mention-chip",
        title: title || raw,
        onClick: function (e) { e.stopPropagation(); openBotPanel(botId); },
      }, body);
    }

    function createBotMentionSource(overrides) {
      var deps = overrides || {};
      var getBots = deps.getBots || function () { return workspaceBots(); };
      var getBot = deps.getBot || function (id) { return botsById[id] || null; };
      var getBinding = deps.getBinding || function (sid) { return bindingsBySession[sid] || null; };
      var getSummary = deps.getSummary || sessionSummaryOf;
      var ensureLoaded = deps.ensureLoaded || function () {
        return directoryLoaded ? Promise.resolve() : refreshDirectory().catch(function () {});
      };
      var switchBot = deps.switchBot || function (sid, botId) {
        return switchWorkspaceChat({ workSessionId: sid, botId: botId, fresh: false });
      };
      var notify = deps.notify || notifySession;
      var openBot = deps.openBot || openBotPanel;

      return {
        trigger: "@",
        name: "dsh-bots",
        order: -1,
        showGroupTitle: false,
        warm: function () {
          ensureLoaded();
        },
        candidates: async function (session, req) {
          if (req && (req.quoted === true || req.drilled === true)) return [];
          await ensureLoaded();
          if (req && req.signal && req.signal.aborted) return [];
          var matched = filterMentionBots(getBots(), req ? req.query : "");
          if (!matched.length) return [];
          var binding = getBinding(session.sessionId);
          var summary = getSummary(session.sessionId);
          var mode = botMentionMode(binding, summary, req ? req.position : "inline");
          return matched.map(function (bot) {
            var isCurrent = mode === "switch" && binding && binding.botId === bot.id;
            var summaryText = botSummaryLine(bot);
            var desc = mode === "switch"
              ? (isCurrent ? "当前 Bot · " : "切换 · ") + summaryText
              : summaryText;
            return {
              name: bot.id,
              label: bot.name,
              description: desc,
              icon: botMenuIcon(bot.icon),
              section: "Bots",
              value: JSON.stringify({ botId: bot.id, mode: mode }),
            };
          });
        },
        onPick: function (pick) {
          var payload = null;
          try { payload = JSON.parse(pick.candidate.value); } catch (e) { return undefined; }
          if (!payload || !payload.botId) return undefined;
          var bot = getBot(payload.botId);
          if (!bot) return undefined;
          if (payload.mode === "switch") {
            var current = getBinding(pick.session.sessionId);
            if (!current || current.botId !== bot.id) {
              Promise.resolve(switchBot(pick.session.sessionId, bot.id)).catch(function (err) {
                notify(pick.session.sessionId, "error", (err && err.message) || "切换 Bot 失败");
                if (!deps.ensureLoaded) refreshDirectory().catch(function () {});
              });
            }
            return { text: "" };
          }
          return {
            insert: {
              source: "dsh-bots",
              ref: BOT_REF_PREFIX + bot.id,
              label: bot.name,
              clipboardText: "@" + bot.name,
            },
          };
        },
        openReference: function (_session, reference) {
          var botId = parseBotRefId(reference && reference.ref);
          if (!botId) return false;
          openBot(botId);
          return true;
        },
        codec: {
          clipboardText: function (ref) {
            var botId = parseBotRefId(ref);
            var bot = getBot(botId);
            return "@" + (bot ? bot.name : (botId || ref));
          },
          serialize: async function (ref, signal) {
            await ensureLoaded();
            if (signal && signal.aborted) throw new Error("aborted");
            var botId = parseBotRefId(ref);
            var bot = getBot(botId);
            return formatBotWire(bot, ref);
          },
        },
      };
    }

    function workspaceActions({workspaceId}) {
      const bots=workspaceBots();
      const children=bots.map(bot=>({
        id:bot.id,label:workspaceBotLabel(bot),
        failureLabel:"无法打开 Bot 对话，请检查工作区和 Bot 是否可用。",
        async run() {
          const {sessionId}=await api("/workspace-chats",{method:"POST",body:{workspaceId,botId:bot.id}});
          await refreshDirectory().catch(()=>{});
          if (!await openAnnouncedSession(sessionId)) throw new Error("对话已创建，请从工作区打开。");
        },
      }));
      if (!children.length) children.push({id:"add",label:"前往 Bots 创建 Bot",run:()=>focusPanel({bot:"first"})});
      return [
        {id:"new-chat",label:"新建 Bot 对话",children},
        {id:"tasks",label:"查看本区任务",run:()=>focusPanel({ws:String(workspaceId)})},
      ];
    }
    function Action({children,onClick,primary,disabled,title,extra=""}) {
      return h("button", {type:"button",className:"dxb-btn "+(primary?"primary ":"")+extra,onClick,disabled,title},children);
    }
    function Alignment({value,change}) {
      return h("label",{className:"dxb-field"},"何时和我对齐",
        h("select",{className:"dxb-select",value,onChange:e=>change(e.target.value)},
          Object.entries(directory.alignments || {}).map(([v,label])=>h("option",{key:v,value:v},label))));
    }
    function TaskItem({task:t,state,onOpen,active=false}) {
      const ws = workspaceOf(state.workspaces, t.workspaceId);
      const name = state.bots.find(b=>b.id===t.assignee?.id)?.name || (t.assignee?.kind==="human"?"本人":"未指派");
      return h("button",{type:"button",className:"dxb-item"+(active?" active":""),onClick:()=>onOpen(t)},
        h("span",{className:"dxb-between"},h("strong",null,t.title),h("small",{className:"dxb-status "+t.status},STATUS_LABEL[t.status])),
        h("small",null,[t.id,ws?.title || shortPath(ws?.path) || (t.workspaceId?"工作区不可用":"未归类"),name].join("  ·  ")));
    }
    // Only render known token types. Markdown HTML stays visible as text.
    let markdownModule, workspaceFiles;
    function webUrl(value) {
      if (!/^https?:\/\//i.test(value)) return null;
      try {
        const url = new URL(value);
        return url.username || url.password ? null : url;
      } catch { return null; }
    }
    function imagePath(value, root) {
      if (!root) return null;
      let path;
      try { path = decodeURIComponent(value).replace(/\\/g,"/"); } catch { return null; }
      const base = root.replace(/\\/g,"/").replace(/\/+$/,"") + "/";
      const windows = /^[a-z]:\//i.test(base);
      if (windows ? path.toLowerCase().startsWith(base.toLowerCase()) : path.startsWith(base)) {
        path = path.slice(base.length);
      }
      if (!path || /[:?#\x00-\x1f]/.test(path) || path.startsWith("/") ||
          path.split("/").some(s=>s.trim()==="..") || !/\.(png|jpe?g|gif|webp|avif)$/i.test(path)) return null;
      return path;
    }
    function EvidenceImage({href,alt,task}) {
      const [src,setSrc] = react.useState("");
      const [failure,fail] = react.useState(false);
      const preview = react.useRef(null);
      const external = webUrl(href);
      const inline = href.length <= 2*1024*1024 && /^data:image\/(png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]+$/i.test(href);
      const root = workspaceOf(directory.workspaces, task?.workspaceId)?.path;
      const session = task?.sessionId;
      react.useEffect(()=>{
        const controller = new AbortController();
        let blob;
        setSrc(""); fail(false);
        async function load() {
          if (external) return; // Do not contact other hosts without a click.
          if (inline) return setSrc(href);
          const path = imagePath(href,root);
          const files = workspaceFiles;
          if (!path || !session || !files) return fail(true);
          // Use DSH's session-scoped reader. Check resolved paths before and after the read.
          const inside = info => info && info.bytes <= 8*1024*1024 &&
            /^(?:[a-z]:[\\/]|\/)/i.test(info.absolutePath) && imagePath(info.absolutePath,root);
          const {value:stat} = await files.stat(session,path,controller.signal);
          if (!inside(stat)) return fail(true);
          const {value:result} = await files.readBytes(session,path,{},controller.signal);
          if (controller.signal.aborted) return;
          if (!inside(result) || !result.eof || !result.data?.length || result.version!==stat.version) return fail(true);
          const type = "image/"+path.split(".").pop().toLowerCase().replace(/^jpg$/,"jpeg");
          blob = URL.createObjectURL(new Blob([result.data],{type}));
          setSrc(blob);
        }
        load().catch(()=>{if(!controller.signal.aborted)fail(true);});
        return ()=>{controller.abort();if(blob)URL.revokeObjectURL(blob);};
      },[href,session,root]);
      if (failure) return h("span",{className:"dxb-missing"},(alt||"图片")+" · 无法预览",!href.startsWith("data:")&&h("code",null,href.slice(0,200)));
      if (!src) return external
        ? h(Action,{title:external.href,onClick:()=>setSrc(external.href)},"加载图片 · "+external.host+(alt?" · "+alt:""))
        : h("span",null,alt||"读取图片…");
      const attrs={src,alt:alt||"交付截图",referrerPolicy:"no-referrer",onError:()=>fail(true)};
      return h("span",{className:"dxb-picture"},
        h("button",{type:"button",title:"点击放大",onClick:()=>preview.current.showModal()},h("img",{...attrs,loading:"lazy"})),
        h("dialog",{ref:preview,onClick:()=>preview.current.close(),onKeyDown:e=>e.stopPropagation()},h("img",attrs)));
    }

    function renderTokens(tokens,task,depth=0) {
      const nested = items => renderTokens(items,task,depth+1);
      return tokens.map((t,key)=>{
        const children = () => t.tokens ? nested(t.tokens) : t.text;
        if(depth>30) return t.raw;
        switch (t.type) {
          case "space": return null;
          case "heading": return h("h"+Math.min(6,t.depth+2),{key},children());
          case "paragraph": return h("div",{key,className:"dxb-paragraph"},children());
          case "strong": case "em": case "del": case "blockquote": return h(t.type,{key},children());
          case "codespan": return h("code",{key},t.text);
          case "code": return h("pre",{key},h("code",null,t.text));
          case "br": case "hr": return h(t.type,{key});
          case "link": {
            const url=webUrl(t.href);
            return url ? h("a",{key,href:url.href,target:"_blank",rel:"noopener noreferrer"},children()) : t.raw;
          }
          case "image": return h(EvidenceImage,{key,task,href:t.href,alt:t.text});
          case "list": return h(t.ordered?"ol":"ul",{key,start:t.ordered?t.start:undefined},
            t.items.map((item,i)=>h("li",{key:i},nested(item.tokens))));
          case "checkbox": return t.checked?"☑ ":"☐ ";
          case "table": {
            const row=(cells,i,tag)=>h("tr",{key:i},cells.map((c,j)=>h(tag,{key:j,style:{textAlign:t.align[j]||"left"}},nested(c.tokens))));
            return h("div",{key,className:"dxb-table"},h("table",null,h("thead",null,row(t.header,0,"th")),
              h("tbody",null,t.rows.map((r,i)=>row(r,i,"td")))));
          }
          case "text": case "escape": return children();
          default: return t.raw;
        }
      });
    }
    function Markdown({text,task}) {
      const [parser,ready] = react.useState(null);
      react.useEffect(()=>{
        let mounted=true;
        markdownModule ||= import(window.location.origin + API + "/marked-18.4.2.mjs");
        markdownModule.then(m=>{if(mounted)ready(m);}).catch(()=>{markdownModule=null;});
        return ()=>{mounted=false;};
      },[]);
      const content=react.useMemo(()=>{
        try {
          if (parser && typeof text==="string" && text.length<=256*1024) {
            return renderTokens(parser.lexer(text,{gfm:true,breaks:true}),task);
          }
        } catch { /* A malformed comment should never break task review. */ }
        return h("span",{style:{whiteSpace:"pre-wrap"}},String(text||""));
      },[parser,text,task?.sessionId,task?.workspaceId]);
      return h("div",{className:"dxb-md"},content);
    }
    function commentActor(item) {
      const bot = botsById[item.author];
      if (bot) return {name:bot.name, kind:"agent", icon:bot.icon};
      if (item.author === "human") return {name:"我", kind:"human", icon:null};
      if (item.author === "system") return {name:"系统", kind:"system", icon:null};
      if (item.author === "worker") return {name:"执行助手", kind:"agent", icon:null};
      return {name:item.author || "未知", kind:"agent", icon:null};
    }
    function Comment({item,task,thread=false}) {
      const actor = commentActor(item);
      if (!thread) return h("article",{className:"dxb-comment"},
        h("small",null,actor.name,item.at?" · "+new Date(item.at).toLocaleString():""),
        h(Markdown,{text:item.text,task}));
      const initial = actor.name ? actor.name.slice(0,1).toUpperCase() : "?";
      return h("article",{className:"dxb-thread-message "+actor.kind},
        h("div",{className:"dxb-thread-avatar",title:actor.name},actor.icon
          ? h(BotGlyph,{icon:actor.icon,size:15}) : initial),
        h("div",{className:"dxb-thread-main"},
          h("div",{className:"dxb-thread-meta"},h("strong",null,actor.name),
            h("span",null,actor.kind==="human"?"你":"agent"),
            item.at&&h("time",null,new Date(item.at).toLocaleString())),
          h("div",{className:"dxb-thread-bubble"},h(Markdown,{text:item.text,task}))));
    }

    function ThreadComposer({task,onSave,onError,onNotice}) {
      const [text,setText] = react.useState("");
      const [continueRun,setContinueRun] = react.useState(true);
      const [busy,setBusy] = react.useState(false);
      const canContinue = !["done","canceled"].includes(task.status) && task.assignee?.kind === "bot";
      const locked = busy || !text.trim();
      async function submit() {
        if (locked) return;
        setBusy(true); onError("");
        let commented = false;
        try {
          await api("/tasks/"+task.id+"/comment",{method:"POST",body:{author:"human",text:text.trim()}});
          commented = true;
          setText("");
          let notice = "评论已记录";
          if (continueRun && canContinue) {
            const result = await api("/tasks/"+task.id+"/dispatch",{method:"POST",body:{}});
            notice = result.queued ? "评论已记录，将在本轮结束后继续" : "评论已记录，已继续执行";
          }
          await onSave();
          if (notice && onNotice) onNotice(notice);
        } catch (error) {
          if (commented) {
            await onSave();
            onError(continueRun&&canContinue
              ? "评论已记录，但继续执行失败："+error.message
              : error.message);
          } else onError(error.message);
        } finally { setBusy(false); }
      }
      const continueLabel = task.activeRoundId ? "本轮结束后继续执行" : "发送后让 agent 继续执行";
      const disabledReason = task.assignee?.kind !== "bot" ? "请先指派一个 Bot，才能继续执行" : "";
      return h("div",{className:"dxb-thread-composer"},
        h("textarea",{className:"dxb-textarea",value:text,maxLength:12000,
          placeholder:"写下补充、追问或修改要求… 支持 Markdown · Ctrl / Cmd + Enter 发送",
          onChange:e=>setText(e.target.value),
          onKeyDown:e=>{if((e.ctrlKey||e.metaKey)&&e.key==="Enter"&&!locked){e.preventDefault();submit();}}}),
        h("div",{className:"dxb-thread-actions"},
          h("label",{className:"dxb-thread-continue",title:disabledReason},
            h("input",{type:"checkbox",checked:continueRun,disabled:!canContinue||busy,onChange:e=>setContinueRun(e.target.checked)}),
            h("span",null,continueLabel,h("small",null,canContinue?"取消勾选只保留评论，不会触发新一轮。":disabledReason))),
          h(Action,{primary:true,disabled:locked,onClick:submit},busy?(continueRun&&canContinue?"发送并继续中…":"发送中…"):(continueRun&&canContinue?"发送并继续":"只发送评论"))));
    }

    function Review({task,onSave,onError,container}) {
      const [text,input] = react.useState("");
      const [busy,setBusy] = react.useState(false);
      const [revision,confirmRevision]=react.useState(task.updatedAt);
      const changed=revision!==task.updatedAt;
      if (!needsAction(task) || task.activeRoundId) return null;
      async function decide(action) {
        setBusy(true);
        try {
          await api("/tasks/"+task.id+"/review",{method:"POST",body:{action,text,expectedUpdatedAt:revision}});
          input(""); await onSave();
        } catch(error) { onError(error.message); } finally {setBusy(false);}
      }
      return h("div",{className:"dxb-decision",ref:container},
        h("b",null,task.status==="blocked"?"需要你处理":"等待你的验收"),
        h("textarea",{className:"dxb-textarea",maxLength:4000,value:text,onChange:e=>input(e.target.value),placeholder:task.status==="blocked"?"补充决定或解除阻塞的条件…":"需要返工？写下修改要求…"}),
        h("div",{className:"dxb-flex"},
          changed&&h(Action,{onClick:()=>confirmRevision(task.updatedAt)},"任务有更新，点此确认已查看最新内容"),
          task.status==="in_review" && h(Action,{primary:true,disabled:busy || changed || !!text.trim(),onClick:()=>decide("accept")},"验收通过"),
          h(Action,{disabled:busy||changed||!text.trim(),onClick:()=>decide("reply")},task.status==="blocked"?"记录决定":"退回修改")),
        h("small",null,"答复将写入任务，下一次派发时交给执行者。"));
    }
    function TaskSummary({task:t,state,actions,compact=false}) {
      const bot=state.bots.find(b=>b.id===t.assignee?.id);
      const ws=workspaceOf(state.workspaces,t.workspaceId);
      const rounds=(state.rounds||[]).filter(r=>r.taskId===t.id).reverse();
      const last=rounds[0];
      const review=react.useRef(null);
      const [expanded,setExpanded]=react.useState(false);
      const comments=(t.comments||[]).filter(c=>c.text!==t.result);
      const recent=expanded?comments:comments.slice(-8);
      const open=id=>openExistingSession(id).then(ok=>{if(!ok)actions.error("此会话不可用，请确认当前实例和工作区。");}).catch(e=>actions.error(e.message));
      return h("section",{className:"dxb-summary"},
        h("div",{className:"dxb-between"},h("small",null,t.id+"  /  "+(ws?.title||shortPath(ws?.path)||"未归类")),h("small",{className:"dxb-status "+t.status},STATUS_LABEL[t.status])),
        h("h2",null,t.title),
        t.brief&&h("p",null,t.brief),
        h("div",{className:"dxb-between"},h("small",null,"主责"),bot?h(Action,{onClick:()=>actions.bot(bot)},bot.name+" ›"):t.assignee?.kind==="human"?"本人":"未指派"),
        !!t.additionalWorkspaceIds?.length&&h("div",{className:"dxb-between"},h("small",null,"附加工作区"),
          h("span",null,t.additionalWorkspaceIds.map(id=>workspaceName(state.workspaces,id)).join("、"))),
        h("div",{className:"dxb-between"},h("small",null,"对齐方式"),h("span",null,state.alignments?.[t.alignment||"decision"])),
        h("div",{className:"dxb-flex"},
          needsAction(t)&&!t.activeRoundId&&h(Action,{primary:true,onClick:()=>review.current?.scrollIntoView({block:"center"})},t.status==="blocked"?"去答复 ↓":"去验收 ↓"),
          h(Action,{primary:!needsAction(t),onClick:()=>actions.edit(t)},t.status==="todo"?"编辑与派发":"任务详情"),
          t.acpRunId&&h(Action,{onClick:()=>actions.run(t.acpRunId)},"执行记录"),
          t.sessionId&&!t.acpRunId&&h(Action,{onClick:()=>open(t.sessionId)},"执行会话"),
          t.sourceSessionId&&h(Action,{onClick:()=>open(t.sourceSessionId)},"来源会话")),
        t.sessionId&&!t.acpRunId&&h(Subagents,{sessionId:t.sessionId,open}),
        (t.result||last?.note||t.feedback)&&h("article",{className:"dxb-outcome"},
          h("b",null,t.status==="blocked"?"阻塞原因":t.feedback&&t.status==="todo"?"待派发的答复":"最近交付"),
          h(Markdown,{task:t,text:t.feedback&&t.status==="todo"?t.feedback:t.result||last?.note||t.feedback})),
        h("section",{className:"dxb-thread"},
          h("div",{className:"dxb-thread-head"},h("span",{className:"dxb-thread-title"},"协作线程"),
            h("span",{className:"dxb-thread-count"},comments.length+" 条"),
            comments.length>8&&h(Action,{onClick:()=>setExpanded(!expanded)},expanded?"收起较早评论":"查看全部评论")),
          recent.length
            ? h("div",{className:"dxb-thread-list"},recent.map(item=>h(Comment,{key:item.id,item,task:t,thread:true})))
            : h("div",{className:"dxb-thread-empty"},"还没有评论。你可以补充上下文、追问进展，或写下验收意见。"),
          h(ThreadComposer,{task:t,onSave:actions.reload,onError:actions.error,onNotice:actions.notice})),
        h(Review,{key:t.id+":"+t.status,container:review,task:t,onSave:actions.reload,onError:actions.error}),
        rounds.length>0&&h("details",null,h("summary",null,"执行记录 · "+rounds.length+" 轮"),
          rounds.map((r,i)=>h("div",{key:r.id,className:"dxb-history"},
            h("div",{className:"dxb-between"},h("small",null,"第 "+(rounds.length-i)+" 轮 · "+new Date(r.startedAt).toLocaleString()),
              r.acpRunId?h(Action,{onClick:()=>actions.run(r.acpRunId)},"记录"):r.sessionId?h(Action,{onClick:()=>open(r.sessionId)},"会话"):null),
            r.note&&h(Markdown,{task:t,text:r.note})))),
        compact&&h(Action,{onClick:()=>focusPanel({task:t.id})},"在协作台打开 ›"));
    }
    function QueueView({state,actions,filter,change,selected,select,board}) {
      const {ws,bot,query,waiting}=filter;
      const [kanban,switchBoard]=react.useState(false);
      const matches=state.tasks.filter(t=>(!ws||(ws==="-"?!t.workspaceId:t.workspaceId===ws))&&
        (!bot||(bot==="me"?t.assignee?.kind==="human":bot==="-"?!t.assignee:t.assignee?.id===bot))&&
        (!query||[t.id,t.title,t.brief,...(t.labels||[])].join(" ").toLowerCase().includes(query.trim().toLowerCase())));
      const order=LANES.flatMap(l=>l.statuses);
      const list=matches.filter(t=>!waiting||needsAction(t)).sort((a,b)=>order.indexOf(a.status)-order.indexOf(b.status)||b.updatedAt-a.updatedAt);
      const active=list.find(t=>t.id===selected)||list[0];
      const scope=(key,value,title,options)=>h("select",{className:"dxb-select",value,"aria-label":title,onChange:e=>change({...filter,[key]:e.target.value})},
        h("option",{value:""},title),...options.map(([id,label])=>h("option",{key:id,value:id},label)));
      return h("div",{className:"dxb-queue"},
        h("div",{className:"dxb-filters"},
          h("div",{className:"dxb-tabs"},[false,true].map(v=>h("button",{key:String(v),className:"dxb-tab"+(waiting===v?" on":""),onClick:()=>change({...filter,waiting:v})},v?"等我处理 "+matches.filter(needsAction).length:"全部 "+matches.length))),
          scope("ws",ws,"全部工作区",[["-","未归类"],...state.workspaces.map(w=>[w.id,w.title||shortPath(w.path)||w.id])]),
          scope("bot",bot,"全部主责",[["me","本人"],["-","未指派"],...state.bots.map(b=>[b.id,b.name])]),
          h("input",{className:"dxb-input",type:"search",placeholder:"搜索任务",value:query,onChange:e=>change({...filter,query:e.target.value})}),
          h(Action,{onClick:()=>switchBoard(!kanban)},kanban?"列表":"看板")),
        kanban?h(Board,{...board,tasks:list}):!active?h("div",{className:"dxb-blank"},h("h3",null,waiting?"暂无需要处理的事项":"这里还没有任务"),
          h("p",null,"可以调整筛选范围，或新建一项委托。"),h(Action,{onClick:actions.clear},"重置筛选")):
          h("div",{className:"dxb-split"+(selected===active.id?" focused":"")},
            h("div",{className:"dxb-items"},list.map(t=>h(TaskItem,{key:t.id,task:t,state,active:t===active,onOpen:item=>select(item.id)}))),
            h("div",{className:"dxb-details",key:active.id},h(Action,{extra:"dxb-prev",onClick:()=>select("")},"‹ 返回列表"),
              h(TaskSummary,{key:active.id,task:active,state,actions}))));
    }

    function LinkedPanel({state,actions,sessionId}) {
      const [choice,pick] = react.useState("");
      const links=linkedTasks(state,sessionId);
      const bot=state.bots.find(b=>b.sessionId===sessionId);
      const t=links.find(x=>x.id===choice)||links[0];
      if (bot) {
        const own=state.tasks.filter(x=>x.assignee?.id===bot.id&&!["done","canceled"].includes(x.status));
        const binding=state.bindings.find(b=>b.sessionId===sessionId);
        const ws=workspaceOf(state.workspaces,binding?.workspaceId);
        return h("section",{className:"dxb-summary"},
          h("small",null,(ws?.title||shortPath(ws?.path)||"工作区")+" · 固定私聊"),
          h("h2",null,bot.name),h("p",null,"在这里讨论想法，确定目标后单独派发。私聊记录不会复制到任务。"),
          h("div",{className:"dxb-flex"},h(Action,{primary:true,onClick:()=>actions.create({botId:bot.id,source:sessionId,privateChat:true})},"从私聊建任务"),
            h(Action,{onClick:()=>actions.bot(bot)},"Bot 详情")),
          h("h4",null,"在办任务 · "+own.length),own.map(x=>h(TaskItem,{key:x.id,task:x,state,onOpen:actions.edit})));
      }
      const chat=state.bindings.find(b=>b.sessionId===sessionId && b.kind==="workspace");
      const assistant=chat && state.bots.find(b=>b.id===chat.botId);
      if (!t && assistant) return h("section",{className:"dxb-summary"},
        h("small",null,workspaceTitle(state.workspaces,chat.workspaceId)+" · 工作区对话"),
        h("h2",null,assistant.name),
        h("div",{className:"dxb-flex"},
          h(Action,{primary:true,onClick:()=>actions.create({source:sessionId,ws:chat.workspaceId,botId:assistant.id})},"建任务"),
          h(Action,{onClick:()=>actions.bot(assistant)},"Bot 详情")));
      if (!t) return h("section",{className:"dxb-summary"},h("h2",null,"跟进这次对话"),h("p",null,"需要后续交付或验收时，可以创建一条关联任务。"),
        h(Action,{primary:true,onClick:()=>actions.create({source:sessionId})},"建任务"));
      return h(Fragment,null,links.length>1&&h("select",{className:"dxb-select",value:t.id,onChange:e=>pick(e.target.value),"aria-label":"关联任务"},
        links.map(x=>h("option",{key:x.id,value:x.id},x.id+" · "+x.title))),
        h(TaskSummary,{key:t.id,task:t,state,actions,compact:true}));
    }
    function BotDirectory(props) {
      const { state,actions }=props;
      const [selected,pick]=react.useState(props.initial);
      react.useEffect(()=>pick(props.initial),[props.initial]);
      if (!state.bots.length) return h("div",{className:"dxb-blank"},h("h3",null,"还没有助手"),
        h("p",null,"反复交给同一位助手的工作，适合新建 Bot。"),h(Action,{primary:true,onClick:()=>props.edit({})},"新建 Bot"));
      const bot=state.bots.find(b=>b.id===selected)||state.bots[0];
      const mine=b=>state.tasks.filter(t=>t.assignee?.id===b.id);
      const tasks=mine(bot).sort((a,b)=>Number(needsAction(b))-Number(needsAction(a))||b.updatedAt-a.updatedAt);
      const bound=state.bindings.find(b=>b.sessionId===bot.sessionId);
      const home=isAcpBot(bot)?(bot.chatWorkspaceId?workspaceOf(state.workspaces,bot.chatWorkspaceId):state.workspaces.find(w=>w.default)):
        bot.sessionId?workspaceOf(state.workspaces,bound?.workspaceId):state.workspaces.find(w=>w.default);
      return h("div",{className:"dxb-split dxb-directory"},
        h("div",{className:"dxb-items"},state.bots.map(b=>h("button",{type:"button",key:b.id,className:"dxb-item"+(b===bot?" active":"")+(b.archived?" disabled":""),onClick:()=>pick(b.id)},
          h("span",{className:"dxb-flex"},h(Avatar,{icon:b.icon,name:b.name}),h("strong",null,b.name),b.archived&&h("span",{className:"dxb-chip disabled"},"已停用")),
          h("small",null,(b.isOrchestrator?"主控":runtimeLabel(b)||"DSH")+" · "+mine(b).filter(t=>!["done","canceled"].includes(t.status)).length+" 项在办")))),
        h("section",{className:"dxb-summary"},
          h("div",{className:"dxb-between"},h("div",{className:"dxb-flex"},h("h2",null,bot.name),bot.archived&&h("span",{className:"dxb-chip disabled"},"已停用")),
            h("div",{className:"dxb-flex"},h(Action,{primary:true,disabled:bot.archived,onClick:()=>props.chat(bot),title:bot.archived?"请先启用这个 Bot":"打开固定私聊"},"私聊"),h(Action,{disabled:bot.archived,onClick:()=>actions.create({botId:bot.id}),title:bot.archived?"请先启用这个 Bot":"创建任务"},"交给它"))),
          h("small",null,isAcpBot(bot)?"私聊工作区 · "+(home?.title||shortPath(home?.path)||"不可用，请重新选择"):"固定私聊 · "+(home?.title||shortPath(home?.path)||(bot.sessionId?"已绑定会话":"默认工作区"))),
          h("p",{className:"dxb-description"},bot.systemPrompt||"还没有填写长期职责，可以在编辑里设置。"),
          !!bot.botSkills?.length&&h("div",{className:"dxb-flex"},h("small",null,"专属技能"),bot.botSkills.map(s=>h("span",{key:s,className:"dxb-chip"},s))),
          !isAcpBot(bot)&&h("div",{className:"dxb-flex"},h("small",null,bot.skills?.length?"技能 · 仅用所选":"技能 · 跟随 DSH"),bot.skills?.map(s=>h("span",{key:s,className:"dxb-chip"},s))),
          h("div",{className:"dxb-flex"},h(Action,{onClick:()=>props.edit(bot)},"编辑"),
            h(Action,{primary:bot.archived,onClick:()=>actions.toggle(bot)},bot.archived?"启用":"停用"),
            h(Action,{disabled:bot.archived,onClick:()=>{if(window.confirm("另开一条固定私聊？原会话会保留在历史里。")) props.chat(bot,{rebuild:true});}},"重置私聊"),
            h(Action,{extra:"ghost",onClick:()=>props.remove(bot)},"删除")),
          h("h4",null,"负责任务 · "+tasks.length),tasks.map(t=>h(TaskItem,{key:t.id,task:t,state,onOpen:x=>focusPanel({task:x.id})}))));
    }

    var SIDE_TAB_ID = "@dsh-external/dsh-bots/bots";
    var SIDE_TAB_KIND = "dsh-bots";

    function uiNow() {
      return pickUi();
    }

    function currentCwdNow() {
      var ws = uiNow();
      if (!ws) return undefined;
      try {
        var cur = typeof ws.currentWorkspace === "function" ? ws.currentWorkspace() : ws.currentWorkspace;
        if (cur && cur.path) return cur.path;
      } catch (e) { /* ignore */ }
      return undefined;
    }

    function workspaceForSession(sessionId) {
      const items = uiNow()?.workspaces?.list?.getSnapshot?.()?.items || [];
      const home = items.find(w=>w.sessionIds?.includes(sessionId));
      return home?.workspaceId || home?.id;
    }

    function workspaceIdForPath(path) {
      try {
        var ws = uiNow();
        if (!ws || !path) return undefined;
        var list = ws.workspaces && ws.workspaces.list;
        var snap = list && typeof list.getSnapshot === "function" ? list.getSnapshot() : list;
        var items = (snap && snap.items) || (Array.isArray(snap) ? snap : []);
        for (var i = 0; i < items.length; i += 1) {
          var item = items[i];
          var wsPath = item && (item.path || (item.header && item.header.path));
          if (wsPath && String(wsPath).toLowerCase() === String(path).toLowerCase()) return item.workspaceId || item.id;
        }
      } catch (e) { /* ignore */ }
      return undefined;
    }

    // Workspaces are the unit a task's execution session is filed under. Boards
    // show a short folder name; dialogs show the full path in a title tooltip.
    function shortPath(path) {
      if (!path) return "";
      var parts = String(path).replace(/[\\/]+$/, "").split(/[\\/]/);
      return parts[parts.length - 1] || String(path);
    }

    // Display label for a bot's external-agent runtime (ACP), empty for DSH bots.
    function runtimeLabel(bot) {
      if (!bot || !bot.runtime || bot.runtime.kind !== "acp") return "";
      return bot.runtime.label || bot.runtime.agentId || bot.runtime.command || "ACP agent";
    }

    function isAcpBot(bot) {
      return Boolean(bot && bot.runtime && bot.runtime.kind === "acp");
    }

    function workspaceOf(workspaces, workspaceId) {
      if (!workspaceId) return null;
      var list = workspaces || [];
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && String(list[i].id) === String(workspaceId)) return list[i];
      }
      return null;
    }

    function workspaceShort(workspaces, workspaceId) {
      if (!workspaceId) return "";
      var hit = workspaceOf(workspaces, workspaceId);
      if (!hit) return String(workspaceId).slice(0, 8) + "…";
      return shortPath(hit.path) || hit.title || String(workspaceId).slice(0, 8) + "…";
    }

    function workspaceTitle(workspaces, workspaceId) {
      var hit = workspaceOf(workspaces, workspaceId);
      if (!hit) return String(workspaceId || "");
      return (hit.title ? hit.title + " — " : "") + (hit.path || hit.id);
    }

    function sessionCatalog() {
      var ui = pickUi();
      if (ui && ui.sessions && typeof ui.sessions === "object") return ui.sessions;
      try {
        var svc = pluginCtx && pluginCtx.get ? pluginCtx.get("sessions", false) : null;
        if (svc) return svc;
      } catch (e) { /* no catalog */ }
      return null;
    }

    // A bot has exactly one private conversation. The host owns that id, but the
    // Web client can only reveal a session that is already in its catalog, so we
    // pull the catalog (and retain the session) before handing it to openSession.
    function catalogHasSession(sessions, id) {
      try {
        var snap = typeof sessions.list === "object" && sessions.list && typeof sessions.list.getSnapshot === "function"
          ? sessions.list.getSnapshot()
          : typeof sessions.snapshot === "function" ? sessions.snapshot() : null;
        if (!snap) return false;
        // The catalog snapshot is { ids, byId, phase, projectionsBySession }.
        if (Array.isArray(snap.ids)) return snap.ids.indexOf(id) >= 0;
        if (snap.byId && Object.prototype.hasOwnProperty.call(snap.byId, id)) return true;
        var items = snap.items || snap.sessions || snap.entries || [];
        return items.some(function (row) { return row && (row.sessionId === id || row.id === id); });
      } catch (e) {
        return false;
      }
    }

    function revealSession(sessionId) {
      var sessions = sessionCatalog();

      if (!sessions || typeof sessionId !== "string" || !sessionId) return Promise.resolve(false);
      var known = function () { return catalogHasSession(sessions, sessionId); };
      return Promise.resolve()
        .then(function () { return known() ? true : (typeof sessions.refresh === "function" ? sessions.refresh() : null); })
        .then(function () { return known() ? true : (typeof sessions.retain === "function" ? sessions.retain(sessionId, { source: "dsh-bots" }) : null); })
        .then(function () { return known(); })
        .catch(function () { return false; });
    }

    // openSession() silently falls back to the workspace chooser when the session's
    // workspace is not part of this instance, so check that a composer actually
    // mounted before telling the user the chat is open.
    function sessionViewLooksOpen() {
      // A mounted conversation always has a composer. Anything else (chooser, blank
      // frame, still-loading) means the session did not open.
      try {
        return document.querySelectorAll('[contenteditable="true"], textarea').length > 0;
      } catch (e) {
        return false;
      }
    }

    // One bot = one private conversation, fixed for good.
    //
    // The host owns the session id, but the Web client can only open a session that
    // its own catalog knows. A conversation created by the client is therefore the
    // only one we can reliably reveal; when the stored id was created elsewhere we
    // adopt a client-created replacement exactly once (via replace:true) and reuse it
    // from then on.
    function wait(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    // New selections supersede outstanding catalog lookups and delayed retries.
    let opening = 0;
    function openExistingSession(sessionId,request=++opening) {
      return revealSession(sessionId).then(function (known) {
        if (request!==opening) return true;
        if (!known) return false;
        var workspace = uiNow();
        if (!workspace || typeof workspace.openSession !== "function") return false;
        try { workspace.openSession(sessionId); } catch (e) { return false; }
        return wait(1600).then(function () { return request!==opening || sessionViewLooksOpen(); });
      });
    }

    // Ask the host for this bot's conversation. The host creates it through the
    // session controller, which announces it to every client, so the shell can then
    // open it by id. The client never creates the session itself: a client-created
    // session keeps a write handle, and the host agent would collide with it.
    function requestSession(bot, targetPath, reset) {
      return api("/bots/" + bot.id + "/chat", {
        method: "POST",
        body: reset ? { cwd: targetPath, reset: true } : { cwd: targetPath },
      }).then(function (payload) {
        var sessionId = payload && payload.sessionId;
        if (!sessionId) throw new Error("「" + bot.name + "」的会话创建失败");
        if (bot.isOrchestrator) {
          var workspace = uiNow();
          if (workspace && typeof workspace.pinSession === "function") {
            try { workspace.pinSession(sessionId); } catch (e) { /* best effort */ }
          }
        }
        return sessionId;
      });
    }

    // A freshly announced session can take a moment to appear in the client
    // catalog; refresh and retry before declaring it unopenable.
    function openAnnouncedSession(sessionId) {
      const request=++opening;
      var attempt = function (left) {
        if (request!==opening) return Promise.resolve(true);
        return openExistingSession(sessionId,request).then(function (opened) {
          if (opened) return true;
          if (left <= 0) return false;
          var sessions = sessionCatalog();
          return Promise.resolve(sessions && typeof sessions.refresh === "function" ? sessions.refresh() : null)
            .then(function () { return wait(700); })
            .then(function () { return attempt(left - 1); });
        });
      };
      return attempt(3);
    }

    // The decision table for "open this bot's conversation". Kept free of network
    // and UI so tests/chat-flow.test.mjs can pin it down:
    //   existing + opened      -> reuse it
    //   existing + not opened  -> error (never silently create a replacement)
    //   no existing            -> create one
    //   reset asked            -> create one, without looking at the old one
    function chatFlow(bot, options, deps) {
      var targetPath = undefined; // the host resolves the DSH default for private chats
      var reset = !!(options && (options.rebuild || options.reset));
      function finish(sessionId, created, opened, wasReset) {
        return { sessionId: sessionId, botId: bot.id, opened: opened, created: created, reset: !!wasReset };
      }
      if (reset) {
        return deps.request(bot, targetPath, true).then(function (fresh) {
          return deps.open(fresh).then(function (opened) { return finish(fresh, true, opened, true); });
        });
      }
      return deps.peek(bot, targetPath).then(function (existing) {
        if (!existing) {
          return deps.request(bot, targetPath, false).then(function (fresh) {
            return deps.open(fresh).then(function (opened) { return finish(fresh, true, opened, false); });
          });
        }
        return deps.open(existing).then(function (opened) {
          if (opened) return finish(existing, false, true, false);
          var error = new Error("这个对话在当前窗口里打不开（可能属于别的工作区，或会话历史已损坏）。点「重置」可以新开一个对话。");
          error.code = "CANNOT_OPEN";
          error.sessionId = existing;
          throw error;
        });
      });
    }

    function launchChat(bot, options) {
      return chatFlow(bot, options, {
        peek: function (target, targetPath) {
          return api("/bots/" + target.id + "/chat", { method: "POST", body: { cwd: targetPath, peek: true } })
            .then(function (peeked) { return peeked && peeked.sessionId; });
        },
        request: function (target, targetPath, shouldReset) {
          return requestSession(target, targetPath, shouldReset);
        },
        open: function (sessionId) { return openAnnouncedSession(sessionId); },
      });
    }


    function splitArgs(text) {
      var out = [];
      var cur = "";
      var quote = "";
      String(text || "").split("").forEach(function (ch) {
        if (quote) {
          if (ch === quote) quote = "";
          else cur += ch;
          return;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          return;
        }
        if (/\s/.test(ch)) {
          if (cur) {
            out.push(cur);
            cur = "";
          }
          return;
        }
        cur += ch;
      });
      if (cur) out.push(cur);
      return out;
    }

    // ACP session updates → one row per transcript event; tool rows are merged
    // by the host so a running tool updates in place.
    function eventNode(ev, index) {
      if (!ev) return null;
      if (ev.type === "user") return h("div", { className: "dxb-ev user", key: index }, ev.text);
      if (ev.type === "text") return h("div", { className: "dxb-ev", key: index }, ev.text);
      if (ev.type === "thought") return h("div", { className: "dxb-ev thought", key: index }, ev.text);
      if (ev.type === "tool") {
        return h(
          "div",
          { className: "dxb-ev tool", key: index },
          h("span", { className: "dxb-ev-title" }, "🔧 " + (ev.title || "tool")),
          ev.toolKind ? h("span", { className: "dxb-muted" }, " · " + ev.toolKind) : null,
          ev.toolStatus ? h("span", { className: "dxb-muted" }, " · " + ev.toolStatus) : null,
          ev.detail ? h("div", { className: "dxb-muted" }, ev.detail) : null,
        );
      }
      if (ev.type === "plan") {
        return h("div", { className: "dxb-ev", key: index }, "计划：" + (ev.entries || []).map(function (entry) { return entry.content || entry.title || ""; }).join(" / "));
      }
      if (ev.type === "permission") return h("div", { className: "dxb-ev status", key: index }, "权限请求：" + (ev.title || "tool") + (ev.note ? "（" + ev.note + "）" : ""));
      if (ev.type === "notice" || ev.type === "status") return h("div", { className: "dxb-ev status", key: index }, ev.text || "");
      return null;
    }

    function workspaceName(rows,id) {
      const w=workspaceOf(rows,id);
      return w?.title||shortPath(w?.path)||"工作区不可用";
    }

    function AdditionalWorkspaces({workspaces,primary,selected,change,bot}) {
      const others=workspaces.filter(w=>w.id!==primary);
      const missing=selected.filter(id=>!workspaceOf(workspaces,id));
      if(!others.length&&!missing.length)return null;
      const toggle=id=>change(selected.includes(id)?selected.filter(x=>x!==id):[...selected,id]);
      return h("details",{className:"dxb-roots"},
        h("summary",null,"附加工作区"+(missing.length?" · 存在失效目录，请取消勾选":"")+(selected.length?" · "+selected.map(id=>workspaceName(workspaces,id)).join("、"):"（可选）")),
        h("small",null,isAcpBot(bot)?"仅对本任务开放所选目录。引擎不支持多目录时会停止执行并提示。":"DSH 会收到附加目录路径，沿用原有文件权限。任务仍归入主工作区。"),
        h("div",{className:"dxb-roots-list"},[...missing.map(id=>({id,title:"已失效，取消勾选以移除"})),...others].map(w=>
          h("label",{key:w.id,className:"dxb-check",title:w.path||w.id},
            h("input",{type:"checkbox",checked:selected.includes(w.id),onChange:()=>toggle(w.id)}),
            h("span",null,w.title||shortPath(w.path)||w.id,w.path&&h("small",null,w.path))))));
    }

    function RunDialog(props) {
      var runId = props.runId;
      var onClose = props.onClose;
      var onError = props.onError;
      var eventsState = react.useState([]);
      var events = eventsState[0], setEvents = eventsState[1];
      var runState = react.useState(null);
      var run = runState[0], setRun = runState[1];
      var cursor = react.useRef(0);

      react.useEffect(function () {
        cursor.current = 0;
        var alive = true;
        function tick() {
          api("/runs/" + runId + (cursor.current ? "?since=" + cursor.current : ""))
            .then(function (data) {
              if (!alive || !data || !data.run) return;
              var info = data.run;
              setRun(info);
              var fresh = info.events || [];
              if (fresh.length) {
                cursor.current = info.cursor || cursor.current + fresh.length;
                setEvents(function (previous) { return previous.concat(fresh); });
              }
            })
            .catch(function (error) { if (alive) onError(error.message); });
        }
        tick();
        return function () { alive = false; };
      }, [runId]);

      return h(
        "div",
        { className: "dxb-mask", onMouseDown: function (event) { if (event.target === event.currentTarget) onClose(); } },
        h(
          "div",
          { className: "dxb-dialog" },
          h(
            "div",
            { className: "dxb-dialog-head" },
            h("span", { style: { flex: 1 } }, "执行记录"),
            run ? h("span", { className: "dxb-chip" }, run.status) : null,
            h("button", { className: "dxb-btn ghost", onClick: onClose }, "✕"),
          ),
          h(
            "div",
            { className: "dxb-dialog-body" },
            run
              ? h("div", { className: "dxb-run-head" },
                  h("span", { className: "dxb-chip id" }, run.id),
                  h("span", null, run.title || ""),
                  run.agent ? h("span", null, "agent：" + run.agent) : null,
                  run.cwd ? h("span", { title: run.cwd }, "主目录 · " + shortPath(run.cwd)) : null,
                  run.additionalDirectories?.map(path=>h("span",{key:path,title:path},"附加 · "+shortPath(path))),
                )
              : h("div", { className: "dxb-empty" }, "加载中…"),
            run && run.error ? h("div", { className: "dxb-ev error" }, run.error) : null,
            h("div", { className: "dxb-transcript" },
              events.length ? events.map(eventNode) : h("div", { className: "dxb-empty" }, "暂无输出"),
            ),
            run && run.output ? h("div", { className: "dxb-field" }, h("label", null, "最终输出"), h("div", { className: "dxb-comment" }, run.output)) : null,
          ),
          h("div", { className: "dxb-dialog-foot" }, h("button", { className: "dxb-btn", onClick: onClose }, "关闭")),
        ),
      );
    }

    function toAssignee(id) {
      return !id ? null : id==="me" ? {kind:"human",id:"me"} : {kind:"bot",id};
    }
    function TaskDialog(props) {
      var task = props.task;
      var bots = props.bots;
      var onClose = props.onClose;
      var onSaved = props.onSaved;
      var onError = props.onError;
      var onOpenRun = props.onOpenRun;
      var titleState = react.useState(task.title);
      var title = titleState[0], setTitle = titleState[1];
      var briefState = react.useState(task.brief || "");
      var brief = briefState[0], setBrief = briefState[1];
      var statusState = react.useState(task.status);
      var status = statusState[0], setStatus = statusState[1];
      var prioState = react.useState(task.priority);
      var priority = prioState[0], setPriority = prioState[1];
      var assigneeState = react.useState(task.assignee?.kind==="human"?"me":task.assignee?.id||"");
      const availableBots=(bots||[]).filter(bot=>!bot.archived);
      const assignedBot=bots?.find(bot=>bot.id===task.assignee?.id);
      const assignableBots=assignedBot&&!availableBots.some(bot=>bot.id===assignedBot.id)
        ? [assignedBot,...availableBots] : availableBots;
      const [alignment,setAlignment]=react.useState(task.alignment||"decision");
      const [version,setVersion]=react.useState(task.updatedAt);
      const [message,setMessage]=react.useState("");
      const [versionChanged,reread]=react.useState(false);
      react.useEffect(()=>{
        if(versionChanged){
          setVersion(task.updatedAt);setStatus(task.status);reread(false);
        }
      },[task.updatedAt,versionChanged]);
      var assignee = assigneeState[0], setAssignee = assigneeState[1];
      var notifyState = react.useState(task.notify || "");
      var notifyMode = notifyState[0], setNotifyMode = notifyState[1];
      var workspaces = props.workspaces || [];
      const [extra,setExtra]=react.useState(task.additionalWorkspaceIds||[]);
      var wsState = react.useState(task.workspaceId || "");
      var ws = wsState[0], setWs = wsState[1];
      var commentState = react.useState("");
      var comment = commentState[0], setComment = commentState[1];
      var busyState = react.useState("");
      var busy = busyState[0], setBusy = busyState[1];
      // The dialog may outlive a server-side change (dispatch rebuilds the session,
      // a rebuild moves it to another workspace): follow the task, not stale state.
      react.useEffect(function () {
        setWs(task.workspaceId || "");
      }, [task.id, task.workspaceId]);

      function run(label, promise) {
        setBusy(label);onError("");setMessage("");
        promise
          .then(function () {
            setBusy("");
            if(label==="save"){onClose();onSaved();return;}
            if(label==="dispatch")setMessage("已派发，可在协作台跟进。");
            Promise.resolve(onSaved()).then(()=>reread(true));
          })
          .catch(function (error) {
            setBusy("");
            onError(error.message);
          });
      }

      function update(finalStatus) {
        return api("/tasks/"+task.id,{method:"PATCH",body:{
          title:title.trim(),brief,status:finalStatus||status,priority,notify:notifyMode,
          workspaceId:ws||null,additionalWorkspaceIds:extra,alignment,assignee:toAssignee(assignee),expectedUpdatedAt:version,
        }});
      }
      function save() { run("save",update()); }

      // Jump straight into the task's conversation: the host confirms the id is
      // openable (its workspace/log belongs to this profile) before the client
      // hands it to openSession(), which would otherwise fail silently.
      function openSession() {
        if (isAcp) {
          if (!task.acpRunId) {
            onError("外部 agent 还没有执行记录；先点「派发给 bot」。");
            return;
          }
          onOpenRun(task.acpRunId);
          return;
        }
        setBusy("open");
        api("/tasks/" + task.id + "/open-session", { method: "POST", body: {} })
          .then(function (result) {
            return openAnnouncedSession(result.sessionId).then(function (opened) {
              setBusy("");
              if (!opened) onError("会话 " + result.sessionId + " 没能在这个界面打开；确认它属于当前 profile，或点「新开会话」重建一个。");
            });
          })
          .catch(function (error) {
            setBusy("");
            onError(error.message);
          });
      }

      // Replace the task's conversation (wrong workspace, unreadable log, or a
      // conversation too dirty to continue). The task, rounds and comments stay.
      function newSession() {
        if (!window.confirm("给这个任务换一个新会话？旧会话会被解绑（正在跑的轮次会被停止），任务与评论都保留。")) return;
        setBusy("new");
        api("/tasks/" + task.id + "/session", { method: "POST", body: { workspaceId: ws || undefined } })
          .then(function (result) {
            return openAnnouncedSession(result.sessionId).then(function (opened) {
              setBusy("");
              onSaved();
              if (!opened) onError("新会话 " + result.sessionId + " 已建好，但这个界面还打不开它；刷新后再试。");
            });
          })
          .catch(function (error) {
            setBusy("");
            onError(error.message);
          });
      }

      function dispatch() {
        if (!window.confirm("保存并派发给「"+assigneeBot.name+"」？"+(extra.length?"\n附加工作区 · "+extra.map(id=>workspaceName(workspaces,id)).join("、")+"\n":"")+(isAcpBot(assigneeBot)?"将启动本机外部 Agent。":"DSH 执行会话默认使用完全权限。")))return;
        run("dispatch", update().then(({task:saved})=>{
          setVersion(saved.updatedAt);
          return api("/tasks/" + task.id + "/dispatch", { method: "POST", body: {expectedUpdatedAt:saved.updatedAt} });
        }));
      }

      function stopRound() {
        run("stop", api("/tasks/" + task.id + "/stop", { method: "POST", body: { reason: "用户在任务详情里手动停止" } }));
      }

      function addComment() {
        if (!comment.trim()) return;
        run(
          "comment",
          api("/tasks/" + task.id + "/comment", { method: "POST", body: { author: "human", text: comment.trim() } }).then(function () {
            setComment("");
          }),
        );
      }

      var assigneeBot = null;
      for (var bi = 0; bi < (bots || []).length; bi += 1) {
        if (bots[bi].id === assignee) {
          assigneeBot = bots[bi];
          break;
        }
      }
      var isAcp = !!task?.acpRunId && !task.sessionId;
      var wsMoved = (task.workspaceId || "") !== (ws || "");
      const invalidWorkspace=!!(ws&&!workspaceOf(workspaces,ws))||extra.some(id=>!workspaceOf(workspaces,id));

      return h(
        "div",
        { className: "dxb-mask", onMouseDown: function (event) { if (event.target === event.currentTarget) onClose(); } },
        h(
          "div",
          { className: "dxb-dialog" },
          h("div", { className: "dxb-dialog-head" }, h("span", { className: "dxb-chip id" }, task.id), h("span", { style: { flex: 1 } }, "任务详情"), h("button", { className: "dxb-btn ghost", onClick: onClose }, "✕")),
          h(
            "div",
            { className: "dxb-dialog-body" },
            h("div", { className: "dxb-field" }, h("label", null, "标题"), h("input", { className: "dxb-input", value: title, onChange: function (e) { setTitle(e.target.value); } })),
            h("div", { className: "dxb-field" }, h("label", null, "任务说明与验收标准"), h("textarea", { className: "dxb-textarea", value: brief, onChange: function (e) { setBrief(e.target.value); }, placeholder: "背景 / 目标 / 验收标准 / 相关位置 / 禁止事项" })),
            h(
              "div",
              { className: "dxb-row" },
              h("div", { className: "dxb-field" }, h("label", null, "状态"), h("select", { className: "dxb-select", value: status, onChange: function (e) { setStatus(e.target.value); } }, Object.keys(STATUS_LABEL).map(function (key) { return h("option", { key: key, value: key }, STATUS_LABEL[key]); }))),
              h(
                "div",
                { className: "dxb-field" },
                h("label", null, "指派"),
                h(
                  "select",
                  { className: "dxb-select", value: assignee, onChange: function (e) { setAssignee(e.target.value); } },
                  h("option", { value: "" }, "未指派"),h("option",{value:"me"},"本人"),
                  assignableBots.map(function (bot) {
                    return h("option", { key: bot.id, value: bot.id, disabled: !!bot.archived }, bot.name + (bot.isOrchestrator ? "（主控）" : "") + (bot.archived ? "（已停用）" : ""));
                  }),
                ),
              ),
              h("div", { className: "dxb-field" }, h("label", null, "优先级"), h("select", { className: "dxb-select", value: priority, onChange: function (e) { setPriority(e.target.value); } }, Object.keys(PRIORITY_LABEL).map(function (key) { return h("option", { key: key, value: key }, PRIORITY_LABEL[key]); }))),
            ),
            h(
              "div",
              { className: "dxb-row" },
              h(
                "div",
                { className: "dxb-field" },
                h("label", null, "主工作区"),
                h(
                  "select",
                  { className: "dxb-select", value: ws, "aria-label":"主工作区", onChange: function (e) { const id=e.target.value; setWs(id);setExtra(prev=>prev.filter(x=>x!==id)); }, title: "执行 bot 的会话会开在这个 workspace 里；改完派发时会自动重建会话" },
                  h("option", { value: "" }, "自动（Bot 或 DSH 默认）"),
                  ws&&!workspaceOf(workspaces,ws)&&h("option",{value:ws,disabled:true},"工作区已失效，请重新选择"),
                  workspaces.map(function (item) {
                    return h("option", { key: item.id, value: item.id }, (item.title ? item.title + " · " : "") + shortPath(item.path));
                  }),
                ),
              ),
              h("div", { className: "dxb-field" }, h("label", null, "结束通知"), h("select", { className: "dxb-select", value: notifyMode, onChange: function (e) { setNotifyMode(e.target.value); } },
                h("option", { value: "", title: "交回静默进收件箱，受阻与异常才发可见通知" }, "默认"),
                h("option", { value: "silent", title: "只落库，主控需要时用 inbox_list 拉取" }, "静默"),
                h("option", { value: "visible", title: "直接把通知发进主控私聊" }, "可见"),
              )),
            ),
            h(AdditionalWorkspaces,{workspaces,primary:ws,selected:extra,change:setExtra,bot:bots.find(b=>b.id===assignee)}),
            h(Alignment,{value:alignment,change:setAlignment}),
            h("div",{className:"dxb-session"},
              h("div",{className:"dxb-session-main"},
                h("span", { className: "dxb-session-label" }, "执行会话"),
                isAcp
                  ? h("span", { className: "dxb-chip" }, "外部 agent · " + runtimeLabel(assigneeBot))
                  : task.sessionId
                    ? h("code", { className: "dxb-session-id", title: task.sessionId }, task.sessionId)
                    : h("span", { className: "dxb-muted" }, "还没有 · 派发时自动创建"),
                isAcp
                  ? h("span", { className: "dxb-muted" }, task.acpRunId ? "执行记录 " + task.acpRunId : "派发后在这里查看执行记录")
                  : wsMoved ? h("span", { className: "dxb-session-warn" }, "workspace 已改，派发时会自动重建会话") : null,
              ),
              isAcp
                ? task.acpRunId
                  ? h("button", { className: "dxb-btn", onClick: openSession, disabled: busy !== "" }, "查看执行记录")
                  : null
                : task.sessionId
                  ? h("button", { className: "dxb-btn", onClick: openSession, disabled: busy !== "" }, busy === "open" ? "打开中…" : "打开会话")
                  : null,
              isAcp ? null : h("button", { className: "dxb-btn" + (task.sessionId ? "" : " primary"), onClick: newSession, disabled: busy !== "" }, busy === "new" ? "新建中…" : task.sessionId ? "新开会话" : "建会话"),
            ),
            task.comments && task.comments.length
              ? h(
                  "div",
                  { className: "dxb-comments" },
                  task.comments.map(function (item) {
                    return h(Comment,{key:item.id,item,task});
                  }),
                )
              : null,
            h(
              "div",
              { className: "dxb-field" },
              h("label", null, "加评论"),
              h(
                "div",
                { style: { display: "flex", gap: 6 } },
                h("textarea", { className: "dxb-textarea", value: comment, placeholder: "支持 Markdown · Ctrl + Enter 发送", onChange:e=>setComment(e.target.value), onKeyDown:e=>{ if ((e.ctrlKey||e.metaKey)&&e.key==="Enter"&&!busy) addComment(); } }),
                h("button", { className: "dxb-btn", onClick: addComment, disabled: busy !== "" }, "发送"),
              ),
            ),
            task.result && !task.comments?.some(c=>c.text===task.result) ? h(Markdown,{text:task.result,task}) : null,
            props.error && h("div",{className:"dxb-err",role:"alert"},props.error),
            message && h("small",null,message),
          ),
          h(
            "div",
            { className: "dxb-dialog-foot" },
            h("button", { className: "dxb-btn", onClick:()=>run("save",task.status==="in_review"?api("/tasks/"+task.id+"/review",{method:"POST",body:{action:"accept",expectedUpdatedAt:version}}):update("done")), disabled: busy !== "" || !!task.activeRoundId || !title.trim() }, task.status==="in_review"?"验收通过":"完成任务"),
            task.activeRoundId ? h("button", { className: "dxb-btn danger", onClick: stopRound, disabled: busy !== "" }, busy === "stop" ? "停止中…" : "停止本轮") : null,
            h("button", { className: "dxb-btn", onClick: dispatch, title:assigneeBot?.archived?"请先启用这个 Bot":assigneeBot?"保存并启动执行":"先选择负责的 Bot", disabled: invalidWorkspace || !title.trim() || !assigneeBot || !!assigneeBot.archived || ["done","canceled"].includes(status) || busy !== "" || Boolean(task.activeRoundId) }, busy === "dispatch" ? "派发中…" : "保存并派发"),
            h("button", { className: "dxb-btn primary", onClick: save, disabled: busy !== "" || !!task.activeRoundId || !title.trim() }, busy === "save" ? "保存中…" : "保存"),
          ),
        ),
      );
    }

    const sourceLabel = {
      "user-dsh":"用户 · DSH", "user-agents":"用户 · Agents",
      "project-dsh":"项目 · DSH", "project-agents":"项目 · Agents",
      bundled:"内置", custom:"自定义", runtime:"运行时",
    };
    function SkillPicker({botId,workspaces,limited,setLimited,skills,change}) {
      const [ws,setWs]=react.useState("");
      const [query,setQuery]=react.useState("");
      const [revision,refresh]=react.useReducer(n=>n+1,0);
      const [items,setItems]=react.useState(null);
      const [scoped,setScoped]=react.useState(false);
      const [error,fail]=react.useState("");
      react.useEffect(()=>{
        let active=true;
        fail(""); setItems(null);
        const params=new URLSearchParams({workspaceId:ws,botId:botId||""});
        api("/skills?"+params).then(data=>{
          if(active) { setScoped(data.scoped); setItems(data.items || []); }
        }).catch(e=>{if(active)fail(e.message);});
        return ()=>{active=false;};
      },[ws,botId,revision]);
      const visible=(items||[]).filter(s=>[s.name,s.description,s.provider,sourceLabel[s.source]]
        .join(" ").toLowerCase().includes(query.trim().toLowerCase()));
      const toggle=name=>change(skills.includes(name)?skills.filter(n=>n!==name):[...skills,name]);
      return h("section",{className:"dxb-skills","aria-label":"Bot 技能"},
        h("div",{className:"dxb-between"},
          h("strong",null,"原生技能",items?" · "+items.length:""),
          h("div",{className:"dxb-tabs"},[false,true].map(value=>h("button",{
            type:"button",key:String(value),className:"dxb-tab"+(value===limited?" on":""),
            "aria-pressed":limited===value,onClick:()=>setLimited(value),
          },value?"仅用所选":"跟随 DSH")))),
        h("div",{className:"dxb-note"},limited
          ?"原生技能仅允许调用勾选项和当前项目技能。专属技能单独管理。"
           :"已继承 DSH 可用技能，无需勾选。模型按需调用，仍受会话开关控制。"),
        h("div",{className:"dxb-skill-tools"},
          h("input",{className:"dxb-input",type:"search",placeholder:"搜索技能名称、用途或来源",value:query,onChange:e=>setQuery(e.target.value)}),
          workspaces.length>0&&h("select",{className:"dxb-select",value:ws,"aria-label":"预览工作区技能",title:"只切换技能预览，不会修改 Bot 或任务的工作区",onChange:e=>setWs(e.target.value)},
            h("option",{value:""},"全局技能"),workspaces.map(w=>h("option",{key:w.id,value:w.id},"预览 · "+(w.title||shortPath(w.path)||w.id)))),
          h(Action,{onClick:refresh,title:"重新读取 DSH 技能目录"},"刷新")),
        items&&!scoped&&h("small",null,"当前仅显示宿主技能。打开一个 DSH 会话后刷新，可查看用户和项目技能。"),
        limited&&h("div",{className:"dxb-flex dxb-selected-skills"},
          skills.length?skills.map(name=>{
            const missing=items&&!items.some(s=>s.name===name);
            return h(Action,{key:name,onClick:()=>toggle(name),title:"取消选择 "+name},name+(missing?" · 当前未找到":"")+" ×");
          }):h("small",null,"请至少选择一个技能，或切回「跟随 DSH」。")),
        error?h("div",{className:"dxb-err",role:"alert"},error):
        !items?h("small",{role:"status"},"正在读取 DSH 技能…"):
        !visible.length?h("small",null,query?"没有匹配的技能，试试其他关键词。":"此范围暂无可供模型调用的技能。"):
        h("div",{className:"dxb-skill-list"},visible.map(item=>{
          const label=sourceLabel[item.source]||item.source;
          const selected=skills.includes(item.name);
          const title=item.description||"暂无说明";
          return h("label",{className:"dxb-choice",key:item.name,title},
            limited&&h("input",{type:"checkbox",checked:selected||item.project,disabled:item.project,
              "aria-label":item.name,onChange:()=>toggle(item.name)}),
            h("span",{className:"dxb-choice-content"},
              h("span",{className:"dxb-between"},h("strong",null,item.name),
                h("small",null,item.project?"项目自动允许":[label,item.provider==="filesystem"?null:item.provider].filter(Boolean).join(" · "))),
              h("span",{className:"dxb-skill-desc"},title)));
        })));
    }

    function BotLibrary({selected,change,acp,importing,setImporting}) {
      const [library,setLibrary]=react.useState(null);
      const [error,fail]=react.useState("");
      const [query,setQuery]=react.useState("");
      const [revision,refresh]=react.useReducer(n=>n+1,0);
      const file=react.useRef(null);
      const endpoint="/skills?library=bot";
      react.useEffect(()=>{
        let active=true;
        fail("");
        api(endpoint).then(data=>{if(active)setLibrary(data);}).catch(e=>{if(active)fail(e.message);});
        return ()=>{active=false;};
      },[revision]);
      function toggle(name){
        change(prev=>prev.includes(name)?prev.filter(n=>n!==name):[...prev,name]);
      }
      async function add(e){
        const source=e.target.files?.[0];
        e.target.value="";
        if(!source)return;
        setImporting(true); fail("");
        try {
          if(source.size>96*1024)throw new Error("文件超过 96 KB。");
          const text=new TextDecoder("utf-8",{fatal:true}).decode(await source.arrayBuffer());
          const result=await api(endpoint,{method:"POST",body:{text}});
          change(prev=>[...new Set([...prev,result.name])]);
          setQuery("");refresh();
        }catch(err){fail(err.message);}
        finally{setImporting(false);}
      }
      const items=library?.items||[];
      const visible=items.filter(s=>(s.name+" "+s.description).toLowerCase().includes(query.toLowerCase().trim()));
      const missing=library?selected.filter(name=>!items.some(s=>s.name===name)):[];
      return h("section",{className:"dxb-skills dxb-library","aria-label":"Bot 专属技能"},
        h("div",{className:"dxb-between"},h("strong",null,"专属技能 · 已选 "+(selected.length-missing.length)),
          h("div",{className:"dxb-flex"},
            h("input",{type:"file",hidden:true,ref:file,accept:".md,text/markdown",onChange:add}),
            h(Action,{onClick:()=>file.current?.click(),disabled:importing},importing?"导入中…":"导入 SKILL.md"),
            h(Action,{onClick:refresh,disabled:importing},"刷新"))),
        h("div",{className:"dxb-note"},acp?"保留引擎自身技能。已选技能通过 MCP 按需读取，需引擎加载工具。":"专属技能独立于 DSH 原生技能设置，通过 Bot 工具按需读取。"),
        error&&h("div",{className:"dxb-err",role:"alert"},error),
        !library&&!error&&h("small",null,"读取技能库…"),
        library&&!items.length&&h("small",null,"技能库为空。导入可信的 Markdown 文件后，勾选并保存即可使用。"),
        items.length>5&&h("input",{className:"dxb-input",type:"search",value:query,onChange:e=>setQuery(e.target.value),placeholder:"搜索专属技能"}),
        !!items.length&&h("div",{className:"dxb-skill-list"},visible.length?visible.map(item=>
          h("label",{className:"dxb-choice",key:item.name},
            h("input",{type:"checkbox",checked:selected.includes(item.name),onChange:()=>toggle(item.name)}),
            h("span",{className:"dxb-choice-content"},h("strong",null,item.name),
              item.description&&h("span",{className:"dxb-skill-desc",title:item.description},item.description)))):h("div",{className:"dxb-choice"},"没有匹配的技能")),
        !!missing.length&&h("div",{className:"dxb-flex"},missing.map(name=>h(Action,{key:name,onClick:()=>toggle(name)},name+" · 未找到 ×"))),
        !!library?.errors.length&&h("small",null,"无法加载，请检查 SKILL.md 和目录名 · "+library.errors.join("、")),
        library&&h("details",{className:"dxb-advanced"},h("summary",null,"技能库位置与导入说明"),
          h("div",{className:"dxb-path"},library.directory),
          h("div",{className:"dxb-note"},"导入会立即保存到技能库，仅复制 SKILL.md，使用文件头的 name 命名。也可手动放入「技能名/SKILL.md」后刷新。保存 Bot 才会挂载，其他 Bot 不会自动获得。")));
    }

    function BotDialog(props) {
      var bot = props.bot;
      var onClose = props.onClose;
      var onSaved = props.onSaved;
      var onError = props.onError;
      var isNew = !bot.id;
      var nameState = react.useState(bot.name || "");
      var name = nameState[0], setName = nameState[1];
      var iconState = react.useState(bot.icon || "compass");
      var icon = iconState[0], setIcon = iconState[1];
      var promptState = react.useState(bot.systemPrompt || "");
      var prompt = promptState[0], setPrompt = promptState[1];
      const [skills,setSkills]=react.useState(()=>[...new Set(bot.skills||[])]);
      const [botSkills,setBotSkills]=react.useState(()=>bot.botSkills||[]);
      const [importing,setImporting]=react.useState(false);
      const [limited,setLimited]=react.useState(skills.length>0);
      var orchState = react.useState(Boolean(bot.isOrchestrator));
      var isOrchestrator = orchState[0], setIsOrchestrator = orchState[1];
      var enabledState = react.useState(!bot.archived);
      var enabled = enabledState[0], setEnabled = enabledState[1];
      // Execution engine: a normal DSH session, or a locally installed agent
      // driven over ACP (Claude Code / Codex / Gemini / Antigravity …).
      var runtimeState = react.useState(isAcpBot(bot) ? "acp" : "dsh");
      var runtimeKind = runtimeState[0], setRuntimeKind = runtimeState[1];
      var agentIdState = react.useState(bot.runtime && bot.runtime.agentId ? bot.runtime.agentId : "");
      var agentId = agentIdState[0], setAgentId = agentIdState[1];
      var runtimeLabelState = react.useState(bot.runtime && bot.runtime.label ? bot.runtime.label : "");
      var runtimeLabelValue = runtimeLabelState[0], setRuntimeLabelValue = runtimeLabelState[1];
      var commandState = react.useState(bot.runtime && bot.runtime.command ? bot.runtime.command : "");
      var command = commandState[0], setCommand = commandState[1];
      const [model,setModel]=react.useState(bot.runtime?.model||"");
      const [effort,setEffort]=react.useState(bot.runtime?.effort||"");
      const [approval,setApproval]=react.useState(bot.runtime?.approval==="never"?"never":bot.runtime?.approval==="auto"?"auto":"ask");
      const [chatWorkspaceId,setHome]=react.useState(bot.chatWorkspaceId||"");
      var argsState = react.useState(bot.runtime && Array.isArray(bot.runtime.args) ? bot.runtime.args.join(" ") : "");
      var argsText = argsState[0], setArgsText = argsState[1];
      var agents = props.agents || [];
      var scanning = Boolean(props.scanning);
      var busyState = react.useState(false);
      var busy = busyState[0], setBusy = busyState[1];

      const current=agents.find(row=>row.id===agentId);
      const delivery=props.delivery?.agentId===(agentId||null)?props.delivery?.mode:null;
      function save() {
        setBusy(true);
        var runtime = null;
        if (runtimeKind === "acp") {
          runtime = {
            kind: "acp", model, effort, approval,
            agentId: agentId || null,
            label: runtimeLabelValue.trim() || null,
            command: agentId ? null : command.trim() || null,
            args: agentId ? [] : splitArgs(argsText),
          };
        }
        var body = {
          name: name.trim(),
          icon: icon,
          systemPrompt: prompt,
          botSkills,
          skills: runtimeKind==="acp" ? (bot.skills||[]) : limited ? skills : [],
          isOrchestrator: isOrchestrator,
          archived: !enabled,
          runtime: runtime, chatWorkspaceId,
        };
        var request = isNew ? api("/bots", { method: "POST", body: body }) : api("/bots/" + bot.id, { method: "PATCH", body: body });
        request
          .then(function (result) {
            setBusy(false);
            onSaved(result);
          })
          .catch(function (error) {
            setBusy(false);
            onError(error.message);
          });
      }

      return h(
        "div",
        { className: "dxb-mask", onMouseDown: function (event) { if (event.target === event.currentTarget) onClose(); } },
        h(
          "div",
          { className: "dxb-dialog" },
          h("div", { className: "dxb-dialog-head" }, h("span", { style: { flex: 1 } }, isNew ? "新建 Bot" : "编辑 " + bot.name), h("button", { className: "dxb-btn ghost", onClick: onClose }, "✕")),
          h(
            "div",
            { className: "dxb-dialog-body" },
            h("div", { className: "dxb-row" }, h("div", { className: "dxb-field" }, h("label", null, "名字"), h("input", { className: "dxb-input", value: name, placeholder: "例如：前端工程师 / 私人助理", onChange: function (e) { setName(e.target.value); } }))),
            h("div", { className: "dxb-field" }, h("label", null, "图标"), h("div", { className: "dxb-icons" }, ICON_IDS.map(function (id) { return h("button", { key: id, type: "button", className: "dxb-icon" + (id === glyphId(icon) ? " on" : ""), onClick: function () { setIcon(id); }, title: id }, h(BotGlyph, { icon: id, size: 18 })); }))),
            h("div", { className: "dxb-field" }, h("label", null, "角色设定与工作规范"), h("textarea", { className: "dxb-textarea", value: prompt, placeholder: "例如：你是一名资深前端，偏保守，改动前先读现有代码……", onChange: function (e) { setPrompt(e.target.value); } })),
            h(
              "div",
              { className: "dxb-field" },
              h("label", null, "执行方式"),
              h(
                "select",
                { className: "dxb-select", value: runtimeKind, onChange: function (e) { setRuntimeKind(e.target.value); } },
                h("option", { value: "dsh" }, "DSH 会话（默认，可使用任务板工具与技能）"),
                h("option", { value: "acp" }, "本机外部 agent（ACP：Claude Code / Codex / Gemini / Antigravity…）"),
              ),
            ),
            runtimeKind === "acp"
              ? h(
                  "div",
                  { className: "dxb-runtime" },
                  h(
                    "div",
                    { className: "dxb-row" },
                    h(
                      "div",
                      { className: "dxb-field" },
                      h("label", null, "本机 agent"),
                      h(
                        "select",
                        {
                          className: "dxb-select",
                          value: agentId,
                          onChange: function (e) {
                            var next = e.target.value;
                            setAgentId(next);
                            if(runtimeLabelValue===current?.label)setRuntimeLabelValue(agents.find(r=>r.id===next)?.label||"");
                            for (var i = 0; i < agents.length; i += 1) {
                              if (agents[i].id === next && !runtimeLabelValue) setRuntimeLabelValue(agents[i].label);
                            }
                          },
                        },
                        h("option", { value: "" }, agents.length ? "自定义启动命令" : "未扫描到已知 agent"),
                        agents.map(function (row) {
                          var suffix = row.ready ? " ✓" : row.installed ? "（不可用）" : "（未安装）";
                          return h("option", { key: row.id, value: row.id, disabled: !row.ready && row.id!=="antigravity" }, row.label + suffix);
                        }),
                      ),
                    ),
                    h(
                      "div",
                      { className: "dxb-field", style: { flex: "0 0 auto", justifyContent: "flex-end" } },
                      h("button", { className: "dxb-btn", type: "button", onClick: props.onScan, disabled: scanning }, scanning ? "扫描中…" : "重新扫描"),
                    ),
                  ),
                  h("div", { className: "dxb-field" }, h("label", null, "显示名（可选）"), h("input", { className: "dxb-input", value: runtimeLabelValue, placeholder: "例如：Claude Code（本机）", onChange: function (e) { setRuntimeLabelValue(e.target.value); } })),
                  agentId
                    ? null
                    : h("div", { className: "dxb-field" }, h("label", null, "启动命令（ACP stdio 服务）"), h("input", { className: "dxb-input", value: command, placeholder: "例如 claude-agent-acp / npx / D:\\tools\\agent-acp.exe", onChange: function (e) { setCommand(e.target.value); } })),
                  agentId
                    ? null
                    : h("div", { className: "dxb-field" }, h("label", null, "参数（可选，空格分隔）"), h("input", { className: "dxb-input", value: argsText, placeholder: "例如 acp --stdio", onChange: function (e) { setArgsText(e.target.value); } })),
                  h("div",{className:"dxb-field"},h("label",null,"私聊工作区"),h("select",{className:"dxb-input",value:chatWorkspaceId,onChange:e=>setHome(e.target.value)},
                    h("option",{value:""},"默认工作区"),(props.workspaces||[]).map(w=>h("option",{key:w.id,value:w.id},w.title||w.path)))),
                  h("div",{className:"dxb-field"},h("label",null,"默认模型 ID"),h("input",{className:"dxb-input",value:model,placeholder:"留空跟随引擎，可在会话中选择",onChange:e=>setModel(e.target.value)})),
                  h("div",{className:"dxb-field"},h("label",null,"默认推理强度 ID"),h("input",{className:"dxb-input",value:effort,placeholder:"留空跟随引擎",onChange:e=>setEffort(e.target.value)})),
                  h("div",{className:"dxb-field"},h("label",null,"ACP 权限请求"),h("select",{className:"dxb-input",value:approval,onChange:e=>setApproval(e.target.value)},h("option",{value:"auto"},"自动放行（免确认）"),h("option",{value:"ask"},"逐次确认"),h("option",{value:"never"},"全部拒绝"))),
                  h("div",{className:"dxb-note"},props.ready?"会话由 dsh-agent-acp 驱动，使用外部引擎的账号和权限。模型和推理强度以会话中的可选项为准。":"请启用 dsh-agent-acp 后再打开外部会话。"),
                  current?.note&&h("div",{className:"dxb-note"},current.note),
                  agentId==="antigravity"&&h("div",{className:"dxb-note"},current?.ready?"已检测到 agy acp。如需登录，请在终端运行下方程序。 ":"安装 CLI 并登录后重新扫描。 ",
                    current?.ready&&h("div",{style:{userSelect:"all",overflowWrap:"anywhere"}},current.path),
                    h("a",{href:"https://antigravity.google/docs/cli/acp/",target:"_blank",rel:"noreferrer"},"官方指南")),
                )
              : null,
            h("div",{className:"dxb-note"},runtimeKind==="dsh"?"角色设定写入 DSH 系统提示，私聊和任务共用。":
              (delivery==="system"?"上次通过系统提示传递。":delivery==="message"?"上次随消息传递。":"优先写入系统提示，引擎不支持时随每条消息传递。")+" 修改角色、技能或引擎后，下次私聊将新开上下文。"),
            runtimeKind==="acp"&&delivery&&h("div",{className:"dxb-note"},props.delivery.listed?"上次会话已请求 MCP 工具清单。":"上次会话尚未确认加载 MCP 工具，专属技能和任务板可能不可用。"),
            runtimeKind==="acp"&&limited&&skills.length>0&&h("div",{className:"dxb-note"},"已保留原生技能选择，仅切回 DSH 时生效。"),
            h(BotLibrary,{selected:botSkills,change:setBotSkills,acp:runtimeKind==="acp",importing,setImporting}),
            runtimeKind==="dsh"&&h("details",{className:"dxb-advanced"},
              h("summary",null,"DSH 原生技能 · "+(limited?"仅用所选 "+skills.length+" 项及项目技能":"跟随 DSH")+" · 查看与限制"),
              h(SkillPicker,{botId:bot.id,workspaces:props.workspaces,limited,setLimited,skills,change:setSkills})),
            h("div",{className:"dxb-field"},
              h("label",{className:"dxb-check"},h("input",{type:"checkbox",checked:enabled,onChange:e=>setEnabled(e.target.checked)}),"启用这个 Bot"),
              !enabled&&h("small",{className:"dxb-note"},"停用后不能新建私聊、创建任务或派发任务，已有记录会保留。")),
            h("label", { className: "dxb-check" }, h("input", { type: "checkbox", checked: isOrchestrator, onChange: function (e) { setIsOrchestrator(e.target.checked); } }), "设为主控 bot（负责分派任务与汇总汇报，全局只有一个）"),
          ),
          h("div", { className: "dxb-dialog-foot" }, h("button", { className: "dxb-btn", onClick: onClose }, "取消"), h("button", { className: "dxb-btn primary", onClick: save, disabled: busy || importing || !name.trim() || (runtimeKind==="dsh"&&limited&&!skills.length) || (runtimeKind==="acp" && (agentId ? !current?.ready && agentId!==bot.runtime?.agentId : !command.trim())) }, busy ? "保存中…" : "保存")),
        ),
      );
    }

    // A populated conversation positions the composer inside a short, fixed
    // containing block. Mount outside that subtree and use the native top layer.
    function TaskModal({onClose,busy,children}) {
      const ref=react.useRef(null);
      react.useLayoutEffect(()=>{
        const modal=ref.current;
        modal.showModal();
        modal.querySelector("input")?.focus({preventScroll:true});
        return ()=>modal.close();
      },[]);
      return createPortal(h("dialog",{
        ref,className:"dxb-mask dxb-task-modal","aria-label":"新建任务",
        onCancel:e=>{e.preventDefault();if(!busy)onClose();},
        onKeyDown:e=>e.stopPropagation(),
        onClick:e=>{e.stopPropagation();if(!busy&&e.target===e.currentTarget)onClose();},
      },children),document.body);
    }

    function NewTaskDialog(props) {
      var bots = props.bots;
      var selectedBot = bots?.find(bot=>bot.id===props.botId);
      var assignableBots = (bots||[]).filter(bot=>!bot.archived);
      var onClose = props.onClose;
      var onSaved = props.onSaved;
      var onError = props.onError;
      var titleState = react.useState("");
      var title = titleState[0], setTitle = titleState[1];
      var briefState = react.useState("");
      var brief = briefState[0], setBrief = briefState[1];
      var assigneeState = react.useState(selectedBot&&!selectedBot.archived?props.botId:"");
      const [alignment,setAlignment]=react.useState("decision");
      var assignee = assigneeState[0], setAssignee = assigneeState[1];
      var prioState = react.useState("normal");
      var priority = prioState[0], setPriority = prioState[1];
      var workspaces = props.workspaces || [];
      // Empty means "the workspace this panel is filed from"; the picker only
      // overrides it when the user targets another project.
      const [extra,setExtra]=react.useState([]);
      var wsState = react.useState(()=>props.ws||(props.privateChat?"":(props.source&&workspaceForSession(props.source))||workspaceIdForPath(currentCwdNow())||workspaces.find(w=>w.default)?.id||""));
      var ws = wsState[0], setWs = wsState[1];
      var busyState = react.useState(false);
      var busy = busyState[0], setBusy = busyState[1];

      function save() {
        setBusy(true);
        Promise.resolve()
          .then(function () { return ws || null; })
          .catch(function () { return null; })
          .then(function (workspaceId) {
            // A task carries the workspace it targets, so the bot session
            // it spawns lives in that project instead of the profile default.
            return api("/tasks", {
              method: "POST",
              body: {
                title: title.trim(),
                brief: brief,
                priority: priority,
                status: "todo",
                workspaceId: workspaceId || null, additionalWorkspaceIds:extra,
                assignee: toAssignee(assignee), alignment, sourceSessionId:props.source||null,
              },
            });
          })
          .then(function (result) {
            setBusy(false);
            onSaved(result);
          })
          .catch(function (error) {
            setBusy(false);
            onError(error.message);
          });
      }

      return h(
        TaskModal,
        {onClose,busy},
        h(
          "div",
          { className: "dxb-dialog" },
          h("div", { className: "dxb-dialog-head" }, h("span", { style: { flex: 1 } }, "新建任务"), h("button", { className: "dxb-btn ghost", "aria-label":"关闭", disabled:busy, onClick: onClose }, "✕")),
          h(
            "div",
            { className: "dxb-dialog-body" },
            h("div", { className: "dxb-field" }, h("label", null, "标题"), h("input", { className: "dxb-input", value: title, placeholder: "一句话说清要做什么", "aria-label":"标题", onChange: function (e) { setTitle(e.target.value); } })),
            h("div", { className: "dxb-field" }, h("label", null, "任务说明与验收标准"), h("textarea", { className: "dxb-textarea", value: brief, placeholder: "背景 / 目标 / 验收标准 / 相关位置 / 禁止事项", onChange: function (e) { setBrief(e.target.value); } })),
            h(
              "div",
              { className: "dxb-row" },
              h(
                "div",
                { className: "dxb-field" },
                h("label", null, "主工作区"),
                h(
                  "select",
                  { className: "dxb-select", value: ws, "aria-label":"主工作区", onChange: function (e) { const id=e.target.value; setWs(id);setExtra(prev=>prev.filter(x=>x!==id)); }, title: "任务执行的位置" },
                  h("option", { value: "" }, props.privateChat?"请选择主工作区":"自动（Bot 或 DSH 默认）"),
                  ws&&!workspaceOf(workspaces,ws)&&h("option",{value:ws,disabled:true},"工作区已失效，请重新选择"),
                  workspaces.map(function (item) {
                    return h("option", { key: item.id, value: item.id }, (item.title ? item.title + " · " : "") + shortPath(item.path));
                  }),
                ),
              ),
              h("div", { className: "dxb-field" }, h("label", null, "指派"), h("select", { className: "dxb-select", value: assignee, onChange: function (e) { setAssignee(e.target.value); } }, h("option", { value: "" }, "未指派"),h("option",{value:"me"},"本人"), assignableBots.map(function (bot) { return h("option", { key: bot.id, value: bot.id }, bot.name + (bot.isOrchestrator ? "（主控）" : "")); }))),
              h("div", { className: "dxb-field" }, h("label", null, "优先级"), h("select", { className: "dxb-select", value: priority, onChange: function (e) { setPriority(e.target.value); } }, Object.keys(PRIORITY_LABEL).map(function (key) { return h("option", { key: key, value: key }, PRIORITY_LABEL[key]); }))),
            ),
            h(AdditionalWorkspaces,{workspaces,primary:ws,selected:extra,change:setExtra,bot:bots.find(b=>b.id===assignee)}),
            h(Alignment,{value:alignment,change:setAlignment}),
            h("small",{className:"dxb-muted"},props.source?"仅记录会话来源，不复制对话。创建后再派发。":"只保存任务，待你确认后再派发。"),
            props.error&&h("div",{role:"alert",className:"dxb-err"},props.error),
          ),
          h("div", { className: "dxb-dialog-foot" }, h("button", { className: "dxb-btn", disabled:busy, onClick: onClose }, "取消"), h("button", { className: "dxb-btn primary", onClick: save, disabled: busy || !title.trim() || (props.privateChat&&!ws) || (!!ws&&!workspaceOf(workspaces,ws)) || extra.some(id=>!workspaceOf(workspaces,id)) }, busy ? "创建中…" : "创建任务")),
        ),
      );
    }

    function SessionRowBadge({sessionId}) {
      const data=watchDirectory();
      const binding=bindingsBySession[sessionId];
      const bot=binding && botsById[binding.botId];
      const current=data.tasks.find(t=>t.sessionId===sessionId && needsAction(t));
      if(!bot&&!current)return null;
      // DSH's leading slot disappears during activity. Keep the Bot visible
      // alongside unread/running indicators and review badges.
      return h("span",{style:{display:"inline-flex",alignItems:"center",gap:3}},
        current&&h("span",{className:"dxb-counter",title:current.title},current.status==="blocked"?"受阻":"验收"),
        bot&&h("span",{className:"dxb-row-badge"+(bot.isOrchestrator?" crown":""),
          title:bot.name,"aria-label":bot.name},h(BotGlyph,{icon:bot.icon,size:14})));
    }

    const emptyFilter = {ws:"",bot:"",query:"",waiting:false};
    function sessionProps(id) { return {workSessionId:String(id || "")}; }
    function Panel(props) {
      var mode = (props && props.mode) || "all";
      var stateState = react.useState(null);
      var state = stateState[0], setState = stateState[1];
      var tabState = react.useState(mode === "bots" ? "bots" : "tasks");
      var tab = tabState[0], setTab = tabState[1];
      const side = mode==="side";
      const [filter,changeFilter]=react.useState(emptyFilter);
      const [selected,select]=react.useState("");
      const [initialBot,chooseBot]=react.useState("");
      react.useEffect(()=>{
        if(side)return;
        const applyFocus=()=>{
          if(!focus || !!focus.bot!==(mode==="bots"))return;
          chooseBot(focus.bot || "");
          changeFilter({...emptyFilter,ws:focus.ws||""});
          select(focus.task||"");
          focus=null;
        };
        listeners.add(applyFocus);applyFocus();
        return ()=>listeners.delete(applyFocus);
      },[mode,side]);
      var errState = react.useState("");
      var error = errState[0], setError = errState[1];
      var fixState = react.useState(null);
      var errorFix = fixState[0], setErrorFix = fixState[1];
      var noteState = react.useState(null);
      var note = noteState[0], setNote = noteState[1];
      var noteTimer = react.useRef(null);
      var flash = react.useCallback(function (message, isError) {
        setNote({ text: message, err: Boolean(isError) });
        if (noteTimer.current) clearTimeout(noteTimer.current);
        noteTimer.current = setTimeout(function () { setNote(null); }, 2600);
      }, []);
      var taskState = react.useState(null);
      var openTask = taskState[0], setOpenTask = taskState[1];
      var botState = react.useState(null);
      var editBot = botState[0], setEditBot = botState[1];
      var newTaskState = react.useState(false);
      var newTask = newTaskState[0], setNewTask = newTaskState[1];
      var agentsState = react.useState(null);
      var agentsData = agentsState[0], setAgentsData = agentsState[1];
      var scanningState = react.useState(false);
      var scanning = scanningState[0], setScanning = scanningState[1];
      var runState = react.useState(null);
      var openRunId = runState[0], setOpenRunId = runState[1];
      var collapseState = react.useState({ done: true, backlog: true });
      var collapsed = collapseState[0], setCollapsed = collapseState[1];

      var reload = react.useCallback(function () {
        return api("/state")
          .then(function (data) {
            publishDirectory(data);
            setState(data);
            setError("");
            return data;
          })
          .catch(function (err) {
            setError(err.message);
          });
      }, []);

      var scanAgents = react.useCallback(function (refresh) {
        setScanning(true);
        api("/agents" + (refresh ? "?refresh=1" : ""))
          .then(function (data) {
            setAgentsData(data);
            setScanning(false);
          })
          .catch(function (error) {
            setScanning(false);
            setError(error.message);
          });
      }, []);

      react.useEffect(function () {
        scanAgents(false);
      }, [scanAgents]);

      react.useEffect(function () {
        reload();
        return subscribeBindings(()=>setState(directory));
      }, [reload]);

      react.useEffect(function () {
        function onKey(event) {
          if (event.key !== "Escape") return;
          if (newTask) setNewTask(false);
          else if (editBot) setEditBot(null);
          else if (openRunId) setOpenRunId(null);
          else if (openTask) setOpenTask(null);
        }
        document.addEventListener("keydown", onKey);
        return function () { document.removeEventListener("keydown", onKey); };
      }, [newTask, editBot, openTask, openRunId]);

      function ui() {
        var names = ["uiWorkspace", "workspace", "workspaces", "ui"];
        for (var i = 0; i < names.length; i += 1) {
          try {
            var service = pluginCtx && typeof pluginCtx.get === "function" ? pluginCtx.get(names[i], false) : null;
            if (service && typeof service.openSession === "function") return service;
          } catch (e) {
            /* try next */
          }
        }
        try {
          if (pluginCtx && pluginCtx.uiWorkspace && typeof pluginCtx.uiWorkspace.openSession === "function") return pluginCtx.uiWorkspace;
        } catch (e) {
          /* ignore */
        }
        try {
          if (window.__DSH_UI__ && typeof window.__DSH_UI__.openSession === "function") return window.__DSH_UI__;
        } catch (e) {
          /* ignore */
        }
        return null;
      }

      function chat(bot, options) {
        setError("");
        setErrorFix(null);
        // Same path as the right pane: one private conversation per bot, reused.
        launchChat(bot, options)
          .then(function (result) {
            if (result && result.opened === false) {
              setError("「" + bot.name + "」的会话没能打开（工作区不在当前实例？）。可以点「重置」开一个新的。");
              flash("会话打不开：试试点「重置」", true);
            } else {
              flash("已打开与「" + bot.name + "」的私聊");
            }
            reload();
          })
          .catch(function (err) {
            var message = err && err.message ? err.message : String(err);
            console.error("[dsh-bots] open chat failed", err);
            setError(message);
          });
      }
      function removeBot(bot) {
        if (!window.confirm("删除 " + bot.name + "？它的私聊会话不会被删除。")) return;
        api("/bots/" + bot.id, { method: "DELETE" })
          .then(function () {
            flash("已删除「" + bot.name + "」");
            return reload();
          })
          .catch(function (err) {
            setError(err.message);
            flash(err.message, true);
          });
      }
      function toggleBot(bot) {
        const next = !bot.archived;
        if (next && !window.confirm("停用「" + bot.name + "」？它的历史和任务会保留，但不会再出现在新的私聊、任务指派和派发入口。")) return;
        api("/bots/" + bot.id, { method: "PATCH", body: { archived: next } })
          .then(function () { flash(next ? "已停用「" + bot.name + "」" : "已启用「" + bot.name + "」"); return reload(); })
          .catch(function (err) { setError(err.message); flash(err.message, true); });
      }


      if (!state) {
        return h("div", { className: "dxb" }, h("div", { className: "dxb-head" }, h("div", { className: "dxb-title" }, mode === "bots" ? "Bots" : "协作台"),), h("div", { className: "dxb-body" }, h("div", { className: "dxb-empty" }, error || "加载中…")));
      }

      var tasks = state.tasks || [];
      var bots = state.bots || [];
      var workspaces = state.workspaces || [];
      const actions = {
        edit:setOpenTask, run:setOpenRunId, error:setError, reload, create:setNewTask,
        notice:message=>flash(message),
        bot:b=>focusPanel({bot:b.id}),toggle:toggleBot,clear:()=>changeFilter(emptyFilter),
      };
      const controls = h("div",{className:"dxb-head"},
        h("div",{className:"dxb-title"},side?"协作台":tab==="bots"?"Bots":"协作台"),
        !side&&h("div",{className:"dxb-tabs"},
          h("button",{className:"dxb-tab"+(tab==="tasks"?" on":""),onClick:()=>focusPanel({})},"任务"),
          h("button",{className:"dxb-tab"+(tab==="bots"?" on":""),onClick:()=>focusPanel({bot:initialBot||"first"})},"Bots "+bots.length)),
        h(Action,{onClick:reload,title:"刷新",extra:"ghost"},"↻"),
        side?h(Action,{onClick:()=>focusPanel({})},"全部任务"):
          tab==="bots"?h(Action,{primary:true,onClick:()=>setEditBot({})},"＋ 新建 Bot"):
          h(Action,{primary:true,onClick:()=>setNewTask({ws:filter.ws==="-"?"":filter.ws,botId:filter.bot==="-"?"":filter.bot})},"＋ 新建任务"));
      const displayTask = openTask && (tasks.find(t=>t.id===openTask.id)||openTask);
      return h("div", {className:"dxb"},controls,
        error ? h(
          "div",
          { className: "dxb-err" },
          h("span", { style: { flex: 1 } }, error),
          errorFix ? h("button", {
            className: "dxb-btn",
            onClick: function () { chat(errorFix.bot, { rebuild: true }); },
          }, errorFix.label) : null,
          h("button", { className: "dxb-btn ghost", onClick: function () { setError(""); setErrorFix(null); } }, "✕")
        ) : null,
        h("div",{className:"dxb-body dxb-space"},
          side?h(LinkedPanel,{state,actions,sessionId:props.workSessionId,key:props.workSessionId}):
          tab==="bots"?h(BotDirectory,{state,actions,initial:initialBot,chat,edit:setEditBot,remove:removeBot}):
          h(QueueView,{state,actions,filter,change:changeFilter,selected,select,board:{
            bots,workspaces,collapsed,onOpen:setOpenTask,toggle:id=>setCollapsed(old=>({...old,[id]:!old[id]})),
          }})),
        displayTask ? h(TaskDialog, { key:displayTask.id, task:displayTask, bots, workspaces, onOpenRun:setOpenRunId,
          onClose:()=>{setOpenTask(null);setError("");},onSaved:reload,onError:setError,error }) : null,
        editBot ? h(BotDialog, {
          bot: editBot, workspaces, ready:state?.acp?.ready, delivery:state?.acp?.deliveries?.[editBot.id],
          agents: (agentsData && agentsData.agents) || [],
          scanning: scanning,
          onScan: function () { scanAgents(true); },
          onClose: function () { setEditBot(null); },
          onSaved: function () { setEditBot(null); reload(); },
          onError: setError,
        }) : null,
        openRunId ? h(RunDialog, { runId: openRunId, onClose: function () { setOpenRunId(null); }, onError: setError }) : null,
        newTask ? h(NewTaskDialog, { ...newTask,bots,workspaces,error,onClose:()=>{setNewTask(false);setError("");},
          onSaved:({task})=>{setNewTask(false);reload();flash("任务已创建");if(!side)focusPanel({task:task.id});},onError:setError }) : null,
        note ? h("div", { className: "dxb-toast" + (note.err ? " err" : "") }, note.text) : null,
      );
    }

    function PanelIcon() {
      return h(
        "svg",
        { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" },
        h("rect", { x: 3.25, y: 7.25, width: 5.5, height: 12.5, rx: 1.6 }),
        h("rect", { x: 10.75, y: 3.25, width: 5.5, height: 16.5, rx: 1.6 }),
        h("rect", { x: 18.25, y: 10.25, width: 2.5, height: 9.5, rx: 1.2, opacity: 0.55 }),
      );
    }

    function pickUi() {
      var names = ["uiWorkspace", "workspace", "workspaces", "ui"];
      for (var i = 0; i < names.length; i += 1) {
        try {
          var service = pluginCtx && typeof pluginCtx.get === "function" ? pluginCtx.get(names[i], false) : null;
          if (service && typeof service.openSession === "function") return service;
        } catch (e) { /* try next */ }
      }
      try {
        if (pluginCtx && pluginCtx.uiWorkspace && typeof pluginCtx.uiWorkspace.openSession === "function") return pluginCtx.uiWorkspace;
      } catch (e) { /* ignore */ }
      try {
        if (window.__DSH_UI__ && typeof window.__DSH_UI__.openSession === "function") return window.__DSH_UI__;
      } catch (e) { /* ignore */ }
      return null;
    }

    function apply(ctx) {
      pluginCtx = ctx;
      ensureStyle();
      try {
        window.__dshBotsProbe = function (sessionId) {
      try {
        var ui = pickUi();
        if (!ui) return { error: 'no ui' };
        var snap = ui.sessions && ui.sessions.list && typeof ui.sessions.list.getSnapshot === 'function' ? ui.sessions.list.getSnapshot() : null;
        var wsSnap = ui.workspaces && ui.workspaces.list && typeof ui.workspaces.list.getSnapshot === 'function' ? ui.workspaces.list.getSnapshot() : null;
        var items = (wsSnap && wsSnap.items) || [];
        return {
          inCatalog: !!(snap && snap.byId && snap.byId[sessionId]),
          catalogPhase: snap && snap.phase,
          workspaceHolding: items.filter(function (w) { return (w.sessionIds || []).indexOf(sessionId) >= 0; }).map(function (w) { return w.workspaceId || w.id; }),
          workspaceCount: items.length,
          mainRef: ui.mainReference && ui.mainReference.sessionId,
          hasOpenWorkspace: typeof ui.openWorkspace === 'function',
          hasPin: typeof ui.pinSession === 'function',
        };
      } catch (e) { return { error: String((e && e.message) || e) }; }
    };
    window.__dshBots = function (sessionId) {
          var service = pickUi();
          if (!service) return "no-service";
          try { service.openSession(sessionId); return "called:" + Object.keys(service).length; } catch (e) { return "error:" + (e && e.message); }
        };
        window.__dshBotsKeys = function () {
          var service = pickUi();
          if (!service) return "no-service";
          window.__dshBotsSvc = service;
          return Object.keys(service).join(",");
        };
        window.__dshBotsOpenRight = function () {
          var svc = pluginCtx && typeof pluginCtx.get === "function" ? pluginCtx.get("sidebarRight", false) : null;
          if (!svc || typeof svc.openTab !== "function") return "no-right-service";
          try {
            svc.openTab(SIDE_TAB_KIND);
            return "opened";
          } catch (e) {
            return "error:" + (e && e.message ? e.message : e);
          }
        };
      } catch (e) { /* ignore */ }
      ctx.effect(function () {
        return ctx.slots.inject("sidebar.panellist", function () {
          return ctx.slots.register({ name: "sidebar.panellist", id: "dsh-bots", order: 51, label: function () { return "协作台"; } }, PanelIcon);
        });
      }, "dsh-bots: panellist");
      ctx.effect(function () {
        return ctx.slots.inject("main", function* () {
          yield ctx.slots.register({ name: "main", key: "dsh-bots" }, Panel);
        });
      }, "dsh-bots: panel");
      ctx.effect(function () {
        return ctx.slots.inject("sidebar.session.row.trailing", function () {
          return ctx.slots.register({ name: "sidebar.session.row.trailing", id: "dsh-bots", order: 60 }, SessionRowBadge);
        });
      }, "dsh-bots: session badge");
      ctx.effect(function () {
        return ctx.slots.inject("sidebar.right.pane.tab", function () {
          return ctx.slots.register({ name: "sidebar.right.pane.tab", key: SIDE_TAB_ID, inject:sessionProps }, p=>h(Panel,{mode:"side",workSessionId:p.workSessionId}));
        });
      }, "dsh-bots: right pane body");
      ctx.effect(function () {
        // sidebarRightTabs 可能晚于本插件就绪：先用依赖注入，拿不到再轮询。
        var disposer = null;
        var timer = null;
        function register(tabs) {
          if (!tabs || typeof tabs.register !== "function" || disposer) return;
          try {
            disposer = tabs.register({
              id: SIDE_TAB_ID,
              kind: SIDE_TAB_KIND,
              title: function () { return "协作台"; },
              keepMounted: true,
            });
          } catch (err) {
            console.warn("[dsh-bots] right tab registration failed", err);
          }
        }
        function cleanup() {
          if (timer) clearInterval(timer);
          if (disposer) { try { disposer(); } catch (e) { /* ignore */ } }
        }
        var injected = false;
        if (typeof ctx.inject === "function") {
          try {
            ctx.inject(["sidebarRightTabs"], function (scope) {
              var tabs = null;
              try {
                tabs = scope.sidebarRightTabs || (typeof scope.get === "function" ? scope.get("sidebarRightTabs", false) : null);
              } catch (e) { /* ignore */ }
              register(tabs);
            });
            injected = true;
          } catch (e) {
            injected = false;
          }
        }
        if (!injected) {
          var tries = 0;
          timer = setInterval(function () {
            tries += 1;
            var tabs = null;
            try { tabs = pluginCtx && typeof pluginCtx.get === "function" ? pluginCtx.get("sidebarRightTabs", false) : null; } catch (e) { /* ignore */ }
            if (tabs) { clearInterval(timer); timer = null; register(tabs); }
            else if (tries > 40) { clearInterval(timer); timer = null; }
          }, 250);
        }
        return cleanup;
      }, "dsh-bots: right tab type");
      // All additions sit in DSH-owned extension points. No DOM replacement.
      ctx.effect(() => {
        const attach = (name, options, component) =>
          ctx.slots.inject(name, () => ctx.slots.register({name,...options},component));
        const disposers = [
          attach("sidebar.panellist",{id:"dsh-bots-directory",order:52,label:()=>"Bots"},()=>h(BotGlyph,{icon:"robot",size:16})),
          attach("main",{key:"dsh-bots-directory"},()=>h(Panel,{mode:"bots"})),
          attach("sidebar.panellist.trailing",{id:"dsh-bots",order:51},WaitingBadge),
          attach("conversation.hero.options",{id:"dsh-bots",order:55,inject:sessionProps},p=>h(WorkspaceBotPicker,{key:p.workSessionId,...p})),
          attach("conversation.input.left",{id:"dsh-bots",order:55,inject:sessionProps},createFromSession),
          attach("conversation.session.header.utilities",{id:"dsh-bots",order:55,inject:sessionProps},sessionTools),
        ];
        return ()=>disposers.forEach(fn=>{if(typeof fn==="function")fn();});
      },"dsh-bots: navigation");
      ctx.inject(["remote","remote.workspaceFiles"],scope=>scope.effect(()=>{
        workspaceFiles=scope.remote.workspaceFiles;
        return ()=>{workspaceFiles=null;};
      },"dsh-bots: task screenshots"));
      ctx.inject(["contextMenus","layout"], scope=>scope.effect(()=>scope.contextMenus.register({
        id:"dsh-bots.workspace",target:"workspace",order:175,
        resolve:workspaceActions,
      }),"dsh-bots: workspace actions"));
      ctx.inject(["inputTriggers"], scope=>scope.effect(()=>{
        return scope.inputTriggers.registerSource(createBotMentionSource());
      },"dsh-bots: @bot trigger"));
      ctx.inject(["uiConversation"], scope=>scope.effect(()=>{
        const offRule = scope.uiConversation.userText.register(botReferenceRule);
        const offNode = ctx.slots.inject("conversation.user.text.node", () => ctx.slots.register({
          name: "conversation.user.text.node",
          key: "dsh-bot",
          priority: 100,
          inject: sessionProps,
        }, BotReferenceNode));
        return () => {
          if (typeof offNode === "function") offNode();
          if (typeof offRule === "function") offRule();
        };
      },"dsh-bots: @bot user text"));
      ctx.effect(()=>{
        const timer=setInterval(()=>{if(!document.hidden) refreshDirectory().catch(()=>{});},15000);
        return ()=>clearInterval(timer);
      },"dsh-bots: pending task count");
      api("/state").then(publishDirectory).catch(function () { /* host may be starting */ });
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    exports.__NewTaskDialog = NewTaskDialog;
    exports.__chatFlow = chatFlow;
    exports.__markdown = {imagePath,webUrl,renderTokens};
    exports.__executionChildren = executionChildren;
    exports.__WorkspaceBotPicker = WorkspaceBotPicker;
    exports.__publishDirectory = publishDirectory;
    exports.__botMention = {
      createBotMentionSource,
      botReferenceRule,
      BotReferenceNode,
      formatBotWire,
      parseBotRefId,
      filterMentionBots,
      botMentionMode,
    };
    return module.exports;
  },
});
