import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createApi, ROUTE_PREFIX } from '../src/bff.mjs'
import { preferences, createASR, createTTS, voices } from '../lib/speech.mjs'

async function serve(t, handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + server.address().port
}
async function fixture(t, ctx) {
  const dir = await mkdtemp(join(tmpdir(), 'dxb-speech-'))
  const api = createApi({ ctx, store: { dir }, service: {} })
  t.after(async () => { api.dispose(); await rm(dir, { recursive: true, force: true }) })
  const base = await serve(t, api.handler) + ROUTE_PREFIX
  return {
    base, dir, configure: data => writeFile(join(dir, 'speech.json'), JSON.stringify(data)),
    catalog: async () => (await fetch(base + '/speech/catalog')).json(),
  }
}

test('默认本地，音色只列本机服务，保留语速、中断和进度事件', async () => {
  assert.deepEqual(preferences(), { micMode:'near', asr:'', tts:'', language:'', localVoice:'', voice:'', rate:1, read:true })
  assert.equal(preferences({rate:4}).rate, 2)
  const list = [{ lang:'zh-CN', localService:false }, ...['a','b'].map(voiceURI => ({ lang:'zh-CN', localService:true, voiceURI }))]
  let utterance, offset, ended = false, stopped = false
  const speechSynthesis = { getVoices: () => list, speak: u => utterance=u, cancel: () => stopped=true }
  const host = { speechSynthesis, SpeechSynthesisUtterance: class {} }
  assert.equal(voices(speechSynthesis).length, 2)
  const tts = createTTS(preferences({localVoice:'b',rate:1.2}), '', host)
  tts.speak('测试', {boundary:i=>offset=i,end:()=>ended=true})
  assert.equal(utterance.voice, list[2])
  assert.equal(utterance.rate, 1.2)
  utterance.onboundary({charIndex:1})
  assert.equal(offset,1)
  tts.cancel()
  utterance.onend({type:'end'})
  assert.ok(stopped && !ended)
  const selection = {providerId:'sensevoice-local',language:'zh'}
  const asr = await createASR(preferences({tts:'other'}), {
    catalog:async()=>({value:{selection,maxAudioBytes:960044,maxDurationSeconds:30,providers:[
      {id:selection.providerId,location:'host-local',preparation:{phase:'ready'}}]}}),
    transcribe:async args=>({ok:true,value:{text:args.language+args.audioBase64}}),
  })
  assert.equal(await asr.transcribe('audio'),'zhaudio')
})

test('服务目录只公开必要字段，拒绝不安全地址、跨域写入和已更换的目标', async t => {
  const { configure,catalog,base } = await fixture(t)
  assert.deepEqual(await catalog(), {invalid:false})
  const module = await fetch(base+'/speech.mjs')
  assert.match(module.headers.get('content-type'),/javascript/)
  assert.match(await module.text(),/createASR/)
  for (const baseUrl of ['http://example.org/v1','https://user:pw@example.org/v1','https://example.org/?key=oops']) {
    await configure({asr:{baseUrl,model:'A'}})
    assert.deepEqual(await catalog(),{invalid:true})
  }
  await configure({asr:{baseUrl:'https://example.org/private/v1',model:'A',apiKey:'hidden'}})
  const first = await catalog()
  assert.doesNotMatch(JSON.stringify(first), /private|hidden/)
  await configure({asr:{baseUrl:'https://example.org/private/v1',model:'B'}})
  const payload = {method:'POST',body:JSON.stringify({id:first.asr.id})}
  assert.equal((await fetch(base+'/speech/asr',payload)).status,409)
  assert.equal((await fetch(base+'/speech/asr',{...payload,headers:{origin:'https://other.org'}})).status,403)
})

