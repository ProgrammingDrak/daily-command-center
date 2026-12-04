const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const Model=require('./public/js/task-model');
const source=fs.readFileSync(require.resolve('./public/js/working-queue.js'),'utf8');
// Run the real handlers with only their I/O boundaries replaced, without a browser.
const start=source.indexOf('  async function switchSubtaskFocus('),end=source.indexOf('  function rememberTaskContext(',start);
assert(start>0&&end>start);
const handlers=source.slice(start,end);
function harness(){
  const rows=[{id:'parent',type:'block',date:'2026-12-04',properties:{type:'task',title:'Parent'}},{id:'child',type:'block',date:'2026-12-04',parent_id:'parent',properties:{type:'task',title:'Child',subtaskOf:'parent',duration:0}}];
  const view={expanded:true,title:'',createdId:null,error:''},events={},writes=[];
  const h={rows,view,events,writes,creates:0,active:'parent',failFocus:false,failConfirm:false,changeDuringRead:false};
  const sandbox={console,subtaskBusy:false,subtaskView:()=>view,render(){},warn(){},activate(){},CSS:{escape:s=>s},
    assertActionAccount(){},assertActionReady(){},items:()=>[{task:rows.find(r=>r.id===h.active)||{id:h.active},status:'foreground'}],
    focusContexts:new Map(),familyFor:id=>Model.focusFamily(rows,id),
    loadFocusContext:async()=>{if(h.changeDuringRead)h.active='unrelated';},
    document:{addEventListener:(name,fn)=>{events[name]=fn;},querySelector:()=>({focus(){}})},
    performTaskAction:async(action,id,descriptor)=>{writes.push({action,id,descriptor});if(h.failFocus)throw new Error('Update not confirmed');h.active=id;},
    window:{blockStore:{createBlock:async(type,properties,options)=>{h.creates++;const row={id:'created',type,properties,date:options.date,parent_id:options.parentId};rows.push(row);return row;}}},
    DCC:{TaskModel:Model,api:async path=>{const id=path.split('/').at(-1);if(id==='created'&&h.failConfirm)throw new Error('Save not confirmed');return rows.find(r=>r.id===id);}}
  };
  vm.createContext(sandbox);vm.runInContext(handlers,sandbox);h.switch=sandbox.switchSubtaskFocus;
  h.submit=async(title='Next step')=>{
    const input={value:title,setCustomValidity(){},reportValidity(){}};
    const form={dataset:{subtaskOwner:'parent',subtaskSource:'parent'},elements:{subtaskTitle:input}};
    await events.submit({target:{closest:()=>form},preventDefault(){}});
  };
  return h;
}
test('switching uses canonical focus coordination and returns directly to the parent',async()=>{
  const h=harness();await h.switch('parent','child');assert.equal(h.active,'child');
  await h.switch('child','parent');assert.equal(h.active,'parent');assert.equal(h.view.expanded,false);
  assert.deepEqual(h.writes.map(w=>[w.action,w.id]),[['foreground','child'],['foreground','parent']]);
});
test('a foreground change during context loading never displaces unrelated work',async()=>{
  const h=harness();h.changeDuringRead=true;
  await assert.rejects(h.switch('parent','child'),/Foreground changed/);
  assert.equal(h.active,'unrelated');assert.equal(h.writes.length,0);
});
test('completed and detached targets cannot start through a stale focus control',async()=>{
  const h=harness();h.rows[1].properties.status='done';
  await assert.rejects(h.switch('parent','child'),/no longer open/);
  h.rows[1].properties.status='open';h.rows[1].properties.subtaskOf='missing';
  await assert.rejects(h.switch('parent','child'),/no longer open/);
  assert.equal(h.writes.length,0);
});
test('Add + focus preserves canonical parent/date and never focuses an unconfirmed save',async()=>{
  const h=harness();h.failConfirm=true;await h.submit();
  assert.equal(h.creates,1);assert.equal(h.active,'parent');assert.equal(h.writes.length,0);
  assert.equal(h.view.createdId,'created');assert.match(h.view.error,/Subtask retained/);
  const saved=h.rows.find(r=>r.id==='created');
  assert.equal(saved.parent_id,'parent');assert.equal(saved.date,'2026-12-04');assert.equal(saved.properties.duration,0);
  h.failConfirm=false;await h.submit();
  assert.equal(h.creates,1);assert.equal(h.active,'created');assert.equal(h.view.title,'');
});
test('a failed focus keeps the saved step and retries without creating a duplicate',async()=>{
  const h=harness();h.failFocus=true;await h.submit('Investigate');
  assert.equal(h.creates,1);assert.equal(h.active,'parent');assert.equal(h.view.title,'Investigate');
  h.failFocus=false;await h.submit('Investigate');
  assert.equal(h.creates,1);assert.equal(h.active,'created');assert.equal(h.view.createdId,null);
});
test('blank titles create no records',async()=>{
  const h=harness();await h.submit('   ');assert.equal(h.creates,0);assert.equal(h.writes.length,0);
});
