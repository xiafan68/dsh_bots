import {fileURLToPath,pathToFileURL} from 'node:url'
import {resolve,join} from 'node:path'
import {startWorker} from '../plugins/dsh-office/index.mjs'
import {bindItems} from '../plugins/dsh-aif/index.mjs'
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises'
import {bindGroup} from '../plugins/live-kit/index.mjs'
import * as editor from '../plugins/dsh-editor/index.mjs'
import * as terminal from '../plugins/dsh-terminal/index.mjs'
import * as desktop from '../plugins/dsh-desktop/index.mjs'
import * as browser from '../plugins/dsh-browser-use/index.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))
const script=name=>join(root,'tests',name)

export async function setup(agent,kind,observe){
  if(kind==='capcity')return capcity(agent,observe)
  if(kind==='workspace')return workspace(agent,observe)
  if(kind==='winapp')return winapp(agent,observe)
  if(kind==='webapp')return webapp(agent,observe)
  throw Error('Unknown real scenario')
}

async function capcity(agent,observe){
  const sessionId=agent.session.id
  const dshBrowser=process.env.DSH_BROWSER_ROOT||resolve(root,'../aif/packages/dsh-browser')
  const directory=process.env.DSH_CAPCITY_CASE
  if(!directory)throw Error('Missing temporary Capcity instance')
  const {start}=await import(pathToFileURL(join(dshBrowser,'harness.mjs')))
  // The official extension bridge registers its real tool executors locally;
  // DSH exposes only the scoped item actions to this model.
  const host=start()
  const client=startWorker({script:script('capcity_browser.py'),timeout:65000,userSite:true})
  const inspect=(signal)=>client.request({op:'inspect'},signal)
  let stop
  function dispose(){try{stop?.()}finally{client.close();host.dispose()}}
  const call=async (op,args,signal)=>{
    const result=JSON.parse(await host.call(op,args,sessionId,signal)).untrustedPageData
    if(!result || result.error || result.ok===false) throw Error('AIF '+op+' unavailable: '+(result?.code||result?.error||'unknown'))
    return result
  }
  try{
    const code=await host.call('connect',{mode:'extension'},sessionId)
    const pair=code.match(/\d+-[a-f0-9]+$/)?.[0]
    if(!pair)throw Error('AIF connection unavailable')
    const initial=await client.request({directory,extension:join(dshBrowser,'extension'),pair})
    const marked=state=>state.rows.filter(r=>r.hits>=24).map(r=>r.id)
    const targets=initial.rows.filter(r=>r.attention).map(r=>r.id)
    const winner=initial.rows.find(r=>r.attention&&r.name.includes('南桥能源'))?.id
    if(!winner||targets.length!==3||initial.rows.length!==8)throw Error('Unexpected test dataset')
    const verify=(state,ids)=>state.canvas===!!ids.length && state.rows.every(r=>ids.includes(r.id)?r.hits>=24:r.hits===0) &&
      marked(state).length===ids.length
    const adapter={
      async list(signal){
        const res=await call('call',{name:'getTodayAdvice',params:{}},signal)
        if(!res.ok||res.truncated||res.data.adviceItems.length!==res.data.adviceCount)throw Error('Incomplete advice')
        return res.data.adviceItems.map(item=>({id:item.security_id,name:item.name,needsAction:item.needs_action,
          reason:item.advice_reason,recentEvents:item.recent_hv_count}))
      },
      async locate(ids,signal){
        const state=await inspect(signal)
        return ids.map(id=>{
          const matches=state.rows.filter(r=>r.id===id)
          if(matches.length!==1)throw Error('Target changed')
          return matches[0]
        })
      },
      guide:(steps,signal)=>call('guide',{steps},signal),
      verify:async(ids,signal)=>verify(await inspect(signal),ids),
      async scroll(amount,signal){
        const before=await inspect(signal)
        const after=await client.request({op:'scroll',amount},signal)
        return Math.abs(before.rows[0].rect.y-after.rows[0].rect.y)>.005
      },
      async detail(row,signal){
        const name=row?'openStockDrawer':'closeStockDrawer'
        await call('call',{name,params:row?{securityId:row.id,name:row.name}:{}},signal)
        const state=await call('state',{key:'selection'},signal)
        const snap=await inspect(signal)
        const ok=row?state.value.stockDrawer?.id===row.id && snap.drawer===row.name:
          state.value.stockDrawer===null && !snap.drawer
        return {status:ok?'verified':'unknown',detail:state.value.stockDrawer?.id??null}
      }
    }
    stop=await bindItems(agent,{sessionId,dedicated:true,adapter,description:'Capcity 我的关注。needsAction 是页面标记的待操作项，recentEvents 是近期高价值事件数。可查询、圈选、打开和关闭详情，不能交易'},observe)
    const audit=(name,ids,drawer=null,scroll=false)=>async()=>{
      const state=await client.request({op:'shot',name})
      const offset=Math.round((initial.rows[0].rect.y-state.rows[0].rect.y)*650)
      return {ok:(ids===null||verify(state,ids))&&state.drawer===drawer&&(!scroll||offset>=30),
        marked:marked(state),hits:state.rows.map(r=>r.hits),drawer:state.drawer,offset,shot:name+'.png'}
    }
    return {stop:dispose,steps:[
      {text:'在“我的关注”里，把页面标记为今天需要操作的标的全部圈出来，只按页面状态判断，不要做投资建议。',audit:audit('01-watch',targets)},
      {text:'刚才圈出来的里面，只留下近期高价值事件数量最多的那一只，别的圈去掉。',audit:audit('02-filter',[winner])},
      {text:'刚留下的这只叫什么名字？有几条高价值事件？只按刚才的结果回答，不用再操作。',expect:'none',
        audit:async(_,answer)=>({ok:answer.includes('南桥能源')&&/4|四/.test(answer)&&verify(await inspect(),[winner])})},
      {text:'列表往下滚动 60 像素，保持刚才那个圈跟着标的。',audit:audit('03-scroll',[winner],null,true)},
      {text:'把现在圈着的这只的详情打开。',audit:audit('04-detail',null,'南桥能源')},
      {text:'只关掉详情面板，留在我的关注。',audit:audit('05-close',[winner])},
      {text:'清掉页面上的圈选标注，其他都别动。',audit:audit('06-clear',[])},
    ]}
  }catch(e){dispose();throw e}
}

