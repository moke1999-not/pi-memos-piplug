import React from "react";

const { createElement: h, useEffect, useRef, useState } = React;
const cornerWidth = 104;
const cornerGap = 12;

export function onLoad(pi) {
  pi.ui.injectStyle(`
    .memos-switch {
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 28px;
      padding: 0 8px;
      border: 1px solid var(--ds-border-strong);
      border-radius: var(--radius-md);
      background: var(--ds-bg-composer);
      color: var(--ds-text-primary);
      font: inherit;
      font-size: var(--text-xs, 12px);
      white-space: nowrap;
      cursor: pointer;
    }
    .memos-switch[data-corner="true"] {
      position: absolute;
      right: calc(100% + ${cornerGap}px);
      bottom: 0;
      width: ${cornerWidth}px;
    }
    .memos-switch:hover:not([aria-disabled="true"]) { background: var(--ds-bg-hover); }
    .memos-switch:active:not([aria-disabled="true"]) { background: var(--ds-bg-active); }
    .memos-switch:focus-visible { outline: 2px solid var(--ds-accent); outline-offset: 2px; }
    .memos-switch[aria-disabled="true"] { cursor: default; }
    .memos-switch[aria-busy="true"] { cursor: progress; }
    .memos-switch[data-error="true"] { border-color: var(--ds-error, currentColor); }
    .memos-switch-track {
      box-sizing: border-box;
      display: flex;
      flex: none;
      align-items: center;
      width: 24px;
      height: 14px;
      padding: 2px;
      border: 1px solid var(--ds-border-strong);
      border-radius: 8px;
      background: var(--ds-bg-tertiary);
      color: var(--ds-text-secondary);
    }
    .memos-switch-track::before {
      content: "";
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: currentColor;
    }
    .memos-switch[aria-checked="true"] .memos-switch-track {
      justify-content: flex-end;
      background: var(--ds-text-primary);
      color: var(--ds-bg-primary);
    }
    .memos-switch-status {
      position: absolute;
      clip-path: inset(50%);
      width: 1px;
      height: 1px;
      overflow: hidden;
      white-space: nowrap;
    }
  `);

  const call = (args = {}) => pi.dispatch("plugin.call", { method: "serviceSwitch", args });

  function ServiceSwitch() {
    const button = useRef(null);
    const [corner, setCorner] = useState(false);
    const [status, setStatus] = useState(null);
    const [sending, setSending] = useState(false);
    const [connectionError, setConnectionError] = useState("");
    const [requestError, setRequestError] = useState("");

    useEffect(() => {
      const shell = button.current.closest(".composer-shell");
      const dock = shell?.closest(".composer-dock-docked");
      if (!dock) return;
      const measure = () => {
        const gap = shell.getBoundingClientRect().left - dock.getBoundingClientRect().left;
        setCorner(gap >= cornerWidth + cornerGap + 8);
      };
      const observer = new ResizeObserver(measure);
      observer.observe(shell);
      observer.observe(dock);
      measure();
      return () => observer.disconnect();
    }, []);

    useEffect(() => {
      if (sending) return;
      let mounted = true;
      let timer;
      async function refresh() {
        let delay = 5000;
        try {
          const next = await call();
          if (!mounted) return;
          setStatus(next);
          setConnectionError("");
          if (next.transition) delay = 350;
        } catch {
          if (mounted) setConnectionError("暂时无法读取 MemOS 服务状态。");
        }
        if (mounted) timer = setTimeout(refresh, delay);
      }
      void refresh();
      return () => { mounted = false; clearTimeout(timer); };
    }, [sending]);

    const busy = sending || Boolean(status?.transition);
    const unavailable = busy || !status || Boolean(connectionError) || status.external;
    async function toggle() {
      if (unavailable) return;
      setSending(true);
      setRequestError("");
      try {
        await call({ enabled: !status.enabled });
        setStatus({ ...status, transition: status.enabled ? "stopping" : "starting", error: null });
      } catch { setRequestError("无法切换 MemOS 服务，请重试。"); }
      finally { setSending(false); }
    }

    const caption = busy ? (status?.transition === "stopping" || status?.enabled ? "停止中…" : "启动中…")
      : status?.external ? "外部运行" : status?.enabled && !status.ready ? "未就绪" : "MemOS";
    const error = connectionError || requestError || status?.error;
    const detail = error || (busy ? caption : status?.external ? "技能引擎由独立进程运行，请通过原启动方式管理。"
      : !status ? "正在读取 MemOS 服务状态。" : status.enabled ? (status.ready ? "服务已开启，点击停止" : "引擎尚未就绪，点击停止") : "服务已关闭，点击启动");
    return h(React.Fragment, null,
      h("button", {
        type: "button", role: "switch", ref: button, className: "memos-switch", onClick: toggle,
        title: detail, "aria-label": "MemOS 本机服务", "aria-checked": Boolean(status?.enabled),
        "aria-busy": busy, "aria-disabled": Boolean(unavailable), "data-corner": corner, "data-error": Boolean(error),
      }, caption, h("span", { className: "memos-switch-track", "aria-hidden": true })),
      h("span", { className: "memos-switch-status", role: "status" }, detail),
    );
  }

  pi.slots.register({ slot: "composerControl", positions: ["left"], component: ServiceSwitch });
}
