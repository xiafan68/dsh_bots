import { startWorker as startPython } from './python-client.mjs'
import { fileURLToPath } from 'node:url'
import { win32 } from 'node:path'

export const name = 'dsh-office'
export const inject = ['agents','tools']
const worker = fileURLToPath(new URL('./worker.py', import.meta.url))
const specs = {
  Word: 'selection.Font.Bold = True，selection.Font.Size = 18，selection.Font.Color = 255（红色，OLE BGR）。selection.Text = "新文字" 单独执行，只替换选区，替换后需重新绑定。',
  Excel: 'selection.NumberFormat = "0.00"，selection.Font.Bold = True，selection.Font.Size = 14，selection.Font.Color = 255。selection.Value2 = 42 单独执行，仅限单个无公式单元格。',
  PowerPoint: 'selection.Left = 80，selection.Top = 90，selection.Width = 200，selection.Height = 100（绝对位置和尺寸，单位磅）。按要求直接赋数值常量，不写条件、计算或属性引用。工具会先检查边界，越界不写入且禁止重试。selection.TextFrame.TextRange.Font.Size = 24 或 .Bold = True。替换文本用 selection.TextFrame.TextRange.Text = "新文字" 单独执行。',
}

export const startWorker = options => startPython({script:worker,...options})

// Trusted host code binds the target before a message. The model cannot choose paths,
// invoke Python functions, change applications, reopen documents or save to disk.
export async function bindOffice(agent, { sessionId, kind, document, python, officeOnly = false, layout = false, dedicated = false, continuous = false }, transport, observe) {
  if (!sessionId || !Object.hasOwn(specs, kind) || !document) throw new Error('Missing Office binding')
  if (agent.session?.id !== sessionId) throw new Error('Office session mismatch')
  if (!transport && !win32.isAbsolute(document)) throw new Error('Use the absolute path of an open Office document')
  const client = transport || startWorker({ python })
  let release, unlimit
  try {
    const registry = agent.ctx.get('tools')
    const tool = layout ? 'office_layout' : 'office_python'
    if (officeOnly || dedicated) {
      unlimit = agent.hostTools.restrictTo([tool], {dedicated})
      release = registry.restrict({ allow: [] })
    }
    await client.request({ op: 'bind', kind, document, ...(layout && {layout:true,continuous:continuous===true}) })
    const fields = {
      Word:['titleSize','bodySize','headingSize','headings','spaceAfter','accent'],
      Excel:['accent','stripe'], PowerPoint:['left','top','gap'],
    }[kind]
    const layoutDescription = {
      Word:'选中完整段落，首段居中加粗标题，headings 为其他小标题段号数组（从 1 起），正文黑色左对齐。字号和段后距用磅，accent 为标题颜色。',
      Excel:'选中连续表格。首行居中加粗、白字深色底 accent，数据行黑字，浅色 stripe 与白色交替，不改值、公式与数字格式。',
      PowerPoint:'选中多个文本框，按原上下顺序竖向排列。left 为统一左边距、top 为第一项顶部、gap 为净间距，单位磅。越界或重叠则拒绝。',
    }[kind]
    const unregister = registry.register({
      name: tool,
      description: layout ? kind + ' 选区批量排版。' + layoutDescription +
        (continuous===true?'同一选区可连续调整，只传本次改动的参数，其余沿用上次实际应用的设置。预检不会更新设置。':'') +
        ' 颜色用 #RRGGBB。preview=true 仅检查方案，默认实际修改。verified 表示已回读，review 表示已修改但版面需复核，请说明问题，两者均不要重复执行。' :
        '已绑定 ' + kind + ' 选区。直接用 Python 字面量赋值，最多六条用分号连接。' +
        specs[kind] + ' 只设置需改变的属性，不改其他项。自动回读，verified 表示已核验。禁止额外脚本、import 或保存。',
      parameters: layout ? { type:'object', properties:{preview:{type:'boolean'},
        ...Object.fromEntries(fields.map(k=>[k,k==='headings'?{type:'array',items:{type:'integer'}}:
          ['accent','stripe'].includes(k)?{type:'string'}:{type:'integer'}]))}, additionalProperties:false } :
        { type: 'object', properties: { code: { type: 'string', maxLength: 4096 } },
        required: ['code'], additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if ((exec.agent?.session?.id || exec.agent?.sessionId) !== sessionId) throw new Error('Office session mismatch')
        exec.signal?.throwIfAborted()
        const startedAt = Date.now()
        const result = await client.request(layout ? {op:'layout',args} : { op: 'apply', code:args.code }, exec.signal)
        observe?.({ tool, startedAt, returnedAt: Date.now(), ...result })
        return JSON.stringify(result)
      },
    })
    const dispose = () => { try { unregister?.() } finally { unlimit?.(); release?.(); client.close() } }
    dispose.toolNames = [tool]
    return dispose
  } catch (error) { unlimit?.(); release?.(); client.close(); throw error }
}

export const bind = (agent, config, observe) => bindOffice(agent, config, undefined, observe)

export async function apply(ctx, config = {}) {
  if (!config.sessionId) return
  let disposed = false, bound, stop
  async function attach(payload) {
    const agent = payload?.agent || payload
    if (disposed || bound || agent?.session?.id !== config.sessionId) return
    bound = agent
    try {
      const dispose = await bindOffice(agent, config)
      if (disposed || bound !== agent) dispose()
      else stop = dispose
    } catch (err) {
      if (bound === agent) bound = undefined
      console.warn('[dsh-office] binding unavailable:', err.message)
    }
  }
  function detach() {
    bound = undefined
    stop?.()
    stop = undefined
  }
  ctx.on('agent/created', attach)
  ctx.on('agent/disposed', payload => {
    if ((payload?.agent || payload) === bound) detach()
  })
  ctx.on('dispose', () => { disposed = true; detach() })
  for (const agent of await ctx.get('agents').list()) await attach(agent)
}
