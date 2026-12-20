const setup = '请在 DSH 插件管理启用「语音输入」，选择并准备本地 SenseVoice。'
const field = (s, max) => typeof s === 'string' ? s.slice(0, max) : ''

export function preferences(input, catalog) {
  // An explicit local selection is stored as ''. Only an unset preference
  // inherits the host's opt-in Token Plan default.
  function selected(kind) {
    if (input?.[kind] !== undefined) return field(input[kind], 64)
    const service = catalog?.[kind]
    return service?.default === true ? field(service.id, 64) : ''
  }
  return {
    ...(['realtime','live'].includes(input?.front) && {front:input.front}),
    ...(input?.nativeVoice && {nativeVoice:field(input.nativeVoice,64)}),
    micMode: ['normal','speaker'].includes(input?.micMode) ? input.micMode : 'near',
    asr: selected('asr'),
    tts: selected('tts'),
    language: /^[a-z]{2}$/.test(input?.language) ? input.language : '',
    localVoice: field(input?.localVoice, 512),
    voice: field(input?.voice, 128),
    rate: Number.isFinite(input?.rate) ? Math.max(.5, Math.min(2, input.rate)) : 1,
    read: input?.read !== false,
  }
}

export function voiceCatalog(catalog) {
  // DSH's automatic selection can point to a cloud provider. The Bots local
  // option always pins the provider, including when DSH changes its default.
  const provider = catalog?.providers?.find(p => p.id === 'sensevoice-local')
  if (provider?.location !== 'host-local' ||
      !['ready','standby','waking'].includes(provider.preparation?.phase)) throw Error(setup)
  const frames = Math.min(1500, Math.floor(catalog.maxDurationSeconds * 50), Math.floor((catalog.maxAudioBytes - 44) / 640))
  if (!(frames >= 50)) throw Error('语音服务允许的录音太短。')
  const language = catalog.selection?.language || 'auto'
  return { selection: { providerId: provider.id, language }, frames }
}

class ServiceChanged extends Error {}
class SpeechRequestError extends Error {}

