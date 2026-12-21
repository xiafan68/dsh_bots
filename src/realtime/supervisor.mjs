import { runStep } from './work-manager.mjs'
import { createEventEnvelope, EVENT_TYPES } from './envelope.mjs'

export const ATTENTION = {
  name:'fast_attention',
  description:'附带前台状态。需要主管决定任务或复核交付时单独调用 required。可边操作边用 observe 或 suggest 请主管关注。',
  parameters:{type:'object',additionalProperties:false,required:['interaction','attention'],properties:{
    interaction:{type:'string',enum:['listening','chatting','exploring','operating','requesting','correcting','waiting']},
    attention:{type:'string',enum:['none','observe','suggest','required']},
    note:{type:'string',description:'简短描述需要关注的问题，不能代替用户授权'},
  }},
}

export const VERDICT = {
  name:'fast_supervision',
  description:'返回主管意见，silent 不打扰，feedback 提醒 Fast（空闲时会主动核对一次），reply 直接回复用户。stopFast 只中断对应现场操作。',
  parameters:{type:'object',additionalProperties:false,required:['response'],properties:{
    response:{type:'string',enum:['silent','feedback','reply']},message:{type:'string'},stopFast:{type:'boolean'},
  }},
}

// Only this process can tag a command from the deterministic human controls.
// Streamed tool arguments never pass through this function.
const commands = new WeakSet()
export function userCommands(calls) {
  for (const call of calls || []) commands.add(call)
  return calls
}
export const humanCommand = call => commands.has(call)