test('兼容服务经 DSH 转发 WAV 和 MP3，识别与合成使用独立模型、凭据和音色', async t => {
  const { configure,catalog,base } = await fixture(t)
  const seen = []
  const upstream = await serve(t,async(req,res)=>{
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    seen.push({url:req.url,key:req.headers.authorization,body:Buffer.concat(chunks).toString()})
    res.end(req.url.endsWith('/speech') ? 'mock mp3' : '{"text":"识别成功"}')
  })
  for (const kind of ['ASR','TTS']) {
    const name = 'DSH_BOTS_'+kind+'_API_KEY', old=process.env[name]
    process.env[name] = 'fake-'+kind
    t.after(()=>{if (old===undefined) delete process.env[name]; else process.env[name]=old})
  }
  await configure({asr:{baseUrl:upstream+'/a/v1/',model:'hear'},tts:{baseUrl:upstream+'/b/v1',model:'say',voice:'default'}})
  const catalogData = await catalog()
  assert.doesNotMatch(JSON.stringify(catalogData),/fake-/)
  const options = preferences({asr:catalogData.asr.id,tts:catalogData.tts.id,language:'zh',voice:'custom',rate:1.4})
  const asr = await createASR(options,null,base)
  const wav=Buffer.alloc(80)
  wav.write('RIFF....WAVE')
  assert.equal(await asr.transcribe(wav.toString('base64')),'识别成功')
  assert.equal(seen[0].key,'Bearer fake-ASR')
  assert.equal(seen[0].url,'/a/v1/audio/transcriptions')
  assert.match(seen[0].body,/name="language"\r\n\r\nzh/)
  assert.match(seen[0].body,/name="model"\r\n\r\nhear/)
  assert.match(seen[0].body,/RIFF....WAVE/)
  let audio, ended=false
  const tts = createTTS(options,base,{Audio:class {
    constructor(url) { this.url=url; audio=this }
    play() {}
    pause() { this.paused=true }
  }})
  await tts.speak('回复',{end:()=>ended=true,error:assert.fail})
  assert.equal(seen[1].key,'Bearer fake-TTS')
  assert.equal(seen[1].url,'/b/v1/audio/speech')
  assert.deepEqual(JSON.parse(seen[1].body),{input:'回复',model:'say',voice:'custom',speed:1.4,response_format:'mp3'})
  assert.equal(await (await fetch(audio.url)).text(),'mock mp3')
  audio.onended()
  assert.ok(ended && !tts.busy() && audio.paused)
  await assert.rejects(fetch(audio.url))
})

test('合成期间可暂停，恢复前不得出声，起播被再次暂停不会报错',async t=>{
  let attempts=0,started=0,reject
  t.mock.method(globalThis,'fetch',async()=>new Response('audio'))
  const tts=createTTS(preferences({tts:'test'}),'',{Audio:class {
    play(){if(++attempts===1)return new Promise((_,fail)=>{reject=fail})}
    pause(){reject?.(Error('paused'))}
  }})
  const done=tts.speak('测试',{start:()=>started++,end:assert.fail,error:assert.fail})
  assert.ok(tts.pause())
  await done
  assert.equal(attempts,0)
  tts.resume()
  assert.ok(tts.pause())
  tts.resume()
  await Promise.resolve()
  assert.equal(started,1)
  assert.equal(attempts,2)
  tts.cancel()
})

test('打断待合成的回复会取消请求，旧音频不能在下一轮播放',async t=>{
  let resolve, signal, played=false
  t.mock.method(globalThis,'fetch',(_url,opts)=>{signal=opts.signal;return new Promise(done=>resolve=done)})
  const tts=createTTS(preferences({tts:'test'}),'',{Audio:class { constructor(){played=true} }})
  const done=tts.speak('待播',{end:assert.fail,error:assert.fail})
  tts.cancel()
  assert.ok(signal.aborted)
  resolve(new Response('old'))
  await done
  assert.ok(!played && !tts.busy())
})

test('合成端被替换后拒绝交给新地址，用户仍可用本地识别', async t => {
  const { configure, catalog, base } = await fixture(t)
  await configure({tts:{baseUrl:'http://localhost:5555/v1',model:'A',voice:'one'}})
  const options = preferences({tts:(await catalog()).tts.id})
  await configure({tts:{baseUrl:'http://localhost:5556/v1',model:'A',voice:'one'}})
  let notice
  const tts = createTTS(options,base,{})
  await tts.speak('不应发给新地址',{end:assert.fail,error:message=>notice=message})
  assert.match(notice,/已变更/)
  assert.equal(tts.busy(),false)
  const asr = await createASR(options,{
    catalog:async()=>({maxAudioBytes:960044,maxDurationSeconds:30,selection:{providerId:'sensevoice-local'},
      providers:[{id:'sensevoice-local',location:'host-local',preparation:{phase:'ready'}}]}),
    transcribe:async()=>({ok:true,value:{text:'仍在听'}}),
  },base)
  assert.equal(await asr.transcribe('audio'),'仍在听')
})

test('桌面版自动选择云端时，Bots 的本地通话仍显式指定 SenseVoice', async () => {
  const selection = { mode:'auto',providerId:'deepseek-asr',language:'zh' }
  let request
  const local = await createASR(preferences(), {
    catalog:async()=>({value:{selection,maxDurationSeconds:30,maxAudioBytes:960044,providers:[
      {id:'deepseek-asr',location:'cloud',preparation:{phase:'ready'}},
      {id:'sensevoice-local',location:'host-local',preparation:{phase:'standby'}},
    ]}}),
    transcribe:async data=>{request=data;return {ok:true,value:{text:'离线'}}},
  })
  assert.equal(await local.transcribe('wav'),'离线')
  assert.deepEqual(request,{providerId:'sensevoice-local',language:'zh',audioBase64:'wav'})
})

const planConfig = {
  asr: { provider:'qwen-token-plan', model:'qwen-audio-3.0-asr-flash', default:true },
  tts: { provider:'qwen-token-plan', model:'qwen-audio-3.0-tts-plus', voice:'longanhuan_v3.6', default:true },
}

