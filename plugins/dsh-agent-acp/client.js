window.__ModuleLoader__.load({
  id: '@dsh-platform/agent-acp',
  factory: require => {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    function Picker({ sessionId }) {
      const [options, setOptions] = React.useState([])
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const button = React.useRef()
      const dialog = React.useRef()

      async function select(category, value) {
        setBusy(true)
        setError('')
        try {
          const response = await fetch('/dsh-agent-acp/options', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, category, value }),
          })
          if (response.status === 401) throw new Error('请重新连接 DSH')
          const rows = await response.json()
          if (!response.ok) throw new Error(rows.error)
          setOptions(rows)
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
      }

      React.useEffect(() => {
        if (!open) return
        const el = dialog.current
        el.showModal()
        return () => el.close()
      }, [open])
      const label = options.filter(o => o.choices.length).map(o => o.current).join(' · ') || 'ACP 模型'
      return h(React.Fragment, null,
        h('style', null, `
          .acp-trigger {max-width:min(30vw,240px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:none;color:inherit;border:0;border-radius:8px;padding:6px 9px;cursor:pointer;font-size:13px}
          .acp-trigger:hover {background:color-mix(in srgb,currentColor 7%,transparent)}
          [data-slot="conversation.input.right"]:has(.acp-trigger) + [data-slot="conversation.input.model"] {display:none!important}
          .acp-settings {margin:auto;width:min(390px,90vw);padding:22px;background:Canvas;color:CanvasText;border:1px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:16px;box-shadow:0 12px 50px #0002;font:14px/1.6 system-ui}
          .acp-settings::backdrop {background:#14213d38}
          .acp-settings header {display:flex;align-items:center;justify-content:space-between;font-weight:600;font-size:16px}
          .acp-settings button {color:inherit;background:none;border:0;font-size:20px;cursor:pointer}
          .acp-settings label {display:grid;gap:6px;margin-top:16px}
          .acp-settings select {width:100%;border:1px solid #8886;background:Canvas;color:CanvasText;padding:8px;border-radius:8px;font:inherit}
          .acp-settings p {margin:14px 0 0;opacity:.75;font-size:13px}
        `),
        h('button', { ref: button, type: 'button', className: 'acp-trigger', title: label, 'aria-label': 'ACP 模型与推理强度',
          onClick: () => { setOpen(true); void select() } }, label + ' ⌄'),
        open && createPortal(h('dialog', { ref: dialog, className: 'acp-settings', 'aria-label': '外部模型设置',
          onCancel: () => setOpen(false), onClick: e => { if (e.target === dialog.current) setOpen(false) } },
          h('header', null, '外部模型设置', h('button', { type: 'button', 'aria-label': '关闭设置', onClick: () => setOpen(false) }, '×')),
          options.map(({ current, choices, category }) => h('label', { key: category }, category === 'model' ? '模型' : '推理强度',
            choices.length ? h('select', { value: current, disabled: busy, onChange: e => select(category, e.target.value) },
              choices.map(item => h('option', { key: item, value: item }, item))) : h('span', null, current || '跟随引擎'))),
          h('p', { role: 'status' }, error || (busy ? '正在向外部引擎确认…' : '仅影响当前会话，从下一条消息生效。'))
        ), document.body))
    }

    function apply(ctx) {
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right', order: 999, id: 'acp-settings',
        inject: sessionId => ({ sessionId }),
      }, props => /^acp-[0-9a-f-]{36}$/.test(props.sessionId) ? h(Picker, { ...props, key: props.sessionId }) : null))
    }
    return { inject: ['slots'], apply }
  },
})
