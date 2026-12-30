import {spawn} from 'node:child_process'
import {isAbsolute} from 'node:path'
import {plugin,schema,choice} from '../live-kit/index.mjs'
export {inject} from '../live-kit/index.mjs'
export const name='dsh-terminal'

export const {bind,apply}=plugin(async ({commands},agent)=>{
  const jobs=agent.ctx.get('jobs')
  const names=Object.keys(commands)
  if(!jobs?.start || !names.length) throw Error('No host jobs or commands')
  for (const cmd of Object.values(commands)) {
    if(!isAbsolute(cmd.file)||!isAbsolute(cmd.cwd)||!Array.isArray(cmd.args)||cmd.args.some(x=>typeof x!=='string'))
      throw Error('Use fixed, absolute executable and working directory and a fixed argument list')
  }
  const running=new Map()
  return { extra:['job_output','job_list','job_kill'],tools:[{
    name:'terminal_run',description:'启动已配置的命令，返回宿主作业编号。'+names.map(k=>k+' '+(commands[k].description||'')).join('，')+'。同一任务运行时不会重复启动。',
    parameters:schema({task:choice(names),run_in_background:{type:'boolean'}},['task']),
    run({task},exec){
      if(!names.includes(task))throw Error('Unknown command')
      if(running.has(task))return {status:'running',jobId:running.get(task)}
      const {file,args,cwd}=commands[task]
      const jobId=jobs.start({owner:agent.session.id,kind:'terminal',label:task,
        toolCall:{callId:exec.callId,rootCallId:exec.callId},
        run(handle){
          exec.signal?.throwIfAborted()
          const child=spawn(file,args,{cwd,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']})
          let killed=false
          const done=new Promise(resolve=>{
            for(const output of [child.stdout,child.stderr]){
              output.setEncoding('utf8')
              output.on('data',chunk=>handle.append(chunk))
            }
            child.once('error',err=>resolve({status:'failed',detail:err.code}))
            child.once('close',exitCode=>resolve({status:killed?'killed':exitCode===0?'completed':'failed',exitCode}))
          }).finally(()=>running.delete(task))
          return {done,cancel:()=>{killed=true; child.kill()}}
        }})
      running.set(task,jobId)
      return {status:'started',jobId}
    },
  }]}
})