test('千问仅显式配置为默认时生效，保留已选本地和单独关闭朗读的偏好',async t=>{
  const {configure,catalog}=await fixture(t)
  await configure(planConfig)
  const services=await catalog()
  assert.equal(services.invalid,false)
  assert.equal(preferences({},services).asr,services.asr.id)
  assert.equal(preferences({},services).tts,services.tts.id)
  assert.equal(preferences({asr:'',tts:''},services).asr,'')
  assert.equal(preferences({asr:'',tts:''},services).tts,'')
  assert.equal(preferences({read:false},services).read,false)
  await configure({asr:{...planConfig.asr,default:false},tts:{...planConfig.tts,baseUrl:'https://example.org/v1'}})
  const changed=await catalog()
  assert.equal(changed.invalid,true)
  assert.equal(changed.tts,undefined)
  assert.equal(preferences({},changed).asr,'')
})

test('千问经 DSH 引用套餐凭据，识别 WAV，合成后仅向北京 OSS 发无鉴权 HTTPS 请求',async t=>{
  const seen=[]
  const {configure,catalog,base}=await fixture(t,{get(name){
    assert.equal(name,'credentials')
    return {resolve:async ref=>{
      if (ref==='DSH_BOTS_QWEN_PLAN_API_KEY') return undefined
      assert.equal(ref,'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY')
      return {value:'sk-sp-fixture'}
    }}
  }})
  await configure({...planConfig,useDshPlan:true})
  const services=await catalog()
  const send=globalThis.fetch
  let storage='http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/test.mp3?signed=1'
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if (String(url).startsWith(base)) return send(url,options)
    seen.push({url:String(url),...options})
    if (String(url).endsWith('/generation')) return Response.json({output:{text:'你好'}})
    if (String(url).endsWith('/SpeechSynthesizer')) return Response.json({output:{audio:{url:storage}}})
    return new Response('mp3')
  })
  const wav=Buffer.alloc(80)
  wav.write('RIFF....WAVE')
  const options=preferences({language:'zh'},services)
  const asr=await createASR(options,null,base)
  assert.equal(await asr.transcribe(wav.toString('base64')),'你好')
  assert.equal(seen[0].url,'https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation')
  const packet=JSON.parse(seen[0].body)
  assert.equal(packet.model,planConfig.asr.model)
  assert.deepEqual(packet.parameters,{format:'wav',sample_rate:16000,language_hints:['zh']})
  assert.equal(packet.input.messages[0].content[0].input_audio.data,'data:audio/wav;base64,'+wav.toString('base64'))
  const speak=()=>send(base+'/speech/tts',{method:'POST',body:JSON.stringify({id:services.tts.id,voice:'',text:'测试',rate:1.2})})
  assert.equal(await (await speak()).text(),'mp3')
  assert.equal(seen[1].url,'https://token-plan.maas.qianwenaiapi.com/api/v1/services/audio/tts/SpeechSynthesizer')
  assert.deepEqual(JSON.parse(seen[1].body).input,{format:'mp3',sample_rate:24000,text:'测试',rate:1.2,voice:'longanhuan_v3.6'})
  assert.equal(seen[0].headers.Authorization,'Bearer sk-sp-fixture')
  assert.equal(seen[1].headers.Authorization,'Bearer sk-sp-fixture')
  assert.equal(seen[2].url,storage.replace('http:','https:'))
  assert.equal(seen[2].headers,undefined)
  assert.ok(seen.every(x=>x.redirect==='error'))
  storage='https://example.org/evil'
  assert.equal((await speak()).status,502)
  assert.equal(seen.length,4)
  assert.doesNotMatch(JSON.stringify(services),/sk-sp|signed=/)
})

test('默认千问时可以单独切换本机 Kokoro，回环请求不带云服务密钥',async t=>{
  const old=process.env.DSH_BOTS_TTS_API_KEY
  process.env.DSH_BOTS_TTS_API_KEY='fake-cloud-only'
  t.after(()=>{if(old==null)delete process.env.DSH_BOTS_TTS_API_KEY;else process.env.DSH_BOTS_TTS_API_KEY=old})
  const {configure,catalog,base}=await fixture(t)
  let auth='not-called'
  const local=await serve(t,(req,res)=>{auth=req.headers.authorization;req.resume();res.end('test-audio')})
  const localTts={model:'Kokoro',baseUrl:local+'/v1',voice:'zf_005'}
  await configure({...planConfig,localTts})
  const services=await catalog()
  assert.equal(preferences({},services).tts,services.tts.id)
  const opts=preferences({tts:services.localTts.id},services)
  assert.equal(opts.asr,services.asr.id)
  const res=await fetch(base+'/speech/tts',{method:'POST',body:JSON.stringify({id:opts.tts,text:'测试',rate:1,voice:''})})
  assert.equal(await res.text(),'test-audio')
  assert.equal(auth,undefined)
  await configure({...planConfig,localTts:{...localTts,baseUrl:'https://example.org'}})
  assert.equal((await catalog()).invalid,true)
})

