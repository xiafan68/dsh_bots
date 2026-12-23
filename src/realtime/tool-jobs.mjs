import { randomUUID } from 'node:crypto'
import { executionJournal } from './execution-journal.mjs'
import { resultPreview, toolTarget } from './host-tools.mjs'
import { runStep } from './work-manager.mjs'

const running = view => ['running','stopping'].includes(view.status)
const format = (view,text='') => [view.id+' · '+view.status,view.exitCode!=null && "exitCode "+view.exitCode,view.detail,text].filter(Boolean).join('\n')
const body = read => (read.lossy?'[早期输出已截断]\n':'')+
  read.chunks.map(c=>(c.channel==='stderr'?'[stderr] ':'')+c.text).join('')+(read.result || '')
const withArgs = (call,args) => call.name==='call_deferred_tool'
  ? {...call,args:{...call.args,arguments:args}} : {...call,args}

// DSH owns the work, output cursors, and job_list/job_output/job_kill. Only
// keep links to this conversation's trace and the messages awaiting delivery.
export function createToolJobs(env, ready) {
  const {sessionId:owner,activity,session} = env
  const journal = executionJournal(env)
  const delivered = new WeakMap(), uncertain = new Map()
  const links = new Map(), notices = new Map()
  const jobs = () => env.hostTools()?.jobs
  let scheduled = false
  function wake() {
    if (scheduled || !notices.size) return
    scheduled = true
    setImmediate(()=>{
      scheduled = false
      if (notices.size) ready()
    })
  }
  function state(goal) {
    let pending = false
    for (const [id,link] of links) {
      if (link.silent || link.delivered || link.row.goal!==goal) continue
      if (notices.has(id)) return 'ready'
      if (!link.finished) pending = true
    }
    return pending ? 'running' : 'empty'
  }
  // Check only at the deadline. readAt never consumes the job_output cursor.
  function review(goal) {
    const rows = []
    const now = Date.now()
    const pending = [...links].filter(([,link])=>!link.silent && !link.delivered && !link.finished && link.row.goal===goal)
    // Share the preview budget across jobs so one noisy command cannot hide others.
    const tailSize = Math.min(1200,Math.floor(8000/Math.max(1,pending.length)))
    for (const [id,link] of pending) {
      let view
      try { view = jobs()?.get(id,owner) } catch { /* registry may have expired */ }
      if (!view || view.owner!==owner) {
        rows.push({id,status:'状态未知，请先核实，勿重复启动'})
        continue
      }
      if (!running(view)) {
        settled(view)
        continue
      }
      const startedAt = view.startedAt ?? link.startedAt
      const row = {id,status:view.status,elapsedSeconds:Math.max(0,Math.floor((now-startedAt)/1000))}
      const total = view.output?.total ?? 0
      const from = link.reviewOffset ?? 0
      row.newBytes = Math.max(0,total-from)
      if (total>from && tailSize) {
        try {
          const read = jobs().readAt(id,Math.max(from,total-4096),owner)
          row.outputTail = body(read).slice(-tailSize)
          link.reviewOffset = total
        } catch { row.outputTail = '暂时无法读取新增输出' }
      }
      rows.push(row)
    }
    return rows
  }
  function peek(id) {
    try {
      const cached = links.get(id)?.output
      if (cached) return cached
      const view = jobs().get(id,owner)
      const start = Math.max(0,view.output.total-24000)
      return format(view,body(jobs().readAt(id,start,owner)).slice(-24000))
    } catch { return '后台输出已不可用。' }
  }
  function settled(view) {
    const link = links.get(view.id)
    if (!link || running(view)) return
    if (!link.finished) {
      try {
        link.output = resultPreview(env.hostTools(),format(view,body(jobs().readAt(view.id,0,owner))))
      } catch { link.output = format(view,'原始输出不可用') }
      journal.update(link.row,{status:view.status,exitCode:view.exitCode,ref:link.output.match(/\[result (r_[a-f0-9]{32})\b/)?.[1]})
      // The host may suppress its notification if a waiter was present.
      if (view.status==='killed') {
        link.silent=true
        notices.delete(view.id)
        journal.forget([link.row])
      } else if (!link.silent && !notices.has(view.id)) signal(view.id)
    }
    activity.trace.settled(link.traceId,view.status==='killed'?'stopped':
      view.status==='failed' || view.exitCode ? 'error':'success')
    if (!link.finished && link.silent) ready()
    link.finished = true
    if (links.size>80) {
      for (const [id,item] of links) if (item.finished && !notices.has(id)) {
        links.delete(id)
        if (links.size<=80) break
      }
    }
  }
  function signal(id) {
    notice({id:randomUUID(),role:'user',source:{kind:'tool-jobs',form:'notice'},
      content:[{type:'text',text:'background job '+id+' finished'}]})
  }
  function notice(message) {
    // Never pass a DSH completion through the user interrupt handler.
    const id = /^background job (\S+)/.exec(env.extractUserText(message))?.[1]
    if (!id) return
    const link = links.get(id)
    if (!link || link.silent || link.delivered) return
    notices.set(id,message)
    wake()
  }
  function take(goal) {
    const messages = []
    for (const [id,message] of notices) {
      const link = links.get(id)
      if (link && goal && link.row.goal!==goal) continue
      notices.delete(id)
      if (link && !link.silent && !link.delivered) {
        goal ??= link.row.goal
        const item = link.output ? {...message,content:[
          {type:'text',text:env.extractUserText(message).slice(0,600)+'\n'+link.output},
        ]} : message
        delivered.set(item,link)
        messages.push(item)
        link.delivered = true
      }
    }
    return messages
  }
  function stop(id,traceId) {
    const link = links.get(id)
    if (!link || link.finished || link.traceId!==traceId) return false
    try {
      if (jobs().get(id,owner).owner!==owner) return false
      link.silent = true
      journal.forget([link.row])
      notices.delete(id)
      return jobs().kill(id,owner,'用户停止后台工具')==='requested'
    } catch { return false }
  }
  function silence() {
    notices.clear()
    journal.clear()
    uncertain.clear()
    for (const link of links.values()) link.silent = true
  }

  function restore() {
    for (const {row,sources,terminal,receipt} of journal.restore()) {
      const id = row.id || row.key
      if (!sources.length || sources.some(m=>!m)) {
        activity.event('缺少原始请求，未自动续做',row.name)
        uncertain.set(row.signature,row)
        continue
      }
      let view
      if (row.id) try { view=jobs()?.get(id,owner) } catch { /* registry did not survive */ }
      if (view && view.owner!==owner) {
        uncertain.set(row.signature,row)
        activity.event('后台任务归属无法核实，未自动续做',row.name)
        continue
      }
      const status = view?.status ?? terminal?.status ?? row.status
      if (status==='killed') {
        journal.forget([row])
        activity.event('已停止',row.name)
        continue
      }
      if (!view && !status && (row.id || !receipt || receipt.isError)) {
        uncertain.set(row.signature,row)
        activity.event('执行结果未知，请先核实',row.name)
        continue
      }
      const traceId = randomUUID()
      const link = {row,traceId,sources,startedAt:view?.startedAt ?? Date.now(),reviewOffset:view?.output?.total}
      links.set(id,link)
      activity.trace.start('恢复',{name:row.name,args:{}},undefined,traceId)
      activity.trace.background(traceId,id,()=>peek(id))
      if (view) {
        if (!running(view)) settled(view)
        else activity.event('已重新关联后台工具',row.name)
        continue
      }
      const result = status || 'completed'
      const code = terminal?.exitCode ?? row.exitCode
      link.finished=true
      link.output = resultPreview(env.hostTools(),format({id,status:result,exitCode:code},[row.name,
        row.ref && '[result '+row.ref+' · read_result / search_result]',
        !row.id && receipt && env.extractUserText(receipt),
        '重启后核对的执行记录，未提供的输出请先验证，不要重复执行。'].filter(Boolean).join('\n')))
      activity.trace.settled(traceId,result==='failed' || code ? 'error':'success')
      signal(id)
    }
  }
  function revise(messages) {
    journal.revise(messages)
    for (const link of links.values()) {
      if (link.delivered || link.silent) continue
      link.sources = [...link.sources,...messages]
    }
  }
  function context(items) {
    return items.map(m=>delivered.get(m)).filter(Boolean)
  }

  // A command is submitted exactly once. Wait on the registered DSH job,
  // never the lifetime of a foreground shell process tied to the old turn.
  async function execute({job,batch,call,tools,traceId,invoke,commit,row}) {
    const registry = jobs()
    const target = toolTarget(call)
    const schema = tools.find(t=>t.name===target.name)
    const shell = ['pwsh','bash'].includes(target.name) && schema?.parameters?.properties?.run_in_background
    const safe = env.hostTools()?.parallel?.(call)
    const signal = job.stepController.signal
    const budget = (job.config.toolWaitSeconds ?? 10)*1000
    // PTYs already return a session ID. Preserve shorter requested waits.
    if (target.name==='pty_exec' || target.name==='pty_write_stdin') {
      const ms = target.args?.yield_time_ms ?? (target.name==='pty_exec'?5000:3000)
      return invoke(ms>budget ? withArgs(call,{...target.args,yield_time_ms:budget}) : call,signal)
    }
    // Reading an existing job does not start new work. DSH owns the wait
    // timeout. Feedback releases only the waiter, never the producer.
    if (target.name==='job_output') {
      const id = target.args?.job_id
      const releaseWait = () => commit('已停止等待 '+id+' 的输出，原任务未被取消。完成时自动通知。')
      if (target.args?.wait && links.has(id)) batch.handoffs.add(releaseWait)
      try { return await invoke(call,signal) }
      finally { batch.handoffs.delete(releaseWait) }
    }
    if (!registry || !tools.some(t=>t.name==='job_output') || (!shell && !safe))
      return invoke(call,signal)
    const ctl = new AbortController()
    const from = session.seq
    // Only trust a DSH registration for this particular call, not stdout.
    const registered = () => session.snapshotEvents(from).find(e=>e.type==='job/registered' &&
      e.data.owner===owner && (e.data.toolCall?.callId===call.id || e.data.toolCall?.rootCallId===call.id))?.data.jobId
    let jobId, work, handoff, timer, approval = false, detached = false
    const release = new Promise(resolve=>{handoff=resolve})
    const abort = () => {
      if (detached) return
      ctl.abort(signal.reason)
      if (shell) jobId ??= registered()
      if (jobId) {
        try { registry.kill(jobId,owner,'已停止本轮') }
        catch (err) { env.log('DSH job cancellation failed',err) }
      }
    }
    signal.addEventListener('abort',abort,{once:true})
    const promote = (interrupt=false) => {
      if (detached || signal.aborted) return
      if (shell) jobId ??= registered()
      if (!jobId) {
        if (!safe || shell || approval || !work) return
        // Adopt the existing invocation. Never dispatch the same read twice.
        try {
          jobId = registry.start({
            owner,kind:'realtime',label:target.name,
            toolCall:{callId:call.id,rootCallId:call.id},
            run:handle=>({
              cancel:reason=>ctl.abort(reason),
              done:work.then(value=>{
                handle.append(String(value))
                return {status:'completed'}
              },err=>({status:ctl.signal.aborted?'killed':'failed',detail:String(err?.message || err)})),
            }),
          })
        } catch (err) {
          env.log('DSH background job admission failed',err)
          return
        }
      }
      const id = jobId
      let view
      try { view = registry.get(id,owner) }
      catch (err) { env.log('DSH job lookup failed',err); return }
      detached = true
      if (shell) ctl.abort('结束前台等待')
      journal.update(row,{id,detached:true})
      links.set(id,{traceId,row,sources:[...job.sources],startedAt:view.startedAt ?? Date.now(),reviewOffset:view.output?.total})
      activity.trace.background(traceId,id,()=>peek(id))
      settled(view)
      const text = (running(view)?'已转入后台，完成后自动通知，无需轮询或重复启动。':'后台工作已结束。')+'\n'+(running(view) ? peek(id).slice(-10500) + '\n任务编号 '+id : peek(id))
      if (interrupt) commit(text)
      handoff(text)
      return text
    }
    batch.handoffs.add(promote)
    const gate = () => { approval = true; clearTimeout(timer) }
    try {
      if (!shell) {
        work = runStep(ctl.signal,()=>invoke(call,ctl.signal,gate))
        if (!approval) timer = setTimeout(promote,budget)
        return await Promise.race([work,release])
      }
      const submitted = withArgs(call,{...target.args,run_in_background:true})
      const receipt = await invoke(submitted,ctl.signal)
      if (detached) return release
      jobId = registered()
      if (!jobId) return receipt
      journal.update(row,{id:jobId})
      if (signal.aborted) { abort(); signal.throwIfAborted() }
      if (target.args?.run_in_background) return promote() ?? receipt
      const ms = Math.min(budget,target.args?.timeoutMs || budget)
      const view = await registry.wait(jobId,ms,owner,ctl.signal).catch(err=>{
        if (!detached) throw err
      })
      if (detached) return release
      if (running(view)) return promote() ?? receipt
      notices.delete(jobId)
      const result = resultPreview(env.hostTools(),format(view,body(registry.read(jobId,owner))))
      registry.remove(jobId,owner)
      if (view.status!=='completed' || view.exitCode) throw Error(result)
      return result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      batch.handoffs.delete(promote)
    }
  }
  return {execute,notice,settled,stop,take,state,review,wake,silence,restore,journal,uncertain,context,revise}
}