export function createSupervisor({eventBus,policy,env,current,commit,stop,busy = () => false,now=Date.now}) {
  const {conversationId,monitor} = env
  const backlog = []
  const seen = new Set()
  let running = false, active, controller, timer, suggestion, observations = 0, failures = 0
  let feedback = [], wakeQueued = false
  // Only an empty wake-up goes through the mailbox. A foreground beat may
  // consume the advice first, or the user may cancel it before delivery.
  function wakeIfIdle() {
    if (wakeQueued || busy() || !feedback.some(item => item.wake)) return
    wakeQueued = true
    eventBus.publish(createEventEnvelope({eventType:EVENT_TYPES.FAST_CONTINUATION,conversationId,
      payload:{feedbackWake:true}}))
  }
  function takeWhere(matches) {
    const selected = feedback.filter(matches)
    feedback = feedback.filter(item => !matches(item))
    return selected.map(item => item.message).join('\n')
  }
  let unread = 0, since = now(), generation = 0
  function notify(input, reply, owner) {
    eventBus.publish(createEventEnvelope({eventType:EVENT_TYPES.FAST_CONTINUATION,conversationId,
      payload:{epoch:input.epoch,origin:input.origin,supervision:true,supervisedOperation:owner,finalResult:{reply,shouldSpeak:true}}}))
  }
  function fresh(job) {
    return job.generation === generation && current(job.input.epoch) && !job.input.signal?.aborted
  }
  async function review(job) {
    const {input,signals,op,manage} = job
    if (!fresh(job)) return
    unread = observations = 0
    since = now()
    active = job
    controller = new AbortController()
    const signal = AbortSignal.any([controller.signal,input.signal,job.resolve && op?.controller.signal].filter(Boolean))
    const run = () => runStep(signal, token => policy.runSupervisor({
      ...input,conversationId,signals,manage,signal:token,
      operation:op && {tool:op.tool,stage:op.stage,number:op.number},
    }),45000)
    try {
      const decision = monitor ? await monitor.track('Slow · ' + (job.resolve ? '复核现场进展' : manage ? '判断任务' : '后台复核'),
        input.triggerUserText || signals.at(-1).reason,signal,run,
        d => d?.calls ? '已选择任务操作' : job.resolve && d?.stopFast ? '暂停现场操作' :
          job.resolve && d?.response === 'silent' ? '继续现场操作' : d?.response === 'feedback' ? '已反馈给 Fast' :
          d?.response === 'reply' ? '回复用户' : d?.response === 'silent' ? '无需回复' : '未获得有效决定') : await run()
      for (const item of signals) {
        if (!item.id) continue
        const task = await env.store.getTask(item.id)
        if (!task || task.conversationId !== conversationId || task.taskRevision !== item.revision ||
            task.updatedAt !== item.updatedAt || task.status === 'canceled') return
      }
      if (!fresh(job) || signal.aborted) return
      if (!decision) throw Error('invalid decision')
      if (decision.calls) {
        if (!manage) throw Error('read-only review')
        if (op) {
          if (!input.canHandoff || op.effectStarted || !stop(op)) {
            notify(input,'现场操作已有变化，没有重复派发。')
            return
          }
          monitor?.event('Slow · 已停止现场查询，开始交接',op.triggerUserText.slice(0,80))
        }
        await commit(input,decision.calls)
        return
      }
      const message = typeof decision.message === 'string' && decision.message.trim().slice(0,1200)
      const disposition = decision.stopFast ? '请求停止现场操作' : decision.response === 'feedback' ?
        '已将建议交给 Fast' : decision.response === 'reply' ? '已提交对话回复' : '无需提醒'
      monitor?.trace?.start('Slow',{name:VERDICT.name,args:{...decision,message:message || undefined}})(disposition)
      // A paused chain consumes the decision itself (also works in rooms).
      // Do not abort its controller or publish a second closing reply.
      if (job.resolve && (decision.stopFast || decision.response === 'feedback')) {
        return {...decision,message}
      }
      if (decision.stopFast === true && op && stop(op)) {
        monitor?.event('Slow · 已请求停止现场操作',op.triggerUserText.slice(0,80))
      }
      if (message && decision.response === 'feedback') {
        const wake = !!env.continueFast && !decision.stopFast && !op?.stopVoice && !input.signal
        feedback.push({message, wake, owner:wake ? op?.id : undefined})
        if (feedback.length > 8) feedback.shift()
        wakeIfIdle()
      }
      if (message && decision.response === 'reply') notify(input,message,op?.id)
      return decision
    } catch {
      if (fresh(job) && !signal.aborted && manage) notify(input,'后台主管未能确认任务操作，请查看任务板核对状态。')
    } finally {
      active = controller = null
    }
  }
  function enqueue(input, signal, op, manage = false, resolve) {
    op ??= null
    if (!policy.runSupervisor || !current(input.epoch) || input.signal?.aborted) return resolve?.()
    clearTimeout(timer)
    const signals = suggestion && suggestion.input.epoch === input.epoch && suggestion.op === op ? [suggestion.signal,signal] : [signal]
    suggestion = null
    if (manage) {
      const key = JSON.stringify([input.epoch,input.origin?.turn,input.origin?.messageId,input.triggerUserText])
      if (seen.has(key)) return
      remember(key)
    }
    const tail = backlog.at(-1)
    if (!manage && tail && !tail.manage && !tail.resolve && !resolve && tail.input.epoch === input.epoch && tail.op === op) {
      tail.signals = tail.signals.concat(signals).slice(-16)
      tail.input = {...input}
    } else backlog.push({input:{...input},signals,op,manage,generation,resolve})
    if (running) return
    running = true
    eventBus.background(conversationId,async () => {
      try {
        while (backlog.length) {
          const job = backlog.shift()
          const decision = await review(job)
          job.resolve?.(decision)
        }
      } finally { running = false }
    })
  }
  function remember(key) {
    seen.add(key)
    if (seen.size > 128) seen.delete(seen.values().next().value)
  }
  function attention(input, args, op) {
    op ??= null
    if (!ATTENTION.parameters.properties.interaction.enum.includes(args?.interaction) ||
        !ATTENTION.parameters.properties.attention.enum.includes(args?.attention)) return false
    const signal = {reason:args.attention,interaction:args.interaction,note:String(args.note || '').slice(0,400)}
    monitor?.event('Fast · ' + args.interaction + ' · ' + args.attention,input.triggerUserText.slice(0,80))
    if (args.attention === 'observe' && ++observations >= 3) enqueue(input,signal,op)
    if (args.attention === 'required') {
      const manage = (!op || !!input.canHandoff) && !input.readOnly && args.interaction === 'requesting'
      enqueue(input,signal,op,manage)
    }
    if (args.attention === 'suggest') {
      clearTimeout(timer)
      suggestion = {input,signal,op}
      timer = setTimeout(() => {
        suggestion = null
        enqueue(input,signal,op)
      },3000)
      timer.unref?.()
    }
    return true
  }
  function task(input,event,task) {
    const type = event.event_type
    if (!task || task.conversationId !== conversationId ||
        ![EVENT_TYPES.TASK_FAILED,EVENT_TYPES.TASK_WAITING_USER,EVENT_TYPES.TASK_COMPLETED].includes(type)) return
    if (type === EVENT_TYPES.TASK_COMPLETED && task.goalReview) return
    const data = event.payload || {}
    const key = [task.id,task.taskRevision,type,event.execution_id,data.questionId || data.roundId || task.deliveryRoundId || data.question].join('|')
    if (seen.has(key)) return
    remember(key)
    enqueue(input,{reason:type,id:task.id,revision:task.taskRevision,updatedAt:task.updatedAt,
      detail:String(data.question || data.error || data.summary || task.result || '').slice(0,1600)})
  }
  return {
    attention,task,
    checkpoint(input,op,signal) {
      return new Promise(resolve=>enqueue(input,signal,op,false,resolve))
    },
    activity() {
      const job = active || backlog[0]
      if (!job) return []
      const title = job.input.triggerUserText || job.signals.at(-1).id || '近期工作'
      return ['Slow 主管正在' + (job.manage ? '判断任务安排' : '复核') + '「' + title.slice(0,56) + '」。']
    },
    user(input) {
      if (!unread++) since = now()
      if (unread >= 6 && now()-since >= 90000) enqueue(input,{reason:'持续交流有未读内容'})
    },
    tool(input,op,failed) {
      failures = failed ? failures+1 : 0
      if (failures >= 2) {
        failures = 0
        enqueue(input,{reason:'连续两次工具失败'},op)
      }
    },
    wakeIfIdle,
    takeIdleFeedback() {
      wakeQueued = false
      return busy() ? '' : takeWhere(item => item.wake)
    },
    takeFeedback(owner) { return takeWhere(item => !item.owner || item.owner === owner) },
    interrupt(nextEpoch,aside) {
      if (aside) {
        if (active) active.input.epoch = nextEpoch
        for (const job of backlog) job.input.epoch = nextEpoch
        if (suggestion) suggestion.input.epoch = nextEpoch
        return
      }
      feedback = feedback.filter(item => !item.wake)
      clearTimeout(timer)
      suggestion = null
      if (Number.isInteger(nextEpoch) && !active?.manage && !active?.op && !active?.resolve &&
          !backlog.some(j=>j.manage || j.op || j.resolve)) {
        // Ordinary conversation may continue during a read-only review. Keep
        // task events alive, but drop stale remarks about an earlier utterance.
        if (active?.signals.some(s=>s.id)) active.input.epoch = nextEpoch
        for (const job of backlog) if (job.signals.some(s=>s.id)) job.input.epoch = nextEpoch
        return
      }
      generation++
      for (const job of backlog.splice(0)) job.resolve?.()
      controller?.abort()
      if (!Number.isInteger(nextEpoch)) {
        feedback = []
      }
    },
  }
}
