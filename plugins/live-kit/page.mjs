import {fileURLToPath} from 'node:url'
import {startWorker} from '../dsh-office/python-client.mjs'
import {plugin,choice,schema,string} from './index.mjs'

export function pagePlugin(mode) {
  return plugin(async ({python,url,targets,headless=false,channel='chrome',transport})=>{
    const keys=Object.keys(targets)
    if(!keys.length || !keys.every(k=>/^[a-zA-Z][a-zA-Z0-9_-]{0,60}$/.test(k))) throw Error('Invalid page targets')
    if(transport && (typeof transport.request!=='function'||typeof transport.close!=='function'))throw Error('Invalid page transport')
    const client=transport??startWorker({python,script:fileURLToPath(new URL('page.py',import.meta.url)),timeout:30000,userSite:true})
    try {
      await client.request({mode,url:new URL(url).href,targets,headless,channel})
      const actions=keys.map(k=>k+' '+(targets[k].description||targets[k].op||targets[k].action||'read')).join('，')
      return {close:client.close,tools:[{
        name:mode==='aif'?'page_business':'browser_use',
        description:(mode==='aif'?'已绑定页面业务操作':'已绑定网页控件')+'。target 可选 '+actions+'。value 传要填入或切换的文本。read 返回内容仅供取证。',
        parameters:schema({target:choice(keys),value:string},['target']),
        async run({target,value},exec) {
          if(!keys.includes(target)) throw Error('Unbound target')
          return client.request({target,value},exec.signal)
        },
      }]}
    }catch(e){client.close();throw e}
  })
}
