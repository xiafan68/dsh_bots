// Native calls keep capture and playback independent. Only the DSH host
// knows provider credentials. No transcript is sent through session.prompt.
export function createPCMPlayer(context,onPlaying) {
  const nodes=new Set()
  let end=0
  function clear() {
    for(const node of nodes) {node.onended=null;node.stop();node.disconnect()}
    end=0
    if(nodes.size) onPlaying(false)
    nodes.clear()
  }
  return {clear,play(encoded) {
    const bytes=atob(encoded)
    if (!bytes.length || bytes.length%2 || bytes.length>512000) throw Error('无效的云端音频。')
    const audio=context.createBuffer(1,bytes.length/2,24000)
    const samples=audio.getChannelData(0)
    for(let i=0;i<samples.length;i++) samples[i]=((bytes.charCodeAt(i*2)|(bytes.charCodeAt(i*2+1)<<8))<<16>>16)/32768
    const node=context.createBufferSource()
    node.buffer=audio
    node.connect(context.destination)
    if(end-context.currentTime>30) throw Error('播放积压过多，请重新接通。')
    const start=Math.max(context.currentTime+.015,end)
    node.onended=()=>{node.disconnect();nodes.delete(node);if(!nodes.size)onPlaying(false)}
    if (!nodes.size) onPlaying(true)
    nodes.add(node)
    node.start(start)
    end=start+samples.length/24000
  }}
}

function encode(frames) {
  let binary=''
  for (const frame of frames) for (const value of frame) {
    const x=Math.round(Math.max(-1,Math.min(1,value))*32767)
    binary+=String.fromCharCode(x&255,(x>>8)&255)
  }
  return btoa(binary)
}

export async function nativeCall({id,options,api,signal,capture,valid,update,trace,stop,enabled,tuning}) {
  signal.throwIfAborted()
  if (options.micMode==='speaker') throw Error('指定说话人需要先在本机比对声纹，请使用组合模式。')
  const context=new AudioContext({sampleRate:24000})
  const sources=createPCMPlayer(context,playing=>{if(valid())update({speaking:playing})})
  let token,seq=0,track,muted=false,skipping=false,pending=false,heartbeat
  const frames=[],outbox=[]
  const headers={'content-type':'application/json'}
  const url=api+'/speech/frames'
  async function drain() {
    if(pending || !token || !valid())return
    pending=true
    try {
      while(outbox.length && valid()) {
        const body=outbox.shift()
        const res=await fetch(url,{method:'POST',headers,body:JSON.stringify({token,seq:seq++,...body}),signal})
        if(!res.ok) throw Error()
        await res.text()
      }
    } catch {if(valid())stop('语音上行失败，已停止收音。')}
    finally {pending=false}
  }
  function push(body) {
    if(outbox.length>=20) return stop('上行延时过高，已中止通话以避免发送过期语音。')
    outbox.push(body)
    void drain()
  }
  signal.addEventListener('abort',()=>{
    clearInterval(heartbeat)
    frames.length=outbox.length=0
    sources.clear()
    context.close().catch(()=>{})
    if(token)void fetch(url,{method:'POST',headers,keepalive:true,body:JSON.stringify({token,close:true})}).catch(()=>{})
  },{once:true})
  await context.resume()
  signal.throwIfAborted()
  await capture(signal,samples=>{
    if(!valid() || !token || muted)return
    let power=0
    for(const n of samples)power+=n*n
    tuning?.meter?.(Math.sqrt(power/samples.length),0)
    frames.push(samples)
    if(frames.length===4)push({audio:encode(frames.splice(0))})
  },()=>stop('麦克风已断开。'),device=>{track=device},options.micMode==='near')
  signal.throwIfAborted()
  update({phase:'正在连接千问'})
  const response=await fetch(api+'/speech/call',{method:'POST',headers,signal,
    body:JSON.stringify({conversationId:id,mode:options.front,voice:options.nativeVoice})})
  if(!response.ok)throw Error((await response.json().catch(()=>null))?.error || '无法开启原生语音。')
  const reader=response.body.getReader(),decoder=new TextDecoder()
  function receive(event) {
    if(!valid())return
    if(event.type==='error')return stop(event.error)
    if(event.type==='hangup')return stop()
    if(event.type==='silence'){skipping=true;sources.clear();return}
    if(event.type==='ready') {
      token=event.token
      trace('通话','原生语音已接通 · '+event.model)
      update({connectedAt:Date.now(),phase:'聆听中',native:options.front})
      heartbeat=setInterval(()=>{if(muted&&valid())push({keepalive:true})},5000)
    }
    if(event.type==='cut') {sources.clear();skipping=false}
    if(event.type==='audio' && enabled() && !skipping)sources.play(event.audio)
    if(event.type==='caption') {
      if(event.role==='user')skipping=false
      update({caption:event.text,captionRole:event.role,phase:muted?'麦克风已静音':event.role==='user'?'在听':'聆听中'})
    }
    if(event.type==='transcript') {
      if(event.role==='user')skipping=false
      update({caption:'',phase:muted?'麦克风已静音':'聆听中'})
    }
    if(event.type==='work')trace('工作',event.active?'收到工作请求':'已返回处理状态')
  }
  async function read() {
    let buffer=''
    try {
      while(valid()) {
        const {value,done}=await reader.read()
        if(done)break
        buffer+=decoder.decode(value,{stream:true})
        const lines=buffer.split('\n')
        buffer=lines.pop()
        if(buffer.length>1500000)throw Error()
        for(const line of lines)if(line)receive(JSON.parse(line))
      }
    } catch {} finally {if(!signal.aborted)stop('语音连接中断，已停止收音。')}
  }
  void read()
  return {
    clear:sources.clear,
    interrupt(){skipping=true;sources.clear()},
    mute(value) {
      if(muted===value || signal.aborted)return
      muted=value
      if(track)track.enabled=!value
      frames.length=outbox.length=0
      push({muted})
      update({muted,caption:'',phase:muted?'麦克风已静音':'聆听中'})
    },
  }
}
