// Execute the checked-out test suite against the isolated edited working copy.
const {spawnSync}=require('node:child_process')
const {appendFileSync,readFileSync}=require('node:fs')
const {createHash}=require('node:crypto')
const sha=createHash('sha256').update(readFileSync('plugins/dsh-office/layout.py')).digest('hex')
const run=spawnSync('py',['-3','-B','-X','utf8','tests/office_worker_test.py'],{encoding:'utf8',windowsHide:true,timeout:30000})
const output=run.stdout+'\n'+run.stderr
const count=Number(output.match(/Ran (\d+) tests?/)?.[1])
appendFileSync('executions.jsonl',JSON.stringify({time:Date.now(),sha,count,code:run.status})+'\n')
console.log(output)
process.exitCode=run.status??1
