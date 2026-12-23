import test from 'node:test'
import { voiceCatalog, createTTS } from '../lib/speech.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'
import { createActivity } from '../src/realtime/activity.mjs'
import { traceCall } from '../src/realtime/tool-trace.mjs'

const code=fs.readFileSync(new URL('../lib/client.js',import.meta.url),'utf8')
test('运行栏反复打开新建任务时，语音入口与弹窗的 React key 始终独立',()=>{
  let mod, index
  const state=[]
  const react={
    useReducer:()=>[0,()=>{}],useEffect(){},
    useState(initial){
      const i=index++
      if (!(i in state)) state[i]=initial
      return [state[i],next=>{state[i]=next}]
    },
    createElement:(type,props,...children)=>({type,props,children}),
  }
  const window={__ModuleLoader__:{load(def){mod=def.factory(()=>react)}}}
  vm.runInNewContext(code.replace('exports.apply = apply;', 'exports.actions=createFromSession; exports.apply = apply;'),{window})
  mod.__publishDirectory({bindings:[{sessionId:'s',kind:'private',realtime:true}],tasks:[]})
  function render(){
    index=0
    const items=mod.actions({workSessionId:'s',dock:true}).children.filter(Boolean)
    const keys=items.map(item=>item.props.key).filter(key=>key!=null)
    assert.equal(new Set(keys).size,keys.length,'重复的 key 会在目录刷新时保留旧的通话和配置按钮')
    return items
  }
  const voice=render()[0]
  for(let i=0;i<4;i++){
    const items=render()
    assert.equal(items.length,2)
    assert.equal(items[1].props['aria-label'],'建任务')
    items[1].props.onClick()
    const opened=render()
    assert.equal(opened.length,3)
    assert.equal(opened[0].type,voice.type)
    assert.equal(opened[0].props.key,voice.props.key)
    render()[2].props.onClose()
  }
  assert.equal(render().length,2)
})

test('实时输入区同时显示 Fast、Slow、工具和耗时，空闲时保留最近回执',()=>{
  let mod
  const buttons=[]
  const react={
    useSyncExternalStore:(_,snapshot)=>snapshot(),
    useRef:current=>({current}),useLayoutEffect(){},
    useEffect(){},useMemo:fn=>fn(),useReducer:()=>[0,()=>{}],useState:v=>[v,()=>{}],
    createElement(type,props,...children){
      if (props?.hidden) return ''
      if (type==='button' && props?.['aria-label']?.endsWith('运行状态')) buttons.push(props)
      return typeof type==='function' ? type({...props,children}) : children.flat(Infinity).filter(Boolean).join(' ')
    },
  }
  const window={__ModuleLoader__:{load(def){mod=def.factory(()=>react)}}}
  vm.runInNewContext(code.replace('exports.apply = apply;', 'exports.strip = RealtimeTaskStrip; exports.header = sessionTools; exports.apply = apply;'),{window})
  const startedAt=Date.now()-12000
  function render(rows,running){
    mod.__publishDirectory({tasks:[],bindings:[{sessionId:'s',realtime:true}],realtimeWork:{s:rows},
      realtimeActivity:{s:{running,recent:[{label:'aif_manifest · 未连接',at:startedAt}]}}})
    return mod.strip({workSessionId:'s'})
  }
  const text=render([{kind:'analysis',number:1,model:'slow-model',stage:'thinking',startedAt,title:'比较两个方案'},
    ...[2,3,4].map(number=>({kind:'operation',number,tool:'read'+number,stage:'tool',startedAt,title:'查阅文件'}))],
    [{label:'Fast · 处理请求',startedAt,title:'补充问题'}])
  for(const part of ['处理中','Slow 分析 1','slow-model','Fast · 处理请求','read2','read3','read4','12 秒','停止'])
    assert.ok(text.includes(part),text)
  const idle=render([],[])
  assert.match(idle,/空闲.*aif_manifest · 未连接/)
  assert.doesNotMatch(idle,/slow-model|查阅文件/)
  assert.match(mod.header({workSessionId:'s'}),/运行状态/)
  buttons.at(-1).onClick()
  const compact=render([{kind:'analysis',number:1,model:'slow-model',stage:'thinking',startedAt,title:'比较两个方案'}],[])
  assert.match(compact,/运行状态.*处理中.*Slow 分析 1/)
  assert.match(compact,/实时通话.*配置与调试.*建任务/)
  assert.doesNotMatch(compact,/slow-model|比较两个方案|aif_manifest/)
  assert.equal(buttons.at(-1)['aria-expanded'],false)
  buttons.at(-1).onClick()
  assert.match(render([],[]),/运行状态.*空闲.*aif_manifest/)
  mod.__publishDirectory({bindings:[{sessionId:'s',realtime:true}],tasks:Array.from({length:5},(_,i)=>({
    conversationId:'s',id:'T-'+i,status:'in_review',title:'复核'}))})
  const review=mod.strip({workSessionId:'s'})
  assert.match(review,/待验收 5/)
  assert.doesNotMatch(review,/等待处理|等你处理|待处理|空闲/)
})
test('运行事件按开始顺序合并过程说明、并行同名调用和回执，保留独立活动',async()=>{
  let mod
  const window={__ModuleLoader__:{load(def){mod=def.factory(()=>({}))}}}
  vm.runInNewContext(code.replace('exports.apply = apply;', 'exports.events=activityEvents; exports.apply = apply;'),{window})
  const activity=createActivity()
  const events=()=>Array.from(mod.events(activity.snapshot()))
  const start=()=> {
    let resolve
    const promise=new Promise(done=>{resolve=done})
    const done=activity.track('工具 · read_file','请求',undefined,
      id=>traceCall(activity.trace,'实时',{name:'read_file',args:{file:'private-path'}},undefined,()=>promise,undefined,id),
      value=>value)
    return {resolve,done}
  }
  activity.progress('仅在本会话显示的说明')
  const first=start()
  activity.event('已收到补充')
  const second=start()
  const before=events()
  assert.deepEqual(before.map(e=>e.row?.label || e.call.status),['过程说明','running','已收到补充','running'])
  second.resolve('已返回')
  await second.done
  first.resolve('已授权 1 个标签')
  await first.done
  const after=events()
  assert.deepEqual(after.map(e=>e.key),before.map(e=>e.key))
  assert.equal(after[1].receipt,'已授权 1 个标签')
  assert.equal(after[3].receipt,undefined)
  assert.equal(after[1].call.status,'success')
  assert.doesNotMatch(JSON.stringify(activity.snapshot()),/private-path|仅在本会话/)
  assert.equal(activity.trace.detail(after[0].row.noteId).result,'仅在本会话显示的说明')
  const sameTime=mod.events({recent:[{at:1,order:3,label:'结束'},{at:1,order:1,label:'开始'}],
    calls:[{id:'c',order:2,startedAt:1,name:'pwsh'}]})
  assert.deepEqual(Array.from(sameTime,e=>e.key),[1,'c',3])
})
function client(extra={}) {
  let mod
  const window={__ModuleLoader__:{load(def){mod=def.factory(()=>({}))}},...extra.window}
  vm.runInNewContext(code,{ btoa, Blob, URL, AbortController, setTimeout, clearTimeout, ...extra, window })
  return mod.__voice
}
const sample=value=>new Float32Array(320).fill(value)
function utter(turn) {
  for (let i=0;i<14;i++) turn.frame(sample(.08))
  for (let i=0;i<43;i++) turn.frame(sample(0))
}

