import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const [runtime,model] = process.argv.slice(2)
const digest = createHash('sha256').update(readFileSync(model)).digest('hex')
if (digest !== '53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b') throw Error('Unexpected speaker model')
const { SpeakerEmbeddingExtractor } = createRequire(import.meta.url)(runtime)
const extractor = new SpeakerEmbeddingExtractor({model,numThreads:2,provider:'cpu',debug:false})

function embedding(samples) {
  const stream = extractor.createStream()
  stream.acceptWaveform({samples,sampleRate:16000})
  stream.inputFinished()
  if (!extractor.isReady(stream)) throw Error()
  const features = extractor.compute(stream,false)
  const norm = Math.hypot(...features)
  if (!Number.isFinite(norm) || !norm) throw Error()
  return Array.from(features,x=>x/norm)
}

process.on('message',({pcm,enrollment})=>{
  try {
    const samples = new Float32Array(pcm.length/2)
    for (let i=0;i<samples.length;i++) samples[i]=pcm.readInt16LE(i*2)/32768
    // Check longer turns piecewise so a new speaker at the end cannot simply
    // ride on an earlier matching phrase.
    const count = enrollment ? 1 : Math.ceil(samples.length/64000)
    const vectors = Array.from({length:count},(_,i)=>
      embedding(samples.subarray(i*samples.length/count,(i+1)*samples.length/count)))
    process.send({vectors})
  } catch { process.send(null) }
})
