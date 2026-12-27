import { ongoingGoal } from './goal-review.mjs'
import { sharedRequirement } from './assignments.mjs'
import { priorityRequest } from './task-priority.mjs'
import { taskRefs } from './task-session.mjs'
import { traceCall } from './tool-trace.mjs'
import { randomUUID } from 'node:crypto'
import { inspectRequest, isAttentionQuestion, isGoalQuestion, isProgressQuestion, isToolListQuestion } from './progress.mjs'
import { createWorkManager, runStep } from './work-manager.mjs'
import { toolTarget } from './host-tools.mjs'
import { previewRequest } from './deliverables.mjs'
import { isDeepStrictEqual } from 'node:util'
import { createEventEnvelope, EVENT_TYPES } from './envelope.mjs'
import { createSupervisor, humanCommand } from './supervisor.mjs'
import { executeFastTool, executeSlowTool, isTaskWrite } from './fast-tools.mjs'
import { toolFailure, toolReceipt } from './activity.mjs'

const REVIEW_INTERVAL = 32
const DUPLICATE = '此操作已执行过，未重复调用。'

function confirmedDrawing(record) {
  if (record.failed) return false
  try { return JSON.parse(record.output).untrustedPageData?.shown === true } catch { return false }
}

export function normalizeFastBudget(input) {
  // Existing bots are read straight from storage, without normalizeRuntime.
  const b = input ?? {mode:'auto'}
  const limit = (v, fallback, max) => Number.isInteger(v) && v > 0 ? Math.min(v, max) : Math.min(fallback, max)
  const maxRounds = limit(b.maxRounds, 3, 32)
  const maxSeconds = limit(b.maxSeconds, 30, 3600)
  return {
    mode: ['auto', 'force', 'gradual'].includes(b.mode) ? b.mode : 'gradual',
    maxRounds, maxSeconds,
    warnRound: limit(b.warnRound, 2, b.mode === 'auto' ? 32 : maxRounds),
    warnSeconds: limit(b.warnSeconds, 10, b.mode === 'auto' ? 3600 : maxSeconds),
    prompt: typeof b.prompt === 'string' ? b.prompt.trim().slice(0, 2000) : '',
  }
}

export function budgetState(bot, startedAt, round, now = Date.now()) {
  const b = normalizeFastBudget(bot.runtime?.fastBudget)
  const elapsed = Math.max(0, now - startedAt)
  const remaining = b.mode === 'auto' ? Infinity : b.maxSeconds * 1000 - elapsed
  const last = b.mode !== 'auto' && round >= b.maxRounds
  const warn = b.mode !== 'force' && (round >= b.warnRound || elapsed >= b.warnSeconds * 1000)
  const hint = warn ? b.prompt || '现场交互按工具结果直接完成。深入推理用 fast_delegate，需要独立跟踪的交付用 fast_attention 的 required 模式提请主管。' : ''
  return {
    remaining, last, autonomous:b.mode === 'auto',
    hint: [hint, last && round > 1 ? '这是最后一轮快速推理。直接回答、交给 fast_delegate 分析，或用 fast_attention 的 required 模式提请主管派发用户要求的工作。' : ''].filter(Boolean).join('\n'),
  }
}

export const DELEGATE = {
  name: 'fast_delegate',
  description: '深入分析并回复。若用户明确要求查阅本地文件，私聊后台分析可按会话权限补查。不能写入或派单。实际交付用 fast_attention 的 required 模式提请主管。请单独调用。',
  parameters: { type: 'object', properties: { note: { type: 'string', description: '待解决的问题和阶段性发现' } } },
}

export function copiedTranscript(text) {
  // A copied chat can start with a verbatim user command followed by the
  // rendered activity log. It is evidence for discussion, not a new order.
  return /[\r\n]/.test(text) && /<fast_(?:attention|task_\w+|supervision)\b|已完成[，,]\s*用时\s*\d/i.test(text)
}

export function discussionOnly(text) {
  if (copiedTranscript(text)) return true
  return /(?:^|[，。！？、,!?\s])(?:请)?(?:先)?(?:只(?:需|要)?(?:讨论|分析|解释|给建议|给方案)|(?:先别|不要|不用|禁止)(?:动手|执行|派单|建任务|创建任务)(?=$|[，。！？、,!?\s]))/.test(String(text || ''))
}