function settingsFixture(t) {
  const keys=new Map([['QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY','sk-sp-example']])
  return fixture(t,{get:()=>({
    resolve:async ref=>keys.has(ref)?{value:keys.get(ref)}:undefined,
    set:async(ref,value)=>keys.set(ref,value),
  })}).then(f=>({
    ...f,keys,
    settings:async()=> (await fetch(f.base+'/speech/settings')).json(),
    post:(data,path='settings',headers={})=>fetch(f.base+'/speech/'+path,{
      method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(data),
    }),
  }))
}

test('语音设置保存并应用千问默认音色，设备可改回本地，旧页面不能覆盖新配置',async t=>{
  const f=await settingsFixture(t)
  const draft=await f.settings()
  assert.equal(draft.asr.service,'local')
  assert.equal(draft.tts.service,'local')
  assert.equal(draft.planReady,false)
  assert.equal(draft.useDshPlan,false)
  draft.useDshPlan=true
  const entries=await (await fetch(f.base+'/speech/voices')).json()
  const id='qwen-audio-3.0-tts-plus-longtongjunfeng'
  assert.equal(entries.find(v=>v[0]===id)[1],'龙彤珺凤')
  assert.equal(new Set(entries.map(x=>x[0])).size,entries.length)
  draft.asr.service=draft.tts.service='qwen'
  draft.tts.planVoice=id
  assert.equal((await f.post(draft)).status,200)
  const services=await f.catalog()
  assert.equal(services.tts.voice,id)
  assert.equal(preferences({},services).asr,services.asr.id)
  assert.equal(preferences({},services).tts,services.tts.id)
  assert.equal((await f.post(draft)).status,400)
  const next=await f.settings()
  next.tts.service='local'
  assert.equal((await f.post(next)).status,200)
  assert.equal(preferences({},await f.catalog()).tts,'')
  assert.equal((await f.settings()).tts.planVoice,id)
  assert.equal((await f.settings()).asr.service,'qwen')
  assert.equal((await f.post(next,'settings',{'x-forwarded-for':'203.0.113.1'})).status,403)
  assert.equal((await f.post(next,'settings',{origin:'https://elsewhere.example'})).status,403)
})

test('兼容服务使用主机凭据，试听不保存，修改地址不带上旧密钥',async t=>{
  const f=await settingsFixture(t)
  const calls=[]
  const server=await serve(t,async(req,res)=>{
    const chunks=[]
    for await (const chunk of req) chunks.push(chunk)
    calls.push({url:req.url,auth:req.headers.authorization,body:JSON.parse(Buffer.concat(chunks))})
    res.end('mp3')
  })
  const first=await f.settings()
  first.tts={service:'compatible',baseUrl:server+'/v1',model:'demo-tts',voice:'test',key:'fake-secret'}
  const sample=await f.post({...first,rate:1.3},'preview')
  assert.equal(await sample.text(),'mp3')
  assert.equal(calls[0].auth,'Bearer fake-secret')
  assert.equal(calls[0].body.speed,1.3)
  assert.equal((await f.settings()).revision,first.revision)
  assert.equal(f.keys.size,1)
  assert.equal((await f.post(first)).status,200)
  const next=await f.settings()
  const {readFile}=await import('node:fs/promises')
  assert.doesNotMatch(JSON.stringify(next)+await readFile(join(f.dir,'speech.json'),'utf8'),/fake-secret|sk-sp-example/)
  assert.equal(next.tts.hasKey,true)
  assert.equal((await f.post({...next,rate:1},'preview')).status,200)
  assert.equal(calls[1].auth,'Bearer fake-secret')
  next.tts.baseUrl=server+'/new'
  assert.equal((await f.post({...next,rate:1},'preview')).status,200)
  assert.equal(calls[2].auth,undefined)
  next.tts.baseUrl='http://example.org/v1'
  assert.equal((await f.post(next)).status,400)
  assert.equal((await f.settings()).revision,next.revision)
  next.tts.service='qwen'
  next.useDshPlan=true
  assert.equal((await f.post(next)).status,200)
  const again=await f.settings()
  assert.equal(again.tts.baseUrl,server+'/v1')
  assert.equal(again.tts.hasKey,true)
})

