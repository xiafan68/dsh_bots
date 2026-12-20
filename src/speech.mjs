import { readFile, writeFile, rename, unlink, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const planOrigin = 'https://token-plan.maas.qianwenaiapi.com'
const planRef = 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY'
const planModels = { asr: 'qwen-audio-3.0-asr-flash', tts: 'qwen-audio-3.0-tts-plus' }

// Endpoints and models belong to the host. Changing either requires a fresh
// selection in the client before any further audio or text leaves the host.
function endpoint(value, kind) {
  if (!value) return null
  try {
    const plan = value.provider === 'qwen-token-plan'
    if (value.provider && !plan) return null
    if (plan && (value.baseUrl || value.model !== planModels[kind])) return null
    const url = new URL(plan ? planOrigin : value.baseUrl)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null
    if (url.username || url.password || url.search || url.hash) return null
    const model = value.model?.trim()
    const voice = kind === 'tts' ? value.voice?.trim() : undefined
    if (!model || (kind === 'tts' && !voice)) return null
    const base = url.href.replace(/\/+$/, '')
    const signature = [kind, base, model, voice]
    if (plan) signature.push('qwen-token-plan')
    const id = createHash('sha256').update(JSON.stringify(signature)).digest('hex')
    const info = { id, origin: url.origin, model, voice }
    if (plan) {
      info.provider = 'qwen-token-plan'
      info.default = value.default === true
    }
    if (!plan && value.default === true) info.default = true
    return { base, plan, managed:value.managed===true, public: info }
  } catch { return null }
}

export async function speechConfig(dir) {
  let config
  try { ({config}=await readSettings(dir)) }
  catch { return {invalid:true} }
  const asr = endpoint(config?.asr, 'asr')
  const tts = endpoint(config?.tts, 'tts')
  for (const service of [asr,tts]) {
    if (service?.plan) service.useDshPlan = config.useDshPlan === true
  }
  let localTts = endpoint(config?.localTts, 'tts')
  if (localTts && !['127.0.0.1','localhost','[::1]'].includes(new URL(localTts.base).hostname)) localTts = null
  if (localTts) localTts.local = true
  return { asr, tts, localTts, invalid: !config || (!!config.asr && !asr) || (!!config.tts && !tts) || (!!config.localTts && !localTts) }
}

const refFor = (kind, base) => 'DSH_BOTS_' + kind.toUpperCase() + '_' +
  createHash('sha256').update(base).digest('hex').slice(0,24).toUpperCase()
const planVoice = 'qwen-audio-3.0-tts-plus-longtongjunfeng'
const planOverride = 'DSH_BOTS_QWEN_PLAN_API_KEY'

async function getKey(ref, credentials) {
  return (await credentials?.resolve(ref))?.value || process.env[ref]
}

// Select exactly one credential. Missing speech credentials must never spend
// the host's personal plan unless the host explicitly opted in.
async function planKey(credentials, useDshPlan) {
  return getKey(useDshPlan === true ? planRef : planOverride, credentials)
}

function planKeyError(useDshPlan) {
  return new SpeechInputError(useDshPlan ? '此主机未配置可用的 DSH 千问个人版套餐凭据。' :
    '请在 Bots 语音设置中填写千问语音专用 Key，或明确选择复用 DSH 套餐凭据。')
}

async function readSettings(dir) {
  let raw = ''
  try {
    raw = (await readFile(join(dir, 'speech.json'), 'utf8')).replace(/^\uFEFF/, '')
  } catch (e) { if (e.code !== 'ENOENT') throw e }
  const config = raw ? JSON.parse(raw) : {}
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Invalid settings')
  return { config, revision: createHash('sha256').update(raw).digest('hex') }
}

export async function speechSettings(dir, credentials) {
  const { config, revision } = await readSettings(dir)
  const result = { revision, canWriteKey: !!credentials?.set, useDshPlan: config.useDshPlan === true, planReady: !!(await planKey(credentials))?.startsWith('sk-sp-') }
  for (const kind of ['asr','tts']) {
    const active = endpoint(config[kind],kind)
    const compatible = active && !active.plan ? active : endpoint(config.compatible?.[kind], kind)
    const saved = compatible && !compatible.plan ? compatible : null
    const service = active?.public.default ? (active.plan ? 'qwen' : 'compatible') : 'local'
    const ref = saved?.managed ? refFor(kind,saved.base) : 'DSH_BOTS_' + kind.toUpperCase() + '_API_KEY'
    result[kind] = {
      service, planModel: planModels[kind],
      baseUrl: saved?.base || '', model: saved?.public.model || '',
      voice: saved?.public.voice || '', hasKey: !!saved && !!(await getKey(ref,credentials)),
    }
    if (config[kind] && !active) throw Error('Invalid settings')
  }
  result.liveWorkspace = config.liveWorkspace || ''
  result.liveReady = !!result.liveWorkspace && !!(await getKey(refFor('live',result.liveWorkspace),credentials))
  result.tts.planVoice = config.tts?.provider === 'qwen-token-plan' ? config.tts.voice : config.planVoice || planVoice
  return result
}

export class SpeechInputError extends Error {}

function clean(value, limit=128) {
  if (typeof value !== 'string' || value.length>limit || /[\r\n\0]/.test(value)) throw new SpeechInputError('请检查输入内容和长度。')
  return value.trim()
}

function draftEndpoint(kind, draft, config) {
  if (draft?.service === 'local') return null
  if (draft?.service === 'qwen') {
    const value = { provider:'qwen-token-plan', model:planModels[kind], default:true }
    if (kind === 'tts') {
      value.voice = clean(draft.planVoice)
      if (!value.voice) throw new SpeechInputError('请选择千问音色。')
    }
    return value
  }
  if (draft?.service !== 'compatible') throw new SpeechInputError('请选择语音服务商。')
  const value = { baseUrl:clean(draft.baseUrl,512), model:clean(draft.model), default:true }
  if (kind === 'tts') value.voice=clean(draft.voice)
  const target = endpoint(value,kind)
  if (!target) throw new SpeechInputError('请检查 API 根地址、模型和音色。只接受 HTTPS 或本机回环地址。')
  value.baseUrl=target.base
  const old=endpoint(config[kind],kind)
  const prior=old && !old.plan ? old : endpoint(config.compatible?.[kind],kind)
  // Never attach an existing environment key to a different address.
  if (prior?.base!==target.base || prior.managed || draft.key) value.managed=true
  return value
}

function checkedKey(value,plan) {
  const key=clean(value||'',2048)
  if (key && (/\s/.test(key) || (plan && !key.startsWith('sk-sp-'))))
    throw new SpeechInputError(plan ? '请使用 sk-sp- 开头的 Token Plan 专用密钥。' : '密钥中不能有空格。')
  return key
}

export async function previewEndpoint(dir, data) {
  const {config}=await readSettings(dir)
  const service=endpoint(draftEndpoint('tts',data.tts,config),'tts')
  if (!service) throw new SpeechInputError('请先选择合成服务。')
  service.useDshPlan = service.plan && data.useDshPlan === true
  if (!service.useDshPlan) service.previewKey=checkedKey(service.plan ? data.planKey : data.tts.key,service.plan)
  return service
}

const saving = new Set()
export async function saveSpeechSettings(dir, data, credentials) {
  if (saving.has(dir)) throw new SpeechInputError('正在保存语音设置，请稍后再试。')
  saving.add(dir)
  try {
    const { config,revision }=await readSettings(dir)
    if (revision!==data.revision) throw new SpeechInputError('语音设置已被修改，请重新打开后再保存。')
    const keys=[]
    let usesPlan=data.nativePlan===true
    if (data.liveWorkspace!==undefined) {
      const workspace=clean(data.liveWorkspace,63)
      if (workspace && !/^[a-z0-9][a-z0-9-]*$/i.test(workspace)) throw new SpeechInputError('请填写北京地域的百炼业务空间 ID。')
      const key=checkedKey(data.liveKey,false)
      if (key && (!workspace || key.startsWith('sk-sp-'))) throw new SpeechInputError('Audio Live 需要北京业务空间和普通百炼 API Key。')
      if (key) keys.push([refFor('live',workspace),key])
      if (workspace) config.liveWorkspace=workspace
      else delete config.liveWorkspace
    }
    for (const kind of ['asr','tts']) {
      const draft=data[kind]
      const value=draftEndpoint(kind,draft,config)
      const prior=config[kind]
      if (!value) {
        if (prior) config[kind]={...prior,default:false}
        continue
      }
      if (value.provider==='qwen-token-plan') {
        usesPlan=true
        if (prior && !prior.provider) {
          config.compatible ||= {}
          config.compatible[kind]=prior
        }
      } else {
        if (kind==='tts' && prior?.provider==='qwen-token-plan') config.planVoice=prior.voice
        const key=checkedKey(draft.key,false)
        if (key) keys.push([refFor(kind,value.baseUrl),key])
      }
      config[kind]=value
    }
    if (usesPlan && data.useDshPlan === true) config.useDshPlan=true
    else delete config.useDshPlan
    if (usesPlan) {
      const key=config.useDshPlan ? '' : checkedKey(data.planKey,true)
      if (key) keys.push([planOverride,key])
      else if (!(await planKey(credentials,config.useDshPlan))?.startsWith('sk-sp-')) throw planKeyError(config.useDshPlan)
    }
    if (keys.length && !credentials?.set) throw new SpeechInputError('当前 DSH 无法保存密钥，请检查凭据服务。')
    await mkdir(dir,{recursive:true})
    const file=join(dir,'speech.json'), temp=file+'.'+randomUUID()+'.tmp'
    try {
      await writeFile(temp,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600})
      for (const [ref,key] of keys) await credentials.set(ref,key)
      await rename(temp,file)
    } finally { await unlink(temp).catch(()=>{}) }
  } finally { saving.delete(dir) }
}

