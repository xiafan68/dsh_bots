import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const filename = '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx'

// Run the native CPU model outside the host event loop. No recordings, member
// identifiers or reference vectors are retained by the service.
export function localSpeaker(dir) {
  const model = join(dir, 'speaker-models', filename)
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const runtime = join(home, 'server', 'dsh', 'node_modules', 'sherpa-onnx-node')
  const available = () => existsSync(model) && existsSync(join(runtime, 'package.json'))
  let child, pending, idle
  function stop() {
    clearTimeout(idle)
    const previous = child
    child = undefined
    if (previous?.connected) previous.disconnect()
    previous?.kill()
    pending?.(null)
  }
  function analyze(audio, enrollment) {
    if (pending || !available()) throw Error()
    const wav = Buffer.from(audio, 'base64')
    if (wav.length < 44 + (enrollment ? 96000 : 9600) || wav.length > 960044 || wav.length % 2 ||
        wav.toString('ascii',0,4) !== 'RIFF' || wav.toString('ascii',8,16) !== 'WAVEfmt ' ||
        wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 16000 ||
        wav.readUInt16LE(34) !== 16 || wav.toString('ascii',36,40) !== 'data' ||
        wav.readUInt32LE(40) !== wav.length - 44) throw Error()
    clearTimeout(idle)
    if (!child) {
      const env = { ELECTRON_RUN_AS_NODE: '1' }
      for (const name of ['SystemRoot','PATH','TEMP','TMP','HOME','USERPROFILE'])
        if (process.env[name]) env[name] = process.env[name]
      const worker = child = fork(new URL('./speaker-worker.mjs', import.meta.url), [runtime,model], {
        windowsHide:true, execArgv:[], stdio:['ignore','ignore','ignore','ipc'], serialization:'advanced', env,
      })
      const lost = () => { if (child === worker) stop() }
      worker.on('error',lost).on('exit',lost).on('message',result=>{
        if (child !== worker) return
        pending?.(result)
        idle = setTimeout(stop,120000).unref()
      })
    }
    return new Promise((resolve,reject)=>{
      const timer = setTimeout(stop,10000)
      pending = result => {
        clearTimeout(timer)
        pending = undefined
        if (result) resolve(result)
        else reject(Error())
      }
      try { child.send({pcm:wav.subarray(44), enrollment}) } catch { stop() }
    })
  }
  return { available, analyze, stop }
}