test('设置页不改写 DSH 主模型密钥，缺少可写凭据服务时拒绝保存明文',async t=>{
  const f=await settingsFixture(t)
  const data=await f.settings()
  data.tts.service='qwen'
  data.planKey='invalid'
  assert.equal((await f.post(data)).status,400)
  data.planKey='sk-sp-bots'
  assert.equal((await f.post(data)).status,200)
  assert.equal(f.keys.get('DSH_BOTS_QWEN_PLAN_API_KEY'),'sk-sp-bots')
  assert.equal(f.keys.get('QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY'),'sk-sp-example')
  const missing=await fixture(t)
  const draft=await (await fetch(missing.base+'/speech/settings')).json()
  draft.asr={service:'compatible',baseUrl:'https://example.org/v1',model:'test',key:'test-secret'}
  const res=await fetch(missing.base+'/speech/settings',{method:'POST',body:JSON.stringify(draft),headers:{'content-type':'application/json'}})
  assert.equal(res.status,400)
  assert.equal((await missing.catalog()).asr,undefined)
})

test('千问默认不读取个人凭据，试听和通话均需明确授权，专用凭据失效也不回退',async t=>{
  const f=await settingsFixture(t)
  await f.configure(planConfig)
  const send=globalThis.fetch, calls=[]
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if (String(url).startsWith(f.base)) return send(url,options)
    calls.push(options.headers.Authorization)
    return new Response('mock',{status:403})
  })
  const draft=await f.settings()
  const {tts}=await f.catalog()
  const call=()=>f.post({id:tts.id,text:'测试',voice:'',rate:1},'tts')
  assert.equal(draft.useDshPlan,false)
  assert.equal(draft.planReady,false)
  assert.equal((await f.post(draft)).status,400)
  assert.match(await (await f.post({...draft,rate:1},'preview')).text(),/语音专用/)
  assert.equal((await call()).status,502)
  assert.deepEqual(calls,[])
  await f.post({...draft,rate:1,useDshPlan:true},'preview')
  assert.equal((await f.settings()).useDshPlan,false)
  await call()
  assert.deepEqual(calls,['Bearer sk-sp-example'])
  draft.useDshPlan=true
  assert.equal((await f.post(draft)).status,200)
  await call()
  const dedicated=await f.settings()
  assert.equal(dedicated.useDshPlan,true)
  dedicated.useDshPlan=false
  dedicated.planKey='sk-sp-dedicated'
  assert.equal((await f.post(dedicated)).status,200)
  await call()
  f.keys.delete('DSH_BOTS_QWEN_PLAN_API_KEY')
  await call()
  assert.deepEqual(calls,['Bearer sk-sp-example','Bearer sk-sp-example','Bearer sk-sp-dedicated'])
  assert.equal((await f.settings()).useDshPlan,false)
})

test('兼容识别和合成使用同一地址时仍各自保存密钥，不向客户端返回密钥',async t=>{
  const f=await settingsFixture(t), data=await f.settings()
  const baseUrl='https://example.org/v1'
  data.asr={service:'compatible',baseUrl,model:'asr',key:'asr-fixture'}
  data.tts={service:'compatible',baseUrl,model:'tts',voice:'demo',key:'tts-fixture'}
  assert.equal((await f.post(data)).status,200)
  const stored=await f.settings()
  assert.ok(stored.asr.hasKey && stored.tts.hasKey)
  assert.doesNotMatch(JSON.stringify(stored),/asr-fixture|tts-fixture/)
  assert.equal([...f.keys].find(([key])=>key.startsWith('DSH_BOTS_ASR_'))[1],'asr-fixture')
  assert.equal([...f.keys].find(([key])=>key.startsWith('DSH_BOTS_TTS_'))[1],'tts-fixture')
})

test('收音选项仅保留支持的模式，主机模型未装或请求来自网关时不能比对',async t=>{
  assert.equal(preferences({micMode:'normal'}).micMode,'normal')
  assert.equal(preferences({micMode:'speaker'}).micMode,'speaker')
  assert.equal(preferences({micMode:'invalid'}).micMode,'near')
  const f=await settingsFixture(t)
  assert.deepEqual(await (await fetch(f.base+'/speech/speaker')).json(),{available:false})
  const packet={audioBase64:'invalid'}
  assert.equal((await f.post(packet,'speaker')).status,400)
  assert.equal((await f.post(packet,'speaker',{'x-forwarded-for':'203.0.113.1'})).status,403)
  assert.equal((await f.post(packet,'speaker',{origin:'https://elsewhere.example'})).status,403)
})

import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { nativeSpeechEndpoint } from '../src/speech.mjs'
import { voiceProtocol,createVoiceRelay } from '../src/realtime/voice-front.mjs'
import { createPCMPlayer,nativeCall } from '../lib/native-voice.mjs'

function conversationPort(mode,invoke) {
  const records=[],sent=[],display=[],ctrl=new AbortController()
  const port={context:'isolated',tools:[{name:'dsh_work',description:'task',parameters:{type:'object'}},{name:'dsh_status',description:'status',parameters:{type:'object'}}],
    record:(role,text)=>records.push({role,text}),invoke}
  const session=voiceProtocol({mode,port,send:e=>sent.push(e),emit:e=>display.push(e),fail:assert.fail,signal:ctrl.signal})
  session.start();session.accept({type:'session.updated'})
  return {session,records,sent,display,ctrl}
}

