window.__ModuleLoader__.load({
  id: "@dsh-external/dsh-bots",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var react = require("react");
    var { createPortal } = require("react-dom");
    let dshUI;
    try { dshUI=require("@deepseek-ai/dsh-client-ui-primitives/client"); } catch { /* Older DSH hosts. */ }
    var Fragment = react.Fragment;
    // 必须用 createElement：jsx(type, props, key) 会丢掉第三个及之后的孩子。
    var h = react.createElement;

    var API = "/dsh-bots/api";
    var pluginCtx = null;
    var botsById = {};
    var bindingsBySession = {};
    var bindingListeners = [];
    var sseListeners = new Set();
    var sseConnected = false;
    var directoryLoaded = false;

    function getLocalMember() {
      try {
        var raw = typeof localStorage !== "undefined" ? localStorage.getItem("dsh-bots.member") : null;
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        if (parsed && (parsed.id || parsed.name)) {
          return { id: String(parsed.id || parsed.name).trim(), name: String(parsed.name || parsed.id).trim() };
        }
      } catch (e) { /* ignore */ }
      return null;
    }

    function setLocalMember(member) {
      try {
        if (typeof localStorage === "undefined") return;
        if (!member || !member.name) localStorage.removeItem("dsh-bots.member");
        else localStorage.setItem("dsh-bots.member", JSON.stringify({ id: member.id || member.name, name: member.name }));
      } catch (e) { /* ignore */ }
    }

    // Local room identities belong to a browser profile. Keep pre-existing
    // member cards and gateway identities, even when display names collide.
    let guest;
    function roomIdentity(me) {
      if (me && me.source!=="default") return me;
      const card=getLocalMember();
      if (card) return card;
      if (!guest) {
        try {guest=JSON.parse(localStorage.getItem("dsh-bots.room-member"));} catch {}
        if (!guest?.id || !guest.name) {
          const id=globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
          guest={id:"member-"+id,name:"成员 "+id.slice(-4)};
          try {localStorage.setItem("dsh-bots.room-member",JSON.stringify(guest));} catch {}
        }
      }
      return guest;
    }

    function subscribeSse(fn) {
      sseListeners.add(fn);
      return function () { sseListeners.delete(fn); };
    }

    function dispatchSse(event, data) {
      sseListeners.forEach(function (fn) {
        try { fn(event, data); } catch (e) { /* ignore */ }
      });
    }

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

    const priorityRank = task => ({urgent:3, high:2, normal:1, low:0})[task.priority] ?? 1;
    const byPriority = (a,b) => priorityRank(b) - priorityRank(a);
    var PRIORITY_LABEL = { low: "低", normal: "普通", high: "高", urgent: "紧急" };

    function api(path, options) {
      var opts = options || {};
      var headers = { accept: "application/json" };
      var localMember = path.startsWith('/rooms') ? roomIdentity(directory.me) : getLocalMember();
      if (localMember && localMember.name && localMember.source!=="gateway") {
        headers["x-dsh-bots-member-id"] = encodeURIComponent(localMember.id || localMember.name);
        headers["x-dsh-bots-member-name"] = encodeURIComponent(localMember.name);
      }
      // GET 不带 body 时不要发 content-type：本地网关会把它当成写请求处理。
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      return fetch(path.startsWith("/skills?") ? "/dsh-bots" + path : API + path, {
        method: opts.method || "GET",
        headers: headers, signal:opts.signal,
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
        ".dxb-memory-page{display:flex;flex-direction:column;gap:14px;min-height:100%;padding:18px 22px;background:var(--dsw-alias-bg-subtle,#f7f8fa)}",
        ".dxb-page-head{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:4px 0 12px;border-bottom:1px solid var(--dsw-alias-border-subtle,#e5e7eb)}",
        ".dxb-page-head h2{margin:3px 0;font-size:20px}.dxb-page-head small,.dxb-kicker{color:var(--dsw-alias-text-secondary,#687386);font-size:12px}",
        ".dxb-editor-page{min-height:100%;padding:18px 22px;background:var(--dsw-alias-bg-subtle,#f7f8fa)}",
        ".dxb-editor-page .dxb-dialog{width:100%;max-width:900px;margin:0 auto;max-height:none;box-shadow:0 2px 10px rgba(15,23,42,.08);border:1px solid var(--dsw-alias-border-subtle,#e5e7eb)}",
        ".dxb-memory-layout{display:grid;grid-template-columns:220px minmax(0,1fr);gap:16px;min-height:0;flex:1}",
        ".dxb-memory-nav{display:flex;flex-direction:column;gap:6px;padding:10px;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:10px;align-self:start}",
        ".dxb-memory-nav button{text-align:left;border:0;background:transparent;border-radius:7px;padding:9px 10px;color:inherit;cursor:pointer}",
        ".dxb-memory-nav button.on{background:var(--dsw-alias-bg-brand-subtle,#eef2ff);color:var(--dsw-alias-text-brand,#3730a3)}",
        ".dxb-memory-nav small{display:block;color:var(--dsw-alias-text-secondary,#687386);margin-top:3px}",
        ".dxb-memory-main{min-width:0;padding:14px;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:10px}",
        "@media(max-width:760px){.dxb-memory-layout{grid-template-columns:1fr}.dxb-memory-nav{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}}",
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
        ".dxb-adapt{display:grid;gap:10px;min-width:0}.dxb-adapt-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr));gap:8px 12px}.dxb-adapt-grid>*{min-width:0}.dxb-adapt-grid input{width:100%;box-sizing:border-box}.dxb-adapt small{font-size:11px;opacity:.75}.dxb-adapt-group{display:grid;gap:8px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-subtle,#e8eaed)}.dxb-adapt .dxb-note{font-size:12px;color:var(--dsw-alias-text-secondary,#5b6270)}",
        ".dxb-live{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#16a34a}",
        ".dxb-transcript::-webkit-scrollbar{width:8px}",
        ".dxb-transcript::-webkit-scrollbar-thumb{background:rgba(120,120,130,.25);border-radius:4px}",
        `.dxb{--wb-border:var(--dsw-alias-border-subtle,#e4e7eb);--wb-soft:var(--dsw-alias-bg-subtle,#f5f6f8);--wb-dim:var(--dsw-alias-text-secondary,#657182);--wb-blue:var(--dsw-alias-text-accent,#3065c6);container-type:inline-size;min-width:0;width:100%;line-height:1.55}
.dxb-inline,.dxb-counter{display:inline-flex;align-items:center;gap:4px;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#526178);background:var(--dsw-alias-bg-subtle,#f4f6f8);border:1px solid var(--dsw-alias-border-subtle,#e2e6ed);border-radius:7px;padding:3px 8px;white-space:nowrap}
.dxb-inline{cursor:pointer}.dxb-inline:hover{color:var(--dsw-alias-text-primary,#182436)}.dxb-counter{color:var(--dsw-alias-text-accent,#2c60bf);font-size:11px;padding:1px 5px;border:0}
.dxb-turn-tasks{display:grid;gap:8px;width:100%;max-width:660px;margin:8px 0 4px;line-height:1.5;min-width:0}
.dxb-turn-group{gap:0;border:1px solid var(--dsw-alias-border-subtle,#dfe4eb);border-radius:12px;box-sizing:border-box}
.dxb-turn-group .dxb-turn-task{border:0;border-radius:0;background:transparent;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-subtle,#dfe4eb)}
.dxb-turn-group .dxb-turn-more{margin:0 14px 8px}
.dxb-batch-caption{font-size:12px;color:var(--dsw-alias-text-secondary,#657182);padding:9px 14px;display:flex;gap:4px 12px;flex-wrap:wrap;justify-content:space-between;align-items:center}
.dxb-batch-caption strong{font-weight:550;color:var(--dsw-alias-text-primary,#182436)}
.dxb-related{margin:10px 0;font-size:13px;min-width:0}
.dxb-related summary{color:var(--dsw-alias-text-secondary,#657182);cursor:pointer;padding:5px 0;font-size:12px}
.dxb-related button{display:flex;align-items:center;gap:10px;border:0;font:inherit;background:transparent;width:100%;text-align:left;padding:6px 8px;border-radius:7px;cursor:pointer;color:inherit}
.dxb-related button:hover{background:var(--dsw-alias-bg-subtle,#f4f6f8)}
.dxb-related button span:first-child{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dxb-related .dxb-turn-state{font-size:12px;white-space:nowrap}
.dxb-turn-tasks button:focus-visible,.dxb-related :focus-visible{outline:2px solid var(--dsw-alias-text-accent,#3266c6);outline-offset:2px}
.dxb-turn-more{justify-self:start;padding:3px 0;background:transparent;border:0;font-size:13px;color:var(--dsw-alias-text-accent,#3065c6);cursor:pointer}
.dxb-turn-task{display:flex;flex-wrap:wrap;align-items:center;gap:10px 18px;border:1px solid var(--dsw-alias-border-subtle,#dfe4eb);border-radius:12px;padding:12px 14px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-text-primary,#182436);box-sizing:border-box;min-width:0}
.dxb-turn-copy{flex:1 1 210px;min-width:0;display:grid;gap:4px;overflow-wrap:anywhere}
.dxb-turn-copy strong{font-size:14px;font-weight:550;line-height:1.45}
.dxb-turn-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px 11px;font-size:12px;color:var(--dsw-alias-text-secondary,#657182)}
.dxb-turn-state{display:inline-flex;align-items:center;gap:5px}
.dxb-turn-state:before{content:"";width:7px;height:7px;background:currentColor;border-radius:50%}
.dxb-turn-state.in_progress{color:var(--dsw-alias-text-accent,#3266c6)}
.dxb-turn-state.in_review,.dxb-turn-state.waiting,.dxb-turn-state.blocked{color:var(--dsw-alias-text-warning,#a2660b)}
.dxb-turn-state.done{color:var(--dsw-alias-text-success,#16825b)}
.dxb-turn-actions{display:flex;gap:7px;align-items:center;flex-wrap:wrap}
.dxb-turn-actions .dxb-inline{padding:5px 10px;background:transparent;color:inherit}
.dxb-turn-actions .dxb-inline:last-child:not(:only-child){color:var(--dsw-alias-text-accent,#3065c6);background:color-mix(in srgb,currentColor 7%,transparent);border-color:transparent}
.dxb-turn-actions .dxb-inline:hover{background:color-mix(in srgb,currentColor 12%,transparent)}
.dxb-turn-actions [role=alert]{font-size:12px;color:var(--dsw-alias-text-danger,#bf3939)}
.dxb-turn-summary{font-size:12px;white-space:pre-wrap;max-height:9em;overflow:auto}
.dxb-turn-feedback{display:grid;gap:6px;flex-basis:100%;min-width:0}
.dxb-turn-feedback textarea{width:100%;min-height:60px;box-sizing:border-box;resize:vertical;font:inherit;color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-subtle,#dfe4eb);border-radius:8px;padding:8px}
.dxb-speech{display:grid;gap:5px;margin-top:6px;min-width:0}
.dxb-speech label{display:inline-flex;align-items:center;gap:5px;max-width:100%}
.dxb-speech select,.dxb-speech input[type=text]{min-width:0;max-width:min(245px,55vw);font:inherit;color:inherit;background:var(--dsw-alias-background-primary,Canvas);border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:6px;padding:3px}
.dxb-speech input[type=range]{width:80px}
.dxb-composer-slot{box-sizing:border-box;width:100%;min-width:0;padding-inline:var(--dsh-composer-side-clearance,16px)}
.dxb-composer-slot>section{box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width,100%);min-width:0;margin-inline:auto}
.dxb-voice{margin-block:0 7px;padding:8px 10px;background:color-mix(in srgb,currentColor 4%,transparent);border-radius:10px;font-size:12px;line-height:1.6}
.dxb-voice-caption{color:var(--dsw-alias-text-secondary,inherit);overflow-wrap:anywhere;max-height:4.8em;overflow:auto}
.dxb-call-start{display:inline-flex;align-items:center;gap:2px}
.dxb-call-start svg,.dxb-voice svg{display:block;flex:none}
.dxb-voice .dxb-inline{background:transparent}
.dxb-voice .dxb-hangup{color:white;background:#bc353c;border-color:transparent;border-radius:16px;padding:4px 11px}
.dxb-voice .dxb-hangup:hover{background:#a82932;color:white}
.dxb-voice .dxb-hangup svg{transform:rotate(135deg)}
.dxb-call-clock{font-variant-numeric:tabular-nums;color:var(--dsw-alias-text-secondary,inherit)}
.dxb-call-live{display:inline-flex;align-items:center;gap:6px}
.dxb-call-live:before{content:"";width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-text-success,#16825b)}
.dxb-call-live[data-muted=true]:before{background:currentColor}
.dxb-voice label{display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.dxb-voice input{margin:0}
.dxb-voice textarea{font:inherit;background:transparent;color:inherit;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:6px;flex:1;min-width:120px;padding:4px 7px;resize:vertical}
.dxb-voice [role=alert]{color:var(--dsw-alias-text-warning,#a2660b)}
.dxb-rt-dock{max-height:min(32vh,260px);overflow:auto;overscroll-behavior:contain;font-size:12px;line-height:1.5;margin:0 0 6px;min-width:0}
.dxb-run-panel{container:dxb-run / inline-size;margin-block:0 6px}
.dxb-activity{box-sizing:border-box;min-width:0;color:var(--dim);font:400 12px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
.dxb-activity>.dxb-rt-dock{margin:0;padding:0 5px;max-height:min(39vh,360px);scrollbar-width:thin}
.dxb-activity{--trace-ink:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary,#20252b));--dim:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary,#59626e));--trace-muted:var(--dsw-alias-label-caption,#818895);--trace-line:var(--dsw-alias-border-l1,color-mix(in srgb,currentColor 14%,transparent));--trace-hover:color-mix(in srgb,currentColor 6%,transparent);font-family:inherit}
.dxb-trace{min-width:0;margin:5px 0 2px;line-height:1.5;font-size:var(--dsh-content-font-size-secondary,13px)}
.dxb-trace button{display:inline-flex;align-items:center;gap:5px;min-width:0;border:0;margin:0;background:none;color:inherit;cursor:pointer;font:inherit;border-radius:6px;padding:0}
.dxb-trace button:hover{background:var(--trace-hover);color:var(--trace-ink)}
.dxb-trace button:focus-visible{outline:2px solid var(--dsw-alias-text-accent,#3478d4);outline-offset:-2px}
.dxb-trace svg{flex:none;display:block}
.dxb-trace .dxb-tool-row,.dxb-activity-log{display:flex;align-items:center;max-width:100%;min-height:calc(29px + var(--dsh-content-font-delta,0px));padding:3px 6px;gap:7px;text-align:left;box-sizing:border-box;overflow-wrap:anywhere}
.dxb-trace .dxb-tool-row{width:fit-content}
.dxb-trace .dxb-tool-row small,.dxb-activity-log small,.dxb-trace-detail>small{font-size:11px;white-space:nowrap;color:var(--trace-muted)}
.dxb-trace .dxb-tool-row[data-status=error],.dxb-trace [role=alert]{color:var(--dsw-alias-state-error-primary,#bf4841)}
.dxb-trace [data-status=running],.dxb-trace [data-status=background]{color:var(--dsw-alias-text-accent,#326bc3)}
.dxb-trace .dxb-trace-running{animation:dxb-run-spin 1s linear infinite}
@keyframes dxb-run-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.dxb-trace .dxb-trace-running{animation:none}}
.dxb-tool-row[aria-expanded=true] .dxb-trace-chevron{transform:rotate(90deg)}
.dxb-trace-detail{margin:3px 5px 8px 26px;border:.5px solid var(--trace-line);border-radius:var(--dsw-radius-lg,10px);overflow:hidden;background:var(--dsw-alias-markdown-code-block,var(--trace-hover))}
.dxb-trace-block{padding:7px 12px 9px;min-width:0;overflow-wrap:anywhere}
.dxb-trace-block+.dxb-trace-block{border-top:.5px solid var(--dsw-alias-border-l2,var(--trace-line))}
.dxb-trace-caption{display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--dim);min-height:22px}
.dxb-trace-caption button{padding:2px 5px;font-size:11px;color:var(--trace-muted)}
.dxb-trace-block pre{background:none;border:none;margin:4px 0 0;padding:0;color:var(--trace-ink);white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.6 var(--dsw-font-family-mono,Consolas,monospace);max-height:200px;overflow:auto;user-select:text;scrollbar-width:thin}
.dxb-trace-block .dxb-trace-hint{font-size:12px;color:var(--trace-muted);margin-top:3px}
.dxb-trace-detail>small{display:block;padding:6px 12px 0;white-space:normal;overflow-wrap:anywhere}
@container dxb-run (max-width:430px){.dxb-trace-detail{margin-left:4px}.dxb-trace .dxb-tool-row{gap:5px}}
.dxb-activity>.dxb-rt-dock:not(:empty){margin-top:4px}
.dxb-activity>.dxb-rt-dock[hidden]{display:none}
.dxb-run-bar,.dxb-run-info,.dxb-run-actions{display:flex;align-items:center;min-width:0;gap:5px;flex-wrap:wrap}
.dxb-run-bar{padding:3px 5px;gap:4px 8px;border-radius:10px;background:color-mix(in srgb,var(--dim) 6%,transparent)}
.dxb-run-info{flex:1 1 140px;gap:3px 6px}
.dxb-run-actions{margin-left:auto;gap:2px}
.dxb-run-bar .dxb-inline,.dxb-activity .dxb-history{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:27px;padding:3px 6px;border:0;border-radius:7px;font:500 12px/1.5 system-ui,sans-serif;white-space:nowrap;background:transparent;color:var(--dim);gap:5px}
.dxb-run-bar .dxb-inline:hover,.dxb-activity .dxb-history:hover{background:color-mix(in srgb,currentColor 9%,transparent);color:var(--dsw-alias-text-primary,#334155)}
.dxb-run-bar button[aria-label="实时通话"]{color:var(--dsw-alias-text-accent,#3365b1)}
.dxb-run-bar .dxb-inline.dxb-loop-stop{color:var(--dsw-alias-text-danger,#cf4949);background:color-mix(in srgb,currentColor 8%,transparent)}
.dxb-run-bar .dxb-inline.dxb-loop-stop:hover{background:color-mix(in srgb,currentColor 16%,transparent)}
.dxb-loop-stop:disabled{opacity:.65;cursor:wait}
.dxb-run-actions [role=alert]{max-width:16em;color:var(--dsw-alias-text-danger,#cf4949);font-size:11px}
.dxb-run-bar .dxb-review-toggle{background:color-mix(in srgb,currentColor 9%,transparent);font-weight:500}
.dxb-run-info [role=status]{display:inline-flex;align-items:center;gap:6px;font:400 12px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
.dxb-run-info [role=status]:before{content:"";width:6px;height:6px;border-radius:50%;flex:none;background:#94a3b8}
.dxb-activity[data-busy=true] [role=status]:before{background:#15966d;box-shadow:0 0 0 3px #11956818}
.dxb-run-info small{font-size:11px}
.dxb-activity-log{font-size:var(--dsh-content-font-size-secondary,13px)}
.dxb-run-actions svg{display:block;flex:none}
.dxb-activity .dxb-history{min-height:22px;padding:1px 3px;font-size:11px}
@container dxb-run (max-width:570px){.dxb-run-actions .dxb-action-label{display:none}.dxb-run-actions .dxb-inline{width:29px;padding:3px}}
@container dxb-run (max-width:350px){.dxb-run-actions .dxb-inline{width:26px}.dxb-run-info{flex-basis:115px}.dxb-run-bar{column-gap:3px}.dxb-run-info>.dxb-inline{padding-inline:3px}}
.dxb-trace .dxb-narration{padding:7px 6px 9px;color:var(--trace-ink)}
.dxb-narration>header{display:flex;align-items:center;gap:7px;margin-bottom:4px;font-size:12px;font-weight:500}
.dxb-narration .dxb-trace-bot{color:var(--dsw-alias-text-accent,#326bc3);background:color-mix(in srgb,currentColor 10%,transparent);border-radius:6px;padding:4px;box-sizing:content-box}
.dxb-narration time{font-weight:400;color:var(--trace-muted)}
.dxb-narration .dxb-note-text{font-size:var(--dsh-content-font-size,14px);line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.dxb-narration .dxb-trace-block{padding:0}
.dxb-scene{margin:5px 0 2px;padding:8px 11px;border-radius:8px;background:var(--dsw-alias-bg-subtle,#f6f8fb);font-size:12px;line-height:1.6;overflow-wrap:anywhere}
.dxb-scene>div{display:flex;align-items:baseline;gap:10px}
.dxb-scene>div+div{margin-top:4px}
.dxb-scene small{flex:0 0 62px;color:var(--dsw-alias-text-secondary,#526178);font-size:11px;font-variant-numeric:tabular-nums}
.dxb-scene span{min-width:0;white-space:pre-wrap}
.dxb-rt-row{padding:5px 8px;border-top:1px solid var(--dsw-alias-border-subtle,#e2e6ed)}
.dxb-rt-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dxb-rt-line>span{flex:1;min-width:64px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-text-secondary,#526178)}
.dxb-rt-line button:first-child{display:block;max-width:45%;overflow:hidden;text-overflow:ellipsis}
.dxb-rt-approval{border-left:3px solid var(--dsw-alias-warning,#b45309);margin-top:5px;padding:2px 8px;overflow-wrap:anywhere}
.dxb-rt-approval pre{white-space:pre-wrap;overflow:auto;max-height:100px;font-size:12px;margin:4px 0}
.dxb-rt-approval .dxb-rt-line{justify-content:flex-end}
.dxb-rt-approval button:last-child{color:var(--dsw-alias-text-accent,#2c60bf)}
.dxb-inline.reused{color:var(--dsw-alias-warning,#b45309);background:color-mix(in srgb,var(--dsw-alias-warning,#f59e0b) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-warning,#f59e0b) 28%,transparent)}
.dxb-mention-chip{display:inline-flex;align-items:baseline;gap:3px;max-width:240px;padding:0 5px;border-radius:var(--dsw-radius-sm,5px);color:var(--dsw-alias-state-business-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 9%,transparent);font:inherit;line-height:inherit;vertical-align:baseline;border:0;text-decoration:none}
button.dxb-mention-chip{cursor:pointer}
button.dxb-mention-chip:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 16%,transparent)}
.dxb-mention-chip .dxb-glyph{flex:none;align-self:center}
.dxb-mention-chip-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dxb-room-seat,.dxb-room-surface{height:100%;min-height:0;min-width:0;width:100%;flex:1;display:flex;flex-direction:column;overflow:hidden}
.dxb-room-tools,.dxb-room-file{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap}
.dxb-room-tools .dxb-inline,.dxb-room-file .dxb-inline{background:transparent;padding:4px 6px;font:inherit;color:var(--wb-dim);border-radius:6px}
.dxb-room-tools .dxb-inline:hover,.dxb-room-file .dxb-inline:hover{background:var(--wb-soft);color:var(--wb-blue)}
.dxb-room-file{max-width:100%;gap:0;border-radius:6px;background:var(--wb-soft);vertical-align:middle}
.dxb-room-file .dxb-inline:first-child{color:var(--wb-blue);overflow-wrap:anywhere;text-align:left}
.dxb-room-file small{padding:0 6px}
.dxb-rooms-layout{position:relative;display:flex;flex-direction:column;min-height:0;min-width:0;flex:1;background:var(--dsw-alias-bg-base,#fff)}
.dxb-rooms-layout>.dxb-blank{margin:auto}
.dxb-rooms-layout>.dxb-room-main{flex:1}
.dxb-room-shade{position:absolute;inset:0;z-index:14;background:transparent;border:0}
.dxb-rooms-layout>.dxb-items.dxb-room-list{display:block;position:absolute;left:14px;top:46px;z-index:15;max-height:calc(100% - 58px);width:min(340px,calc(100% - 28px));padding:10px;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--wb-border);box-shadow:0 8px 36px #0002;border-radius:16px}
.dxb-room-list .dxb-item{border:0;margin:0}
.dxb-room-title{display:flex;align-items:center;min-width:0;gap:6px;cursor:pointer;background:none;border:0;font-size:14px;color:inherit;padding:6px;border-radius:8px}
.dxb-room-title strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dxb-room-title:hover{background:var(--wb-soft)}
.dxb-room-members .dxb-between{padding:8px 0}
.dxb-room-members .dxb-room-bots{padding:8px 0;background:none;border:0}
.dxb-room-members details{margin:8px 0;cursor:pointer}
.dxb-room-person{min-height:36px;border-bottom:1px solid var(--wb-border)}
.dxb-room-ping{color:var(--wb-blue)}
.dxb-room-send{width:32px;height:32px;border-radius:50%;font:22px/1 system-ui;background:var(--wb-blue);color:white;border:0;flex:none;cursor:pointer}
.dxb-room-send:disabled{opacity:.4;cursor:default}
.dxb-room-inspect{position:absolute;inset:0 0 0 auto;width:min(430px,100%);z-index:10;display:flex;flex-direction:column;background:var(--dsw-alias-bg-elevated,#fff);border-left:1px solid var(--wb-border);box-shadow:-6px 0 28px #0001}
.dxb-room-inspect.dxb-room-tasks{width:min(480px,100%);box-sizing:border-box}
.dxb-room-tasks>section{overscroll-behavior:contain}
.dxb-room-inspect>header,.dxb-room-inspect>footer{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:14px 16px;border-bottom:1px solid var(--wb-border)}
.dxb-room-inspect>footer{border-top:1px solid var(--wb-border);border-bottom:none}
.dxb-room-inspect>section{overflow:auto;min-height:0;flex:1;padding:8px 14px}
.dxb-room-inspect article{padding:12px 8px;border-bottom:1px solid var(--wb-border);overflow-wrap:anywhere}
.dxb-room-inspect article.selected{border-radius:8px;background:color-mix(in srgb,var(--wb-blue) 8%,transparent);box-shadow:inset 3px 0 var(--wb-blue)}
.dxb-room-inspect .dxb-muted{font-size:12px;line-height:1.6}
.dxb-room-main{position:relative;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--dsw-alias-bg-base,#fff)}
.dxb-room-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--wb-border);background:var(--dsw-alias-bg-elevated,#fff)}
.dxb-room-head h3{margin:0;font-size:14px;font-weight:600}
.dxb-room-bots{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:7px 16px;border-bottom:1px solid var(--wb-border);background:var(--wb-soft);font-size:12px}
.dxb-room-bot-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid var(--wb-border);background:var(--dsw-alias-bg-elevated,#fff);font-size:11.5px;cursor:pointer}
.dxb-room-bot-pill.running{border-color:color-mix(in srgb,var(--wb-blue) 45%,transparent);background:color-mix(in srgb,var(--wb-blue) 8%,var(--dsw-alias-bg-elevated,#fff))}
@keyframes dxb-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.82)}}
.dxb-pulse-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--wb-blue);animation:dxb-pulse 1.2s ease-in-out infinite;flex:none}
.dxb-room-working{display:flex;align-items:flex-start;gap:10px;min-width:0}
.dxb-room-working-bubble{border:1px dashed color-mix(in srgb,var(--wb-blue) 42%,var(--wb-border));background:color-mix(in srgb,var(--wb-blue) 5%,var(--dsw-alias-bg-elevated,#fff));border-radius:10px;padding:9px 12px;display:flex;flex-direction:column;gap:6px;font-size:12.5px;max-width:min(88%,620px)}
.dxb-room-working-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.dxb-room-working-preview{font-size:12px;color:var(--wb-dim);border-left:2px solid var(--wb-border);padding-left:8px;white-space:pre-wrap;overflow-wrap:anywhere}
.dxb-room-quote{border-left:3px solid var(--wb-blue);background:var(--wb-soft);border-radius:4px;padding:5px 9px;margin-bottom:5px;font-size:12px;color:var(--wb-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;box-sizing:border-box}
.dxb-room-composer .dxb-room-quote{flex:1;min-width:0;margin:0}
.dxb-room-feed{flex:1;min-height:0;overflow:auto;padding:16px 20px;display:flex;flex-direction:column;gap:12px}
.dxb-room-msg{display:flex;align-items:flex-start;gap:10px;min-width:0}
.dxb-room-msg.mine{flex-direction:row-reverse}
.dxb-room-msg.system{justify-content:center}
.dxb-room-card{border:1px solid color-mix(in srgb,var(--wb-blue) 26%,var(--wb-border));background:color-mix(in srgb,var(--wb-blue) 5%,var(--dsw-alias-bg-elevated,#fff));border-radius:10px;padding:9px 12px;max-width:min(92%,640px);width:100%;display:flex;flex-direction:column;gap:5px;font-size:12px}
.dxb-room-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px}
.dxb-room-more{font-size:11px;color:var(--wb-dim);padding:2px 4px}
.dxb-room-more summary{cursor:pointer}
.dxb-room-more[open] button{margin:4px 6px 0 0}
.dxb-room-actions button{font-size:11px;padding:1px 6px;border-radius:5px;border:1px solid var(--wb-border);background:var(--dsw-alias-bg-elevated,#fff);color:var(--wb-dim);cursor:pointer}
.dxb-room-actions button:hover{color:var(--dsw-alias-text-primary,#111);border-color:var(--wb-dim)}
.dxb-room-composer{position:relative;padding:10px 16px 14px;border-top:1px solid var(--wb-border);background:var(--dsw-alias-bg-elevated,#fff);display:flex;flex-direction:column;gap:8px}
.dxb-mention-menu{position:absolute;left:16px;right:16px;bottom:calc(100% + 4px);max-height:220px;overflow:auto;border:1px solid var(--wb-border);border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff);box-shadow:0 12px 32px rgba(15,23,42,.16);z-index:40;padding:4px}
.dxb-mention-opt{display:flex;align-items:center;gap:8px;width:100%;padding:6px 9px;border:0;border-radius:7px;background:transparent;text-align:left;cursor:pointer;font:inherit;font-size:12.5px}
.dxb-mention-opt:hover,.dxb-mention-opt.on{background:var(--wb-soft)}
.dxb-mention-opt small{margin-left:auto;color:var(--wb-dim);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:48%}
.dxb-wt-card{border:1px solid var(--wb-border);border-radius:10px;padding:11px 13px;background:var(--wb-soft);display:flex;flex-direction:column;gap:7px;margin:12px 0;font-size:12px}
.dxb-wt-pre{margin:0;padding:7px 9px;border-radius:7px;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--wb-border);font:11.5px/1.5 ui-monospace,Consolas,monospace;max-height:150px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.dxb-mem-item{border:1px solid var(--wb-border,var(--dsw-alias-border-subtle,#e5e7eb));border-radius:9px;padding:11px 13px;background:var(--dsw-alias-bg-elevated,#fff);display:flex;flex-direction:column;gap:7px;font-size:13px}
/* Keep the conversation at the same reading width as the DSH composer. */
.dxb-room-main>.dxb-room-head{border:0;background:transparent;flex-wrap:nowrap;padding:10px 16px;min-height:52px}
.dxb-room-head>.dxb-btn{white-space:nowrap}
.dxb-room-main>.dxb-room-feed{padding:16px max(18px,calc((100% - 740px)/2)) 20px;gap:18px}
.dxb-room-msg .dxb-thread-main{max-width:calc(100% - 38px)}
.dxb-room-msg.mine .dxb-thread-avatar{display:none}
.dxb-room-msg.mine .dxb-thread-main{align-items:flex-end;max-width:84%}
.dxb-room-msg .dxb-thread-bubble{border:0;background:transparent;padding:4px 0;min-width:0;max-width:100%;box-sizing:border-box}
.dxb-room-msg.mine .dxb-thread-bubble{border-radius:18px;background:var(--dsw-alias-bg-subtle,#f3f4f6);padding:10px 16px}
.dxb-room-msg .dxb-md{font-size:var(--dsh-conversation-font-size,15px);line-height:1.7}
.dxb-room-msg .dxb-md>.dxb-paragraph:first-child{margin-top:0}
.dxb-room-msg .dxb-md>.dxb-paragraph:last-child{margin-bottom:0}
.dxb-room-msg .dxb-room-actions button{border:0;background:none;font-size:12px}
.dxb-room-msg .dxb-thread-meta{font-size:12px}
.dxb-room-main>.dxb-room-composer{width:min(740px,calc(100% - 32px));margin:0 auto 16px;box-sizing:border-box;flex:none;border:1px solid var(--wb-border);border-radius:22px;padding:14px 12px 9px;box-shadow:0 4px 18px #0000000a}
.dxb-room-composer:focus-within{border-color:color-mix(in srgb,var(--wb-dim) 52%,transparent)}
.dxb-room-composer textarea.dxb-textarea{margin:0;border:none;outline:none;box-shadow:none;background:transparent;min-height:52px;max-height:22vh;resize:none;font-size:15px;line-height:1.55;field-sizing:content;padding:0 5px}
.dxb-room-composer>.dxb-between{flex-wrap:nowrap}
.dxb-room-tools{min-width:0;gap:2px}
@container(max-width:540px){.dxb-room-main>.dxb-room-head{padding:6px 8px;gap:2px;flex-wrap:wrap}.dxb-room-title{max-width:48%}.dxb-room-tools button{font-size:12px;padding:3px}.dxb-room-main>.dxb-room-composer{width:calc(100% - 16px);padding:10px}}
.dxb-body.dxb-space{padding:0;display:flex;flex-direction:column}.dxb-queue{display:flex;flex-direction:column;min-height:0;flex:1}
.dxb-filters,.dxb-between,.dxb-flex{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.dxb-between{justify-content:space-between}.dxb-filters{padding:12px 18px;border-bottom:1px solid var(--wb-border)}.dxb-filters .dxb-select,.dxb-filters .dxb-input{width:auto;min-width:0;max-width:200px;flex:1 1 110px}
.dxb-split{display:grid;grid-template-columns:clamp(245px,32%,360px) minmax(0,1fr);min-height:0;flex:1}.dxb-items,.dxb-details,.dxb-summary{min-width:0;overflow:auto}.dxb-items{padding:12px;border-right:1px solid var(--wb-border);background:var(--wb-soft)}
.dxb-item{display:flex;flex-direction:column;gap:5px;width:100%;text-align:left;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--wb-border);color:inherit;border-radius:10px;padding:12px 13px;margin-bottom:8px;cursor:pointer;font:inherit;overflow-wrap:anywhere}
.dxb-item:hover{border-color:var(--wb-dim)}.dxb-item.active{border-color:color-mix(in srgb,var(--wb-blue) 58%,transparent);background:color-mix(in srgb,var(--wb-blue) 7%,var(--dsw-alias-bg-elevated,#fff))}
.dxb-item>.dxb-between{width:100%;flex-wrap:nowrap;align-items:flex-start}.dxb-item strong{font-size:14px;font-weight:550;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dxb small,.dxb-summary p{color:var(--wb-dim);font-size:12px}.dxb small.dxb-status{border-radius:5px;padding:2px 7px;background:var(--wb-soft);white-space:nowrap;font-size:11px}.dxb small.blocked{color:var(--dsw-alias-text-warning,#a2660b)}.dxb small.in_review{color:var(--wb-blue)}.dxb small.in_progress{color:var(--dsw-alias-text-success,#16825b)}.dxb small.dxb-status:is(.blocked,.in_review,.in_progress){background:color-mix(in srgb,currentColor 9%,transparent)}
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
.dxb-task-modal .dxb-svc{width:min(680px,100%);font-size:13px}
.dxb-svc .dxb-dialog-body{padding:16px 22px;gap:14px}
.dxb-svc-section{display:grid;gap:10px;min-width:0;grid-template-columns:minmax(0,1fr);border-top:1px solid color-mix(in srgb,currentColor 12%,transparent);padding-top:12px}
.dxb-svc h3{margin:0;font-size:14px;font-weight:600}
.dxb-svc .dxb-field{font-size:12px;min-width:0;gap:5px}
.dxb-svc-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.dxb-svc :is(.dxb-input,.dxb-select){box-sizing:border-box;width:100%;min-width:0;min-height:32px;font-size:13px}
.dxb-svc input[readonly]{background:var(--wb-soft);color:var(--wb-dim)}
.dxb-svc small,.dxb-svc summary{color:var(--wb-dim);font-size:12px;line-height:1.55}
.dxb-svc summary{cursor:pointer;width:fit-content}
.dxb-svc details[open] summary{margin-bottom:7px}
.dxb-svc-play,.dxb-svc-results{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dxb-svc-play{padding:10px 12px;background:var(--wb-soft);border-radius:9px;justify-content:space-between}
.dxb-svc-play label{display:inline-flex;align-items:center;gap:7px;white-space:nowrap}
.dxb-svc-play input{max-width:115px;accent-color:var(--wb-blue)}
.dxb-svc-error{flex:1;min-width:145px;align-self:center;color:var(--dsw-alias-text-error,#bf4545);overflow-wrap:anywhere}
@media(max-width:540px){.dxb-svc-pair{grid-template-columns:minmax(0,1fr);gap:8px}.dxb-svc .dxb-dialog-body{padding:12px 14px}}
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
    let directory = { tasks: [], bots: [], bindings: [], workspaces: [], rounds: [], members: [], rooms: [], me: null };
    let focus = null;
    const listeners = new Set();
    function host(name) {
      try { return pluginCtx.get(name, false); } catch { return null; }
    }
    function focusPanel(next) {
      focus = next;
      const layout = host("layout");
      if (layout) layout.selectPanel(next.room || next.newRoom ? "dsh-bots-rooms" : next.bot ? "dsh-bots-directory" : "dsh-bots");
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
    // Header and composer mount in separate DSH slots. Share only the display
    // preference, keyed by conversation, never the underlying job lifecycle.
    const collapsedPanels = new Set(), panelListeners = new Set();
    function watchPanel(listener) {
      panelListeners.add(listener);
      return () => panelListeners.delete(listener);
    }
    function useRunPanel(id) {
      const key = "dsh-bots.run-panel." + id;
      const read = () => {
        try { return sessionStorage.getItem(key) !== "closed"; }
        catch { return !collapsedPanels.has(id); }
      };
      const open = react.useSyncExternalStore(watchPanel,read,read);
      function toggle() {
        const close = read();
        if (close) collapsedPanels.add(id); else collapsedPanels.delete(id);
        try {
          if (close) sessionStorage.setItem(key,"closed"); else sessionStorage.removeItem(key);
        } catch { /* Keep the in-memory setting when storage is disabled. */ }
        panelListeners.forEach(notify=>notify());
      }
      return {open,toggle};
    }
    function RunPanelButton({workSessionId}) {
      const {open,toggle}=useRunPanel(workSessionId);
      const label=(open?"收起":"展开")+"运行状态";
      return h("button",{type:"button",className:"dxb-inline",onClick:toggle,
        "aria-expanded":open,"aria-label":label,title:label+" · 输入框上方"},
        "运行状态 ",h("svg",{width:12,height:12,viewBox:"0 0 16 16",fill:"none",stroke:"currentColor",strokeWidth:1.6,"aria-hidden":true},
          h("path",{d:open?"M3 10l5-5 5 5":"M3 6l5 5 5-5"})));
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
      if (composer) return details;
      return h(Fragment,null,details,binding?.realtime && h(RunPanelButton,{workSessionId}),
        binding?.kind==="workspace" && h(WorkspaceBotPicker,{key:workSessionId,workSessionId,newChat:true}));
    }
    let voiceRemote, voiceSessions, liveVoice;
    function speechModule() {
      return import(window.location.origin + API + "/speech.mjs");
    }
    function speechKey() { return "dsh-bots.speech.v1."+(getLocalMember()?.id || "default"); }
    function savedSpeech() {
      try { return JSON.parse(localStorage.getItem(speechKey())) || {}; }
      catch { return {}; }
    }

    // Each frame contains 20 ms of mono 16 kHz samples.
    function voiceWave(frames) {
      const bytes = new Uint8Array(44 + frames.length * 640), view = new DataView(bytes.buffer);
      function tag(offset, text) {
        for (let i=0;i<text.length;i++) bytes[offset+i] = text.charCodeAt(i);
      }
      tag(0,"RIFF"); tag(8,"WAVEfmt "); tag(36,"data");
      for (const [offset,value] of [[4,bytes.length-8],[16,16],[24,16000],[28,32000],[40,bytes.length-44]])
        view.setUint32(offset,value,true);
      for (const [offset,value] of [[20,1],[22,1],[32,2],[34,16]]) view.setUint16(offset,value,true);
      let pos = 44;
      for (const frame of frames) for (const sample of frame) {
        view.setInt16(pos, Math.round(Math.max(-1,Math.min(1,sample)) * 32767), true);
        pos += 2;
      }
      let binary = "";
      for (let i=0;i<bytes.length;i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
      return btoa(binary);
    }

    // Audio boundaries only. A short silence ends a phrase; continuous
    // speech reaches ASR at least every eight seconds at 20 ms per frame.
    const pauseFrames=22, callSliceFrames=400;
    function voiceDetector(limit, begin, finish, focus=false, onReady, tuning={}) {
      let frames=[], active=false, loud=0, quiet=0, noise=0.003, peak=0;
      // Measure the upper part of the room level, not just its quiet gaps.
      // A television's syllables shouldn't keep resetting the end of a turn.
      let calibrating=focus, ambient=0, history=[], levels=[];
      function observe(rms) {
        levels.push(rms);
        if (levels.length<5) return;
        history.push(Math.sqrt(levels.reduce((sum,x)=>sum+x*x,0)/levels.length));
        levels=[];
        if (history.length>60) history.shift();
        const sorted=history.slice().sort((a,b)=>a-b);
        const upper=sorted[Math.floor(sorted.length*.9)];
        if (calibrating) {
          if (history.length<15) return;
          ambient=upper;
          calibrating=false;
          onReady?.();
        } else ambient=ambient*.94+upper*.06;
      }
      function frame(samples) {
        let power=0;
        for (const x of samples) power+=x*x;
        const rms=Math.sqrt(power/samples.length);
        if (calibrating) { tuning.meter?.(rms,0); observe(rms); return; }
        const threshold=(focus ? active ? Math.max(.009,ambient*1.25,peak*.12) : Math.max(.018,ambient*1.95) :
          Math.max(active ? .009 : .015,noise*(active ? 2 : 3)))*(tuning.sensitive ? .65 : 1);
        tuning.meter?.(rms,threshold);
        const voiced=rms>threshold;
        frames.push(samples);
        if (!active) {
          if (!voiced) {
            if (focus) observe(rms);
            else noise=Math.min(.025,noise*.96+rms*.04);
          }
          if (frames.length>12) frames.shift();
          loud=voiced ? loud+1 : 0;
          if (loud<(focus ? 5 : 4)) return;
          active=true;
          begin();
        }
        peak=Math.max(peak*.985,rms);
        quiet=voiced ? 0 : quiet+1;
        const pause=tuning.pauseFor?.(frames.length-quiet) || tuning.pause || pauseFrames;
        if (quiet<pause && frames.length<limit) return;
        const truncated=frames.length>=limit && quiet<pause;
        // Leave a small phonetic tail, not the entire pause of TV dialogue.
        const clip=!truncated ? frames.slice(0,frames.length-quiet+6) : frames;
        frame.reset();
        finish(clip,truncated,pause);
      }
      frame.warmingUp=()=>loud>0 && !active;
      frame.reset=()=>{frames=[];active=false;loud=quiet=peak=0;};
      frame.calibrating=()=>calibrating;
      frame.recalibrate=()=>{frame.reset();calibrating=true;ambient=0;history=[];levels=[];};
      return frame;
    }

    function validVoiceprint(v) {
      return Array.isArray(v) && v.length===192 && v.every(Number.isFinite) && Math.abs(Math.hypot(...v)-1)<.01;
    }
    // Rank against the entire local roster. A closer, unchecked voice vetoes
    // a weaker match to a checked person. Every window must pass independently.
    function matchSpeakers(people,vectors) {
      if (!people.length || !Array.isArray(vectors) || !vectors.length ||
          !people.every(p=>validVoiceprint(p.vector))) return {ok:false};
      const names=new Set();
      let lowest=1;
      for (const v of vectors) {
        if (!validVoiceprint(v)) return {ok:false};
        let best,score=-Infinity;
        for (const p of people) {
          const similarity=v.reduce((sum,x,i)=>sum+x*p.vector[i],0);
          if (similarity>score || (similarity===score && !p.selected)) {
            score=similarity;best=p;
          }
        }
        if (score<.62) return {ok:false,score};
        if (!best.selected) return {ok:false,score,excluded:true};
        lowest=Math.min(lowest,score);
        names.add(best.name);
      }
      return {ok:true,score:lowest,names:[...names]};
    }
    function speakerMatches(reference,vectors) {
      return matchSpeakers([{vector:reference,selected:true}],vectors).ok;
    }

    // Preview only. Never request a language download, use server recognition
    // or let a browser hypothesis reach the DSH prompt.
    function localCaptions(signal, track, display, language) {
      const Recognition=window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Recognition?.available || !("processLocally" in Recognition.prototype) ||
          (language && !/^(?:auto|zh|zh-CN)$/i.test(language))) return;
      const lang="zh-CN";
      let ready=false, active;
      Promise.resolve().then(()=>Recognition.available({langs:[lang],processLocally:true,quality:"dictation"}))
        .then(status=>{ready=status==="available";}).catch(()=>{});
      function clear() {
        const prior=active;
        active=null;
        try { prior?.abort(); } catch { /* already ended */ }
      }
      signal.addEventListener("abort",clear,{once:true});
      return {
        begin() {
          if (!ready || signal.aborted || track.readyState!=="live") return;
          try {
            const recognizer=new Recognition();
            recognizer.processLocally=true;
            if (recognizer.processLocally!==true) return;
            recognizer.lang=lang;
            recognizer.interimResults=true;
            recognizer.continuous=true;
            recognizer.onresult=event=>{
              if (active!==recognizer || signal.aborted) return;
              const text=Array.from(event.results,r=>r[0]?.transcript || "").join("").trim();
              display(text.slice(-160));
            };
            recognizer.onerror=()=>{
              if (active!==recognizer) return;
              ready=false;
              clear();
              display("");
            };
            active=recognizer;
            recognizer.start(track);
          } catch { ready=false; clear(); }
        },
        clear,
      };
    }

    // Web Audio resamples the microphone to the AudioContext sample rate.
    function voiceProcessor() {
      class Frames extends AudioWorkletProcessor {
        constructor() { super(); this.buffer=new Float32Array(320); this.offset=0; }
        process(inputs) {
          const channel=inputs[0]?.[0];
          if (channel) for (const sample of channel) {
            this.buffer[this.offset++]=sample;
            if (this.offset === 320) {
              this.port.postMessage(this.buffer, [this.buffer.buffer]);
              this.buffer=new Float32Array(320);
              this.offset=0;
            }
          }
          return true;
        }
      }
      registerProcessor("dsh-bots-voice", Frames);
    }
    async function captureVoice(signal, frame, lost, connected, focus=false) {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)
        throw Error("请在 HTTPS 或 localhost 的现代浏览器中使用语音。");
      const audio = new AudioContext({sampleRate:16000});
      let stream, node;
      const release = () => {
        stream?.getTracks().forEach(track=>track.stop());
        node?.port.close();
        node?.disconnect();
        if (audio.state !== "closed") audio.close().catch(()=>{});
      };
      signal.addEventListener("abort",release,{once:true});
      const source = new Blob(["(",voiceProcessor.toString(),")()"],{type:"text/javascript"});
      const url = URL.createObjectURL(source);
      try {
        await audio.resume();
        await audio.audioWorklet.addModule(url);
        signal.throwIfAborted();
        stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:!focus}});
        // A permission prompt can resolve after the panel was closed.
        if (signal.aborted) { release(); return; }
        const track=stream.getAudioTracks()[0];
        track.onended=lost;
        connected?.(track);
        node=new AudioWorkletNode(audio,"dsh-bots-voice");
        node.onprocessorerror=lost;
        node.port.onmessage=e=>{if (!signal.aborted) frame(e.data);};
        audio.createMediaStreamSource(stream).connect(node).connect(audio.destination);
      } finally { URL.revokeObjectURL(url); }
    }

    // A long spoken clause can go to synthesis before the model finishes
    // the sentence. Avoid opening on a condition, a quotation or markup.
    function voiceClause(text) {
      if (/^(?:如果|假如|要是|只要|除非|即使|虽然|因为|当|为了|比如|例如|一旦|既然)/u.test(text)) return;
      return text.match(/^([\p{Script=Han}A-Za-z0-9 ]{12,36}[，；])(?=\s*[\p{Script=Han}A-Za-z0-9])/u)?.[1];
    }
    function voiceReply(event) {
      const data=event?.data;
      if (event?.type!=="assistant/message" || data?.interrupted || data?.message?.stopReason==="aborted") return "";
      const text=data?.message?.content?.filter?.(block=>block.type==="text").map(block=>block.text).join(" ") || "";
      if (text.trim()==="正在转交慢模型继续处理。") return "我还在处理，你可以继续说。";
      // Speak complete sentences from the answer. Keep technical detail on screen.
      const natural=text.replace(/```[\s\S]*?(?:```|$)/g,"\n")
        .replace(/^\s*\|.*\|\s*$/gm,"").replace(/^#{1,6}\s+.*$/gm,"")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g,"$1").replace(/https?:\/\/\S+/g,"")
        .replace(/^[ \t]*(?:[-*+]|\d+[.)、])\s+/gm,"").replace(/[*#`_]/g,"")
        .replace(/[ \t]+/g," ").trim();
      if (!natural) return text.trim() ? "详细内容放在聊天里了。" : "";
      const pieces=(natural.match(/[^。！？!?\n]+[。！？!?]*/g) || []).map(part=>part.trim()).filter(Boolean);
      const question=pieces.length>2 && /[？?]$/.test(pieces.at(-1)) ? pieces.at(-1) : "";
      const selected=question ? [pieces[0],question] : pieces.slice(0,2);
      let spoken="", used=0;
      for (const part of selected) {
        if (spoken.length+part.length>90) break;
        spoken+=(spoken && !/[。！？!?]$/.test(spoken) ? "。" : "")+part;
        used++;
      }
      if (question && used<2 && question.length<=90) return "详情在聊天里。"+question;
      if (!spoken) {
        const opening=voiceClause(natural);
        return opening ? opening+"后面的细节放在聊天里了。" : "回复比较长，完整内容请看聊天窗口。";
      }
      if (!question && used<pieces.length)
        spoken+=(/[。！？!?]$/.test(spoken) ? "" : "。")+"详情在聊天里。";
      return spoken;
    }

    // A genuine interruption can be any phrase. Filter playback before
    // interpreting even the local commands ("stop", "hang up", etc.).
    function voiceOverlap(played, text) {
      if (!played) return "clear";
      if (typeof played!=="string") return "uncertain";
      const compact=value=>value.toLowerCase().replace(/[\p{P}\p{Z}\s]/gu,"");
      const a=compact(played), b=compact(text);
      if (!b || (b.length>=2 && a.includes(b)) || a===b) return "echo";
      // Short follow-ups often quote the assistant's subject.
      if (/^(?:只说(?:重点|结论|结果|最紧急的|第一[个项])|简短一点|说慢一点|再说一遍|继续说|还有多久|进度怎么样|为什么|然后呢|第[一二三四五六七八九十两\d]+[个项条点种]呢)$/.test(b)) return "clear";
      if (b.length>=5) {
        let shared=0;
        for (let i=1;i<b.length;i++) if (a.includes(b.slice(i-1,i+1))) shared++;
        if (shared/(b.length-1)>=.7 || (a.length>=6 && b.includes(a))) return "uncertain";
      }
      return "clear";
    }
    // Observe only this retained DSH session. A live first sentence is allowed
    // only after a voice submission, never from a notice, tool or thought.
    function observeVoiceReplies(feed, speak, stream, trace=()=>{}, current=()=>true, settled=()=>{}, control=()=>{}) {
      let last=feed.getSnapshot().entries.at(-1)?.event.seq ?? -1;
      let voice=false, partial="", waiting=false, rpcId, enteredAt;
      return feed.subscribe(()=>{
        const {change,entries}=feed.getSnapshot();
        if (change.kind==="replace") {
          last=Math.max(last,entries.at(-1)?.event.seq ?? -1);
          voice=waiting=false; rpcId=undefined;
        }
        const fresh=change.kind==="append" ? change.entries : change.kind==="settle-assistant" ? [change.entry] : [];
        for (const entry of fresh) {
          const event=entry?.event;
          if (!event) continue;
          const {data,type}=event;
          if (type==="turn/end" && waiting) {
            if (data?.reason?.kind==="completed" && data.dshBotsPlayback && current(rpcId))
              control(data.dshBotsPlayback,rpcId);
            trace("DSH",data?.reason?.kind==="aborted" ? "本轮已中断" :
              data?.reason?.kind==="error" ? "本轮处理失败" : "本轮静默，继续听");
            if (current(rpcId)) settled();
            waiting=false;
          }
          if (type==="user/message" || type==="turn/start") {
            voice=type==="user/message" && data?.source?.kind==="user" && data.source.rpcId?.startsWith?.("dxbv1:");
            rpcId=voice ? data.source.rpcId : undefined;
            waiting=!!voice;
            if (voice) {enteredAt=Date.now();trace("DSH","语音消息已进入对话");}
            partial="";
          }
          if (type==="assistant/live-chunk" && voice && current(rpcId) && stream && data?.chunk?.type==="text-delta") {
            if (!partial) trace("回复","进入对话到首段文字 · "+(Date.now()-enteredAt)+" ms");
            partial+=data.chunk.text;
            const visible=partial.trimStart();
            const first=visible.match(/^([^。！？!?\n]{1,80}[。！？!?])/u)?.[1] || voiceClause(visible);
            if (first || partial.length>90 || /[\n`#|*\[\]<>]|https?:\/\//i.test(partial)) {
              voice=false;
              if (first && !/[`#|*\[\]<>]|https?:\/\//i.test(first) && Number.isInteger(data.turn))
                stream(first,data.turn);
            }
          }
          if (type!=="assistant/message" || event.seq<=last) continue;
          voice=false;waiting=false;
          last=event.seq;
          if (rpcId && !data?.dshBotsVoice && !current(rpcId)) {
            trace("接话","已收到后续语音，跳过旧轮朗读");
            continue;
          }
          const text=voiceReply(event);
          trace("回复",data?.interrupted ? "已中断" : "定稿 "+text.length+" 字");
          if (text || (stream && data?.interrupted)) speak(text,event,rpcId);
        }
      });
    }

    // Playback events stay local. Only the next voice prompt carries a reference
    // to the turn, playback state and offset. No transcript is put in the ID.
    function voicePlayer({tts, valid, hearing, update, enabled, trace=()=>{}, canControl=()=>true}) {
      let active, anchor, lead, quietUntil=0, timer, lastEnd=0, lastSpeech="", latest, submittedAt;
      const queue=[];
      const rank={reply:0,decision:1,analysis:2,delivery:3};
      function discard(index) {
        queue.splice(index,1)[0]?.prepared?.controller.abort();
      }
      function prepareNext() {
        if (!tts.prepare || !active?.lead || active.paused || !enabled() || !valid()) return;
        const next=queue.find(item=>item.continuation && item.turn===active.turn);
        if (!next || next.prepared) return;
        next.prepared=tts.prepare(next.text);
        trace("朗读","并行合成已定稿的后文 · "+next.text.length+" 字");
      }
      function kick() {
        clearTimeout(timer);
        if (!enabled() || !valid() || active || !queue.length) return;
        const now=Date.now();
        queue.sort((a,b)=>rank[a.kind]-rank[b.kind]);
        while (queue.length && now-queue[0].at>45000) discard(0);
        if (!queue.length) return;
        const wait=queue[0].kind==="reply" ? 0 : quietUntil-now;
        // Existing speech and current voice replies can overlap capture.
        // Only unsolicited notifications wait for a gap in conversation.
        const direct=queue[0].kind==="reply" && (queue[0].rpcId || queue[0].continuation);
        if (wait>0 || (!direct && hearing()) || tts.busy()) {
          timer=setTimeout(kick,Math.max(wait,300));
          return;
        }
        const item=queue.shift();
        active=item;
        item.offset=0;
        if (item.lead) lead=item;
        const mark=state=>{
          anchor={turn:item.turn, state, at:item.offset, length:item.text.length, time:Date.now()};
        };
        function boundary(index) {
          if (active!==item || !Number.isInteger(index)) return;
          item.offset=Math.max(item.offset,Math.min(index,item.text.length));
        }
        function finish(notice) {
          if (active!==item) return;
          active=null;
          lastEnd=Date.now(); lastSpeech=item.text;
          if (!notice) {
            item.offset=item.text.length;
            mark(item.lead ? "partial" : "done");
          } else if (item.lead) {
            if (lead===item) lead.interrupted=true;
            for (let i=queue.length-1;i>=0;i--)
              if (queue[i].continuation && queue[i].turn===item.turn) discard(i);
          }
          trace("朗读",notice || "播放结束");
          update({speaking:false,paused:false,...(notice && {notice})});
          quietUntil=Date.now()+650;
          kick();
        }
        const error=message=>finish(message || "朗读失败，请查看文字回复。");
        item.cut=()=>mark("cut");
        const started=Date.now();
        trace("朗读",(item.lead?"首句":"合成")+" "+item.text.length+" 字");
        update({speaking:true,paused:false});
        const start=()=>{
          if(active!==item) return;
          item.audible=true;
          const now=Date.now();
          if (item.continuation && lastEnd) trace("朗读","首句结束到后文起播 · "+(now-lastEnd)+" ms");
          trace("朗读","开始播放 · "+(now-started)+" ms");
          if (submittedAt!=null && item.rpcId===latest) {
            trace("接话","提交转写到首次起播 · "+(now-submittedAt)+" ms");
            submittedAt=undefined;
          }
        };
        const ready=source=>{if (active===item) trace("朗读",source+" · "+(Date.now()-started)+" ms");};
        try { tts.speak(item.text,{ready,start,boundary,end:()=>finish(),error},item.prepared); } catch { error(); }
      }
      function interrupt() {
        clearTimeout(timer);
        quietUntil=Date.now()+900;
        for (let i=queue.length-1;i>=0;i--) if (queue[i].kind==="reply") discard(i);
        if (lead) lead.interrupted=true;
        if (!active) return Date.now()-lastEnd<400 && lastSpeech;
        trace("朗读","已打断");
        active.cut();
        lastSpeech=active.text;
        lastEnd=Date.now();
        active=null;
        tts.cancel();
        if (valid()) update({speaking:false,paused:false});
        return lastSpeech || true;
      }
      function control({action,turn},rpcId) {
        if (!valid() || !active || active.turn!==turn || !latest || latest!==rpcId) return;
        if (action==="stop") {interrupt();kick();return;}
        if (action==="pause" && !active.paused && tts.pause?.()) {
          active.paused=true;
          trace("朗读","按对话决定暂停");
          update({speaking:false,paused:true});
        } else if (action==="resume" && active.paused) {
          active.paused=false;
          tts.resume();
          prepareNext();
          trace("朗读","继续播放");
          update({speaking:true,paused:false});
        }
      }
      function replaceSpokenReply(turn) {
        if (active && active.turn!==turn) interrupt();
        if (lead && lead.turn!==turn) lead=null;
      }
      function receive(text,event,rpcId) {
        const data=event.data, turn=data.turn, kind=data.dshBotsVoice || "reply";
        const ids=data.dshBotsTaskIds || [];
        if (ids.length && kind!=="progress") {
          for (let i=queue.length-1;i>=0;i--)
            if (queue[i].ids?.some(id=>ids.includes(id))) discard(i);
        }
        const continuation=!!lead && lead.turn===turn;
        if (lead && lead.turn===turn) {
          const previous=lead;
          lead=null;
          if (data.interrupted && active===previous) interrupt();
          if (previous.interrupted || !text.startsWith(previous.text)) return;
          text=text.slice(previous.text.length).trim();
          if (!text) {
            // The opening sentence can also be the entire eventual reply.
            previous.lead=false;
            if (anchor?.turn===turn && anchor.state==="partial") anchor.state="done";
          }
        }
        if (!text || !enabled() || !valid() || !Object.hasOwn(rank,kind)) return;
        if (kind==="reply") {
          if (rpcId && rpcId===latest) replaceSpokenReply(turn);
          quietUntil=0;
        }
        queue.push({turn,text,kind,ids,continuation,rpcId:data.dshBotsVoice ? undefined : rpcId,at:Date.now()});
        if (queue.length>8) {
          queue.sort((a,b)=>rank[a.kind]-rank[b.kind] || b.at-a.at);
          discard(queue.length-1);
        }
        if (continuation) prepareNext();
        if (kind!=="reply") quietUntil=Math.max(quietUntil,Date.now()+450);
        kick();
      }
      return {
        receive, interrupt, kick, control,
        resume:()=>{if (active?.paused) control({action:"resume",turn:active.turn},latest);},
        // Read-only echo reference. Mic activity never changes playback.
        listen() {
          const audible=active?.audible && !active.paused;
          return {text:audible ? active.text : Date.now()-lastEnd<400 && lastSpeech, audible:!!audible, turn:active?.turn};
        },
        stream(text,turn) {
          if (!enabled() || !valid() || text.includes("正在转交慢模型")) return;
          if (latest) replaceSpokenReply(turn);
          if (active || tts.busy() || lead) return;
          queue.unshift({text,turn,kind:"reply",lead:true,rpcId:latest,at:Date.now()});
          kick();
        },
        current:id=>!latest || id===latest,
        requestId(uuid,more=false,overlapTurn) {
          // Keep the rest of an already audible turn until Fast chooses to
          // replace it. Discard unrelated replies still waiting for a gap.
          for (let i=queue.length-1;i>=0;i--) if (queue[i].kind==="reply" && queue[i].turn!==active?.turn) discard(i);
          // If playback ended during ASR, a late "pause" cannot target a
          // different reply or accidentally cancel unrelated background work.
          const expired=overlapTurn && active?.turn!==overlapTurn && canControl();
          const ref=expired ? {turn:overlapTurn,state:"passed"} : active && canControl() ? {
            turn:active.turn, state:active.paused?"paused":active.audible?"playing":"preparing",
            at:active.offset, length:active.text.length,
          } : anchor && Date.now()-anchor.time<60000 ? anchor : null;
          if (!more) anchor=null;
          quietUntil=Date.now()+2500;
          submittedAt=Date.now();
          latest=["dxbv1",uuid,ref?.turn||0,ref?.state||"none",ref?.at||0,ref?.length||0].join(":")+(more?":more":"");
          return latest;
        },
        clear() {
          while (queue.length) discard(0);
          interrupt();
          tts.clearCache?.();
          lead=anchor=null;
        },
      };
    }
    // Some DSH renderers expose getRandomValues but not randomUUID.
    function voiceUUID() {
      const bytes=globalThis.crypto.getRandomValues(new Uint8Array(16));
      bytes[6]=(bytes[6]&15)|64;
      bytes[8]=(bytes[8]&63)|128;
      return Array.from(bytes,(b,i)=>([4,6,8,10].includes(i)?"-":"")+b.toString(16).padStart(2,"0")).join("");
    }
    // Cordis throws on reads of missing services. Choose the API before
    // looking up the session: an empty pending map is a normal idle state.
    function interactionStore(ui) {
      if (!ui) return;
      const current="pendingInteractions" in ui;
      const store=current ? ui.pendingInteractions : "sessionStatus" in ui ? ui.sessionStatus : null;
      if (!store) return;
      return {
        subscribe:listener=>store.subscribe(listener),
        get(id) {
          const entry=store.getSnapshot().get(id);
          return current ? entry : entry?.pendingInteraction;
        },
      };
    }
    async function sendVoicePrompt(session,ui,id,player,text,more,signal,overlapTurn) {
      if (interactionStore(ui)?.get(id)) throw Error("pending-interaction");
      let rpcId;
      try { rpcId=player.requestId(voiceUUID(),more,overlapTurn); }
      catch { throw Error("voice-request-id"); }
      const reply=await session.prompt([{type:"text",text}],"queue",signal,rpcId);
      if (!reply?.ok) throw reply?.error || Error("missing-receipt");
    }
    function voiceSendNotice(error) {
      if (error?.message==="pending-interaction") return "会话正在等待操作审批或回答，这段话未发送。";
      if (error?.message==="voice-request-id") return "无法生成语音消息编号，这段话未发送。请刷新页面。";
      if (error?.code==="session/not-found") return "实时会话已失效，请重新打开该对话后再通话。";
      if (error?.code==="session/agent-busy") return "会话暂时无法接收这段话，请稍后再说。";
      if (error?.code==="gateway/bad-request") return "会话拒绝了语音请求（gateway/bad-request），请检查客户端与主机版本。";
      const code=error?.code || error?.name;
      const detail=typeof code==="string" && code!=="Error" && /^[\w/-]{1,64}$/.test(code) ? "（"+code+"）" : "";
      return "这段话未收到发送回执"+detail+"，通话仍在继续。";
    }
    // ASR can start at the acoustic boundary. Decide whether to yield the
    // floor from the audio that arrived *during* recognition, not a new timer.
    const voiceNod=/^(?:嗯+|唔+|我在听|嗯+[,， ]*我在听)[。！!….\s]*$/u;
    const voiceStop=/^(?:请)?(?:先别做了?|停一下|停止|停掉|取消|中止|别做了|停下|stop|cancel)[。！!.\s]*$/i;
    function voicePause(text,truncated,pause) {
      if (voiceStop.test(text)) return 0;
      if (truncated) return pause;
      if (voiceNod.test(text) || /[？?]$|(?:吗|呢|么|在吗|你好|喂)[。！!.]*$/u.test(text)) return 0;
      if (/[，,、：:…]$|(?:然后|还有|接着|以及|但是|比如|就是说|我想让你|我还没说完)[。！!.]*$/u.test(text)) return 32;
      return 12;
    }
    // Recognition can overlap across clips. Only transcript delivery is ordered.
    // A local recognizer can be single-flight, cloud requests use two slots.
    function voiceTurns({signal, frames, parallelASR=false, transcribe, send, update, interrupt, listen, fail, hangup, focus=false, verify, tuning, trace=()=>{}, canListen=()=>true}) {
      let tail=Promise.resolve(), pending=0, recording=false, inFlight=0;
      let captions, track, muted=false, input=new AbortController();
      let running=new Set(), references=new Set(), audible=false, playingTurn;
      async function schedule(pool,clip,source,queued) {
        while (pool.size>=(parallelASR?2:1)) await Promise.race(pool);
        if (source.aborted) return;
        const job=recognize(clip,source,queued).catch(error=>({error}));
        pool.add(job);
        try {return await job;} finally {pool.delete(job);}
      }
      function samplePlayback() {
        const sample=listen?.();
        if (sample?.text) references.add(sample.text);
        if (sample?.audible) audible=true;
        if (sample?.turn) playingTurn=sample.turn;
      }
      let clock=0, held=null, carry="", verifiedSpeech=false;
      const show=(notice="")=>update({busy:recording || pending>0 || !!held,canMeasure:!pending && !held,notice,
        phase:muted ? "麦克风已静音" : frame.calibrating() ? "正在测环境音，请先别说话" :
          recording ? "在听" : pending ? verify && !verifiedSpeech ? "比对声音中" : "转写中" : held ? "在听下文" : "聆听中"});
      signal.addEventListener("abort",()=>{held=null;carry="";input.abort();},{once:true});
      function release(more) {
        if (!held) return;
        const {text,name,overlapTurn,endedAt}=held;
        held=null;
        trace("接话",more?"又检测到说话，前段仅作上下文":"停顿结束，交给会话判断");
        void submit(text,more,name,overlapTurn,endedAt);
      }
      async function submit(text,more,name,overlapTurn,endedAt) {
        if (signal.aborted) return;
        // Hosts predating listenOnly can reply and dispatch tools on :more.
        // Never hand them a known partial. Only combine unsent, adjacent clips.
        if (voiceStop.test(text)) {carry="";more=false;}
        if (carry) {
          // Older hosts receive a single combined transcript. Only attribute
          // it when the same person matched every clip.
          if (carry.name!==name) name="";
          text=carry.text+"\n"+text;
          carry="";
          if (text.length>4096) {fail("连续语音过长，未发送，请分段说。");return;}
        }
        if (more && !canListen()) {
          carry={text,name};
          trace("接话","主机未支持只听，暂存前段与下段一起发送");
          return;
        }
        inFlight++;
        const start=Date.now();
        if (!more && endedAt!=null) trace("接话","停说到提交约 "+Math.max(0,start-endedAt)+" ms");
        trace("DSH","正在发送 · "+text.length+" 字"+(more?" · 继续收音":""));
        try {
          const message=name ? "【说话人："+name+"】\n"+text : text;
          if (overlapTurn) await send(message,more,overlapTurn);
          else await send(message,more);
          if (!signal.aborted) trace("DSH","收到回执 · "+(Date.now()-start)+" ms");
        } catch (error) {
          // A failed delivery may already have reached the session. Never
          // replay it, merge it with the next phrase, or answer an approval.
          if (!signal.aborted) {
            const notice=voiceSendNotice(error);
            trace("发送失败",notice);
            show(notice);
          }
        } finally { inFlight--; }
      }
      async function recognize(clip,source,queued) {
        if (source.aborted) return;
        const audio=voiceWave(clip);
        let name="";
        if (verify) {
          let matched;
          try { matched=await verify(audio,source); }
          catch { if (!source.aborted) fail("本机说话人比对失败，已停止收音，未送去转写。");return; }
          if (source.aborted) return;
          if (!matched || matched.ok===false) return {notice:"已过滤未匹配的声音。"};
          if (matched.names?.length===1 && validSpeakerName(matched.names[0])) name=matched.names[0];
          verifiedSpeech=true;
          show();
        }
        const at=Date.now();
        trace("转写","请求识别 · 分句后 "+(at-queued)+" ms");
        const text=(await transcribe(audio,source)).trim();
        if (source.aborted) return;
        trace("转写",text.length+" 字 · "+(Date.now()-at)+" ms");
        return {text,name};
      }
      // Cloud ASR can work through the last part of the usual silence.
      // Keep the original floor for turn-taking and never upload a clip twice.
      const earlyCloud=parallelASR && !verify;
      const normalPause=()=>tuning?.pause || (audible ? 15 : pauseFrames);
      const frame=voiceDetector(Math.min(frames,callSliceFrames),()=>{
        recording=true;
        samplePlayback();
        // An echo or an unselected speaker cannot take the floor.
        if (!verify && !references.size) release(true);
        trace("收音",audible?"朗读中同时收音":"检测到说话");
        if (!verify) captions?.begin();
        show();
      },(clip,truncated,pause)=>{
        const boundary=clock, source=input.signal, queued=Date.now();
        const wait=normalPause(), advance=truncated ? 0 : Math.max(0,wait-pause);
        const endedAt=truncated ? undefined : queued-pause*20;
        const played=[...references], overlapTurn=playingTurn;
        playingTurn=undefined;
        references.clear();
        audible=false;
        recording=false;
        trace("分句",clip.length*20+" ms"+(truncated?" · 达到上限":" · 停顿 "+pause*20+" ms")+
          (advance?" · 提前识别 "+advance*20+" ms":""));
        captions?.clear();
        update({caption:""});
        if (verify && clip.length<15) {trace("声纹","片段过短");show("声音太短，无法比对。");return;}
        if (++pending>6) {fail("语音服务长时间没有响应，已关闭麦克风。");return;}
        show();
        // Observe errors immediately even if an earlier request is still running.
        const result=schedule(running,clip,source,queued);
        tail=tail.then(async()=>{
          let notice="",accepted=false;
          try {
            const response=await result;
            if (source.aborted || !response) return;
            if (response.error) throw response.error;
            if (response.notice) {notice=response.notice;return;}
            const {text,name}=response;
            if (!text) {notice="没有识别到文字，请靠近麦克风再说。";return;}
            const phrase=text.replace(/[。！!.，,？?\s]+$/u,"");
            if (!phrase || played.some(ref=>voiceOverlap(ref,text)!=="clear") || (played.length>1 && voiceOverlap(played.join(""),text)!=="clear")) {
              trace("过滤",phrase?"疑似朗读回声":"只有标点");return;
            }
            if (voiceNod.test(text) && played.length &&
                !played.some(ref=>/[?？]|(?:吗|呢|好不好|行不行)[。！!\s]*$/u.test(ref))) {
              trace("接话","听到附和，保留当前播放");
              return;
            }
            if (/^(?:挂断|挂断电话|结束语音通话)$/.test(phrase) && hangup) {hangup();return;}
            if (/^(?:停止朗读|别念了|不要念了|不用读了|停止播报)$/.test(phrase)) {
              interrupt();
              notice="已停止本次朗读，后台工作继续。";
              return;
            }
            if (inFlight>=8) {fail("会话长时间没有响应，已关闭麦克风。");return;}
            release(true);
            const grace=voicePause(text,truncated,wait)+(voiceStop.test(text)?0:advance);
            const more=recording || pending>1;
            accepted=true;
            if (((verify || played.length) && more && !voiceStop.test(text)) ||
                (!more && grace && (clock-boundary<grace || frame.warmingUp()))) {
              held={text,name,overlapTurn,endedAt,until:boundary+grace};
              trace("接话",more?"等待下一段通过过滤":"留出续说时间 · "+Math.max(0,boundary+grace-clock)*20+" ms");
            } else void submit(text,more,name,overlapTurn,endedAt);
          } catch (error) {
            if (!source.aborted) notice=error?.name==="TimeoutError" ? "转写超时，请检查语音服务。" : "这段转写失败，仍在聆听。";
          } finally {
            if (!source.aborted && !accepted && carry) {
              carry="";
              trace("接话","续说未通过识别或属于口令，已丢弃暂存片段");
            }
            if (notice && !source.aborted) trace("提示",notice);
            if (!source.aborted) {
              verifiedSpeech=false;
              pending--;
              if (!pending && !recording) {
                if (held && clock>=held.until && !frame.warmingUp()) release(false);
              }
              show(notice);
            }
          }
        });
      },focus,()=>{trace("收音","环境音测量完成");show();},{
        get sensitive(){return tuning?.sensitive;},
        pauseFor(length) {
          if (!earlyCloud || tuning?.pause) return normalPause();
          // Take a breath after a long phrase without cutting through words.
          // The original floor still governs when Fast may act.
          return length>=150 ? 8 : audible ? 10 : 15;
        },
        meter:(...args)=>tuning?.meter?.(...args),
      });
      return {
        frame(samples) {
          if (muted || signal.aborted) return;
          clock++;
          if (recording) samplePlayback();
          frame(samples);
          if (held && !recording && !pending && clock>=held.until && !frame.warmingUp()) {release(false);show();}
        },
        ready:()=>show(),
        recalibrate() {
          if (!focus || muted || signal.aborted || pending || held) return;
          captions?.clear(); recording=false;references.clear();audible=false;playingTurn=undefined;
          frame.recalibrate(); update({caption:""}); show();
        },
        hearing:()=>!!held || (!muted && frame.calibrating()) ||
          (verify ? verifiedSpeech : recording || pending>0 || frame.warmingUp()),
        connect(device,language) {
          track=device;
          if (!verify) captions=localCaptions(signal,track,caption=>update({caption}),language);
        },
        resetInput,
        mute(value) {
          if (signal.aborted || muted===value) return;
          muted=value;
          if (track) track.enabled=!muted;
          if (muted) resetInput();
          update({muted,caption:""});
          show();
        },
      };
      function resetInput() {
        if (signal.aborted) return;
        captions?.clear(); frame.reset();
        references.clear();audible=false;playingTurn=undefined;running=new Set();
        input.abort(); input=new AbortController();
        tail=Promise.resolve();
        pending=0; recording=false; held=null;carry="";verifiedSpeech=false;
        show();
      }
    }

    async function prepareVoice(id,trace,signal,inspect=false) {
      try {
        const result=await api("/realtime/voice/prepare",{method:"POST",body:{conversationId:id,inspect},signal});
        if(signal?.aborted) return;
        trace("实时引擎",result.ready===false ? "当前会话未挂载，请重新打开对话" :
          result.ready ? "已挂载，已请求预热" : "已请求预热，主机未报告挂载状态");
        if (typeof result.registered==="boolean") trace("DSH",result.registered?"当前实时 Agent 已注册":"当前会话与主机 Agent 不匹配");
        if (Number.isInteger(result.tools)) trace("工具","当前会话提供 "+result.tools+" 个 DSH 工具");
        if (inspect) trace("双工",result.playbackControl ? "支持模型控制播放" : "主机未报告播放控制能力");
        if (inspect) trace("接话",result.listenOnly ? "主机支持只听和上下文记录" : "客户端合并连续片段");
        return result;
      } catch { if(!signal?.aborted) trace("实时引擎","预热接口请求失败"); }
    }
    function startVoice({id, botId, readAloud, settings, update, ended, tuning, trace=()=>{}}) {
      liveVoice?.stop();
      const controller=new AbortController(), signal=controller.signal;
      const sessions=voiceSessions, remote=voiceRemote, owner=sessions?.binding(id);
      let player;
      let turns, unwatch, offSessions, sentTimer, preparedAt=0, listenOnly=false, playbackControl=false;
      const valid=()=>!signal.aborted && !document.hidden && (!handle.localASR || remote===voiceRemote) && sessions===voiceSessions &&
        sessions?.binding(id)===owner && bindingsBySession[id]?.realtime && bindingsBySession[id]?.botId===botId &&
        sessions?.retainInfo(id).getSnapshot().retainedBy.mainView>0;
      const interrupt=()=>player?.interrupt();
      function stop(error="") {
        if (signal.aborted) return;
        controller.abort();
        clearTimeout(sentTimer);
        player?.clear();
        unwatch?.(); offSessions?.();
        if (liveVoice?.signal===signal) liveVoice=null;
        trace("通话",error || "已挂断");
        ended(error);
      }
      function settled() {
        if (!valid()) return;
        clearTimeout(sentTimer);
        sentTimer=null;
        update({sent:false});
      }
      function speak(text,event,rpcId) {
        if (!valid()) return;
        if (!event.data.dshBotsVoice) settled();
        player.receive(text,event,rpcId);
      }
      const handle={id,signal,stop,interrupt,resume:()=>player?.resume(),localASR:false,
        mute:value=>{
          if (!value && settings.front && interactionStore(host("uiSession"))?.get(id))
            return update({notice:"请先处理当前审批或问题。"});
          turns?.mute(value);
        }, recalibrate:()=>turns?.recalibrate?.(),
        read(value) {
          readAloud=value;
          if (!value) player?.clear();
        },
      };
      liveVoice=handle;
      async function connect() {
        if (!owner?.session?.prompt || !owner.eventSource || !valid()) throw Error("请回到当前实时对话后再试。");
        document.addEventListener("visibilitychange",()=>{if (document.hidden) stop();},{signal});
        window.addEventListener("pagehide",()=>stop(),{signal});
        offSessions=sessions.retainInfo(id).subscribe(()=>{ if (!valid()) stop(); });
        const [speech,catalog]=await Promise.all([speechModule(),api("/speech/catalog")]);
        if (!valid()) return stop();
        const options=speech.preferences(settings,catalog);
        if (options.front) {
          if (options.micMode==="speaker") throw Error("指定说话人需在本机先比对声纹，请切换为组合模式。");
          const ui=interactionStore(host("uiSession"));
          if (ui?.get(id)) throw Error("请先在 DSH 中处理当前审批或问题。");
          const mod=await import(window.location.origin+API+"/native-voice.mjs");
          if (!valid()) return stop();
          trace("通话",options.front==="live"?"Audio Live · 按连接时长计费":"Realtime Plus · 千问套餐");
          turns=player=await mod.nativeCall({id,options,api:API,signal,capture:captureVoice,
            valid,update,trace,stop,enabled:()=>readAloud,tuning});
          if (!valid()) return stop();
          const off=ui?.subscribe(()=>{
            if (ui.get(id) && valid()) {
              turns.mute(true);
              update({notice:"会话有待处理交互，已静音。请在 DSH 中处理后取消静音。"});
            }
          });
          if (off) signal.addEventListener("abort",off,{once:true});
          return;
        }
        trace("识别",options.asr ? catalog.asr?.model || "远程服务" : "DSH 本地 SenseVoice");
        trace("朗读",!readAloud ? "关闭" : !options.tts ? "系统本地" :
          [catalog.tts,catalog.localTts].find(x=>x?.id===options.tts)?.model || "远程服务");
        const focus=options.micMode!=="normal", matched=options.micMode==="speaker";
        const memberKey=speechKey();
        if (matched && !selectedCount()) throw Error("请在「配置与调试」中录入并勾选至少一位收听对象。");
        if (matched && !(await api("/speech/speaker")).available) throw Error("本机说话人模型不可用，请检查语音设置。");
        if (!valid()) return stop();
        if (matched) {
          const changed=()=>{
            if (signal.aborted) return;
            const count=selectedCount();
            if (!count || memberKey!==speechKey()) return stop("收听名单不可用，已停止收音。");
            turns?.resetInput();
            trace("声纹","已切换收听名单 · "+count+" 人，清除未提交片段");
            update({speakerCount:count});
          };
          const off=subscribeSse(event=>{if(event==="speakers.changed") changed();});
          signal.addEventListener("abort",off,{once:true});
          window.addEventListener("storage",e=>{
            if (!e.key || e.key===memberKey+speakerSuffix || e.key===memberKey+shareSuffix || e.key==="dsh-bots.member") changed();
          },{signal});
        }
        handle.localASR=!options.asr;
        if (options.asr && options.asr!==catalog.asr?.id) throw Error("语音识别服务已变更，请重新选择。");
        update({planASR:!!options.asr && catalog.asr?.provider==="qwen-token-plan",
          planTTS:!!options.tts && options.tts===catalog.tts?.id && catalog.tts?.provider==="qwen-token-plan"});
        const asr=await speech.createASR(options,remote,API);
        if (!valid()) return stop();
        const tts=speech.createTTS({...options,reuseSpeech:true},API);
        player=voicePlayer({tts,valid,update,trace,canControl:()=>playbackControl,hearing:()=>turns?.hearing(),enabled:()=>readAloud});
        const {frames}=asr;
        turns=voiceTurns({
          signal, frames, parallelASR:!!options.asr, interrupt, listen:player.listen, fail:stop, hangup:()=>stop(), focus, tuning, trace,
          canListen:()=>listenOnly,
          verify:matched ? async (audioBase64,source)=>{
            const started=Date.now();
            const result=await api("/speech/speaker",{method:"POST",body:{audioBase64},signal:source});
            source.throwIfAborted();
            if (memberKey!==speechKey()) throw Error();
            const match=matchSpeakers(savedSpeakers(),result.vectors);
            const summary=match.ok?"已通过":match.excluded?"未勾选的说话人":"未匹配";
            trace("声纹",summary+" · 相似度 "+(match.score?.toFixed(2) ?? "未知")+" · "+(Date.now()-started)+" ms");
            return shareSpeakerNames() ? match : match.ok;
          } : undefined,
          update(patch) {
            update(patch);
            if (patch.phase) player.kick();
            if (patch.phase==="在听" && Date.now()-preparedAt>2000 && valid()) {
              preparedAt=Date.now();
              prepareVoice(id,trace,signal).then(ready=>{
                if (!ready || signal.aborted) return;
                listenOnly=ready.listenOnly===true;
                playbackControl=ready.playbackControl===true;
              });
            }
          },
          async transcribe(audioBase64,source) {
            if (!valid()) throw Error();
            return asr.transcribe(audioBase64,AbortSignal.any([source,AbortSignal.timeout(15000)]));
          },
          async send(text,more,overlapTurn) {
            if (!valid()) return stop();
            clearTimeout(sentTimer);
            let accepted=false;
            const timer=sentTimer=setTimeout(()=>{
              sentTimer=null;
              if (valid()) {
                trace("DSH",accepted?"已接收，6 秒内未收到文字定稿":"等待发送回执超过 6 秒");
                update({sent:false});
              }
            },6000);
            try {
              await sendVoicePrompt(owner.session,host("uiSession"),id,player,text,more,signal,overlapTurn);
              accepted=true;
            } catch(error) {
              clearTimeout(timer);
              if(sentTimer===timer) {sentTimer=null;update({sent:false});}
              throw error;
            }
            if (valid() && sentTimer===timer) update({sent:true});
          },
        });
        update({phase:"等待麦克风"});
        await captureVoice(signal,turns.frame,()=>stop("麦克风已断开。"),
          track=>turns.connect(track,asr.language),focus);
        if (!valid()) return stop();
        unwatch=observeVoiceReplies(owner.eventSource,speak,player.stream,trace,player.current,settled,player.control);
        const speakerCount=matched ? selectedCount() : 0;
        trace("通话","已接通 · "+(matched?"指定说话人 "+speakerCount+" 位":focus?"近讲降噪":"普通收音"));
        update({connectedAt:Date.now(),focus,matched,speakerCount});
        turns.ready();
      }
      connect().catch(e=>{
        if (signal.aborted) return;
        stop(e.name==="NotAllowedError" ? "未取得麦克风权限。" : e.message || "语音连接失败。");
      });
      return handle;
    }

    function PhoneGlyph() {
      return h("svg",{width:15,height:15,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",
        strokeWidth:1.8,strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":true},
        h("path",{d:"M7 3H4a2 2 0 0 0-2 2.2C3.4 14 10 20.6 18.8 22a2 2 0 0 0 2.2-2v-3l-5-2.5-2.2 2.2a17 17 0 0 1-6.5-6.5L9.5 8Z"}));
    }
    function CallClock({start}) {
      const [now,setNow]=react.useState(Date.now);
      react.useEffect(()=>{
        const timer=setInterval(()=>setNow(Date.now()),1000);
        return ()=>clearInterval(timer);
      },[]);
      const sec=Math.max(0,Math.floor((now-start)/1000));
      return h("span",{className:"dxb-call-clock"},[Math.floor(sec/60),sec%60].map(n=>String(n).padStart(2,"0")).join(":"));
    }
    function DockGlyph({add}) {
      return h("svg",{width:16,height:16,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.7,
        strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":true},add
          ? h("path",{d:"M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 12h8m-4-4v8"})
          : h("path",{d:"M3 6h3m4 0h11M3 12h11m4 0h3M3 18h5m4 0h9M6 4h4v4H6zM14 10h4v4h-4zM8 16h4v4H8z"}));
    }
    function VoiceEntry({id}) {
      const [active,setActive]=react.useState(liveVoice?.id===id);
      react.useEffect(()=>subscribeSse((type,data)=>{
        if (type==="voice.active") setActive(data===id);
      }),[id]);
      if (active) return null;
      return h("span",{className:"dxb-call-start"},
        h("button",{type:"button",className:"dxb-inline",title:"实时通话，直接说话即可交流",
          "aria-label":"实时通话",onClick:()=>dispatchSse("voice.call",id)},h(PhoneGlyph),h("span",{className:"dxb-action-label"},"实时通话")),
        h("button",{type:"button",className:"dxb-inline","aria-label":"语音配置与调试",title:"收音模式、语音服务、音色与通话日志",
          onClick:()=>dispatchSse("voice.open",id)},
          h(DockGlyph,{}),h("span",{className:"dxb-action-label"},"配置与调试")));
    }
    const speechLanguages=[["","自动识别"],["zh","中文"],["en","英语"],["ja","日语"],["ko","韩语"]];
    let voiceList;
    function loadVoiceList() {
      return voiceList ||= api("/speech/voices").catch(error=>{voiceList=null;throw error;});
    }
    const speakerSuffix=".speakers.v2", shareSuffix=".shareSpeakerNames";
    function validSpeakerName(value) {
      return typeof value==="string" && value.length<=24 && !!value.trim() &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}【】<>]/u.test(value);
    }
    function shareSpeakerNames() {
      try { return localStorage.getItem(speechKey()+shareSuffix)==="1"; }
      catch { return false; }
    }
    function savedSpeakers() {
      try {
        const key=speechKey();
        const raw=localStorage.getItem(key+speakerSuffix);
        if (raw!==null) {
          const people=JSON.parse(raw);
          return Array.isArray(people) && people.every(p=>p && typeof p.id==="string" &&
            typeof p.name==="string" && p.name.trim() && typeof p.selected==="boolean" &&
            validVoiceprint(p.vector)) ? people : [];
        }
        const vector=JSON.parse(localStorage.getItem(key+".speaker.v1"));
        if (validVoiceprint(vector)) return [{id:"legacy",name:"我",selected:true,vector}];
      } catch {}
      return [];
    }
    function selectedCount() {
      return savedSpeakers().filter(p=>p.selected).length;
    }
    function storeSpeakers(key,people) {
      if (key!==speechKey() || people.some(p=>!validVoiceprint(p.vector))) throw Error();
      localStorage.setItem(key+speakerSuffix,JSON.stringify(people));
      // Only retire the old reference after the whole new roster is durable.
      try {localStorage.removeItem(key+".speaker.v1");} catch {}
      dispatchSse("speakers.changed");
    }

    let enrollment;
    function MicrophoneSettings({mode,change,live=false}) {
      const key=speechKey();
      const [people,setPeople]=react.useState(savedSpeakers);
      const [share,setShare]=react.useState(shareSpeakerNames);
      const [name,setName]=react.useState(""), [edit,setEdit]=react.useState(null);
      const [removing,remove]=react.useState(null);
      const selected=people.filter(p=>p.selected).length;
      react.useEffect(()=>{
        const refresh=()=>{setPeople(savedSpeakers());setShare(shareSpeakerNames());};
        refresh();
        const off=subscribeSse(event=>{if(event==="speakers.changed") refresh();});
        const onStorage=e=>{if(!e.key || e.key===key+speakerSuffix || e.key===key+shareSuffix || e.key==="dsh-bots.member") refresh();};
        window.addEventListener("storage",onStorage);
        return ()=>{off();window.removeEventListener("storage",onStorage);};
      },[key]);
      const [message,note]=react.useState(""), [recording,setRecording]=react.useState(false);
      const session=react.useRef(null);
      function cancel() {
        const current=session.current;
        if (!current) return;
        current.abort();
        if (enrollment===current) enrollment=null;
        session.current=null;
      }
      react.useEffect(()=>cancel,[]);
      function save(next,text) {
        try {
          if (JSON.stringify(savedSpeakers())!==JSON.stringify(people)) {
            setPeople(savedSpeakers());note("名单有变化，请核对后重试。");return;
          }
          storeSpeakers(key,next);
          note(text);remove(null);setEdit(null);setName("");
        } catch {note("无法保存名单，请检查本机存储权限。");}
      }
      function toggle(person) {
        if (person.selected && selected===1 && liveVoice) return note("请先勾选另一人。暂停所有收音请点「静音」。");
        save(people.map(p=>p.id===person.id?{...p,selected:!p.selected}:p),
          live?"已切换，未提交的语音已清除。":"收听名单已保存在本机。");
      }
      function changeSharing(enabled) {
        try {
          if (key!==speechKey()) throw Error();
          localStorage.setItem(key+shareSuffix,enabled?"1":"0");
          dispatchSse("speakers.changed");
          note(liveVoice?"设置已生效，未提交片段已清除。":"已保存在本机。");
        } catch {note("无法保存设置，请检查本机存储权限。");}
      }
      function uniqueName(value,id) {
        if (!value) {note("请先填写说话人称呼。");return false;}
        if (!validSpeakerName(value)) {note("请用 24 字以内的称呼，避免括号【】、尖括号和控制字符。");return false;}
        if (people.some(p=>p.id!==id && p.name===value)) {note("称呼已存在，请换一个或选择重录。");return false;}
        return true;
      }
      async function record(person,test=false) {
        if (liveVoice || enrollment) return note("请先结束通话或其他录音。");
        const label=person?.name || name.trim();
        if (!test && !uniqueName(label,person?.id)) return;
        const seconds=test?3:5;
        remove(null);
        const current=enrollment=session.current=new AbortController();
        const mic=new AbortController(), signal=current.signal;
        signal.addEventListener("abort",()=>mic.abort(),{once:true});
        setRecording(true); note("正在准备麦克风…");
        function done(text) {
          if (signal.aborted) return;
          cancel(); setRecording(false); note(text);
        }
        document.addEventListener("visibilitychange",()=>{if (document.hidden) done("已停止录入。");},{signal});
        const timeout=setTimeout(()=>done("录入超时，请检查麦克风。"),30000);
        signal.addEventListener("abort",()=>clearTimeout(timeout),{once:true});
        try {
          if (!(await api("/speech/speaker",{signal})).available) return done("此主机尚未安装说话人模型。");
          signal.throwIfAborted();
          const frames=[];
          let voiced=0;
          await captureVoice(mic.signal,samples=>{
            if (frames.length>=seconds*50 || signal.aborted) return;
            frames.push(samples);
            let energy=0;
            for (const x of samples) energy+=x*x;
            if (energy/samples.length>.009**2) voiced++;
            if (frames.length%50===0) note("请继续读，还剩 "+(seconds-frames.length/50)+" 秒");
            if (frames.length!==seconds*50) return;
            mic.abort();
            if (voiced<seconds*15) return done("清晰语音太少，请靠近麦克风重录。");
            note("正在本机提取声音特征…");
            api("/speech/speaker",{method:"POST",signal,body:{audioBase64:voiceWave(frames),enrollment:!test}})
              .then(({vectors})=>{
                if (signal.aborted) return;
                const vector=vectors?.[0], latest=savedSpeakers();
                if (!validVoiceprint(vector) || key!==speechKey()) throw Error();
                if (test) {
                  const result=matchSpeakers(latest,vectors);
                  const outcome=result.ok?"通过 · "+result.names.join("、"):result.excluded?"已过滤 · 说话人未勾选":"未匹配，可换安静环境重录";
                  return done(outcome+" · 相似度 "+(result.score?.toFixed(2) ?? "未知")+"，门槛 0.62");
                }
                if (person && !latest.some(p=>p.id===person.id)) return done("名单已变更，请重新录入。");
                if (!person && latest.some(p=>p.name===label)) return done("称呼已存在，请换一个再录入。");
                const next=person?latest.map(p=>p.id===person.id?{...p,vector}:p):
                  [...latest,{id:voiceUUID(),name:label,selected:true,vector}];
                storeSpeakers(key,next);
                setName("");
                done("已保存「"+label+"」的声音。"+(person?"":"已自动勾选。"));
              }).catch(()=>done("无法保存声音特征，请检查本机服务和存储权限。"));
          },()=>done("麦克风已断开。"),()=>note("请开始读，还有 "+seconds+" 秒"),true);
        } catch {done("无法录入，请检查麦克风权限和本机说话人模型。");}
      }
      function button(text,onClick,disabled=false) {
        return h("button",{type:"button",className:"dxb-inline",disabled,onClick},text);
      }
      const namedInput=h("input",{type:"text",maxLength:24,value:name,disabled:recording,
        placeholder:"称呼，例如小林","aria-label":"说话人称呼",onChange:e=>setName(e.target.value)});
      return h("div",null,
        !live && h("div",{className:"dxb-rt-line"},
          h("label",null,"收音模式 ",h("select",{className:"dxb-select","aria-label":"收音模式",value:mode,disabled:recording,
            onChange:e=>{note("");change(e.target.value);}},
            h("option",{value:"near"},"近讲降噪"),h("option",{value:"speaker"},"指定说话人"),
            h("option",{value:"normal"},"普通收音")))),
        mode!=="speaker"?h("small",null,mode==="normal"?"适合安静环境或较远距离。":
          "接通后先安静 1.5 秒测量背景音。只想听某几个人时，请选「指定说话人」。"):
        h("div",{className:"dxb-speech dxb-speakers"},
          h("div",{className:"dxb-rt-line"},h("strong",null,people.length?"收听对象 · "+selected+"/"+people.length:"录入第一位说话人"),
            h("small",null,live?"勾选后立即切换，未提交片段会清除。":"可多选，名单自动保存在本机。首次使用请保存收音模式。")),
          h("label",{className:"dxb-rt-line"},
            h("input",{type:"checkbox",checked:share,disabled:recording,onChange:e=>changeSharing(e.target.checked)}),
            "随消息附上称呼"),
          h("small",null,"仅单人匹配时发送。称呼会进入聊天记录和模型上下文，声纹留在本机。"),
          people.length>0 && h("div",{style:{maxHeight:145,overflow:"auto"}},people.map(p=>
            h("div",{className:"dxb-rt-line",key:p.id,style:{padding:"3px 0"}},
              h("label",{style:{flex:1,minWidth:90,overflowWrap:"anywhere"}},
                h("input",{type:"checkbox",checked:p.selected,disabled:recording || !!edit,onChange:()=>toggle(p)}),p.name),
              !live && !recording && !edit && (removing===p.id ?
                h(Fragment,null,button("确认删除",()=>save(people.filter(row=>row.id!==p.id),"已删除本机声音特征。")),
                  button("取消",()=>remove(null))):
                h(Fragment,null,button("改名",()=>{remove(null);setEdit(p.id);setName(p.name);note("");}),
                  button("重录",()=>record(p)),button("删除",()=>remove(p.id))))))),
          !live && h("div",{className:"dxb-rt-line"},
            recording?button("取消录音",()=>{cancel();setRecording(false);note("已取消。");}):
            h(Fragment,null,namedInput,edit?h(Fragment,null,button("保存称呼",()=>{
              if(uniqueName(name.trim(),edit))save(people.map(p=>p.id===edit?{...p,name:name.trim()}:p),"称呼已更新。");
            }),button("取消",()=>{setEdit(null);setName("");})):
              h(Fragment,null,button("录入并勾选 · 5 秒",()=>record()),people.length>0 && button("测试匹配 · 3 秒",()=>record(null,true))))),
          !live && h("small",null,"请征得本人同意，逐人朗读「你好，我想和你聊聊今天的安排，先看看还有哪些事情要做」。仅本机保存声纹，不保存录音。测试不会转写或发送消息。")),
        message && h("div",{role:"status"},message));
    }

    function SpeechSetup({onClose,initial}) {
      const [form,setForm]=react.useState(null), [speech,setSpeech]=react.useState(null);
      const [voices,setVoices]=react.useState([]), [systems,setSystems]=react.useState([]);
      const [query,setQuery]=react.useState(""), [error,setError]=react.useState("");
      const [device,setDevice]=react.useState(()=>initial||savedSpeech());
      const [busy,setBusy]=react.useState(false), [playing,setPlaying]=react.useState(false);
      const sample=react.useRef(null);
      function stop() {
        sample.current?.cancel();sample.current=null;setPlaying(false);
      }
      react.useEffect(()=>{
        let closed=false;
        const synth=window.speechSynthesis;
        let cleanup;
        Promise.all([speechModule(),api("/speech/settings")]).then(([mod,config])=>{
          if (closed) return;
          setSpeech(mod);setForm(config);setDevice(mod.preferences(initial||savedSpeech()));
          const refresh=()=>{if(!closed)setSystems(mod.voices());};
          refresh();synth?.addEventListener?.("voiceschanged",refresh);
          cleanup=()=>synth?.removeEventListener?.("voiceschanged",refresh);
        }).catch(e=>{if(!closed)setError(e.message || "无法读取语音配置。");});
        loadVoiceList().then(items=>{if(!closed)setVoices(items);}).catch(()=>{});
        return ()=>{closed=true;cleanup?.();sample.current?.cancel();sample.current=null;};
      },[]);
      function patch(kind,values) {
        stop();setError("");
        if (kind==="device") setDevice(old=>({...old,...values}));
        else setForm(old=>kind ? {...old,[kind]:{...old[kind],...values}} : {...old,...values});
      }
      function field(label,control,key) {
        return h("label",{className:"dxb-field",key},h("span",null,label),control);
      }
      function select(label,value,items,setValue) {
        return field(label,h("select",{className:"dxb-select","aria-label":label,value,onChange:e=>setValue(e.target.value)},
          items.map(([id,text])=>h("option",{key:id,value:id},text))));
      }
      function input(label,value,setValue,placeholder,type="text") {
        return field(label,h("input",{className:"dxb-input","aria-label":label,type,value:value||"",placeholder,
          autoComplete:type==="password"?"new-password":"off",spellCheck:false,maxLength:type==="password"?2048:512,
          onChange:e=>setValue(e.target.value)}));
      }
      const pair=(...children)=>h("div",{className:"dxb-svc-pair"},...children);
      const hint=text=>h("small",null,text);
      function provider(kind) {
        const config=form[kind], asr=kind==="asr", label=asr?"识别":"合成";
        const update=changes=>patch(kind,changes);
        const plan=config.service==="qwen", local=config.service==="local";
        const options=[["qwen","千问 Token Plan"],["compatible","OpenAI 兼容服务"],["local",asr?"DSH 本地识别":"系统朗读"]];
        const model=plan ? config.planModel : asr ? "SenseVoice" : "设备自带语音";
        return h("section",{className:"dxb-svc-section"},
          h("h3",null,"语音"+label),
          pair(select(label+"服务商",config.service,options,service=>update({service,key:""})),
            plan||local ? field(label+"模型",h("input",{className:"dxb-input",readOnly:true,value:model,"aria-label":label+"模型"})) :
            input(label+"模型",config.model,model=>update({model}),"服务商提供的模型 ID")),
          config.service==="compatible" && pair(
            input(label+" API 根地址",config.baseUrl,baseUrl=>update({baseUrl,key:"",hasKey:false}),"https://api.example.com/v1"),
            input(label+" API Key",config.key,key=>update({key}),config.hasKey?"已有密钥，留空保留":"无需鉴权时留空","password")),
          config.service==="compatible" && hint("将调用 "+(asr?"/audio/transcriptions 上传 WAV。":"/audio/speech 获取 MP3。")+"本机服务可用 http://127.0.0.1。"),
          asr && (local ? hint("语言跟随 DSH「语音输入」设置。") :
            select("识别语言",device.language,speechLanguages,language=>patch("device",{language}))),
          !asr && (plan ? voicePicker() : local ?
            select("系统音色",device.localVoice,[["","自动选择中文音色"],...systems.map(v=>[v.voiceURI,v.name+" · "+v.lang])],localVoice=>patch("device",{localVoice})) :
            input("音色 ID",config.voice,voice=>update({voice}),"服务商提供的音色 ID")));
      }
      function voicePicker() {
        const id=form.tts.planVoice, selected=voices.find(v=>v[0]===id);
        const needle=query.trim().toLowerCase();
        const matches=voices.filter(v=>[v[0],v[1],v[2]+"声",v[3]].join(" ").toLowerCase().includes(needle));
        const items=matches.slice();
        if (selected && !items.includes(selected)) items.unshift(selected);
        const options=items.map(([value,name,sex,style])=>[value,name+" · "+sex+"声 · "+style]);
        if (!selected) options.unshift([id,id||"请选择音色"]);
        return h(Fragment,null,
          pair(input("查找音色",query,q=>{setQuery(q);setError("");},"名字、风格或 ID","search"),
            select("千问音色",id,options,planVoice=>{patch("tts",{planVoice});setQuery("");})),
          needle ? h("div",{className:"dxb-svc-results"},
            matches.slice(0,6).map(([value,name,sex,style])=>h("button",{key:value,type:"button",className:"dxb-btn",onClick:()=>{
              patch("tts",{planVoice:value});setQuery("");
            }},name+" · "+sex+" · "+style)),
            !matches.length && hint("没有匹配的音色，可在下方填写音色 ID。"),
            matches.length>6 && hint("共 "+matches.length+" 个匹配项，请缩小搜索范围。")) :
            hint("可按中文名、男声或女声、风格搜索。试听会消耗套餐额度。"),
          h("details",null,h("summary",null,"自定义音色 ID"),
            input("千问音色 ID",id,planVoice=>patch("tts",{planVoice}),"输入完整音色 ID")));
      }
      function preview() {
        if (playing) return stop();
        if (liveVoice || enrollment) return setError("请在通话或录音结束后试听。");
        setError("");
        const local=form.tts.service==="local";
        const player=speech.createTTS({...device,tts:local?"":"preview",preview:{
          tts:form.tts,useDshPlan:form.useDshPlan,planKey:form.tts.service==="qwen"&&!form.useDshPlan?form.planKey:undefined,rate:device.rate,
        }},API);
        if (player.busy()) return setError("正在朗读，请稍后试听。");
        sample.current=player;setPlaying(true);
        function finish(msg) {
          if (sample.current!==player) return;
          stop();if(msg)setError(msg);
        }
        try {player.speak("你好，我在听。你想先聊哪件事？",{end:()=>finish(),error:msg=>finish(msg||"试听失败。")});}
        catch {finish("试听失败，请检查服务配置。");}
      }
      async function save() {
        stop();setBusy(true);setError("");
        try {
          if (enrollment || (device.micMode==="speaker" && !selectedCount())) throw Error("请先录入并勾选至少一位收听对象。");
          if (device.front && device.micMode==="speaker") throw Error("指定说话人需要组合模式。");
          if (device.front==="live" && (!form.liveWorkspace || (!form.liveReady && !form.liveKey))) throw Error("请先配置北京地域的 Audio Live 凭据。");
          await api("/speech/settings",{method:"POST",body:{...form,nativePlan:device.front==="realtime",planKey:plan&&!form.useDshPlan?form.planKey:undefined}});
          const prefs={front:device.front,nativeVoice:device.nativeVoice,micMode:device.micMode,rate:device.rate,read:device.read,language:device.language,localVoice:device.localVoice};
          try {localStorage.setItem(speechKey(),JSON.stringify(prefs));}
          catch {setError("主机配置已保存，当前设备未能保存偏好。请关闭后重新打开。");return;}
          dispatchSse("speech.saved",prefs);onClose(true);
        } catch (e) {setError(e.message||"保存失败。");}
        finally {setBusy(false);}
      }
      const plan=form && (device.front==="realtime"||form.asr.service==="qwen"||form.tts.service==="qwen");
      return h(TaskModal,{label:"语音设置",busy,onClose:()=>onClose(false)},
        h("div",{className:"dxb-dialog dxb-svc"},
          h("div",{className:"dxb-dialog-head"},h("span",{style:{flex:1}},"语音设置"),
            h(Action,{extra:"ghost",title:"关闭语音设置",disabled:busy,onClick:()=>onClose(false)},"✕")),
          h("div",{className:"dxb-dialog-body"},
            !form && !error && hint("正在读取语音设置…"),
            form && h(Fragment,null,
              hint("服务商、模型和云端音色是这台 DSH 主机的默认值。语言、语速、系统音色和朗读开关只保存在当前设备。"),
              !form.canWriteKey && hint("当前主机不能写入密钥，可使用已有凭据或免密服务。"),
              h(VoiceFrontSettings,{device,patch:values=>patch("device",values)}),
              device.front==="live" && h("section",{className:"dxb-svc-section"},
                h("h3",null,"百炼 Audio Live · 北京"),
                input("业务空间 ID",form.liveWorkspace,liveWorkspace=>patch(null,{liveWorkspace,liveReady:false,liveKey:""}),"北京地域 Workspace ID"),
                input("Audio Live API Key",form.liveKey,liveKey=>patch(null,{liveKey}),form.liveReady?"已配置，留空保留":"普通百炼 API Key","password"),
                hint("密钥由主机凭据服务保存，不会发送给页面。")),
              !device.front && h(MicrophoneSettings,{mode:device.micMode,change:micMode=>patch("device",{micMode})}),
              device.front && hint("组合模式的识别、音色与语速设置会保留。"),
              !device.front && provider("asr"),!device.front && provider("tts"),
              !device.front && h("div",{className:"dxb-svc-play"},
                h("label",null,"语速",h("input",{type:"range","aria-label":"语速",min:0.5,max:2,step:0.1,value:device.rate,onChange:e=>patch("device",{rate:Number(e.target.value)})}),device.rate.toFixed(1)+"×"),
                h("label",null,h("input",{type:"checkbox",checked:device.read,onChange:e=>patch("device",{read:e.target.checked})}),"朗读回复"),
                h(Action,{onClick:preview,disabled:busy},playing?"停止试听":"试听音色")),
              plan && h("section",{className:"dxb-svc-section"},
                h("h3",null,"千问 Token Plan 凭据"),
                h("label",null,h("input",{type:"checkbox",checked:!!form.useDshPlan,
                  onChange:e=>patch(null,{useDshPlan:e.target.checked,planKey:""})})," 复用此主机的 DSH 千问个人套餐"),
                !form.useDshPlan && input("语音专用 API Key",form.planKey,planKey=>patch(null,{planKey}),
                  form.planReady?"已配置语音专用密钥，留空保留":"sk-sp-…","password"),
                hint(form.useDshPlan?"试听和通话会消耗主机个人套餐额度。取消勾选后仅使用语音专用密钥。":
                  "千问识别和合成共用此密钥。留空不会借用 DSH 个人套餐。"),
                hint("此主机上有权使用 Bots 语音的成员均可调用所选服务。")),
              (form.asr.service==="compatible" || form.tts.service==="compatible" || (plan&&!form.useDshPlan)) &&
                hint("输入的 Key 由主机 DSH 保存，可能以明文写入 .credentials.yaml。请勿分享该文件。"),
              !device.front && (form.asr.service!=="local" || form.tts.service!=="local") &&
                hint([form.asr.service!=="local" && "分段录音会发送给识别服务。",form.tts.service!=="local" && "朗读文字会发送给合成服务。"].filter(Boolean).join("")))),
          h("div",{className:"dxb-dialog-foot"},
            error && h("span",{className:"dxb-svc-error",role:"alert"},error),
            h(Action,{disabled:busy,onClick:()=>onClose(false)},"取消"),
            h(Action,{primary:true,disabled:busy||!form,onClick:save},busy?"保存中…":"保存并应用"))));
    }
    function VoiceFrontSettings({device,patch}) {
      const front=device.front || "";
      const voices=front==="live" ? [["zhixia","知夏"],["yunshu","云舒"],["xiaoman","小满"],["wanfeng","晚风"],
        ["qingyou","青柚"],["poxiao","破晓"],["maiya","麦芽"],["wulong","乌龙"],["xuesong","雪松"]] :
        ["longanqian","longanlingxin","longanlingxi","longanxiaoxin","longanlufeng"].map(id=>[id,id]);
      return h("div",{className:"dxb-speech"},
        h("label",{className:"dxb-rt-line"},"通话模式 ",
          h("select",{className:"dxb-select","aria-label":"通话模式",value:front,onChange:e=>patch({front:e.target.value,nativeVoice:""})},
            h("option",{value:""},"组合 · 识别 + Fast + 朗读"),
            h("option",{value:"realtime"},"千问 Realtime Plus · Token Plan"),
            h("option",{value:"live"},"千问 Audio Live · 全双工"))),
        front && h(Fragment,null,
          h("label",{className:"dxb-rt-line"},"通话音色 ",
            h("select",{className:"dxb-select","aria-label":"通话音色",value:device.nativeVoice||voices[0][0],
              onChange:e=>patch({nativeVoice:e.target.value})},
              voices.map(([id,label])=>h("option",{key:id,value:id},label)))),
          h("label",{className:"dxb-rt-line"},"收音模式 ",
            h("select",{className:"dxb-select","aria-label":"收音模式",value:device.micMode,onChange:e=>patch({micMode:e.target.value})},
              device.micMode==="speaker" && h("option",{value:"speaker",disabled:true},"指定说话人 · 仅组合模式"),
              h("option",{value:"near"},"近讲 · 关闭自动增益"),h("option",{value:"normal"},"普通收音"))),
          h("small",null,front==="live"?"北京地域按连接时长付费，静音也计费。需要独立百炼密钥。":"使用千问套餐额度，语义判断插话。",
            " 接通后麦克风音频、最近对话、任务摘要和调用的工具结果会发给千问。仅限本机。"),
          device.micMode==="speaker" && h("div",{role:"alert"},"请切换组合模式以使用本机声纹过滤。")));
    }
    function SpeechSettings({value,change,read,openSetup}) {
      const [speech,setSpeech]=react.useState(null), [catalog,setCatalog]=react.useState(null);
      const [list,setList]=react.useState([]), [note,setNote]=react.useState("");
      const [planVoices,setPlanVoices]=react.useState([]);
      const sample=react.useRef(null);
      const [playing,setPlaying]=react.useState(false);
      function stopSample() {
        sample.current?.cancel();
        sample.current=null;
        setPlaying(false);
      }
      react.useEffect(()=>{
        let closed=false;
        const synth=window.speechSynthesis;
        speechModule().then(mod=>{
          if (closed) return;
          setSpeech(mod);
          refresh();
          synth?.addEventListener?.("voiceschanged",refresh);
          function refresh() { if (!closed) setList(mod.voices()); }
          unsubscribe=()=>synth?.removeEventListener?.("voiceschanged",refresh);
        }).catch(()=>{if (!closed) setNote("语音组件加载失败，请刷新重试。");});
        let unsubscribe;
        api("/speech/catalog").then(data=>{
          if (closed) return;
          setCatalog(data);
          if (data.tts?.provider==="qwen-token-plan")
            loadVoiceList().then(items=>{if(!closed)setPlanVoices(items);}).catch(()=>{});
        })
          .catch(()=>{if (!closed) setCatalog({invalid:true});});
        return ()=>{closed=true;unsubscribe?.();sample.current?.cancel();};
      },[]);
      react.useEffect(()=>{if (!read) stopSample();setNote("");},[read]);
      if (!speech || !catalog) return h("div",null,note || "正在读取语音服务…");
      const prefs=speech.preferences({...value,read},catalog);
      const {asr,tts,localVoice,rate}=prefs;
      const automatic=list.find(v=>/^zh(?:-|_)/i.test(v.lang));
      const staleASR=asr && asr!==catalog.asr?.id;
      const selectedTTS=tts && [catalog.tts,catalog.localTts].find(service=>service?.id===tts);
      const staleTTS=tts && !selectedTTS;
      function patch(values) {
        stopSample(); setNote("");
        change({...prefs,...values});
      }
      function select(label,selected,items,onChange) {
        return h("label",null,label,h("select",{"aria-label":label,value:selected,onChange:e=>onChange(e.target.value)},
          !items.some(([id])=>id===selected) && h("option",{value:selected,disabled:true},"已不可用，请重新选择"),
          items.map(([id,name])=>h("option",{key:id,value:id},name))));
      }
      function provider(key,label,local) {
        const service=catalog[key], items=[["",local]];
        if (service) items.push([service.id,service.provider==="qwen-token-plan" ? "千问套餐 · "+service.model : service.model+" · "+service.origin]);
        if (key==="tts" && catalog.localTts && catalog.localTts.id!==service?.id)
          items.push([catalog.localTts.id,"本地 · "+catalog.localTts.model]);
        return select(label,prefs[key],items,id=>patch(key==="tts" ? {tts:id,voice:""} : {asr:id}));
      }
      function preview() {
        if (playing) return stopSample();
        if (enrollment) return setNote("请在录音结束后试听。");
        const player=speech.createTTS(prefs,API);
        if (player.busy()) return setNote("正在朗读，请稍后试听。");
        sample.current=player;
        setPlaying(true); setNote("");
        const finish=message=>{stopSample();setNote(message || "");};
        try { player.speak("你好，我在听。有什么需要我帮忙的？",{end:finish,error:msg=>finish(msg || "试听失败。")}); }
        catch { finish("试听失败。"); }
      }
      function save() {
        stopSample();
        try {
          if (enrollment || (prefs.micMode==="speaker" && !selectedCount())) return setNote("请先录入并勾选至少一位收听对象。");
          if (prefs.front && prefs.micMode==="speaker") return setNote("指定说话人需要组合模式。");
          const choice={...prefs};
          for (const kind of ["tts","asr"]) {
            if (catalog[kind]?.default && choice[kind]===catalog[kind].id && (kind!=="tts"||!choice.voice)) delete choice[kind];
          }
          localStorage.setItem(speechKey(),JSON.stringify(choice));
          setNote("已保存，快捷通话也会使用这些设置。");
        } catch { setNote("无法保存到此设备，本次仍可使用。"); }
      }
      const front=h(VoiceFrontSettings,{device:prefs,patch});
      if (prefs.front) return h("div",{className:"dxb-speech"},front,
        h("div",{className:"dxb-rt-line"},
          h("button",{type:"button",className:"dxb-inline",onClick:save},"保存设置"),
          h("button",{type:"button",className:"dxb-inline",onClick:()=>openSetup(prefs)},"语音设置")),
        note && h("div",{role:"status"},note));
      return h("div",{className:"dxb-speech"},front,
        h(MicrophoneSettings,{mode:prefs.micMode,change:micMode=>patch({micMode})}),
        h("div",{className:"dxb-rt-line"},
          provider("asr","语音识别","本地 · DSH SenseVoice"),
          asr && select("识别语言",prefs.language,speechLanguages,language=>patch({language}))),
        h("div",{className:"dxb-rt-line"},
          provider("tts","语音合成","本地 · 系统朗读"),
          selectedTTS?.provider==="qwen-token-plan" && planVoices.length ?
            select("音色",prefs.voice,[["","跟随主机 · "+(planVoices.find(v=>v[0]===selectedTTS.voice)?.[1]||selectedTTS.voice)],
              ...(prefs.voice&&!planVoices.some(v=>v[0]===prefs.voice)?[[prefs.voice,prefs.voice]]:[]),
              ...planVoices.map(([id,name,sex,style])=>[id,name+" · "+sex+"声 · "+style])],voice=>patch({voice})) :
          tts ? h("label",null,"音色",h("input",{type:"text","aria-label":"音色",placeholder:selectedTTS?.voice || "默认音色",
            maxLength:128,value:prefs.voice,onChange:e=>patch({voice:e.target.value})})) :
            select("音色",localVoice,[["",automatic ? "自动 · "+automatic.name : "自动 · 未发现中文音色"],
              ...list.map(v=>[v.voiceURI,v.name+" · "+v.lang])],localVoice=>patch({localVoice})),
          h("label",null,"语速",h("input",{type:"range","aria-label":"语速",min:.5,max:2,step:.1,value:rate,
            onChange:e=>patch({rate:Number(e.target.value)})}),rate.toFixed(1)+"×"),
          h("button",{type:"button",className:"dxb-inline",disabled:!!staleTTS,onClick:preview},playing ? "停止试听" : "试听"),
          h("button",{type:"button",className:"dxb-inline",disabled:!!(staleASR || (read && staleTTS)),onClick:save},"保存设置")),
        asr && asr===catalog.asr?.id && h("div",null,"分段录音会发送至 "+catalog.asr.origin+"。"),
        selectedTTS && h("div",null,"试听和朗读的文字会发送至 "+selectedTTS.origin+"。"),
        h("div",null,h("button",{type:"button",className:"dxb-inline",onClick:()=>{stopSample();openSetup(prefs);}},"语音设置"),
          catalog.invalid ? " 请检查主机配置。" : " 服务商、模型和音色库"),
        note && h("div",{role:"status"},note));
    }
    function voiceDiagnostics() {
      const key=speechKey()+".tuning";
      let saved;
      try { saved=JSON.parse(localStorage.getItem(key)); } catch {}
      let peak=0,count=0;
      const info={
        rows:[], sensitive:saved?.sensitive===true, pause:[15,22,32].includes(saved?.pause)?saved.pause:0,
        save() {
          try {localStorage.setItem(key,JSON.stringify({pause:info.pause,sensitive:info.sensitive}));}
          catch {info.trace("配置","仅本次生效");}
        },
        trace(stage,detail) {
          const now=new Date();
          info.rows.unshift(now.toTimeString().slice(0,8)+"."+String(now.getMilliseconds()).padStart(3,"0")+"  "+stage+"  "+detail);
          if(info.rows.length>60) info.rows.pop();
        },
        meter(rms,threshold) {
          peak=Math.max(peak,rms);
          if(++count<8) return;
          info.peak=peak;info.threshold=threshold;info.at=Date.now();
          peak=count=0;
        },
      };
      return info;
    }
    function VoiceDebug({id,info,active,muted,settings}) {
      const [,refresh]=react.useReducer(n=>n+1,0);
      const [copied,note]=react.useState("");
      const [checking,busy]=react.useState(false);
      async function check() {
        busy(true);
        const {trace}=info;
        try {
          const owner=voiceSessions?.binding(id);
          const ui=host("uiSession"), interactions=interactionStore(ui);
          trace("DSH",owner?.session?.prompt && owner.eventSource?.subscribe ?
            "会话发送与回复订阅可用" : "未获取当前会话或回复事件源");
          trace("交互",!interactions?"未发现审批接口":interactions.get(id)?"正在等待审批或回答":
            ("pendingInteractions" in ui?"pendingInteractions":"sessionStatus")+" · 无待处理项");
          trace("设备",window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.AudioWorkletNode ?
            "支持麦克风与音频处理，未申请录音权限" : "当前环境不支持收音");
          const [speech,catalog]=await Promise.all([speechModule(),api("/speech/catalog"),prepareVoice(id,trace,undefined,true)]);
          const opts=speech.preferences(settings,catalog);
          if (opts.front) {
            const config=await api("/speech/settings");
            trace("原生语音",opts.front==="live"?(config.liveReady?"Audio Live 已配置":"请配置北京业务空间和百炼 Key"):
              config.useDshPlan?"复用主机 Token Plan":config.planReady?"已配置套餐密钥":"请配置套餐凭据");
            trace("检查","仅检查本机设置，未连接计费服务");return;
          }
          trace("识别",opts.asr ? catalog.asr?.id===opts.asr ? catalog.asr.model : "所选服务已变更" :
            voiceRemote?"已找到 DSH 本地识别接口":"未发现 DSH 本地识别接口");
          trace("朗读",opts.tts ? [catalog.tts,catalog.localTts].find(s=>s?.id===opts.tts)?.model || "所选服务已变更" :
            "本地音色 "+speech.voices().length+" 个");
          trace("检查","已检查接口和配置，未发送音频或消息");
        } catch {trace("检查","读取本机配置或 DSH 接口失败");}
        finally {busy(false);}
      }
      react.useEffect(()=>{
        if(!active) return;
        const timer=setInterval(refresh,250);
        return ()=>clearInterval(timer);
      },[active]);
      const db=v=>Math.max(-90,Math.round(20*Math.log10(v||.00001)));
      const live=active && !muted && Date.now()-info.at<1200;
      const level=live ? db(info.peak) : -90;
      const label=!active?"未接通":muted?"已静音":!live?"等待麦克风音频帧":
        level+" dBFS · "+(info.threshold?"触发门槛 "+db(info.threshold)+" dBFS":"测量环境音中");
      function change(patch) {Object.assign(info,patch);info.save();refresh();}
      async function copy() {
        try {await navigator.clipboard.writeText([label,...info.rows.slice().reverse()].join("\n"));note("已复制");}
        catch {note("可直接选中下方文字复制");}
      }
      return h("div",{className:"dxb-speech","aria-label":"通话调试"},
        h("div",{className:"dxb-rt-line"},
          h("strong",null,"麦克风"),h("meter",{min:-90,max:0,value:level,"aria-label":"麦克风电平"}),label,
          !settings.front && h("label",null,h("input",{type:"checkbox",checked:info.sensitive,onChange:e=>change({sensitive:e.target.checked})}),"提高灵敏度"),
          !settings.front && h("label",null,"停顿分句",h("select",{value:info.pause,onChange:e=>change({pause:Number(e.target.value)})},
            h("option",{value:0},"自动 · 云端提前识别，保留续说时间"),
            [15,22,32].map(n=>h("option",{key:n,value:n},n*20+" ms"))))),
        h("div",{className:"dxb-rt-line"},
          h("strong",null,"通话日志"),"最近 60 条 · 仅本页内存 · 不含音频和对话原文",
          h("button",{type:"button",className:"dxb-inline",disabled:checking,onClick:check},checking?"检查中":"检查 DSH"),
          h("button",{type:"button",className:"dxb-inline",onClick:copy},"复制日志"),
          h("button",{type:"button",className:"dxb-inline",onClick:()=>{info.rows.length=0;note("");refresh();}},"清空"),copied),
        h("pre",{style:{margin:0,maxHeight:148,overflow:"auto",whiteSpace:"pre-wrap",userSelect:"text",fontSize:12}},
          info.rows.join("\n") || "接通后显示收音、转写、DSH 投递、回复和朗读。说话时电平需高于门槛。"));
    }
    // Mirror InputBar's padded root and centered card. In embedded views the
    // host's percentage cap is relative to the space *inside* the padding.
    function composerSection(className,label,...children) {
      return h("div",{className:"dxb-composer-slot"},
        h("section",{className,"aria-label":label},...children));
    }
    function VoiceDock({workSessionId:id}) {
      watchDirectory();
      const binding=bindingsBySession[id], botId=binding?.botId;
      const [open,setOpen]=react.useState(false);
      const [debug,setDebug]=react.useState(false);
      const [choosing,choose]=react.useState(false);
      const info=react.useMemo(voiceDiagnostics,[id,botId]);
      const [readAloud,setReadAloud]=react.useState(true);
      const [settings,setSettings]=react.useState({});
      const [showSetup,setShowSetup]=react.useState(false);
      const [settingsVersion,refreshSettings]=react.useState(0);
      const [state,set]=react.useState({});
      const client=react.useRef(null);
      const enabled=binding?.realtime && binding.kind!=="task";
      function close() {
        client.current?.stop();
        setOpen(false); set({});
      }
      function begin(read,options=settings) {
        if (!enabled || (client.current && !client.current.signal.aborted)) return;
        if (enrollment) return set({notice:"请先完成声音录入。"});
        choose(false);
        setOpen(true); setReadAloud(read);
        set({phase:"连接中",active:true});
        info.at=0;
        info.trace("通话","正在连接");
        client.current=startVoice({id,botId,readAloud:read,settings:options,tuning:info,trace:info.trace,
          update:patch=>set(old=>({...old,...patch})),
          ended:error=>{
            dispatchSse("voice.active",null);
            setOpen(Boolean(error)); set({error});
          }});
        dispatchSse("voice.active",id);
      }
      react.useEffect(()=>subscribeSse((type,data)=>{
        if (data!==id) return;
        if (type!=="voice.open" && type!=="voice.call") return;
        const options=open ? settings : savedSpeech();
        if (!open) { setSettings(options); setReadAloud(options.read!==false); }
        if (type==="voice.open") { setDebug(true);setOpen(!open);set({}); }
        if (type==="voice.call") begin(open ? readAloud : options.read!==false,options);
      }),[id,botId,enabled,open,readAloud,settings]);
      react.useEffect(()=>subscribeSse((type,data)=>{
        if(type==="speech.saved" && open && !state.active) {
          setSettings(data);setReadAloud(data.read);refreshSettings(n=>n+1);
          set({notice:"语音设置已保存。"});
        }
      }),[open,state.active]);
      react.useEffect(()=>()=>{ close(); client.current=null; },[id,botId,enabled]);
      if (!enabled || !open) return null;
      function button(label,fn,disabled=false) {
        return h("button",{type:"button",className:"dxb-inline",disabled,onClick:fn},label);
      }
      function toggleRead() {
        client.current?.read(!readAloud);
        setReadAloud(!readAloud);
      }
      return composerSection("dxb-voice","语音对话",
        h("div",{className:"dxb-rt-line"},
          h("strong",{"aria-live":"polite",className:state.connectedAt ? "dxb-call-live" : undefined,"data-muted":!!state.muted},
            state.speaking ? (state.phase==="在听" ? "边听边说" : "正在朗读") : state.paused ? (state.muted ? "朗读已暂停，麦克风已静音" : "朗读已暂停，仍在听") : state.sent && state.phase==="聆听中" ? "在听，可以继续说" : state.phase || "语音选项"),
          state.connectedAt && h(CallClock,{start:state.connectedAt}),
          state.native && h("span",null,state.native==="live"?"Audio Live · 按时计费":"Realtime Plus · 千问套餐"),
          state.active && (state.planASR || (state.planTTS && readAloud)) &&
            h("span",{title:"使用千问 Token Plan，消耗套餐额度"},"千问云端 · "+[state.planASR && "识别",state.planTTS && readAloud && "朗读"].filter(Boolean).join("和")),
          !state.active && h("label",null,h("input",{type:"checkbox",checked:readAloud,onChange:e=>setReadAloud(e.target.checked)}),"朗读回复"),
          h("span",{style:{flex:1}}),
          state.paused && button("继续朗读",()=>client.current?.resume()),
          (state.speaking || state.paused) && button("停止朗读",()=>client.current?.interrupt()),
          state.connectedAt && state.matched && button(choosing?"收起名单":"收听对象 · "+state.speakerCount+" 人",()=>choose(!choosing)),
          state.connectedAt && state.focus && !state.matched && h("span",null,"近讲降噪"),
          state.connectedAt && state.focus && !state.muted && button("重测环境音",()=>client.current?.recalibrate(),!state.canMeasure || state.speaking),
          state.connectedAt && button(state.muted ? "取消静音" : "静音",()=>client.current?.mute(!state.muted)),
          state.connectedAt && button(readAloud ? "关闭朗读" : "开启朗读",toggleRead),
          button(debug?"收起调试":"配置与调试",()=>setDebug(!debug)),
          state.active ? h("button",{type:"button",className:"dxb-inline dxb-hangup",onClick:close},h(PhoneGlyph),"挂断") :
            h(Fragment,null,button("开始通话",()=>begin(readAloud)),button("关闭",close))),
        !state.active && !state.error && h("div",null,"接通后直接说话，自动发到本会话，可触发工具和任务。"),
        state.connectedAt && state.matched && choosing && h(MicrophoneSettings,{mode:"speaker",live:true}),
        debug && h(VoiceDebug,{id,info,settings,active:state.active,muted:state.muted}),
        !state.active && h(SpeechSettings,{key:settingsVersion,value:settings,change:setSettings,read:readAloud,openSetup:setShowSetup}),
        showSetup && h(SpeechSetup,{initial:showSetup,onClose:()=>setShowSetup(false)}),
        state.caption && h("div",{className:"dxb-voice-caption"},(state.native ? state.captionRole==="assistant"?"对方 · ":"你 · " : "临时字幕 · ")+state.caption),
        state.error && h("div",{role:"alert"},state.error),
        state.notice && h("div",{role:"status"},state.notice));
    }

    function createFromSession({ workSessionId, dock=false }) {
      const data = watchDirectory();
      const [visible, show] = react.useState(false);
      const [error, fail] = react.useState("");
      const binding = bindingsBySession[workSessionId];
      react.useEffect(()=>{show(false);fail("");},[workSessionId]);
      if (!workSessionId || !!binding?.realtime !== dock) return null;
      if (binding?.kind === "task") return h(sessionTools,{workSessionId});
      return h(Fragment, null,
        !dock && h(sessionTools,{workSessionId,composer:true}),
        binding?.realtime && h(VoiceEntry,{key:"voice:"+workSessionId,id:workSessionId}),
        h("button", {type:"button", className:"dxb-inline","aria-label":"建任务", title:"建任务 · 只关联本次对话，不复制聊天记录", onClick:()=>{fail("");show(true);}},
          h(DockGlyph,{add:true}),h("span",{className:"dxb-action-label"},"建任务")),
        visible && h(NewTaskDialog, {key:"new-task:"+workSessionId, bots:data.bots,workspaces:data.workspaces,source:workSessionId,botId:binding?.botId,
          ws:binding?.kind==="workspace" ? binding.workspaceId : undefined,
          privateChat:binding?.kind === "private",error,onError:fail,onClose:()=>show(false),
          onSaved:({task})=>{show(false);focusPanel({task:task.id});}}));
    }

    // Project only committed task references onto the closing response. Neither
    // text containing a task number nor a fork of the original chat grants a link.
    const turnTasks = {
      kind: "dsh-bots-tasks",
      match(event) {
        const data = event.data;
        if (event.type !== "assistant/message" || data?.interrupted || !Array.isArray(data?.dshBotsTaskIds)) return null;
        return { id: String(data.turn), role: "start" };
      },
      start(_context, match) {
        const { turn, dshBotsTaskIds, dshBotsDeliveryRoundId, dshBotsTaskRefs } = match.event.data;
        const ids = [...new Set(dshBotsTaskIds.filter(id => typeof id === "string" && /^T-\d+$/.test(id)))];
        const roundId = ids.length === 1 ? dshBotsDeliveryRoundId : undefined;
        const value = dshBotsTaskRefs || roundId ? {ids, roundId, refs:dshBotsTaskRefs} : ids;
        return { turn, ids, value };
      },
      buildLocationData(context, scope, previous) {
        if (scope !== "turn" || !context.state?.ids.length) return null;
        if (previous?.value === context.state.value) return previous;
        return { kind: "turn", turn: context.state.turn, key: "dsh-bots-tasks", value: context.state.value };
      },
    };

    function openBoardTask(id) { focusPanel({ task:id }); }

    function TaskLinks({ task, openFile, presented, roundId, snapshot, onTask=openBoardTask }) {
      const [busy, setBusy] = react.useState(false);
      const [error, setError] = react.useState("");
      const [feedback, setFeedback] = react.useState(null);
      async function enter() {
        setBusy(true);
        setError("");
        try {
          if (!await openAnnouncedSession(task.sessionId)) setError("无法打开原会话，请在任务详情中查看。");
        } catch (e) { setError(e.message); }
        finally { setBusy(false); }
      }
      // Older deliveries may have a task link but no native presented row.
      // Use the task record, never a path extracted from the assistant's text.
      const files=openFile && task.deliveryRoundId && task.status!=="canceled" ?
        (task.deliverables || []).filter(f=>f?.path && !presented?.some(p=>p.path===f.path)) : [];
      async function preview(path) {
        setBusy(true);
        setError("");
        try {
          const result=await workspaceFiles.stat(task.conversationId,path,AbortSignal.timeout(3000));
          if (result?.value?.absolutePath!==path) throw Error();
          await openFile(path);
        } catch { setError("文件不可用，请在任务会话中核对。"); }
        finally { setBusy(false); }
      }
      const current = snapshot ? snapshot.review && snapshot.updatedAt === task.updatedAt &&
        snapshot.roundId === (task.deliveryRoundId || null) : roundId && task.deliveryRoundId === roundId;
      const canReview = current && task.status === "in_review" && !task.activeRoundId &&
        !task.waitingUser && !task.sourceRoomId && !task.pendingDispatch;
      const acceptLabel = task.humanReview || task.goalReview?.decision === "manual" ? "确认验收" : "标记完成";
      async function decide(action) {
        if (busy || !canReview || (action === "reply" && !feedback?.trim())) return;
        setBusy(true);
        setError("");
        try {
          await api("/tasks/"+task.id+"/review",{method:"POST",body:{action,text:feedback?.trim(),expectedUpdatedAt:task.updatedAt}});
          setFeedback(null);
          await refreshDirectory();
        } catch (e) { setError(e.message); }
        finally { setBusy(false); }
      }
      const fileButtons=files.map(file=>{
        const name=file.path.split(/[\\/]/).pop();
        return h("button",{type:"button",className:"dxb-inline",key:file.path,disabled:busy,
          title:name,"aria-label":"预览 "+name,onClick:()=>preview(file.path)},
          files.length===1?"预览文件":name);
      });
      return h("div", { className: "dxb-turn-actions" },
        h("button", { type: "button", className: "dxb-inline", onClick: () => onTask(task.id),
          "aria-label": "查看任务 " + task.id }, "查看任务"),
        task.sessionId && h("button", { type: "button", className: "dxb-inline", onClick: enter, disabled: busy,
          "aria-label": "进入对话 " + task.id }, busy ? "正在打开…" : "进入对话"),
        files.length>1 ? h("details",null,h("summary",null,"预览文件 · "+files.length),fileButtons) : fileButtons[0],
        canReview && feedback === null && h("button",{type:"button",className:"dxb-inline",disabled:busy,
          "aria-label":"退回修改 "+task.id,onClick:()=>setFeedback("")},"退回修改"),
        canReview && feedback === null && h("button", { type:"button", className:"dxb-inline", disabled:busy, onClick:()=>decide("accept"),
          "aria-label":acceptLabel+" "+task.id, title:"验收本轮交付并标记完成" }, acceptLabel),
        canReview && feedback !== null && h("div",{className:"dxb-turn-feedback"},
          h("textarea",{"aria-label":"修改要求 "+task.id,placeholder:"写下需要修改的地方…",maxLength:4000,
            value:feedback,disabled:busy,onChange:e=>setFeedback(e.target.value)}),
          h("small",null,"退回待办并记录要求，不会自动重新派发。"),
          h("div",{className:"dxb-flex"},
            h("button",{type:"button",className:"dxb-inline",disabled:busy,onClick:()=>setFeedback(null)},"取消"),
            h("button",{type:"button",className:"dxb-inline",disabled:busy||!feedback.trim(),onClick:()=>decide("reply")},"确认退回"))),
        error && h("span", { role: "alert" }, error));
    }

    function TurnTaskCards({ turn, workSessionId, openFile }) {
      const links = turn.data.get("dsh-bots-tasks");
      const ids = Array.isArray(links) ? links : links?.ids;
      const roundId = workSessionId && !workSessionId.startsWith("room:") ? links?.roundId : undefined;
      const presented=turn.data.get("deliverables")?.presented;
      return ids?.length ? h(LinkedTasks, { ids, workSessionId, openFile, presented, roundId, refs:links?.refs }) : null;
    }

    function requestTasks(task, tasks) {
      if (!task.batchId || !task.conversationId) return [];
      return tasks.filter(t => t.batchId === task.batchId && t.conversationId === task.conversationId)
        .sort((a,b) => a.id.localeCompare(b.id));
    }
    function taskStateLabel(t) {
      if (t.pendingDispatch?.queueId) return "已排队，等待执行名额";
      return t.waitingUser ? "等你确认" : t.afterTask ? "等待 " + t.afterTask.id + " 交回" : STATUS_LABEL[t.status] || t.status;
    }
    function batchProgress(tasks) {
      const counts = new Map();
      for (const task of tasks) {
        const label = taskStateLabel(task);
        counts.set(label, (counts.get(label) || 0) + 1);
      }
      return Array.from(counts, ([label,count]) => count + " 项" + label).join(" · ");
    }
    function RelatedTasks({ task, tasks, onTask=openBoardTask }) {
      const peers = requestTasks(task, tasks).filter(t => t.id !== task.id);
      if (!peers.length) return null;
      return h("details", { className:"dxb-related" },
        h("summary", null, "同一请求的其他任务 · " + batchProgress(peers)),
        peers.map(t => h("button", { type:"button", key:t.id, title:t.title, onClick:()=>onTask(t.id) },
          h("span", null, t.title),
          h("span", {className:"dxb-turn-state " + (t.waitingUser ? "waiting" : t.status)}, taskStateLabel(t)),
          h("span", {"aria-hidden":true}, "›"))));
    }

    function LinkedTasks({ ids, workSessionId, openFile, presented, roundId, refs }) {
      const data = watchDirectory();
      const [expanded, setExpanded] = react.useState(false);
      const privateChat = workSessionId && !workSessionId.startsWith("room:");
      const snapshotFor = id => privateChat && refs?.[id]?.sessionId === workSessionId ? refs[id] : undefined;
      const tasks = ids.map(id => data.tasks.find(t => t.id === id && workSessionId && !t.sourceRoomId &&
        (t.conversationId === workSessionId || (!t.conversationId && snapshotFor(id) &&
          (!t.sourceSessionId || t.sourceSessionId === workSessionId))))).filter(Boolean);
      if (!tasks.length) return null;
      const visible = expanded ? tasks : tasks.slice(0, 3);
      const cards = visible.map(task => {
        const who = task.assignee?.kind==="human" ? "本人" : botsById[task.assignee?.id]?.name;
        const state = task.waitingUser ? "waiting" : task.status;
        return h("article", { className: "dxb-turn-task", key: task.id, "aria-label": task.id + " " + task.title },
          h("div", { className: "dxb-turn-copy" },
            h("strong", null, task.title),
            h("div", { className: "dxb-turn-meta" },
              h("span", { className: "dxb-turn-state " + state }, taskStateLabel(task)),
              who && h("span", null, who),
              h("span", null, task.id)),
            task.status === "in_review" && snapshotFor(task.id)?.review && task.result &&
              h("div",{className:"dxb-turn-summary"},task.result.slice(0,500)+(task.result.length>500?"…":"")),
            task.status === "in_review" && task.goalReview?.reason && h("small",null,task.goalReview.reason)),
          h(TaskLinks, { task, presented, roundId, snapshot:snapshotFor(task.id),
            openFile:privateChat && task.conversationId === workSessionId ? openFile : undefined }));
      });
      const group = tasks.length > 1 && tasks[0].batchId && tasks.every(t => t.batchId === tasks[0].batchId)
        && requestTasks(tasks[0], data.tasks).length === tasks.length;
      return h("section", { className: "dxb-turn-tasks" + (group ? " dxb-turn-group" : ""), "aria-label": "回复关联的任务" },
        ...(group ? [h("div",{className:"dxb-batch-caption"},h("strong",null,"本次请求 · " + tasks.length + " 项任务"),batchProgress(tasks))] : []),
        cards,
        tasks.length === 1 && tasks[0].batchId && h(RelatedTasks, {task:tasks[0], tasks:data.tasks}),
        tasks.length > 3 && h("button", { type: "button", className: "dxb-turn-more",
        "aria-expanded": expanded, onClick: () => setExpanded(!expanded) },
        expanded ? "收起任务" : "展开其余 " + (tasks.length - 3) + " 项任务"));
    }

    function elapsedWork(ms) {
      const sec = Math.max(0,Math.floor(ms/1000));
      return sec < 60 ? sec+" 秒" : Math.floor(sec/60)+" 分 "+sec%60+" 秒";
    }
    function WorkClock({startedAt}) {
      const [,tick] = react.useReducer(n=>n+1,0);
      react.useEffect(()=>{const timer=setInterval(tick,1000); return ()=>clearInterval(timer);},[]);
      return h("small",null,elapsedWork(Date.now()-startedAt));
    }
    function TraceGlyph({kind,size=14}) {
      const paths = {
        search:"M13 7.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 1 1 11 0M11.5 11.5 15 15",
        code:"m5 4-4 4 4 4m6-8 4 4-4 4M9.5 2l-3 12",
        file:"M3 1.5h6l4 4v9H3zM9 2v4h4M5.5 9h5M5.5 11.5h3",
        web:"M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0M2 8h12M8 1.5C4 5 4 11 8 14.5 12 11 12 5 8 1.5Z",
        tool:"M9 2a4 4 0 0 0-4.5 5L1 10.5l4.5 4.5L9 11.5a4 4 0 0 0 5-5l-3 3L7 5.5z",
        success:"m2.5 8 3.4 3.4 7.6-7.2",error:"M8 2.5v6M8 12v.5",stopped:"M4 4h8v8H4z",
        chevron:"m6 3 5 5-5 5",copy:"M6 5.5h8V14H6zM10 3V1.5H2V10h1.5",
        running:"M14 8a6 6 0 1 1-6-6",activity:"M2 8h3l2-5 3 10 2-5h2",
        bot:"M8 1v3M4 4h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM5.5 8v2M10.5 8v2M1 8v2M15 8v2",
      };
      return h("svg",{width:size,height:size,viewBox:"0 0 16 16",fill:"none",stroke:"currentColor",
        strokeWidth:1.4,strokeLinecap:"round",strokeLinejoin:"round",className:"dxb-trace-"+kind,"aria-hidden":true},
        h("path",{d:paths[kind]}));
    }
    function TraceBlock({title,text,empty}) {
      const [notice,setNotice]=react.useState("");
      react.useEffect(()=>{
        if (!notice) return;
        const timer=setTimeout(()=>setNotice(""),1800);
        return ()=>clearTimeout(timer);
      },[notice]);
      async function copy() {
        try { await navigator.clipboard.writeText(text); setNotice("已复制"); }
        catch { setNotice("请手动复制"); }
      }
      return h("div",{className:"dxb-trace-block"},
        h("div",{className:"dxb-trace-caption"},title,
          text && h("button",{type:"button","aria-label":"复制"+title,onClick:copy},
            h(TraceGlyph,{kind:notice==="已复制"?"success":"copy",size:13}),notice||"复制")),
        text ? h("pre",{tabIndex:0},text) : h("div",{className:"dxb-trace-hint"},empty));
    }
    function ToolDetail({call,workSessionId}) {
      const [detail,setDetail]=react.useState(null);
      const [retry,refresh]=react.useReducer(n=>n+1,0);
      const [stopping,setStopping]=react.useState(false);
      const [error,setError]=react.useState("");
      async function stop() {
        if (stopping) return;
        setStopping(true);
        setError("");
        try {
          await api("/realtime/tool/stop",{method:"POST",body:{conversationId:workSessionId,jobId:call.jobId,id:call.id}});
        } catch (err) {
          setStopping(false);
          setError(err.message || "停止失败，请重试。");
        } finally { refreshDirectory().catch(()=>{}); }
      }
      react.useEffect(()=>{
        const ctrl=new AbortController();
        const query=new URLSearchParams({conversationId:workSessionId,id:call.id});
        api("/realtime/tool-detail?"+query,{signal:ctrl.signal}).then(data=>{
          if (!ctrl.signal.aborted) setDetail(data);
        }).catch(e=>{if (!ctrl.signal.aborted) setDetail({error:e.message});});
        return ()=>ctrl.abort();
      },[call.id,call.status,workSessionId,retry]);
      return h("div",{className:call.noteId?"dxb-narration":"dxb-trace-detail"},
        call.noteId ? h("header",null,h(TraceGlyph,{kind:"bot"}),"助手",
          h("time",null,new Date(call.at).toLocaleTimeString([],{hour12:false,hour:"2-digit",minute:"2-digit"}))) :
          h("small",null,call.source,call.taskId && " · "+call.taskId," · "+new Date(call.startedAt).toLocaleTimeString([],{hour12:false}),
            call.elapsed!=null && " · "+(call.elapsed<1000?call.elapsed+" ms":(call.elapsed/1000).toFixed(1)+" s")),
        call.jobId && h("small",null,"后台任务 "+call.jobId,
          call.status==="background" && h(Fragment,null," ",
            h("button",{type:"button",className:"dxb-inline",onClick:refresh},"刷新输出")," ",
            h("button",{type:"button",className:"dxb-inline",disabled:stopping,onClick:stop},stopping?"停止中…":"停止后台工具"),
            error && h("span",{role:"alert"},error))),
        !detail ? h("div",{className:"dxb-trace-block"},call.noteId?"正在读取过程说明…":"正在读取调用记录…") :
        detail.error ? h("div",{role:"alert",className:"dxb-trace-block"},detail.error," ",
          h("button",{type:"button",onClick:refresh},"重试")) :
        call.noteId ? h("div",{className:"dxb-note-text"},detail.result) :
        h(Fragment,null,
          h(TraceBlock,{title:"调用参数",text:detail.args,empty:"无参数"}),
          h(TraceBlock,{title:detail.status==="error"?"错误信息":"返回结果",text:detail.result,
            empty:detail.status==="running"?"等待工具返回…":detail.status==="stopped"?"已停止等待":"未返回文本内容"})));
    }
    function ToolTraceRow({call,workSessionId,receipt}) {
      const [open,setOpen]=react.useState(false);
      const kind=/search|glob|grep/.test(call.name)?"search":/^(aif_|browser|web)/.test(call.name)?"web":
        /read|file|write|edit/.test(call.name)?"file":/bash|shell|pwsh|exec|code/.test(call.name)?"code":"tool";
      const state={running:"正在调用",background:"后台运行中",success:"已调用",error:"调用失败",stopped:"已停止"}[call.status];
      const source=call.source+(call.taskId?" · "+call.taskId:"");
      const time=new Date(call.startedAt).toLocaleTimeString([],{hour12:false});
      const action={grep:"搜索内容",glob:"查找文件",read_file:"读取文件",write_file:"写入文件",
        edit_file:"编辑文件",pwsh:"执行命令",bash:"执行命令",web_search:"搜索网页"}[call.name];
      const label=typeof action==="string" && (call.status==="running" || call.status==="success")
        ? (call.status==="running"?"正在":"已")+action+" · "+call.name : state+" "+call.name;
      const text=label+(receipt?" · "+receipt:"");
      return h("div",null,
        h("button",{type:"button",className:"dxb-tool-row","aria-expanded":open,"data-status":call.status,
          title:time+" · "+source,"aria-label":text+" · "+source,onClick:()=>setOpen(v=>!v)},
          h(TraceGlyph,{kind:call.status==="success"?kind:call.status==="background"?"running":call.status}),h("span",null,text),
          (call.status==="running" || call.status==="background") && h(WorkClock,{startedAt:call.startedAt}),
          h(TraceGlyph,{kind:"chevron",size:12})),
        open && h(ToolDetail,{call,workSessionId}));
    }
    function activityEvents({calls=[],recent=[],running=[]}) {
      // Match receipts by ID even for parallel calls of the same tool.
      const tools=new Map(calls.map(call=>[call.id,{key:call.id,call,at:call.startedAt,order:call.order}]));
      const events=[...tools.values()];
      for (const row of [...recent].reverse().concat(running)) {
        const tool=tools.get(row.id);
        if (tool) {
          if (row.receipt && !["收到回执","已返回","调用失败","失败","已中断"].includes(row.receipt))
            tool.receipt=row.receipt;
          continue;
        }
        const at=row.startedAt ?? row.at;
        events.push({key:row.id || row.noteId || row.order || at+"-"+events.length,at,order:row.order,row});
      }
      events.sort((a,b)=>a.at-b.at || (a.order||0)-(b.order||0));
      // Work snapshots announce the tool immediately before its trace starts.
      return events.filter(({row},i)=>!row?.toolStart || events[i+1]?.call?.name!==row.toolStart);
    }
    function ActivityFeed({activity,workSessionId}) {
      const events=activityEvents(activity);
      if (!events.length) return null;
      return h("div",{className:"dxb-trace",role:"log","aria-label":"运行事件"},
        events.map(({key,call,row,receipt,at})=>{
          if (call) return h(ToolTraceRow,{key,call,receipt,workSessionId});
          if (row.noteId) return h(ToolDetail,{key,call:{...row,id:row.noteId},workSessionId});
          const active=row.startedAt!=null && row.elapsed==null;
          const time=new Date(at).toLocaleTimeString([],{hour12:false});
          return h("div",{key,className:"dxb-activity-log","data-status":active?"running":undefined,
            title:[time,row.title].filter(Boolean).join(" · ")},
            h(TraceGlyph,{kind:active?"running":"activity"}),
            h("span",null,row.label),active && h(WorkClock,{startedAt:at}));
        }));
    }
    function ActivityDock({open,activity,workSessionId,reviewOpen,children}) {
      const dock=react.useRef(null),follow=react.useRef(true);
      react.useLayoutEffect(()=>{
        const el=dock.current;
        if (!open || !el) return;
        follow.current=true;
        const bottom=()=>{
          if (el.scrollHeight<=el.clientHeight) follow.current=true;
          if (follow.current) el.scrollTop=el.scrollHeight;
        };
        bottom();
        // Narration and expanded details load independently of the SSE frame.
        const resize=new ResizeObserver(bottom);
        resize.observe(el);
        resize.observe(el.firstElementChild);
        return ()=>resize.disconnect();
      },[open,reviewOpen]);
      return h("div",{className:"dxb-rt-dock",hidden:!open,ref:dock,
        onScroll:e=>{
          const el=e.currentTarget;
          follow.current=el.scrollHeight-el.clientHeight-el.scrollTop<12;
        },
        onClickCapture:e=>{
          const button=e.target.closest('button[aria-expanded]');
          if (!button) return;
          const el=e.currentTarget;
          // Keep the selected row in view while opening older details.
          if (button.getAttribute("aria-expanded")==="false") {
            if (el.getBoundingClientRect().bottom-button.getBoundingClientRect().bottom>20) follow.current=false;
          } else {
            requestAnimationFrame(()=>{follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<12;});
          }
        }},
        h("div",null,open && activity && h(ActivityFeed,{activity,workSessionId}),children));
    }
    function QueueInput({workSessionId,loopId,items,close}) {
      const [draft,setDraft]=react.useState("");
      const [error,setError]=react.useState("");
      const [busy,setBusy]=react.useState(false);
      async function send(removeId) {
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          await api("/realtime/loop/queue",{method:"POST",body:{conversationId:workSessionId,loopId,text:draft,removeId}});
          if (!removeId) setDraft("");
        } catch (e) {setError(e.message);}
        finally {setBusy(false);}
      }
      return h("div",{style:{padding:"6px"}},
        ...items.map(item=>h("div",{key:item.id,style:{overflowWrap:"anywhere"}},
          "待发送 · "+item.text," ",h("button",{type:"button",className:"dxb-inline",disabled:busy,onClick:()=>send(item.id)},"撤回"))),
        h("form",{style:{display:"flex",gap:6},onSubmit:e=>{e.preventDefault();send();}},
          h("input",{className:"dxb-input",style:{flex:1,minWidth:0},value:draft,maxLength:12000,
            disabled:busy,placeholder:"下一步再发送，不打断当前工作",onChange:e=>setDraft(e.target.value)}),
          h("button",{type:"submit",className:"dxb-btn",disabled:busy || !draft.trim()},"加入队列"),
          h("button",{type:"button",className:"dxb-inline",onClick:close},"收起")),
        error && h("span",{role:"alert"},error));
    }
    function LoopStopButton({workSessionId,loopId}) {
      const [busy,setBusy]=react.useState(false);
      const [error,setError]=react.useState("");
      async function stop() {
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          await api("/realtime/loop/stop",{method:"POST",body:{conversationId:workSessionId,loopId}});
        } catch (err) {
          setError(err.message || "停止失败，请重试。");
        } finally {
          setBusy(false);
          refreshDirectory().catch(()=>{});
        }
      }
      return h(react.Fragment,null,
        error && h("span",{role:"alert"},error),
        h("button",{type:"button",className:"dxb-inline dxb-loop-stop",disabled:busy,
          "aria-label":"停止本轮",title:"停止当前推理和工具调用，不取消已派发的独立任务",onClick:stop},
          h("svg",{width:14,height:14,viewBox:"0 0 16 16","aria-hidden":true},
            h("rect",{x:3,y:3,width:10,height:10,rx:2,fill:"currentColor"})),
          h("span",{className:"dxb-action-label"},busy?"停止中…":"停止本轮")));
    }
    function ActivityBar({activity,work,tasks,waiting,queued,connected,workSessionId,review,children}) {
      const {open,toggle}=useRunPanel(workSessionId);
      const [reviewOpen,setReviewOpen]=react.useState(false);
      const [queueLoop,setQueueLoop]=react.useState(null);
      const queueOpen=!!activity?.loopId && activity.loopId===queueLoop;
      const running=activity?.running || [];
      const slow=work.filter(r=>r.kind==="analysis").length;
      const supervising=running.filter(r=>r.label?.startsWith("Slow ·")).length;
      const foreground=running.length-supervising;
      const counts=[foreground && "前台 "+foreground,supervising && "Slow 主管 "+supervising,slow && "Slow 分析 "+slow,
        work.length>slow && "工具操作 "+(work.length-slow),tasks && "执行任务 "+tasks,
        queued && "待执行 "+queued,waiting && "待处理 "+waiting].filter(Boolean);
      const background=activity?.calls?.filter(c=>c.status==="background").length || 0;
      if (activity?.waitingForJobs) {
        const time=activity.jobReviewAt && new Date(activity.jobReviewAt).toLocaleTimeString("zh-CN",{hour12:false});
        counts.unshift(time ? "等待后台结果 · "+time+" 复核" : "等待后台结果");
      }
      if (background) counts.push("后台工具 "+background);
      const pendingTools=(activity?.calls?.filter(c=>c.status==="running").length || 0)+background;
      const busy=!!activity?.loopId || running.length+work.length+tasks+pendingTools>0;
      if (activity?.loopId && !running.length && !pendingTools) counts.unshift("实时对话");
      return h("div",{className:"dxb-activity","data-busy":busy},
        h("div",{className:"dxb-run-bar"},
          h("div",{className:"dxb-run-info"},h(RunPanelButton,{workSessionId}),
            (counts.length>0 || !review.length) && h("span",{role:"status"},
              [busy && "处理中",...counts].filter(Boolean).join(" · ")||"空闲"),
            review.length>0 && h("button",{type:"button",className:"dxb-inline dxb-review-toggle",
              "aria-expanded":open && reviewOpen,onClick:()=>{
                if(!open) toggle();
                setReviewOpen(!open || !reviewOpen);
              }},"待验收 "+review.length,open && reviewOpen?"▴":"▾"),
            !connected && h("small",null,"同步中")),
          h("div",{className:"dxb-run-actions"},
            activity?.loopId && h("button",{type:"button",className:"dxb-inline","aria-expanded":queueOpen,
              title:"下一步再发送",onClick:()=>setQueueLoop(queueOpen?null:activity.loopId)},
              activity.queued?.length ? "待发 "+activity.queued.length : "排队"),
            activity?.loopId && h(LoopStopButton,{key:activity.loopId,workSessionId,loopId:activity.loopId}),
            h(createFromSession,{workSessionId,dock:true}))),
        queueOpen && h(QueueInput,{workSessionId,loopId:activity.loopId,items:activity.queued||[],close:()=>setQueueLoop(null)}),
        h(ActivityDock,{key:workSessionId,open,activity,workSessionId,reviewOpen},children,reviewOpen && review));
    }
    function RealtimeTaskStrip({ workSessionId }) {
      const data = watchDirectory();
      const ui = host("uiSession");
      const status = react.useMemo(()=>interactionStore(ui),[ui]);
      const [, tick] = react.useReducer(n => n + 1, 0);
      const [live, update] = react.useState({});
      const [workFrame, setWorkFrame] = react.useState(null);
      react.useEffect(() => status?.subscribe?.(() => tick()), [status]);
      react.useEffect(() => subscribeSse((event, frame) => {
        if (event === "realtime.disconnected") tick();
        if (event === "realtime.work" && frame?.sessionId === workSessionId) setWorkFrame(frame);
        if (event === "realtime.reconnected") {
          setWorkFrame(old => old?.activity?.updatedAt > (directory.realtimeActivity?.[workSessionId]?.updatedAt || 0) &&
            directory.realtimeActivity?.[workSessionId] ? old : null);
          tick();
        }
        if (event !== "realtime.task_progress" || frame?.conversationId !== workSessionId) return;
        update(old => ({ ...old, [frame.taskId]: frame }));
        // A background chat skips general state refreshes, but task controls
        // must follow the lifecycle even while the tab is hidden.
        if (frame.stage === "approval_pending" || ["task.started", "task.completed", "task.failed",
            "task.canceled", "task.waiting_user", "task.steered"].includes(frame.eventType)) {
          refreshDirectory().catch(() => {});
        }
      }), [workSessionId]);
      if (!bindingsBySession[workSessionId]?.realtime) return null;
      const related = data.tasks.filter(t => t.conversationId === workSessionId && !["done", "canceled"].includes(t.status));
      const saved=data.realtimeActivity?.[workSessionId];
      const fresh=workFrame?.sessionId===workSessionId && (!saved || workFrame.activity?.updatedAt>=saved.updatedAt);
      const work = fresh ? workFrame.rows : data.realtimeWork?.[workSessionId] || [];
      const pending = t => {
        const item = status?.get(t.sessionId);
        return t.activeRoundId && item?.kind === "approval" && item.sessionId === t.sessionId && item.answerable ? item : null;
      };
      const rank = t => pending(t) ? 0 : t.waitingUser ? 1 : t.status === "blocked" ? 2 : 3;
      related.sort((a,b) => rank(a)-rank(b) || byPriority(a,b) || a.id.localeCompare(b.id));
      const frames = data.realtimeProgress?.[workSessionId] || [];
      const row = task => h(RealtimeTaskRow, {
        key:task.id, task, status, approval:pending(task),
        frame:live[task.id] || frames.find(f => f.taskId === task.id)
      });
      const attention = related.filter(t => rank(t) < 3);
      const review = related.filter(t => rank(t) === 3 && !t.activeRoundId && t.status === "in_review");
      const background = related.filter(t => rank(t) === 3 && !review.includes(t));
      const ongoing = [...work.map(item => h(TemporaryWorkRow, { key:item.id, item, workSessionId })), ...background.map(row)];
      return composerSection("dxb-run-panel","本对话的运行状态",
        h(ActivityBar,{workSessionId,activity:fresh?workFrame.activity:saved,work,connected:sseConnected,
          tasks:background.filter(t=>t.activeRoundId).length,queued:background.filter(t=>!t.activeRoundId).length,
          waiting:attention.length,review:review.map(row)},
        attention.map(row),ongoing));
    }

    function SceneButton({ open, toggle, label, item, workSessionId, task }) {
      function inspect() {
        toggle(!open);
        if (open || item?.kind === "operation") return;
        const ref = item ? {conversationId:workSessionId,kind:"analysis",id:item.id,revision:item.revision}
          : {conversationId:task.conversationId,kind:"task",id:task.id,revision:task.taskRevision || 1,round:task.activeRoundId};
        if (task?.sourceRoomId && !ref.conversationId?.startsWith("room:" + task.sourceRoomId + ":")) return;
        if (ref.conversationId) api("/realtime/focus",{method:"POST",body:ref}).catch(()=>refreshDirectory().catch(()=>{}));
      }
      return h("button", {type:"button", className:"dxb-inline", "aria-expanded":open,
        "aria-label":(open ? "收起现场 " : "查看现场 ") + label, onClick:inspect}, open ? "收起现场" : "查看现场");
    }

    function WorkScene({item, task, frame, onTask}) {
      const clock = at => new Date(at).toLocaleTimeString([], {hour12:false});
      const line = (key,name,value) => value && h("div", {key}, h("small",null,name), h("span",null,value));
      if (item) {
        const from = item.origin?.seq ? "群消息 #" + item.origin.seq : item.origin?.turn ? "第 " + item.origin.turn + " 轮对话" : "";
        return h("section", {className:"dxb-scene", "aria-label":"当前工作现场"},
          line("start", item.revision > 1 ? "本次调整" : "开始时间", [clock(item.startedAt),from].filter(Boolean).join(" · ")),
          line("request", "原问题", item.request || item.title),
          item.changes?.map((note,i)=>line("change"+i,"补充要求",note)),
          line("tools", "此前调用", item.tools?.join(" → ")),
          line("state", "当前状态", item.planning === "execute" ? "正在匹配执行方，确认分工后会按原要求派发。" :
            item.planning === "suggest" ? "正在比较可用成员和技能，只给分工建议。" : item.stage === "thinking" && item.kind !== "analysis" ? "正在整理已有结果，判断是否还需要下一步。" :
            item.kind === "analysis" && !item.tool ? "正在分析已有信息，本次分析不会执行命令或修改文件。" :
            "正在调用 " + item.tool + "，等待返回结果。"));
      }
      const current = task.activeRoundId && frame?.conversationId === task.conversationId && frame.taskId === task.id &&
        frame.executionId === task.activeRoundId && frame.taskRevision === (task.taskRevision || 1);
      const recent = current && frame.recent || [];
      return h("section", {className:"dxb-scene", "aria-label":"任务现场 " + task.id},
        line("title", "目标", task.goal || task.title),
        task.previousTaskId && line("previous", "前一项", task.previousTaskId),
        task.goalReview && line("review", "目标复核", task.goalReview.reason),
        task.activeRoundId && task.plan?.roundId === task.activeRoundId && task.plan.steps.map((step,i) =>
          line("step"+i, ({completed:"已完成",in_progress:"进行中",pending:"待开始"})[step.status], step.content)),
        task.supplements?.slice(-3).map((note,i)=>line("note"+i,"补充要求",note.text?.slice(0,240))),
        recent.map((entry,i)=>line("event"+i,clock(entry.at),entry.text)),
        line("status", "当前状态", task.waitingUser?.question || (current && frame.stage === "approval_pending" && frame.message) ||
          taskStateLabel(task)),
        !task.activeRoundId && task.result && line("result","执行摘要",String(task.result).slice(0,300)),
        !recent.length && task.activeRoundId && line("empty","最近活动","暂时没有可显示的操作记录。"),
        task.sessionId && h(TaskLinks,{task,onTask}));
    }

    function TemporaryWorkRow({ item, workSessionId, owner, onFeedback }) {
      const [open, toggle] = react.useState(false);
      const [busy, setBusy] = react.useState(false);
      const [error, fail] = react.useState("");
      const analysis = item.kind === "analysis";
      const name = (analysis ? "Slow 分析 " : "操作 ") + item.number;
      const stage = item.stage==="preparing" ? "准备上下文" : item.stage==="subagent" ? "子会话分析中" :
        item.stage==="returning" ? "等待回传" : item.stage==="thinking" ? (analysis?"分析中":"Fast 整理回执") :
        item.tool ? "调用 "+item.tool+" · 等待返回" : item.planning ? "正在分工" : "启动中";
      async function stop() {
        setBusy(true);
        try {
          await api("/realtime/analysis/stop", { method:"POST",
            body:{ conversationId:workSessionId, id:item.id, revision:item.revision } });
        } catch (e) { fail(e.message); }
        finally { setBusy(false); refreshDirectory().catch(()=>{}); }
      }
      return h("div", {className:"dxb-rt-row"},
        h("div", {className:"dxb-rt-line"},
          h("span", {title:item.title}, (owner ? owner + " · " : "") + name + " · " + item.title),
          item.latest && h("span", null, "最新补充 · " + item.latest),
          h("strong", null, stage),
          item.model && h("span",{title:item.model},item.model),
          h(WorkClock,{startedAt:item.startedAt}),
          h(SceneButton, {open,toggle,label:name,item,workSessionId}),
          analysis && onFeedback && h("button",{type:"button",className:"dxb-inline",onClick:onFeedback}, "补充"),
          h("button",{type:"button",className:"dxb-inline",disabled:busy,
            "aria-label":"停止" + name, onClick:stop}, "停止")),
        open && h(WorkScene,{item}),
        error && h("span",{role:"alert"},error));
    }

    function RealtimeTaskRow({task, frame, status, approval}) {
      const [open, toggle] = react.useState(false);
      const [busy, setBusy] = react.useState(false);
      const [error, fail] = react.useState("");
      const waiting = task.waitingUser;
      const active = !!task.activeRoundId;
      const current = active && frame?.executionId === task.activeRoundId && frame.taskRevision === (task.taskRevision || 1);
      const label = approval ? "等待审批" : waiting?.question || (current && frame.message) || taskStateLabel(task);
      async function act(path, body) {
        setBusy(true); fail("");
        try {
          await api("/tasks/" + task.id + path, { method:"POST", body });
          await refreshDirectory();
        } catch (e) { fail(e.message); }
        finally { setBusy(false); }
      }
      return h("div", {className:"dxb-rt-row"},
        h("div", {className:"dxb-rt-line"},
          h("button", {type:"button", className:"dxb-inline", title:task.title, onClick:()=>focusPanel({task:task.id})},
            task.id + " · " + task.title),
          priorityRank(task)>1 && h("strong", null, PRIORITY_LABEL[task.priority]),
          h("span", {title:label}, label),
          !approval && waiting?.options?.map((opt,i) => h("button", {
            key:i, type:"button", className:"dxb-inline", disabled:busy, onClick:()=>act("/steer",{note:opt,questionId:waiting.id})
          },(i+1) + ". " + opt)),
          h(SceneButton,{open,toggle,label:task.id,task}),
          !open && task.sessionId && h("button",{type:"button",className:"dxb-inline",onClick:()=>openAnnouncedSession(task.sessionId).catch(e=>fail(e.message))},"任务会话"),
          active && !approval && h("button", {type:"button",className:"dxb-inline",disabled:busy,
            "aria-label":"停止本轮 "+task.id, onClick:()=>act("/stop")}, "停止")),
        open && h(WorkScene,{task,frame}),
        approval && h(InlineApproval,{key:approval.key + task.activeRoundId, task, approval, status}),
        error && h("span",{role:"alert"},error));
    }

    function InlineApproval({task, approval, status}) {
      const [detail, setDetail] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const [error, fail] = react.useState("");
      const url = "/realtime/approval?" + new URLSearchParams({
        taskId:task.id, roundId:task.activeRoundId, conversationId:task.conversationId,
        sessionId:task.sessionId, callId:approval.callId || ""
      });
      react.useEffect(() => {
        let active = true;
        api(url).then(data => { if (active && data.tool === approval.toolName) setDetail(data); })
          .catch(() => { if (active) fail("请在任务会话核对审批详情。"); });
        return () => { active = false; };
      }, [url, approval]);
      async function answer(outcome) {
        if (busy || !detail || !approval.answerable) return;
        setBusy(true);
        try {
          const latest = await api(url);
          if (latest.requestId !== detail.requestId || latest.args !== detail.args || latest.tool !== detail.tool ||
              status?.get(task.sessionId) !== approval || !approval.answerable) {
            throw new Error("审批已更新，请在任务会话中核对。");
          }
          await approval.answer(outcome);
        } catch (e) { fail(e.message); setBusy(false); }
      }
      return h("div", {className:"dxb-rt-approval", role:"group", "aria-label":task.id+" 审批"},
        h("strong",null,approval.toolName), " · ", approval.reason || "请求执行工具",
        detail && h("pre",null,detail.args),
        error ? h("span",{role:"alert"},error) : detail && h("div",{className:"dxb-rt-line"},
          h("button",{type:"button",className:"dxb-inline",disabled:busy,onClick:()=>answer("rejected")},"拒绝 "+task.id),
          h("button",{type:"button",className:"dxb-inline",disabled:busy,onClick:()=>answer("allowed-once")},"允许一次 "+task.id)));
    }

    function refreshDirectory() {
      return api("/state").then(data => {publishDirectory(data);return data;});
    }

    function workspaceBotLabel(bot) {
      const engine = bot.runtime?.label || bot.runtime?.agentId || "ACP";
      return bot.name+(bot.isOrchestrator?" · 主控":"")+(isAcpBot(bot)?" · "+engine:isRealtimeBot(bot)?" · 实时":"");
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
      else if (isRealtimeBot(bot)) parts.push("实时");
      else parts.push("DSH");
      return parts.join(" · ");
    }

    function botSummaryLine(bot) {
      var parts = [];
      if (bot.isOrchestrator) parts.push("主控");
      if (isAcpBot(bot)) parts.push(bot.runtime?.label || bot.runtime?.agentId || "ACP");
      else if (isRealtimeBot(bot)) parts.push(runtimeLabel(bot));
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
        var engine = isAcpBot(bot)
          ? String(bot.runtime?.label || bot.runtime?.agentId || "acp").toLowerCase()
          : isRealtimeBot(bot)
            ? (bot.runtime.realtimeMode === "native" ? "realtime 实时 DSH Loop" : "realtime 实时 Fast + Slow")
            : "dsh";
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
        {id:"new-room",label:"新建群聊",run:()=>focusPanel({newRoom:true,ws:String(workspaceId)})},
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
        h("span",{className:"dxb-between"},h("strong",null,t.title),h("small",{className:"dxb-status "+t.status},taskStateLabel(t))),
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
    function workspacePath(value, root, extensions) {
      if (!root) return null;
      let path;
      try { path = decodeURIComponent(value).replace(/\\/g,"/"); } catch { return null; }
      const base = root.replace(/\\/g,"/").replace(/\/+$/,"") + "/";
      const windows = /^[a-z]:\//i.test(base);
      if (windows ? path.toLowerCase().startsWith(base.toLowerCase()) : path.startsWith(base)) {
        path = path.slice(base.length);
      }
      if (!path || /[:?#\x00-\x1f]/.test(path) || path.startsWith("/") ||
          path.split("/").some(s=>s.trim()==="..") || !extensions.test(path)) return null;
      return path;
    }
    const imagePath = (value,root) => workspacePath(value,root,/\.(png|jpe?g|gif|webp|avif)$/i);
    const documentPath = (value,root) => workspacePath(value,root,/\.(pdf|docx|xlsx|pptx|csv|txt|md|json|zip)$/i);

    // DSH only mounts its rightbar in the foreground Conversation. The two
    // extension points below share one portal, so moving between the room
    // panel and a session never replaces the room feed or its composer.
    let roomSurface, roomSeat, roomDock, roomRequest=0;
    const dockListeners=new Set();
    const subscribeDock=fn=>{dockListeners.add(fn);return ()=>dockListeners.delete(fn);};
    const useRoomDock=()=>react.useSyncExternalStore(subscribeDock,()=>roomDock);
    function setRoomDock(next) {
      roomDock=next;
      dockListeners.forEach(fn=>fn());
    }
    function RoomShell() {
      const [node]=react.useState(()=>document.createElement("div"));
      const [shown,show]=react.useState(false);
      const dock=useRoomDock();
      react.useLayoutEffect(()=>{
        node.className="dxb-room-surface";
        roomSurface={node,show};
        if (roomSeat) {roomSeat.appendChild(node);show(true);}
        return ()=>{roomSurface=null;roomRequest++;setRoomDock(null);};
      },[]);
      return shown && createPortal(h(Panel,{mode:"rooms",dock}),node);
    }
    function RoomSeat({dock}) {
      const seat=react.useRef(null);
      const [standalone,setStandalone]=react.useState(false);
      react.useLayoutEffect(()=>{
        const current=seat.current;
        roomSeat=current;
        if (!dock) setRoomDock(null);
        if (roomSurface) {
          if (roomSurface.node.parentNode!==current) current.appendChild(roomSurface.node);
          roomSurface.show(true);
        } else queueMicrotask(()=>{
          if (roomSeat===current && !roomSurface) setStandalone(true);
        });
        return ()=>{
          if (roomSeat!==current) return;
          roomSeat=null;
          queueMicrotask(()=>{
            if (roomSeat || roomDock?.pending) return;
            roomRequest++;
            setRoomDock(null);
            roomSurface?.show(false);
          });
        };
      },[dock]);
      return h("div",{ref:seat,className:"dxb-room-seat"},standalone && h(Panel,{mode:"rooms"}));
    }
    function RoomFrame({children}) {
      const dock=useRoomDock();
      react.useEffect(()=>{
        if (!dock) return;
        const mounted=host("sidebarRight")?.mounted;
        return mounted?.subscribe?.(()=>{
          const id=mounted.getSnapshot();
          if (roomDock===dock && !dock.pending && id && id!==dock.sessionId) setRoomDock(null);
        });
      },[dock]);
      const marker=react.useRef(null);
      const [active,setActive]=react.useState(null);
      react.useLayoutEffect(()=>{
        if (!dock) return;
        // This layer is also offered to embedded chats. Only occupy our
        // exact main session, never the sidebar's subagent conversation.
        const owner=marker.current?.closest("[data-conversation-variant]")?.dataset;
        setActive(owner?.conversationVariant==="main" && owner.conversationSession===dock.sessionId ? dock.sessionId : null);
      });
      if (!dock) return children;
      return h(Fragment,null,h("span",{hidden:true,ref:marker}),
        active===dock.sessionId ? h(RoomSeat,{dock}) : children);
    }
    function exitRoomDock() {
      if (!roomDock) return;
      roomRequest++;
      const id=roomDock.roomId;
      focusPanel({room:id});
      setRoomDock(null);
    }
    function nativeRoomSession(room,tasks) {
      const real=id=>typeof id==="string" && id && !id.startsWith("room:");
      return Object.entries(room.botCursors||{}).filter(([id])=>!room.botIds || room.botIds.includes(id))
        .map(([,cursor])=>cursor?.sessionId).find(real) ||
        tasks.find(t=>t.sourceRoomId===room.id && real(t.sessionId) &&
          (!room.workspaceId || room.workspaceId===t.workspaceId))?.sessionId;
    }
    function roomRoot(media) {
      const rows=directory.workspaces||[];
      return (media.workspaceId ? workspaceOf(rows,media.workspaceId) : rows.find(w=>w.default))?.path;
    }
    function roomFileAddress(id,path) {
      const encode=s=>encodeURIComponent(s).replace(/%3A/ig,":");
      return "dsh-resource://file/session/"+encode(id)+"/"+path.replace(/\\/g,"/").split("/").map(encode).join("/");
    }
    const roomSessions=new Map();
    async function roomToolSession(media) {
      const {roomId,workspaceId}=media;
      if (media.sessionId && !media.sessionId.startsWith("room:")) return media.sessionId;
      const room=directory.rooms?.find(r=>r.id===roomId);
      const workspace=workspaceId ? workspaceOf(directory.workspaces,workspaceId) : directory.workspaces?.find(w=>w.default);
      if (!room || !workspace) throw Error("群聊工作区不可用，请检查 DSH 工作区设置。");
      if (roomDock?.roomId===roomId && roomDock.root===workspace.path) return roomDock.sessionId;
      const existing=nativeRoomSession(room,directory.tasks||[]);
      if (existing && (!room.workspaceId || workspace.id===room.workspaceId)) return existing;
      // Realtime-only rooms have no DSH session. Create a workspace surface
      // on explicit tool use only. Never adopt the user's open/blank chat.
      const sessions=sessionCatalog();
      if (!sessions?.create) throw Error("此群还没有可用的 DSH 执行会话。");
      const key=JSON.stringify([roomId,workspace.id,workspace.path]);
      if (roomSessions.has(key)) return roomSessions.get(key);
      const cacheKey="dsh-bots.room-tools."+key;
      let saved;
      try {saved=localStorage.getItem(cacheKey);} catch {}
      const summary=sessions.list?.getSnapshot()?.byId?.[saved];
      const archived=pickUi()?.workspaces?.list?.getSnapshot()?.archivedSessionIds;
      if (summary?.blank===true && summary.cwd===workspace.path && !archived?.includes(saved) && !bindingsBySession[saved])
        return saved;
      const creating=Promise.resolve(sessions.create({workspaceId:workspace.id})).then(async id=>{
        if (!id || typeof id!=="string") throw Error("无法打开群聊工作区。");
        try {localStorage.setItem(cacheKey,id);} catch {}
        try {
          await sessions.using?.(id,{source:"workspaceOperation"},ref=>
            ref.binding.session.rename("群聊文件 · "+room.title));
        } catch { /* The sidebar can still use an untitled workspace session. */ }
        return id;
      });
      roomSessions.set(key,creating);
      try { return await creating; }
      finally {roomSessions.delete(key);}
    }
    async function openRoomTool(media,tool,path) {
      const ticket=++roomRequest;
      const sidebar=host("sidebarRight");
      const ui=pickUi();
      if (!roomSurface || !roomSeat || !ui || !sidebar?.mounted || !host("layout"))
        throw Error("此版本 DSH 未提供会话侧栏。");
      const id=await roomToolSession(media);
      if (ticket!==roomRequest || !roomSeat) return;
      const root=roomRoot(media);
      let address;
      if (path) {
        if (!workspaceFiles?.stat || !root) throw Error("工作区文件服务不可用。");
        const absolute=root.replace(/[\\/]+$/,"")+"/"+path;
        const result=await workspaceFiles.stat(id,absolute,AbortSignal.timeout(5000));
        if (ticket!==roomRequest || !roomSeat) return;
        if (result.ok===false || !sameRoomFile(result.value?.absolutePath,root,path))
          throw Error("文件不存在或不在当前工作区。");
        address=roomFileAddress(id,result.value.absolutePath);
      }
      if (!catalogHasSession(sessionCatalog(),id)) {
        await sessionCatalog()?.refresh?.();
        if (ticket!==roomRequest || !roomSeat) return;
        if (!catalogHasSession(sessionCatalog(),id)) throw Error("文件所属会话暂时不可用。");
      }
      const dock={roomId:media.roomId,sessionId:id,
        root:!path && roomDock?.sessionId===id ? roomDock.root : root,pending:true};
      setRoomDock(dock);
      try {
        if (sidebar.mounted.getSnapshot()!==id) ui.openSession(id);
        // The selection and its rightbar store become ready separately.
        for(let i=0;i<65;i++) {
          await wait(i===0?0:40);
          if (roomDock!==dock || ticket!==roomRequest) return;
          const panel=host("layout")?.panelInfo?.getSnapshot()?.activePanelId;
          if (panel && panel!=="dsh-bots-rooms") return;
          const mounted=sidebar.mounted.getSnapshot();
          if (mounted && mounted!==id && ui.mainReference?.sessionId!==id) throw Error("当前会话已切换。");
          if (mounted!==id || !roomSeat?.closest('[data-conversation-variant="main"]')) continue;
          try {
            if (address) sidebar.openResource(address);
            else sidebar.openTab(tool);
            return;
          } catch(e) {
            if (!/no session surface is mounted/.test(e.message)) throw e;
          }
        }
        throw Error("DSH 侧栏暂时无法打开。");
      } catch(e) {
        if(roomDock===dock && (!sidebar.mounted.getSnapshot() || sidebar.mounted.getSnapshot()===id)) exitRoomDock();
        throw e;
      } finally {
        dock.pending=false;
        if (!roomSeat && roomDock===dock) {setRoomDock(null);roomSurface?.show(false);}
      }
    }
    function RoomToolButton({icon,label,...props}) {
      const Icon=dshUI?.[icon];
      return dshUI?.Button ? h(dshUI.Button,{type:"button",size:"sm",icon:Icon && h(Icon,{size:16}),...props},label)
        : h("button",{type:"button",className:"dxb-inline",...props},label);
    }
    function roomQuoteAction(id,absolutePath) {
      const dock=roomDock;
      if (!dock || id!==dock.sessionId || !dock.insert) return null;
      const path=roomPath(absolutePath,dock.root);
      if (!path) return null;
      return {path,run:()=>{if(dock===roomDock) dock.insert?.(path);}};
    }
    function RoomQuoteFile({workSessionId,absolutePath}) {
      const dock=useRoomDock();
      if(!dock || dock.sessionId!==workSessionId || !roomPath(absolutePath,dock.root)) return null;
      return h(RoomToolButton,{title:absolutePath,label:"引用到群聊",
        onClick:()=>roomQuoteAction(workSessionId,absolutePath)?.run()});
    }

    const roomPath=(value,root)=>{
      if (typeof value!=="string" || !value || value.length>2048 || !root) return null;
      const path=workspacePath(value,root,/\.[a-z0-9]{1,14}$/i)?.replace(/^(?:\.\/)+/,"");
      if (!path || /[<>"|%\x60\x00-\x1f]|@\[/.test(path) || /\.(?:exe|com|msi|scr|lnk|dll|bat|cmd)$/i.test(path) ||
          path.split("/").some(p=>!p || p==="." || /[ .]$/.test(p))) return null;
      return path;
    };
    function sameRoomFile(absolute,root,path) {
      if (!absolute || !/^(?:[a-z]:[\\/]|\/)/i.test(absolute)) return false;
      const checked=roomPath(absolute,root);
      return checked && (/^[a-z]:/i.test(root) ? checked.toLowerCase()===path.toLowerCase() : checked===path);
    }
    function roomFileText(text,task,key) {
      if (!task?.room || !text || typeof text!=="string" || text.length>16384) return text;
      const root=roomRoot(task);
      if (!root) return text;
      const parts=[];
      let start=0;
      for(const m of text.matchAll(/(?:^|[\s（(【“「：:,，])((?:[a-z]:[\\/]|\.{0,2}[\\/])?[\w\p{L}./\\-]+\.(?:pdf|docx?|xlsx?|pptx?|csv|md|txt|json|html?|png|jpe?g|webp|gif|svg|zip|py|js|ts|jsx|tsx|mjs|css|ya?ml|log))(?=$|[\s,，。)）】”」;；!！])/giu)){
        const href=m[1],index=m.index+m[0].length-href.length;
        if(!roomPath(href,root))continue;
        parts.push(text.slice(start,index),h(RoomFile,{key:key+"-"+index,href,task}));
        start=index+href.length;
        if(parts.length>=40)break;
      }
      return start ? [...parts,text.slice(start)] : text;
    }
    function RoomFile({task,href,label}) {
      const [status,setStatus]=react.useState("");
      const [busy,setBusy]=react.useState(false);
      const root=roomRoot(task);
      const path=roomPath(href,root);
      if (!path) return h("code",null,href);
      const name=path.split("/").pop();
      async function act(save) {
        setBusy(true);setStatus("");
        try {
          if (!save) return await openRoomTool(task,"files",path);
          const id=await roomToolSession(task);
          const signal=AbortSignal.timeout(15000);
          const absolute=root.replace(/[\\/]+$/,"")+"/"+path;
          const {value:info}=await workspaceFiles.stat(id,absolute,signal);
          if (!info || !sameRoomFile(info.absolutePath,root,path) || !(info.bytes<=8*1024*1024))
            throw Error("无法下载，请在 DSH 预览中另存。");
          const {value:file}=await workspaceFiles.readBytes(id,absolute,{},signal);
          if (!file?.eof || file.version!==info.version || file.absolutePath!==info.absolutePath ||
              file.data?.byteLength!==info.bytes) throw Error("文件已变化，请重试。");
          const blob=new Blob([file.data],{type:"application/octet-stream"});
          const actions=host("fileActions");
          if (actions?.save) await actions.save({name,read:async()=>blob},actions.canSaveAs?"saveAs":"download");
          else {
            const link=document.createElement("a");
            link.href=URL.createObjectURL(blob);link.download=name;link.click();
            setTimeout(()=>URL.revokeObjectURL(link.href),30000);
          }
        } catch(e) { setStatus(e.message || "无法打开文件"); }
        finally {setBusy(false);}
      }
      return h("span",{className:"dxb-room-file"},
        h("button",{type:"button",className:"dxb-inline",title:"预览 "+path,
          "aria-label":"预览 "+name,disabled:busy,onClick:()=>act(false)},
          label && label!==name && label!==href ? label+" · "+name : name),
        h("button",{type:"button",className:"dxb-inline","aria-label":"下载 "+name,
          title:"下载 "+name,disabled:busy,onClick:()=>act(true)},"↓"),
        status && h("small",{role:"alert"},status));
    }
    function RoomToolbar({room,tasks,dock,insert,notice}) {
      const [busy,setBusy]=react.useState(false);
      const tabs=host("sidebarRightTabs");
      const active=dock?.roomId===room.id;
      const media={roomId:room.id,workspaceId:room.workspaceId,
        sessionId:active ? dock.sessionId : nativeRoomSession(room,tasks)};
      react.useLayoutEffect(()=>{
        if(!active)return;
        dock.insert=insert;
        return ()=>{delete dock.insert;};
      },[dock,insert,active]);
      async function open(tool) {
        setBusy(true);
        try {await openRoomTool(media,tool);}
        catch(e){notice(e.message);}
        finally{setBusy(false);}
      }
      return h("div",{className:"dxb-room-tools",role:"toolbar","aria-label":"群聊工具栏"},
        h(RoomToolButton,{label:"@ 提及",title:"提及群成员",onClick:()=>insert("@",true)}),
        [["files","工作区文件","IconFolderOpenOutlineRegular"],["browser","浏览器","IconGlobeOutlineRegular"],
         ["terminal","终端","IconTerminalOutlineRegular"],["guide","更多工具","IconPanelLeftOutlineRegular"]].map(([id,label,icon])=>
          tabs?.get?.(id) && h(RoomToolButton,{key:id,icon,label,disabled:busy,
            title:"在 DSH 侧栏打开"+label,onClick:()=>open(id)})));
    }

    // GenUI registers its optional renderer here, regardless of plugin load
    // order. The room owns the message and action route, never the active tab.
    const roomAdapters = new Set();
    const roomViews = new Set();
    const roomGenui = {
      registerSidechatSurfaceAdapter(adapter) {
        roomAdapters.add(adapter);
        for (const view of roomViews) view.refresh();
        return () => {
          roomAdapters.delete(adapter);
          for (const view of roomViews) view.refresh();
        };
      },
    };
    function mountRoomSurface(root,message,sendPrompt) {
      let dispose, live=true;
      const view = {refresh() {
        dispose?.(); dispose=null;
        const adapter=roomAdapters.values().next().value;
        if (!adapter) return;
        try {
          dispose=adapter.mount({root,source:"dsh-bots-room",threadId:"room:"+message.roomId+":"+message.sender.id,
            eventSeq:message.seq,contentBlockIndex:0,text:message.text,
            sendPrompt: async text=>{ if (live && root.isConnected) await sendPrompt(message,text); }});
        } catch { /* Leave the original code visible. */ }
      }};
      roomViews.add(view);
      view.refresh();
      return ()=>{ live=false; roomViews.delete(view); dispose?.(); };
    }
    function EvidenceImage({href,alt,task}) {
      const [src,setSrc] = react.useState("");
      const [failure,fail] = react.useState(false);
      const preview = react.useRef(null);
      const external = webUrl(href);
      const inline = href.length <= 2*1024*1024 && /^data:image\/(png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]+$/i.test(href);
      const root = task?.room ? roomRoot(task) : workspaceOf(directory.workspaces, task?.workspaceId)?.path;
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
      const roomImage=task?.room && imagePath(href,roomRoot(task)) && h(RoomFile,{task,href,label:alt});
      if (failure && roomImage) return roomImage;
      if (failure) return h("span",{className:"dxb-missing"},(alt||"图片")+" · 无法预览",!href.startsWith("data:")&&h("code",null,href.slice(0,200)));
      if (!src) return external
        ? h(Action,{title:external.href,onClick:()=>setSrc(external.href)},"加载图片 · "+external.host+(alt?" · "+alt:""))
        : h("span",null,alt||"读取图片…");
      const attrs={src,alt:alt||"交付截图",referrerPolicy:"no-referrer",onError:()=>fail(true)};
      return h("span",{className:"dxb-picture"},
        h("button",{type:"button",title:"点击放大",onClick:()=>preview.current.showModal()},h("img",{...attrs,loading:"lazy"})),
        h("dialog",{ref:preview,onClick:()=>preview.current.close(),onKeyDown:e=>e.stopPropagation()},h("img",attrs)),roomImage);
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
          case "codespan": return task?.room && roomPath(t.text,roomRoot(task))
            ? h(RoomFile,{key,task,href:t.text}) : h("code",{key},t.text);
          case "code": return h("div",{key,"data-language":t.lang || ""},
            h("pre",{"data-code-block-content":""},h("code",null,t.text)));
          case "br": case "hr": return h(t.type,{key});
          case "link": {
            if (task?.room && /^dsh-(?:bot|member):/.test(t.href)) return h("strong",{key},children());
            const url=webUrl(t.href);
            if (!url && task?.room && roomPath(t.href,roomRoot(task)))
              return h(RoomFile,{key,task,href:t.href,label:t.text});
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
          case "text": return t.tokens ? children() : roomFileText(t.text,task,key);
          case "escape": return children();
          default: return t.raw;
        }
      });
    }
    function Markdown({text,task,surface,sendPrompt}) {
      const root=react.useRef(null);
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
      },[parser,text,task?.sessionId,task?.workspaceId,task?.roomId,task?.room]);
      react.useLayoutEffect(()=>{
        if (!surface || !parser || !root.current || surface.sender?.kind!=="bot" ||
            text.length>256*1024 || !/(?:\x60{3,}|~{3,})\s*dsh-ui\b/.test(text)) return;
        return mountRoomSurface(root.current,surface,sendPrompt);
      },[parser,surface?.id,text,sendPrompt,task?.sessionId,task?.workspaceId]);
      return h("div",{className:"dxb-md",ref:root,"data-genui-surface":surface?"dsh-bots-room":undefined},content);
    }
    function commentActor(item) {
      const bot = botsById[item.author];
      if (bot) return {name:bot.name, kind:"agent", icon:bot.icon};
      if (item.author === "human" || item.authorKind === "human") return {name:item.authorName || "我", kind:"human", icon:null};
      if (item.author === "system") return {name:"系统", kind:"system", icon:null};
      if (item.author === "worker") return {name:"执行助手", kind:"agent", icon:null};
      return {name:item.authorName || item.author || "未知", kind:"agent", icon:null};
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
      const queueId = task.pendingDispatch?.queueId;
      const waiting = queueId || task.afterTask;
      const locked = busy || !text.trim();
      async function submit() {
        if (locked) return;
        setBusy(true); onError("");
        let commented = false;
        try {
          if (waiting) {
            await api("/tasks/"+task.id+"/steer",{method:"POST",body:{note:text.trim(),queueId,afterRoundId:task.afterTask?.roundId}});
            setText("");
            await onSave();
            onNotice?.("已补充要求，"+taskStateLabel(task));
            return;
          }
          await api("/tasks/"+task.id+"/comment",{method:"POST",body:{author:"human",text:text.trim()}});
          commented = true;
          setText("");
          let notice = "评论已记录";
          if (continueRun && canContinue) {
            const result = await api("/tasks/"+task.id+"/dispatch",{method:"POST",body:{}});
            notice = result.queued ? "评论已记录，任务已排队" : "评论已记录，已继续执行";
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
          waiting ? h("small",null,taskStateLabel(task)+"，补充要求不会提前启动") :
          h("label",{className:"dxb-thread-continue",title:disabledReason},
            h("input",{type:"checkbox",checked:continueRun,disabled:!canContinue||busy,onChange:e=>setContinueRun(e.target.checked)}),
            h("span",null,continueLabel,h("small",null,canContinue?"取消勾选只保留评论，不会触发新一轮。":disabledReason))),
          h(Action,{primary:true,disabled:locked,onClick:submit},waiting?(busy?"保存中…":"补充要求"):busy?(continueRun&&canContinue?"发送并继续中…":"发送中…"):(continueRun&&canContinue?"发送并继续":"只发送评论"))));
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
    function WorktreeCard({task,onReload,onError,onNotice}) {
      const [info,setInfo]=react.useState(null);
      const [busy,setBusy]=react.useState(false);
      const load=react.useCallback(()=>{
        if (!task?.worktree?.enabled && !task?.worktree?.branch) return;
        api("/tasks/"+task.id+"/worktree").then(d=>setInfo(d.worktree)).catch(()=>{});
      },[task?.id,task?.worktree?.branch,task?.worktree?.path,task?.updatedAt]);
      react.useEffect(()=>{load();},[load]);
      if (!task?.worktree?.enabled && !task?.worktree?.branch) return null;
      const wt = info || task.worktree || {};
      async function runAction(endpoint, body, okMsg) {
        setBusy(true); onError("");
        try {
          await api("/tasks/"+task.id+"/worktree/"+endpoint,{method:"POST",body});
          if (onNotice) onNotice(okMsg);
          await onReload();
          load();
        } catch (err) { onError(err.message); }
        finally { setBusy(false); }
      }
      return h("div",{className:"dxb-wt-card"},
        h("div",{className:"dxb-between"},
          h("strong",null,"Git Worktree · "+(wt.branch||"待派发创建")),
          h("div",{className:"dxb-flex"},
            h(Action,{disabled:busy,onClick:load},"刷新"),
            wt.branch&&h(Action,{disabled:busy,onClick:()=>{if(window.confirm("将分支 "+wt.branch+" 合并回 "+(wt.baseBranch||"主分支")+" 并清理 Worktree？")) runAction("merge",{removeAfter:true},"分支已合并并清理 Worktree");}},"合并并清理"),
            wt.exists&&h(Action,{disabled:busy,onClick:()=>{if(window.confirm("仅清理 Worktree 目录并保留分支 "+wt.branch+"？")) runAction("remove",{deleteBranch:false},"已清理 Worktree");}},"仅清理目录"))),
        h("small",null,"基准分支："+(wt.baseBranch||"自动")+(wt.aheadCount?" · 领先 "+wt.aheadCount+" 个提交":"")+(wt.dirtyFiles?" · "+wt.dirtyFiles+" 处未提交改动":"")+(wt.worktreePath?" · "+wt.worktreePath:"")),
        !!wt.diffStat&&h("pre",{className:"dxb-wt-pre"},wt.diffStat),
        !!wt.statusShort&&!wt.diffStat&&h("pre",{className:"dxb-wt-pre"},wt.statusShort));
    }

    const memoryNames = {workspace:"工作区公共记忆",bot:"Bot 私有记忆",task:"任务记忆",user:"我的记忆"};
    const memoryTypeNames = {fact:"\u4e8b\u5b9e",preference:"\u504f\u597d",guidance:"\u7ecf\u9a8c\u6307\u5bfc",decision:"\u5df2\u786e\u8ba4\u51b3\u5b9a"};
    const importNames = {new:"新条目",same:"已存在，无需导入",older:"已包含这个历史版本",update:"文件包含较新版本",conflict:"两边内容不同，请手动合并"};
    function MemoryManager({scope,scopeId,workspaces=[],onError,onNotice}) {
      const [history,setHistory]=react.useState(null);
      const [entries,setEntries]=react.useState([]);
      const [backend,setBackend]=react.useState("");
      const [busy,setBusy]=react.useState(false);
      const [message,setMessage]=react.useState("");
      const [draft,setDraft]=react.useState(null);
      const [preview,setPreview]=react.useState(null);
      const [search,setSearch]=react.useState("");
      const [filter,setFilter]=react.useState({});
      const [typeFilter,setTypeFilter]=react.useState("");
      const [folder,setFolder]=react.useState("");
      const upload=react.useRef(null);
      const seq=react.useRef(0);
      const base="/"+scope+"s/"+encodeURIComponent(scopeId)+"/memories";
      const load=react.useCallback(async(rebuild=false)=>{
        if(!scopeId)return;
        const revision=++seq.current;
        try{
          const params=new URLSearchParams(filter);
          if(rebuild)params.set("rebuild","1");
          const d=await api(base+"?"+params,rebuild?{method:"POST"}:{});
          if(seq.current===revision){setEntries(d.entries||[]);setBackend(d.backend);}
        }catch(err){if(seq.current===revision)setMessage(err.message);}
      },[base,filter]);
      react.useEffect(()=>{load();return ()=>{seq.current++;};},[load]);
      react.useEffect(()=>subscribeSse((ev,data)=>{
        if(ev==="memory.updated" && data.scope===scope && data[scope+"Id"]===scopeId)load();
      }),[scope,scopeId,load]);
      async function run(fn){
        if(busy)return;
        setBusy(true);setMessage("");
        try{await fn();}catch(err){setMessage(err.message);}
        finally{setBusy(false);}
      }
      function edit(row){
        setDraft({...row,tags:(row.tags||[]).join(", "),relations:(row.relations||[]).join("\n")});
      }
      function cancel(){setPreview(null);setDraft(null);setMessage("");}
      function reset(){setSearch("");setFolder("");setTypeFilter("");setFilter({});}
      function change(key){return ev=>setDraft({...draft,[key]:ev.target.value});}
      async function download(row){
        if(!window.confirm("导出「"+row.title+"」的正文、标签和关联。请检查内容中是否有敏感信息，只向可信对象分发。"))return;
        const data=await api(base+"/"+encodeURIComponent(row.id)+"/export");
        const a=document.createElement("a");
        a.href=URL.createObjectURL(new Blob([data.document],{type:"text/markdown;charset=utf-8"}));
        a.download=row.id+".md";a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),30000);
      }
      async function inspect(file){
        if(file.size>192*1024)throw new Error("记忆文件不能超过 192 KiB。");
        const document=await file.text();
        const d=await api(base+"/~preview",{method:"POST",body:{document}});
        setPreview({...d,document});
        if(!["older","same"].includes(d.status)){
          edit(d.status==="conflict"?d.local:{...d.incoming,workspaceId:d.local?.workspaceId||""});
        }
      }
      async function save(){
        const fields={
          title:draft.title.trim(),content:draft.content,topic:(draft.topic||"").trim(),memoryType:draft.memoryType||"fact",
          tags:draft.tags.split(/[,，]/).map(s=>s.trim()).filter(Boolean),
          relations:draft.relations.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
        };
        const workspaceId=scope==="bot"?draft.workspaceId||null:undefined;
        if(preview){
          await api(base+"/~import",{method:"POST",body:{
            document:preview.document,expectedRevision:preview.local?.revision||null,
            incomingRevision:preview.incoming.revision,workspaceId,
            action:preview.status==="conflict"?"merge":"accept",merged:fields
          }});
        }else{
          await api(base,{method:"POST",body:{...fields,id:draft.id,workspaceId,expectedRevision:draft.revision||null}});
        }
        cancel();reset();setMessage("已保存到"+memoryNames[scope]);onNotice?.("记忆已保存");
      }
      async function remove(row){
        if(!window.confirm("删除记忆「"+row.title+"」？"))return;
        await api(base+"/"+encodeURIComponent(row.id)+"?revision="+row.revision,{method:"DELETE"});
        await load();onNotice?.("已删除记忆");
      }
      async function showHistory(){
        setHistory(await api(base+"/~history"));
      }
      async function archive(row){
        await api(base+"/~archive",{method:"POST",body:{id:row.id,revision:row.revision}});
        await load();
        if(history)await showHistory();
        setMessage("已归档，可在「待确认与归档」中恢复。");
      }
      async function resolve(item,action){
        await api(base+"/~resolve",{method:"POST",body:{key:item.key,expected:item.expected,action}});
        await load();
        await showHistory();
        setMessage(action==="dismiss"?"已保留原记忆。":action==="accept"?"已采纳，原记忆已归档。":"已恢复记忆。");
      }
      function summary(row,label){
        return h("div",{className:"dxb-mem-item"},
          h("strong",null,label+" · "+row.title),
          h("small",null,[row.id,row.topic,...row.tags,...row.relations].filter(Boolean).join(" · ")),
          h("pre",{style:{whiteSpace:"pre-wrap",overflowWrap:"anywhere",maxHeight:180,overflow:"auto",margin:0}},row.content));
      }
      const folders=Array.from(new Set(entries.flatMap(e=>{
        const parts=(e.topic||"").split("/");
        return parts.map((_,i)=>parts.slice(0,i+1).join("/")).filter(Boolean);
      }))).sort();
      const shown=entries.filter(e=>(!folder||e.topic===folder||e.topic?.startsWith(folder+"/"))&&(!typeFilter||e.memoryType===typeFilter));
      const showList=!draft&&!preview;
      const merge=preview?.status==="conflict";
      const rowStyle={display:"flex",flexWrap:"wrap",alignItems:"center",gap:6};
      if(!scopeId)return h("div",{className:"dxb-note"},"请先选择具体的记忆范围。");
      if(history){
        const reasons={manual:"手动归档",retire:"已废止",duplicate:"重复项",merged:"已合并",merge:"合并前",replace:"更正前",confirmed:"确认前",restore:"恢复前"};
        const pending=history.items.filter(x=>x.suggestion), archived=history.items.filter(x=>!x.suggestion);
        return h("div",{style:{display:"grid",gap:10,minWidth:0,overflowWrap:"anywhere"}},
          h("div",{style:rowStyle},
            h(Action,{disabled:busy,onClick:()=>{setHistory(null);setMessage("");}},"← 返回记忆"),
            h("strong",null,memoryNames[scope]+" · 待确认与归档"),
            h(Action,{disabled:busy,onClick:()=>run(showHistory)},"刷新")),
          message&&h("div",{className:"dxb-note",role:"status"},message),
          h("small",{className:"dxb-muted"},"待确认的建议和已归档的版本均不会进入对话。恢复或采纳时会备份当前版本。"),
          h("strong",null,"待确认 · "+pending.length),
          pending.map(item=>h("div",{key:item.key,className:"dxb-mem-item"},
            summary(item.entry,"原记忆"),
            item.suggestion.action==="compare" ?
              item.other&&summary(item.other,"可能冲突的记忆") :
              h(Fragment,null,
                h("strong",null,item.suggestion.action==="retire"?"建议归档":"建议更新"),
                h("div",null,item.suggestion.fields.content),
                h("small",null,[item.entry.workspaceId,item.suggestion.fields.source].filter(Boolean).join(" · "))),
            item.stale&&h("small",null,"原记忆已有变化，此建议已失效。"),
            h("div",{style:rowStyle},
              !item.stale&&(item.suggestion.action==="compare" ?
                h(Fragment,null,
                  h(Action,{disabled:busy,onClick:()=>run(()=>resolve(item,"keepFirst"))},"归档第二条"),
                  h(Action,{disabled:busy,onClick:()=>run(()=>resolve(item,"keepSecond"))},"归档第一条")) :
                h(Action,{disabled:busy,onClick:()=>run(()=>resolve(item,"accept"))},item.suggestion.action==="retire"?"确认归档":"采纳更新")),
              h(Action,{disabled:busy,onClick:()=>run(()=>resolve(item,"dismiss"))},"忽略建议")))),
          history.idle.length>0&&h("strong",null,"90 天内未更新或被工具读取的经验"),
          history.idle.map(({entry})=>h("div",{key:entry.id,className:"dxb-mem-item"},
            summary(entry,"仍在使用"),h(Action,{disabled:busy,onClick:()=>run(()=>archive(entry))},"归档"))),
          h("strong",null,"已归档 · "+archived.length),
          archived.map(item=>h("details",{key:item.key,className:"dxb-mem-item"},
            h("summary",{style:{cursor:"pointer"}},[item.entry.title,reasons[item.reason],item.entry.workspaceId,new Date(item.at).toLocaleString()].filter(Boolean).join(" · ")),
            summary(item.entry,"归档版本"),
            item.current&&summary(item.current,"当前版本"),
            h(Action,{disabled:busy||!!(item.current&&item.current.workspaceId!==item.entry.workspaceId),onClick:()=>run(()=>resolve(item,"restore"))},item.current?"备份当前并恢复此版":"恢复"))));
      }
      return h("div",{style:{display:"flex",flexDirection:"column",gap:10,minWidth:0,overflowWrap:"anywhere"}},
        message&&h("div",{className:"dxb-note",role:"status"},message),
        showList&&h("div",{style:rowStyle},
          h("strong",{style:{marginRight:"auto"}},memoryNames[scope]+" · "+shown.length+" 条"),
          scope==="bot"&&h(Action,{disabled:busy,onClick:()=>run(async()=>{setMessage("正在用当前模型评估未整理的对话并检查重复记忆…");const result=await api("/bots/"+encodeURIComponent(scopeId)+"/memories/organize",{method:"POST"});await load(true);setMessage(result.message||"记忆整理已完成");}),title:"评估此 Bot 尚未整理的历史对话，可新增 Bot 或工作区记忆，并检查 Bot 私有记忆中的重复项"},"立即整理"),
          h(Action,{disabled:busy,onClick:()=>run(showHistory)},"待确认与归档"),
          h(Action,{disabled:busy,onClick:()=>run(()=>load(true)),title:"从本地 Markdown 重新构建关系索引"},"重建索引"),
          h("input",{type:"file",hidden:true,accept:".md",ref:upload,onChange:e=>{
            const file=e.target.files?.[0];e.target.value="";if(file)run(()=>inspect(file));
          }}),
          h(Action,{disabled:busy,onClick:()=>upload.current.click()},"导入 MD"),
          h(Action,{primary:true,disabled:busy,onClick:()=>edit({title:"",content:"",topic:folder})},"＋ 新增记忆")),
        showList&&h("div",{style:rowStyle},
          h("input",{className:"dxb-input",style:{flex:"1 1 180px"},value:search,type:"search",placeholder:"搜索正文、标签、模块或文件路径",
            onChange:e=>setSearch(e.target.value),onKeyDown:e=>{
              if(e.key==="Enter"){e.preventDefault();setFolder("");setFilter({query:search.trim()});}
            }}),
          h(Action,{onClick:()=>{setFolder("");setFilter({query:search.trim()});}},"搜索"),
          folders.length>0&&h("select",{className:"dxb-select",style:{maxWidth:165},value:folder,onChange:e=>setFolder(e.target.value)},
            h("option",{value:""},"\u6240\u6709\u4e3b\u9898"),folders.map(f=>h("option",{key:f,value:f},f))),
          h("select",{className:"dxb-select",style:{maxWidth:150},value:typeFilter,onChange:e=>setTypeFilter(e.target.value)},
            h("option",{value:""},"\u6240\u6709\u7c7b\u578b"),Object.entries(memoryTypeNames).map(([id,label])=>h("option",{key:id,value:id},label))),
          (filter.query||filter.related_to||folder||typeFilter)&&h(Action,{onClick:reset},"\u67e5\u770b\u5168\u90e8")),
        showList&&h("small",{className:"dxb-muted"},
          backend==="markdown"?"Grafeo 不可用，正在使用 Markdown 查询。":backend==="grafeo"?"Grafeo · 本地关系索引":"本地 Markdown",
          filter.related_to?" · 关联 "+filter.related_to:"",
          scope==="user"?" · 仅本人管理，不自动发给 Bot。":""),
        preview&&h(Fragment,null,
          h("strong",null,"导入预览 · "+importNames[preview.status]),
          h("small",null,"目标为"+memoryNames[scope]+"。请先核对来源与内容，确认保存后才会生效。"),
          preview.local&&h("details",{open:merge},h("summary",null,"本地版本"),summary(preview.local,"本地")),
          summary(preview.incoming,"文件"),
          !draft&&h(Action,{onClick:cancel},"关闭")),
        draft&&h("div",{className:"dxb-mem-item"},
          merge&&h("strong",null,"合并结果 · 已填入本地版本，可在下方修改"),
          (!preview||merge)&&h(Fragment,null,
            h("input",{className:"dxb-input",value:draft.title,placeholder:"标题",onChange:change("title")}),
            h("input",{className:"dxb-input",value:draft.topic||"",placeholder:"主题目录，例如 架构/实时对话",onChange:change("topic")}),
            h("textarea",{className:"dxb-textarea",style:{minHeight:120},value:draft.content,placeholder:"Markdown 正文…",onChange:change("content")}),
            h("input",{className:"dxb-input",value:draft.tags,placeholder:"标签，用逗号分隔",onChange:change("tags")}),
            h("small",null,"关联每行一条，可用 FILE、MODULE、ENTITY、DEPENDS_ON、TASK、RELATED。"),
            h("textarea",{className:"dxb-textarea",style:{minHeight:64},value:draft.relations,
              placeholder:"FILE:src/service.mjs\nMODULE:任务调度\nRELATED:mem-001",onChange:change("relations")})),
          scope==="bot"&&(!preview||!preview.local)&&h("select",{className:"dxb-select",value:draft.workspaceId||"",onChange:change("workspaceId")},
            h("option",{value:""},"通用（跨工作区）"),
            workspaces.map(w=>h("option",{key:w.id,value:w.id},w.title||shortPath(w.path)||w.id))),
          h("div",{style:rowStyle},
            h(Action,{primary:true,disabled:busy||!draft.title.trim(),onClick:()=>run(save)},busy?"保存中…":merge?"确认合并":preview?"确认导入":"保存"),
            h(Action,{disabled:busy,onClick:cancel},"取消"))),
        showList&&!shown.length&&h("div",{className:"dxb-empty"},filter.query||filter.related_to||folder||typeFilter?"没有匹配的记忆。":"暂无记忆。可以新增一条，或导入另一台设备导出的 Markdown。"),
        showList&&shown.map(e=>h("div",{key:e.id,className:"dxb-mem-item"},
          h("strong",{style:{fontSize:14}},e.title),
          h("small",null,(memoryTypeNames[e.memoryType]||e.memoryType||"\u4e8b\u5b9e")+(e.summary?" ? "+e.summary:"")),
          h("small",{className:"dxb-muted"},[e.topic,e.id,e.workspaceId,e.updatedBy,e.source,...e.tags].filter(Boolean).join(" · ")),
          e.relations?.length>0&&h("small",null,e.relations.join(" · ")),
          h("div",{style:rowStyle},
            h(Action,{disabled:busy,onClick:()=>run(async()=>edit((await api(base+"/"+encodeURIComponent(e.id))).entry))},"查看 / 编辑"),
            h(Action,{disabled:busy,onClick:()=>{setSearch("");setFolder("");setFilter({related_to:e.id});}},"查关联"),
            h(Action,{disabled:busy,onClick:()=>run(()=>download(e))},"导出 MD"),
            h(Action,{disabled:busy,onClick:()=>run(()=>archive(e))},"归档"),
            h(Action,{disabled:busy,extra:"ghost",onClick:()=>run(()=>remove(e))},"删除")))));
    }

    function MemoryDialog({workspace,onClose,onError,onNotice}) {
      const personal=workspace?.personal===true;
      const scope=personal?"user":"workspace";
      return h("div",{className:"dxb-memory-page"},
        h("div",{className:"dxb-page-head"},
          h("div",null,h("div",{className:"dxb-kicker"},"独立记忆空间"),h("h2",null,personal?"我的记忆":"项目记忆"),
            h("small",null,personal?"跨项目生效的用户记忆":"当前工作区共享的项目记忆")),
          h(Action,{onClick:onClose},"返回协作台")),
        h(MemoryManager,{key:scope+(workspace?.id||"me"),scope,scopeId:personal?"me":workspace.id,onError,onNotice}));
    }

    function MemoryCenter({state,initial,onClose,onError,onNotice}) {
      const workspaces=state?.workspaces||[];
      const bots=state?.bots||[];
      const tasks=state?.tasks||[];
      const targets=[
        {key:"user:me",scope:"user",scopeId:"me",label:"\u6211\u7684\u8bb0\u5fc6",detail:"\u8de8\u9879\u76ee\u751f\u6548"},
        ...workspaces.map(w=>({key:"workspace:"+w.id,scope:"workspace",scopeId:w.id,label:w.title||shortPath(w.path)||w.id,detail:"\u9879\u76ee\u8bb0\u5fc6"})),
        ...bots.map(b=>({key:"bot:"+b.id,scope:"bot",scopeId:b.id,label:b.name||b.id,detail:"Bot \u8bb0\u5fc6"})),
        ...tasks.map(t=>({key:"task:"+t.id,scope:"task",scopeId:t.id,label:t.id,detail:t.title||"\u4efb\u52a1\u8bb0\u5fc6"})),
      ];
      function targetOf(value) {
        if (value?.scope) return {scope:value.scope,scopeId:value.scopeId||value.id};
        if (value?.personal) return {scope:"user",scopeId:"me"};
        if (value?.id) return {scope:"workspace",scopeId:value.id};
        return {scope:"user",scopeId:"me"};
      }
      const initialTarget=targetOf(initial);
      const [selectedKey,setSelectedKey]=react.useState(initialTarget.scope+":"+initialTarget.scopeId);
      react.useEffect(()=>{
        const next=targetOf(initial);
        setSelectedKey(next.scope+":"+next.scopeId);
      },[initial?.scope,initial?.scopeId,initial?.id,initial?.personal]);
      const selected=targets.find(t=>t.key===selectedKey)||targets[0];
      return h("div",{className:"dxb-memory-page"},
        h("div",{className:"dxb-page-head"},
          h("div",null,h("div",{className:"dxb-kicker"},"\u72ec\u7acb\u8bb0\u5fc6\u7a7a\u95f4"),h("h2",null,"\u8bb0\u5fc6\u7ba1\u7406"),
            h("small",null,"\u6309\u7528\u6237\u3001\u9879\u76ee\u3001Bot \u548c\u4efb\u52a1\u5206\u522b\u7ba1\u7406\u8bb0\u5fc6\uff0c\u5e76\u53ef\u4e3b\u52a8\u89e6\u53d1\u6574\u7406")),
          h(Action,{onClick:onClose},"\u8fd4\u56de\u534f\u4f5c\u53f0")),
        h("div",{className:"dxb-memory-layout"},
          h("nav",{className:"dxb-memory-nav","aria-label":"\u8bb0\u5fc6\u8303\u56f4"},
            targets.map(target=>h("button",{key:target.key,className:selected?.key===target.key?"on":"",onClick:()=>setSelectedKey(target.key)},
              h("strong",null,target.label),h("small",null,target.detail)))),
          h("section",{className:"dxb-memory-main"},selected
            ? h(MemoryManager,{key:selected.key,scope:selected.scope,scopeId:selected.scopeId,workspaces,onError,onNotice})
            : h("div",{className:"dxb-empty"},"\u6682\u65e0\u53ef\u7ba1\u7406\u7684\u8bb0\u5fc6\u8303\u56f4")))
      );
    }

    function TaskSummary({task:t,state,actions,compact=false,room}) {
      const onTask = room?.openTask || openBoardTask;
      const bot=state.bots.find(b=>b.id===t.assignee?.id);
      const ws=workspaceOf(state.workspaces,t.workspaceId);
      const rounds=(state.rounds||[]).filter(r=>r.taskId===t.id).reverse();
      const last=rounds[0];
      const review=react.useRef(null);
      const [expanded,setExpanded]=react.useState(false);
      const [openingRoom,setOpeningRoom]=react.useState(false);
      const comments=(t.comments||[]).filter(c=>c.text!==t.result);
      const recent=expanded?comments:comments.slice(-8);
      const open=id=>openExistingSession(id).then(ok=>{if(!ok)actions.error("此会话不可用，请确认当前实例和工作区。");}).catch(e=>actions.error(e.message));
      const members = state.members || [];
      async function cancelQueued() {
        if (!window.confirm("取消「"+t.title+"」？"+(t.afterTask?"前一项仍会继续。":""))) return;
        try {
          await api("/tasks/"+t.id,{method:"PATCH",body:{status:"canceled",expectedUpdatedAt:t.updatedAt}});
          await actions.reload();
        } catch (err) { actions.error(err.message); }
      }
      async function openOrCreateRoom() {
        if (t.sourceRoomId) { focusPanel({ room: t.sourceRoomId }); return; }
        setOpeningRoom(true);
        try {
          const { room } = await api("/tasks/"+t.id+"/room",{method:"POST",body:{}});
          await actions.reload();
          focusPanel({ room: room.id });
        } catch (err) { actions.error(err.message); }
        finally { setOpeningRoom(false); }
      }
      async function changeReviewer(memberId) {
        const hit = members.find(m=>m.id===memberId) || (state.me?.id===memberId ? state.me : null);
        try {
          await api("/tasks/"+t.id,{method:"PATCH",body:{
            reviewer: hit ? { kind:"human", id:hit.id, name:hit.name } : null,
            expectedUpdatedAt: t.updatedAt,
          }});
          await actions.reload();
        } catch (err) { actions.error(err.message); }
      }
      return h("section",{className:"dxb-summary"},
        h("div",{className:"dxb-between"},h("small",null,t.id+"  /  "+(ws?.title||shortPath(ws?.path)||"未归类")),h("small",{className:"dxb-status "+t.status},taskStateLabel(t))),
        h("h2",null,t.title),
        room && t.waitingUser && h("div",{className:"dxb-decision"},
          h("b",null,"等你确认"),h("p",null,t.waitingUser.question),
          room.answer && h(Action,{primary:true,onClick:room.answer},"在群里回复")),
        t.brief&&t.brief!==t.title&&h("p",null,t.brief),
        t.goal && t.goal!==t.brief && h("p",null,"持续目标 · ",t.goal),
        t.goalReview && h("div",{className:"dxb-outcome"},
          h("b",null,t.goalReview.decision==="manual" && t.status==="in_review"?"需要你确认":t.goalReview.decision==="more" && t.activeRoundId?"正在补齐目标":"目标复核"),
          h("p",null,t.goalReview.reason)),
        t.conversationId && state.tasks.filter(other=>other.conversationId===t.conversationId &&
          (other.id===t.previousTaskId || other.previousTaskId===t.id)).map(other=>
          h("div",{className:"dxb-between",key:other.id},
            h("small",null,other.id===t.previousTaskId?"前一项":"后续任务"),
            h(Action,{onClick:()=>onTask(other.id)},other.id+" · "+other.title+" ›"))),
        t.batchId&&h(RelatedTasks,{task:t,tasks:state.tasks,onTask}),
        t.activeRoundId && t.plan?.roundId === t.activeRoundId && h("details",{className:"dxb-related"},
          h("summary",null,"执行计划 · 已完成 "+t.plan.steps.filter(s=>s.status==="completed").length+" / "+t.plan.steps.length),
          t.plan.steps.map((step,i)=>h("div",{key:i,className:"dxb-flex"},
            h("small",{className:"dxb-status "+step.status},({completed:"已完成",in_progress:"进行中",pending:"待开始"})[step.status]),step.content))),
        h("div",{className:"dxb-between"},h("small",null,"主责执行"),bot?(room?bot.name:h(Action,{onClick:()=>actions.bot(bot)},bot.name+" ›")):t.assignee?.kind==="human"?(t.assignee.name||"本人"):"未指派"),
        (t.createdBy?.name || t.reviewer?.name || members.length>1) && h("div",{className:"dxb-between"},
          h("small",null,"责任 / 验收人"),
          members.length > 1
            ? h("select",{className:"dxb-inline",value:t.reviewer?.id||"",onChange:e=>changeReviewer(e.target.value),"aria-label":"验收人"},
                h("option",{value:""},"未指定"),
                members.map(m=>h("option",{key:m.id,value:m.id},m.name)))
            : h("span",null,(t.reviewer?.name||t.createdBy?.name||"我")+(t.createdBy?.name && t.reviewer?.name && t.createdBy.id!==t.reviewer.id ? "（发起："+t.createdBy.name+"）" : ""))),
        !!t.additionalWorkspaceIds?.length&&h("div",{className:"dxb-between"},h("small",null,"附加工作区"),
          h("span",null,t.additionalWorkspaceIds.map(id=>workspaceName(state.workspaces,id)).join("、"))),
        h("div",{className:"dxb-between"},h("small",null,"对齐方式"),h("span",null,state.alignments?.[t.alignment||"decision"])),
        h("div",{className:"dxb-flex"},
          !room&&actions.memory&&h(Action,{onClick:()=>actions.memory({scope:"task",scopeId:t.id})},"\u4efb\u52a1\u8bb0\u5fc6"),
          needsAction(t)&&!t.activeRoundId&&h(Action,{primary:true,onClick:()=>review.current?.scrollIntoView({block:"center"})},t.status==="blocked"?"去答复 ↓":"去验收 ↓"),
          t.afterTask || t.pendingDispatch?.queueId ? h(Action,{onClick:cancelQueued},"取消排队") :
            h(Action,{primary:!needsAction(t),onClick:()=>actions.edit(t)},t.status==="todo"?"编辑与派发":room?"编辑任务":"任务详情"),
          !room&&!t.afterTask&&h(Action,{disabled:openingRoom,onClick:openOrCreateRoom},t.sourceRoomId?"打开关联群聊":"拉群讨论"),
          t.acpRunId&&h(Action,{onClick:()=>actions.run(t.acpRunId)},"执行记录"),
          t.sessionId&&!t.acpRunId&&h(Action,{onClick:()=>open(t.sessionId)},"执行会话"),
          t.sourceSessionId&&h(Action,{onClick:()=>open(t.sourceSessionId)},"来源会话")),
        h(WorktreeCard,{task:t,onReload:actions.reload,onError:actions.error,onNotice:actions.notice}),
        t.sessionId&&!t.acpRunId&&h(Subagents,{sessionId:t.sessionId,open}),
        (t.result||last?.note||t.feedback)&&h("article",{className:"dxb-outcome"},
          h("b",null,t.status==="blocked"?"阻塞原因":t.feedback&&t.status==="todo"?"待派发的答复":"最近交付"),
          h(Markdown,{task:room?.media||t,text:t.feedback&&t.status==="todo"?t.feedback:t.result||last?.note||t.feedback})),
        h("section",{className:"dxb-thread"},
          h("div",{className:"dxb-thread-head"},h("span",{className:"dxb-thread-title"},"协作线程"),
            h("span",{className:"dxb-thread-count"},comments.length+" 条"),
            comments.length>8&&h(Action,{onClick:()=>setExpanded(!expanded)},expanded?"收起较早评论":"查看全部评论")),
          recent.length
            ? h("div",{className:"dxb-thread-list"},recent.map(item=>h(Comment,{key:item.id,item,task:room?.media||t,thread:true})))
            : h("div",{className:"dxb-thread-empty"},"还没有评论。你可以补充上下文、追问进展，或写下验收意见。"),
          h(ThreadComposer,{task:t,onSave:actions.reload,onError:actions.error,onNotice:actions.notice})),
        h(Review,{key:t.id+":"+t.status,container:review,task:t,onSave:actions.reload,onError:actions.error}),
        rounds.length>0&&h("details",null,h("summary",null,"执行记录 · "+rounds.length+" 轮"),
          rounds.map((r,i)=>h("div",{key:r.id,className:"dxb-history"},
            h("div",{className:"dxb-between"},h("small",null,"第 "+(rounds.length-i)+" 轮 · "+new Date(r.startedAt).toLocaleString()),
              r.acpRunId?h(Action,{onClick:()=>actions.run(r.acpRunId)},"记录"):r.sessionId?h(Action,{onClick:()=>open(r.sessionId)},"会话"):null),
            r.note&&h(Markdown,{task:room?.media||t,text:r.note})))),
        compact&&h(Action,{onClick:()=>focusPanel({task:t.id})},"在协作台打开 ›"));
    }
    function isMineTask(t, me) {
      if (!me?.id) return true;
      if (t.reviewer?.id === me.id || t.createdBy?.id === me.id) return true;
      if (t.assignee?.kind === "human" && (t.assignee.id === me.id || t.assignee.id === "me")) return true;
      if (Array.isArray(t.watchers) && t.watchers.includes(me.id)) return true;
      return !t.reviewer && !t.createdBy;
    }
    const taskPermissionLabels = {
      "danger-full-access":"完全权限", "workspace-write":"工作区写入", inherit:"跟随 DSH"
    };
    function TaskPermissionSetting({value,actions}) {
      const [busy,setBusy]=react.useState(false);
      async function save(event) {
        const preset=event.target.value;
        setBusy(true);
        try {
          await api("/settings/task-permission",{method:"POST",body:{preset}});
          await actions.reload();
          actions.notice("新建和重建的 DSH 任务会话将使用「"+taskPermissionLabels[preset]+"」。已有会话保持原权限。");
        } catch (error) { actions.error(error.message); }
        finally { setBusy(false); }
      }
      const hint="应用于所有工作区新建和重建的 DSH 任务会话。完全权限允许访问工作区外的文件，无需逐次审批。";
      return h("label",{className:"dxb-flex",title:hint},"新任务权限",
        h("select",{className:"dxb-select","aria-label":"新建 DSH 任务会话的默认权限",disabled:busy,value,onChange:save},
          Object.entries(taskPermissionLabels).map(([key,name])=>
            h("option",{key,value:key},key==="danger-full-access"?"完全权限（免审批）":name))));
    }
    function QueueView({state,actions,filter,change,selected,select,board}) {
      const {ws,bot,query,waiting,mine}=filter;
      const [kanban,switchBoard]=react.useState(false);
      const matches=state.tasks.filter(t=>(!ws||(ws==="-"?!t.workspaceId:t.workspaceId===ws))&&
        (!bot||(bot==="me"?t.assignee?.kind==="human":bot==="-"?!t.assignee:t.assignee?.id===bot))&&
        (!mine||isMineTask(t,state.me))&&
        (!query||[t.id,t.title,t.brief,...(t.labels||[])].join(" ").toLowerCase().includes(query.trim().toLowerCase())));
      const order=LANES.flatMap(l=>l.statuses);
      const list=matches.filter(t=>!waiting||needsAction(t)).sort((a,b)=>order.indexOf(a.status)-order.indexOf(b.status)||byPriority(a,b)||b.updatedAt-a.updatedAt);
      const active=list.find(t=>t.id===selected)||list[0];
      const activeWs = workspaceOf(state.workspaces, ws && ws !== "-" ? ws : (active?.workspaceId || state.workspaces.find(w=>w.default)?.id));
      const scope=(key,value,title,options)=>h("select",{className:"dxb-select",value,"aria-label":title,onChange:e=>change({...filter,[key]:e.target.value})},
        h("option",{value:""},title),...options.map(([id,label])=>h("option",{key:id,value:id},label)));
      return h("div",{className:"dxb-queue"},
        h("div",{className:"dxb-filters"},
          h("div",{className:"dxb-tabs"},[false,true].map(v=>h("button",{key:String(v),className:"dxb-tab"+(waiting===v?" on":""),onClick:()=>change({...filter,waiting:v})},v?"等我处理 "+matches.filter(needsAction).length:"全部 "+matches.length))),
          (state.members||[]).length>1&&h(Action,{primary:!!mine,onClick:()=>change({...filter,mine:!mine}),title:"只看我负责验收、派给我或我发起的任务"},mine?"与我相关":"团队全部"),
          scope("ws",ws,"全部工作区",[["-","未归类"],...state.workspaces.map(w=>[w.id,w.title||shortPath(w.path)||w.id])]),
          scope("bot",bot,"全部主责",[["me","本人"],["-","未指派"],...state.bots.map(b=>[b.id,b.name])]),
          h("input",{className:"dxb-input",type:"search",placeholder:"搜索任务",value:query,onChange:e=>change({...filter,query:e.target.value})}),
          state.taskPermission && h(TaskPermissionSetting,{value:state.taskPermission,actions}),
          actions.memory&&h(Action,{onClick:()=>actions.memory({personal:true})},"我的记忆"),
          activeWs&&actions.memory&&h(Action,{onClick:()=>actions.memory(activeWs)},"工作区记忆"),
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
    function NativeHistory({bot}) {
      const [rows,setRows]=react.useState(null);
      const [selected,select]=react.useState("");
      const [messages,setMessages]=react.useState(null);
      const [busy,setBusy]=react.useState(false);
      const [error,setError]=react.useState("");
      async function request(action,id) {
        if(busy)return;
        if(action==="fork"&&!window.confirm("用所选历史创建独立分支作为固定私聊？原会话保留。能访问此 Bot 的成员可通过新私聊使用分支中的上下文。"))return;
        setBusy(true);setError("");
        try {
          const result=await api("/agents/history",{method:"POST",body:{botId:bot.id,action,id}});
          if(action==="list"){setRows(result.sessions);select("");setMessages(null);}
          if(action==="preview"){select(id);setMessages(result.messages);}
          if(action==="fork"){
            setRows(null);setMessages(null);select("");
            if(!await openAnnouncedSession(result.sessionId))setError("已创建分支，请点「私聊」打开。");
          }
        } catch(e){setError(e.message);}
        finally{setBusy(false);}
      }
      return h("div",{className:"dxb-field"},
        h("div",{className:"dxb-flex"},
          h(Action,{disabled:busy,onClick:()=>request("list")},busy?"处理中…":rows?"刷新原生会话":"查看原生会话"),
          rows&&h(Action,{disabled:busy,onClick:()=>{setRows(null);setMessages(null);setError("");}},"收起")),
        error&&h("div",{role:"alert"},error),
        rows&&(rows.length?h("select",{className:"dxb-input",value:selected,disabled:busy,
          onChange:e=>request("preview",e.target.value)},
          h("option",{value:"",disabled:true},"选择会话预览 · 最近 "+rows.length+" 条"),
          rows.map(row=>h("option",{key:row.id,value:row.id},new Date(row.updated).toLocaleString()+" · "+row.title))):
          h("small",null,"私聊工作区没有可接续的原生会话。")),
        messages&&h("div",null,
          h("small",null,"只读预览 · 最近 12 条文字，完整历史由原生引擎保留"),
          h("div",{style:{maxHeight:240,overflow:"auto",whiteSpace:"pre-wrap",overflowWrap:"anywhere"}},
            messages.map((m,i)=>h("p",{key:i},h("strong",null,m.role==="user"?"用户 · ":"助手 · "),m.text))),
          h(Action,{primary:true,disabled:busy,onClick:()=>request("fork",selected)},"从此处分支为新私聊")));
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
            h(Action,{onClick:()=>actions.memory({scope:"bot",scopeId:bot.id})},"Bot \u8bb0\u5fc6"),
            h(Action,{primary:bot.archived,onClick:()=>actions.toggle(bot)},bot.archived?"启用":"停用"),
            h(Action,{disabled:bot.archived,onClick:()=>{if(window.confirm("另开一条固定私聊？原会话会保留在历史里。")) props.chat(bot,{rebuild:true});}},"重置私聊"),
            h(Action,{extra:"ghost",onClick:()=>props.remove(bot)},"删除")),
          !bot.archived&&["codex-native","claude-native"].includes(bot.runtime?.agentId)&&
            h(NativeHistory,{key:bot.id+":"+bot.runtime.agentId+":"+bot.chatWorkspaceId,bot}),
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

    // Display label for a bot's custom runtime (ACP or Realtime), empty for plain DSH bots.
    function runtimeLabel(bot) {
      if (!bot || !bot.runtime) return "";
      if (bot.runtime.kind === "realtime") return bot.runtime.realtimeMode === "native" ? "实时 · DSH Loop" : "实时双模";
      if (bot.runtime.kind !== "acp") return "";
      return bot.runtime.label || bot.runtime.agentId || bot.runtime.command || "ACP agent";
    }

    function isAcpBot(bot) {
      return Boolean(bot && bot.runtime && bot.runtime.kind === "acp");
    }

    function isRealtimeBot(bot) {
      return Boolean(bot && bot.runtime && bot.runtime.kind === "realtime");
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
        try {
          workspace.openSession(sessionId);
          if (roomDock) {roomRequest++;setRoomDock(null);}
        } catch (e) { return false; }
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
        { className: "dxb-editor-page" },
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
      const permissionNote = "新建 DSH 任务会话将使用「" + (taskPermissionLabels[props.taskPermission] || "跟随 DSH") + "」。";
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
      const [useWorktree,setUseWorktree]=react.useState(Boolean(task.worktree && task.worktree.enabled));
      const [gitInfo,setGitInfo]=react.useState(null);
      react.useEffect(()=>{
        let active=true;
        setGitInfo(null);
        if(!ws)return()=>{active=false;};
        api("/workspaces/"+encodeURIComponent(ws)+"/git").then(d=>{if(active)setGitInfo(d);}).catch(()=>{if(active)setGitInfo(null);});
        return()=>{active=false;};
      },[ws]);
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
          .then(function (result) {
            setBusy("");
            if(label==="save"){onClose();onSaved();return;}
            if(label==="dispatch")setMessage(result.queued?"已排队，有空位后自动启动。":task.sourceRoomId?"已派发。":"已派发，可在协作台跟进。");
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
          ...(gitInfo?.isGit ? { worktree: useWorktree ? { ...(task.worktree || {}), enabled: true, baseBranch: (task.worktree && task.worktree.baseBranch) || gitInfo.branch || null } : { ...(task.worktree || {}), enabled: false } } : {}),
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
        if (!window.confirm((task.sessionId ? "给这个任务换一个新会话？旧会话会被解绑（正在跑的轮次会被停止），任务与评论都保留。" : "为任务创建执行会话？") + "\n" + permissionNote)) return;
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
        if (!window.confirm("保存并派发给「"+assigneeBot.name+"」？"+(extra.length?"\n附加工作区 · "+extra.map(id=>workspaceName(workspaces,id)).join("、")+"\n":"")+(isAcpBot(assigneeBot)?"将启动本机外部 Agent。":permissionNote + (task.sessionId ? "复用已有会话时保留其权限。" : ""))))return;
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
            gitInfo?.isGit && h("label",{className:"dxb-check"},
              h("input",{type:"checkbox",checked:useWorktree,onChange:e=>setUseWorktree(e.target.checked)}),
              "在独立 Git Worktree 中执行（基于 "+(gitInfo.branch||"HEAD")+" 创建任务分支，避免多任务并行改同一目录）"),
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
            h("details",{key:task.id},h("summary",null,"任务记忆 · 经验与复盘"),h(MemoryManager,{scope:"task",scopeId:task.id,onError})),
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
            h("button", { className: "dxb-btn", onClick: dispatch, title:assigneeBot?.archived?"请先启用这个 Bot":assigneeBot?"保存并启动执行":"先选择负责的 Bot", disabled: !!task.afterTask || invalidWorkspace || !title.trim() || !assigneeBot || !!assigneeBot.archived || ["done","canceled"].includes(status) || busy !== "" || Boolean(task.activeRoundId) }, busy === "dispatch" ? "派发中…" : "保存并派发"),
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

    // Older records could store a model without its provider. The runtime
    // already treats those routes as inherited. Do not guess a provider.
    function initialModelRoute(spec) {
      const provider = spec?.provider?.trim() || "";
      const model = spec?.model?.trim() || "";
      return provider && model ? { provider, model } : { provider:"", model:"" };
    }

    function AdaptiveSettings({ value, update, models, fields, defaults }) {
      const change = patch => update({ ...value, ...patch });
      const grid = (...items) => h("div", {className:"dxb-adapt-grid"}, ...items);
      const field = (title, child, key) => h("div", {className:"dxb-field",key}, h("label",null,title),child);
      // Kept in a hidden compatibility block so old saved Bot settings and
      // integrations can still round-trip. New configuration no longer
      // presents provider-specific strength controls.
      const effort = (key,title) => field(title,h("select", {className:"dxb-select",value:value[key],
        "aria-label":title,onChange:e=>change({[key]:e.target.value})},
        h("option",{value:"low"},"低 · Low"),h("option",{value:"medium"},"中 · Medium"),h("option",{value:"high"},"高 · High")),key);
      const number = ({key,label,unit,min,max,initial}) => field(label+"（"+unit+"）",
        h("input",{className:"dxb-input",type:"number",min,max,step:1,"aria-label":label,
          title:min+" – "+max+" "+unit,value:value[key] ?? initial,
          onChange:e=>change({[key]:e.target.value===""?"":Number(e.target.value)})}),key);
      const note = text => h("div",{className:"dxb-note"},text);
      return h("div",{className:"dxb-adapt"},
        models.length>0 && field("交互模型（即时对话）",h("select",{className:"dxb-select","aria-label":"交互模型（即时对话）",
          value:value.provider && value.model ? value.provider+"::"+value.model : "",
          onChange:e=>{const item=models.find(m=>m.key===e.target.value);change({provider:item?.provider||"",model:item?.model||""})}},
          h("option",{value:""},"跟随会话或 DSH 默认模型"),
          value.provider && value.model && h("option",{value:value.provider+"::"+value.model},value.provider+" / "+value.model),
          models.map(m=>h("option",{key:m.key,value:m.key},m.providerName+" / "+m.modelName)))),
        h("details",{className:"dxb-advanced"},h("summary",null,"手动填写主模型"),
          grid(...[["provider","Provider"],["model","模型 ID"]].map(([key,label])=>field(label,h("input",{
            className:"dxb-input",value:value[key],"aria-label":"主模型 "+label,onChange:e=>change({[key]:e.target.value})}),key)))),
        note("原生模式由主模型处理对话和复核。独立后台任务可使用下方的思考模型。"),
        h("div",{className:"dxb-adapt-group"},
          note("Realtime Bot 复用 DSH 的会话历史、上下文、工具管线和步骤钩子。插话时保留当前目标和已完成的工具结果。"),
          fields.length ? grid(...fields.slice(0,2).map(number)) : note("参数目录暂不可用。未设置的参数将使用服务默认值。"),
          note("连续输入间隔和插话等待只影响交互节奏。明确叫停始终立即生效。")),
        h("div",{style:{display:"none"},"aria-hidden":"true"},effort("defaultEffort","默认思考强度"),effort("interactiveEffort","连续交互强度")),
        fields.some(f=>f.key==="toolWaitSeconds") && h("div",{className:"dxb-adapt-group"},
          h("strong",null,"工具执行"),
          grid(...fields.filter(f=>["toolWaitSeconds","jobWaitSeconds","toolConcurrency"].includes(f.key)).map(number)),
          note("并发数为 0 时跟随 DSH。前台等待到期或插话时，支持的工具转入后台。后台等待默认 300 秒，模型可调整单次时长，最长 600 秒。到期由主模型复核进展，任务继续运行。")),
        fields.length>0 && h("div",{className:"dxb-adapt-group"},
          h("div",{className:"dxb-between"},h("strong",null,"深度复核条件"),
            h("button",{type:"button",className:"dxb-btn ghost",onClick:()=>change({
              defaultEffort:"medium",interactiveEffort:"low",...Object.fromEntries(fields.map(f=>[f.key,f.initial]))})},"恢复调度默认值")),
          grid(...fields.slice(2).filter(f=>!["toolWaitSeconds","jobWaitSeconds","toolConcurrency"].includes(f.key)).map(number)),
          note("双模型模式下，这些条件只决定是否让思考模型复核。原生 Loop 会按同一主模型的服务能力做一次更深复核，不再暴露供应商自己的强度档位。只累计模型推理时间，等待工具和用户不计时。")),
        h("details",{className:"dxb-advanced"},h("summary",null,"主模型补充指令"),
          h("textarea",{className:"dxb-textarea",maxLength:12000,"aria-label":"主模型补充指令",value:value.prompt,
            placeholder:"与基础人设一起生效，可指定协作方式或复核要求",onChange:e=>change({prompt:e.target.value})})));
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
      // Execution engine: a normal DSH session, an external ACP agent, or a
      // Realtime dual-model Bot (Fast Event Loop + Slow DSH/Task Dispatch).
      var runtimeState = react.useState(isAcpBot(bot) ? "acp" : isRealtimeBot(bot) ? "realtime" : "dsh");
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

      // Realtime Bot configuration state (Fast/Slow models + advanced per-tier prompts)
      const rtInit = isRealtimeBot(bot) ? bot.runtime : {};
      const fastInit = initialModelRoute(rtInit.fastModel);
      const slowInit = initialModelRoute(rtInit.slowModel);
      const [adaptive,setAdaptive] = react.useState({enabled:rtInit.realtimeMode === "native",provider:"",model:"",prompt:"",
        defaultEffort:"medium",interactiveEffort:"low",...rtInit.adaptive,...initialModelRoute(rtInit.adaptive)});
      const [fastProvider, setFastProvider] = react.useState(fastInit.provider);
      const [fastModelId, setFastModelId] = react.useState(fastInit.model);
      const [fastEffort, setFastEffort] = react.useState(rtInit.fastModel?.reasoningEffort || "");
      const [slowProvider, setSlowProvider] = react.useState(slowInit.provider);
      const [slowModelId, setSlowModelId] = react.useState(slowInit.model);
      const [slowEffort, setSlowEffort] = react.useState(rtInit.slowModel?.reasoningEffort || "");
      const [fastPrompt, setFastPrompt] = react.useState(rtInit.fastPrompt || "");
      const [fastPromptMode, setFastPromptMode] = react.useState(rtInit.fastPromptMode === "override" ? "override" : "append");
      const [slowPrompt, setSlowPrompt] = react.useState(rtInit.slowPrompt || "");
      const [slowPromptMode, setSlowPromptMode] = react.useState(rtInit.slowPromptMode === "override" ? "override" : "append");
      const [slowTarget, setSlowTarget] = react.useState(rtInit.slowTarget || "self");
      const [slowExecution, setSlowExecution] = react.useState(rtInit.slowExecution || "local");
      const [fastBudget, setFastBudget] = react.useState({
        mode: "auto", warnRound: 2, maxRounds: 3, warnSeconds: 10, maxSeconds: 30,
        prompt: "", ...rtInit.fastBudget,
      });
      function budgetNumber(key, title, max) {
        return h("div", { className: "dxb-field" },
          h("label", null, title),
          h("input", { className: "dxb-input", type: "number", min: 1, max, step: 1,
            value: fastBudget[key], "aria-label": title,
            onChange: e => setFastBudget({ ...fastBudget, [key]: e.target.value === "" ? "" : Number(e.target.value) }),
          }));
      }
      const [feedbackPolicy, setFeedbackPolicy] = react.useState(rtInit.feedbackPolicy === "milestone" ? "milestone" : "quiet");
      const [modelCatalog, setModelCatalog] = react.useState(null);

      react.useEffect(() => {
        if (runtimeKind !== "realtime" || modelCatalog) return;
        api("/models").then(setModelCatalog).catch(() => {});
      }, [runtimeKind]);

      const flatCatalogModels = react.useMemo(() => {
        const rows = [];
        const groups = modelCatalog?.groups || modelCatalog?.providers || [];
        (groups || []).forEach(g => {
          const pid = g.id || g.provider;
          const pname = g.name || pid;
          (g.models || []).forEach(m => {
            rows.push({
              key: pid + "::" + m.id,
              provider: pid,
              providerName: pname,
              model: m.id,
              modelName: m.name || m.id,
              efforts: m.efforts || (m.reasoning?.efforts) || [],
            });
          });
        });
        return rows;
      }, [modelCatalog]);

      function effortPicker(label, provider, modelId, value, update) {
        const current = flatCatalogModels.find(m => m.provider === provider && m.model === modelId);
        const names = { off: "关闭思考", none: "关闭思考", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" };
        const options = current ? current.efforts : ["off", "low", "medium", "high"];
        const choices = options.map(e => typeof e === "string" ? { id: e } : e);
        const unlisted = value && !choices.some(e => e.id === value);
        return h("div", { className: "dxb-field", style: { marginTop: "6px" } },
          h("label", null, label),
          h("select", { className: "dxb-select", value, "aria-label": label, onChange: e => update(e.target.value) },
            h("option", { value: "" }, "跟随模型默认设置"),
            unlisted && h("option", { value }, value + "（原设置，目录中未列出）"),
            choices.map(e => h("option", { key: e.id, value: e.id }, names[e.id] || e.name || e.label || e.id))),
          !current && h("small", null, "跟随会话或手填模型时，请确认服务支持所选强度。"),
          current && !choices.length && h("small", null, "该模型未声明可选的思考强度。"),
          current && unlisted && h("small", null, "当前模型未声明此强度，请检查供应商设置。"));
      }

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
        } else if (runtimeKind === "realtime") {
          const interactive = adaptive.enabled ? adaptive : {provider:fastProvider, model:fastModelId};
          if (!!interactive.provider.trim() !== !!interactive.model.trim()) {
            setBusy(false); onError("交互模型的供应商和模型 ID 需要一起填写，或同时留空。"); return;
          }
          if (!!slowProvider.trim() !== !!slowModelId.trim()) {
            setBusy(false); onError("思考模型的供应商和模型 ID 需要一起填写，或同时留空。"); return;
          }
          for (const f of modelCatalog?.adaptiveFields || []) {
            const n=adaptive[f.key] ?? f.initial;
            if (adaptive.enabled && (!Number.isInteger(n) || n<f.min || n>f.max)) {
              setBusy(false); onError(f.label+"需填写 "+f.min+" 至 "+f.max+" 之间的整数。"); return;
            }
          }
          // Native mode hides the dual-mode editor. Keep its saved settings,
          // including the budget, without persisting a half-edited draft.
          const fastRoute = adaptive.enabled ? fastInit : initialModelRoute(interactive);
          const savedEffort = adaptive.enabled ? rtInit.fastModel?.reasoningEffort : fastEffort.trim();
          runtime = {
            kind: "realtime",
            ...(adaptive.enabled ? {adaptive:{...adaptive,enabled:true,turnMode:"native"},realtimeMode:"native"} : {realtimeMode:"dual"}),
            fastModel: (fastRoute.provider || savedEffort || rtInit.fastModel?.maxTokens)
              ? { ...fastRoute, reasoningEffort: savedEffort || undefined, maxTokens: rtInit.fastModel?.maxTokens }
              : null,
            slowModel: (slowProvider.trim() || slowModelId.trim() || slowEffort.trim())
              ? { provider: slowProvider.trim(), model: slowModelId.trim(), reasoningEffort: slowEffort.trim() || undefined }
              : null,
            fastPrompt: fastPrompt.trim(),
            fastPromptMode,
            slowPrompt: slowPrompt.trim(),
            slowPromptMode,
            slowTarget: slowTarget || "self",
            feedbackPolicy,
            fastBudget,
            slowExecution,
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
        { className: "dxb-editor-page" },
        h(
          "div",
          { className: "dxb-dialog" },
          h("div", { className: "dxb-dialog-head" }, h("span", { style: { flex: 1 } }, isNew ? "新建 Bot" : "编辑 " + bot.name), h("button", { className: "dxb-btn ghost", onClick: onClose }, "✕")),
          h(
            "div",
            { className: "dxb-dialog-body" },
            h("div", { className: "dxb-row" }, h("div", { className: "dxb-field" }, h("label", null, "名字"), h("input", { className: "dxb-input", value: name, placeholder: "例如：前端工程师 / 私人助理", onChange: function (e) { setName(e.target.value); } }))),
            h("div", { className: "dxb-field" }, h("label", null, "图标"), h("div", { className: "dxb-icons" }, ICON_IDS.map(function (id) { return h("button", { key: id, type: "button", className: "dxb-icon" + (id === glyphId(icon) ? " on" : ""), onClick: function () { setIcon(id); }, title: id }, h(BotGlyph, { icon: id, size: 18 })); }))),
            h("div", { className: "dxb-field" },
              h("label", null, runtimeKind === "realtime" ? "角色设定与工作规范（各模式共用）" : "角色设定与工作规范"),
              h("textarea", {
                className: "dxb-textarea",
                value: prompt,
                placeholder: runtimeKind === "realtime"
                  ? "例如，你是全栈开发搭档。优先说明用户能感知的变化，交付时附验证结果。"
                  : "例如：你是一名资深前端，偏保守，改动前先读现有代码……",
                onChange: function (e) { setPrompt(e.target.value); },
              })),
            h(
              "div",
              { className: "dxb-field" },
              h("label", null, "执行方式"),
              h(
                "select",
                { className: "dxb-select", value: runtimeKind, onChange: function (e) { setRuntimeKind(e.target.value); } },
                h("option", { value: "dsh" }, "DSH 会话（默认，可使用任务板工具与技能）"),
                h("option", { value: "realtime" }, "实时对话（可随时补充要求，任务完成后通知你）"),
                h("option", { value: "acp" }, "本机外部 agent（原生 Codex / Claude Code 或 ACP）"),
              ),
            ),
            runtimeKind === "realtime"
              ? h("div", { className: "dxb-runtime" },
                  h("div", { className: "dxb-field" },
                    h("label", null, "私聊运行模式"),
                    h("select",{className:"dxb-select","aria-label":"私聊运行模式",value:adaptive.enabled?"native":"dual",
                      onChange:e=>setAdaptive({...adaptive,enabled:e.target.value==="native",turnMode:"native"})},
                      h("option",{value:"dual"},"Fast + Slow · 双模型"),
                      h("option",{value:"native"},"Realtime Bot · DSH 原生 Loop")),
                    h("div",{className:"dxb-note"}, "模式切换在新建私聊或重启 DSH 后生效。群聊、原生语音和后台任务保留原有配置。")),
                  adaptive.enabled ? h(AdaptiveSettings,{value:adaptive,update:setAdaptive,models:flatCatalogModels,
                    fields:modelCatalog?.adaptiveFields||[],defaults:modelCatalog?.default}) :
                  h("div", { className: "dxb-field" },
                    h("label", null, "快模型（对话、轻量查询和任务协调）"),
                    flatCatalogModels.length > 0 && h("select", {
                      className: "dxb-select",
                      "aria-label": "交互模型",
                      value: (fastProvider && fastModelId) ? (fastProvider + "::" + fastModelId) : "",
                      onChange: e => {
                        setFastEffort("");
                        const v = e.target.value;
                        if (!v) { setFastProvider(""); setFastModelId(""); return; }
                        const idx = v.indexOf("::");
                        setFastProvider(v.slice(0, idx));
                        setFastModelId(v.slice(idx + 2));
                      },
                    },
                      h("option", { value: "" }, "跟随会话模型选择器 / DSH 默认模型"),
                      flatCatalogModels.map(m => h("option", { key: m.key, value: m.key }, m.providerName + " / " + m.modelName))
                    ),
                    h("div", { className: "dxb-row", style: { marginTop: "6px" } },
                      h("input", { className: "dxb-input", value: fastProvider, placeholder: "交互模型 Provider（留空跟随默认）", onChange: e => { setFastEffort(""); setFastProvider(e.target.value); } }),
                      h("input", { className: "dxb-input", value: fastModelId, placeholder: "交互模型 ID（如 deepseek-chat / flash）", onChange: e => { setFastEffort(""); setFastModelId(e.target.value); } })
                    ),
                  ),
                  h("div", { className: "dxb-field" },
                    h("label", null, adaptive.enabled ? "思考模型（复杂分析与后台任务）" : "思考模型（复杂分析和正式任务）"),
                    flatCatalogModels.length > 0 && h("select", {
                      className: "dxb-select",
                      "aria-label": "思考模型",
                      value: (slowProvider && slowModelId) ? (slowProvider + "::" + slowModelId) : "",
                      onChange: e => {
                        setSlowEffort("");
                        const v = e.target.value;
                        if (!v) { setSlowProvider(""); setSlowModelId(""); return; }
                        const idx = v.indexOf("::");
                        setSlowProvider(v.slice(0, idx));
                        setSlowModelId(v.slice(idx + 2));
                      },
                    },
                      h("option", { value: "" }, "跟随 DSH 默认模型"),
                      flatCatalogModels.map(m => h("option", { key: m.key, value: m.key }, m.providerName + " / " + m.modelName))
                    ),
                    h("div", { className: "dxb-row", style: { marginTop: "6px" } },
                      h("input", { className: "dxb-input", value: slowProvider, placeholder: "思考模型 Provider（留空跟随默认）", onChange: e => { setSlowEffort(""); setSlowProvider(e.target.value); } }),
                      h("input", { className: "dxb-input", value: slowModelId, placeholder: "思考模型 ID（如 deepseek-reasoner）", onChange: e => { setSlowEffort(""); setSlowModelId(e.target.value); } })
                    ),
                  ),
                  h("div", { className: "dxb-field" },
                    h("label", null, "私聊默认工作区"),
                    h("select", { className: "dxb-input", value: chatWorkspaceId, onChange: e => setHome(e.target.value) },
                      h("option", { value: "" }, "跟随 DSH 默认工作区"),
                      (props.workspaces || []).map(w => h("option", { key: w.id, value: w.id }, w.title || w.path)))
                  ),
                  !adaptive.enabled && h("details", { className: "dxb-advanced" },
                    h("summary", null, "分析方式与委派策略"),
                  h("div", { className: "dxb-field" },
                    h("label", null, "私聊深度思考方式"),
                    h("select", { className: "dxb-select", "aria-label": "私聊深度思考方式", value: slowExecution,
                      onChange: e => setSlowExecution(e.target.value) },
                      h("option", { value: "local" }, "后台推理（仅分析）"),
                      h("option", { value: "subagent" }, "DSH 原生子会话（优先继承对话，仅分析）")),
                    h("div", { className: "dxb-note" }, "两种方式都能分析和建议分工。明确要求「分工并执行」后，由任务板派发。群聊使用后台推理。")
                  ),
                    h("div", { style: { display: "grid", gap: "10px", paddingTop: "8px" } },
                      h("select", { className: "dxb-select", "aria-label": "委派策略", value: fastBudget.mode,
                        onChange: e => setFastBudget({ ...fastBudget, mode: e.target.value }) },
                        h("option", { value: "gradual" }, "渐进 · 先提醒，超限时交给慢模型"),
                        h("option", { value: "force" }, "强制 · 超限时直接交给慢模型"),
                        h("option", { value: "auto" }, "自主 · 持续操作，由 Slow 复核")),
                      fastBudget.mode !== "force" && h("div", { className: "dxb-row" },
                        budgetNumber("warnRound", "提醒轮次", 32),
                        budgetNumber("warnSeconds", "提醒时间（秒）", 3600)),
                      fastBudget.mode !== "auto" && h("div", { className: "dxb-row" },
                        budgetNumber("maxRounds", "最多推理轮数", 32),
                        budgetNumber("maxSeconds", "最长时间（秒）", 3600)),
                      fastBudget.mode !== "force" && h("textarea", { className: "dxb-textarea", maxLength: 2000,
                        placeholder: "委派提醒词（留空使用默认提示）", value: fastBudget.prompt,
                        onChange: e => setFastBudget({ ...fastBudget, prompt: e.target.value }) }),
                      h("div", { className: "dxb-note" }, "轮次从首次推理算起，耗时包含工具执行。任一条件满足即触发，提醒在下次推理时注入。",
                        fastBudget.mode === "auto" ? "自主模式不限制总轮数。连续操作每 32 轮或重复无进展时，由 Slow 判断是否继续。" : "设为 1 轮时，首批工具返回后由慢模型分析。已派发的任务直接返回任务号。")
                    )
                  ),
                  h("details", { className: "dxb-advanced" },
                    h("summary", null, adaptive.enabled ? "原有模式指令与后台任务设置" : "高级设置：快/慢专属 Prompt 定制与后台协同策略"),
                    h("div", { style: { display: "flex", flexDirection: "column", gap: "10px", paddingTop: "8px" } },
                      h("div", { className: "dxb-field" },
                        h("div", { className: "dxb-between" },
                          h("label", null, "快模型专属 Prompt（留空默认采用内置『快速响应与意图分流』规范）"),
                          h("span", { className: "dxb-flex" },
                            h("select", { className: "dxb-select", style: { width: "auto", padding: "2px 6px" }, value: fastPromptMode, onChange: e => setFastPromptMode(e.target.value) },
                              h("option", { value: "append" }, "追加到内置规范后"),
                              h("option", { value: "override" }, "完全替换内置规范")),
                            modelCatalog?.defaultPrompts?.fastPrompt && h("button", {
                              type: "button", className: "dxb-btn ghost",
                              onClick: () => { setFastPrompt(modelCatalog.defaultPrompts.fastPrompt); setFastPromptMode("override"); },
                            }, "载入内置模板"))
                        ),
                        h("textarea", { className: "dxb-textarea", value: fastPrompt, placeholder: "可选：定制快模型的说话篇幅、追问时机或调度习惯…", onChange: e => setFastPrompt(e.target.value) })
                      ),
                      h("div", { className: "dxb-field" },
                        h("div", { className: "dxb-between" },
                          h("label", null, "正式任务 Prompt（仅用于执行，留空使用默认规范）"),
                          h("span", { className: "dxb-flex" },
                            h("select", { className: "dxb-select", style: { width: "auto", padding: "2px 6px" }, value: slowPromptMode, onChange: e => setSlowPromptMode(e.target.value) },
                              h("option", { value: "append" }, "追加到内置规范后"),
                              h("option", { value: "override" }, "完全替换内置规范")),
                            modelCatalog?.defaultPrompts?.slowPrompt && h("button", {
                              type: "button", className: "dxb-btn ghost",
                              onClick: () => { setSlowPrompt(modelCatalog.defaultPrompts.slowPrompt); setSlowPromptMode("override"); },
                            }, "载入内置模板"))
                        ),
                        h("textarea", { className: "dxb-textarea", value: slowPrompt, placeholder: "可选：定制慢模型的代码规范、测试验证要求或交付格式…", onChange: e => setSlowPrompt(e.target.value) })
                      ),
                      h("div", { className: "dxb-row" },
                        h("div", { className: "dxb-field" },
                          h("label", null, "默认后台慢任务执行方"),
                          h("select", { className: "dxb-select", value: slowTarget, onChange: e => setSlowTarget(e.target.value) },
                            h("option", { value: "self" }, "自身后台慢模型会话（共享 Soul、技能与记忆）"),
                            h("option", { value: "orchestrator" }, "现有主控 Bot（多任务拆解与跨 Bot 编排）"),
                            (directory?.bots || []).filter(b => !b.archived && b.id !== bot.id).map(b =>
                              h("option", { key: b.id, value: b.id }, "指定 Bot：" + b.name + " (" + b.id + ")")
                            )
                          )
                        ),
                        h("div", { className: "dxb-field" },
                          h("label", null, "主动发消息策略"),
                          h("select", { className: "dxb-select", value: feedbackPolicy, onChange: e => setFeedbackPolicy(e.target.value) },
                            h("option", { value: "quiet" }, "需要决定、审批、受阻或交付时通知"),
                            h("option", { value: "milestone" }, "同时通知阶段进展")
                          )
                        )
                      )
                    )
                  ),
                  h("div", { className: "dxb-note" }, "在私聊中直接提问，在群聊中 @ 或回复 Bot。分析时可随时补充要求，执行任务时可查看进度和结果。")
                )
              : null,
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
                  h("div",{className:"dxb-field"},h("label",null,"引擎权限请求"),h("select",{className:"dxb-input",value:approval,onChange:e=>setApproval(e.target.value)},h("option",{value:"auto"},"自动放行（免确认）"),h("option",{value:"ask"},"逐次确认"),h("option",{value:"never"},"全部拒绝"))),
                  h("div",{className:"dxb-note"},!props.ready?"请启用 dsh-agent-acp 后再打开外部会话。":
                    ["codex-native","claude-native"].includes(agentId)?"原生模型和推理强度在这里设置。保存后可在 Bot 详情预览本机历史，从分支接续私聊。":"会话由 dsh-agent-acp 驱动，使用外部引擎的账号和权限。模型和推理强度以会话中的可选项为准。"),
                  current?.note&&h("div",{className:"dxb-note"},current.note),
                  agentId==="antigravity"&&h("div",{className:"dxb-note"},current?.ready?"已检测到 agy acp。如需登录，请在终端运行下方程序。 ":"安装 CLI 并登录后重新扫描。 ",
                    current?.ready&&h("div",{style:{userSelect:"all",overflowWrap:"anywhere"}},current.path),
                    h("a",{href:"https://antigravity.google/docs/cli/acp/",target:"_blank",rel:"noreferrer"},"官方指南")),
                )
              : null,
            h("div",{className:"dxb-note"},runtimeKind==="dsh"?"角色设定写入 DSH 系统提示，私聊和任务共用。":
              runtimeKind==="realtime"?"私聊和后台任务共享基础人设。专属技能与原生技能白名单作用于后台执行会话。":
              (delivery==="system"?"上次通过系统提示传递。":delivery==="message"?"上次随消息传递。":"优先写入系统提示，引擎不支持时随每条消息传递。")+" 修改角色、技能或引擎后，下次私聊将新开上下文。"),
            runtimeKind==="acp"&&delivery&&h("div",{className:"dxb-note"},props.delivery.listed?"上次会话已请求 MCP 工具清单。":"上次会话尚未确认加载 MCP 工具，专属技能和任务板可能不可用。"),
            runtimeKind==="acp"&&limited&&skills.length>0&&h("div",{className:"dxb-note"},"已保留原生技能选择，仅切回 DSH 时生效。"),
            h(BotLibrary,{selected:botSkills,change:setBotSkills,acp:runtimeKind==="acp",importing,setImporting}),
            (runtimeKind==="dsh"||runtimeKind==="realtime")&&h("details",{className:"dxb-advanced"},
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
    function TaskModal({onClose,busy,children,label="新建任务"}) {
      const ref=react.useRef(null);
      react.useLayoutEffect(()=>{
        const modal=ref.current;
        modal.showModal();
        modal.querySelector("input")?.focus({preventScroll:true});
        return ()=>modal.close();
      },[]);
      return createPortal(h("dialog",{
        ref,className:"dxb-mask dxb-task-modal","aria-label":label,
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
      const [useWorktree,setUseWorktree]=react.useState(false);
      const [gitInfo,setGitInfo]=react.useState(null);
      react.useEffect(()=>{
        if (!ws) { setGitInfo(null); return; }
        let alive = true;
        api("/workspaces/"+encodeURIComponent(ws)+"/git").then(d=>{ if(alive) setGitInfo(d); }).catch(()=>{ if(alive) setGitInfo(null); });
        return ()=>{ alive = false; };
      },[ws]);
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
                ...(useWorktree && gitInfo?.isGit ? { worktree: { enabled: true, baseBranch: gitInfo.branch || null } } : {}),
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
            gitInfo?.isGit && h("label",{className:"dxb-check"},
              h("input",{type:"checkbox",checked:useWorktree,onChange:e=>setUseWorktree(e.target.checked)}),
              "在独立 Git Worktree 中执行（基于 "+(gitInfo.branch||"HEAD")+" 创建任务分支，避免多任务并行改同一目录）"),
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

    function RoomsIcon() {
      return h(
        "svg",
        { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" },
        h("path", { d: "M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v6a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.2A.5.5 0 0 1 5 17.8V15H6.5" }),
        h("circle", { cx: 9, cy: 9.5, r: 0.9, fill: "currentColor" }),
        h("circle", { cx: 12, cy: 9.5, r: 0.9, fill: "currentColor" }),
        h("circle", { cx: 15, cy: 9.5, r: 0.9, fill: "currentColor" }),
      );
    }

    function RoomsBadge({ wide }) {
      const rooms = watchDirectory().rooms || [];
      const running = rooms.reduce((n, r) => n + Object.values(r.botCursors || {}).filter(c => c && c.status === "running").length, 0);
      return wide && running ? h("span", { className: "dxb-counter", title: running + " 个 Bot 正在群聊中发言" }, "● " + running) : null;
    }

    function NewRoomDialog({ bots, members=[], me, workspaces, initialWs, onClose, onCreated, onError }) {
      const others=members.filter(m=>m.id!==roomIdentity(me).id);
      const [people,setPeople]=react.useState([]);
      const activeBots = (bots || []).filter(b => !b.archived);
      const [title, setTitle] = react.useState("");
      const [ws, setWs] = react.useState(initialWs || workspaces.find(w => w.default)?.id || workspaces[0]?.id || "");
      const [picked, setPicked] = react.useState(() => activeBots.slice(0, 3).map(b => b.id));
      const [dispatchMode, setDispatchMode] = react.useState("sequential");
      const [maxHops, setMaxHops] = react.useState(3);
      const [busy, setBusy] = react.useState(false);

      function toggleBot(id) {
        setPicked(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
      }

      async function save() {
        if (!title.trim() || busy) return;
        setBusy(true);
        try {
          const { room } = await api("/rooms", {
            method: "POST",
            body: { title: title.trim(), workspaceId: ws || null, botIds: picked, memberIds:people, dispatchMode, maxHops: Number(maxHops) },
          });
          onCreated(room);
        } catch (err) {
          onError(err.message);
        } finally {
          setBusy(false);
        }
      }

      return h("div", { className: "dxb-mask", onClick: e => { if (e.target === e.currentTarget && !busy) onClose(); } },
        h("div", { className: "dxb-dialog" },
          h("div", { className: "dxb-dialog-head" },
            h("span", { style: { flex: 1 } }, "新建群聊"),
            h("button", { className: "dxb-btn ghost", disabled: busy, onClick: onClose }, "✕")),
          h("div", { className: "dxb-dialog-body" },
            h("div", { className: "dxb-field" },
              h("label", null, "群聊名称"),
              h("input", { className: "dxb-input", value: title, placeholder: "例如：订单重构架构评审", onChange: e => setTitle(e.target.value) })),
            h("div", { className: "dxb-row" },
              h("div", { className: "dxb-field" },
                h("label", null, "绑定工作区"),
                h("select", { className: "dxb-select", value: ws, onChange: e => setWs(e.target.value) },
                  h("option", { value: "" }, "不绑定（使用默认工作区）"),
                  workspaces.map(w => h("option", { key: w.id, value: w.id }, (w.title ? w.title + " · " : "") + shortPath(w.path))))),
              h("div", { className: "dxb-field" },
                h("label", null, "@多个 Bot 时调度方式"),
                h("select", { className: "dxb-select", value: dispatchMode, onChange: e => setDispatchMode(e.target.value) },
                  h("option", { value: "sequential" }, "按 @ 顺序接力（推荐）"),
                  h("option", { value: "parallel" }, "并行同时回复"))),
              h("div", { className: "dxb-field" },
                h("label", null, "Bot 互 @ 最大跳数"),
                h("select", { className: "dxb-select", value: String(maxHops), onChange: e => setMaxHops(Number(e.target.value)) },
                  [0, 1, 2, 3, 4, 5].map(n => h("option", { key: n, value: String(n) }, n === 0 ? "0（禁止互 @）" : n + " 跳"))))),
            h("div", { className: "dxb-field" },
              others.length>0 && h("div",{className:"dxb-field"},
                h("label",null,"添加成员"),
                h("div",{className:"dxb-flex"},others.map(m=>h("label",{key:m.id,title:m.id},
                  h("input",{type:"checkbox",checked:people.includes(m.id),onChange:()=>setPeople(prev=>
                    prev.includes(m.id)?prev.filter(id=>id!==m.id):[...prev,m.id])}),m.name)))),
              h("label", null, "拉入群聊的 Bot（已选 " + picked.length + " 个）"),
              activeBots.length
                ? h("div", { className: "dxb-flex" }, activeBots.map(b => h("label", { key: b.id, className: "dxb-inline", style: { cursor: "pointer" } },
                    h("input", { type: "checkbox", checked: picked.includes(b.id), onChange: () => toggleBot(b.id) }),
                    h(BotGlyph, { icon: b.icon, size: 13 }),
                    workspaceBotLabel(b))))
                : h("small", { className: "dxb-muted" }, "还没有可用的 Bot，可以先建群聊，之后再添加。"))),
          h("div", { className: "dxb-dialog-foot" },
            h(Action, { disabled: busy, onClick: onClose }, "取消"),
            h(Action, { primary: true, disabled: busy || !title.trim(), onClick: save }, busy ? "创建中…" : "创建群聊"))));
    }

    function roomText(message) {
      if (!message.action) return message.text;
      const match=message.text.match(/^\[genui-action\] (.+?) (\{.*\})$/s);
      if (!match) return "已提交组件操作";
      try {
        const payload=JSON.parse(match[2]);
        const value=payload.selected ?? payload.label ?? match[1];
        return "已提交 · "+String(value).slice(0,100);
      } catch { return "已提交组件操作"; }
    }

    function roomMedia(room,message,task) {
      const sid=task?.sessionId || (message.sender?.kind==="bot" && message.backingSessionId);
      return {workspaceId:task?.workspaceId || room.workspaceId,room:true,roomId:room.id,
        sessionId:sid && !sid.startsWith("room:") ? sid : null};
    }

    function RoomInspector({room,bot,message,feed,live,rows,close,follow,error}) {
      const [history,setHistory]=react.useState([]);
      const [more,setMore]=react.useState(true);
      const [loading,setLoading]=react.useState(false);
      const [problem,fail]=react.useState("");
      const list=react.useRef(null), selected=react.useRef(null);
      const sid=message ? message.backingSessionId : live?.sessionId || room.botCursors?.[bot.id]?.sessionId;
      const real=sid && !sid.startsWith("room:");
      const id="room:"+room.id+":"+bot.id;
      const combined=new Map(history.map(item=>[item.id,item]));
      const targets=new Set(feed.filter(m=>m.sender.kind==="bot" && m.sender.id===bot.id).map(m=>m.replyTo));
      for(const m of feed) if (m.roomId===room.id && (targets.has(m.id) || m.id===live?.triggerId ||
        (m.sender.kind==="bot" && m.sender.id===bot.id) || m.mentions?.some(ref=>ref.kind==="bot" && ref.id===bot.id))) combined.set(m.id,m);
      const records=[...combined.values()].sort((a,b)=>a.seq-b.seq);
      async function earlier(before) {
        setLoading(true); fail("");
        try {
          const data=await api("/rooms/"+room.id+"/messages?botId="+encodeURIComponent(bot.id)+"&limit=60"+(before?"&beforeSeq="+before:""));
          setMore(data.messages.length===60);
          setHistory(prev=>[...data.messages,...prev]);
        } catch(e) {fail(e.message);}
        finally {setLoading(false);}
      }
      react.useEffect(()=>{earlier();},[]);
      react.useLayoutEffect(()=>{
        if (!list.current) return;
        if (selected.current) list.current.scrollTop=selected.current.offsetTop-list.current.offsetTop-45;
        else if (!message) list.current.scrollTop=list.current.scrollHeight;
      },[message?.id,history.length>0,records.at(-1)?.id]);
      return h("aside",{className:"dxb-room-inspect","aria-label":bot.name+" 的群内会话",
        onKeyDown:e=>{if(e.key==="Escape")close();}},
        h("header",null,h(BotGlyph,{icon:bot.icon || "robot",size:17}),
          h("strong",{style:{flex:1}},bot.name+" · "+(message?"消息详情":live?"执行现场":"群内会话")),
          h("button",{type:"button",className:"dxb-icon-btn","aria-label":"关闭会话详情",onClick:close},"×")),
        h("section",{ref:list},
          more && h(Action,{disabled:loading,onClick:()=>earlier(records[0]?.seq)},loading?"读取中…":"更早的记录"),
          problem && h("div",{role:"alert"},problem),
          !records.length && !loading && h("div",{className:"dxb-empty"},"还没有群内发言。可以先 @ 这位 Bot。"),
          records.map(m=>{
            const chosen=m.id===message?.id;
            const parent=combined.get(m.replyTo) || feed.find(p=>p.id===m.replyTo);
            return h("article",{key:m.id,ref:chosen?selected:null,className:chosen?"selected":""},
              h("div",{className:"dxb-muted"},m.sender.name+" · #"+m.seq+" · "+new Date(m.at).toLocaleString(),
                m.turn!=null && " · 执行轮次 "+m.turn),
              parent && h("div",{className:"dxb-room-quote"},"回复 #"+parent.seq+" · "+parent.text.slice(0,120)),
              m.tools?.length>0 && h("div",{className:"dxb-muted"},"调用工具 · "+m.tools.join(" → ")),
              m.action ? roomText(m) : h(Markdown,{text:m.text,task:roomMedia(room,m)}));
          }),
          live && h("article",{role:"status"},h("strong",null,live.detail || "正在处理…"),
            live.tools?.length>0 && h("div",{className:"dxb-muted"},live.tools.join(" → "))),
          rows.map(item=>h(TemporaryWorkRow,{key:item.id,item,owner:bot.name,workSessionId:id}))),
        h("footer",null,
          real && h(Action,{onClick:()=>openExistingSession(sid).then(ok=>{if(!ok)error("无法打开该执行会话。");}).catch(e=>error(e.message))},"打开完整会话"),
          room.botIds.includes(bot.id) && h(Action,{primary:true,onClick:follow},message?"回复这条消息":"在群里补充")));
    }

    function mergeRoomMessage(messages,next) {
      if(messages.some(m=>m.id===next.id))return messages;
      const index=messages.findIndex(m=>m.seq>next.seq);
      return index<0 ? [...messages,next] : [...messages.slice(0,index),next,...messages.slice(index)];
    }

    function roomQuestionSource(messages, task) {
      return task?.waitingUser?.id && messages.find(m => m.taskCard?.taskId === task.id &&
        m.taskCard.questionId === task.waitingUser.id);
    }

    function RoomTasks({state, actions, tasks, taskId, messages, openTask, close, reply, dialogOpen, activeRoom}) {
      const panel = react.useRef(null);
      const task = tasks.find(t => t.id === taskId);
      const question = roomQuestionSource(messages, task);
      react.useLayoutEffect(() => {
        if (!dialogOpen) panel.current?.focus({preventScroll:true});
      }, [taskId, dialogOpen]);
      return h("aside", {className:"dxb-room-inspect dxb-room-tasks", ref:panel, tabIndex:-1,
        "aria-label":"群聊关联任务", onKeyDown:e=>{
          if (!dialogOpen && e.key==="Escape" && !e.nativeEvent?.isComposing && !e.defaultPrevented) {
            e.stopPropagation();
            close();
          }
        }},
        h("header", null,
          taskId && tasks.length>(task?1:0) && h(Action,{onClick:()=>openTask(null)},"‹ 任务列表"),
          h("strong",{style:{flex:1}},taskId?"任务详情":"关联任务 ("+tasks.length+")"),
          h(Action,{onClick:close,title:"关闭任务侧栏 (Esc)"},"返回群聊")),
        task ? h(TaskSummary, {key:task.id, task, state:{...state,tasks}, actions,
          room:{openTask,media:roomMedia(activeRoom,{},task),answer:question && (()=>reply(question))}}) :
        taskId || !tasks.length ? h("section",{className:"dxb-muted"},"任务已移除或不再关联此群聊。") :
        h("section", null, tasks.map(t=>h(TaskItem,{key:t.id,task:t,state,onOpen:item=>openTask(item.id)}))));
    }

    function RoomIdentityEditor({me,actions}) {
      const [name,edit]=react.useState(null);
      if (me.source==="gateway") return h("span",null,me.name);
      if (name===null) return h(Action,{onClick:()=>edit(me.name),title:me.name},"修改昵称");
      return h("form",{className:"dxb-flex",onSubmit:async e=>{
        e.preventDefault();
        if (!name.trim()) return;
        const updated={id:me.id,name:name.trim()};
        try {
          await api("/members/me",{method:"POST",body:updated});
          if (getLocalMember()) setLocalMember(updated);
          else {
            guest=updated;
            try {localStorage.setItem("dsh-bots.room-member",JSON.stringify(guest));} catch {}
          }
          edit(null);
          await actions.reload();
        } catch(err) {actions.error(err.message);}
      }},
        h("input",{className:"dxb-input","aria-label":"群聊昵称",autoFocus:true,maxLength:80,
          style:{width:145},value:name,onChange:e=>edit(e.target.value)}),
        h("button",{className:"dxb-btn primary",type:"submit",disabled:!name.trim()},"保存昵称"),
        h(Action,{onClick:()=>edit(null)},"取消"));
    }

    function RoomsView({ state, actions, selectedRoomId, onSelectRoom, onNewRoom, dialogOpen, dock }) {
      const rooms = state.rooms || [];
      const bots = state.bots || [];
      const workspaces = state.workspaces || [];
      const members = state.members || [];
      const tasks = state.tasks || [];
      const me = roomIdentity(state.me);
      const [wsFilter, setWsFilter] = react.useState("");
      const [messages, setMessages] = react.useState([]);
      const [loadingMsgs, setLoadingMsgs] = react.useState(false);
      const [liveBots, setLiveBots] = react.useState({});
      const [inspection,inspect] = react.useState(null);
      const [roomWork, setRoomWork] = react.useState({});
      const [roomProgress, setRoomProgress] = react.useState({});
      const [openTask, setOpenTask] = react.useState(null);
      const [reply, setReply] = react.useState(null);
      const [lastRead, setLastRead] = react.useState(null);
      const roomRef = react.useRef(null);
      const followFeed = react.useRef(true);
      const drafts = react.useRef(new Map());
      const [nowTick, setNowTick] = react.useState(() => Date.now());
      const [text, setText] = react.useState("");
      const [sending, setSending] = react.useState(false);
      const [mentionState, setMentionState] = react.useState(null); // { start, end, query, index }
      const [menu,setMenu]=react.useState(false);
      const mentionLabels=react.useRef(new Map());
      const feedRef = react.useRef(null);
      const inputRef = react.useRef(null);

      const visibleRooms = rooms.filter(r => !wsFilter || r.workspaceId === wsFilter);
      const activeRoom = visibleRooms.find(r => r.id === selectedRoomId) || visibleRooms[0] || null;
      const roomBots = activeRoom ? bots.filter(b => !b.archived && (activeRoom.botIds || []).includes(b.id)) : [];
      const roomMembers = (activeRoom?.memberIds || []).map(id=>members.find(m=>m.id===id) ||
        (id===me.id ? me : messages.find(m=>m.sender?.kind==="human" && m.sender.id===id)?.sender || {id,name:id}));
      const memberName=m=>roomMembers.some(other=>other.id!==m.id && other.name===m.name)
        ? m.name+" · "+m.id.slice(-5) : m.name;
      const roomWs = activeRoom ? workspaceOf(workspaces, activeRoom.workspaceId) : null;
      const linkedRoomTasks = activeRoom ? tasks.filter(t => t.sourceRoomId === activeRoom.id || t.id === activeRoom.taskId) : [];
      const taskOpener = react.useRef(null);
      function showRoomTask(taskId) {
        if (inspection?.kind !== "tasks") taskOpener.current = document.activeElement;
        inspect({roomId:activeRoom.id,kind:"tasks",taskId});
      }
      function closeRoomTask() {
        inspect(null);
        const target = taskOpener.current;
        (target?.isConnected ? target : inputRef.current)?.focus({preventScroll:true});
      }

      const replyTarget = reply?.roomId === activeRoom?.id ? reply : null;
      const roomQuestions = linkedRoomTasks.filter(t => t.waitingUser?.id && !["done","canceled"].includes(t.status)).sort(byPriority);
      const referenced = new Map(messages.map(m => [m.id,m]));
      const latestResults = new Map();
      const latestCards = new Map();
      for (const message of messages) {
        if (message.analysisResult) latestResults.set(message.analysisResult.id, message.id);
        if (message.taskCard) latestCards.set(message.taskCard.taskId, message.id);
      }
      const unread = lastRead == null ? 0 : messages.filter(m => m.seq > lastRead).length;
      function returnToLatest() {
        followFeed.current = true;
        setLastRead(null);
        const feed = feedRef.current;
        if (feed) feed.scrollTop = feed.scrollHeight;
      }
      const loadMessages = react.useCallback((roomId) => {
        if (!roomId) { setMessages([]); setLiveBots({}); return; }
        setLoadingMsgs(true);
        api("/rooms/" + roomId + "/messages?limit=120")
          .then(d => {
            if (roomRef.current !== roomId) return;
            setMessages(prev => {
              const merged = new Map((d.messages || []).map(m => [m.id,m]));
              for (const msg of prev) if (msg.roomId === roomId) merged.set(msg.id,msg);
              return [...merged.values()].sort((a,b) => a.seq - b.seq);
            });
            const map = {};
            (d.progress || []).forEach(p => { if (p && p.botId && p.status === "running") map[p.botId] = p; });
            setLiveBots(map);
            setLoadingMsgs(false);
          })
          .catch(e => { setLoadingMsgs(false); actions.error(e.message); });
      }, [actions.error]);

      react.useLayoutEffect(() => {
        const id = activeRoom?.id;
        roomRef.current = id;
        if (id && id!==selectedRoomId) onSelectRoom(id);
        setMenu(false);
        inspect(null);
        followFeed.current = true;
        setLastRead(null);
        setMessages([]); setLiveBots({}); setRoomWork({}); setMentionState(null);
        setRoomProgress({}); setOpenTask(null);
        setText(drafts.current.get(id)?.text || "");
        setReply(drafts.current.get(id)?.reply || null);
        if (id) loadMessages(id);
      }, [activeRoom?.id, loadMessages]);

      react.useEffect(() => {
        if (roomRef.current === activeRoom?.id) drafts.current.set(activeRoom?.id, { text, reply:replyTarget });
      }, [text, reply]);

      react.useEffect(() => subscribeSse((ev, data) => {
        if (!activeRoom) return;
        if (ev === "realtime.work" && data?.roomId === activeRoom.id) {
          setRoomWork(prev => ({ ...prev, [data.sessionId]:data.rows }));
        }
        if (ev === "realtime.task_progress" && data?.conversationId?.startsWith("room:" + activeRoom.id + ":")) {
          setRoomProgress(prev => ({...prev,[data.taskId]:data}));
        }
        if (ev === "realtime.reconnected") { setRoomWork({}); setRoomProgress({}); loadMessages(activeRoom.id); actions.reload(); }
        if (ev === "room.message" && data?.roomId === activeRoom.id && data.message) {
          // Board events may arrive after the speaker goes idle. Refresh the
          // actual task session even when this chat is a background tab.
          if (data.message.taskCard || data.message.sender?.kind==="human" && !activeRoom.memberIds?.includes(data.message.sender.id)) actions.reload();
          setMessages(prev=>mergeRoomMessage(prev,data.message));
        } else if (ev === "room.status" && data?.roomId === activeRoom.id && data.botId) {
          setLiveBots(prev => {
            const next = { ...prev };
            if (data.status === "running") {
              next[data.botId] = { ...(prev[data.botId] || {}), ...data };
            } else {
              delete next[data.botId];
            }
            return next;
          });
          if (data.status !== "running") actions.reload();
        }
      }), [activeRoom?.id, actions.reload, loadMessages]);

      // Merge live SSE progress with room.botCursors fallback so running bots always show up
      const workingBots = react.useMemo(() => {
        if (!activeRoom) return [];
        const map = { ...liveBots };
        Object.entries(activeRoom.botCursors || {}).forEach(([botId, cur]) => {
          if (cur && cur.status === "running" && !map[botId]) {
            map[botId] = { botId, status: "running", stage: "thinking", detail: "正在思考处理…", sessionId: cur.sessionId || null, startedAt: Date.now() };
          }
        });
        return Object.values(map);
      }, [activeRoom, liveBots]);

      react.useEffect(() => {
        if (!workingBots.length) return;
        setNowTick(Date.now());
        const timer = setInterval(() => setNowTick(Date.now()), 1000);
        return () => clearInterval(timer);
      }, [workingBots.length]);

      react.useEffect(() => {
        const el = feedRef.current;
        if (el && followFeed.current) el.scrollTop = el.scrollHeight;
      }, [messages.length, workingBots.length, activeRoom?.id]);

      function memberChoice(m) {
        const label=memberName(m).replace(/[\[\]\r\n\\]/g," ");
        return {kind:"member",id:m.id,label,desc:"成员",insert:"@"+label+" ",
          wire:"@["+label+"](dsh-member:"+encodeURIComponent(m.id).replace(/\(/g,"%28").replace(/\)/g,"%29")+")"};
      }
      function rememberMention(item) {
        if (!item.wire) return;
        const labels=mentionLabels.current;
        if (!labels.has(activeRoom.id)) labels.set(activeRoom.id,new Map());
        labels.get(activeRoom.id).set(item.insert.trim(),item.wire);
      }
      function encodeMentions(value) {
        const entries=mentionLabels.current.get(activeRoom.id);
        if (!entries?.size) return value;
        const keys=[...entries.keys()].sort((a,b)=>b.length-a.length).map(s=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"));
        return value.replace(new RegExp("(^|\\s)("+keys.join("|")+")(?=$|[\\s,，。！？!?：:])","gu"),
          (_,space,name)=>space+entries.get(name));
      }

      function mentionCandidates(query) {
        const q = String(query || "").trim().toLowerCase();
        const out = [];
        roomBots.forEach(b => {
          const hay = [b.name, b.id, isAcpBot(b) ? (b.runtime?.label || "acp") : "dsh", b.isOrchestrator ? "主控" : ""].join(" ").toLowerCase();
          if (!q || hay.includes(q)) {
            out.push({ kind: "bot", id: b.id, label: b.name, icon: b.icon, desc: workspaceBotLabel(b), insert:"@"+b.name+(roomMembers.some(m=>m.name===b.name)?" (Bot)":"")+" ",wire:formatBotWire(b) });
          }
        });
        roomMembers.filter(m=>m.id!==me.id).forEach(m=>{
          if (!q || (m.name+" "+m.id).toLowerCase().includes(q)) out.push(memberChoice(m));
        });
        if (q) {
          tasks.filter(t => (t.id + " " + t.title).toLowerCase().includes(q)).slice(0, 6).forEach(t => {
            out.push({ kind: "task", id: t.id, label: t.id + " " + t.title, desc: STATUS_LABEL[t.status] || t.status, insert: "@" + t.id + " " });
          });
        }
        return out;
      }

      const candidates = mentionState ? mentionCandidates(mentionState.query) : [];

      function handleTextChange(e) {
        const val = e.target.value;
        setText(val);
        const pos = e.target.selectionStart ?? val.length;
        const before = val.slice(0, pos);
        const m = before.match(/(?:^|\s)@([^\s@]{0,40})$/);
        if (m) {
          const atIdx = before.length - m[1].length - 1;
          setMentionState({ start: atIdx, end: pos, query: m[1], index: 0 });
        } else {
          setMentionState(null);
        }
      }

      function insertReference(value,mention=false) {
        const el=inputRef.current;
        if (!el) return;
        const pos=el.selectionStart ?? text.length;
        const before=text.slice(0,pos);
        const prefix=before && !/\s$/.test(before) ? " " : "";
        const addition=prefix+(mention ? "@" : "\x60"+value+"\x60 ");
        const caret=pos+addition.length;
        handleTextChange({target:{value:before+addition+text.slice(el.selectionEnd??pos),selectionStart:caret}});
        requestAnimationFrame(()=>{if(el.isConnected){el.focus();el.setSelectionRange(caret,caret);}});
      }

      function applyMention(item) {
        rememberMention(item);
        if (!mentionState) {
          setText(prev => (prev && !/\s$/.test(prev) ? prev + " " : prev) + item.insert);
          inputRef.current?.focus();
          return;
        }
        const next = text.slice(0, mentionState.start) + item.insert + text.slice(mentionState.end);
        setText(next);
        setMentionState(null);
        setTimeout(() => {
          const el = inputRef.current;
          if (el) {
            const caret = mentionState.start + item.insert.length;
            el.focus();
            try { el.setSelectionRange(caret, caret); } catch { /* ignore */ }
          }
        }, 0);
      }

      const actionErrors=react.useRef(actions.error);
      actionErrors.current=actions.error;
      const sendAction=react.useCallback(async(message,text)=>{
        if (roomRef.current!==message.roomId) return;
        try {
          const res=await api("/rooms/"+message.roomId+"/messages",{method:"POST",
            body:{text,replyTo:message.id,action:true,genui:true}});
          if (roomRef.current===message.roomId && res.message)
            setMessages(prev=>mergeRoomMessage(prev,res.message));
        } catch (error) { actionErrors.current(error.message); throw error; }
      },[]);
      function quickMentionBot(bot) {
        const item=mentionCandidates(bot.id).find(c=>c.kind==="bot" && c.id===bot.id);
        if(item)rememberMention(item);
        const wire = item?.insert || formatBotWire(bot)+" ";
        setText(prev => (prev && !/\s$/.test(prev) ? prev + " " : prev) + wire);
        inputRef.current?.focus();
      }

      async function send() {
        if (!activeRoom || !text.trim() || sending) return;
        setSending(true);
        const bodyText = text.trim();
        const encoded=encodeMentions(bodyText);
        const previousLabels=mentionLabels.current.get(activeRoom.id);
        mentionLabels.current.delete(activeRoom.id);
        returnToLatest();
        setReply(null);
        setText("");
        setMentionState(null);
        try {
          const res = await api("/rooms/" + activeRoom.id + "/messages", { method: "POST", body: { text: encoded, replyTo:replyTarget?.id, genui:roomAdapters.size>0 } });
          if (roomRef.current !== activeRoom.id) return;
          if (res.message) {
            setMessages(prev=>mergeRoomMessage(prev,res.message));
          }
          if (res.triggeredBotIds?.length) {
            const started = Date.now();
            setLiveBots(prev => {
              const next = { ...prev };
              res.triggeredBotIds.forEach((botId, idx) => {
                if (!next[botId]) {
                  next[botId] = {
                    botId,
                    status: "running",
                    startedAt: started,
                    stage: idx === 0 || activeRoom.dispatchMode === "parallel" ? "queued" : "waiting",
                    detail: idx === 0 || activeRoom.dispatchMode === "parallel" ? "已收到点名，正在启动思考…" : "排队等待前一位 Bot 发言…",
                    sessionId: activeRoom.botCursors?.[botId]?.sessionId || null,
                  };
                }
              });
              return next;
            });
            actions.reload();
          }
        } catch (err) {
          if (previousLabels && !mentionLabels.current.has(activeRoom.id)) mentionLabels.current.set(activeRoom.id,previousLabels);
          if (roomRef.current === activeRoom.id) {
            setText(prev => prev || bodyText); setReply(replyTarget);
          } else drafts.current.set(activeRoom.id, { text:bodyText, reply:replyTarget });
          actions.error(err.message);
        } finally {
          setSending(false);
        }
      }

      async function convertToTask(msg) {
        const title = window.prompt("新任务标题：", msg.text.split(/\r?\n/)[0].slice(0, 60));
        if (!title || !title.trim()) return;
        try {
          const { task } = await api("/rooms/" + activeRoom.id + "/tasks", {
            method: "POST",
            body: { title: title.trim(), messageIds: [msg.id], assignee: msg.sender?.kind === "bot" ? { kind: "bot", id: msg.sender.id } : null },
          });
          actions.notice("已创建任务 " + task.id);
          await actions.reload();
          loadMessages(activeRoom.id);
        } catch (err) { actions.error(err.message); }
      }

      async function saveToMemory(msg) {
        const title = window.prompt("写入工作区公共记忆的标题：", msg.text.split(/\r?\n/)[0].slice(0, 60));
        if (!title || !title.trim()) return;
        try {
          await api("/rooms/" + activeRoom.id + "/messages/" + msg.id + "/memory", { method: "POST", body: { title: title.trim() } });
          actions.notice("已沉淀到工作区公共记忆");
        } catch (err) { actions.error(err.message); }
      }

      async function toggleRoomBot(botId) {
        if (!activeRoom) return;
        const current = activeRoom.botIds || [];
        const next = current.includes(botId) ? current.filter(id => id !== botId) : [...current, botId];
        try {
          await api("/rooms/" + activeRoom.id, { method: "PATCH", body: { botIds: next } });
          await actions.reload();
        } catch (err) { actions.error(err.message); }
      }

      async function toggleDispatchMode() {
        if (!activeRoom) return;
        const next = activeRoom.dispatchMode === "parallel" ? "sequential" : "parallel";
        try {
          await api("/rooms/" + activeRoom.id, { method: "PATCH", body: { dispatchMode: next } });
          await actions.reload();
        } catch (err) { actions.error(err.message); }
      }

      async function removeRoom() {
        if (!activeRoom || !window.confirm("删除群聊「" + activeRoom.title + "」？关联的任务与记忆不会被删除。")) return;
        try {
          await api("/rooms/" + activeRoom.id, { method: "DELETE" });
          onSelectRoom("");
          await actions.reload();
        } catch (err) { actions.error(err.message); }
      }

      function quote(msg) {
        if (msg.taskCard) return msg.taskCard.taskId + " · " + msg.taskCard.title;
        const topic = msg.analysisOrigin && referenced.get(msg.analysisOrigin);
        return (msg.sender?.name || "成员") + " · " + renderMessageText(topic?.text || msg.text).replace(/\*\*/g, "").slice(0,100);
      }

      function renderMessageText(raw) {
        // Render wire bot mentions as readable `@BotName` inside Markdown.
        return String(raw || "").replace(/@\[([^\]\n]+)\]\(dsh-(?:bot|member):[^)\n]+\)/g, "**@$1**");
      }

      react.useLayoutEffect(()=>{
        if (dock && dock.roomId!==activeRoom?.id) {roomRequest++;setRoomDock(null);host("layout")?.selectPanel("dsh-bots-rooms");}
        return ()=>{roomRequest++;};
      },[activeRoom?.id]);
      const managing=inspection?.kind==="members" && inspection.roomId===activeRoom?.id;
      return h("div", { className: "dxb-rooms-layout"+(dock?" docked":""),
        onKeyDown:e=>{if(e.key==="Escape" && !dialogOpen && !e.nativeEvent?.isComposing){
          if(menu)setMenu(false);
          else if(managing)inspect(null);
        }}},
        menu && h("button",{type:"button",className:"dxb-room-shade","aria-label":"关闭群列表",onClick:()=>setMenu(false)}),
        menu && h("div", { className: "dxb-items dxb-room-list" },
          h("div", { className: "dxb-flex", style: { marginBottom: 8 } },
            h("select", { className: "dxb-select", style: { flex: 1 }, value: wsFilter, onChange: e => setWsFilter(e.target.value), "aria-label": "按工作区筛选群聊" },
              h("option", { value: "" }, "全部工作区"),
              workspaces.map(w => h("option", { key: w.id, value: w.id }, w.title || shortPath(w.path) || w.id))),
            h(Action, { primary: true, onClick: () => {setMenu(false);onNewRoom(wsFilter);} }, "＋ 建群")),
          !visibleRooms.length
            ? h("div", { className: "dxb-empty" }, "还没有群聊，点「＋ 建群」拉上同事和多个 Bot 一起讨论。")
            : visibleRooms.map(r => {
                const runningCount = Object.values(r.botCursors || {}).filter(c => c && c.status === "running").length;
                const rws = workspaceOf(workspaces, r.workspaceId);
                return h("button", {
                  key: r.id, type: "button",
                  className: "dxb-item" + (activeRoom && r.id === activeRoom.id ? " active" : ""),
                  onClick: () => {setMenu(false);onSelectRoom(r.id);},
                },
                  h("span", { className: "dxb-between" },
                    h("strong", null, r.title),
                    runningCount > 0 && h("small", { className: "dxb-status in_progress" }, "发言中 " + runningCount)),
                  h("small", null, (rws?.title || shortPath(rws?.path) || "默认工作区") + " · " + (r.botIds?.length || 0) + " Bot"),
                  r.lastMessagePreview && h("small", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, r.lastMessagePreview.replace(/@\[([^\]]+)\]\(dsh-(?:bot|member):[^)]+\)/g,"@$1")));
              })),
        !activeRoom
          ? h("div", { className: "dxb-blank" },
              h("h3", null, rooms.length ? "当前工作区还没有群聊" : "新建群聊"),
              h("p", null, "和同事一起讨论，需要 Bot 参与时输入 @。"),
              rooms.length>0 && h(Action,{onClick:()=>setMenu(true)},"切换群聊"),
              h(Action, { primary: true, onClick: () => onNewRoom(wsFilter) }, "＋ 新建群聊"))
          : h("div", { className: "dxb-room-main" },
              inspection?.roomId===activeRoom.id && inspection.kind==="tasks" && h(RoomTasks,{
                state,actions,tasks:linkedRoomTasks,taskId:inspection.taskId,messages,dialogOpen,activeRoom,
                openTask:showRoomTask,close:closeRoomTask,
                reply:m=>{inspect(null);setReply(m);inputRef.current?.focus();}}),
              inspection?.roomId===activeRoom.id && inspection.bot && h(RoomInspector,{
                key:activeRoom.id+":"+inspection.bot.id+":"+(inspection.message?.id || "live"),
                room:activeRoom,bot:inspection.bot,message:inspection.message,feed:messages,
                live:workingBots.find(b=>b.botId===inspection.bot.id),error:actions.error,
                rows:roomWork["room:"+activeRoom.id+":"+inspection.bot.id] || state.realtimeWork?.["room:"+activeRoom.id+":"+inspection.bot.id] || [],
                close:()=>inspect(null),follow:()=>{
                  inspect(null);
                  if (inspection.message) {setReply(inspection.message);inputRef.current?.focus();}
                  else quickMentionBot(inspection.bot);
                }}),
              h("div", { className: "dxb-room-head" },
                dock && h(RoomToolButton,{onClick:exitRoomDock,label:"返回群聊",title:"收起 DSH 工具，恢复群聊列表"}),
                h("button",{type:"button",className:"dxb-room-title",title:"切换群聊","aria-expanded":menu,
                  onClick:()=>setMenu(!menu)},h("strong",null,activeRoom.title),h("span",{"aria-hidden":true},"⌄")),
                !dock && h("button",{type:"button",className:"dxb-icon-btn",title:"新建群聊","aria-label":"新建群聊",
                  onClick:()=>onNewRoom(activeRoom.workspaceId || "")},"＋"),
                h("span",{style:{flex:1}}),
                linkedRoomTasks.length > 0 && h(Action, { onClick: () => showRoomTask(linkedRoomTasks.length===1 ? linkedRoomTasks[0].id : null) }, "关联任务 (" + linkedRoomTasks.length + ")"),
                h(Action,{extra:"ghost",onClick:()=>inspect(managing?null:{kind:"members",roomId:activeRoom.id})},
                  "群成员 ("+(roomMembers.length+roomBots.length)+")")),
              managing && h("aside",{className:"dxb-room-inspect dxb-room-members","aria-label":"群成员与设置"},
                h("header",null,h("strong",{style:{flex:1}},"群成员与设置"),
                  h(Action,{onClick:()=>inspect(null)},"返回群聊")),
                h("section",null,
                  h("div",{className:"dxb-between"},h("strong",null,"成员"),
                    h(RoomIdentityEditor,{me,actions})),
                  roomMembers.map(m=>h("div",{className:"dxb-between dxb-room-person",key:m.id},
                    h("span",{title:m.id},memberName(m),m.id===me.id?"（我）":""),
                    m.id!==me.id && h(Action,{onClick:()=>{inspect(null);applyMention(memberChoice(m));}},"@ 提及"))),
                  members.some(m=>m.id!==me.id && !activeRoom.memberIds?.includes(m.id)) &&
                    h("details",null,h("summary",null,"添加成员"),members.filter(m=>m.id!==me.id && !activeRoom.memberIds?.includes(m.id))
                      .map(m=>h(Action,{key:m.id,title:m.id,onClick:async()=>{
                        try {await api("/rooms/"+activeRoom.id,{method:"PATCH",body:{addMemberId:m.id}});await actions.reload();}
                        catch(e){actions.error(e.message);}
                      }},"＋ "+m.name))),
                  h("h4",null,"Bot"),
                  h("div",{className:"dxb-room-bots"},
                roomBots.map(b => {
                  const cursor = activeRoom.botCursors?.[b.id];
                  const live = liveBots[b.id];
                  const running = Boolean(live || cursor?.status === "running");
                  const pillHint = live?.tool ? ("调用 " + live.tool) : live?.stage === "waiting" ? "排队中" : "思考中";
                  return h("span", { key: b.id, className: "dxb-room-bot-pill" + (running ? " running" : "") },
                    h("button",{type:"button",className:"dxb-icon-btn",title:"查看 "+b.name+" 的群内会话",
                      onClick:()=>inspect({roomId:activeRoom.id,bot:b})},h(BotGlyph,{icon:b.icon,size:14})),
                    h("button", {type:"button",className:"dxb-inline",title:"@"+b.name,onClick: () => quickMentionBot(b) },
                      running && h("span", { className: "dxb-pulse-dot" }),
                      b.name, running && (" · " + pillHint)),
                    running
                      ? h("button", { type: "button", className: "dxb-icon-btn", style: { width: 18, height: 18, fontSize: 11 }, title: "停止本轮", onClick: () => api("/rooms/" + activeRoom.id + "/bots/" + b.id + "/stop", { method: "POST", body: {} }).then(actions.reload) }, "■")
                      : cursor?.sessionId && h("button", { type: "button", className: "dxb-icon-btn", style: { width: 18, height: 18, fontSize: 11 }, title: "重置该 Bot 在本群的上下文", onClick: () => api("/rooms/" + activeRoom.id + "/bots/" + b.id + "/reset", { method: "POST", body: {} }).then(() => { actions.notice("已重置 " + b.name + " 的群聊上下文"); actions.reload(); }) }, "↺"));
                }),
                !roomBots.length && h("small", { className: "dxb-muted" }, "暂无 Bot，可以只和成员聊天。")),
              activeRoom.summary && h("details",{key:activeRoom.id,className:"dxb-room-bots",style:{display:"block",maxHeight:150,overflow:"auto"}},
                h("summary",{style:{cursor:"pointer"}},"群聊共识 · "+activeRoom.summary.split("\n")[0].slice(0,55)),
                h("div",{style:{whiteSpace:"pre-wrap"}},activeRoom.summary)),
              h("h4",null,"群聊设置"),
              h("div", { className: "dxb-room-bots" },
                h(Action, { onClick: toggleDispatchMode, title:"多个 Bot 的回复顺序" }, activeRoom.dispatchMode==="parallel"?"并行回复":"顺序接力"),
                roomWs && actions.memory && h(Action,{onClick:()=>actions.memory(roomWs)},"工作区记忆"),
                h(Action,{onClick:async()=>{
                  const summary=window.prompt("编辑群聊共识，清空可移除。后续发言的 Bot 会看到。",activeRoom.summary || "");
                  if (summary===null) return;
                  if (summary.length>800) return actions.error("群聊共识最多 800 字。");
                  try {
                    await api("/rooms/"+activeRoom.id,{method:"PATCH",body:{summary}});
                    await actions.reload();
                  } catch(e) { actions.error(e.message); }
                }},"编辑群聊共识"),
                bots.filter(b => !b.archived).map(b => h("label", { key: b.id, className: "dxb-inline", style: { cursor: "pointer" } },
                  h("input", { type: "checkbox", checked: (activeRoom.botIds || []).includes(b.id), onChange: () => toggleRoomBot(b.id) }),
                  b.name))),
              h("p",{className:"dxb-muted"},(roomWs?.title || shortPath(roomWs?.path) || "默认工作区")+" · "+activeRoom.id),
              h(Action,{extra:"ghost",onClick:removeRoom},"删除群聊"))),
              h("div", { className: "dxb-room-feed", ref: feedRef, onScroll:e => {
                const el = e.currentTarget;
                const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
                if (nearEnd !== followFeed.current) setLastRead(nearEnd ? null : messages.at(-1)?.seq ?? null);
                followFeed.current = nearEnd;
              } },
                loadingMsgs && !messages.length
                  ? h("div", { className: "dxb-empty" }, "加载群聊消息…")
                  : !messages.length
                    ? h("div", { className: "dxb-empty" }, "群聊已就绪。直接发言与同事交流，输入 @ 点名 Bot 参与讨论。")
                    : messages.map(m => {
                        if (m.taskCard) {
                          // Keep earlier notices at their actual position, with one live card per task.
                          if (latestCards.get(m.taskCard.taskId) !== m.id) {
                            if (m.taskCard.resuming) return null;
                            return h("div", { key:m.id, className:"dxb-room-msg system" },
                              h("small", { className:"dxb-muted" }, m.text));
                          }
                          const current = linkedRoomTasks.find(task => task.id === m.taskCard.taskId);
                          const status = current?.status || m.taskCard.status || "todo";
                          return h("div", { key: m.id, className: "dxb-room-msg system" },
                            h("div", { className: "dxb-room-card" },
                              h("div", { className: "dxb-between" },
                                h("strong", null, m.taskCard.taskId + " · " + (current?.title || m.taskCard.title || "")),
                                h("small", { className: "dxb-status " + status }, current?.waitingUser ? "等你确认" : STATUS_LABEL[status] || status)),
                              !m.taskCard.resuming && h(Markdown,{text:m.text,task:roomMedia(activeRoom,m,current)}),
                              (current?.result || m.taskCard.result) && h(Markdown,{text:current?.result || m.taskCard.result,task:roomMedia(activeRoom,m,current)}),
                              current?.deliverables?.map(file=>file.path && h(RoomFile,{key:file.path,href:file.path,label:"交付文件",task:roomMedia(activeRoom,m,current)})),
                              current && openTask === current.id && h(WorkScene, {task:current, onTask:showRoomTask, frame:roomProgress[current.id] ||
                                state.realtimeProgress?.[current.conversationId]?.find(f=>f.taskId===current.id)}),
                              h("div", { className:"dxb-between" },
                                current && h(SceneButton,{open:openTask===current.id,label:current.id,task:current,toggle:open=>setOpenTask(open?current.id:null)}),
                                m.sender?.kind === "bot" && roomBots.some(bot => bot.id === m.sender.id) &&
                                  h("button", {type:"button", className:"dxb-inline", "aria-label":"回复任务 " + m.taskCard.taskId,
                                    onClick:()=>{setReply(m);inputRef.current?.focus();}}, "回复任务"),
                                (!current?.sessionId || openTask !== current.id) && h(TaskLinks, { task: current || { id: m.taskCard.taskId }, onTask:showRoomTask }))));
                        }
                        if (m.sender?.kind === "system") {
                          return h("div", { key: m.id, className: "dxb-room-msg system" },
                            h("small", { className: "dxb-chip" }, m.text));
                        }
                        const linkedTask = m.taskRef && tasks.find(t => t.id === m.taskRef.taskId && t.sourceRoomId === activeRoom.id);
                        const isBot = m.sender?.kind === "bot";
                        const isMine = !isBot && (m.sender?.id === me.id || (me.id === "local" && m.sender?.id === "local"));
                        const whoName = isBot ? m.sender.name : isMine ? "我" :
                          memberName(roomMembers.find(person=>person.id===m.sender?.id) || m.sender || {name:"成员",id:""});
                        const mentioned=m.mentions?.some(ref=>ref.kind==="human" && ref.id===me.id);
                        return h("div", { key: m.id, className: "dxb-room-msg" + (isMine ? " mine" : isBot ? " agent":" peer"), "data-message":m.id },
                          h("div", { className: "dxb-thread-avatar", title: whoName },
                            isBot ? h(BotGlyph, { icon: m.sender?.icon || botsById[m.sender?.id]?.icon || "robot", size: 15 }) : whoName.slice(0, 1).toUpperCase()),
                          h("div", { className: "dxb-thread-main" },
                            h("div", { className: "dxb-thread-meta" },
                              h("strong", null, whoName),
                              isBot && h("span", null, "Bot"),
                              mentioned && h("b",{className:"dxb-room-ping"},"提到了你"),
                              m.hop > 1 && h("span", null, "接力 #" + (m.hop - 1)),
                              m.at && h("time", null, new Date(m.at).toLocaleTimeString())),
                            h("div", { className: "dxb-thread-bubble" },
                              m.replyTo && referenced.has(m.replyTo) && h("div", {className:"dxb-room-quote"}, quote(referenced.get(m.replyTo))),
                              m.action ? roomText(m) : h(Markdown,{text:m.text,task:roomMedia(activeRoom,m,linkedTask),surface:isBot?m:null,sendPrompt:sendAction}),
                              linkedTask && h(TaskLinks,{task:linkedTask,onTask:showRoomTask})),
                            h("div", { className: "dxb-room-actions" },
                              h("button", { type:"button", "aria-label":"回复 " + whoName + " #" + m.seq,
                                onClick:()=>{setReply(m);inputRef.current?.focus();} }, "回复"),
                              m.analysisResult && latestResults.get(m.analysisResult.id) === m.id && !text.trim() && h("button", { type:"button",
                                onClick:()=>{setReply(m);setText("就按这个方案做");inputRef.current?.focus();} }, "按此方案起草任务"),
                              isBot && h("button",{type:"button",onClick:()=>inspect({roomId:activeRoom.id,bot:botsById[m.sender.id] || m.sender,message:m})},"查看详情"),
                              h("details", { className:"dxb-room-more" },
                                h("summary", { "aria-label":"更多操作 #" + m.seq }, "更多"),
                                h("button", { type: "button", onClick: () => convertToTask(m) }, "从消息创建任务"),
                                roomWs && h("button", { type: "button", onClick: () => saveToMemory(m) }, "存入工作区记忆")))));
                      }),
                workingBots.map(wb => {
                  const bot = botsById[wb.botId];
                  const botName = bot?.name || wb.botId;
                  const elapsedSec = Math.max(0, Math.floor((nowTick - (wb.startedAt || nowTick)) / 1000));
                  const elapsedLabel = elapsedSec >= 60 ? (Math.floor(elapsedSec / 60) + "m " + (elapsedSec % 60) + "s") : (elapsedSec + "s");
                  return h("div", { key: "working-" + wb.botId, className: "dxb-room-working", role: "status", "aria-live": "polite" },
                    h("div", { className: "dxb-thread-avatar", title: botName },
                      h(BotGlyph, { icon: bot?.icon || "robot", size: 15 })),
                    h("div", { className: "dxb-thread-main" },
                      h("div", { className: "dxb-thread-meta" },
                        h("strong", null, botName),
                        h("span", null, "Bot"),
                        h("time", null, "已用时 " + elapsedLabel)),
                      h("div", { className: "dxb-room-working-bubble" },
                        h("div", { className: "dxb-room-working-row" },
                          h("span", { className: "dxb-pulse-dot" }),
                          h("span", null, wb.detail || "正在思考处理…")),
                        wb.preview && h("div", { className: "dxb-room-working-preview" }, wb.preview),
                        h("div", { className: "dxb-room-actions" },
                          h("button",{type:"button",onClick:()=>inspect({roomId:activeRoom.id,bot:bot || {id:wb.botId,name:botName}})},"查看现场"),
                          h("button", { type: "button", onClick: () => api("/rooms/" + activeRoom.id + "/bots/" + wb.botId + "/stop", { method: "POST", body: {} }).then(actions.reload) }, "停止本轮")))));
                })),
              unread > 0 && h("button", {type:"button", className:"dxb-inline", style:{alignSelf:"center",marginBottom:6},
                onClick:returnToLatest}, unread + " 条新消息 ↓"),
              h("div", { className: "dxb-room-composer" },
                roomQuestions.length > 0 && !replyTarget && h("details", {key:activeRoom.id, className:"dxb-rt-dock"},
                  h("summary", {className:"dxb-inline"}, "等回复 · " + roomQuestions.length + " 项"),
                  roomQuestions.map(task => {
                    const source = roomQuestionSource(messages, task);
                    return h("div", {key:task.id, className:"dxb-rt-line"},
                      h("button", {type:"button", className:"dxb-inline", title:task.title,
                        onClick:()=>showRoomTask(task.id)}, task.id + " · " + task.title),
                      h("span", {title:task.waitingUser.question}, task.waitingUser.question),
                      source && h("button", {type:"button", className:"dxb-inline",
                        onClick:()=>{setReply(source);inputRef.current?.focus();}}, "回复这项"));
                  })),
                roomBots.map(bot => {
                  const id = "room:" + activeRoom.id + ":" + bot.id;
                  const rows = roomWork[id] || state.realtimeWork?.[id] || [];
                  return rows.length ? h("div", {key:id, className:"dxb-rt-dock"},
                    rows.map(item => {
                      const source = messages.find(m => m.analysisOrigin === item.origin?.messageId && m.sender?.id === bot.id && m.analysisOrigin);
                      const onFeedback = source ? () => {setReply(source);setText(t=>t || "补充一点，");inputRef.current?.focus();} : null;
                      return h(TemporaryWorkRow, {key:item.id, item, owner:bot.name, workSessionId:id, onFeedback});
                    })) : null;
                }),
                replyTarget && h("div", { className:"dxb-between" },
                  h("div", {className:"dxb-room-quote"}, "回复 " + quote(replyTarget)),
                  h("button", {type:"button", className:"dxb-inline", onClick:()=>setReply(null)}, "取消回复")),
                mentionState && candidates.length > 0 && h("div", { className: "dxb-mention-menu", role: "listbox" },
                  candidates.map((c, idx) => h("button", {
                    key: c.kind + ":" + c.id, type: "button",
                    className: "dxb-mention-opt" + (idx === (mentionState.index % candidates.length) ? " on" : ""),
                    onMouseDown: e => { e.preventDefault(); applyMention(c); },
                  },
                    c.icon ? h(BotGlyph, { icon: c.icon, size: 14 }) : h("span", { style: { fontWeight: 600 } }, "@"),
                    h("span", null, c.label),
                    h("small", null, c.desc)))),
                h("textarea", {
                  ref: inputRef, className: "dxb-textarea",rows:2,"aria-label":"发送群消息",
                  value: text, placeholder: replyTarget?.taskCard?.questionId ? "回复你的决定，有选项时可以直接回序号" :
                    replyTarget?.taskCard && replyTarget.taskCard.status === "in_progress" ? "问进度，或输入「补充一点，…」更新这项任务" : "发消息，输入 @ 提及成员或 Bot",
                  onChange: handleTextChange,
                  onKeyDown: e => {
                    if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
                    if (mentionState && candidates.length > 0) {
                      if (e.key === "ArrowDown") { e.preventDefault(); setMentionState(s => ({ ...s, index: (s.index + 1) % candidates.length })); return; }
                      if (e.key === "ArrowUp") { e.preventDefault(); setMentionState(s => ({ ...s, index: (s.index - 1 + candidates.length) % candidates.length })); return; }
                      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applyMention(candidates[mentionState.index % candidates.length]); return; }
                      if (e.key === "Escape") { e.preventDefault(); setMentionState(null); return; }
                    }
                    if (!e.shiftKey && e.key === "Enter") { e.preventDefault(); send(); }
                  },
                }),
                h("div", { className: "dxb-between" },
                  h(RoomToolbar,{room:activeRoom,tasks:linkedRoomTasks,dock,insert:insertReference,notice:actions.error}),
                  h("button",{type:"button",className:"dxb-room-send",disabled:sending||!text.trim(),onClick:send,
                    "aria-label":"发送",title:"Enter 发送，Shift + Enter 换行"},sending?"…":"↑")))));
    }

    function createTaskMentionSource() {
      return {
        trigger: "@",
        name: "dsh-tasks",
        order: -0.5,
        showGroupTitle: false,
        candidates: async function (_session, req) {
          if (req && (req.quoted === true || req.drilled === true)) return [];
          var q = String(req ? req.query : "").trim().toLowerCase();
          if (!q) return [];
          var list = (directory.tasks || []).filter(function (t) {
            return String(t.id || "").toLowerCase().indexOf(q) === 0 ||
              (q.length >= 2 && String(t.title || "").toLowerCase().indexOf(q) >= 0);
          }).slice(0, 8);
          return list.map(function (t) {
            return {
              name: t.id,
              label: t.id + " · " + t.title,
              description: STATUS_LABEL[t.status] || t.status,
              section: "任务",
              value: t.id,
            };
          });
        },
        onPick: function (pick) {
          var id = pick.candidate.value || pick.candidate.name;
          var task = (directory.tasks || []).find(function (t) { return t.id === id; });
          return {
            insert: {
              source: "dsh-tasks",
              ref: "dsh-task:" + id,
              label: task ? (id + " " + task.title.slice(0, 22)) : id,
              clipboardText: "@" + id,
            },
          };
        },
        openReference: function (_session, reference) {
          var ref = String(reference && reference.ref || "");
          if (ref.indexOf("dsh-task:") !== 0) return false;
          focusPanel({ task: ref.slice("dsh-task:".length) });
          return true;
        },
        codec: {
          clipboardText: function (ref) { return "@" + String(ref || "").replace(/^dsh-task:/, ""); },
          serialize: async function (ref) {
            var id = String(ref || "").replace(/^dsh-task:/, "");
            var task = (directory.tasks || []).find(function (t) { return t.id === id; });
            return task ? "@[" + id + " " + sanitizeWirePart(task.title, /[\]\r\n]/g) + "](dsh-task:" + id + ")" : "@" + id;
          },
        },
      };
    }

    const emptyFilter = {ws:"",bot:"",query:"",waiting:false,mine:false};
    function sessionProps(id) { return {workSessionId:String(id || "")}; }
    function Panel(props) {
      var mode = (props && props.mode) || "all";
      var stateState = react.useState(null);
      var state = stateState[0], setState = stateState[1];
      var tabState = react.useState(mode === "bots" ? "bots" : mode === "rooms" ? "rooms" : "tasks");
      var tab = tabState[0], setTab = tabState[1];
      const side = mode==="side";
      const [filter,changeFilter]=react.useState(emptyFilter);
      const [selected,select]=react.useState("");
      const [initialBot,chooseBot]=react.useState("");
      const [selectedRoom,selectRoom]=react.useState("");
      const [newRoomWs,setNewRoomWs]=react.useState(null);
      const [memoryTarget,setMemoryTarget]=react.useState(null);
      const [showSpeech,showSpeechSetup]=react.useState(false);
      react.useEffect(()=>{
        if(side)return;
        const applyFocus=()=>{
          if(!focus)return;
          const targetMode = (focus.room || focus.newRoom) ? "rooms" : focus.bot ? "bots" : "all";
          if((mode==="rooms" && targetMode!=="rooms") || (mode==="bots" && targetMode!=="bots") || (mode==="all" && targetMode!=="all")) return;
          if (focus.room) selectRoom(focus.room);
          if (focus.newRoom) setNewRoomWs(focus.ws || "");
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
          if (newRoomWs !== null) setNewRoomWs(null);
          else if (memoryTarget) setMemoryTarget(null);
          else if (newTask) setNewTask(false);
          else if (editBot) setEditBot(null);
          else if (openRunId) setOpenRunId(null);
          else if (openTask) setOpenTask(null);
        }
        document.addEventListener("keydown", onKey);
        return function () { document.removeEventListener("keydown", onKey); };
      }, [newTask, editBot, openTask, openRunId, newRoomWs, memoryTarget]);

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
        return h("div", { className: "dxb" }, h("div", { className: "dxb-head" }, h("div", { className: "dxb-title" }, mode === "bots" ? "Bots" : mode === "rooms" ? "群聊" : "协作台"),), h("div", { className: "dxb-body" }, h("div", { className: "dxb-empty" }, error || "加载中…")));
      }

      var tasks = state.tasks || [];
      var bots = state.bots || [];
      var workspaces = state.workspaces || [];
      var rooms = state.rooms || [];
      const me = state.me || { id: "local", name: "我", source: "default" };
      function editMyName() {
        if (me.source === "gateway") { flash("当前身份由团队空间登录账号自动识别：" + me.name); return; }
        const next = window.prompt("设置本机协作昵称（用于群聊、任务发起与验收标识）：", me.name === "我" ? "" : me.name);
        if (next == null) return;
        const trimmed = next.trim();
        if (!trimmed) {setLocalMember(null);reload();return;}
        const updated={id:me.source==="local"?me.id:roomIdentity(me).id,name:trimmed.slice(0,80)};
        setLocalMember(updated);
        api("/members/me", { method: "POST", body: updated }).then(() => { flash("已切换成员名片：" + trimmed); reload(); }).catch(e => setError(e.message));
      }
      const actions = {
        edit:setOpenTask, run:setOpenRunId, error:setError, reload, create:setNewTask,
        memory:setMemoryTarget,
        notice:message=>flash(message),
        bot:b=>focusPanel({bot:b.id}),toggle:toggleBot,clear:()=>changeFilter(emptyFilter),
      };
      const controls = h("div",{className:"dxb-head"},
        h("div",{className:"dxb-title"},editBot?"Bot 配置":memoryTarget?"记忆":side?"协作台":tab==="rooms"?"群聊":tab==="bots"?"Bots":"协作台"),
        !side&&!editBot&&!memoryTarget&&h("div",{className:"dxb-tabs"},
          h("button",{className:"dxb-tab"+(tab==="rooms"?" on":""),onClick:()=>focusPanel({room:selectedRoom||rooms[0]?.id||"list"})},"群聊 "+rooms.length),
          h("button",{className:"dxb-tab"+(tab==="tasks"?" on":""),onClick:()=>focusPanel({})},"任务"),
          h("button",{className:"dxb-tab"+(tab==="bots"?" on":""),onClick:()=>focusPanel({bot:initialBot||"first"})},"Bots "+bots.length)),
        !side&&!editBot&&!memoryTarget&&h(Action,{extra:"ghost",onClick:editMyName,title:me.source==="gateway"?"团队空间登录成员":"点击设置或切换本机成员昵称"},"👤 "+(me.name||"我")),
        (side||tab==="bots")&&!editBot&&!memoryTarget&&h(Action,{onClick:()=>showSpeechSetup(true),title:"语音服务商、模型和音色",extra:"ghost"},"语音设置"),
        h(Action,{onClick:reload,title:"刷新",extra:"ghost"},"↻"),
        editBot||memoryTarget?h(Action,{onClick:()=>{setEditBot(null);setMemoryTarget(null);}},"返回协作台"):
          side?h(Action,{onClick:()=>focusPanel({})},"全部任务"):
            tab==="rooms"?h(Action,{primary:true,onClick:()=>setNewRoomWs("")},"＋ 新建群聊"):
            tab==="bots"?h(Action,{primary:true,onClick:()=>setEditBot({})},"＋ 新建 Bot"):
            h(Action,{primary:true,onClick:()=>setNewTask({ws:filter.ws==="-"?"":filter.ws,botId:filter.bot==="-"?"":filter.bot})},"＋ 新建任务"));
      const displayTask = !editBot && !memoryTarget && openTask && (tasks.find(t=>t.id===openTask.id)||openTask);
      const botEditor = editBot ? h(BotDialog, {
        bot: editBot, workspaces, ready:state?.acp?.ready, delivery:state?.acp?.deliveries?.[editBot.id],
        agents: (agentsData && agentsData.agents) || [], scanning,
        onScan: function () { scanAgents(true); },
        onClose: function () { setEditBot(null); },
        onSaved: function () { setEditBot(null); reload(); },
        onError: setError,
      }) : null;
      const memoryPage = memoryTarget ? h(MemoryCenter, { state, initial: memoryTarget, onClose: () => setMemoryTarget(null), onError: setError, onNotice: flash }) : null;
      const mainBody = editBot ? botEditor : memoryTarget ? memoryPage : (side?h(LinkedPanel,{state,actions,sessionId:props.workSessionId,key:props.workSessionId}):
        tab==="rooms"?h(RoomsView,{state,actions,dock:props.dock,dialogOpen:!!(displayTask||openRunId||newTask||newRoomWs!==null),selectedRoomId:selectedRoom,onSelectRoom:selectRoom,onNewRoom:ws=>setNewRoomWs(ws||"")}):
        tab==="bots"?h(BotDirectory,{state,actions,initial:initialBot,chat,edit:setEditBot,remove:removeBot}):
        h(QueueView,{state,actions,filter,change:changeFilter,selected,select,board:{
          bots,workspaces,collapsed,onOpen:setOpenTask,toggle:id=>setCollapsed(old=>({...old,[id]:!old[id]})),
        }}));
      return h("div", {className:"dxb"},mode==="rooms" && !memoryTarget ? null : controls,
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
        h("div",{className:"dxb-body dxb-space"},mainBody),
        displayTask ? h(TaskDialog, { taskPermission:state.taskPermission, key:displayTask.id, task:displayTask, bots, workspaces, onOpenRun:setOpenRunId,
          onClose:()=>{setOpenTask(null);setError("");},onSaved:reload,onError:setError,error }) : null,
        openRunId ? h(RunDialog, { runId: openRunId, onClose: function () { setOpenRunId(null); }, onError: setError }) : null,
        newTask ? h(NewTaskDialog, { ...newTask,bots,workspaces,error,onClose:()=>{setNewTask(false);setError("");},
          onSaved:({task})=>{setNewTask(false);reload();flash("任务已创建");if(!side)focusPanel({task:task.id});},onError:setError }) : null,
        newRoomWs !== null ? h(NewRoomDialog, { bots, members:state.members, me, workspaces, initialWs: newRoomWs, onClose: () => setNewRoomWs(null),
          onCreated: room => { setNewRoomWs(null); reload(); selectRoom(room.id); flash("已创建群聊「" + room.title + "」"); }, onError: setError }) : null,
        showSpeech&&h(SpeechSetup,{onClose:saved=>{showSpeechSetup(false);if(saved)flash("语音设置已保存，下次通话生效。");}}),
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
      try {
        if (!ctx.get?.("genuiSidechat",false)) {
          if (ctx.provide) ctx.provide("genuiSidechat",roomGenui);
          else ctx.reflect?.provide?.("genuiSidechat",roomGenui);
        }
      } catch (error) { console.warn("dsh-bots: GenUI 服务不可用",error); }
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
          attach("sidebar.panellist",{id:"dsh-bots-rooms",order:50,label:()=>"群聊"},RoomsIcon),
          attach("shell.overlay",{id:"dsh-bots-room-surface"},RoomShell),
          attach("main",{key:"dsh-bots-rooms"},RoomSeat),
          attach("conversation.hero.frame",{id:"dsh-bots-room",order:-100},RoomFrame),
          attach("sidebar.right.tab.document.actions",{id:"dsh-bots-room-quote",order:60,inject:sessionProps},RoomQuoteFile),
          attach("sidebar.panellist.trailing",{id:"dsh-bots-rooms",order:50},RoomsBadge),
          attach("sidebar.panellist",{id:"dsh-bots-directory",order:52,label:()=>"Bots"},()=>h(BotGlyph,{icon:"robot",size:16})),
          attach("main",{key:"dsh-bots-directory"},()=>h(Panel,{mode:"bots"})),
          attach("sidebar.panellist.trailing",{id:"dsh-bots",order:51},WaitingBadge),
          attach("conversation.hero.options",{id:"dsh-bots",order:55,inject:sessionProps},p=>h(WorkspaceBotPicker,{key:p.workSessionId,...p})),
          attach("conversation.chat.turnTail",{id:"dsh-bots-replies",order:35,inject:sessionProps},TurnTaskCards),
          attach("conversation.input.dock",{id:"dsh-bots-voice",order:60,inject:sessionProps},p=>h(VoiceDock,{key:p.workSessionId,...p})),
          attach("conversation.input.dock",{id:"dsh-bots-tasks",order:55,inject:sessionProps},p=>h(RealtimeTaskStrip,{key:p.workSessionId,workSessionId:p.workSessionId})),
          attach("conversation.input.left",{id:"dsh-bots",order:55,inject:sessionProps},createFromSession),
          attach("conversation.session.header.utilities",{id:"dsh-bots",order:55,inject:sessionProps},sessionTools),
        ];
        return ()=>disposers.forEach(fn=>{if(typeof fn==="function")fn();});
      },"dsh-bots: navigation");
      ctx.inject(["sessions"],scope=>scope.effect(()=>{
        voiceSessions=scope.sessions;
        return ()=>{liveVoice?.stop();voiceSessions=null;};
      },"dsh-bots: voice session"));
      ctx.inject(["remote","remote.speech"],scope=>scope.effect(()=>{
        voiceRemote=scope.remote.speech;
        return ()=>{if (liveVoice?.localASR) liveVoice.stop();voiceRemote=null;};
      },"dsh-bots: optional local speech"));
      ctx.inject(["remote","remote.workspaceFiles"],scope=>scope.effect(()=>{
        workspaceFiles=scope.remote.workspaceFiles;
        return ()=>{workspaceFiles=null;};
      },"dsh-bots: task screenshots"));
      ctx.inject(["contextMenus","layout"], scope=>scope.effect(()=>scope.contextMenus.register({
        id:"dsh-bots.workspace",target:"workspace",order:175,
        resolve:workspaceActions,
      }),"dsh-bots: workspace actions"));
      ctx.inject(["contextMenus"],scope=>scope.effect(()=>scope.contextMenus.register({
        id:"dsh-bots.room-file",target:"file",order:90,
        resolve:({sessionId,path})=>{
          const quote=roomQuoteAction(sessionId,path);
          return quote ? [{id:"quote",label:"引用到群聊",run:quote.run}] : [];
        },
      }),"dsh-bots: quote workspace files"));
      ctx.inject(["inputTriggers"], scope=>scope.effect(()=>{
        const offBots = scope.inputTriggers.registerSource(createBotMentionSource());
        const offTasks = scope.inputTriggers.registerSource(createTaskMentionSource());
        return () => {
          if (typeof offTasks === "function") offTasks();
          if (typeof offBots === "function") offBots();
        };
      },"dsh-bots: @bot & @task triggers"));
      ctx.inject(["uiConversation"], scope=>scope.effect(()=>{
        const offCards = scope.uiConversation.events?.register?.(turnTasks);
        const offRule = scope.uiConversation.userText.register(botReferenceRule);
        const offNode = ctx.slots.inject("conversation.user.text.node", () => ctx.slots.register({
          name: "conversation.user.text.node",
          key: "dsh-bot",
          priority: 100,
          inject: sessionProps,
        }, BotReferenceNode));
        return () => {
          if (typeof offCards === "function") offCards();
          if (typeof offNode === "function") offNode();
          if (typeof offRule === "function") offRule();
        };
      },"dsh-bots: @bot user text"));
      ctx.effect(()=>{
        var es = null;
        if (typeof EventSource === "function") {
          try {
            es = new EventSource(API + "/events");
            es.addEventListener("hello", () => {
              sseConnected = true;
              refreshDirectory().then(() => dispatchSse("realtime.reconnected", {})).catch(()=>{});
            });
            es.addEventListener("state", e => {
              if (document.hidden) {
                try { if (!JSON.parse(e.data).refreshTaskControls) return; } catch { return; }
              }
              refreshDirectory().catch(() => {});
            });
            ["room.message", "room.status", "memory.updated", "realtime.task_progress", "realtime.work"].forEach(ev => {
              es.addEventListener(ev, e => {
                try { dispatchSse(ev, JSON.parse(e.data)); } catch { /* ignore */ }
              });
            });
            es.onerror = () => { sseConnected = false; dispatchSse("realtime.disconnected",{}); };
          } catch { sseConnected = false; }
        }
        const refreshVisible = () => { if (!document.hidden) refreshDirectory().catch(()=>{}); };
        document.addEventListener("visibilitychange", refreshVisible);
        const timer=setInterval(()=>{if(!document.hidden && !sseConnected) refreshDirectory().catch(()=>{});},15000);
        return ()=>{
          clearInterval(timer);
          document.removeEventListener("visibilitychange", refreshVisible);
          sseConnected = false;
          if (es) try { es.close(); } catch { /* ignore */ }
        };
      },"dsh-bots: realtime sse & fallback poll");
      api("/state").then(publishDirectory).catch(function () { /* host may be starting */ });
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    exports.__BotDialog = BotDialog;
    exports.__NewTaskDialog = NewTaskDialog;
    exports.__turnTasks = { definition: turnTasks, TurnTaskCards };
    exports.__chatFlow = chatFlow;
    exports.__voice = { voiceReply, voiceOverlap, voicePlayer, voiceTurns, sendVoicePrompt, voiceWave, voiceDetector, speakerMatches, matchSpeakers, shareSpeakerNames, savedSpeakers, storeSpeakers, selectedCount, observeVoiceReplies, captureVoice };
    exports.__room = {RoomsView,RoomInspector,roomMedia,roomPath,sameRoomFile,roomFileAddress,nativeRoomSession,mergeRoomMessage,Markdown};
    exports.__markdown = {imagePath,documentPath,webUrl,renderTokens,roomGenui,mountRoomSurface};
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
