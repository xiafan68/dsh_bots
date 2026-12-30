// Stage self-contained DSH plug-ins with just their shared dependencies.
import {mkdir,copyFile,readFile,writeFile,mkdtemp} from 'node:fs/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'

const repo=fileURLToPath(new URL('../',import.meta.url))
const output=join(repo,'out','live-plugins')
const stage=await mkdtemp(join(tmpdir(),'dsh-live-'))
await mkdir(output,{recursive:true})
const specs={
  'dsh-editor':[],
  'dsh-terminal':[],
  'dsh-desktop':['edit.py'],
  'dsh-aif':['page.mjs','page.py','items.mjs'],
  'dsh-browser-use':['page.mjs','page.py'],
  'dsh-office':['worker.py','layout.py','selection.mjs','float_selection.py','float_ui.py','README.md'],
}
for(const [id,extra] of Object.entries(specs)){
  const dir=join(stage,id)
  await mkdir(dir)
  const pkg='@dsh-external/'+id
  const files=['index.mjs',...extra]
  files.push('kit.mjs')
  if(!['dsh-terminal','dsh-editor'].includes(id))files.push('python-client.mjs')
  for(const file of files){
    const sub=file==='python-client.mjs'?'dsh-office':file==='kit.mjs'||file.startsWith('page.')?'live-kit':id
    const src=join(repo,'plugins',sub,file==='kit.mjs'?'index.mjs':file)
    if(!file.endsWith('.mjs'))await copyFile(src,join(dir,file))
    else {
      const source=(await readFile(src,'utf8')).replaceAll('../live-kit/index.mjs','./kit.mjs')
        .replaceAll('../dsh-office/python-client.mjs','./python-client.mjs')
        .replaceAll('../live-kit/page.mjs','./page.mjs')
      await writeFile(join(dir,file),file==='page.mjs'?source.replace("from './index.mjs'","from './kit.mjs'"):source)
    }
  }
  await writeFile(join(dir,'package.json'),JSON.stringify({name:pkg,version:'0.1.0',type:'module',
    main:'./index.mjs',exports:{'.':'./index.mjs','./package.json':'./package.json','./kit':'./kit.mjs',
      ...(id==='dsh-office'&&{'./selection':'./selection.mjs'})},dsh:{bundle:{patch:'./cordis.patch.yml'}}},null,2))
  await writeFile(join(dir,'cordis.patch.yml'),JSON.stringify([{insert:[{id,name:pkg,config:{}}]}]))
  const entry=await import(pathToFileURL(join(dir,'index.mjs')))
  if(id==='dsh-office'&&typeof (await import(pathToFileURL(join(dir,'selection.mjs')))).bindSelection!=='function')
    throw Error('Missing selection tool')
  if(entry.name!==id||typeof entry.apply!=='function')throw Error('Invalid entry '+id)
  const npm=process.env.npm_execpath
  if(!npm)throw Error('Run via npm run pack:live')
  execFileSync(process.execPath,[npm,'pack','--offline','--ignore-scripts','--silent','--pack-destination',output],
    {cwd:dir,stdio:'inherit',windowsHide:true})
}