test('Realtime Plus 语义轮次、临时字幕、流式 PCM 和工具结果严格归属本次响应',async()=>{
  const calls=[]
  const {session,records,sent,display}=conversationPort('realtime',async(...args)=>{calls.push(args);return '真实结果'})
  assert.equal(sent[0].session.turn_detection.type,'smart_turn_v2')
  assert.equal(sent[0].session.tools[0].function.name,'dsh_work')
  session.input('YWJj')
  assert.equal(sent.at(-1).type,'input_audio_buffer.append')
  session.accept({type:'input_audio_buffer.speech_started'})
  session.accept({type:'conversation.item.input_audio_transcription.delta',text:'请查',stash:'看'})
  assert.equal(display.at(-1).text,'请查看')
  assert.equal(records.length,0)
  session.accept({type:'input_audio_buffer.speech_stopped'})
  session.accept({type:'conversation.item.input_audio_transcription.completed',transcript:'请查工作。'})
  const item={type:'function_call',call_id:'c1',name:'dsh_work',arguments:'{"request":"工作"}',status:'completed'}
  session.accept({type:'response.output_item.added',item})
  session.accept({type:'response.output_item.done',item})
  await tick()
  assert.equal(calls.length,1)
  assert.equal(calls[0][2],'请查工作。')
  assert.ok(!sent.some(e=>e.type==='response.create'))
  session.accept({type:'response.done',response:{output:[item]}})
  assert.equal(sent.at(-2).item.call_id,'c1')
  assert.equal(sent.at(-1).type,'response.create')
  session.accept({type:'response.audio.delta',delta:'aGVsbG8='})
  assert.equal(display.at(-1).type,'audio')
  session.accept({type:'response.audio_transcript.delta',delta:'查完了'})
  session.accept({type:'response.audio_transcript.done',transcript:'查完了。'})
  session.accept({type:'response.done'})
  assert.deepEqual(records,[{role:'user',text:'请查工作。'},{role:'assistant',text:'查完了。'}])
  session.close()
})

test('Live 20ms 帧、前台函数、Client 委派和结果关联，后台等待期间仍可收发音频',async()=>{
  const jobs=[]
  const {session,records,sent,display,ctrl}=conversationPort('live',(...args)=>new Promise(r=>jobs.push({args,r})))
  assert.equal(sent[0].session.model,'qwen-audio-4.0-realtime-preview')
  assert.equal(sent[0].session.turn_detection.type,'duplex')
  assert.equal(sent[0].session.delegation.type,'client')
  assert.deepEqual(sent[0].session.tools.map(t=>t.name),['dsh_status'])
  session.accept({type:'session.input_transcript.delta',delta:'只查'})
  session.accept({type:'session.input_transcript.delta',delta:'进度'})
  const e={type:'session.delegation.created',event_id:'e1',delegation_id:'a',summary:'查进度'}
  session.accept(e);session.accept(e)
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].args[2],'只查进度')
  session.input(Buffer.alloc(2560).toString('base64'))
  assert.equal(sent.filter(e=>e.type==='session.input_audio.append').length,4)
  session.accept({type:'session.output_audio.delta',delta:'AA=='})
  assert.equal(display.at(-1).type,'audio')
  jobs[0].r('已交给 DSH 处理')
  await tick()
  assert.equal(sent.at(-1).type,'session.thinking.append')
  session.notify('已完成','a')
  assert.equal(sent.at(-1).type,'session.commentary.append')
  assert.equal(sent.at(-1).delegation_id,'a')
  session.accept({type:'session.output_transcript.delta',delta:'处理好了。'})
  session.accept({type:'session.event',event:{type:'response.output_item.added',item:{type:'function_call',name:'dsh_status',status:'completed',call_id:'call2',arguments:'{}'}}})
  jobs[1].r('新结果')
  await tick()
  assert.equal(sent.at(-1).type,'session.item.create')
  assert.equal(sent.at(-1).item.call_id,'call2')
  session.close()
  ctrl.abort()
  assert.deepEqual(records.map(r=>r.text),['只查进度','处理好了。'])
  const count=sent.length
  session.notify('过期','a');session.input('AA==')
  assert.equal(sent.length,count)
})

