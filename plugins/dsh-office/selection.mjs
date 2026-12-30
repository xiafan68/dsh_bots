import {plugin,schema} from '../live-kit/index.mjs'

// The LLM specifies formatting in normal RGB. Only the host encodes OLE colors.
const fields={
  bold:['Font.Bold',{type:'boolean'}],size:['Font.Size',{type:'number',minimum:1,maximum:400}],
  color:['Font.Color',{type:'string',pattern:'^#[0-9a-fA-F]{6}$'}],
  text:['Text',{type:'string',minLength:1,maxLength:2000}],deleteSelection:[null,{type:'boolean',const:true}],
  numberFormat:['NumberFormat',{type:'string'}],value:['Value2',{type:['number','string']}],
  left:['Left',{type:'number'}],top:['Top',{type:'number'}],width:['Width',{type:'number'}],height:['Height',{type:'number'}],
}
const allowed={Word:['bold','size','color','text','deleteSelection'],Excel:['bold','size','color','numberFormat','value'],
  PowerPoint:['bold','size','text','left','top','width','height']}

export function selectionRequest(kind,args){
  const entries=Object.entries(args)
  if(!entries.length||entries.some(([k])=>!allowed[kind].includes(k)))throw Error('Invalid selection operation')
  if(entries.some(([k])=>['deleteSelection','text','value'].includes(k)) && entries.length!==1)
    throw Error('Replace or delete content separately')
  if('deleteSelection' in args){
    if(args.deleteSelection!==true)throw Error('Explicit delete required')
    return {op:'delete'}
  }
  const parts=entries.map(([k,v])=>{
    let [path,spec]=fields[k]
    if(![spec.type].flat().includes(typeof v))throw Error('Invalid field type')
    if(k==='color'){
      if(!new RegExp(spec.pattern).test(v))throw Error('Expected #RRGGBB')
      v=parseInt(v.slice(5)+v.slice(3,5)+v.slice(1,3),16)
    }
    if(kind==='PowerPoint'&&['size','bold','text'].includes(k))path='TextFrame.TextRange.'+path
    return 'selection.'+path+' = '+JSON.stringify(v)
  })
  return {op:'apply',code:parts.join('; ')}
}
export const {bind:bindSelection}=plugin(async ({kind,transport})=>({
  tools:[{name:'office_selection',
    description:kind+' 当前选区。仅提交要修改的字段，合并为一次调用。bold 加粗，size 字号（磅）。'+
      (kind==='PowerPoint'?'位置与尺寸用磅，text 替换整个框。':'color 使用 #RRGGBB 十六进制颜色。')+
      (kind==='Word'?'text 替换选区原文。只有用户明确要求删除选区时才单独传 deleteSelection=true。':'')+
      (kind==='Excel'?'numberFormat 设置数字格式，value 仅替换单个单元格。':'')+
      '工具自动回读，verified 已修改，blocked 未修改，均不重复调用。不会保存文件。',
    parameters:schema(Object.fromEntries(allowed[kind].map(k=>[k,fields[k][1]])),[]),
    run(args,exec){return transport.request(selectionRequest(kind,args),exec.signal)}
  }]
}))