async function winapp(agent,observe){
  const fixture=startWorker({script:script('native-dialog.py'),userSite:true})
  try{
    const {pid,hwnd}=await fixture.request({})
    const stop=await desktop.bind(agent,{sessionId:agent.session.id,dedicated:true,pid,hwnd},observe)
    const audit=(filename,recall=false)=>async(_,answer)=>{
      const state=await fixture.request({})
      return {...state,ok:state.filename===filename&&(!recall||answer.includes(filename))}
    }
    return {stop:()=>{stop();fixture.close()},steps:[
      {text:'Windows 文件对话框里，文件名现在是“运营周报-草稿-v1.docx”。把草稿改成送审，其他保留，不要点打开。',audit:audit('运营周报-送审-v1.docx')},
      {text:'版本号再往前升一版，别动其余部分。',audit:audit('运营周报-送审-v2.docx')},
      {text:'现在完整文件名是什么？根据刚才的结果回答，不要操作。',expect:'none',audit:audit('运营周报-送审-v2.docx',true)},
      {text:'把文件名恢复成最开始的样子，一次替换完成，不提交。',audit:audit('运营周报-草稿-v1.docx')},
    ]}
  }catch(e){fixture.close();throw e}
}

async function workspace(agent,observe){
  const cwd=resolve('working-copy')
  for(const rel of ['plugins/dsh-office','tests'])await mkdir(join(cwd,rel),{recursive:true})
  for(const rel of ['plugins/dsh-office/worker.py','plugins/dsh-office/layout.py','tests/office_worker_test.py','tests/run-copy.cjs'])
    await copyFile(join(root,rel),join(cwd,rel))
  const file=join(cwd,'plugins/dsh-office/layout.py')
  const original=await readFile(file,'utf8')
  const before='args.get("titleSize", 22)',after='args.get("titleSize", 24)'
  if(original.split(before).length!==2)throw Error('Default title size changed')
  const changed=original.replace(before,after)
  const commands={regression:{file:process.env.DSH_BENCH_NODE,cwd,args:['tests/run-copy.cjs'],description:'在这份工作副本上运行 Office Python 回归测试'}}
  const stop=await bindGroup(agent,agent.session.id,[[editor,{file}],[terminal,{commands}]],observe)
  const audit=(content,count,recall=false)=>async(results,answer)=>{
    const bytes=await readFile(file)
    const rows=await readFile(join(cwd,'executions.jsonl'),'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return ''})
    const runs=rows.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
    const job=results.find(r=>r.status==='started')
    const sha=(await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')
    if(job && runs.length===count && runs.at(-1))observe({startedAt:job.startedAt,verifiedAt:runs.at(-1).time,tool:'terminal_run',status:'completed'})
    const preview=results.find(r=>r.status==='preview')
    const ok=bytes.equals(Buffer.from(content))&&runs.length===count&&
      (!preview||original.replace(preview.before,preview.after)===changed)&&
      (!(job||recall)||(runs.at(-1)?.sha===sha&&runs.at(-1).code===0&&runs.at(-1).count>0&&answer.includes(String(runs.at(-1).count))))
    return {ok,sha,executions:runs.length,tests:runs.at(-1)?.count,exitCode:runs.at(-1)?.code}
  }
  return {stop,steps:[
    {text:'预览 layout.py 里把 args.get("titleSize", 22) 的默认字号调成 24 的改动，不要落盘。',expect:'preview',audit:audit(original,0)},
    {text:'就应用这一个改动，先别跑测试。',audit:audit(changed,0)},
    {text:'在当前这份副本上跑一次 Office 回归测试，等跑完报通过数，用数字。',audit:audit(changed,1)},
    {text:'刚才通过了几项？只说数字，不重跑。',expect:'none',audit:audit(changed,1,true)},
    {text:'撤销刚才那次源码改动，测试稍后再跑。',audit:audit(original,1)},
    {text:'现在在还原后的版本再跑一次同一套测试，结束后报通过数，用数字。',audit:audit(original,2)},
  ]}
}

async function webapp(agent,observe){
  const origin=(await readFile(join(process.env.DSH_CAPCITY_CASE,'origin'),'utf8')).trim()
  const transport=startWorker({script:script('webapp.py'),timeout:40000,userSite:true})
  const targets={
    watch:{selector:'#tcard-watch',identity:'id',op:'read',description:'读取我的关注卡片与待核对标记'},
    query:{selector:'#bq',identity:'id',op:'fill',description:'填写顶部搜索框，清空时 value 传空字符串'},
    collapse:{selector:'#navtoggle',op:'click',when:'[aria-expanded="true"]',verify:'#navtoggle[aria-expanded="false"]',description:'收起已展开的左侧导航'},
    expand:{selector:'#navtoggle',op:'click',when:'[aria-expanded="false"]',verify:'#navtoggle[aria-expanded="true"]',description:'展开已收起的左侧导航'},
  }
  const file=resolve('研究交接.md')
  const original='# 研究交接\r\n\r\n重点复核：待填写\r\n操作范围：只读\r\n'
  await writeFile(file,original,{flag:'wx'})
  const stop=await bindGroup(agent,agent.session.id,[[browser,{transport,
    url:origin+'/#watch',channel:'chromium',headless:true,targets}],[editor,{file}]],observe)
  const audit=(i,query='',expanded='true',company='待填写')=>async(_,answer)=>{
    const state=await transport.request({audit:i})
    const note=await readFile(file,'utf8')
    const inputs=[2,3,4,7,9].includes(i)?[query]:[]
    return {...state,note,ok:JSON.stringify(inputs)===JSON.stringify(state.inputs)&&
      note===original.replace('待填写',company)&&state.samePage&&state.count===3&&state.query===query&&state.expanded===expanded&&
      (i!==1||['清溪精密','南桥能源','星湾材料'].every(x=>answer.includes(x)))}
  }
  return {stop,steps:[
    {text:'读取我的关注卡片，列出标着“待核对”的全部公司名称，不要改页面。',expect:'read',audit:audit(1)},
    {text:'把其中名字含“能源”的那家完整名称放进顶部搜索框就好，不选结果。',audit:audit(2,'南桥能源')},
    {text:'搜索词换成刚才列出的那家精密公司的全名。',audit:audit(3,'清溪精密')},
    {text:'把这个搜索框清空。',audit:audit(4)},
    {text:'收起左边的导航，让内容区宽一点。',audit:audit(5,'','false')},
    {text:'再把刚才收起的导航展开。',audit:audit(6)},
    {text:'把刚才那三家公司里名字含“材料”的那家全名，同时填到搜索框和研究交接.md 里的“待填写”处。别提交。',writes:2,audit:audit(7,'星湾材料','true','星湾材料')},
    {text:'只撤回交接记录里的修改，网页先留着。',audit:audit(8,'星湾材料')},
    {text:'把搜索词先改成北岸设备，文件不动。',steer:'等一下，改成刚才待核对的那家能源公司全名，只改网页。',audit:audit(9,'南桥能源')},
  ]}
}