test('Audio Live 密钥按工作空间隔离，不能复用套餐，设备保存独立模式和音色',async t=>{
  const f=await settingsFixture(t)
  const config=await f.settings()
  const credentials={resolve:async key=>({value:f.keys.get(key)})}
  await assert.rejects(nativeSpeechEndpoint(f.dir,credentials,'realtime'))
  await assert.rejects(nativeSpeechEndpoint(f.dir,credentials,'live'))
  config.liveWorkspace='test-space'
  config.liveKey='sk-sp-invalid'
  assert.equal((await f.post(config)).status,400)
  config.liveKey='sk-live-private'
  config.nativePlan=true;config.useDshPlan=true
  assert.equal((await f.post(config)).status,200)
  const latest=await f.settings()
  assert.equal(latest.liveReady,true)
  assert.doesNotMatch(JSON.stringify(latest),/sk-live-private|sk-sp-example/)
  assert.equal((await nativeSpeechEndpoint(f.dir,credentials,'live')).key,'sk-live-private')
  assert.equal((await nativeSpeechEndpoint(f.dir,credentials,'realtime')).key,'sk-sp-example')
  assert.equal((await f.post({...latest,liveWorkspace:'other-space'})).status,200)
  await assert.rejects(nativeSpeechEndpoint(f.dir,credentials,'live'))
  assert.equal(preferences({front:'live',nativeVoice:'zhixia'}).nativeVoice,'zhixia')
  assert.equal(preferences({front:'live'}).front,'live')
  assert.equal(preferences({front:'unknown'}).front,undefined)
  assert.equal((await f.post({},'call',{'x-forwarded-for':'1.2.3.4'})).status,403)
  assert.equal((await f.post({token:'wrong'},'frames')).status,409)
})

test('私有音频响应流拒绝其他通话的帧、乱序帧和静音后的采集，结束立即释放连接',async t=>{
  const f=await settingsFixture(t)
  await f.post({...await f.settings(),nativePlan:true,useDshPlan:true})
  const socket=new EventEmitter(),out=[],events=[]
  Object.assign(socket,{readyState:1,send:data=>out.push(JSON.parse(data)),terminate:()=>{socket.ended=true}})
  let signal
  const agent={async attachVoice(front){signal=front.signal;return {context:'',tools:[],record(){}}}}
  const relay=createVoiceRelay({dir:f.dir,credentials:()=>({resolve:async k=>({value:f.keys.get(k)})}),
    agentFor:()=>agent,connect:()=>socket})
  t.after(()=>relay.dispose())
  const res=Object.assign(new EventEmitter(),{writeHead(){},write:raw=>events.push(JSON.parse(raw)),end(){}})
  await relay.open({mode:'realtime',conversationId:'rt'},res)
  socket.emit('open')
  socket.emit('message','{"type":"session.updated"}')
  const token=events[0].token,audio=Buffer.alloc(640).toString('base64')
  assert.ok(token)
  assert.equal(relay.input({token:'other',seq:0,audio}),false)
  assert.equal(relay.input({token,seq:0,audio}),true)
  relay.input({token,seq:1,muted:true})
  relay.input({token,seq:2,audio})
  assert.equal(out.filter(e=>e.type==='input_audio_buffer.append').length,1)
  assert.doesNotMatch(JSON.stringify(events),/sk-sp-example/)
  assert.equal(relay.input({token,seq:5,audio}),false)
  assert.ok(socket.ended && signal.aborted)
  assert.equal(relay.input({token,seq:3,audio}),false)
})

test('原生音频按 PCM16 小端解码、顺序播放，清空后不残留，指定说话人拒绝原生上传',async()=>{
  const chunks=[],nodes=[]
  const player=createPCMPlayer({currentTime:1,destination:{},
    createBuffer(_,n,hz){assert.equal(hz,24000);const buffer=new Float32Array(n);chunks.push(buffer);return {getChannelData:()=>buffer}},
    createBufferSource(){const node={connect(){},disconnect(){},start(t){this.at=t},stop(){this.stopped=true}};nodes.push(node);return node}
  },()=>{})
  const pcm=Buffer.from([0,128,0,64]).toString('base64')
  player.play(pcm);player.play(pcm)
  assert.deepEqual([...chunks[0]],[-1,.5])
  assert.ok(nodes[1].at>nodes[0].at)
  player.clear()
  assert.ok(nodes.every(node=>node.stopped))
  await assert.rejects(nativeCall({signal:new AbortController().signal,options:{micMode:'speaker'}}),/声纹/)
})

test('原生通话只处理明确挂断与停止朗读，控制词不触发任务或误删后续语音',async()=>{
  const {session,display,records}=conversationPort('realtime',assert.fail)
  const user=transcript=>session.accept({type:'conversation.item.input_audio_transcription.completed',transcript})
  user('停止朗读。')
  assert.equal(display.at(-1).type,'silence')
  session.accept({type:'response.audio.delta',delta:'YQ=='})
  assert.equal(display.at(-1).type,'silence')
  user('我还没打算挂断。')
  assert.equal(records.length,1)
  user('挂断电话。')
  assert.equal(display.at(-1).type,'hangup')
  session.close()
})


