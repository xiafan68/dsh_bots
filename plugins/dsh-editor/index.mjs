import {lstat,readFile,writeFile,rename,unlink,realpath} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {isAbsolute,basename} from 'node:path'
import {plugin,schema,string,choice} from '../live-kit/index.mjs'
export {inject} from '../live-kit/index.mjs'
export const name='dsh-editor'

async function snapshot(path) {
  const s=await lstat(path)
  if (!s.isFile() || s.nlink!==1 || s.size>2_000_000) throw Error('Expected one regular UTF-8 file up to 2 MB')
  const data=await readFile(path)
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data)
  if (text.includes('\0')) throw Error('Binary file')
  return {text,ino:s.ino,mode:s.mode}
}
export const {bind,apply}=plugin(async ({file})=>{
  if (!isAbsolute(file)) throw Error('Bind an absolute file path')
  await snapshot(file)
  const path=await realpath(file)
  let original=await snapshot(path), undo
  async function check() {
    const now=await snapshot(path)
    if(now.ino!==original.ino || now.text!==original.text || now.mode!==original.mode)
      throw Error('STALE_FILE: rebind before editing')
  }
  return {tools:[{
    name:'text_edit',description:'已绑定文件 '+JSON.stringify(basename(path))+'。已知原文时无需读取文件或预览，直接用 action=replace，before 为原文，after 为新文。自动核对唯一匹配并回读，保留换行。只有用户要求预览才用 preview，undo 撤回上一次修改。',
    parameters:schema({action:choice(['preview','replace','undo']),before:string,after:string},['action']),
    async run({action,before,after},exec){
      await check()
      let text
      if(action==='undo'){
        if (undo===undefined) throw Error('Nothing to undo')
        text=undo
      } else {
        if(!['preview','replace'].includes(action)||!before||typeof after!=='string'||after.includes('\0'))throw Error('Expected exact text and replacement')
        const normalize=s=>s.replace(/\r?\n/g,original.text.includes('\r\n')?'\r\n':'\n')
        before=normalize(before); after=normalize(after)
        const at=original.text.indexOf(before)
        if(at<0 || original.text.lastIndexOf(before)!==at) throw Error('Expected exactly one match')
        text=original.text.slice(0,at)+after+original.text.slice(at+before.length)
        if(action==='preview')return {status:'preview',line:original.text.slice(0,at).split('\n').length,before,after}
      }
      if(text===original.text)return {status:'unchanged'}
      if(Buffer.byteLength(text)>2_000_000)throw Error('Replacement too large')
      const tmp=path+'.'+randomUUID()+'.tmp'
      try {
        await writeFile(tmp,text,{flag:'wx',mode:original.mode,flush:true})
        await check()
        exec.signal?.throwIfAborted()
        await rename(tmp,path)
      } finally { await unlink(tmp).catch(()=>{}) }
      const now=await snapshot(path)
      if(now.text!==text) throw Error('Write uncertain. Verify before retrying')
      undo=action==='undo'?undefined:original.text
      original=now
      return {status:'verified',bytes:Buffer.byteLength(text)}
    },
  }]}
})
