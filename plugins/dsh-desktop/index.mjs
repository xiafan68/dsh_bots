import {fileURLToPath} from 'node:url'
import {startWorker} from '../dsh-office/python-client.mjs'
import {plugin,schema,string} from '../live-kit/index.mjs'
export {inject} from '../live-kit/index.mjs'
export const name='dsh-desktop'

export const {bind,apply}=plugin(async ({python,pid,hwnd})=>{
  if(![pid,hwnd].every(x=>Number.isSafeInteger(x)&&x>0)) throw Error('Bind an explicit process and Edit control')
  const client=startWorker({python,script:fileURLToPath(new URL('edit.py',import.meta.url))})
  try{
    await client.request({pid,hwnd})
    return {close:client.close,tools:[{
      name:'desktop_edit',description:'只在已绑定的 Windows 文本框内精确替换唯一匹配的文字，before 原文，after 替换文字。不会切换窗口或输入按键。',
      parameters:schema({before:string,after:string}),
      run:({before,after},exec)=>client.request({before,after},exec.signal),
    }]}
  }catch(e){client.close();throw e}
})
