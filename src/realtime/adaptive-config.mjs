// Shared by the settings form and the store. Tool execution and queue time
// are deliberately outside the inference clock.
export const jobWaitField = { key:'jobWaitSeconds', label:'后台等待复核间隔', unit:'秒', min:1, max:600, initial:300 }
export const REALTIME_MODES = Object.freeze({ dual: 'dual', native: 'native' })
export const adaptiveFields = [
  { key:'interactiveSeconds', label:'连续交互间隔', unit:'秒', min:0, max:300, initial:8 },
  { key:'interruptMs', label:'插话等待上限', unit:'毫秒', min:0, max:3000, initial:500 },
  { key:'toolWaitSeconds', label:'工具前台等待上限', unit:'秒', min:1, max:600, initial:10 },
  jobWaitField,
  { key:'toolConcurrency', label:'工具最大并发数', unit:'个', min:0, max:64, initial:0 },
  { key:'lowRounds', label:'连续低强度', unit:'轮', min:1, max:100, initial:10 },
  { key:'inferenceSeconds', label:'累计推理时间', unit:'秒', min:1, max:3600, initial:30 },
  { key:'failures', label:'连续工具失败', unit:'次', min:1, max:10, initial:2 },
  { key:'stalls', label:'重复无进展', unit:'轮', min:1, max:20, initial:3 },
]
const efforts = ['low','medium','high']
export function normalizeAdaptive(input = {}) {
  const result = {
    enabled:input.enabled === true,
    // New Realtime Bot settings write native. Older persisted values remain
    // readable so an already-mounted legacy session is not rewritten in place.
    turnMode:input.turnMode==='coding' ? 'native' : ['loop','native'].includes(input.turnMode) ? input.turnMode : 'split',
    defaultEffort:efforts.includes(input.defaultEffort) ? input.defaultEffort : 'medium',
    interactiveEffort:efforts.includes(input.interactiveEffort) ? input.interactiveEffort : 'low',
    provider:typeof input.provider === 'string' ? input.provider.trim() : '',
    model:typeof input.model === 'string' ? input.model.trim() : '',
    prompt:typeof input.prompt === 'string' ? input.prompt.trim().slice(0,12000) : '',
  }
  for (const {key,min,max,initial} of adaptiveFields) {
    result[key] = Number.isInteger(input[key]) ? Math.min(max,Math.max(min,input[key])) : initial
  }
  return result
}

// Both session mounting and subsequent turns read persisted records, including
// older records that never passed through the current settings editor.
export function sessionAdaptive(runtime) {
  if (runtime?.realtimeMode === REALTIME_MODES.native)
    return normalizeAdaptive({...runtime.adaptive,enabled:true,turnMode:'native'})
  return runtime?.adaptive?.enabled ? normalizeAdaptive(runtime.adaptive) : null
}

export function chooseEffort(config, stats, interactive, requested) {
  const check = [
    [stats.failures >= config.failures, '连续失败'],
    [stats.stalls >= config.stalls, '重复无进展'],
    [stats.low >= config.lowRounds, '连续低强度'],
    [stats.elapsed >= config.inferenceSeconds * 1000, '累计推理时间'],
  ].find(([due]) => due)
  if (check) return {effort:'high',reason:check[1],review:true}
  if (requested === 'high') return {effort:'high',reason:'主动复核',review:true}
  if (interactive) return {effort:config.interactiveEffort,reason:'连续交互'}
  if (efforts.includes(requested)) return {effort:requested,reason:'模型建议'}
  return {effort:config.defaultEffort,reason:'默认'}
}
