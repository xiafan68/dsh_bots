// node scripts/review-live.mjs <output.json> <run-folder or measurements.jsonl> ...
import {readFileSync,writeFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
const [output,...files]=process.argv.slice(2)
if(!files.length)throw Error('Specify an output file and at least one DSH run')
const quantile=(values,q)=>values.length?values.sort((a,b)=>a-b)[Math.ceil(values.length*q)-1]:null
function stats(rows){
  const writes=rows.filter(r=>r.effectOk && Number.isFinite(r.ms)).map(r=>r.ms)
  return {turns:rows.length,messages:rows.reduce((n,r)=>n+(r.users??1),0),passed:rows.filter(r=>r.ok).length,
    effectPassed:rows.filter(r=>r.effectOk).length,verifiedWrites:writes.length,
    medianMs:quantile(writes,.5),p95Ms:quantile(writes,.95),maxMs:quantile(writes,1)}
}
const runs=files.map((file,i)=>{
  const entries=readFileSync(statSync(file).isDirectory()?join(file,'measurements.jsonl'):file,'utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s))
  if(!entries.pop()?.done)throw Error('Incomplete run '+(i+1))
  const config=entries.shift()
  const basic=!config.cases
  const failures=entries.filter(r=>r.error).map(({kind,error})=>({kind,error}))
  const rows=entries.filter(r=>r.text||r.request).map(r=>{
    if(!basic)return r
    // Older logs did not capture the block reason. A different rejection may
    // leave the document intact without exercising the requested boundary.
    const uncertified=r.negative==='bounds' && r.block!=='Shape would be outside slide'
    return {...r,...(uncertified&&{originalOk:r.ok,ok:false,review:'Missing slide bounds rejection'}),
      request:r.text,effectOk:r.documentOk,expected:r.negative?'guard':'write'}
  })
  for(const kind of config.cases??entries.filter(r=>r.registered).map(r=>r.kind)){
    if(!rows.some(r=>r.kind===kind)&&!failures.some(r=>r.kind===kind))throw Error('Missing '+kind)
  }
  return {run:i+1,...config,...(basic&&{setup:entries.filter(r=>r.registered)}),failures,summary:stats(rows),rows}
})
const rows=runs.flatMap(r=>r.rows)
const byScenario=Object.fromEntries([...new Set(rows.map(r=>r.kind))].map(kind=>[kind,stats(rows.filter(r=>r.kind===kind))]))
const report={summary:{...stats(rows),scenarioErrors:runs.flatMap(r=>r.failures).length},byScenario,runs}
writeFileSync(output,JSON.stringify(report,null,2)+'\n')
console.table(byScenario)
console.log(report.summary)
console.table(runs.flatMap(run=>run.rows.filter(r=>!r.ok).map(r=>({run:run.run,kind:r.kind,step:r.step,reason:r.endReason,effect:r.effectOk}))))
if(rows.some(r=>!r.ok)||runs.some(r=>r.failures.length))process.exitCode=1
