import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { appendUserSurfaceMessage, isStoredSkillNotice } from './session-visibility.mjs'

// The desktop loads external plugins from a different node_modules tree. Use
// the running host's packages (in particular its Cordis scope/dispatch keys).
export function hostPackage(ctx,name) {
  const id = '@deepseek-ai/dsh-'+name
  try {
    const api = ctx.require?.(id)
    if (api) return api
  } catch { /* Try the host entry point. */ }
  return createRequire(process.argv[1])(id)
}

const append = {surfaceOp:'append'}
const position = loop => ({turn:loop.turn,step:loop.step})
const admitted = new WeakMap()

// V4 protects a system head only if it was the first surface event. Read
// that event directly: an empty system head can be absent from model input.
function canPersistSystem(session) {
  const surface = session.surface
  const nodes = surface?.nodes
  if (nodes) {
    const first = nodes[0]
    if (first===undefined) return true
    if (session.eventAt) return session.eventAt(first)?.type==='system/message'
    const systems = surface.systemNodes
    if (systems) return systems[0]?.seq===first
  }
  const first = session.deriveMessages()[0]
  return !first || first.role==='system'
}

// An immediate status question can land between a call and its result.
// Providers require the result adjacent to its call. Reorder the request
// copy only, never move UI events in the durable timeline.
function pairResults(messages) {
  const out = [], held = []
  const pending = new Set()
  let start = 0
  for (const m of messages) {
    if (pending.size && m.role!=='tool') { held.push(m); continue }
    out.push(m)
    if (m.role==='assistant') {
      start = out.length-1
      for (const b of m.content) if (b.type==='tool-call') pending.add(b.id)
    } else if (m.role==='tool') {
      pending.delete(m.toolCallId ?? m.source?.callId)
      if (!pending.size && held.length) out.splice(start,0,...held.splice(0))
    }
  }
  return [...out,...held]
}

