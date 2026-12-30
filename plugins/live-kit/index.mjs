// Shared lifecycle for opt-in, agent-scoped DSH plugins. No intent routing.
export const inject = ['agents','tools']
export const string = { type:'string' }
export const choice = values => ({type:'string',enum:values})
export const schema = (properties,required=Object.keys(properties)) =>
  ({type:'object',properties,required,additionalProperties:false})

// Bind before accepting prompts. Multiple restrictTo calls would intersect.
export async function bindGroup(agent, sessionId, entries, observe) {
  if (!sessionId || agent.session?.id!==sessionId || !entries.length) throw Error('Invalid group binding')
  const stops=[], names=new Set()
  let release
  function close() {
    try { for(const stop of stops.splice(0).reverse()) stop() }
    finally { release?.(); release=undefined }
  }
  try {
    for(const [mod, config] of entries) {
      if(config.sessionId && config.sessionId!==sessionId) throw Error('Session mismatch')
      const stop=await mod.bind(agent,{...config,sessionId,dedicated:false,officeOnly:false},observe)
      stops.push(stop)
      for(const name of stop.toolNames) names.add(name)
    }
    release=agent.hostTools.restrictTo([...names],{dedicated:true})
    return close
  } catch(err) { close(); throw err }
}

export function plugin(create) {
  async function bind(agent, config, observe) {
    if (!config.sessionId || agent.session?.id !== config.sessionId) throw Error('Session mismatch')
    const registry = agent.ctx.get('tools')
    const instance = await create(config, agent)
    let busy=false, closed=false
    const remove=[]
    function dispose() {
      if (closed) return
      closed=true
      try { for (const off of remove.reverse()) off?.() }
      finally { instance.close?.() }
    }
    try {
      const tools=instance.tools
      dispose.toolNames=[...tools.map(t=>t.name),...(instance.extra||[])]
      if(config.dedicated) remove.push(agent.hostTools.restrictTo(dispose.toolNames,{dedicated:true}))
      for (const tool of tools) {
        remove.push(registry.register({
          name:tool.name, description:tool.description, parameters:tool.parameters,
          output:{schema:string,render:(_,value)=>[{type:'text',text:value}]},
          isConcurrencySafe:()=>false,
          async execute(args,exec) {
            if (closed || exec.agent?.session?.id!==config.sessionId) throw Error('Inactive binding')
            exec.signal?.throwIfAborted()
            if (busy) throw Error('Previous operation still running')
            const startedAt=Date.now()
            busy=true
            try {
              const result=await tool.run(args,exec)
              exec.signal?.throwIfAborted()
              const receipt={...result}
              if (receipt.status==='verified') receipt.verifiedAt=Date.now()
              observe?.({startedAt,tool:tool.name,...receipt})
              return JSON.stringify(receipt)
            } finally { busy=false }
          },
        }))
      }
      return dispose
    } catch (err) { await dispose(); throw err }
  }
  async function apply(ctx,config={}) {
    if(!config.sessionId) return
    let active,off,disposed=false
    async function attach(event) {
      const agent=event?.agent||event
      if (disposed || active || agent?.session?.id!==config.sessionId) return
      active=agent
      try {
        const stop=await bind(agent,config)
        if (disposed || active!==agent) await stop()
        else off=stop
      } catch (err) {
        if (active===agent) active=null
        console.warn('Tool binding failed',err.message)
      }
    }
    function detach(){active=null;const stop=off;off=null;return stop?.()}
    ctx.on('agent/created',attach)
    ctx.on('agent/disposed',e=>{if ((e?.agent||e)===active) return detach()})
    ctx.on('dispose',()=>{disposed=true;return detach()})
    for(const agent of await ctx.get('agents').list()) await attach(agent)
  }
  return {bind,apply}
}
