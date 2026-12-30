import test from 'node:test'
import assert from 'node:assert/strict'
import {selectionRequest} from '../plugins/dsh-office/selection.mjs'

test('selection uses strict typed inputs and translates RGB to Office BGR',()=>{
  assert.deepEqual(selectionRequest('Word',{bold:true,color:'#FF0000'}),{op:'apply',code:'selection.Font.Bold = true; selection.Font.Color = 255'})
  assert.equal(selectionRequest('Excel',{color:'#0000ff'}).code,'selection.Font.Color = 16711680')
  assert.equal(selectionRequest('PowerPoint',{size:22}).code,'selection.TextFrame.TextRange.Font.Size = 22')
  for(const args of [{},{color:255},{color:'red'},{bold:'false'},{text:'a',bold:true},{left:5},{code:'anything'}])
    assert.throws(()=>selectionRequest('Word',args))
})
test('delete is explicit, isolated and Word only',()=>{
  assert.deepEqual(selectionRequest('Word',{deleteSelection:true}),{op:'delete'})
  for(const args of [{deleteSelection:false},{deleteSelection:true,size:12},{deleteSelection:1}])
    assert.throws(()=>selectionRequest('Word',args))
  assert.throws(()=>selectionRequest('Excel',{deleteSelection:true}))
})