async function bounded(response, limit, onAudio) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw Error()
    if (onAudio) await onAudio(chunk)
    else chunks.push(chunk)
  }
  if (!size) throw Error()
  if (!onAudio) return Buffer.concat(chunks)
}

async function readResponse(url, options, limit, onAudio) {
  const res = await fetch(url, { ...options, redirect: 'error' })
  if (!res.ok) {
    await res.body?.cancel()
    throw Error('Speech request failed')
  }
  return bounded(res, limit, onAudio)
}

async function tokenPlan(kind, data, service, signal, credentials, onAudio) {
  const key = service.previewKey || await planKey(credentials, service.useDshPlan)
  if (!key?.startsWith('sk-sp-')) throw planKeyError(service.useDshPlan)
  const asr = kind === 'asr'
  const { model, voice } = service.public
  const path = asr ? 'aigc/multimodal-generation/generation' : 'audio/tts/SpeechSynthesizer'
  const payload = asr ? {
    model,
    input: { messages: [{ role: 'user', content: [
      { type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,' + data.audioBase64 } },
    ] }] },
    parameters: { format: 'wav', sample_rate: 16000, ...(data.language && { language_hints: [data.language] }) },
  } : {
    model,
    input: { text: data.text, voice: data.voice.trim() || voice, format: 'mp3', sample_rate: 24000, rate: data.rate },
  }
  const bytes = await readResponse(planOrigin + '/api/v1/services/' + path, {
    signal, method: 'POST', body: JSON.stringify(payload),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
  }, 512 * 1024)
  const { output } = JSON.parse(bytes.toString('utf8'))
  if (asr) {
    const text = output?.text ?? output?.sentence?.text
    if (typeof text !== 'string') throw Error('Missing transcript')
    return { text }
  }
  // Token Plan returns a signed OSS URL. Never forward the plan credential to storage.
  const audio = new URL(output?.audio?.url)
  if (!['http:', 'https:'].includes(audio.protocol) || audio.username || audio.password ||
      audio.port || audio.hostname !== 'dashscope-result-bj.oss-cn-beijing.aliyuncs.com') throw Error('Unexpected audio URL')
  audio.protocol = 'https:'
  return readResponse(audio, { signal }, 8 * 1024 * 1024, onAudio)
}

export async function requestSpeech(kind, service, data, source, credentials, onAudio) {
  const asr = kind === 'asr'
  let wav
  if (asr) {
    if (typeof data.audioBase64 !== 'string' || (data.language && !/^[a-z]{2}$/.test(data.language))) throw Error()
    wav = Buffer.from(data.audioBase64, 'base64')
    if (wav.length <= 44 || wav.length > 960044 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
        wav.toString('ascii', 8, 12) !== 'WAVE') throw Error()
  } else if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 4096 ||
      !Number.isFinite(data.rate) || data.rate < 0.5 || data.rate > 2 ||
      typeof data.voice !== 'string' || data.voice.length > 128) throw Error()

  const signal = AbortSignal.any([source, AbortSignal.timeout(30000)])
  if (service.plan) return tokenPlan(kind, data, service, signal, credentials, onAudio)
  const key = service.previewKey || (!service.local && (service.managed
    ? await getKey(refFor(kind,service.base),credentials)
    : process.env[asr ? 'DSH_BOTS_ASR_API_KEY' : 'DSH_BOTS_TTS_API_KEY']))
  const headers = key ? { Authorization: 'Bearer ' + key } : {}
  const { model, voice } = service.public
  let body
  if (asr) {
    body = new FormData()
    body.set('model', model)
    body.set('file', new Blob([wav], { type: 'audio/wav' }), 'voice.wav')
    if (data.language) body.set('language', data.language)
  } else {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify({ model, voice: data.voice.trim() || voice, input: data.text, speed: data.rate, response_format: 'mp3' })
  }
  const url = service.base + (asr ? '/audio/transcriptions' : '/audio/speech')
  const bytes = await readResponse(url, { method: 'POST', headers, body, signal }, asr ? 65536 : 8 * 1024 * 1024, asr ? undefined : onAudio)
  if (!asr) return bytes
  const { text } = JSON.parse(bytes.toString('utf8'))
  if (typeof text !== 'string') throw Error()
  return { text }
}

// Native voice only uses fixed provider origins. Never pass credentials to the renderer.
export async function nativeSpeechEndpoint(dir,credentials,mode) {
  const {config}=await readSettings(dir)
  if (mode==='realtime') {
    const key=await planKey(credentials,config.useDshPlan)
    if (!key?.startsWith('sk-sp-')) throw planKeyError(config.useDshPlan)
    return {key,url:'wss://token-plan.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen-audio-3.0-realtime-plus'}
  }
  const workspace=config.liveWorkspace
  if (mode!=='live' || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(workspace||'')) throw new SpeechInputError('请在语音设置中配置北京地域的 Audio Live 业务空间。')
  const key=await getKey(refFor('live',workspace),credentials)
  if (!key || key.startsWith('sk-sp-')) throw new SpeechInputError('请为此业务空间配置普通百炼 API Key。')
  return {key,url:'wss://'+workspace+'.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live'}
}