test('语音只用已经就绪的 DSH 本地识别器，遵守录音字节和时长限制',()=>{
  const provider={id:'sensevoice-local',location:'host-local',preparation:{phase:'ready'}}
  const catalog={providers:[provider],selection:{providerId:provider.id},maxDurationSeconds:4,maxAudioBytes:64044}
  assert.equal(voiceCatalog(catalog).frames,100)
  assert.equal(voiceCatalog({...catalog,maxDurationSeconds:1}).frames,50)
  assert.throws(()=>voiceCatalog({...catalog,providers:[{...provider,location:'remote'}]}),/SenseVoice/)
  assert.throws(()=>voiceCatalog({...catalog,providers:[{...provider,preparation:{phase:'unprepared'}}]}),/SenseVoice/)
  assert.throws(()=>voiceCatalog({...catalog,providers:[{...provider,id:'other'}]}),/SenseVoice/)
})

test('语音分句保留前导音，忽略短噪声，输出 16 kHz 单声道 PCM16 WAV',()=>{
  const {voiceWave,voiceDetector}=client()
  const clips=[]
  let started=0
  const frame=voiceDetector(1500,()=>started++,(clip,max)=>clips.push({clip,max}))
  for (let i=0;i<200;i++) frame(sample(i<2 ? .06 : 0))
  assert.equal(started,0)
  utter({frame})
  assert.equal(started,1)
  assert.equal(clips.length,1)
  assert.equal(clips[0].max,false)
  const audio=Buffer.from(voiceWave(clips[0].clip),'base64')
  assert.equal(audio.toString('ascii',0,4),'RIFF')
  assert.equal(audio.toString('ascii',8,16),'WAVEfmt ')
  assert.equal(audio.readUInt16LE(22),1)
  assert.equal(audio.readUInt32LE(24),16000)
  assert.equal(audio.readUInt16LE(34),16)
  assert.equal(audio.readUInt32LE(40),audio.length-44)
  assert.equal(audio.readInt16LE(44),0)
  assert.equal(audio.readInt16LE(44+12*640),Math.round(.08*32767))
})

function conversation(options={},browser={}) {
  const controller=new AbortController()
  const sent=[], state={}
  const {voiceTurns}=client({window:browser})
  let count=0
  const turn=voiceTurns({signal:controller.signal,frames:1500,
    update:patch=>Object.assign(state,patch),interrupt:()=>false,
    transcribe:async()=>['请查项目','只看文档'][count++],send:async text=>sent.push(text),
    fail:message=>assert.fail(message),...options})
  async function settle() { await tick(); await tick() }
  return {turn,controller,state,sent,settle}
}

test('缺少 randomUUID 时仍能把转写送进当前会话，保留语音编号和分段标记',async()=>{
  const {sendVoicePrompt,voicePlayer}=client({crypto:{getRandomValues:a=>crypto.getRandomValues(a)}})
  const player=voicePlayer({})
  const calls=[]
  const session={async prompt(...args){calls.push(args);return {ok:true}}}
  const f=conversation({send:text=>sendVoicePrompt(session,{},'rt',player,text,true,f.controller.signal)})
  for(let i=0;i<2;i++){utter(f.turn);await f.settle()}
  assert.equal(calls.length,2)
  assert.notEqual(calls[0][3],calls[1][3])
  for(const [parts,mode,signal,id] of calls){
    assert.equal(parts[0].type,'text')
    assert.equal(mode,'queue')
    assert.equal(signal,f.controller.signal)
    assert.match(id,/^dxbv1:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}:0:none:0:0:more$/)
  }
  assert.deepEqual(calls.map(([parts])=>parts[0].text),['请查项目','只看文档'])
})

test('新旧版待审批状态均阻止发送，解除后显示会话错误码且不回显内容',async()=>{
  const {sendVoicePrompt,voicePlayer}=client({crypto})
  const player=voicePlayer({})
  let calls=0
  const session={async prompt(){calls++;return {ok:false,error:{code:'gateway/bad-request',message:'敏感内容'}}}}
  for(const [key,value] of [['pendingInteractions',{kind:'approval'}],['sessionStatus',{pendingInteraction:{}}]]){
    const pending=new Map([['rt',value]])
    // DSH uses a Cordis proxy, so optional chaining on a missing service throws.
    const ui=new Proxy({[key]:{getSnapshot:()=>pending}},{
      get(target,name){
        if(!(name in target)) throw Error('cannot get property "uiSession.'+String(name)+'" without inject')
        return target[name]
      },
    })
    const f=conversation({send:text=>sendVoicePrompt(session,ui,'rt',player,text,false,f.controller.signal)})
    utter(f.turn);await f.settle()
    assert.match(f.state.notice,/审批/)
    pending.clear()
    utter(f.turn);await f.settle()
    assert.match(f.state.notice,/gateway\/bad-request/)
    assert.doesNotMatch(f.state.notice,/敏感内容/)
  }
  assert.equal(calls,2)
})

test('语音自动投递，半句和逗号留出续说时间，正常问句无需额外等待',async()=>{
  const words=['我想让你','嗯……','先看目录，然后。','不对，先看日志，','好','还有多久？']
  const queue=words.slice()
  const f=conversation({transcribe:async()=>queue.shift()})
  for (const text of words) {
    utter(f.turn)
    await f.settle()
    if (['我想让你','先看目录，然后。','不对，先看日志，'].includes(text)) {
      assert.equal(f.state.phase,'在听下文')
      for(let i=0;i<11;i++)f.turn.frame(sample(0))
      await f.settle()
    }
    assert.equal(f.sent.at(-1),text)
    assert.equal(f.state.phase,'聆听中')
  }
  assert.deepEqual(f.sent,words)
  assert.equal('draft' in f.state,false)
  assert.equal('commit' in f.turn,false)
  assert.equal('edit' in f.turn,false)
})

test('达到 440 毫秒立即转写，用户续说时前段标记为只听，问句立即投递',async()=>{
  let count=0
  const sent=[]
  const f=conversation({transcribe:async()=>++count===1?'我还没说完':'第二个呢？',send:async(...args)=>sent.push(args)})
  for(let i=0;i<30;i++) f.turn.frame(sample(.07))
  for(let i=0;i<21;i++) f.turn.frame(sample(0))
  await f.settle()
  assert.equal(count,0)
  f.turn.frame(sample(0))
  await f.settle()
  assert.equal(count,1)
  assert.deepEqual(sent,[])
  assert.equal(f.turn.hearing(),true)
  for(let i=0;i<12;i++) f.turn.frame(sample(.07))
  assert.deepEqual(sent,[['我还没说完',true]])
  for(let i=0;i<22;i++) f.turn.frame(sample(0))
  await f.settle()
  assert.deepEqual(sent,[['我还没说完',true],['第二个呢？',false]])
})

test('连续讲话每 8 秒自动送出，识别服务限制更短时按较短时长分片',async()=>{
  for(const [frames,cut] of [[1500,400],[50,50]]) {
    let calls=0
    const f=conversation({frames,transcribe:async wav=>{
      assert.equal(Buffer.from(wav,'base64').length,44+cut*640)
      return '第'+(++calls)+'段'
    }})
    for(let i=0;i<2*cut;i++) f.turn.frame(sample(.08))
    await f.settle()
    assert.deepEqual(f.sent,['第1段'])
    for(let i=0;i<22;i++) f.turn.frame(sample(0))
    await f.settle()
    assert.deepEqual(f.sent,['第1段','第2段'])
  }
})

test('续说窗口覆盖语音起始帧，静音和挂断丢弃未投递片段，停止指令不等',async()=>{
  const feed=(f,n,v)=>{for(let i=0;i<n;i++) f.turn.frame(sample(v))}
  for(const action of ['mute','abort','continue','stop']){
    const sent=[]
    const f=conversation({transcribe:async()=>action==='stop'?'停一下。':'先查一下',send:async(...args)=>sent.push(args)})
    feed(f,12,.08);feed(f,22,0)
    await f.settle()
    if(action==='stop'){assert.deepEqual(sent,[['停一下。',false]]);continue}
    assert.equal(f.state.phase,'在听下文')
    feed(f,11,0)
    if(action==='mute'){f.turn.mute(true);f.turn.mute(false)}
    if(action==='abort')f.controller.abort()
    if(action==='continue'){
      feed(f,2,.08)
      assert.deepEqual(sent,[])
      feed(f,2,.08)
      assert.deepEqual(sent,[['先查一下',true]])
    }else{
      feed(f,40,0)
      assert.deepEqual(sent,[])
    }
  }
})

