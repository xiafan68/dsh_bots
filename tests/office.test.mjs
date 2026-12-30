import test from 'node:test'
import assert from 'node:assert/strict'
import { bindOffice, startWorker } from '../plugins/dsh-office/index.mjs'
import { mountHostTools } from '../src/realtime/host-tools.mjs'
import { toolReceipt } from '../src/realtime/activity.mjs'

test('Office activity distinguishes verified changes, conflicts and unknown outcomes without leaking content', () => {
  const label = fields => toolReceipt('office_python', JSON.stringify({text:'private', ...fields}))
  assert.equal(label({status:'verified',verifiedAt:1}), 'Office 已修改并回读核对')
  assert.equal(toolReceipt('office_selection','{"status":"verified","verifiedAt":1}'), 'Office 已修改并回读核对')
  assert.match(label({status:'blocked'}),/未执行/)
  assert.match(label({status:'unchanged'}),/未写入/)
  assert.equal(label({status:'verified'}), 'Office 结果待核对')
  assert.equal(toolReceipt('office_layout', '{"status":"review"}'), 'Office 已修改，版面需复核')
})

function fixture() {
  const log = [], defs = []
  const ctx = {get: () => ({
    register(def) { defs.push(def); return () => log.push('unregister') },
    restrict(rule) { log.push(rule); return () => log.push('release') },
  })}
  const transport = {
    request: async msg => { log.push(msg); return {status:'verified'} },
    close: () => log.push('close'),
  }
  const config = {sessionId:'a',kind:'Word',document:'fixture'}
  return { log, defs, ctx:{ctx,session:{id:'a'},hostTools:{restrictTo:()=>()=>{}}}, transport, config }
}

test('Office binding rejects another session and an interrupted step before writing', async () => {
  const {log,defs,ctx,transport,config} = fixture()
  const dispose = await bindOffice(ctx, {...config,officeOnly:true}, transport)
  const [def] = defs
  const args = {code:'selection.Font.Bold = True'}
  const agent = {session:{id:'a'}}
  await assert.rejects(def.execute(args,{agent:{session:{id:'b'}}}), /mismatch/)
  await assert.rejects(def.execute(args,{agent,signal:AbortSignal.abort()}), /abort/i)
  assert.deepEqual(log,[{allow:[]},{op:'bind',kind:'Word',document:'fixture'}])
  assert.equal(JSON.parse(await def.execute(args,{agent})).status,'verified')
  assert.deepEqual(log.at(-1),{op:'apply',...args})
  dispose()
  assert.deepEqual(log.slice(-3),['unregister','release','close'])
})

test('Office binding failure leaves no active tool', async () => {
  const {log,defs,ctx,transport,config} = fixture()
  transport.request = async () => { throw Error('stale') }
  await assert.rejects(bindOffice(ctx,config,transport),/stale/)
  assert.deepEqual(defs,[])
  assert.deepEqual(log,['close'])
})

test('Worker rejects missing interpreter and does not restart a failed request', async () => {
  const client = startWorker({python:'no-office-python-interpreter-394821'})
  await assert.rejects(client.request({op:'bind'}))
  assert.throws(()=>client.request({op:'apply'}),/unavailable/)
  client.close()
})

test('Host limits intersect, block late submissions, and do not alter another agent', async () => {
  const registry = {
    getAll: () => ['office_python', 'cua_run_code', 'shell'].map(name=>({name})),
    execute: () => assert.fail('restricted tool reached the host'),
  }
  const ctx = {get:key => key==='agentPresets' ? {mount:async()=>({id:'test'})} : undefined}
  const agent = {session:{header:{}}, ctx:{get:key=>key==='tools' ? registry : undefined}}
  const mount = () => mountHostTools(ctx, agent, {}, assert.fail)
  const [a,b] = await Promise.all([mount(),mount()])
  const restore = a.restrictTo(['office_python'],{dedicated:true})
  assert.equal(a.dedicated,true)
  assert.equal(b.dedicated,false)
  const restore2 = a.restrictTo(['shell'])
  assert.deepEqual(a.schemas(),[])
  restore2()
  assert.deepEqual(a.schemas().map(t=>t.name),['office_python'])
  assert.equal(b.schemas().length,3)
  await assert.rejects(a.execute({name:'cua_run_code'},new AbortController().signal),/未执行/)
  restore()
  assert.equal(a.dedicated,false)
  assert.equal(a.schemas().length,3)
})