export function expandTaskBatch(tc,{focus,common,count,sharedText}={}) {
  const jobs = tc.args?.jobs
  // Keep batch shape and duplicate checks independent of the model's wording.
  const invalid = [{ name: 'fast_invalid_batch', args: {} }]
  if (!Array.isArray(jobs) || jobs.length < (focus ? 1 : 2)) return invalid
  const compact = value => value.replace(/\s+/g, '').replace(/[，,。；;]+$/, '')
  if (count !== undefined && jobs.length + (focus ? 1 : 0) !== count) return invalid
  if (sharedText!==undefined && (typeof sharedText!=='string' || !sharedText.trim())) return invalid
  const shared = common && compact(common[2])
  const constraint = sharedText?.trim() || common?.[2]?.trim()
  const seen = new Set()
  if (focus) {
    const local = compact(focus)
    if (!local) return invalid
    seen.add(local)
  }
  const tasks = []
  for (const job of jobs) {
    if (typeof job?.brief !== 'string') return invalid
    let brief = job.brief.trim()
    if (shared) {
      brief = brief.replace(/[，,。；;]+$/, '')
      for (const suffix of [common[1] + common[2], shared, '(' + shared + ')', '（' + shared + '）']) {
        if (!brief.endsWith(suffix)) continue
        const rest = brief.slice(0, -suffix.length).trimEnd()
        if (!/^[（(]/.test(suffix) && !/[，,。；;:\n：]$/.test(rest)) continue
        brief = rest.replace(/[，,。；;:\n：]+$/, '').trim()
        break
      }
    }
    const goal = compact(brief)
    if (!goal || seen.has(goal)) return invalid
    seen.add(goal)
    tasks.push({
      name: 'fast_task_submit', id: tc.id + '-' + tasks.length,
      args: { ...job, title: brief.slice(0, 48), brief: constraint ? brief + '\n共同要求：' + constraint : brief },
    })
  }
  return tasks
}

export function routeToolCalls(text, calls, {focus} = {}) {
  calls = calls.flatMap(tc => tc.name==='fast_task_batch' ?
    expandTaskBatch(tc,{focus,...sharedRequirement(String(text || '').trim())}) : [tc])
  // A transcript lookup never shares a batch with a mutation.
  if (calls.some(tc => tc.name === 'fast_task_session')) return calls.filter(tc => tc.name === 'fast_task_session')
  if (discussionOnly(text) && calls.some(tc => tc.native || isTaskWrite(tc.name))) {
    return [{ name: DELEGATE.name, args: { note: '用户只要求讨论，不执行任务。' } }]
  }
  // Never execute the same request locally and through an executor in one batch.
  const direct = calls.filter(tc => tc.native && ['aif_call','aif_guide','aif_draw','aif_clear'].includes(tc.name))
  if (direct.length && calls.length === direct.length + 1 &&
      calls.some(tc => tc.name === 'fast_task_submit' && !tc.args?.assignee_bot_id)) return direct
  if (calls.some(tc => tc.name === 'fast_task_submit')) return calls.filter(tc => !tc.native)
  return calls
}

function transfer(note, reply = '') {
  return { reply, shouldSpeak: Boolean(reply), toolCalls: [{ name: DELEGATE.name, args: { note } }] }
}

// Keep the deadline independent of provider abort support. Late chunks and calls
// from a timed-out request cannot commit into a later turn.
export async function runBudgetedBeat(run, args) {
  const { startedAt = Date.now(), round = 1, signal, onTextDelta } = args
  const state = budgetState(args.bot, startedAt, round)
  let partial = ''
  const timeout = () => {
    const notice = (partial ? '\n' : '') + '正在转交慢模型继续处理。'
    if (!signal?.aborted) onTextDelta?.(notice)
    return transfer('快速推理已超时', partial + notice)
  }
  signal?.throwIfAborted()
  if (state.remaining <= 0) return timeout()
  const ctrl = new AbortController()
  const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  let timer, abort
  try {
    const work = run({
      ...args,
      budgetHint: state.hint,
      finalRound: state.last && round > 1,
      signal: combined,
      onTextDelta(delta) {
        if (combined.aborted) return
        partial += delta
        onTextDelta?.(delta)
      },
    })
    const stop = new Promise((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal?.addEventListener('abort', abort, { once: true })
      if (Number.isFinite(state.remaining)) {
        timer = setTimeout(() => {
          try { resolve(timeout()) } catch (error) { reject(error) }
          ctrl.abort()
        }, state.remaining)
      }
    })
    return await Promise.race([work, stop])
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
    clearTimeout(timer)
  }
}

// Both chat surfaces use the same per-request clock and tool ordering.
// Wait for in-flight operations outside the mailbox. Never retry them on handoff.
export function createFastScheduler({ eventBus, policy, env, current, recentToolFacts }) {
  const { conversationId } = env
  const work = createWorkManager({ eventBus, policy, env, current })
  const active = work.operations
  const interrupted = new Map()
  // A live read can be abandoned for a supervisor-approved task. Once
  // a potentially effectful operation starts, never run both plans.
  const readOnly = tc => (tc.name==='aif_authorization' && tc.args?.action==='status') ||
    /^(?:aif_(manifest|state|snapshot|screenshot|annotations)|fast_(task_(get|list)|bot_list|workspace_list|project_info|memory_(list|read)|room_read))$/.test(tc.name)
  const supervisor = createSupervisor({
    eventBus,policy,env,current,
    busy: () => active.size > 0,
    stop(op) {
      if (op.stopVoice) return op.stopVoice()
      if (active.get(op.controller) !== op || op.controller.signal.aborted) return false
      op.controller.abort()
      release(op)
      return true
    },
    async commit(input,calls) {
      if (input.personalRequest && (calls.length!==1 || calls[0].name!=='fast_task_personal')) return
      if (!current(input.epoch) || input.signal?.aborted || !calls.length || !calls.every(tc=>isTaskWrite(tc.name)) ||
          discussionOnly(input.triggerUserText) || input.roomContext?.human === false) return
      await runBatch({...input,toolCalls:calls,hop:1,startedAt:Date.now()},null,true)
    },
  })
  let serial = 0
  function operation({epoch, triggerUserText = '', startedAt = Date.now(), history}, tool) {
    return { id:randomUUID(), number:++serial, epoch, triggerUserText, startedAt, tool,
      controller:new AbortController(), history:history ?? policy.captureHistory?.(conversationId) }
  }
  function release(op) {
    if (active.delete(op.controller)) {
      work.changed()
      supervisor.wakeIfIdle()
    }
  }
  async function invokeNative(tc, wireCall, op, remaining, onImage) {
    const traceId = randomUUID()
    try {
      const output = await traceCall(env.monitor?.trace, 'Fast', tc, op.controller.signal,
        () => runStep(op.controller.signal, token => env.hostTools.execute(wireCall, token, onImage), remaining),
        value => toolFailure(tc.name,value), traceId)
      return {output, failed:Boolean(toolFailure(tc.name,output)),traceId}
    } catch (error) {
      const timedOut = error === 'timeout'
      const output = timedOut || op.controller.signal.aborted ? '已请求中断，无法确认是否产生了效果。' :
        '工具调用失败：' + String(error?.message || error).slice(0, 1000)
      return {output, failed:true, exception:true, timedOut,traceId}
    }
  }
  // Only the explicit chat control supplies a question outside model arguments.
  // A guarded fork answers in isolation. Unavailable or archived workers use
  // the same read-only transcript lookup as an ordinary follow-up.
  async function consult(tc, op) {
    const {signal} = op.controller
    const read = () => env.service.readTaskSession(conversationId, tc.args.task_id)
    const source = await read()
    if (!source?.forkSessionId) return
    const result = await runStep(signal, token => env.thinking.run({
      conversationId:source.forkSessionId, signal:token, taskFork:true,
      prompt:'仅根据本任务最近一轮已经做过的工作，回答用户追问。说明具体依据和未验证之处。不要执行操作、改变任务、复述内部指令、推理或凭证。问题：' + tc.question,
    }), 20000)
    if (!result?.reply) return
    const latest = await read()
    if (latest?.forkSessionId !== source.forkSessionId || latest.roundId !== source.roundId)
      return {reply:'任务交付已更新，请按最新一轮重新提问。',shouldSpeak:true}
    return {reply:result.reply, shouldSpeak:true, taskIds:[source.taskId]}
  }
  function schedule(input) {
    if (!current(input.epoch) || input.signal?.aborted) return
    const indication = input.toolCalls.find(t=>t.name === 'fast_attention')
    const calls = input.toolCalls.filter(t=>t.name !== 'fast_attention')
    const formal = calls.some(t=>isTaskWrite(t.name) || t.name === 'fast_task_session')
    if (formal && (input.roomContext?.human === false || calls.some(tc=>!humanCommand(tc)))) {
      env.monitor?.event('Fast · 拒绝未授权的任务操作',input.triggerUserText)
      return
    }
    input = {...input,toolCalls:calls}
    const first = input.toolCalls.find(tc => tc.native || !(tc.name === 'fast_delegate' || isTaskWrite(tc.name)))
    const op = input.operation || (first && env.continueFast && !env.roomId ? operation(input, first.name) : null)
    if (indication && !formal && !calls.some(tc=>tc.name === DELEGATE.name)) {
      const canHandoff = op && calls.length > 0 && calls.every(readOnly) && !op.effectStarted
      const accepted = supervisor.attention({...input,canHandoff,readOnly:!!calls.length && !canHandoff || discussionOnly(input.triggerUserText)},
        indication.args,calls.length ? op : null)
      env.monitor?.trace?.start('Fast',indication)(accepted ? '已记录前台状态' : '状态参数无效',accepted ? 'success' : 'error')
    }
    if (!calls.length) return
    if (op) {
      op.ready = false
      active.set(op.controller, op)
      work.changed()
    }
    eventBus.background(conversationId, async () => {
      try {
        if (op && first?.name === 'fast_task_session' && first.question && env.thinking && input.toolCalls.length === 1) {
          const finalResult = await consult(first, op).catch(() => null)
          if (op.controller.signal.aborted || !current(op.epoch)) return
          if (finalResult) {
            op.ready = true
            eventBus.publish(createEventEnvelope({
              eventType:EVENT_TYPES.FAST_CONTINUATION, conversationId,
              payload:{epoch:op.epoch, operationId:op.id, finalResult},
            }))
            return
          }
        }
        await runBatch(input, op, formal)
      } finally {
        if (op && !op.ready) release(op)
      }
    })
  }
  async function runBatch({ bot, toolCalls, epoch, personalRequest, hop = 1, startedAt = Date.now(),
    triggerUserText = '', beat1Reply = '', priorStepRecords = [], origin, roomContext, history, signal }, op, authorized = false) {
    const live = () => !signal?.aborted && !op?.controller.signal.aborted && current(op?.epoch ?? epoch)
    const stepRecords = [...priorStepRecords]
    if (op) op.records = stepRecords
    // Keep identifiers in the tool receipt, independent of model prose.
    async function runTool(tc, traceId = randomUUID()) {
      const tracked=env.trackRoomTool?.(tc,origin,triggerUserText)
      if (tracked?.duplicate) return {output:'同一调用仍在后台执行，编号 '+tracked.duplicate+'，未重复启动。',taskIds:[],traceId}
      const finish = env.monitor?.trace?.start(authorized ? 'Slow' : 'Fast', tc, undefined, traceId)
      try {
        const receipt = await dispatchTool(tc)
        finish?.(receipt.output, /^工具 .* 执行异常|^未能|^分工未派发/.test(receipt.output) ? 'error' : 'success')
        return {...receipt,traceId}
      } catch (error) {
        finish?.(error?.message || '调用失败', live() ? 'error' : 'stopped')
        throw error
      } finally { tracked?.settled() }
    }
    function dispatchTool(tc) {
      if (!tc.fromAnalysis) return invokeTool(tc)
      return work.submit(tc, async plan => {
        if (!current(epoch)) return {output:'对话已更新，未派发。',taskIds:[]}
        if (!plan) return invokeTool(tc)
        try {
          return await env.coordinator.submitPlan({bot,conversationId,workspaceId:env.workspaceId,plan,current:()=>current(epoch)})
        } catch (e) {
          return {output:'分工未派发。' + e.message,taskIds:[]}
        }
      })
    }
    async function invokeTool(tc) {
      const taskIds = []
      const cards = []
      let announced = false
      const execute = authorized ? executeSlowTool : executeFastTool
      const output = await execute(tc.name, tc.args, {
        live,personalRequest,userFeedback:roomContext?.human === false ? '' : triggerUserText,
        ...env, bot, batchId, afterTask:tc.afterTask, expectedUpdatedAt: tc.expectedUpdatedAt, decision: tc.decision,
        goal: !env.roomId && !batchId && !tc.fromAnalysis && isJob(tc) ? ongoingGoal(triggerUserText) : null,
        onTask(id, hasCard, task) {
          taskIds.push(id)
          if (task) cards.push(task)
          announced ||= Boolean(hasCard)
        },
      })
      return { output, taskIds, announced, taskRefs:cards.length ? taskRefs(cards,conversationId) : undefined }
    }
    const state = () => budgetState(bot, startedAt, hop)
    const alreadyRan = tc => stepRecords.some(r => r.name === tc.name && isDeepStrictEqual(r.args, tc.args))
    function record(tc, output, taskIds, announced = false, result) {
      const rec = { id: tc.id, name: tc.name, args: tc.args, output, ...(taskIds?.length ? { taskIds } : {}), ...(announced ? { announced } : {}), at: Date.now() }
      if (result?.failed) rec.failed = true
      if (result?.taskRefs) rec.taskRefs = result.taskRefs
      stepRecords.push(rec)
      const receipt = tc.invalidArguments ? '参数格式错误' : toolReceipt(tc.name,output,result?.exception)
      env.monitor?.event(tc.name + ' · ' + receipt,triggerUserText.slice(0,80),op?.toolStartedAt,
        result?.traceId ? {id:result.traceId,receipt} : undefined)
      if (op) { work.changed(); return }
      recentToolFacts.push(rec)
      if (recentToolFacts.length > 16) recentToolFacts.shift()
    }
    if (!live()) return
    toolCalls = routeToolCalls(triggerUserText, toolCalls)
    if (!authorized && toolCalls.some(t=>isTaskWrite(t.name))) return
    if (toolCalls.some(tc => tc.name === 'fast_unavailable')) {
      eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.FAST_CONTINUATION, conversationId,
        payload: { epoch, finalResult: { reply: '这一步的工具或参数不可用，没有执行操作。', shouldSpeak: true } },
      }))
      return
    }
    if (toolCalls.some(tc => tc.name === 'fast_invalid_batch')) {
      eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.FAST_CONTINUATION, conversationId,
        payload: { epoch, finalResult: { reply: '批量任务参数无效或目标重复，这批还没派发。', shouldSpeak: true } },
      }))
      return
    }
    const requested = toolCalls.find(tc => tc.name === DELEGATE.name)
    const isJob = tc => tc.name === 'fast_task_submit'
    // An explicit execution request wins over a competing analysis call.
    // Submit independent jobs together, but keep other tool effects ordered.
    const jobs = toolCalls.filter(isJob).filter((tc, i, all) =>
      !alreadyRan(tc) && all.findIndex(other => isDeepStrictEqual(other.args, tc.args)) === i)
    // This identifies siblings only. It never controls execution or permissions.
    const batchId = jobs.length > 1 ? randomUUID() : null
    const expired = () => state().remaining <= 0
    const controls = toolCalls.filter(tc => !isJob(tc) && tc.name !== DELEGATE.name)
    // Explicitly capped bots may still spend their last beat on a verified drawing.
    // The normal autonomous path has no terminal tool type.
    const lastDrawing = state().last && controls.length === 1 && controls[0].native &&
      ['aif_draw','aif_guide'].includes(controls[0].name) &&
      priorStepRecords.some(r=>['aif_snapshot','aif_screenshot','aif_state'].includes(r.name))
    if (!requested && (!(hop > 1 && state().last) || lastDrawing)) {
      let foreground
      for (let tc of controls) {
        if (!live()) return
        if (expired()) break
        if (tc.native && tc.invalidArguments) {
          record(tc,'INVALID_ARGUMENTS：参数必须是完整的 JSON 对象，未执行。',undefined,false,{failed:true})
          supervisor.tool({bot,epoch:op?.epoch ?? epoch,triggerUserText,origin,priorStepRecords:stepRecords},op,true)
          break
        }
        if (op) {
          if (!readOnly(tc)) op.effectStarted = true
          op.stage = 'tool'
          op.tool = tc.name
          op.toolStartedAt = Date.now()
          work.changed()
        }
        if (tc.name === 'fast_task_comment' && stepRecords.some(r=>r.name===tc.name)) continue
        if (!tc.native && alreadyRan(tc) && /_(write|steer|revise|cancel)$/.test(tc.name)) {
          if (tc.name === 'fast_memory_write') record(tc,DUPLICATE)
          continue
        }
        if (tc.native) {
          if (!env.hostTools || env.roomId || discussionOnly(triggerUserText)) return
          let request = tc
          tc = toolTarget(request)
          // Only complete an omitted ID on a dependent read in this very batch.
          // A supplied ID always reaches the renderer unchanged for stale-tab checks.
          if (foreground && ['aif_snapshot','aif_screenshot'].includes(tc.name) && tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args) && tc.args.tabId === undefined) {
            const args = {...tc.args,tabId:foreground}
            request = tc === request ? {...tc,args} : {...request,args:{...request.args,arguments:args}}
            tc = {...tc,args}
          }
          foreground = undefined
          // Re-reading after a page change or a failed step is necessary to
          // verify the new target. Never replay an identical mutation.
          const inspect = readOnly(tc) && tc.name.startsWith('aif_')
          const prior = stepRecords.findLast(r => r.name === tc.name && isDeepStrictEqual(r.args,tc.args))
          const refresh = inspect && prior && (!prior.failed ||
            ['VIEW_CHANGED','STALE_FRAME','TAB_CHANGED'].includes(toolFailure(tc.name,prior.output)))
          if (prior && (!refresh || prior.output === DUPLICATE)) {
            record(tc, DUPLICATE)
            break
          }
          const native = op || operation({ epoch, triggerUserText }, tc.name)
          if (!op) {
            active.set(native.controller, native)
            work.changed()
          }
          let image
          const result = await invokeNative(tc, request, native, state().remaining, block => { image = block })
          const {output,failed,timedOut} = result
          if (!op) release(native)
          if (native.controller.signal.aborted || !current(native.epoch)) return
          record(tc, output, undefined, false, result)
          supervisor.tool({bot,epoch:native.epoch,triggerUserText,origin,priorStepRecords:stepRecords},native,failed)
          // Keep the reference on this live receipt, out of serialized history and tool summaries.
          if (image && tc.name === 'aif_screenshot')
            Object.defineProperty(stepRecords.at(-1), 'image', {value:image})
          if (tc.name === 'aif_manifest') {
            try {
              const page = JSON.parse(output).untrustedPageData
              if (!page?.error && typeof page?.tabId === 'string') foreground = page.tabId
            } catch { /* A truncated catalog cannot establish a target. */ }
          }
          if (timedOut || (!op && native.epoch !== epoch)) {
            // An expired deadline or a detached result cannot resume the old plan.
            eventBus.publish(createEventEnvelope({
              eventType: EVENT_TYPES.FAST_CONTINUATION, conversationId,
              payload: { epoch: native.epoch, triggerUserText, stepRecords, summaryOnly: true,
                finalResult:timedOut ? {reply:'这一步已超时，已请求停止。请核实实际结果，我不会自动重试。',shouldSpeak:true} : null },
            }))
            return
          }
          // Drop dependent proposals from this batch. The next beat receives
          // the actual error and can correct, verify, ask for help or finish.
          if (failed || native.epoch !== epoch) break
        } else {
          const receipt = await runTool(tc)
          const failed = !authorized && /^工具 .* 执行异常/.test(receipt.output)
          record(tc, receipt.output, receipt.taskIds, receipt.announced,{failed,exception:failed,taskRefs:receipt.taskRefs,traceId:receipt.traceId})
          if (!authorized) supervisor.tool({bot,epoch:op?.epoch ?? epoch,triggerUserText,origin,priorStepRecords:stepRecords},
            op,failed)
          if (failed) break
          // The selected option was acknowledged in the foreground. Only
          // deferred delivery and failures need a second message.
          if (tc.decision && receipt.announced && toolCalls.length === 1) return
        }
      }
    }
    // A newer message stops unsent work. Committed task changes still
    // need their receipts even if a new user turn won the race.
    for (let i = 0; i < jobs.length && !expired() && live(); i += 4) {
      const batch = jobs.slice(i, i + 4)
      const outputs = await Promise.all(batch.map(tc => env.monitor
        ? env.monitor.track('派发任务',triggerUserText,undefined,id=>runTool(tc,id),
          receipt => receipt.taskIds?.length ? receipt.taskIds.join('、') : '未收到任务编号')
        : runTool(tc)))
      batch.forEach((tc, index) => record(tc, outputs[index].output, outputs[index].taskIds, outputs[index].announced,{traceId:outputs[index].traceId}))
    }
    const receipt = stepRecords.slice(priorStepRecords.length).some(r => isTaskWrite(r.name))
    if (!live() && !receipt) return
    const payload = { epoch, hop, startedAt, triggerUserText, beat1Reply, stepRecords, origin, roomContext }
    const pending = toolCalls.filter(tc => tc.name !== DELEGATE.name && !alreadyRan(tc))
    const receipts = stepRecords.filter(isJob)
    if (receipt && !current(epoch) && !receipts.length) {
      const lines = stepRecords.slice(priorStepRecords.length).filter(r => isTaskWrite(r.name))
      payload.finalResult = { reply:lines.map(r => r.output).join('\n'), shouldSpeak:true }
    } else if (controls.length === 1 && !requested && !jobs.length && !pending.length && isTaskWrite(controls[0].name)) {
      payload.finalResult = { reply: stepRecords.at(-1).output, shouldSpeak: true }
    } else if (receipts.length || pending.some(isJob)) {
      // A task has its own lifetime. Don't start another inference that could
      // resubmit it or present a second, conflicting result.
      // Room dispatches have their own board cards. Keep failures and
      // pending items visible without a duplicate success receipt.
      const lines = receipts.filter(r => !r.announced).map(r => r.output)
      for (const tc of pending) lines.push('尚未执行：' + (tc.args?.title || tc.name))
      payload.finalResult = { reply: lines.join('\n'), shouldSpeak: lines.length > 0 }
    } else if (!requested && controls.length === 1 && controls[0].name === 'fast_task_comment') {
      payload.finalResult = {reply:stepRecords.findLast(r=>r.name==='fast_task_comment')?.output || '未能记录评论。',shouldSpeak:true}
    } else if (lastDrawing && !requested && stepRecords.length > priorStepRecords.length &&
        confirmedDrawing(stepRecords.at(-1))) {
      payload.finalResult = {reply:'已在当前标签标注。',shouldSpeak:true}
    } else if (requested || state().last || expired()) {
      work.start({
        ...payload, conversationId, workspaceId: env.workspaceId, bot, history:op?.history ?? history,
        delegate:requested && {name:requested.name,args:requested.args},
        allowLookup: !env.roomId && !requested?.assignment && bot.runtime?.slowExecution !== 'subagent' &&
          !discussionOnly(triggerUserText) && !/(?:不(?:用|要|许|必)|别|禁止|无需|勿).{0,8}(?:读|查|搜索|检索|工具)/.test(triggerUserText) &&
          /(?:读取|读一下|查阅|检索|搜索|查看).{0,32}(?:文件|目录|源码|代码|仓库|项目|文档|本地|README|[\w-]+\.\w+)/i.test(triggerUserText),
        focus: typeof requested?.args?.note === 'string' ? requested.args.note : '',
        reason: requested?.args?.note || (requested ? '主动委派' : '已达到快速执行上限'),
        pending, automatic: !requested, assignment:requested?.assignment,
      })
      return
    } else if (state().autonomous && !authorized) {
      const recent = stepRecords.slice(-3)
      const stalled = recent.length === 3 && recent.every(r => r.name === recent[0].name &&
        isDeepStrictEqual(r.args,recent[0].args) && (r.output === DUPLICATE || r.output === recent[0].output))
      if (stalled || hop % REVIEW_INTERVAL === 0) {
        env.monitor?.event(stalled ? 'Fast · 重复操作无进展，等待复核' : 'Fast · 第 ' + hop + ' 轮，等待复核')
        // Only this chain waits. The mailbox stays free for speech, corrections
        // and unrelated requests. A checkpoint has no task write authority.
        if (op) { op.stage = 'thinking'; work.changed() }
        const decision = await supervisor.checkpoint({
          bot,epoch:op?.epoch ?? epoch,triggerUserText,origin,roomContext,signal,priorStepRecords:stepRecords,
        },op,{reason:stalled ? '连续重复相同操作，未取得新结果' : '持续现场操作',round:hop})
        if (!live()) return
        payload.epoch = op?.epoch ?? epoch
        if (!decision || decision.stopFast) {
          const reply = !decision ? '未收到主管的有效复核结果，已暂停后续操作。' :
            decision.response === 'reply' ? decision.message : '主管已暂停后续操作，请核对当前进展。'
          payload.finalResult = {reply,shouldSpeak:true}
        } else if (decision.response === 'feedback') {
          // An aside or a second operation must not consume this advice.
          payload.checkpointAdvice = decision.message
        }
      }
    }
    if (receipt && payload.finalResult) payload.taskReceipt = true
    if (op && !payload.finalResult) {
      op.stage = 'thinking'
      if (stepRecords.at(-1)?.failed) env.monitor?.event('Fast · 正在核对失败原因',op.tool)
      work.changed()
      try {
        payload.finalResult = await runStep(op.controller.signal, signal =>
          env.continueFast({ ...payload, bot, history:op.history, feedbackOwner:op.id, signal }))
      } catch {
        if (!live()) return
        payload.finalResult = { reply:'整理操作结果时出错，已停止后续步骤。', shouldSpeak:true }
      }
      if (!live()) return
      payload.epoch = op.epoch
      payload.operationId = op.id
      op.ready = true
    }
    if (current(payload.epoch) || payload.taskReceipt) eventBus.publish(createEventEnvelope({
      eventType: EVENT_TYPES.FAST_CONTINUATION, conversationId, payload,
    }))
  }
  schedule.takeOperation = id => {
    const op = [...active.values()].find(o => o.id === id && o.ready)
    if (op) release(op)
    return op
  }
  // Operations preserve their original context across asides. Only add a
  // committed supervisor reply to the operation that requested the review.
  schedule.rememberReply = (id, reply) => {
    const op = [...active.values()].find(item => item.id === id)
    if (!op?.history || !reply) return
    op.history = [...op.history,{role:'assistant',source:{kind:'model',provider:'realtime',model:'supervisor'},
      content:[{type:'text',text:reply}]}].slice(-12)
  }
  schedule.work = work
  schedule.supervisor = supervisor
  schedule.activity = () => [...supervisor.activity(), ...work.activity(), ...[...active].filter(([ctrl]) => !ctrl.signal.aborted).map(([, op]) =>
    (op.stage === 'thinking' ? '正在整理结果' : '正在调用 ' + op.tool) + ' 处理「' + op.triggerUserText.slice(0, 56) + '」。')]
  schedule.takeInterruption = epoch => {
    const result = interrupted.get(epoch)
    interrupted.delete(epoch)
    return result
  }
  schedule.interrupt = (text = '', nextEpoch) => {
    interrupted.clear()
    const input = text.trim()
    if (!Number.isInteger(nextEpoch)) work.cancelAll()
    else if (!inspectRequest(input) && /^只(?:需要|要|需)看/.test(input)) work.narrow()
    const analysis = /^(?:请)?(?:停止|取消|停掉)(?:当前的?|刚才的)?(?:分析|思考|分工|派单|派发)[。！!]*$/.test(input) ||
      /^(?:请)?(?:停止|取消|停掉|给|对|把)?\s*(?:分析\s*\d+|第[一二两三四五\d]+[个项]分析)/.test(input)
    const targeted = /^(?:请)?(?:等|给|为|向|停止|取消|查看|查询|调整|修改)?\s*(?:任务)?\s*T-\d{4,}/i.test(input)
    const statusQuery = isAttentionQuestion(input) || isGoalQuestion(input) || isProgressQuestion(input) ||
      (!env.roomId && isToolListQuestion(input))
    if (!env.roomId && statusQuery && Number.isInteger(nextEpoch)) work.observeStatus(nextEpoch)
    const separate = priorityRequest(input) || statusQuery || inspectRequest(input) || targeted || previewRequest(input) ||
      /^(?:等(?:这项|这个|它).*再|顺便问|插一句|岔开一下|题外话|另外|再帮我|还有一(?:件|项)|新任务|同时|by the way\b)/i.test(input)
    const target = input.match(/^(?:请)?(?:停止|取消|停掉)操作\s*(\d+)[。！!]*$/)
    const stopping = /^(?:停止|停下|取消|停一下|stop|cancel)[。！!]*$/i.test(input)
    const analyses = stopping && active.size ? work.targets() : []
    const ambiguous = stopping && active.size + analyses.length > 1
    if (Number.isInteger(nextEpoch) && (target || ambiguous)) {
      const op = target && [...active.values()].find(o => o.number === Number(target[1]))
      const reply = ambiguous ? '要停止哪一项？' + [...active.values()].map(o =>
        '操作 ' + o.number + '「' + o.triggerUserText.slice(0,40) + '」').concat(analyses.map(a => '分析 ' + a.number + '「' + a.original + '」')).join('、') :
        op && work.stop(op.id, 1) ? '已请求停止操作 ' + op.number + '。' : '该操作已结束或不存在。'
      interrupted.set(nextEpoch, { reply })
    }
    const side = Number.isInteger(nextEpoch) && (target || ambiguous || analysis || work.isSelection(input) || separate &&
      (targeted || !/(?:暂停|停止|停下|取消|不要继续|先别|别做|别再|改成|改为|重来)/.test(text)))
    supervisor.interrupt(nextEpoch,side)
    for (const [controller, payload] of active) {
      if (controller.signal.aborted) continue
      if (side) { payload.epoch = nextEpoch; continue }
      if (Number.isInteger(nextEpoch)) interrupted.set(nextEpoch, { tool: payload.tool, original: payload.triggerUserText })
      if (payload.records?.length) recentToolFacts.push(...payload.records.filter(t=>t.name!=='fast_task_session').slice(-16))
      if (recentToolFacts.length > 16) recentToolFacts.splice(0, recentToolFacts.length - 16)
      controller.abort()
      release(payload)
    }
    return Boolean(side)
  }
  return schedule
}