async function request(api, kind, body, signal) {
  const response = await fetch(api + '/speech/' + kind, {
    method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (response.status === 409) throw new ServiceChanged()
  if (!response.ok) {
    const detail = await response.json().catch(()=>null)
    throw new SpeechRequestError(typeof detail?.error === 'string' ? detail.error : '语音服务请求失败，请检查主机配置。')
  }
  return response
}

export async function createASR(options, remote, api) {
  if (options.asr) {
    const { language } = options
    return {
      language, frames: 1500,
      async transcribe(audioBase64, signal) {
        const response = await request(api, 'asr', { id: options.asr, audioBase64, language }, signal)
        return (await response.json()).text
      },
    }
  }
  if (!remote) throw Error(setup)
  const catalog = await remote.catalog()
  const { selection, frames } = voiceCatalog(catalog?.value ?? catalog)
  return {
    frames, language: selection.language,
    async transcribe(audioBase64, signal) {
      const reply = await remote.transcribe({ ...selection, audioBase64 }, signal)
      if (!reply.ok) throw Error(setup)
      return reply.value.text
    },
  }
}

export function voices(synth = window.speechSynthesis) {
  return (synth?.getVoices() || []).filter(v => v.localService)
}

export function createTTS(options, api, host = window) {
  if (options.tts) return audioPlayer(options, api, host)
  const synth = host.speechSynthesis
  synth?.getVoices()
  let current, paused=false
  return {
    pause() {
      if (!current || !synth.pause || !synth.resume) return false
      synth.pause()
      paused=true
      return true
    },
    resume() {
      if (!paused) return
      paused=false
      synth.resume()
    },
    busy: () => !!(synth?.speaking || synth?.pending),
    speak(text, events) {
      const list = voices(synth)
      const voice = options.localVoice ? list.find(v => v.voiceURI === options.localVoice) :
        list.find(v => /^zh(?:-|_)/i.test(v.lang))
      if (!voice) return events.error('没有可用的本地音色，请在语音选项中重新选择。')
      const next = new host.SpeechSynthesisUtterance(text)
      next.voice = voice
      next.lang = voice.lang
      next.rate = options.rate
      next.onstart = () => { if (current === next) events.start?.() }
      next.onboundary = e => { if (current === next) events.boundary?.(e.charIndex) }
      next.onend = next.onerror = e => {
        if (current !== next) return
        current = null
        if (e.type === 'error') events.error()
        else events.end()
      }
      current = next
      synth.speak(next)
    },
    cancel() {
      if (!current) return
      current = null
      synth.cancel()
      if (paused) { paused=false; synth.resume() }
    },
  }
}

// Only the live player decodes progressively. Keep queued audio detached so
// speculative downloads never take the floor or allocate a second player.
async function streamMP3(media, body, signal, remember) {
  function wait(target, event) {
    return new Promise((resolve,reject)=>{
      const done=e=>{
        target.removeEventListener(event,done)
        target.removeEventListener('error',done)
        signal.removeEventListener('abort',done)
        if (e?.type===event) resolve()
        else reject(Error('Audio stream interrupted'))
      }
      target.addEventListener(event,done)
      target.addEventListener('error',done)
      signal.addEventListener('abort',done,{once:true})
      if (signal.aborted) done()
    })
  }
  if (media.readyState!=='open') await wait(media,'sourceopen')
  const buffer=media.addSourceBuffer('audio/mpeg')
  const reader=body.getReader()
  let parts=remember ? [] : null, size=0
  try {
    while (true) {
      const {done,value}=await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (!value.length) continue
      if (parts) {
        size+=value.length
        if (size<=196608) parts.push(value)
        else parts=null
      }
      buffer.appendBuffer(value)
      await wait(buffer,'updateend')
    }
    media.endOfStream()
    if (parts) return new Blob(parts,{type:'audio/mpeg'})
  } finally { reader.releaseLock() }
}

function audioPlayer({ tts: id, voice, rate, preview, reuseSpeech }, api, host) {
  let current
  // One player per call and voice. Never persist recordings or share the
  // cache with previews, another call, or another user's session.
  const recent=new Map()
  const reusable=text=>reuseSpeech && !preview && text.length<=24
  // Synthesize one finalized continuation without creating a player or
  // claiming the audio device. A discarded request must not reject unobserved.
  function prepare(text, live=false) {
    const controller=new AbortController()
    const cached=recent.get(text)
    if (cached) return {controller,result:Promise.resolve({blob:cached,cached:true})}
    const result=request(api,preview?'preview':'tts',preview || {id,text,voice,rate},controller.signal)
      .then(async res=>{
        if (live && res.headers.get('x-dsh-stream')==='mp3' && res.body &&
            host.MediaSource?.isTypeSupported?.('audio/mpeg')) return {body:res.body}
        return {blob:await res.blob()}
      }).catch(error=>({error}))
    return {controller,result}
  }
  function cancel() {
    const item = current
    if (!item) return
    current = null
    item.controller.abort()
    item.audio?.pause()
    if (item.url) URL.revokeObjectURL(item.url)
  }
  return {
    busy: () => !!current,
    clearCache:()=>recent.clear(),
    prepare,
    cancel,
    pause() {
      const item=current
      if (!item || item.audio?.ended) return false
      item.paused=true
      item.attempt++
      item.audio?.pause()
      return true
    },
    resume() {
      const item=current
      if (!item?.paused) return
      item.paused=false
      if (item.audio) void item.play()
    },
    async speak(text, events, prepared) {
      cancel()
      const {controller,result}=prepared || prepare(text,true)
      const item = current = { controller, paused:false, attempt:0 }
      const finish = (ok, message) => {
        if (current !== item) return
        if (ok && reusable(text) && item.blob?.size && item.blob.size<=196608) {
          recent.delete(text)
          recent.set(text,item.blob)
          if (recent.size>6) recent.delete(recent.keys().next().value)
        }
        cancel()
        if (ok) events.end()
        else events.error(message || '朗读失败，请检查语音服务和音色。')
      }
      try {
        const {blob,body,error,cached}=await result
        if (current !== item) return
        if (error) throw error
        events.ready?.(cached ? '复用本次通话音频' : body ? '收到 MP3 首包' : '收到完整音频')
        item.blob=blob
        const media=body ? new host.MediaSource() : null
        item.url = URL.createObjectURL(media || blob)
        item.audio = new host.Audio(item.url)
        if (media) {
          item.audio.preload='auto'
          void streamMP3(media,body,controller.signal,reusable(text))
            .then(data=>{if (current===item) item.blob=data}).catch(()=>finish(false))
        }
        // Approximate character position for cloud audio without word timings.
        item.audio.ontimeupdate = () => {
          const audio=item.audio
          if (current===item && item.started && !item.paused && (!media || media.readyState==='ended') && Number.isFinite(audio.duration) && audio.duration>0)
            events.boundary?.(Math.floor(text.length*audio.currentTime/audio.duration))
        }
        item.audio.onended = () => finish(true)
        item.audio.onerror = () => finish(false)
        item.play=async()=>{
          const attempt=++item.attempt
          try {
            await item.audio.play()
            if (current===item && item.attempt===attempt && !item.started) {
              item.started=true
              events.start?.()
            }
          } catch {
            // pause() during play() rejects its promise. Ignore superseded attempts.
            if (attempt===item.attempt) finish(false)
          }
        }
        if (!item.paused) await item.play()
      } catch (error) {
        finish(false, error instanceof ServiceChanged ? '语音合成服务已变更，请重新选择。' : error instanceof SpeechRequestError ? error.message : '')
      }
    },
  }
}