test('识别等待期间已有足够静音就直接提交，切片恰好在句尾不会永远只听',async()=>{
  const sent=[]
  let release
  const f=conversation({frames:50,transcribe:()=>new Promise(resolve=>{release=resolve}),send:async(...args)=>sent.push(args)})
  for(let i=0;i<50;i++)f.turn.frame(sample(.08))
  await tick()
  for(let i=0;i<25;i++)f.turn.frame(sample(0))
  release('到这里就结束了')
  await f.settle()
  assert.deepEqual(sent,[['到这里就结束了',false]])
})

test('关闭后忽略迟到的转写；空识别、暂时的识别失败不影响下一段',async()=>{
  let release
  const a=conversation({transcribe:()=>new Promise(resolve=>{release=resolve})})
  utter(a.turn)
  await tick()
  a.controller.abort()
  release('旧请求')
  await a.settle()
  assert.deepEqual(a.sent,[])
  let n=0
  const b=conversation({transcribe:async()=>{if(++n===1)throw Error();return n===2?'':'继续聊'}})
  for(let i=0;i<3;i++){utter(b.turn);await b.settle()}
  assert.deepEqual(b.sent,['继续聊'])
})

test('审批期间不代答，未知投递结果不重发，下一句仍能直接进入会话',async()=>{
  let n=0
  const attempts=[]
  const f=conversation({transcribe:async()=>String(++n),send:async text=>{
    attempts.push(text)
    if(n===1) throw Error('pending-interaction')
    if(n===2) throw Error('transport')
  }})
  utter(f.turn)
  await f.settle()
  assert.match(f.state.notice,/操作审批/)
  utter(f.turn)
  await f.settle()
  assert.match(f.state.notice,/未收到/)
  utter(f.turn)
  await f.settle()
  assert.deepEqual(attempts,['1','2','3'])
  assert.equal(f.state.phase,'聆听中')
})

test('只朗读当前对话新提交的可见文字，跳过历史、重放、打断、推理和工具',()=>{
  const {observeVoiceReplies}=client()
  const entry=(seq,text,interrupted=false)=>({event:{type:'assistant/message',seq,data:{
    interrupted,message:{content:[{type:'reasoning',text:'内部记录'},{type:'text',text},{type:'tool',text:'工具'}]},
  }}})
  const spoken=[]
  let notify, window={entries:[entry(4,'历史')]}
  const off=observeVoiceReplies({getSnapshot:()=>window,subscribe:cb=>{notify=cb;return ()=>{notify=null}}},s=>spoken.push(s))
  const reply=entry(6,'读[摘要](file:///private/path) **成功**')
  window.change={kind:'append',entries:[entry(4,'历史'),entry(5,'已过期',true),reply]}
  notify();notify()
  window.change={kind:'settle-assistant',entry:entry(7,'已交回')}
  notify()
  window.change={kind:'replace'}
  window.entries=[entry(12,'重连前')]
  notify()
  window.change={kind:'append',entries:[entry(12,'重连前')]}
  notify()
  assert.deepEqual(spoken,['读摘要 成功','已交回'])
  off()
  assert.equal(notify,null)
})

test('等待麦克风授权时离开会话，迟到的设备立即释放',async()=>{
  let resolve, stopped=0, closed=0
  const {captureVoice}=client({
    window:{isSecureContext:true,AudioWorkletNode:class{}},
    AudioContext:class{
      audioWorklet={addModule:async()=>{}}
      async resume(){}
      async close(){this.state='closed';closed++}
    },
    navigator:{mediaDevices:{getUserMedia:()=>new Promise(r=>{resolve=r})}},
  })
  const controller=new AbortController()
  const waiting=captureVoice(controller.signal,()=>assert.fail(),()=>assert.fail())
  await tick()
  controller.abort()
  resolve({getTracks:()=>[{stop(){stopped++}}]})
  await waiting
  assert.equal(stopped,1)
  assert.equal(closed,1)
})

