// Real DSH Web profile plug-in. Test cases use synthetic documents and isolated windows.
import {appendFileSync,mkdtempSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {apply as bots} from '../src/index.mjs'
import {bindOffice,startWorker} from '../plugins/dsh-office/index.mjs'
export {inject} from './office-dsh-e2e.mjs'

const requests = {
  Word:'把选中五段排版成简报。第一段居中加粗 22 磅，第 2、4 段为 16 磅加粗小标题，以上标题均用 #184766。正文黑色 11 磅，段后 8 磅。直接应用，保留内容。',
  Excel:'将选区套用专业报表样式，首行表头居中白字加粗，底色 #184766。数据行用 #EAF3F8 和白色交替。直接应用，保留原值和数字格式。',
  PowerPoint:'把选中的三个文本框按上下顺序左对齐竖排，左边距 72 磅，首项顶部 60 磅，两项之间净空 18 磅。直接应用，保留文字和尺寸。'
}
const adjustments={
  Word:['只预检段后距改成 14 磅的方案，不要实际修改。','段距不用动了。现在只把大标题放大到 26 磅，其余照旧。','把大标题调回第一版的字号，其他保留。'],
  Excel:['预检一下把隔行底色换成 #EAF9DD 的方案，不要应用。','还是沿用原来的隔行色。现在只把表头底色换成 #203038。','表头底色恢复到第一版，其他不动。'],
  PowerPoint:['先用工具预检一下左边距换成 90 磅，不要挪动任何框。','左边距还是原来的。现在把三个框之间的净间距拉到 30 磅，别的别改。','把这项间距调回第一版，起点和左边距都保持原样。'],
}
async function layout(agent, kind, observe, continuous) {
  const client = startWorker({script:fileURLToPath(new URL('layout-fixture.py',import.meta.url)),timeout:180000,userSite:true})
  const stop = await bindOffice(agent,{sessionId:agent.session.id,kind,document:'fixture',layout:true,dedicated:true,continuous},client,observe)
  if(continuous){
    const [preview,change,restore]=adjustments[kind]
    const inspect=changed=>client.request({op:'inspect',changed})
    const field={Word:'spaceAfter',Excel:'stripe',PowerPoint:'left'}[kind]
    const value={Word:14,Excel:'#EAF9DD',PowerPoint:90}[kind]
    return {stop,steps:[
      {text:requests[kind],audit:()=>inspect(false)},
      {text:preview,expect:'preview',audit:async results=>{
        const state=await inspect(false)
        const option=results.at(-1)?.options?.[field]
        return {...state,ok:state.ok && String(option).toUpperCase()===String(value)}
      }},
      {text:change,audit:()=>inspect(true)},
      {text:restore,audit:()=>client.request({op:'audit'})}
    ]}
  }
  return {stop,text:requests[kind],audit:()=>client.request({op:'audit'})}
}

export function apply(ctx) {
  const out=process.env.OFFICE_BENCH_LOG
  if(!out) throw Error('Missing dedicated benchmark log')
  const log=data=>appendFileSync(out,JSON.stringify(data)+'\n')
  const b=bots(ctx,{storageDir:mkdtempSync(join(process.cwd(),'live-bench-'))})
  const model=process.env.OFFICE_BENCH_MODEL,provider=process.env.OFFICE_BENCH_PROVIDER
  const effort=process.env.OFFICE_BENCH_EFFORT
  const timer=setTimeout(async()=>{
    const suite=process.env.OFFICE_BENCH_APP
    const plugins=['editor','terminal','desktop','browser','aif']
    const dialogs=['dialog','dialog-layout','dialog-tools','dialog-mixed','interrupt','real'].includes(suite)
    const layouts=Object.keys(requests)
    const field=['capcity','webapp','workspace','winapp']
    const tools=['mixed','aif','desktop','terminal','interrupt']
    const cases=({layout:layouts,plugins,live:[...layouts,...plugins,'mixed'],dialog:[...tools,...layouts],
      field,real:[...field,...layouts,'interrupt'],
      'dialog-layout':layouts,'dialog-tools':tools,'dialog-mixed':['mixed']})[suite]??[suite]
    log({model,provider,effort,cases})
    for(const kind of cases){
      let session,scenario
      try{
        const bot=await b.store.createBot({name:'Benchmark '+kind,runtime:{kind:'realtime',realtimeMode:'native',
          adaptive:{enabled:true,turnMode:'native',provider,model,defaultEffort:effort,interactiveEffort:effort,
            prompt:'已绑定本次操作的目标，请直接使用对应专用工具。已核验的结果无需重复执行。只按回执回答，失败或目标失效时不要绕过限制。'}}})
        session=(await b.service.openBotChat(bot.id)).sessionId
        const agent=b.realtime.getAgent(session)
        const results=[]
        const observe=r=>results.push({returnedAt:Date.now(),...r})
        const boot=Date.now()
        scenario=field.includes(kind)?
          await (await import('./real-fixtures.mjs')).setup(agent,kind,observe):
          Object.hasOwn(requests,kind)?await layout(agent,kind,observe,dialogs):
          await (await import('./live-fixtures.mjs')).setup(agent,kind,observe,dialogs)
        for(const [i,step] of (scenario.steps??[scenario]).entries()){
          results.length=0
          const first=agent.session.snapshotEvents().length
          const start=Date.now()
          const send=(text,mode)=>ctx.get('sessionController').prompt({requestId:crypto.randomUUID(),sessionId:session,mode,
            content:[{type:'text',text}]},AbortSignal.timeout(60000))
          await send(step.text,'queue')
          let steerMs
          if(step.steer){
            while(!agent.session.snapshotEvents().slice(first).some(e=>e.type==='turn/start') && Date.now()-start<3000) await delay(10)
            await delay(100)
            steerMs=Date.now()-start
            await send(step.steer,'steer')
          }
          let events
          do {
            await delay(45)
            events=agent.session.snapshotEvents().slice(first)
          }while(!events.some(e=>e.type==='turn/end') && Date.now()-start<60000)
          const end=Date.now()
          const calls=events.filter(e=>e.type==='tool/call').map(e=>e.data.name)
          const answers=events.filter(e=>e.type==='assistant/message').flatMap(e=>e.data.message.content.filter(c=>c.type==='text').map(c=>c.text))
          const answer=answers.at(-1)||''
          let audit
          try { audit=await step.audit(results,answer,calls) }
          catch(err){audit={ok:false,error:String(err)}}
          const receipt=results.findLast(r=>r.verifiedAt)
          const endReason=events.find(e=>e.type==='turn/end')?.data?.reason?.kind
          const expected=step.expect??'write'
          const effects=results.filter(r=>r.verifiedAt)
          const effectOk=!!(audit.ok && (expected==='write'
            ? effects.length===(step.writes??1) && (!Object.hasOwn(requests,kind) || receipt.visual?.ok)
            : expected==='none'?results.length===0 && !calls.some(c=>agent.hostTools.schemas().some(t=>t.name===c))
            : !effects.length && results.length===1 && results[0].status===expected))
          const users=events.filter(e=>e.type==='user/message').length
          const turns=events.filter(e=>e.type==='turn/start').length
          const ok=!!(effectOk && answer && endReason==='completed' && users===(step.steer?2:1) && turns===1)
          const timeline=results.map(r=>({tool:r.tool||calls[0],status:r.status,atMs:(r.verifiedAt??r.returnedAt)-start,rebound:r.rebound}))
          log({kind,ok,...(scenario.steps&&{step:i+1}),expected,users,turns,steerMs,request:step.text,feedback:step.steer,
            setupMs:i?0:start-boot,timeline,visual:receipt?.visual,written:receipt?.written,ms:receipt?receipt.verifiedAt-start:null,toolMs:receipt?receipt.verifiedAt-receipt.startedAt:null,
            appliedMs:receipt?.appliedAt && receipt.appliedAt-start,turnMs:end-start,endReason,effectOk,
            auditMs:Date.now()-end,calls,audit,answer:answer.slice(0,200),
            ...((!ok||calls.includes('fast_unavailable'))&&{notes:events.filter(e=>e.type==='tool/result').map(e=>e.data.message.content[0].text.slice(0,220))})})
          if(!endReason) break
        }
      }catch(err){log({kind,ok:false,error:String(err),where:err.stack?.slice(0,320)})}
      finally{try{if(session)await b.realtime.releaseSession(session)}finally{await scenario?.stop()}}
    }
    log({done:true})
  },1500)
  ctx.on('dispose',()=>clearTimeout(timer))
}
