import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {bind} from '../plugins/dsh-editor/index.mjs'
import {bind as terminal} from '../plugins/dsh-terminal/index.mjs'
import {bindGroup,plugin} from '../plugins/live-kit/index.mjs'
import {adaptiveActor} from '../src/realtime/adaptive-loop.mjs'

test('dedicated prompts omit unrelated tool dispatch while retaining authorization and user preferences',()=>{
  const prompt=dedicated=>adaptiveActor({runtime:{}},{prompt:'operator preference'},dedicated).runtime.fastPrompt
  assert.match(prompt(false),/fast_task_submit/)
  assert.doesNotMatch(prompt(true),/fast_task_submit|aif_authorization/)
  assert.match(prompt(true),/网页连接不代表授权/)
  assert.match(prompt(true),/operator preference/)
})

test('group binds one dedicated union, releases all members and unwinds partial startup',async()=>{
  const active=new Set(),limits=[]
  const registry={register(def){active.add(def.name);return ()=>active.delete(def.name)}}
  const agent={session:{id:'A'},ctx:{get:()=>registry},hostTools:{restrictTo(names,opts){
    limits.push({names,opts});return ()=>limits.pop()
  }}}
  const one=plugin(async()=>({tools:[{name:'one'}],extra:['job_output']}))
  const two=plugin(async()=>({tools:[{name:'two'}]}))
  const stop=await bindGroup(agent,'A',[[one,{dedicated:true}],[two,{}]])
  assert.deepEqual(limits,[{names:['one','job_output','two'],opts:{dedicated:true}}])
  assert.equal(active.size,2)
  stop();stop()
  assert.equal(active.size+limits.length,0)
  await assert.rejects(bindGroup(agent,'A',[[one,{}],[two,{sessionId:'B'}]]),/Session mismatch/)
  assert.equal(active.size+limits.length,0)
})

async function fixture(t, text='\uFEFFone\r\ntwo\r\n') {
  const dir=await mkdtemp(join(tmpdir(),'dsh-live-'))
  const file=join(dir,'a.txt')
  t.after(()=>rm(dir,{recursive:true,force:true}))
  await writeFile(file,text)
  const registry={register:def=>{registry.tool=def;return ()=>{registry.tool=null}}}
  const agent={session:{id:'A'},ctx:{get:()=>registry}}
  const stop=await bind(agent,{sessionId:'A',file})
  t.after(stop)
  const run=(a,exec={})=>registry.tool.execute(a,{agent,...exec}).then(JSON.parse)
  return {file,run,stop,registry,agent}
}

test('editor preserves BOM and CRLF, previews without writing and undoes exactly one edit',async t=>{
  const {file,run}=await fixture(t)
  const args={action:'replace',before:'one\ntwo',after:'uno\ndos'}
  const before=await readFile(file)
  assert.equal((await run({...args,action:'preview'})).status,'preview')
  assert.deepEqual(await readFile(file),before)
  assert.equal((await run(args)).status,'verified')
  assert.equal(await readFile(file,'utf8'),'\uFEFFuno\r\ndos\r\n')
  await run({action:'undo'})
  assert.deepEqual(await readFile(file),before)
  await assert.rejects(run({action:'undo'}),/Nothing/)
})
test('editor rejects cross-session, duplicate match, stale file and canceled calls',async t=>{
  const {file,run}=await fixture(t,'hello hello')
  const a={action:'replace',before:'hello',after:'hi'}
  await assert.rejects(run(a),/exactly one/)
  await assert.rejects(run(a,{agent:{session:{id:'B'}}}),/Inactive/)
  await assert.rejects(run(a,{signal:AbortSignal.abort()}),/abort/i)
  await writeFile(file,'hello')
  await assert.rejects(run(a),/STALE/)
  assert.equal(await readFile(file,'utf8'),'hello')
})
test('editor never overwrites an external change on undo',async t=>{
  const {file,run}=await fixture(t,'abc')
  await run({action:'replace',before:'abc',after:'x'})
  await writeFile(file,'human edit')
  await assert.rejects(run({action:'undo'}),/STALE/)
  assert.equal(await readFile(file,'utf8'),'human edit')
})
test('terminal only starts a configured program, deduplicates pending jobs and keeps owner',async t=>{
  const {agent,registry,stop}=await fixture(t)
  stop()
  const jobs=[]
  registry.start=job=>{jobs.push(job);return 'J1'}
  t.after(await terminal(agent,{sessionId:'A',commands:{test:{file:process.execPath,cwd:process.cwd(),args:['--version']}}}))
  const exec={agent,callId:'123',signal:new AbortController().signal}
  await assert.rejects(registry.tool.execute({task:'other'},exec),/Unknown/)
  await registry.tool.execute({task:'test'},exec)
  assert.equal(JSON.parse(await registry.tool.execute({task:'test'},exec)).jobId,'J1')
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].owner,'A')
  const output=[]
  const job=jobs[0].run({append:s=>output.push(s)})
  assert.equal((await job.done).status,'completed')
  assert.equal(output.join('').trim(),process.version)
})

import {bindItems} from '../plugins/dsh-aif/index.mjs'

test('authorized page items require current unique targets, fresh coordinates and verified overlays',async t=>{
  let tool,projections=0,visible=true,rendered=true,x=.1
  const registry={register:def=>{tool=def;return ()=>{tool=null}}}
  const agent={session:{id:'I'},ctx:{get:()=>registry}}
  const rows=[{id:'r7',name:'first'},{id:'r3',name:'second'}]
  const adapter={
    list:async()=>rows,
    locate:async ids=>ids.map(id=>({id,visible,rect:{x,y:.2,w:.2,h:.1}})),
    guide:async steps=>{
      projections++
      if(steps.length){
        assert.equal(steps[0].rect.x,x)
        assert.equal(steps[0].shape,'ellipse')
      }
      return {shown:!!steps.length,annotations:steps,cleared:!steps.length}
    },
    verify:async()=>rendered,
    scroll:async()=>{x+=.1;return true},
  }
  t.after(await bindItems(agent,{sessionId:'I',adapter,description:'list'}))
  const run=(action,ids,pixels)=>tool.execute({action,ids,pixels},{agent}).then(JSON.parse)
  await assert.rejects(run('mark',['r7']),/STALE_ITEM/)
  await run('read')
  await assert.rejects(run('mark',['r7','r7']),/duplicate/)
  await assert.rejects(run('mark',['unknown']),/STALE_ITEM/)
  rows[0].name='changed'
  await assert.rejects(run('mark',['r7']),/STALE_ITEM/)
  rows.push(rows[0])
  await assert.rejects(run('read'),/ambiguous/)
  rows.pop()
  await run('read')
  visible=false
  await assert.rejects(run('mark',['r3']),/viewport/)
  visible=true
  assert.equal(projections,0)
  assert.deepEqual((await run('mark',['r3'])).marked,['r3'])
  assert.deepEqual((await run('scroll',[],60)).marked,['r3'])
  assert.equal(projections,2)
  rendered=false
  assert.deepEqual((await run('read')).marked,[])
  assert.equal((await run('mark',['r7'])).status,'unknown')
  rendered=true
  assert.deepEqual((await run('clear')).marked,[])
  await assert.rejects(run('scroll',[],0),/distance/)
  await assert.rejects(run('open',['r3']),/Invalid/)
})