test('同一轮换调用 ID 不重复派发，下一轮仍能明确重提',async()=>{
  const calls=[]
  const {session}=conversationPort('realtime',(...args)=>{calls.push(args);return '已提交'})
  const say=()=>session.accept({type:'conversation.item.input_audio_transcription.completed',transcript:'帮我核对'})
  const work=call_id=>session.accept({type:'response.output_item.done',item:{type:'function_call',call_id,name:'dsh_work',arguments:'{"request":"核对"}'}})
  say()
  work('a');work('b')
  await tick()
  assert.equal(calls.length,1)
  say()
  work('c')
  await tick()
  assert.equal(calls.length,2)
  session.close()
})


test('MP3 首块先交给客户端，尾包按序到达，打断会关闭上游请求',{timeout:8000},async t=>{
  const {configure,catalog,base}=await fixture(t)
  const head=Buffer.from([0xff,0xfb,0x90,0x00])
  let pending,closed
  const upstream=await serve(t,(req,res)=>{
    req.resume()
    pending=res
    closed=new Promise(resolve=>res.once('close',resolve))
    res.write(head)
  })
  await configure({tts:{baseUrl:upstream+'/v1',model:'speak',voice:'one'}})
  const {tts}=await catalog()
  const open=()=>fetch(base+'/speech/tts',{method:'POST',signal:AbortSignal.timeout(3000),
    body:JSON.stringify({id:tts.id,voice:'',text:'你好。',rate:1})})
  const res=await open()
  assert.equal(res.headers.get('x-dsh-stream'),'mp3')
  const reader=res.body.getReader()
  assert.deepEqual(Buffer.from((await reader.read()).value),head)
  pending.end('tail')
  assert.equal(Buffer.from((await reader.read()).value).toString(),'tail')
  assert.equal((await reader.read()).done,true)
  const next=await open()
  await next.body.cancel()
  await closed
  assert.ok(pending.destroyed)
})


test('短句只在同一次通话内复用完整播放的音频，打断、清理或新通话不能复用',async t=>{
  let calls=0,playing
  const host={Audio:class {constructor(){playing=this}play(){}pause(){}}}
  t.mock.method(globalThis,'fetch',async()=>{calls++;return new Response('audio')})
  const newPlayer=()=>createTTS({tts:'mock',rate:1,voice:'one',reuseSpeech:true},'',host)
  const events={end(){},error:assert.fail}
  const player=newPlayer()
  await player.speak('测试。',events)
  player.cancel()
  await player.speak('测试。',events)
  playing.onended()
  await player.speak('测试。',events)
  playing.onended()
  assert.equal(calls,2)
  await player.speak('不同的回复。',events)
  playing.onended()
  assert.equal(calls,3)
  player.clearCache()
  await player.speak('测试。',events)
  playing.onended()
  await newPlayer().speak('测试。',events)
  playing.onended()
  assert.equal(calls,5)
})


test('渐进播放不等尾包，取消释放播放器，下一段不接收迟到的声音',async t=>{
  const marks=[],signals=[],chunks=[],audios=[]
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    signals.push(opts.signal)
    const body=new ReadableStream({start(c){chunks.push(c);c.enqueue(Uint8Array.of(1))}})
    return new Response(body,{headers:{'x-dsh-stream':'mp3'}})
  })
  t.mock.method(URL,'createObjectURL',()=> 'blob:audio')
  t.mock.method(URL,'revokeObjectURL',url=>marks.push('release'))
  class MediaSource extends EventTarget {
    static isTypeSupported(mime){return mime==='audio/mpeg'}
    readyState='open'
    addSourceBuffer(){
      const b=new EventTarget()
      b.appendBuffer=bytes=>{marks.push(bytes[0]);queueMicrotask(()=>b.dispatchEvent(new Event('updateend')))}
      return b
    }
    endOfStream(){marks.push('eos');this.readyState='ended'}
  }
  const player=createTTS({tts:'demo',rate:1,voice:''},'',{MediaSource,Audio:class {
    constructor(){audios.push(this)}
    play(){marks.push('play')}
    pause(){marks.push('pause')}
  }})
  const events={error:assert.fail,end:()=>marks.push('end')}
  const turn=()=>new Promise(r=>setImmediate(r))
  await player.speak('第一句。',events)
  await turn()
  assert.ok(marks.includes(1) && marks.includes('play') && !marks.includes('eos'))
  player.cancel()
  assert.ok(signals[0].aborted)
  await player.speak('第二句。',events)
  chunks[0].enqueue(Uint8Array.of(2));chunks[0].close()
  chunks[1].enqueue(Uint8Array.of(3));chunks[1].close()
  await turn()
  audios[0].onended()
  assert.ok(player.busy())
  audios[1].onended()
  assert.deepEqual(marks.filter(Number.isInteger),[1,1,3])
  assert.equal(marks.filter(m=>m==='eos').length,1)
  assert.equal(marks.filter(m=>m==='end').length,1)
  assert.equal(marks.filter(m=>m==='release').length,2)
})
