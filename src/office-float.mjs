// Entry for the dedicated local DSH companion profile only.
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {apply as bots} from './index.mjs'
import {bindOffice} from '../plugins/dsh-office/index.mjs'
import {bindSelection} from '../plugins/dsh-office/selection.mjs'

export const inject=['sessions','sessionController','agentPresets','tools','agents','llm','workspaceRegistry','systemPrompt','jobs','sessionData','agentLoop','skills']

export function apply(ctx,config) {
  const dir=process.env.DSH_OFFICE_FLOAT_HOME
  if(!dir || !config?.instance || process.env.DSH_OFFICE_FLOAT_INSTANCE!==config.instance)
    throw Error('Use the Office palette launcher')
  const b=bots(ctx,{storageDir:join(dir,'bots')})
  const script=fileURLToPath(new URL(config.test?'../tests/float-e2e.py':'../plugins/dsh-office/float_ui.py',import.meta.url))
  const ui=spawn('py',['-3','-E','-P','-B','-X','utf8','-u',script],{windowsHide:true,stdio:['pipe','pipe','inherit']})
  const controller=ctx.get('sessionController')
  let active,sessionId,selectionKey,agent,unbind,pending,closed=false,disposed=false
  const send=body=>{if(!closed&&!ui.stdin.destroyed)ui.stdin.write(JSON.stringify(body)+'\n')}
  const notify=(message)=>{if(active)send({event:'done',serial:active.serial,...message})}
  const transport={
    close(){},
    async request(request,signal){
      if(request.op==='bind')return {status:'bound'}
      signal?.throwIfAborted()
      const turn=active
      if(!turn||turn.cancelled||pending||turn.used)
        return {status:'blocked',reason:'No active selection or edit already submitted',retry:false}
      turn.used=true
      const id=randomUUID()
      return new Promise((resolve,reject)=>{
        const abort=()=>finish(null,Error('操作已中断，请检查文档'))
        const timer=setTimeout(abort,20000)
        function finish(result,error){
          clearTimeout(timer)
          signal?.removeEventListener('abort',abort)
          if(pending?.id===id)pending=null
          if(error)reject(error)
          else {turn.receipt=result;resolve(result)}
        }
        pending={id,finish,abort}
        signal?.addEventListener('abort',abort,{once:true})
        send({event:'tool',id,serial:turn.serial,request})
      })
    }
  }
  async function release(){
    if(!sessionId)return
    const old=sessionId
    sessionId=selectionKey=agent=null
    unbind?.();unbind=null
    await b.realtime.releaseSession(old)
  }
  async function prepare(m){
    const key=m.kind+'/'+m.layout+'/'+m.context
    if(selectionKey===key)return
    await release()
    const bot=await b.store.createBot({name:'选区助手 · '+m.kind,runtime:{kind:'realtime',realtimeMode:'native',
      adaptive:{enabled:true,turnMode:'native',provider:config.provider,model:config.model,
        defaultEffort:'low',interactiveEffort:'low',
        prompt:'你是桌面选区助手。当前选区已由本地宿主绑定，目标是此刻选中的内容。仅按用户本轮要求操作。每轮最多一次工具调用，把属性合并。工具已完成回读，不重试，不保存文件。遇到受限操作说明原因。未提供原文时，不猜测原文。用中文简短报告结果。'}}})
    sessionId=(await b.service.openBotChat(bot.id)).sessionId
    agent=b.realtime.getAgent(sessionId)
    unbind=m.layout?await bindOffice(agent,{sessionId,kind:m.kind,layout:true,continuous:true,document:'selection',dedicated:true},transport):
      await bindSelection(agent,{sessionId,kind:m.kind,transport,dedicated:true})
    selectionKey=key
  }
  function finish(turn,ok,text){
    if(active!==turn)return
    const r=turn.receipt
    if(turn.cancelled){ok=false;text=r?.status==='verified'?'已停止，之前的修改已完成':'已停止，请检查选区'}
    else if(r?.status==='blocked'){
      ok=false
      text=r.reason?.startsWith('STALE_SELECTION')?'选区已变化，未修改。请重新选择后发送。':
        r.reason==='Shape would be outside slide'?'目标位置超出幻灯片，未移动。':
        r.reason==='Invalid or repeated property: Text'?'无法替换这段文字，请检查选区及内容。':
        '请核对文档。'+(r.reason||'请重新选择目标')
    }
    else if(r?.status==='review'){ok=false;text='已尝试修改，请检查文档，未自动重试'}
    else if(!ok||!text){ok=false;text=r?.status==='verified'?'选区已修改，模型回复未完成':'未收到完整回复，请检查文档'}
    notify({ok,text,receipt:r?.status||null,at:Date.now()})
    active=null
  }
  ctx.on('session/event',(session,e)=>{
    const t=active
    if(!t||session.id!==sessionId||!t.sent)return
    if(e.type==='assistant/message'){
      const text=e.data.message.content.filter(c=>c.type==='text').map(c=>c.text).join('').trim()
      if(text)t.answer=text
    }
    if(e.type==='turn/end')finish(t,e.data.reason?.kind==='completed',t.answer)
  })
  async function prompt(m){
    const steer=!!active
    if(steer && m.serial!==active.serial)return
    const t=active??={serial:m.serial,used:false,answer:'',cancelled:false,queued:[]}
    try{
      if(!steer)await prepare(m)
      if(t!==active||closed)return
      if(t.cancelled)return finish(t,false,'')
      if(steer&&!t.sent){t.queued.push(m);return}
      t.sent=true
      if(steer){t.used=false;t.answer=''}
      await controller.prompt({requestId:randomUUID(),sessionId,mode:steer?'steer':'queue',
        content:[{type:'text',text:m.text}]},AbortSignal.timeout(60000))
      for(const next of t.queued.splice(0))if(active===t)await prompt(next)
    }catch(err){
      console.error('[office-float] prompt failed:',err.name,err.message?.slice(0,160))
      if(t===active)finish(t,false,'')
    }
  }
  async function cancel(){
    if(!active)return
    active.cancelled=true
    if(active.sent&&sessionId)await controller.cancel({sessionId},new AbortController().signal)
  }
  const lines=createInterface({input:ui.stdout})
  lines.on('line',line=>{
    let m
    try{m=JSON.parse(line)}catch{return}
    if(m.event==='result'&&m.id===pending?.id)pending.finish(m.result)
    if(m.event==='prompt')void prompt(m)
    if(m.event==='cancel'||m.event==='close')void cancel().catch(()=>{})
  })
  async function shutdown(code){
    if(closed)return
    closed=true
    pending?.abort()
    await cancel().catch(()=>{})
    await release().catch(()=>{})
    // This process belongs to the shortcut, never to an existing desktop instance.
    if(!disposed && process.argv.includes('officefloat') && process.env.DSH_OFFICE_FLOAT_INSTANCE===config.instance)
      process.exit(code||0)
  }
  ui.stdin.on('error',()=>{})
  ui.on('error',()=>void shutdown(1))
  ui.on('exit',code=>void shutdown(code))
  ctx.on('dispose',()=>{disposed=true;ui.stdin.end();void shutdown()})
  setTimeout(()=>send({event:'ready'}),850)
}