export function createNativeStep(agent,ctx,loop) {
  const {session} = agent
  const scope = agent.ctx
  const prompt = scope.get('systemPrompt',false)
  const registry = scope.get('tools',false)
  const llm = scope.get('llm',false)
  if (!prompt?.assemble || !prompt.refreshContext || !registry?.getAll || !llm?.prepareCall ||
      !session.deriveMessages || !session.toolHistory || !session.requestHeader || !session.requestContext ||
      !scope.waterfall || !scope.serial) throw Error('DSH native step services unavailable')
  const {agentEvents,assembleContextFor} = hostPackage(ctx,'agent')
  const {ToolStep} = hostPackage(ctx,'tools/pipeline')
  const {renderContextSections} = hostPackage(ctx,'system-prompt')
  const {canonicalHeader,headerEquals} = hostPackage(ctx,'session-store')
  const {ToolCallRecovery} = hostPackage(ctx,'session')
  const {createUserMessage,createAssistantMessage,createToolResultMessage,createDeveloperMessage,
    createSystemMessage,markAgentLoopRequest} = hostPackage(ctx,'llm')
  const events = agentEvents(scope,agent)
  const extra = []
  let capture, recovery, route, pendingUsage, latestContextSections, latestContextMessage
  function account(usage) {
    if (!usage) return
    if (!pendingUsage) { pendingUsage = {...usage}; return }
    for (const [key,value] of Object.entries(usage)) {
      if (key.endsWith('Tokens') && Number.isFinite(value)) pendingUsage[key] = (pendingUsage[key] || 0)+value
    }
  }
  function takeUsage() {
    const total = pendingUsage
    pendingUsage = undefined
    return total
  }
  // Request context belongs to this loop. DSH projects every persisted
  // user/message onto the chat surface, including plugin notifications.
  const notices = []
  let contextAnchor
  function snapshot(assembly) {
    const sections = renderContextSections(assembly)
    if (isDeepStrictEqual(sections,latestContextSections ?? [])) return
    const text = sections.map(s=>s.text).join('\n\n').replace(/<\/system-reminder\s*>/gi,'<\\/system-reminder>')
    return createUserMessage({source:{kind:'runtime-context',form:'snapshot',sections},
      content:[{type:'text',text:'<system-reminder>\nCurrent session context. This supersedes earlier snapshots.\n'+text+'\n</system-reminder>'}]})
  }

  function header(config,prepared,tools,startsSeries) {
    const previous = session.requestHeader()
    const first = !admitted.has(session)
    const generation = session.surface?.contentGeneration
    if (!first && generation!==admitted.get(session)) startsSeries = true
    const header = canonicalHeader({config,adapterDefaults:prepared?.adapterDefaults,tools})
    const changed = !previous || !headerEquals(previous,header)
    if (first || changed || startsSeries) {
      const reason = !previous ? 'initial' : first ? 'resume' : changed ? 'change' : 'series'
      const {seq} = session.append('request/header',{header,reason,...(startsSeries && {startsSeries:true})})
      if (previous && changed) {
        const before = new Set(previous.tools?.map(t=>t.name))
        const after = new Set(tools.map(t=>t.name))
        const added = [...after].filter(name=>!before.has(name))
        const removed = [...before].filter(name=>!after.has(name))
        if (added.length || removed.length) session.append('developer/message',{...position(loop),
          message:createDeveloperMessage({source:{kind:'tool-registry'},content:[
            ...added.map(toolName=>({type:'tool-addition',toolName})),
            ...removed.map(toolName=>({type:'tool-removal',toolName})),
          ]}),...(added.length && {headerSeq:seq})},append)
      }
    }
    admitted.set(session,generation)
    const {provider,model} = config
    const contextWindow = prepared?.context?.contextWindow
    const systemPromptUpdate = prepared?.systemPromptUpdate
    const context = {provider,model,...(contextWindow!==undefined && {contextWindow}),
      ...(systemPromptUpdate!==undefined && {systemPromptUpdate})}
    if (!isDeepStrictEqual(context,session.requestContext())) session.append('request/context',context)
  }

  async function prepare({signal,selection,incoming,local,host,refreshHost,draftBefore,canRetry,onRetry}) {
    signal.throwIfAborted()
    loop.closeStep()
    const pos = {turn:loop.turn,step:loop.nextStep}
    const modelSelection = {provider:selection.provider,model:selection.model,
      ...(selection.reasoningEffort && {reasoningEffort:selection.reasoningEffort})}
    route = modelSelection
    capture = ToolStep.capture(registry,agent)
    const context = {...assembleContextFor(agent,signal),modelSelection}
    let assembly = await prompt.assemble({...context,toolStep:capture})
    signal.throwIfAborted()
    // A pre-step hook may be interrupted while it compresses history.
    // Consume the attached tool context only after the request is admitted.
    const extraCount = extra.length
    const messages = [...incoming,...extra]
    const proposal = snapshot(assembly)
    const decision = await events.waterfall('agent/pre-step',{...pos,messages,signal,modelSelection},
      async()=>({kind:'enter',messages:proposal ? [...messages,proposal] : messages}))
    signal.throwIfAborted()
    if (decision?.kind==='reject') return null
    if (decision?.kind!=='enter' || !Array.isArray(decision.messages)) throw Error('Invalid pre-step decision')
    const proposedContext = decision.messages.findLast(message => message?.source?.kind === 'runtime-context' && message.source.form === 'snapshot')
    // The Harness can restore scoped tools in pre-step on resume. Refresh
    // the execution snapshot and model declarations together, without
    // replaying hooks or widening a read-only request.
    if (refreshHost) {
      const current = refreshHost()
      if (!isDeepStrictEqual(current,host)) {
        host = current
        capture = ToolStep.capture(registry,agent)
        assembly = await prompt.assemble({...context,toolStep:capture})
        signal.throwIfAborted()
        signal.throwIfAborted()
      }
    }
    loop.openStep()
    const config = await events.waterfall('agent/request',{...pos,signal},
      async()=>({...modelSelection,...(selection.maxTokens && {maxTokens:selection.maxTokens})}))
    signal.throwIfAborted()
    if (config.provider!==route.provider || config.model!==route.model || config.reasoningEffort!==route.reasoningEffort)
      throw Error('DSH changed the selected route during request preparation')
    const prepared = await llm.prepareCall(config,signal)
    signal.throwIfAborted()
    extra.splice(0,extraCount)
    if (proposedContext) {
      latestContextSections = proposedContext.source.sections
      latestContextMessage = proposedContext
    }
    const refreshed = snapshot(prompt.refreshContext(assembly,context))
    const updates = assembly.systemUpdates(false)
    const persist = updates.length>0 && canPersistSystem(session)
    const requestSystems = []
    for (const {message,intent} of updates) {
      if (persist) session.append('system/message',{...pos,message},intent)
      else requestSystems.push(message)
    }
    for (const m of decision.messages) {
      if (m.source?.kind === 'runtime-context' && m.source.form === 'snapshot') continue
      if (appendUserSurfaceMessage(session, m) === null) notices.push(m)
    }
    if (refreshed) {
      latestContextSections = refreshed.source?.sections
      latestContextMessage = refreshed
    }
    const allowed = new Set(host.map(t=>t.name))
    const tools = [...local,...assembly.tools.filter(t=>allowed.has(t.name))]
    header(prepared.config,prepared,tools,decision.startsRequestSeries===true)
    const history = pairResults(session.deriveMessages().filter(m => !isStoredSkillNotice(m) && !['runtime-context','dsh-bots-realtime','tool-jobs'].includes(m.source?.kind)))
    const toolHistory = session.toolHistory()
    // Realtime-only guidance and interrupted drafts last for this request.
    // Durable model history (including plugin compaction) comes from DSH.
    let dispatched = false
    const stream = async function*({messages,tools,signal}) {
      signal.throwIfAborted()
      const firstAttempt = !dispatched
      // Prepared DSH calls are single-use, including format/length retries.
      const call = dispatched ? await llm.prepareCall(config,signal) : prepared
      signal.throwIfAborted()
      if (dispatched) header(call.config,call,tools,false)
      dispatched = true
      const [instruction,...transient] = messages
      const input = [...requestSystems,...history]
      if (latestContextMessage) {
        contextAnchor ??= input.findLast(m => m.role === 'user')?.id
        const index = input.findIndex(m => m.role === 'user' && m.id === contextAnchor)
        input.splice(index < 0 ? input.length : index + 1, 0, latestContextMessage)
      }
      input.push(...notices)
      if (instruction?.role==='system') {
        const system = createSystemMessage(instruction.content[0].text)
        let index = 0
        while (input[index]?.role==='system') index++
        input.splice(index,0,system)
      } else if (instruction) transient.unshift(instruction)
      for (const m of transient) {
        if (m.role==='assistant') {
          // Interrupted drafts must not be mistaken for a provider prefill.
          const firstFeedback = draftBefore ? input.findIndex(item=>item.role==='user' && item.id===draftBefore) : -1
          const before = firstFeedback>=0 ? firstFeedback : input.findLastIndex(item=>item.role==='user' && item.source?.kind==='user')
          input.splice(before<0 ? Math.max(0,input.length-1) : before,0,createAssistantMessage(m))
        } else input.push(createUserMessage({content:m.content,source:{kind:'dsh-bots-realtime',form:'notice'}}))
      }
      const request = markAgentLoopRequest(Object.freeze({...call.config,
        messages:Object.freeze(input),toolHistory,tools,sessionId:session.id,signal}))
      let usage
      let received = false, retryCode
      try {
        for await (const chunk of call.stream(request)) {
          signal.throwIfAborted()
          // Only retry a transport failure before the first model block. The
          // provider owns eligibility and delay. Never resume a partial call.
          if (firstAttempt && !received && chunk.type==='finish' && chunk.reason?.kind==='error' && canRetry?.()) {
            const failure = chunk.reason.failure
            const policy = call.retryPolicy ?? llm.providerRetryPolicy?.(config.provider)
            const allowed = policy?.mode==='normal' && policy.maxRetries>0 &&
              policy.retryableCodes.includes(failure?.code) &&
              ['TIMEOUT','TRANSPORT','SERVER','STREAM_CLOSED','HTTP_502','HTTP_503','HTTP_504'].includes(failure?.code)
            const ms = Math.max(policy?.initialDelayMs ?? 0,failure?.providerRetryAfterMs ?? 0)
            if (allowed && ms<=Math.min(policy.maxDelayMs,2000)) {
              retryCode = {code:failure.code,ms}
              break
            }
          }
          if (chunk.type!=='start' && chunk.type!=='usage') received = true
          if (chunk.type==='usage') usage = chunk.usage
          yield chunk
        }
      } finally { account(usage) }
      if (retryCode && canRetry()) {
        await delay(retryCode.ms,undefined,{signal})
        if (!canRetry()) return
        onRetry?.(retryCode.code)
        yield* stream({messages,tools,signal})
      }
    }
    return {tools,stream,effort:prepared.config.reasoningEffort}
  }

  // Host execution may outlive cancellation. Keep publication here, on the
  // live job, instead of letting late registry writes escape into a new turn.
  function observe(type,data,intent) {
    const event = session.append(type,{...position(loop),...data},intent)
    recovery.observe(event)
    return event
  }
  function beginBatch(calls,usage) {
    recovery = new ToolCallRecovery()
    const content = calls.map(c=>({type:'tool-call',id:c.id || (c.id=randomUUID()),name:c.name,
      arguments:JSON.stringify(c.args ?? {})}))
    const message = createAssistantMessage({content,source:{provider:route.provider,model:route.model}})
    observe('assistant/message',{message,stream:[],...(usage && {usage})},append)
  }
  function startCall(call) {
    return observe('tool/call',{callId:call.id,name:call.name,arguments:JSON.stringify(call.args ?? {})}).seq
  }
  function settle(call,seq,text,image,failed) {
    const message = createToolResultMessage({callId:call.id,isError:failed,
      content:[{type:'text',text},...(image ? [image] : [])]})
    observe('tool/result',{message,...(failed && {error:{name:'ToolError',reason:text.slice(0,1000)}})},
      {...append,sourceEventSeqs:[seq]})
  }
  function recover() {
    for (const e of recovery?.results() || []) {
      observe(e.type,e.data,{...append,...(e.sourceEventSeqs && {sourceEventSeqs:e.sourceEventSeqs})})
    }
    recovery = undefined
  }
  return {prepare,beginBatch,startCall,settle,recover,takeUsage,
    execution:signal=>({toolStep:capture,onContext:messages=>{
      if (!signal.aborted) extra.push(...messages)
    }}),
    stopping:signal=>events.serial('agent/turn-stopping',{turn:loop.turn,signal})}
}
