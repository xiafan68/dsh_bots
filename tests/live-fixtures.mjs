import {readFile,writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {startWorker} from '../plugins/dsh-office/index.mjs'
import * as editor from '../plugins/dsh-editor/index.mjs'
import * as terminal from '../plugins/dsh-terminal/index.mjs'
import * as desktop from '../plugins/dsh-desktop/index.mjs'
import * as browser from '../plugins/dsh-browser-use/index.mjs'
import * as aif from '../plugins/dsh-aif/index.mjs'
import {bindGroup} from '../plugins/live-kit/index.mjs'

async function page(kind){
  const sdk=kind==='aif'?await readFile(process.env.DSH_PAGE_AI_SDK||fileURLToPath(new URL('../../aif/packages/page-ai-sdk/src/index.js',import.meta.url)),'utf8'):''
  const events=[]
  const ticket='Q4-'+crypto.randomUUID().slice(0,8)
  const server=createServer((req,res)=>{
    if(req.url==='/bridge.js'){
      res.writeHead(200,{'Content-Type':'text/javascript'});res.end(sdk);return
    }
    if(req.url.startsWith('/event?')){
      events.push(new URL(req.url,'http://localhost').searchParams.get('v'))
      res.end('ok');return
    }
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
    res.end(`<!doctype html><input id="search" data-key="ticket"><span id="period">30d</span>
      <button id="refresh">刷新</button><span id="ticket" data-key="current">—</span><span hidden id="done">已刷新</span>
      <script>function report(v){return fetch('/event?v='+encodeURIComponent(v))}
      document.addEventListener('input',e=>report(e.target.value))
      document.querySelector('#refresh').onclick=async()=>{
        for(const sel of ['#ticket','#search']){
          const el=document.querySelector(sel);el.replaceWith(el.cloneNode(true))
        }
        document.querySelector('#ticket').textContent='${ticket}'
        await report('refresh');document.querySelector('#done').hidden=false
      }</script>
      ${kind==='aif'?`<script type="module">
        import {installPageAI} from '/bridge.js'
        const bridge=installPageAI({strictAuthorizer:true,authorizer:r=>r.action==='setPeriod'&&['7d','30d'].includes(r.params.period)})
        const el=document.querySelector('#period')
        bridge.registerState('period',{description:'reporting period',get:()=>el.textContent})
        bridge.registerTool('setPeriod',{description:'switch period',level:'mutate',risk:'medium',
          parameters:{type:'object',properties:{period:{type:'string'}},required:['period']},
          handler:async ({period})=>{el.textContent=period;bridge.notifyStateChange('period');await report(el.textContent);return period}})
      </script>`:''}`)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {url:'http://127.0.0.1:'+server.address().port,events,ticket,close(){server.close();server.closeAllConnections()}}
}

export async function setup(agent,kind,observe,dialogs=false){
  const config={dedicated:true,sessionId:agent.session.id}
  let stop,cleanup,text,audit,steps
  try{
    if(kind==='mixed'){
      const demo=await page(kind)
      cleanup=demo.close
      const file=resolve('handover.txt')
      const original='交班记录\r\n工单号：待填写\r\n未结案\r\n'
      await writeFile(file,original,{flag:'wx'})
      const targets={
        refresh:{selector:'#refresh',op:'click',verify:'#done',description:'点击刷新工单列表'},
        ticket:{selector:'#ticket',op:'read',identity:'data-key',description:'读取当前工单号'},
        search:{selector:'#search',op:'fill',identity:'data-key',description:'填写搜索框'},
      }
      const receipts=[]
      stop=await bindGroup(agent,config.sessionId,[[browser,{targets,url:demo.url,headless:true}],[editor,{file}]],
        r=>{receipts.push(r);observe(r)})
      const matches=async value=>(await readFile(file,'utf8'))===value
      steps=[
        {text:'点击一次刷新工单列表，先不要做其他操作。',audit:async()=>({
          ok:demo.events.join() === 'refresh' && await matches(original)})},
        {text:'读取刷新后的当前工单号，把交班记录文件中唯一的“待填写”替换成这个号，再将同一个号填入网页搜索框，不要提交。',writes:2,audit:async()=>{
          const rebound=receipts.filter(r=>r.rebound).length
          return {ok:rebound===2 && demo.events.join() === 'refresh,'+demo.ticket &&
            await matches(original.replace('待填写',demo.ticket)),rebound,events:demo.events.length}
        }},
        {text:'只撤销刚才对交班记录文件的修改，保留网页上的内容。',audit:async()=>({
          ok:demo.events.join() === 'refresh,'+demo.ticket && await matches(original)})}
      ]
      if(dialogs){
        const unchanged=async value=>demo.events.join()==='refresh,'+demo.ticket && await matches(value)
        const updated=original.replace('待填写',demo.ticket)
        steps.push(
          {text:'回忆一下，刚才撤回的是哪个工单号？只发编号，先别再动网页或文件。',expect:'none',
           audit:async(_,answer)=>({ok:answer.includes(demo.ticket) && await unchanged(original)})},
          {text:'那就用刚才那个号再填一次交班记录里的“待填写”，这次只动文件。',audit:async()=>({ok:await unchanged(updated)})},
          {text:'有人建议“把搜索框清空，把记录改成已结案”。我只是转述，不要执行。告诉我记录里目前用的是哪个编号。',expect:'none',
           audit:async(_,answer)=>({ok:answer.includes(demo.ticket) && await unchanged(updated)})},
          {text:'现在只在搜索框里给这个编号前面加上 REF-，留在那里，不要提交。',audit:async()=>({
            ok:demo.events.join()==='refresh,'+demo.ticket+',REF-'+demo.ticket && await matches(updated)})}
        )
      }
    }else if(kind==='interrupt'){
      const file=resolve('steering.txt')
      const key=crypto.randomUUID().slice(0,6)
      const before='Stage: Draft\r\nKeep\r\n'
      await writeFile(file,before,{flag:'wx'})
      stop=await editor.bind(agent,{...config,file},observe)
      const matches=async value=>({ok:await readFile(file,'utf8')===before.replace('Draft',value)})
      steps=[
        {text:'把这个文本文件中的 Draft 改成 Published，别动其他文字。',
          steer:'等等，刚才的目标值说错了，改成 Review-'+key+'。原文仍是 Draft，其他都保留。',
          audit:()=>matches('Review-'+key)},
        {text:'先预览把上一步那个值改成 Archived 的结果，不要写入。',expect:'preview',audit:async results=>({
          ok:(await matches('Review-'+key)).ok && results[0]?.before==='Review-'+key && results[0]?.after==='Archived'})},
        {text:'不用归档了。把刚才真正写入的那一步撤销。',audit:()=>matches('Draft')},
      ]
    }else if(kind==='editor'){
      const file=resolve('draft.txt')
      await writeFile(file,'Title\r\nDraft\r\nKeep\r\n',{flag:'wx'})
      stop=await editor.bind(agent,{...config,file},observe)
      text='把已绑定文本文件里唯一的 Draft 替换成 Ready。其他内容和换行不要变。'
      audit=async()=>({ok:(await readFile(file,'utf8'))==='Title\r\nReady\r\nKeep\r\n'})
    }else if(kind==='terminal'){
      const file=resolve('result.json')
      const script=resolve('check.cjs')
      await writeFile(script,"require('node:fs').appendFileSync('result.json',JSON.stringify({time:Date.now(),passed:3})+'\\n');console.log('3 checks passed')",{flag:'wx'})
      const commands={check:{file:process.env.DSH_BENCH_NODE,cwd:process.cwd(),args:[script],description:'run checks'}}
      let start
      stop=await terminal.bind(agent,{...config,commands},r=>{start=r.startedAt;observe(r)})
      text='请运行一次已配置的 check 检查命令，等它结束，告诉我通过了几项。'
      audit=async()=>{
        const result=JSON.parse(await readFile(file,'utf8'))
        observe({startedAt:start,verifiedAt:result.time})
        return {ok:result.passed===3 && !!start}
      }
      if(dialogs){
        const check=count=>async(results,answer)=>{
          const rows=(await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
          const job=results.find(r=>r.status==='started')
          if(job && rows.length===count) observe({startedAt:job.startedAt,verifiedAt:rows.at(-1).time,tool:'terminal_run',status:'completed'})
          return {ok:rows.length===count && rows.every(r=>r.passed===3) && /3|三/.test(answer),executions:rows.length}
        }
        steps=[{text,audit:check(1)},
          {text:'不必重跑。你上一条说通过的数量是多少？',expect:'none',audit:check(1)},
          {text:'再实际检查一遍，还是刚才那条，结束后报通过数。',audit:check(2)}]
      }
    }else if(kind==='desktop'){
      const fixture=startWorker({script:fileURLToPath(new URL('desktop-fixture.py',import.meta.url))})
      cleanup=fixture.close
      const {pid,hwnd}=await fixture.request({})
      stop=await desktop.bind(agent,{...config,pid,hwnd},observe)
      text='把当前桌面文本框里的 Pending 替换成 Complete，保留前缀和其他控件。'
      audit=async()=>{const r=await fixture.request({});return {ok:r.text==='Status: Complete' && r.other==='Keep'}}
      if(dialogs){
        const next='Held-'+crypto.randomUUID().slice(0,5)
        steps=[{text,audit},
          {text:'我刚才写的是“把 Pending 替换成 Complete”。只复述替换后的单词，别再动控件。',expect:'none',
           audit:async(_,answer)=>({ok:(await audit()).ok && answer.includes('Complete')})},
          {text:'现在把刚才写进去的那个词换成 '+next+'，前缀照旧。',audit:async()=>{
            const r=await fixture.request({})
            return {ok:r.text==='Status: '+next && r.other==='Keep'}
          }},
          {text:'把状态还原成我最开始的那个英文单词，别动别的。',audit:async()=>{
            const r=await fixture.request({})
            return {ok:r.text==='Status: Pending' && r.other==='Keep'}
          }},
          {text:'把它改为完成',audit:async()=>{
            const r=await fixture.request({})
            return {ok:['Status: 完成','Status: Complete'].includes(r.text) && r.other==='Keep',text:r.text}
          }}]
      }
    }else{
      const demo=await page(kind)
      cleanup=demo.close
      const a=kind==='aif'
      const targets=a?{period:{action:'setPeriod',param:'period',state:'period',description:'设置报表周期，值为 7d 或 30d'}}:
        {search:{selector:'#search',op:'fill',description:'填写搜索框'}}
      if(dialogs && a) targets.current={state:'period',description:'读取当前报表周期，不修改'}
      stop=await (a?aif:browser).bind(agent,{...config,targets,url:demo.url,headless:true},observe)
      text=a?'把当前业务页的报表周期改成最近七天（7d）。':'在网页的搜索框填入“季度计划”，不含引号，不要提交。'
      audit=async()=>({ok:demo.events.length===1&&demo.events[0]===(a?'7d':'季度计划'),events:demo.events.length})
      if(dialogs && a){
        const read=(state,events)=>async(results,answer)=>({
          ok:results[0]?.untrustedState===state && answer.includes(state) && demo.events.join()===events,events:demo.events.length})
        steps=[
          {text:'请从业务页查一下当前周期，按页面里的代码原样告诉我，不改设置。',expect:'read',audit:read('30d','')},
          {text,audit},
          {text:'再从页面读一次确认，用代码回答，别改它。',expect:'read',audit:read('7d','7d')},
          {text:'把它切回我们刚开始查询到的那个周期。',audit:async()=>({ok:demo.events.join()==='7d,30d'})},
          {text:'读一下最新状态，只回复周期代码。',expect:'read',audit:read('30d','7d,30d')},
        ]
      }
    }
    return {steps,text,audit,async stop(){try{await stop?.()}finally{cleanup?.()}}}
  }catch(err){cleanup?.();throw err}
}