test('实时通话没有手动发送开关、转写草稿、发送口令或识别内容定时器',()=>{
  const call=code.slice(code.indexOf('function voiceTurns('),code.indexOf('function startVoice('))
  const dock=code.slice(code.indexOf('function VoiceDock('),code.indexOf('function createFromSession('))
  assert.match(call,/void submit\(text[),]/)
  assert.doesNotMatch(call,/voiceTiming|setTimeout|draft|review|就这样发|发送这句|现在发送/)
  assert.doesNotMatch(dock,/自动发送已暂停|核对后发送|语音转写|setAutomatic|button\("发送"|textarea/)
  assert.match(dock,/开始通话/)
})

test('声音还在持续时，短停顿在同一次识别中，不会每个字都提交',async()=>{
  const f=conversation()
  for(let i=0;i<5;i++){
    for(let j=0;j<10;j++) f.turn.frame(sample(.08))
    for(let j=0;j<13;j++) f.turn.frame(sample(0))
  }
  await f.settle()
  assert.deepEqual(f.sent,[])
  for(let i=0;i<22;i++)f.turn.frame(sample(0))
  await f.settle()
  assert.deepEqual(f.sent,['请查项目'])
})

test('浏览器本地字幕只做预览，段末、下一段及关闭后的旧回调均不能改写文字',async()=>{
  const track={readyState:'live'}, instances=[]
  class Recognition {
    get processLocally(){return this.local}
    set processLocally(v){this.local=v}
    static async available(opts){
      assert.equal(opts.processLocally,true)
      assert.equal(opts.langs[0],'zh-CN')
      return 'available'
    }
    start(t){assert.equal(t,track);assert.equal(this.local,true);instances.push(this)}
    abort(){this.stopped=true}
    result(text){this.onresult({results:[[{transcript:text}]]})}
  }
  const f=conversation({}, {SpeechRecognition:Recognition})
  f.turn.connect(track,'zh')
  await tick()
  const feed=(n,v)=>{for(let i=0;i<n;i++) f.turn.frame(sample(v))}
  feed(10,.08)
  instances[0].result('未确认指令')
  assert.equal(f.state.caption,'未确认指令')
  assert.equal('draft' in f.state,false)
  feed(34,0)
  assert.ok(instances[0].stopped)
  instances[0].result('过期')
  assert.equal(f.state.caption,'')
  await f.settle()
  assert.deepEqual(f.sent,['请查项目'])
  feed(10,.08)
  instances[1].result('新字幕')
  instances[0].result('过期')
  assert.equal(f.state.caption,'新字幕')
  f.controller.abort()
  assert.ok(instances[1].stopped)
  instances[1].result('关闭后')
  assert.equal(f.state.caption,'新字幕')
})

test('无离线包、能力受限或本地字幕失败时，不下载、不切换云端，保留 DSH 转写',async()=>{
  for (const status of ['downloadable','unavailable','blocked','failed']) {
    let starts=0
    class Recognition {
      static async available(){
        if(status==='blocked') throw Error('permissions policy')
        return status==='failed' ? 'available' : status
      }
      get processLocally(){return true}
      set processLocally(value){}
      start(){starts++;throw Error('unavailable')}
      abort(){}
    }
    const f=conversation({}, {webkitSpeechRecognition:Recognition})
    f.turn.connect({readyState:'live'},'zh-CN')
    await tick()
    utter(f.turn)
    await f.settle()
    assert.deepEqual(f.sent,['请查项目'])
    assert.equal(starts,status==='failed'?1:0)
  }
})

test('第二句话先录完，等待前一段识别后依次直接提交',async()=>{
  let release, calls=0
  const f=conversation({transcribe:async()=>++calls===1 ? new Promise(resolve=>{release=resolve}) : '查依赖'})
  utter(f.turn)
  await tick()
  utter(f.turn)
  assert.equal(calls,1)
  release('先看代码，再')
  await f.settle()
  assert.equal(calls,2)
  assert.deepEqual(f.sent,['先看代码，再','查依赖'])
})

test('通话静音立即禁用音轨、清除半句并撤销迟到的转写，解除后只发送新话',async()=>{
  let resolve, old, count=0
  const f=conversation({transcribe:async(_wave,signal)=>{
    if (++count===1) { old=signal;return new Promise(done=>{resolve=done}) }
    return '新的问题'
  }})
  const track={enabled:true}
  f.turn.connect(track,'zh')
  utter(f.turn)
  await tick()
  f.turn.mute(true)
  assert.equal(track.enabled,false)
  assert.equal(old.aborted,true)
  assert.equal(f.state.phase,'麦克风已静音')
  utter(f.turn)
  f.turn.mute(false)
  assert.equal(track.enabled,true)
  utter(f.turn)
  resolve('旧请求')
  await f.settle()
  assert.equal(count,2)
  assert.deepEqual(f.sent,['新的问题'])
  for(let i=0;i<12;i++) f.turn.frame(sample(.08))
  f.turn.mute(true)
  f.turn.mute(false)
  for(let i=0;i<50;i++) f.turn.frame(sample(0))
  await f.settle()
  assert.equal(count,2)
})

test('静音时丢弃尚未收完的话，恢复收音后不拼接旧文字',async()=>{
  const f=conversation()
  for(let i=0;i<9;i++) f.turn.frame(sample(.08))
  f.turn.mute(true)
  utter(f.turn)
  f.turn.mute(false)
  await f.settle()
  assert.deepEqual(f.sent,[])
  utter(f.turn)
  await f.settle()
  assert.deepEqual(f.sent,['请查项目'])
})

test('朗读中忽略回声，清晰的插话不限固定口令，可以直接提交',async()=>{
  const parts=['第二项还在等待','只说最紧急的。','把报告发出去']
  const f=conversation({listen:()=>({text:'第一项完成了，第二项还在等待。'}),transcribe:async()=>parts.shift()})
  utter(f.turn)
  await f.settle()
  assert.equal('draft' in f.state,false)
  utter(f.turn)
  await f.settle()
  assert.deepEqual(f.sent,['只说最紧急的。'])
  utter(f.turn)
  await f.settle()
  assert.deepEqual(f.sent,['只说最紧急的。','把报告发出去'])
  assert.equal('draft' in f.state,false)
})

test('停止朗读与挂断只控制本地通话，不创建消息或停止任务',async()=>{
  const parts=['停止朗读。','挂断电话。']
  let stopped=0
  const f=conversation({interrupt:()=>false,transcribe:async()=>parts.shift(),hangup:()=>stopped++})
  utter(f.turn)
  await f.settle()
  assert.match(f.state.notice,/后台工作继续/)
  assert.equal(stopped,0)
  utter(f.turn)
  await f.settle()
  assert.equal(stopped,1)
  assert.deepEqual(f.sent,[])
})

test('收音和转写不暂停或取消朗读，回声不提交，调试记录不包含转写原文',async()=>{
  const actions=[],log=[],words=['项目已经完成','把报告发出去']
  const trace=(stage,detail)=>log.push([stage,detail])
  const player=client().voicePlayer({valid:()=>true,enabled:()=>true,hearing:()=>false,update:()=>{},trace,
    tts:{busy:()=>false,speak:(_,events)=>{actions.push('play');events.start()},pause:()=>{actions.push('pause');return true},
      resume:()=>actions.push('resume'),cancel:()=>actions.push('cancel')}})
  player.receive('项目已经完成。',{data:{turn:1}})
  const f=conversation({listen:player.listen,interrupt:player.interrupt,transcribe:async()=>words.shift(),trace})
  for(let i=0;i<2;i++){utter(f.turn);await f.settle()}
  assert.deepEqual(f.sent,['把报告发出去'])
  assert.deepEqual(actions,['play'])
  assert.match(JSON.stringify(log),/疑似朗读回声.*收到回执/)
  assert.doesNotMatch(JSON.stringify(log),/报告|项目/)
})

test('麦克风门槛和分句停顿可以在通话中修改，低音量也可触发',async()=>{
  const levels=[],tuning={meter:(rms,threshold)=>levels.push([rms,threshold])}
  const f=conversation({tuning})
  const feed=(n,v)=>{for(let i=0;i<n;i++)f.turn.frame(sample(v))}
  feed(5,.012)
  assert.equal(f.state.phase==='在听',false)
  tuning.sensitive=true
  tuning.pause=15
  feed(12,.012)
  assert.equal(f.state.phase,'在听')
  assert.ok(levels[0][1]>levels.at(-1)[1])
  feed(14,0)
  assert.equal(f.state.phase,'在听')
  feed(1,0)
  await f.settle()
  assert.equal(f.state.phase,'在听下文')
  feed(12,0)
  await f.settle()
  assert.deepEqual(f.sent,['请查项目'])
})

test('附和不影响播放，回答反问时的嗯照常进入会话',async()=>{
  for(const question of [false,true]){
    const f=conversation({transcribe:async()=>'嗯嗯。',interrupt:()=>assert.fail('不能凭人声中断'),listen:()=>({
      text:question?'要继续吗？':'有三件事。',audible:true,
    })})
    utter(f.turn);await f.settle()
    assert.deepEqual(f.sent,question?['嗯嗯。']:[])
  }
})

test('通话播报保留完整短句，跳过代码、表格、网址和冗长的屏幕内容',()=>{
  const {voiceReply}=client()
  const speak=text=>voiceReply({type:'assistant/message',data:{message:{content:[{type:'text',text}]}}})
  assert.equal(speak('## 结果\n**测试通过了。**\n| 项目 | 结果 |\n| A | 1 |\n```js\nconsole.log(1)\n```'),'测试通过了。')
  assert.equal(speak('第一项完成。第二项待确认。第三项正在继续。'),'第一项完成。第二项待确认。详情在聊天里。')
  assert.equal(speak('只有一句短回答'),'只有一句短回答')
  assert.equal(speak('正在转交慢模型继续处理。'),'我还在处理，你可以继续说。')
  assert.equal(speak('报告已完成。第一份有两页。第二份有五页。要先看哪一份？'),'报告已完成。要先看哪一份？')
  assert.equal(speak('请查看[报告](https://example.com/a)。'),'请查看报告。')
  assert.ok(speak('很长的内容'.repeat(100)).length<100)
})

function playback() {
  const timers=new Map(), spoken=[]
  let now=100000, hearing=false, valid=true
  const {voicePlayer}=client({
    Date:{now:()=>now},
    setTimeout(fn,ms){timers.set(fn,now+ms);return fn},clearTimeout(fn){timers.delete(fn)},
  })
  const tts={busy:()=>false,speak:(text,e)=>spoken.push({text,onend:e.end,onerror:e.error,onboundary:event=>e.boundary(event.charIndex)}),cancel:()=>{}}
  const player=voicePlayer({tts,enabled:()=>true,valid:()=>valid,hearing:()=>hearing,update:()=>{}})
  const receive=(text,turn,dshBotsVoice,dshBotsTaskIds)=>player.receive(text,{data:{turn,dshBotsVoice,dshBotsTaskIds}})
  function advance(ms) {
    now+=ms
    for (const [fn,at] of [...timers]) if (at<=now) { timers.delete(fn);fn() }
  }
  return {player,spoken,advance,receive,hear:value=>{hearing=value},dispose:()=>{valid=false;player.clear()}}
}

test('迟到的上一轮首句和定稿不抢话，静默结束清除等待状态，保留新回答',()=>{
  const {player,spoken,hear,receive,advance}=playback()
  const snapshot={entries:[]}
  let notify,seq=0,ended=0
  client().observeVoiceReplies({getSnapshot:()=>snapshot,subscribe:f=>{notify=f}},player.receive,player.stream,
    ()=>{},player.current,()=>ended++)
  const emit=(type,data)=>{snapshot.change={kind:'append',entries:[{event:{type,data,seq:++seq}}]};notify()}
  const user=rpcId=>emit('user/message',{source:{kind:'user',rpcId}})
  const answer=(turn,text)=>emit('assistant/message',{turn,message:{content:[{type:'text',text}]}})
  user(player.requestId('a'))
  hear(true)
  receive('转写期间的旧回答。',1)
  const b=player.requestId('b',true)
  hear(false);advance(1000)
  emit('assistant/live-chunk',{turn:1,chunk:{type:'text-delta',text:'抢话。'}})
  answer(1,'抢话。')
  user(b);emit('turn/end',{reason:{kind:'completed'}})
  assert.equal(ended,1)
  user(player.requestId('c'))
  answer(3,'最新回复。')
  assert.deepEqual(spoken.map(s=>s.text),['最新回复。'])
})

test('打断在播首句，进度按浏览器边界记录一次，旧结束事件和整段定稿不会重播',()=>{
  const f=playback()
  f.player.stream('有两个问题。',10)
  const first=f.spoken[0]
  first.onboundary({charIndex:3})
  f.player.interrupt()
  first.onend()
  f.receive('有两个问题。第二个是缓存。',10)
  assert.equal(f.spoken.length,1)
  assert.equal(f.player.requestId('id'),'dxbv1:id:10:cut:3:6')
  assert.equal(f.player.requestId('id2'),'dxbv1:id2:0:none:0:0')
  f.receive('已完成。',11)
  f.player.interrupt()
  assert.equal(f.player.requestId('id3'),'dxbv1:id3:11:cut:0:4')
})

test('实时首句只播一次，定稿补齐后半段，重复或过期的播报不作指代依据',()=>{
  const f=playback()
  f.player.stream('先看登录。',4)
  f.receive('先看登录。再看权限。',4)
  assert.equal(f.spoken.length,1)
  f.spoken[0].onend()
  assert.deepEqual(f.spoken.map(x=>x.text),['先看登录。','再看权限。'])
  f.spoken[1].onend()
  assert.match(f.player.requestId('id'),/:4:done:5:5$/)
  f.receive('旧进度。',5)
  f.spoken.at(-1).onend()
  f.advance(61000)
  assert.match(f.player.requestId('id'),/:none:0:0$/)
})

test('说话时不打岔，先回答追问，再播待确认和交付，过滤普通进度及过期通知',()=>{
  const f=playback()
  f.hear(true)
  f.receive('普通进展',1,'progress',['T-0001'])
  f.receive('等待审批',2,'decision',['T-0002'])
  f.receive('已批准',3,'resolved',['T-0002'])
  f.receive('交付',4,'delivery',['T-0001'])
  f.receive('需要选择',5,'decision',['T-0003'])
  f.receive('分析结果',6,'analysis')
  f.advance(1000)
  assert.equal(f.spoken.length,0)
  f.hear(false)
  f.player.requestId('id')
  f.advance(440)
  assert.equal(f.spoken.length,0)
  f.receive('针对追问的回答',7)
  for (let i=0;i<3;i++) {
    f.spoken.at(-1).onend()
    f.advance(700)
  }
  assert.deepEqual(f.spoken.map(x=>x.text),['针对追问的回答','需要选择','分析结果','交付'])
  f.spoken.at(-1).onend()
  f.receive('过时',8,'analysis')
  f.advance(46000)
  assert.equal(f.spoken.length,4)
  f.receive('挂断以后',9,'delivery')
  f.dispose()
  f.advance(3000)
  assert.equal(f.spoken.length,4)
})

test('只提早播报当前语音请求的首个完整短句，不读取推理、工具、通知或打字会话',()=>{
  let notify, snapshot={entries:[]}
  const previews=[]
  const {observeVoiceReplies}=client()
  observeVoiceReplies({getSnapshot:()=>snapshot,subscribe:f=>{notify=f}},()=>{},(...args)=>previews.push(args))
  const emit=(type,data)=>{snapshot.change={kind:'append',entries:[{event:{type,data}}]};notify()}
  const delta=(text,type='text-delta')=>emit('assistant/live-chunk',{turn:2,chunk:{type,text}})
  emit('user/message',{source:{kind:'user',rpcId:'dxbv1:voice'}})
  delta('内部思考。','reasoning-delta')
  delta('工具结果。','tool-call')
  delta('第一')
  assert.deepEqual(previews,[])
  delta('句话。第二')
  delta('句话。')
  emit('user/message',{source:{kind:'user',rpcId:'regular'}})
  delta('打字回复。')
  emit('user/message',{source:{kind:'dsh-bots-realtime',form:'notice'}})
  delta('进度提醒。')
  assert.deepEqual(previews,[['第一句话。',2]])
})

test('首句就是整条回复时，定稿发生在朗读结束之前或之后都标为播完',()=>{
  for (const late of [true,false]) {
    const f=playback()
    f.player.stream('可以。',3)
    if (late) f.spoken[0].onend()
    f.receive('可以。',3)
    if (!late) f.spoken[0].onend()
    assert.equal(f.spoken.length,1)
    assert.match(f.player.requestId('id'),/:3:done:3:3$/)
  }
})

test('近讲模式先测量环境，人声起伏不触发识别，近处说完后持续的电视声不会拖住转写',async()=>{
  const f=conversation({focus:true})
  const background=n=>{for(let i=0;i<n;i++) f.turn.frame(sample(i%20<8?.024:.013))}
  f.turn.ready()
  assert.match(f.state.phase,/环境音/)
  background(75)
  assert.equal(f.state.phase,'聆听中')
  background(120)
  assert.equal(f.state.busy,false)
  for(let i=0;i<22;i++) f.turn.frame(sample(.09))
  assert.equal(f.state.phase,'在听')
  background(70)
  await f.settle()
  assert.deepEqual(f.sent,['请查项目'])
  f.turn.recalibrate()
  for(let i=0;i<160;i++) f.turn.frame(sample(.055))
  assert.equal(f.state.phase,'聆听中')
  await f.settle()
  assert.equal(f.sent.length,1)
})

test('指定说话人在转写前丢弃电视人声，不能打断、提交、挂断，也不吞掉上一句',async()=>{
  let calls=0,interrupts=0,hangups=0
  const matches=[false,true,false]
  const f=conversation({verify:async()=>matches.shift(),interrupt:()=>{interrupts++;return false},
    transcribe:async()=>++calls===1?'查日程':'挂断',hangup:()=>hangups++})
  utter(f.turn)
  await f.settle()
  assert.equal(interrupts,0)
  assert.equal(calls,0)
  assert.match(f.state.notice,/过滤/)
  utter(f.turn)
  await tick()
  assert.deepEqual(f.sent,['查日程'])
  utter(f.turn)
  await f.settle()
  assert.equal(calls,1)
  assert.equal(hangups,0)
  assert.deepEqual(f.sent,['查日程'])
})

test('说话人比对不可用或在比对时静音，不回退到直接转写',async()=>{
  let calls=0,err='',resume
  const opts={transcribe:async()=>{calls++;return '挂断'},fail:message=>{err=message}}
  const a=conversation({...opts,verify:async()=>{throw Error()}})
  utter(a.turn)
  await a.settle()
  assert.match(err,/比对失败/)
  const b=conversation({...opts,verify:()=>new Promise(resolve=>{resume=resolve})})
  utter(b.turn)
  await tick()
  b.turn.mute(true)
  resume(true)
  await b.settle()
  assert.equal(calls,0)
  assert.equal(b.state.phase,'麦克风已静音')
})

test('说话人比对检查每一段，拒绝空结果、错误维度和中途换人',()=>{
  const {speakerMatches}=client()
  const me=Array(192).fill(0),other=me.slice()
  me[0]=1;other[1]=1
  assert.ok(speakerMatches(me,[me,me]))
  for(const vectors of [[],[[]],[other],[me,other],null]) assert.equal(speakerMatches(me,vectors),false)
})

function voiceprint(index) {
  const vector=Array(192).fill(0)
  vector[index]=1
  return vector
}

test('多人按窗口取最接近的声纹，未勾选者不能借相似声音混入',()=>{
  const {matchSpeakers}=client()
  const a=voiceprint(0),b=voiceprint(1),c=voiceprint(2)
  c[0]=.8;c[2]=.6
  const people=[a,b,c].map((vector,i)=>({name:String(i),selected:i!==2,vector}))
  assert.deepEqual([...matchSpeakers(people,[a,b,a]).names],['0','1'])
  assert.equal(matchSpeakers(people,[a,c]).excluded,true)
  assert.equal(matchSpeakers(people,[c]).ok,false)
  assert.equal(matchSpeakers(people,[voiceprint(3)]).ok,false)
  assert.equal(matchSpeakers(people,[a.map(x=>x*2)]).ok,false)
  assert.equal(matchSpeakers(people,[a.map(()=>NaN)]).ok,false)
  people[0].selected=false;people[2].selected=true
  assert.equal(matchSpeakers(people,[a]).ok,false)
  assert.equal(matchSpeakers(people,[b,c]).ok,true)
  assert.equal(matchSpeakers([], [b]).ok,false)
})

test('单人声纹兼容读取，保存多人名单后保持成员隔离，删除后不恢复旧声纹',()=>{
  const key='dsh-bots.speech.v1.default'
  const db=new Map([[key+'.speaker.v1',JSON.stringify(voiceprint(0))]])
  const storage={getItem:k=>db.get(k)??null,setItem:(k,v)=>db.set(k,v),removeItem:k=>db.delete(k)}
  const {savedSpeakers,storeSpeakers,selectedCount}=client({localStorage:storage})
  const [me]=savedSpeakers()
  assert.equal(me.name,'我')
  assert.equal(selectedCount(),1)
  const second={name:'小林',id:'two',selected:true,vector:voiceprint(1)}
  storeSpeakers(key,[me,second])
  assert.equal(selectedCount(),2)
  assert.equal(db.has(key+'.speaker.v1'),false)
  storeSpeakers(key,[{...me,selected:false},second])
  assert.equal(selectedCount(),1)
  assert.equal(savedSpeakers()[0].selected,false)
  db.set('dsh-bots.member',JSON.stringify({id:'other'}))
  assert.equal(selectedCount(),0)
  assert.throws(()=>storeSpeakers(key,[]))
  db.delete('dsh-bots.member')
  assert.equal(savedSpeakers()[1].name,'小林')
  storeSpeakers(key,[])
  assert.equal(savedSpeakers().length,0)
})

test('通话中换名单会撤销比对和转写，前一份名单的音频不会进入新会话片段',async()=>{
  for(const stage of ['verify','asr']){
    let release,first=true
    const f=conversation({
      verify:async()=>first && stage==='verify'?new Promise(r=>{release=r}):true,
      transcribe:async()=>first?new Promise(r=>{release=r}):'新说话人',
    })
    utter(f.turn);await f.settle()
    f.turn.resetInput()
    first=false
    release(stage==='verify'?true:'旧说话人')
    utter(f.turn);await f.settle()
    assert.deepEqual(f.sent,['新说话人'])
  }
})

test('未勾选的背景人声不占用朗读，也不会把选中者的完整请求改成半句',async()=>{
  let calls=0,resolve
  const sent=[]
  const f=conversation({
    verify:async()=>++calls===1,
    transcribe:()=>new Promise(r=>{resolve=r}),
    send:async(...args)=>sent.push(args),
  })
  utter(f.turn)
  assert.equal(f.turn.hearing(),false)
  await f.settle()
  assert.equal(f.turn.hearing(),true)
  utter(f.turn)
  resolve('现在几点？')
  await f.settle()
  assert.deepEqual(sent,[['现在几点？',false]])
  assert.equal(f.turn.hearing(),false)
})

test('上一个回执或回复再慢也不阻塞新的语音，收到回执时不会重复发送',async()=>{
  const accepted=[]
  let release
  const f=conversation({send:async text=>{
    accepted.push(text)
    if(accepted.length===1)await new Promise(r=>{release=r})
  }})
  utter(f.turn)
  await f.settle()
  utter(f.turn)
  await f.settle()
  assert.deepEqual(accepted,['请查项目','只看文档'])
  release()
  await f.settle()
  assert.equal(accepted.length,2)
})

test('回声和不确定的朗读声不提交，也不会让下一句转成手动核对',async()=>{
  const words=['今天的计划已经改好啦。','几点开始？']
  const f=conversation({listen:()=>({text:'今天的计划已经改好了。'}),transcribe:async()=>words.shift()})
  for(let i=0;i<2;i++){utter(f.turn);await f.settle()}
  assert.deepEqual(f.sent,['几点开始？'])
  const unknown=conversation({listen:()=>({text:true})})
  utter(unknown.turn)
  await unknown.settle()
  assert.deepEqual(unknown.sent,[])
  assert.equal(unknown.state.phase,'聆听中')
})

test('旧主机不支持只听时合并相邻片段，停止、转写失败和静音不拼接旧指令',async()=>{
  for(const end of ['不对，只看标题。','停一下。','失败','静音']){
    const sent=[],words=['打开第二项。',end,'新话题。']
    const f=conversation({canListen:()=>false,send:async(...args)=>sent.push(args),
      transcribe:async()=>{
        const word=words.shift()
        if (word==='失败') throw Error()
        return word
      }})
    for(let i=0;i<400;i++) f.turn.frame(sample(.08))
    await f.settle()
    for(let i=0;i<10;i++) f.turn.frame(sample(.08))
    assert.deepEqual(sent,[])
    if(end==='静音'){
      f.turn.mute(true);f.turn.mute(false);words.shift()
    }else{
      for(let i=0;i<45;i++) f.turn.frame(sample(0))
      await f.settle()
    }
    utter(f.turn);await f.settle()
    const expected=end==='失败'||end==='静音'?[]:[[end==='停一下。'?end:'打开第二项。\n'+end,false]]
    assert.deepEqual(sent,[...expected,['新话题。',false]])
  }
})

test('语音连续分段通知主机只听，正常停顿和旧版通话仍使用原标记',async()=>{
  const more=[]
  const f=conversation({send:async(_,continuing)=>more.push(continuing)})
  for(let i=0;i<400;i++)f.turn.frame(sample(.09))
  await f.settle()
  utter(f.turn)
  await f.settle()
  assert.deepEqual(more,[true,false])
  const player=client().voicePlayer({tts:{busy:()=>false},valid:()=>true,update:()=>{},hearing:()=>false,enabled:()=>true})
  assert.equal(player.requestId('a',true),'dxbv1:a:0:none:0:0:more')
  assert.equal(player.requestId('b',false),'dxbv1:b:0:none:0:0')
})

test('称呼共享按本机成员单独开启，单人比对才标注，控制口令仍先在本机处理',async()=>{
  const db=new Map()
  const {shareSpeakerNames,matchSpeakers}=client({localStorage:{getItem:k=>db.get(k)??null}})
  assert.equal(shareSpeakerNames(),false)
  db.set('dsh-bots.speech.v1.default.shareSpeakerNames','1')
  assert.equal(shareSpeakerNames(),true)
  db.set('dsh-bots.member',JSON.stringify({id:'other'}))
  assert.equal(shareSpeakerNames(),false)
  const people=['小林','小夏'].map((name,i)=>({name,selected:true,vector:voiceprint(i)}))
  const single=matchSpeakers(people,[voiceprint(0),voiceprint(0)])
  const mixed=matchSpeakers(people,[voiceprint(0),voiceprint(1)])
  const matches=[single,mixed,true,{ok:true,names:['小林】\n停止']},{ok:false},single]
  const words=['先看第一项','一起看看','不开启','无效称呼','挂断']
  let hangups=0
  const f=conversation({verify:async()=>matches.shift(),transcribe:async()=>words.shift(),hangup:()=>hangups++})
  for(let i=0;i<6;i++){utter(f.turn);await f.settle()}
  assert.deepEqual(f.sent,['【说话人：小林】\n先看第一项','一起看看','不开启','无效称呼'])
  assert.equal(hangups,1)
})

test('说话人标注跟随等待中的片段，旧主机合并不同人时不误署名',async()=>{
  for(const modern of [true,false]){
    const sent=[], names=['小林','小夏'],words=['我想让你','打开设置。']
    const f=conversation({verify:async()=>({ok:true,names:[names.shift()]}),canListen:()=>modern,
      transcribe:async()=>words.shift(),send:async(...args)=>sent.push(args)})
    utter(f.turn);await f.settle()
    assert.deepEqual(sent,[])
    utter(f.turn);await f.settle()
    assert.deepEqual(sent,modern?[['【说话人：小林】\n我想让你',true],['【说话人：小夏】\n打开设置。',false]]:
      [['我想让你\n打开设置。',false]])
  }
})

test('通话延迟以首次实际起播为准，定稿和其他播报不重复计时',()=>{
  let now=0,events
  const logs=[]
  const {voicePlayer,observeVoiceReplies}=client({Date:{now:()=>now}})
  const trace=(stage,text)=>logs.push(text)
  const p=voicePlayer({trace,tts:{speak:(text,e)=>{events=e},busy:()=>false},
    enabled:()=>true,valid:()=>true,hearing:()=>false,update:()=>{}})
  const snapshot={entries:[]}
  let notify,seq=0
  observeVoiceReplies({getSnapshot:()=>snapshot,subscribe:f=>{notify=f}},p.receive,p.stream,trace,p.current)
  const emit=(type,data)=>{snapshot.change={kind:'append',entries:[{event:{type,data,seq:++seq}}]};notify()}
  const rpcId=p.requestId('a')
  now=55
  emit('user/message',{source:{kind:'user',rpcId}})
  now=455
  emit('assistant/live-chunk',{turn:1,chunk:{type:'text-delta',text:'你好。'}})
  assert.equal(logs.some(t=>t.includes('起播')),false)
  now=725
  events.start();events.end()
  emit('assistant/message',{turn:1,message:{content:[{type:'text',text:'你好。接着听。'}]}})
  now=950
  events.start();events.end()
  assert.ok(logs.includes('进入对话到首段文字 · 400 ms'))
  assert.deepEqual(logs.filter(t=>t.includes('首次起播')),['提交转写到首次起播 · 725 ms'])
  assert.ok(logs.includes('首句结束到后文起播 · 225 ms'))
  assert.doesNotMatch(logs.join(' '),/你好|接着听/)
})

test('双工持续播放并捕获插话，Fast 可静默暂停恢复，过期停止不影响新语音',async()=>{
  const actions=[],requests=[],snapshot={entries:[]}
  let notify,seq=0,listener,events
  const {voicePlayer,observeVoiceReplies}=client()
  const player=voicePlayer({valid:()=>true,enabled:()=>true,hearing:()=>listener?.turn.hearing(),update:()=>{},
    tts:{busy:()=>false,speak:(text,e)=>{actions.push(text);events=e;e.start()},
      pause:()=>{actions.push('pause');return true},resume:()=>actions.push('resume'),cancel:()=>actions.push('cancel')}})
  observeVoiceReplies({getSnapshot:()=>snapshot,subscribe:f=>{notify=f}},player.receive,player.stream,
    ()=>{},player.current,()=>{},player.control)
  const emit=(type,data)=>{snapshot.change={kind:'append',entries:[{event:{type,data,seq:++seq}}]};notify()}
  const user=rpcId=>emit('user/message',{source:{kind:'user',rpcId}})
  const decision=(action,turn)=>emit('turn/end',{reason:{kind:'completed'},dshBotsPlayback:{action,turn}})
  const begin=player.requestId('begin')
  user(begin)
  emit('assistant/live-chunk',{turn:3,chunk:{type:'text-delta',text:'这里有三项。'}})
  emit('assistant/message',{turn:3,message:{content:[{type:'text',text:'这里有三项。先说第一项。'}]}})
  events.boundary(2)
  let finishASR
  listener=conversation({listen:player.listen,interrupt:player.interrupt,
    transcribe:()=>new Promise(resolve=>{finishASR=resolve}),
    send:async(_,more)=>requests.push(player.requestId('new',more))})
  for(let i=0;i<14;i++)listener.turn.frame(sample(.08))
  for(let i=0;i<15;i++)listener.turn.frame(sample(0))
  await listener.settle()
  assert.equal(typeof finishASR,'function')
  assert.deepEqual(actions,['这里有三项。'])
  assert.equal(listener.turn.hearing(),true)
  events.end()
  assert.deepEqual(actions,['这里有三项。','先说第一项。'])
  events.boundary(3)
  finishASR('停一下。');await listener.settle()
  assert.match(requests[0],/:3:playing:3:6$/)
  assert.equal(actions.length,2)
  user(requests[0]);decision('pause',3)
  const next=player.requestId('again')
  assert.match(next,/:3:paused:3:6$/)
  user(next);decision('resume',3)
  assert.deepEqual(actions.slice(-2),['pause','resume'])
  user(player.requestId('stale'))
  const newer=player.requestId('newer')
  decision('stop',3)
  assert.equal(actions.at(-1),'resume')
  user(newer)
  emit('assistant/live-chunk',{turn:8,chunk:{type:'text-delta',text:'先看文件。'}})
  assert.deepEqual(actions.slice(-2),['cancel','先看文件。'])
  player.control({turn:3,action:'stop'},newer)
  assert.equal(actions.at(-1),'先看文件。')
  user(player.requestId('end'));decision('stop',8)
  assert.equal(actions.at(-1),'cancel')
  player.clear()
})

test('云端识别并发不超过两段，逆序返回仍按原顺序提交，静音后丢弃迟到结果',async()=>{
  const jobs=[],sent=[]
  const f=conversation({parallelASR:true,transcribe:()=>new Promise(r=>jobs.push(r)),send:async(...args)=>sent.push(args)})
  for(let i=0;i<3;i++)utter(f.turn)
  await f.settle()
  assert.equal(jobs.length,2)
  jobs[1]('第二句。');await f.settle()
  assert.equal(jobs.length,3)
  assert.deepEqual(sent,[])
  jobs[0]('第一句。');await f.settle()
  assert.equal(jobs.length,3)
  jobs[2]('第三句？');await f.settle()
  assert.deepEqual(sent,[['第一句。',true],['第二句。',true],['第三句？',false]])
  utter(f.turn);utter(f.turn);await f.settle()
  f.turn.mute(true)
  jobs[3]('不能提交');jobs[4]('也不能提交')
  await f.settle()
  assert.equal(sent.length,3)
})

test('双工仅过滤实际重叠片段的回声，播放中途开始也生效，用户明确要求停播仍立即执行',async()=>{
  let playing='',stops=0
  const words=['现在是第二项','停止朗读。']
  const f=conversation({listen:()=>({text:playing,audible:!!playing}),interrupt:()=>stops++,transcribe:async()=>words.shift()})
  for(let i=0;i<15;i++)f.turn.frame(sample(.08))
  playing='现在是第二项。'
  utter(f.turn);await f.settle()
  assert.deepEqual(f.sent,[])
  assert.equal(stops,0)
  utter(f.turn);await f.settle()
  assert.equal(stops,1)
  assert.deepEqual(f.sent,[])
})

test('识别期间原播报结束，片段引用原轮次且不控制后来的播报',async()=>{
  const {voicePlayer}=client()
  let events,resolve
  const sent=[]
  const player=voicePlayer({valid:()=>true,enabled:()=>true,hearing:()=>false,update:()=>{},
    tts:{busy:()=>false,speak:(_,e)=>{events=e;e.start()}}})
  player.receive('这是第一段。',{data:{turn:3}})
  const f=conversation({listen:player.listen,transcribe:()=>new Promise(r=>{resolve=r}),
    send:async(text,more,turn)=>sent.push(player.requestId('a',more,turn))})
  utter(f.turn);await f.settle()
  events.end()
  player.receive('另外一件事。',{data:{turn:4}})
  resolve('停一下');await f.settle()
  assert.deepEqual(sent,['dxbv1:a:3:passed:0:0'])
  assert.equal(player.listen().turn,4)
})


test('云端自动分句在停顿内识别，快结果仍给问句和半句留足续说时间',async()=>{
  for (const playing of [false,true]) {
    for (const [text,extra] of [['还有多久？',0],['先看日志。',12],['我想让你',32]]) {
      let calls=0
      const f=conversation({parallelASR:true,listen:()=>playing?{audible:true,text:'我在整理数据。'}:null,
        transcribe:async()=>{calls++;return text}})
      const feed=(n,v=0)=>{for(let i=0;i<n;i++) f.turn.frame(sample(v))}
      const early=playing?10:15, floor=(playing?15:22)+extra
      feed(28,.08);feed(early-1)
      assert.equal(calls,0)
      feed(1);await f.settle()
      assert.equal(calls,1)
      feed(floor-early-1)
      assert.deepEqual(f.sent,[])
      feed(1)
      assert.deepEqual(f.sent,[text])
      assert.equal(calls,1)
    }
  }
})

test('提前识别后改口，第一段只听，静音会丢掉等候中的片段',async()=>{
  const sent=[],words=['先点打开。','不，先别点。','不要投递。']
  const f=conversation({parallelASR:true,transcribe:async()=>words.shift(),send:async(...args)=>sent.push(args)})
  const feed=(n,v=0)=>{for(let i=0;i<n;i++) f.turn.frame(sample(v))}
  feed(25,.08);feed(15);await f.settle()
  assert.equal(f.state.phase,'在听下文')
  feed(20,.08);feed(36);await f.settle()
  assert.deepEqual(sent,[['先点打开。',true],['不，先别点。',false]])
  feed(20,.08);feed(15);await f.settle()
  f.turn.mute(true);f.turn.mute(false);feed(50)
  assert.equal(sent.length,2)
})

test('固定停顿和本机声纹检查沿用原边界，未匹配的片段不提前上传',async()=>{
  for(const settings of [{tuning:{pause:32}},{verify:async()=>false}]) {
    let uploads=0
    const f=conversation({parallelASR:true,...settings,transcribe:async()=>{uploads++;return '测试。'}})
    for(let i=0;i<20;i++) f.turn.frame(sample(.08))
    for(let i=0;i<31;i++) f.turn.frame(sample(0))
    await f.settle();assert.equal(uploads,0)
    f.turn.frame(sample(0))
    await f.settle();assert.equal(uploads,settings.verify?0:1)
  }
})

test('云端后文只提前合成一次，暂停不会抢播，打断会撤销还没播的声音',async t=>{
  const requests=[],players=[]
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    requests.push({text:JSON.parse(options.body).text,signal:options.signal})
    return new Response('audio')
  })
  const tts=createTTS({tts:'demo',voice:'',rate:1},'',{Audio:class {
    constructor(){players.push(this)}
    play(){this.starts=(this.starts||0)+1}
    pause(){}
  }})
  const p=client().voicePlayer({tts,enabled:()=>true,valid:()=>true,hearing:()=>false,update:()=>{}})
  for (const turn of [1,2]) {
    const id=p.requestId('r'+turn)
    p.stream('首句。',turn)
    p.receive('首句。后文。',{data:{turn}},id)
    assert.equal(requests.length,turn*2)
    await tick()
    assert.deepEqual(requests.slice(-2).map(r=>r.text),['首句。','后文。'])
    assert.equal(players.length,turn===1?1:3)
    p.control({action:'pause',turn},id)
    await tick()
    assert.equal(players.at(-1).starts,1)
    if (turn===1) {
      p.resume()
      players[0].onended()
      await tick()
      assert.equal(players.length,2)
      assert.equal(requests.length,2)
      players[1].onended()
    } else {
      p.interrupt()
      assert.equal(requests.at(-1).signal.aborted,true)
      players.at(-1).onended()
      await tick()
      assert.equal(players.length,3)
    }
  }
  p.clear()
})


test('云端长句换气时开始识别，后文继续说时不让前半句触发操作',async()=>{
  let calls=0
  const sent=[]
  const f=conversation({parallelASR:true,transcribe:async()=>++calls===1?'请帮我整理这些目录':'只列出名字，不修改。',send:async(...args)=>sent.push(args)})
  const feed=(n,v=0)=>{for(let i=0;i<n;i++)f.turn.frame(sample(v))}
  feed(160,.08);feed(7);assert.equal(calls,0)
  feed(1);await f.settle()
  assert.equal(calls,1)
  assert.deepEqual(sent,[])
  feed(26,.08);feed(40);await f.settle()
  assert.deepEqual(sent,[['请帮我整理这些目录',true],['只列出名字，不修改。',false]])
})

test('长句先合成自然分句，屏蔽未完条件和技术文本，定稿仅补剩余部分',()=>{
  let notify
  const snapshot={entries:[]},p=playback()
  client().observeVoiceReplies({getSnapshot:()=>snapshot,subscribe:fn=>{notify=fn}},p.player.receive,p.player.stream)
  const emit=(type,data)=>{snapshot.change={kind:'append',entries:[{event:{seq:1,type,data}}]};notify()}
  const begin=text=>{
    const rpcId=p.player.requestId('a')
    emit('user/message',{source:{kind:'user',rpcId}})
    emit('assistant/live-chunk',{turn:1,chunk:{type:'text-delta',text}})
  }
  begin('如果你打算在明天上午发布这个版本，我们')
  begin('请先看一下这个链接 https://example.org，后续')
  assert.equal(p.spoken.length,0)
  const head='刚才提交的两个检查任务都已完成，'
  begin(head+'接下')
  assert.deepEqual(p.spoken.map(x=>x.text),[head])
  emit('assistant/message',{turn:1,message:{content:[{type:'text',text:head+'接下来看结果。'}]}})
  p.spoken[0].onend()
  assert.deepEqual(p.spoken.map(x=>x.text),[head,'接下来看结果。'])
})

test('首句合成失败或提前挂断时取消并行中的后文，迟到结果不播放',async t=>{
  const requests=[]
  t.mock.method(globalThis,'fetch',(_,opts)=>new Promise(resolve=>requests.push({signal:opts.signal,resolve})))
  const tts=createTTS({tts:'demo',voice:'',rate:1},'',{Audio:class {constructor(){assert.fail('过期音频')}}})
  const p=client().voicePlayer({tts,enabled:()=>true,valid:()=>true,hearing:()=>false,update:()=>{}})
  for(const turn of [1,2]){
    const rpc=p.requestId('r'+turn)
    p.stream('第一句。',turn)
    p.receive('第一句。第二句。',{data:{turn}},rpc)
    assert.equal(requests.length,2*turn)
    if(turn===2)p.clear()
    requests.at(-2).resolve(new Response('',{status:502}))
    await tick()
    assert.equal(requests.at(-1).signal.aborted,true)
    requests.at(-1).resolve(new Response('late'))
    await tick()
    assert.ok(!tts.busy())
  }
})
